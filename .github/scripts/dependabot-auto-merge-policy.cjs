#!/usr/bin/env node
'use strict';

/**
 * Decides whether a Dependabot PR may use GitHub auto-merge (#424, #420 tiers).
 *
 * Runs from dependabot-auto-merge.yml on `pull_request_target`, from the default
 * branch. PR files are fetched through the API and only ever parsed as data.
 * Fails closed: anything unrecognised is left for a human. Never approves a PR.
 *
 * Tiers:
 *   actions - every changed line is a SHA bump of the same action
 *   npm     - lockfile-only or devDependencies-only, strict semver-patch, and
 *             no Expo/RN-coupled or direct production package
 *
 * Env: GH_TOKEN, GITHUB_REPOSITORY, PR_NUMBER
 */

const { spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('util');

const DEPENDABOT = 'dependabot[bot]';
const AUTO_MERGE_ACTOR = 'github-actions[bot]';
const BASE_BRANCH = 'main';
const REGISTRY = 'https://registry.npmjs.org/';

// `--auto` waits only for checks that GitHub *requires*. Without these, an
// approved PR could merge while they are red.
const REQUIRED_CHECKS = [
  'Lint & Format',
  'Unit Tests',
  'TypeScript',
  'expo-doctor',
  'expo install --check',
  'Action pins',
];

// Broader than the dependabot.yml ignores on purpose: any React Native scoped
// or prefixed package, its Metro/Hermes toolchain, and native SQLite, needs a
// human. So do the tools Expo versions through its remote `relatedPackages` map.
const COUPLED = [
  /^expo(-|$)/,
  /^@expo\//,
  /^(babel-preset-expo|jest-expo)$/,
  /^(react|react-dom|react-test-renderer)$/,
  /^(jest|typescript|@types\/jest|@types\/react)$/,
  /^react-native(-|$)/,
  /^@react-native(-[^/]+)?\//,
  /^metro(-|$)/,
  /^hermes-/,
  /^@op-engineering\/op-sqlite$/,
];

const isCoupled = name => COUPLED.some(pattern => pattern.test(name));

const eligible = tier => ({ eligible: true, tier, reason: `${tier} tier` });
const rejected = reason => ({ eligible: false, tier: null, reason });

/** True only for x.y.Z -> x.y.Z+n with the same range prefix. */
function isPatchBump(before, after) {
  const parse = version =>
    /^([~^]?)(\d+)\.(\d+)\.(\d+)$/.exec(
      typeof version === 'string' ? version : '',
    );
  const a = parse(before);
  const b = parse(after);
  return Boolean(
    a &&
      b &&
      a[1] === b[1] &&
      a[2] === b[2] &&
      a[3] === b[3] &&
      Number(b[4]) > Number(a[4]),
  );
}

/** The one registry URL npm writes for a package version. */
const tarballUrl = (name, version) =>
  `${REGISTRY}${name}/-/${name.split('/').pop()}-${version}.tgz`;

function parseObject(text, label) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} is not a JSON object`);
  }
  return value;
}

const omit = (object, key) =>
  Object.fromEntries(Object.entries(object).filter(([k]) => k !== key));

const changedKeys = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    key => !isDeepStrictEqual(before[key], after[key]),
  );

/** Returns a rejection reason, or null when the manifest change is safe. */
function checkManifest(before, after) {
  if (
    !isDeepStrictEqual(
      omit(before, 'devDependencies'),
      omit(after, 'devDependencies'),
    )
  ) {
    return 'package.json changes something other than devDependencies';
  }
  const oldDev = before.devDependencies ?? {};
  const newDev = after.devDependencies ?? {};
  const names = changedKeys(oldDev, newDev);
  if (names.length === 0) {
    return 'package.json has no devDependencies change';
  }
  for (const name of names) {
    if (isCoupled(name)) {
      return `${name} is Expo/RN-coupled`;
    }
    if (!isPatchBump(oldDev[name], newDev[name])) {
      return `${name} is not a semver-patch bump`;
    }
  }
  return null;
}

/** `manifest` is the head package.json, or null for a lockfile-only PR. */
function checkLockfile(before, after, manifest) {
  if (before.lockfileVersion !== 3 || !before.packages || !after.packages) {
    return 'package-lock.json has an unsupported format';
  }
  if (!isDeepStrictEqual(omit(before, 'packages'), omit(after, 'packages'))) {
    return 'package-lock.json top-level metadata changed';
  }

  const oldRoot = before.packages[''] ?? {};
  const expectedRoot = manifest
    ? { ...oldRoot, devDependencies: manifest.devDependencies }
    : oldRoot;
  if (!isDeepStrictEqual(after.packages[''] ?? {}, expectedRoot)) {
    return 'package-lock.json root entry does not match package.json';
  }

  const production = oldRoot.dependencies ?? {};
  const paths = changedKeys(before.packages, after.packages).filter(Boolean);
  if (paths.length === 0) {
    return 'package-lock.json has no package change';
  }
  for (const entryPath of paths) {
    const name = entryPath.split('node_modules/').pop();
    const oldEntry = before.packages[entryPath];
    const newEntry = after.packages[entryPath];
    if (isCoupled(name)) {
      return `${name} is Expo/RN-coupled`;
    }
    if (!oldEntry || !newEntry) {
      return `${name} was added to or removed from the lockfile`;
    }
    if (
      entryPath === `node_modules/${name}` &&
      Object.hasOwn(production, name)
    ) {
      return `${name} is a production dependency`;
    }
    if (!isPatchBump(oldEntry.version, newEntry.version)) {
      return `${name} is not a semver-patch bump`;
    }
    if (
      newEntry.resolved !== tarballUrl(name, newEntry.version) ||
      typeof newEntry.integrity !== 'string'
    ) {
      return `${name} does not resolve to its own npm registry tarball`;
    }
    if (newEntry.hasInstallScript && !oldEntry.hasInstallScript) {
      return `${name} adds an install script`;
    }
  }
  return null;
}

/** Every changed line must swap the SHA on the same action, in order. */
function isActionShaBump(patch) {
  if (typeof patch !== 'string') {
    return false;
  }
  const removed = [];
  const added = [];
  for (const line of patch.split('\n')) {
    if (!/^[+-]/.test(line)) {
      continue;
    }
    const match =
      /^[+-]\s*(?:-\s+)?uses:\s+([\w.-]+\/[\w./-]+)@[0-9a-f]{40}(?:\s+#.*)?\s*$/.exec(
        line,
      );
    if (!match) {
      return false;
    }
    (line[0] === '-' ? removed : added).push(match[1]);
  }
  return removed.length > 0 && isDeepStrictEqual(removed, added);
}

function checkPullRequest(pr, commits, repository) {
  if (pr.user?.login !== DEPENDABOT) {
    return 'author is not Dependabot';
  }
  if (pr.base?.ref !== BASE_BRANCH) {
    return `base is not ${BASE_BRANCH}`;
  }
  if (pr.head?.repo?.full_name !== repository) {
    return 'head branch is not in this repository';
  }
  if (pr.state !== 'open' || pr.draft !== false) {
    return 'PR is a draft or not open';
  }
  const trusted = commit =>
    commit.author?.login === DEPENDABOT &&
    commit.commit?.verification?.verified === true;
  if (commits.length === 0 || !commits.every(trusted)) {
    return 'PR has commits that are not verified Dependabot commits';
  }
  return null;
}

/**
 * @param {object} input
 * @param {object} input.pr REST pull request
 * @param {object[]} input.commits REST pull request commits
 * @param {object[]} input.files REST pull request files
 * @param {string} input.repository owner/repo
 * @param {(path: string, side: 'base' | 'head') => string} input.readFile
 */
function evaluatePolicy({ pr, commits, files, repository, readFile }) {
  const problem = checkPullRequest(pr, commits, repository);
  if (problem) {
    return rejected(problem);
  }
  const labels = new Set((pr.labels ?? []).map(label => label.name));
  if (!labels.has('dependencies') || !labels.has('automated')) {
    return rejected('missing the dependencies or automated label');
  }
  if (files.length === 0 || files.length !== pr.changed_files) {
    return rejected('changed file list is empty or incomplete');
  }
  if (files.some(file => file.status !== 'modified')) {
    return rejected('files were added, removed, or renamed');
  }

  const names = files.map(file => file.filename);
  if (names.every(name => /^\.github\/(workflows|actions)\//.test(name))) {
    if (!labels.has('github_actions')) {
      return rejected('missing the github_actions label');
    }
    return files.every(file => isActionShaBump(file.patch))
      ? eligible('actions')
      : rejected('workflow changes are not only action SHA bumps');
  }

  if (
    !names.includes('package-lock.json') ||
    !names.every(name => ['package.json', 'package-lock.json'].includes(name))
  ) {
    return rejected('unexpected file paths');
  }

  try {
    const read = (path, side) =>
      parseObject(readFile(path, side), `${side} ${path}`);
    let manifest = null;
    if (names.includes('package.json')) {
      manifest = read('package.json', 'head');
      const reason = checkManifest(read('package.json', 'base'), manifest);
      if (reason) {
        return rejected(reason);
      }
    }
    const reason = checkLockfile(
      read('package-lock.json', 'base'),
      read('package-lock.json', 'head'),
      manifest,
    );
    return reason ? rejected(reason) : eligible('npm');
  } catch (error) {
    return rejected(error.message);
  }
}

const rulesRequireApproval = rules =>
  rules.some(
    rule =>
      rule.type === 'pull_request' &&
      rule.parameters?.required_approving_review_count >= 1,
  );

// A strict setting proves nothing unless its own source requires a check.
const rulesRequireUpToDate = rules =>
  rules.some(
    rule =>
      rule.type === 'required_status_checks' &&
      rule.parameters?.strict_required_status_checks_policy === true &&
      rule.parameters.required_status_checks?.length > 0,
  );

const classicRequiresUpToDate = classic => {
  const settings = classic?.required_status_checks;
  return (
    settings?.strict === true &&
    (settings.contexts?.length > 0 || settings.checks?.length > 0)
  );
};

/**
 * Returns a reason when branch protection would not hold back a red or stale PR.
 *
 * @param {object[]} rules active rules for the branch
 * @param {object} branch REST branch; has classic contexts only
 * @param {object | null} classic REST branch protection, or null when unknown
 */
function checkProtection(rules, branch, classic = null) {
  const ofType = type => rules.filter(rule => rule.type === type);
  const contexts = new Set([
    ...(branch.protection?.required_status_checks?.contexts ?? []),
    ...ofType('required_status_checks').flatMap(rule =>
      (rule.parameters?.required_status_checks ?? []).map(c => c.context),
    ),
  ]);
  const missing = REQUIRED_CHECKS.filter(check => !contexts.has(check));
  if (missing.length > 0) {
    return `${BASE_BRANCH} does not require these checks: ${missing.join(', ')}`;
  }
  const needsApproval =
    rulesRequireApproval(rules) ||
    classic?.required_pull_request_reviews?.required_approving_review_count >=
      1;
  if (!needsApproval) {
    return `${BASE_BRANCH} is not confirmed to require an approval`;
  }
  const needsUpToDate =
    rulesRequireUpToDate(rules) || classicRequiresUpToDate(classic);
  return needsUpToDate
    ? null
    : `${BASE_BRANCH} is not confirmed to require branches to be up to date`;
}

function gh(args) {
  const run = spawnSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) {
    throw run.error;
  }
  if (run.status !== 0) {
    throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${run.stderr.trim()}`);
  }
  return run.stdout;
}

