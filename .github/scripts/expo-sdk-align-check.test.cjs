const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  checkCompanionPins,
  evaluateCheck,
} = require('./expo-sdk-align-check.cjs');

const PRESET = '@react-native/jest-preset';
const TS_CONFIG = '@react-native/typescript-config';

const finalManifest = ({
  expo = '~58.1.9',
  rn = '0.88.3',
  preset = rn,
  tsConfig = rn,
} = {}) => ({
  dependencies: { expo, 'react-native': rn },
  devDependencies: { [PRESET]: preset, [TS_CONFIG]: tsConfig },
});

const manifest = {
  dependencies: { expo: '~58.1.4', 'react-native': '0.88.2' },
  devDependencies: { 'jest-expo': '~58.0.17' },
};

const dep = (packageName, expectedVersionOrRange, extra = {}) => ({
  packageName,
  packageType: 'dependencies',
  expectedVersionOrRange,
  actualVersion: '1.0.0',
  ...extra,
});

const dirty = (...dependencies) => ({
  status: 1,
  stdout: JSON.stringify({ dependencies, upToDate: false }, null, 2),
  stderr: '',
});

const clean = {
  status: 0,
  stdout: '{"dependencies":[],"upToDate":true}\n',
  stderr: '',
};

describe('evaluateCheck', () => {
  it('reports a clean tree as no drift', () => {
    expect(evaluateCheck(clean, manifest)).toMatchObject({
      drift: false,
      reactNative: '',
    });
  });

  it('accepts patch drift and returns the exact RN version to pre-stage', () => {
    const run = dirty(
      dep('expo', '~58.1.9'),
      dep('react-native', '0.88.3'),
      dep('jest-expo', '~58.0.18', { packageType: 'devDependencies' }),
    );
    expect(evaluateCheck(run, manifest)).toMatchObject({
      drift: true,
      reactNative: '0.88.3',
    });
  });

  it('does not pre-stage RN packages when RN is not proposed', () => {
    const run = dirty(
      dep('jest-expo', '~58.0.18', { packageType: 'devDependencies' }),
    );
    expect(evaluateCheck(run, manifest)).toMatchObject({
      drift: true,
      reactNative: '',
    });
  });

  it.each([
    ['Expo minor', dep('expo', '~58.2.0')],
    ['Expo major', dep('expo', '~59.0.0')],
    ['RN minor', dep('react-native', '0.89.0')],
    ['RN major', dep('react-native', '1.88.2')],
  ])('blocks %s drift', (_name, proposal) => {
    expect(() => evaluateCheck(dirty(proposal), manifest)).toThrow(
      'needs a human ticket',
    );
  });

  it.each([
    ['open Expo range', dep('expo', '>=58.1.4')],
    ['caret Expo range', dep('expo', '^58.1.5')],
    ['RN range', dep('react-native', '~0.88.3')],
    ['RN prerelease', dep('react-native', '0.88.3-rc.0')],
  ])('rejects an ambiguous %s', (_name, proposal) => {
    expect(() => evaluateCheck(dirty(proposal), manifest)).toThrow(
      'Unsupported',
    );
  });

  it.each([
    ['empty output', { ...clean, stdout: '' }],
    ['CLI crash', { status: 1, stdout: '', stderr: 'Error: boom' }],
    ['log noise', { ...clean, stdout: `env: load .env\n${clean.stdout}` }],
    ['null JSON', { ...clean, stdout: 'null' }],
    ['clean JSON with failing exit', { ...clean, status: 1 }],
    [
      'drift JSON with success exit',
      { ...dirty(dep('expo', '~58.1.9')), status: 0 },
    ],
    ['drift JSON without entries', dirty()],
    ['killed process', { ...clean, status: null }],
    ['malformed entry', dirty({ packageName: 'expo' })],
    ['package missing from manifest', dirty(dep('unknown', '1.0.0'))],
    [
      'offline fallback',
      {
        ...clean,
        stderr: 'Dependency validation is unreliable in offline-mode',
      },
    ],
    [
      'local map fallback',
      { ...clean, stderr: 'Unable to reach well-known versions endpoint.' },
    ],
  ])('fails closed on %s', (_name, run) => {
    expect(() => evaluateCheck(run, manifest)).toThrow();
  });
});

