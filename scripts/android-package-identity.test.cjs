'use strict';

const fs = require('fs');
const path = require('path');
const { renderJourney } = require('./maestro-journey.cjs');

const root = path.join(__dirname, '..');
const APPLICATION_ID = 'org.etentechfoundation.fluent';
// Joined so this file passes its own scan for the retired literal.
const RETIRED_ID = ['com', 'eten', 'fluent'].join('.');

const LAUNCH_SCRIPTS = [
  'scripts/maestro-android-e2e-up.sh',
  'scripts/maestro-android-up.sh',
  'scripts/maestro-doctor.sh',
];
// Historical evidence and generated output keep whatever ID they recorded.
const EVIDENCE = /^\.maestro\/(fixtures|test_output)\//;
// Workspace config, not a flow. The retired-literal scan still covers it.
const WORKSPACE_CONFIG = '.maestro/config.yaml';

function read(file) {
  return fs.readFileSync(path.join(root, file), 'utf8');
}

function filesUnder(dir, pattern) {
  return fs
    .readdirSync(path.join(root, dir), { recursive: true })
    .map(file => path.posix.join(dir, file.split(path.sep).join('/')))
    .filter(file => pattern.test(file) && !EVIDENCE.test(file));
}

/** Every top-level appId in the flow header (the part before `---`). */
function flowAppIds(yaml) {
  const header = yaml.split(/^---\s*$/m)[0];
  return [
    ...header.matchAll(/^appId:[ \t]*(['"]?)([^\s'"#]+)\1[ \t]*(?:#.*)?$/gm),
  ].map(match => match[2]);
}

function shellAppIds(script) {
  return [
    ...script.matchAll(/^APP_ID=(['"]?)([^\s'"#]+)\1[ \t]*(?:#.*)?$/gm),
  ].map(match => match[2]);
}

describe('Android package identity', () => {
  test('app.config.ts sets the application ID', () => {
    const ids = [
      ...read('app.config.ts').matchAll(/^\s*package:\s*(['"])(.+?)\1/gm),
    ].map(match => match[2]);
    expect(ids).toEqual([APPLICATION_ID]);
  });

  test.each(['flows', 'helpers', 'shared'])(
    'every Maestro YAML file in %s declares the application ID',
    dir => {
      const files = filesUnder(`.maestro/${dir}`, /\.ya?ml$/);
      expect(files.length).toBeGreaterThan(0);
      const wrong = files
        .map(file => ({ file, ids: flowAppIds(read(file)) }))
        .filter(({ ids }) => ids.length !== 1 || ids[0] !== APPLICATION_ID);
      expect(wrong).toEqual([]);
    },
  );

  test('no Maestro YAML sits outside the checked directories', () => {
    const stray = filesUnder('.maestro', /\.ya?ml$/).filter(
      file =>
        file !== WORKSPACE_CONFIG &&
        !/^\.maestro\/(flows|helpers|shared)\//.test(file),
    );
    expect(stray).toEqual([]);
  });

  test.each(LAUNCH_SCRIPTS)('%s sets APP_ID to the application ID', file => {
    expect(shellAppIds(read(file))).toEqual([APPLICATION_ID]);
  });

  test('the generated ordered journey declares the application ID', () => {
    expect(flowAppIds(renderJourney([]))).toEqual([APPLICATION_ID]);
  });

  test('no active script or flow contains the retired ID', () => {
    const active = /\.(sh|py|js|cjs|mjs|ya?ml)$/;
    const files = [
      ...filesUnder('scripts', active),
      ...filesUnder('.maestro', active),
    ];
    expect(files.filter(file => read(file).includes(RETIRED_ID))).toEqual([]);
  });

  test.each([
    ['unquoted', 'appId: a.b\n---\n', ['a.b']],
    ['single-quoted', "appId: 'a.b'\n---\n", ['a.b']],
    ['double-quoted', 'appId: "a.b" # note\n---\n', ['a.b']],
    ['missing', 'tags:\n  - smoke\n---\n- launchApp\n', []],
    ['commented out', '# appId: a.b\n---\n', []],
    ['only after the header', 'tags: []\n---\nappId: a.b\n', []],
  ])('flow header parsing: %s', (_label, yaml, expected) => {
    expect(flowAppIds(yaml)).toEqual(expected);
  });

  test.each(['APP_ID=a.b', "APP_ID='a.b'", 'APP_ID="a.b"'])(
    'shell parsing accepts %s',
    line => {
      expect(shellAppIds(`${line}\n`)).toEqual(['a.b']);
    },
  );
});