function main(env = process.env, runGh = gh) {
  const repository = env.GITHUB_REPOSITORY ?? '';
  const number = env.PR_NUMBER ?? '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^\d+$/.test(number)) {
    throw new Error('GITHUB_REPOSITORY and PR_NUMBER are required');
  }
  const api = path => JSON.parse(runGh(['api', `repos/${repository}/${path}`]));
  const list = path =>
    JSON.parse(
      runGh(['api', '--paginate', '--slurp', `repos/${repository}/${path}`]),
    ).flat();

  const pr = api(`pulls/${number}`);

  // Drop an earlier decision first, so an error below cannot leave auto-merge
  // enabled for a commit that was never evaluated. Human choices are kept.
  if (pr.auto_merge?.enabled_by?.login === AUTO_MERGE_ACTOR) {
    runGh(['pr', 'merge', number, '--repo', repository, '--disable-auto']);
  }

  const head = pr.head.sha;
  let mergeBase;
  const readFile = (path, side) => {
    mergeBase ??= api(`compare/${pr.base.sha}...${head}`).merge_base_commit.sha;
    const ref = side === 'base' ? mergeBase : head;
    return runGh([
      'api',
      '-H',
      'Accept: application/vnd.github.raw+json',
      `repos/${repository}/contents/${path}?ref=${ref}`,
    ]);
  };

  const result = evaluatePolicy({
    pr,
    commits: list(`pulls/${number}/commits?per_page=100`),
    files: list(`pulls/${number}/files?per_page=100`),
    repository,
    readFile,
  });
  if (!result.eligible) {
    console.log(`::notice::Left for human review: ${result.reason}`);
    return result;
  }

  const rules = list(`rules/branches/${BASE_BRANCH}?per_page=100`);
  const branch = api(`branches/${BASE_BRANCH}`);
  let classic = null;
  if (!rulesRequireApproval(rules) || !rulesRequireUpToDate(rules)) {
    // Needs "Administration" read, which GITHUB_TOKEN cannot have. A failed
    // read proves nothing, so classic details stay unknown.
    try {
      classic = api(`branches/${BASE_BRANCH}/protection`);
    } catch (error) {
      console.log(
        `::warning::Cannot read classic branch protection: ${error.message}`,
      );
    }
  }
  const gap = checkProtection(rules, branch, classic);
  if (gap) {
    console.log(`::warning::Auto-merge not enabled: ${gap}`);
    return rejected(gap);
  }

  runGh([
    'pr',
    'merge',
    number,
    '--repo',
    repository,
    '--auto',
    '--squash',
    '--match-head-commit',
    head,
  ]);
  console.log(`::notice::Auto-merge enabled (${result.reason})`);
  return result;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}

module.exports = {
  REQUIRED_CHECKS,
  checkProtection,
  evaluatePolicy,
  isCoupled,
  isPatchBump,
  main,
};
