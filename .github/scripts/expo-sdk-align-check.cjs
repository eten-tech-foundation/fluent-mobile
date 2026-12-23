#!/usr/bin/env node
'use strict';

/**
 * Online drift check for expo-sdk-align.yml. Fails closed: any output that is
 * not a recognised clean or dirty result, or an Expo/RN line change, exits 1
 * before the workflow changes any dependency or requests a token.
 *
 * Schema of `expo install --check --json` (@expo/cli checkPackages):
 *   clean: exit 0, {"dependencies":[],"upToDate":true}
 *   dirty: exit 1, {"dependencies":[{packageName, packageType,
 *          expectedVersionOrRange, actualVersion}],"upToDate":false}
 * A CLI crash also exits 1, so the exit code alone cannot identify drift.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');

// The CLI falls back to local data (and can report clean) with only a warning.
const FALLBACK_WARNING =
  /offline|unreliable|unable to reach|local dependency map/i;

function majorMinor(name, version, pattern) {
  const match = pattern.exec(version ?? '');
  if (!match) {
    throw new Error(`Unsupported ${name} version: ${JSON.stringify(version)}`);
  }
  return `${match[1]}.${match[2]}`;
}

// Expo may be exact or tilde. RN must be exact: its Jest preset and TS config
// are pinned to the same patch.
const LINE_PATTERNS = {
  expo: /^~?(\d+)\.(\d+)\.\d+$/,
  'react-native': /^(\d+)\.(\d+)\.\d+$/,
};

const RN_COMPANIONS = [
  '@react-native/jest-preset',
  '@react-native/typescript-config',
];

function evaluateCheck({ status, stdout, stderr }, manifest) {
  if (FALLBACK_WARNING.test(stderr)) {
    throw new Error('Expo CLI did not validate against the online SDK map');
  }

  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error(`Expo CLI did not return JSON (exit ${status})`);
  }

  const dependencies = result?.dependencies;
  if (!Array.isArray(dependencies)) {
    throw new Error('Expo CLI JSON has no dependencies array');
  }
  if (status === 0 && result.upToDate === true && dependencies.length === 0) {
    return { drift: false, reactNative: '', dependencies };
  }
  if (status !== 1 || result.upToDate !== false || dependencies.length === 0) {
    throw new Error(`Inconsistent Expo CLI result (exit ${status})`);
  }

  for (const dep of dependencies) {
    const valid =
      ['dependencies', 'devDependencies'].includes(dep?.packageType) &&
      typeof manifest[dep.packageType]?.[dep.packageName] === 'string' &&
      typeof dep.expectedVersionOrRange === 'string' &&
      dep.expectedVersionOrRange !== '' &&
      typeof dep.actualVersion === 'string';
    if (!valid) {
      throw new Error(`Invalid dependency entry: ${JSON.stringify(dep)}`);
    }

    const pattern = LINE_PATTERNS[dep.packageName];
    if (pattern) {
      const current = manifest.dependencies[dep.packageName];
      const before = majorMinor(dep.packageName, current, pattern);
      const after = majorMinor(
        dep.packageName,
        dep.expectedVersionOrRange,
        pattern,
      );
      if (before !== after) {
        throw new Error(
          `${dep.packageName} would move from ${before} to ${after}. This needs a human ticket.`,
        );
      }
    }
  }

  const reactNative =
    dependencies.find(dep => dep.packageName === 'react-native')
      ?.expectedVersionOrRange ?? '';
  return { drift: true, reactNative, dependencies };
}

/**
 * `expo install --fix` can resolve the SDK map again after it updates Expo, so
 * the final RN patch may differ from the one the companions were pre-staged at.
 */
function checkCompanionPins(manifest) {
  const reactNative = manifest.dependencies?.['react-native'];
  majorMinor('react-native', reactNative, LINE_PATTERNS['react-native']);

  const mismatched = RN_COMPANIONS.filter(
    name => manifest.devDependencies?.[name] !== reactNative,
  );
  if (mismatched.length > 0) {
    const found = mismatched
      .map(name => `${name}@${manifest.devDependencies?.[name] ?? 'missing'}`)
      .join(', ');
    throw new Error(
      `RN companions must be pinned to react-native ${reactNative}. Found ${found}. Aborting without a PR.`,
    );
  }
  return reactNative;
}

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
}

function main() {
  if (process.argv[2] === '--companions') {
    const reactNative = checkCompanionPins(readManifest());
    console.log(`RN companions match react-native ${reactNative}`);
    return;
  }

  const env = {
    ...process.env,
    CI: '1',
    EXPO_NO_DOTENV: '1',
    EXPO_NO_TELEMETRY: '1',
  };
  delete env.EXPO_OFFLINE;

  const cli = path.join(root, 'node_modules', 'expo', 'bin', 'cli');
  const run = spawnSync(
    process.execPath,
    [cli, 'install', '--check', '--json'],
    { cwd: root, env, encoding: 'utf8', timeout: 5 * 60 * 1000 },
  );
  if (run.error) {
    throw run.error;
  }
  process.stderr.write(run.stderr);

  const { drift, reactNative, dependencies } = evaluateCheck(
    run,
    readManifest(),
  );

  for (const dep of dependencies) {
    console.log(
      `${dep.packageName}: ${dep.actualVersion} -> ${dep.expectedVersionOrRange}`,
    );
  }
  console.log(`drift=${drift}`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `drift=${drift}\nreact_native=${reactNative}\n`,
    );
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}

module.exports = { checkCompanionPins, evaluateCheck };
