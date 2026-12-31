'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const APPLICATION_ID = 'org.etentechfoundation.fluent';
// Joined so android-package-identity.test.cjs can ban the literal in scripts.
const RETIRED_ID = ['com', 'eten', 'fluent'].join('.');

let dir, bin, adbLog, aaptLog, apk, env;

function writeStub(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function writeAapt2(file) {
  writeStub(
    file,
    'printf "%s|%s\\n" "$0" "$*" >> "$STUB_AAPT_LOG"\nprintf "%s" "$STUB_PACKAGE"\nexit "${STUB_AAPT_EXIT:-0}"',
  );
}

function run() {
  return spawnSync('bash', ['scripts/maestro-android-e2e-up.sh'], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
}

function installs() {
  return fs
    .readFileSync(adbLog, 'utf8')
    .split('\n')
    .filter(line => /\binstall\b/.test(line));
}

function expectRefused(message) {
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
  expect(installs()).toEqual([]);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluent-e2e-up-stub-'));
  const home = path.join(dir, 'home');
  // The script puts this directory first on PATH, so real tools never run.
  bin = path.join(home, '.maestro', 'bin');
  adbLog = path.join(dir, 'adb.log');
  aaptLog = path.join(dir, 'aapt2.log');
  apk = path.join(dir, 'my app.apk');
  fs.writeFileSync(apk, 'stub');
  writeStub(
    path.join(bin, 'adb'),
    'printf "%s\\n" "$*" >> "$STUB_ADB_LOG"\ncase "$1" in devices) printf "List of devices attached\\nemulator-5554\\tdevice\\n";; esac',
  );
  env = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    TMPDIR: dir,
    MAESTRO_E2E_APK: apk,
    STUB_ADB_LOG: adbLog,
    STUB_AAPT_LOG: aaptLog,
    STUB_PACKAGE: APPLICATION_ID,
  };
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('maestro-android-e2e-up.sh', () => {
  test('installs an APK with the application ID', () => {
    writeAapt2(path.join(bin, 'aapt2'));
    const result = run();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(fs.readFileSync(aaptLog, 'utf8')).toContain(
      `|dump packagename ${apk}\n`,
    );
    expect(installs()).toEqual([`-s emulator-5554 install -r ${apk}`]);
  });

  test.each(['ANDROID_HOME', 'ANDROID_SDK_ROOT'])(
    'uses the newest build-tools aapt2 from %s when it is not on PATH',
    variable => {
      const sdk = path.join(dir, 'android sdk');
      writeAapt2(path.join(sdk, 'build-tools', '9.0.0', 'aapt2'));
      writeAapt2(path.join(sdk, 'build-tools', '36.0.0', 'aapt2'));
      env[variable] = sdk;
      expect(run().status).toBe(0);
      expect(fs.readFileSync(aaptLog, 'utf8')).toContain('/36.0.0/aapt2|');
      expect(installs()).toHaveLength(1);
    },
  );

  test.each(['Library/Android/sdk', 'Android/Sdk'])(
    'falls back to aapt2 in $HOME/%s when no SDK variable is set',
    sdk => {
      expect(env).not.toHaveProperty('ANDROID_HOME');
      expect(env).not.toHaveProperty('ANDROID_SDK_ROOT');
      const aapt2 = path.join(env.HOME, sdk, 'build-tools', '36.0.0', 'aapt2');
      writeAapt2(aapt2);
      const result = run();
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(fs.readFileSync(aaptLog, 'utf8')).toContain(
        `/${sdk}/build-tools/36.0.0/aapt2|dump packagename ${apk}\n`,
      );
      expect(installs()).toEqual([`-s emulator-5554 install -r ${apk}`]);
    },
  );

  test.each([RETIRED_ID, `${APPLICATION_ID}.debug`])(
    'refuses an APK with package %s',
    id => {
      writeAapt2(path.join(bin, 'aapt2'));
      env.STUB_PACKAGE = id;
      expectRefused(`is ${id}, expected ${APPLICATION_ID}`);
    },
  );

  test('refuses when aapt2 fails, even if it printed the right ID', () => {
    writeAapt2(path.join(bin, 'aapt2'));
    env.STUB_AAPT_EXIT = '1';
    expectRefused('could not read the package name');
  });

  test('refuses when aapt2 prints no package', () => {
    writeAapt2(path.join(bin, 'aapt2'));
    env.STUB_PACKAGE = '';
    expectRefused('could not read the package name');
  });

  test('refuses when aapt2 is not installed', () => {
    expectRefused('aapt2 not found');
  });
});
