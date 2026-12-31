/**
 * Ownership split contract for .github/dependabot.yml (#424): Expo/RN-coupled
 * packages belong to expo-sdk-align.yml, so Dependabot must ignore them.
 *
 * Dual-runner: Jest CI + `node --test` standalone (needs `npm ci`).
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { describe, it } =
  typeof jest !== 'undefined'
    ? { describe: global.describe, it: global.it }
    : require('node:test');

const root = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const manifest = JSON.parse(read('package.json'));
const bundled = JSON.parse(read('node_modules/expo/bundledNativeModules.json'));
const installed = { ...manifest.dependencies, ...manifest.devDependencies };

const unquote = text => text.trim().replace(/^'(.*)'$/, '$1');

/** Lines of `key:` at `indent`, up to the next line at the same depth. */
function block(lines, key, indent) {
  const pad = ' '.repeat(indent);
  const start = lines.indexOf(`${pad}${key}:`);
  assert.notEqual(start, -1, `${key} block not found`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => !line.startsWith(`${pad} `));
  return end === -1 ? rest : rest.slice(0, end);
}

// Reads the fixed layout of this file only. A YAML parser is not a direct
// dependency, and an unexpected line throws instead of being skipped.
function parseUpdate(ecosystem) {
  const lines = read('.github/dependabot.yml')
    .split('\n')
    .filter(line => line.trim() && !line.trim().startsWith('#'));
  const start = lines.indexOf(`  - package-ecosystem: '${ecosystem}'`);
  assert.notEqual(start, -1, `${ecosystem} update not found`);
  const next = lines.findIndex((l, i) => i > start && l.startsWith('  - '));
  const update = lines.slice(start + 1, next === -1 ? undefined : next);

  const ignore = [];
  if (update.includes('    ignore:')) {
    for (const line of block(update, 'ignore', 4)) {
      const name = /^ {6}- dependency-name: (.+)$/.exec(line);
      const key = /^ {8}(versions|update-types):$/.exec(line);
      const item = /^ {10}- (.+)$/.exec(line);
      if (name) {
        ignore.push({ name: unquote(name[1]) });
      } else if (key) {
        ignore.at(-1)[key[1]] = [];
      } else if (item) {
        Object.values(ignore.at(-1)).at(-1).push(unquote(item[1]));
      } else {
        throw new Error(`Unexpected ignore line: ${line}`);
      }
    }
  }
  const groups = block(update, 'groups', 4)
    .map(line => /^ {6}([\w-]+):$/.exec(line)?.[1])
    .filter(Boolean);
  const labels = block(update, 'labels', 4).map(line =>
    unquote(line.replace(/^\s*- /, '')),
  );
  return { ignore, groups, labels };
}

const npm = parseUpdate('npm');
const actions = parseUpdate('github-actions');

const matches = (pattern, name) =>
  new RegExp(
    `^${pattern
      .split('*')
      .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
  ).test(name);

const fullyIgnored = name =>
  npm.ignore.some(
    rule =>
      !rule.versions && !rule['update-types'] && matches(rule.name, name),
  );

const holdFor = name => npm.ignore.find(rule => rule.name === name);

describe('Expo/RN ownership', () => {
  const coupled = [
    ...Object.keys(bundled).filter(name => name in installed),
    'expo',
    'babel-preset-expo',
    'react-test-renderer',
    '@react-native/jest-preset',
    '@react-native/typescript-config',
    // Managed by Expo's remote `relatedPackages`, not bundledNativeModules.json.
    'jest',
    'typescript',
    '@types/jest',
    '@types/react',
  ];

  it('finds bundled native modules to check', () => {
    assert.ok(coupled.includes('react-native-screens'));
    assert.ok(coupled.includes('@react-native-community/netinfo'));
  });

  it('ignores every update of every coupled package', () => {
    assert.deepEqual(
      coupled.filter(name => !fullyIgnored(name)),
      [],
    );
  });

  it('ignores whole Expo and RN families', () => {
    for (const name of ['expo-new-module', '@expo/cli', '@react-native/x']) {
      assert.ok(fullyIgnored(name), name);
    }
  });

  it('leaves only react-native-svg-transformer of react-native-* to Dependabot', () => {
    const family = Object.keys(installed).filter(name =>
      /^(react-native(-|$)|@react-native\/)/.test(name),
    );
    assert.deepEqual(
      family.filter(name => !fullyIgnored(name)),
      ['react-native-svg-transformer'],
    );
    // No partial rule (versions / update-types) may hold it back either.
    assert.deepEqual(
      npm.ignore.filter(rule =>
        matches(rule.name, 'react-native-svg-transformer'),
      ),
      [],
    );
  });

  it('leaves independent packages to Dependabot', () => {
    for (const name of [
      '@tanstack/react-query',
      '@noble/hashes',
      'eslint',
      'prettier',
      '@babel/core',
      '@jest/globals',
      '@typescript-eslint/parser',
    ]) {
      assert.ok(!fullyIgnored(name), name);
    }
  });
});

describe('groups and labels', () => {
  it('keeps only the non-Expo npm groups', () => {
    assert.deepEqual(npm.groups, [
      'navigation',
      'testing',
      'dev-tools',
      'tanstack',
    ]);
    assert.deepEqual(npm.labels, ['dependencies', 'automated']);
  });

  it('keeps the GitHub Actions groups', () => {
    assert.deepEqual(actions.groups, [
      'github-actions',
      'github-actions-security',
    ]);
    assert.deepEqual([...actions.labels].sort(), [
      'automated',
      'dependencies',
      'github_actions',
    ]);
  });
});

describe('intentional holds', () => {
  for (const name of [
    '@op-engineering/op-sqlite',
    'jest-*',
    '@jest/*',
    '@testing-library/react-native',
    '@babel/core',
    '@babel/preset-env',
    '@babel/runtime',
    'eslint',
    'eslint-*',
    '@typescript-eslint/*',
    'lucide-react-native',
  ]) {
    it(`holds ${name} majors`, () => {
      assert.deepEqual(holdFor(name)?.['update-types'], [
        'version-update:semver-major',
      ]);
    });
  }
});