describe('checkCompanionPins', () => {
  it('accepts companions pinned to the final RN version', () => {
    expect(checkCompanionPins(finalManifest())).toBe('0.88.3');
  });

  it.each([
    ['preset', { preset: '0.88.2' }, [PRESET]],
    ['TS config', { tsConfig: '0.88.2' }, [TS_CONFIG]],
    [
      'both companions',
      { preset: '0.88.2', tsConfig: '0.88.2' },
      [PRESET, TS_CONFIG],
    ],
    ['ranged preset', { preset: '^0.88.3' }, [PRESET]],
    ['missing TS config', { tsConfig: null }, [TS_CONFIG]],
  ])('rejects a mismatched %s', (_name, overrides, names) => {
    const run = () => checkCompanionPins(finalManifest(overrides));
    names.forEach(name => expect(run).toThrow(`${name}@`));
  });

  it.each(['~0.88.3', undefined])('rejects a non-exact RN: %s', rn => {
    const candidate = finalManifest({ preset: rn, tsConfig: rn });
    candidate.dependencies['react-native'] = rn;
    expect(() => checkCompanionPins(candidate)).toThrow('Unsupported');
  });
});

describe('expo-sdk-align workflow contract', () => {
  const yaml = fs.readFileSync(
    path.join(__dirname, '..', 'workflows', 'expo-sdk-align.yml'),
    'utf8',
  );
  const steps = yaml.split(/^ {6}- name: /m).slice(1);
  const step = name => steps.find(s => s.startsWith(name));

  it('lets a failed drift check stop the job', () => {
    expect(step('Check for upstream drift')).not.toContain('continue-on-error');
  });

  it.each([
    'Create GitHub App token',
    'Resolve PR authoring token',
    'Create or update alignment PR',
  ])('skips "%s" on a dry run or a clean tree', name => {
    expect(step(name)).toContain(
      "if: steps.check.outputs.drift == 'true' && !inputs.dry_run\n",
    );
  });

  it('uses credentials only in the guarded steps', () => {
    const withSecrets = steps
      .filter(s => s.includes('secrets.'))
      .map(s => s.split('\n')[0]);
    expect(withSecrets).toEqual([
      'Create GitHub App token',
      'Resolve PR authoring token',
    ]);
  });

  const RECORD = 'Record current Expo and RN ranges';
  const CHECK = 'Check for upstream drift';
  const PRE_STAGE = 'Pre-stage RN Jest preset and TS config';
  const FIX = 'Align with expo install --fix';
  const LINE_GUARD = 'Abort if Expo or RN major/minor would change';
  const PIN_GUARD = 'Require RN companion pins to match final RN';
  const DOCTOR = 'Run full online expo-doctor';
  const APP_TOKEN = 'Create GitHub App token';
  const TOKEN = 'Resolve PR authoring token';
  const PR = 'Create or update alignment PR';

  const DRIFT_IF = "steps.check.outputs.drift == 'true'";
  const EXPO_GUARD = 'guard expo "$BEFORE_EXPO"';
  const RN_GUARD = 'guard react-native "$BEFORE_RN"';
  const PRESET_PIN = `"${PRESET}@\${RN_VERSION}"`;
  const TS_CONFIG_PIN = `"${TS_CONFIG}@\${RN_VERSION}"`;

  const indexOf = (list, name) => list.findIndex(s => s.startsWith(name));
  // Trimmed lines without comments, so prose cannot satisfy an assertion.
  const linesOf = text =>
    (text ?? '')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#'));
  const conditionOf = text =>
    linesOf(text)
      .find(line => line.startsWith('if: '))
      ?.slice(4);

  function violations(list) {
    const at = name => indexOf(list, name);
    const lines = name => linesOf(list[at(name)]);
    const credentials = list.findIndex(s =>
      /secrets\.|steps\.(app-)?token\.|create-github-app-token@|create-pull-request@/.test(
        s,
      ),
    );
    const ordered = (...positions) =>
      positions.every((p, i) => p >= 0 && (i === 0 || positions[i - 1] < p));
    const blocking = name =>
      conditionOf(list[at(name)]) === DRIFT_IF &&
      !lines(name).some(line => line.startsWith('continue-on-error'));
    const preStage = lines(PRE_STAGE).join(' ').replace(/ \\ /g, ' ');

    const rules = {
      'RN drift is the sole pre-stage trigger':
        conditionOf(list[at(PRE_STAGE)]) ===
        "steps.check.outputs.react_native != ''",
      'pre-stage uses the proposed RN version': lines(PRE_STAGE).includes(
        'RN_VERSION: ${{ steps.check.outputs.react_native }}',
      ),
      'pre-stage pins both companions exactly': preStage.endsWith(
        `npm install --save-dev --save-exact ${PRESET_PIN} ${TS_CONFIG_PIN}`,
      ),
      'baseline, then check, then pre-stage, then fix': ordered(
        at(RECORD),
        at(CHECK),
        at(PRE_STAGE),
        at(FIX),
      ),
      'fix blocks on drift': blocking(FIX),
      'fix step runs expo install --fix': lines(FIX).includes(
        'npx --no-install expo install --fix',
      ),
      'line guard is between fix and credentials':
        ordered(at(FIX), at(LINE_GUARD), credentials) && blocking(LINE_GUARD),
      'line guard checks Expo': lines(LINE_GUARD).includes(EXPO_GUARD),
      'line guard checks RN': lines(LINE_GUARD).includes(RN_GUARD),
      'pin guard is between fix and doctor/credentials':
        ordered(at(FIX), at(PIN_GUARD), at(DOCTOR), credentials) &&
        blocking(PIN_GUARD),
      'pin guard runs the companion check': lines(PIN_GUARD).includes(
        'run: node .github/scripts/expo-sdk-align-check.cjs --companions',
      ),
      'no step overrides failure': !list.some(s =>
        /always\(|failure\(|cancelled\(/.test(conditionOf(s) ?? ''),
      ),
    };
    return Object.keys(rules).filter(rule => !rules[rule]);
  }

  const without = name => steps.filter(s => !s.startsWith(name));
  const moveBefore = (name, target) => {
    const list = without(name);
    list.splice(indexOf(list, target), 0, step(name));
    return list;
  };
  const edit = (name, from, to) => {
    expect(step(name)).toContain(from);
    return steps.map(s => (s.startsWith(name) ? s.replace(from, () => to) : s));
  };

  it('pre-stages, fixes, and guards in a safe order', () => {
    expect(violations(steps)).toEqual([]);
  });

  it.each([
    [
      'pre-stage triggered by any drift',
      'sole pre-stage trigger',
      () => edit(PRE_STAGE, "steps.check.outputs.react_native != ''", DRIFT_IF),
    ],
    [
      'pre-stage trigger widened',
      'sole pre-stage trigger',
      () =>
        edit(
          PRE_STAGE,
          "react_native != ''",
          `react_native != '' || ${DRIFT_IF}`,
        ),
    ],
    [
      'pre-stage uses the old RN version',
      'proposed RN version',
      () => edit(PRE_STAGE, '{{ steps.check', '{{ steps.before'),
    ],
    ['pre-stage removed', 'then pre-stage', () => without(PRE_STAGE)],
    [
      'pre-stage moved before check',
      'then check, then pre-stage',
      () => moveBefore(PRE_STAGE, CHECK),
    ],
    [
      'pre-stage moved after fix',
      'then pre-stage',
      () => moveBefore(PRE_STAGE, LINE_GUARD),
    ],
    [
      'baseline moved after fix',
      'baseline',
      () => moveBefore(RECORD, LINE_GUARD),
    ],
    [
      'preset pin removed',
      'pins both companions',
      () => edit(PRE_STAGE, `${PRESET_PIN} \\\n`, '\\\n'),
    ],
    [
      'TS config pin removed',
      'pins both companions',
      () => edit(PRE_STAGE, TS_CONFIG_PIN, ''),
    ],
    [
      'preset pin loosened',
      'pins both companions',
      () => edit(PRE_STAGE, `${PRESET}@$`, `${PRESET}@^$`),
    ],
    [
      'TS config pin hardcoded',
      'pins both companions',
      () =>
        edit(PRE_STAGE, `${TS_CONFIG}@\${RN_VERSION}`, `${TS_CONFIG}@0.88.2`),
    ],
    ['fix removed', 'expo install --fix', () => without(FIX)],
    [
      'fix condition inverted',
      'fix blocks on drift',
      () => edit(FIX, DRIFT_IF, "steps.check.outputs.drift == 'false'"),
    ],
    ['line guard removed', 'line guard is between', () => without(LINE_GUARD)],
    [
      'line guard moved before fix',
      'line guard is between',
      () => moveBefore(LINE_GUARD, FIX),
    ],
    [
      'line guard moved after app token',
      'line guard is between',
      () => moveBefore(LINE_GUARD, TOKEN),
    ],
    [
      'line guard made non-blocking',
      'line guard is between',
      () => edit(LINE_GUARD, 'env:', 'continue-on-error: true\n        env:'),
    ],
    [
      'Expo guard removed',
      'checks Expo',
      () => edit(LINE_GUARD, EXPO_GUARD, ''),
    ],
    ['RN guard removed', 'checks RN', () => edit(LINE_GUARD, RN_GUARD, '')],
    ['pin guard removed', 'pin guard is between', () => without(PIN_GUARD)],
    [
      'pin guard moved before fix',
      'pin guard is between',
      () => moveBefore(PIN_GUARD, FIX),
    ],
    [
      'pin guard moved after doctor',
      'pin guard is between',
      () => moveBefore(PIN_GUARD, APP_TOKEN),
    ],
    [
      'pin guard moved after app token',
      'pin guard is between',
      () => moveBefore(PIN_GUARD, TOKEN),
    ],
    [
      'pin guard failure ignored',
      'companion check',
      () => edit(PIN_GUARD, '--companions', '--companions || true'),
    ],
    [
      'token step runs after failure',
      'overrides failure',
      () => edit(TOKEN, `if: ${DRIFT_IF}`, `if: always() && ${DRIFT_IF}`),
    ],
  ])('detects %s', (_name, rule, mutate) => {
    expect(violations(mutate())).toEqual(
      expect.arrayContaining([expect.stringContaining(rule)]),
    );
  });

  describe('post-install steps run locally', () => {
    let dir;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'expo-sdk-align-'));
      const scripts = path.join(dir, '.github', 'scripts');
      fs.mkdirSync(scripts, { recursive: true });
      fs.copyFileSync(
        path.join(__dirname, 'expo-sdk-align-check.cjs'),
        path.join(scripts, 'expo-sdk-align-check.cjs'),
      );
      fs.mkdirSync(path.join(dir, 'bin'));
      fs.writeFileSync(path.join(dir, 'bin', 'npm'), '#!/bin/sh\nexit 0\n', {
        mode: 0o755,
      });
    });

    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const scriptOf = text => {
      const [, inline, block] =
        /^ {8}run: (?:\|\n((?: {10}.*\n|\n)+)|(.*))/m.exec(text) ?? [];
      return inline ? inline.replace(/^ {10}/gm, '') : block;
    };

    // Runs the real scripts after --fix with a stub npm, stopping at the first
    // failure as Actions does. Action steps are recorded, never executed.
    function reachedSteps(candidate) {
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify(candidate),
      );
      const reached = [];
      for (const text of steps.slice(indexOf(steps, FIX) + 1)) {
        if (conditionOf(text).endsWith('&& inputs.dry_run')) {
          continue;
        }
        reached.push(text.split('\n')[0]);
        const script = scriptOf(text);
        if (!script) {
          continue;
        }
        const run = spawnSync('bash', ['-e', '-c', script], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            PATH: [
              path.join(dir, 'bin'),
              path.dirname(process.execPath),
              process.env.PATH,
            ].join(path.delimiter),
            BEFORE_EXPO: '~58.1.4',
            BEFORE_RN: '0.88.2',
            PAT: 'dummy',
            GITHUB_OUTPUT: path.join(dir, 'output'),
          },
        });
        if (run.status !== 0) {
          break;
        }
      }
      return reached;
    }

    it('reaches the token and PR steps when everything matches', () => {
      expect(reachedSteps(finalManifest())).toEqual([
        LINE_GUARD,
        PIN_GUARD,
        DOCTOR,
        APP_TOKEN,
        TOKEN,
        PR,
      ]);
    });

    it.each([
      ['preset', { preset: '0.88.2' }],
      ['TS config', { tsConfig: '0.88.2' }],
      ['both companions', { preset: '0.88.2', tsConfig: '0.88.2' }],
    ])('stops at the pin guard on a mismatched %s', (_name, overrides) => {
      expect(reachedSteps(finalManifest(overrides))).toEqual([
        LINE_GUARD,
        PIN_GUARD,
      ]);
    });

    it.each([
      ['Expo', { expo: '~58.2.0' }],
      ['RN', { rn: '0.89.0' }],
    ])('stops at the line guard on %s minor drift', (_name, overrides) => {
      expect(reachedSteps(finalManifest(overrides))).toEqual([LINE_GUARD]);
    });
  });
});
