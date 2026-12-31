'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  STARTUP_MARKS,
  filterStartupTraceLines,
  formatMarkdownSummary,
  loadRunsFromDir,
  parseAmStartOutput,
  parseCliArgs,
  parseStartupTraceLog,
  percentile,
  runMeasurements,
  summarizeRuns,
} = require('./measure-cold-start.cjs');

const MONO_BASE = 5000;
const WALL_BASE = 1790000000000;
const LOGCAT_PREFIX = '12-28 16:20:00.123  4321  4350 I ReactNativeJS: ';
const EMPTY_STATS = { count: 0, p50: null, p95: null };

/** One logcat line in the format `emit()` writes in startupTrace.ts. */
function traceLine(name, ms, context) {
  const json = context === undefined ? '' : ` ${JSON.stringify(context)}`;
  return `${LOGCAT_PREFIX}[StartupTrace] ${name} t=${ms.toFixed(1)}ms mono=${(
    MONO_BASE + ms
  ).toFixed(1)} wall=${WALL_BASE + ms}${json}`;
}

function mark(name, sinceEntryMs, context = null) {
  return {
    name,
    sinceEntryMs,
    monotonicMs: MONO_BASE + sinceEntryMs,
    wallMs: WALL_BASE + sinceEntryMs,
    context,
  };
}

/** Builds a run from `{ markName: ms }` or `{ markName: [ms, context] }`. */
function makeRun(times, totalTimeMs = null) {
  const marks = {};
  for (const [name, value] of Object.entries(times)) {
    const [ms, context] = Array.isArray(value) ? value : [value, null];
    marks[name] = mark(name, ms, context);
  }
  return {
    marks,
    amStart: { launchState: 'COLD', totalTimeMs, waitTimeMs: null },
  };
}

function returningUserRun() {
  return makeRun(
    {
      js_entry: 0,
      db_open: 40,
      migrations_done: 60,
      paused_takes_cleared: [70, { removed: 0 }],
      session_restored: [100, { authenticated: true }],
      app_tree_render: 110,
      route_group_mounted: 130,
      splash_hide_requested: [300, { reason: 'home:content' }],
      splash_hidden: 320,
      home_mount: 150,
      chapters_read: [200, { count: 3 }],
      books_read: [210, { count: 1 }],
      first_content_commit: [350, { kind: 'content', nextUpReady: false }],
      nextup_ready: [425, { hero: true, after: 2 }],
      health_resolved: [600, { isOnline: true }],
      metadata_refresh_complete: [900, { reachedServer: true }],
      tier1_complete: 1200,
    },
    800,
  );
}

function signedOutRun() {
  return makeRun(
    {
      js_entry: 0,
      db_open: 40,
      migrations_done: 60,
      session_restored: [100, { authenticated: false }],
      app_tree_render: 110,
      splash_hide_requested: [180, { reason: 'auth' }],
      splash_hidden: 200,
    },
    500,
  );
}

function lineContaining(markdown, text) {
  const line = markdown.split('\n').find(l => l.includes(text));
  if (line === undefined) {
    throw new Error(`No line containing "${text}" in:\n${markdown}`);
  }
  return line;
}

describe('STARTUP_MARKS', () => {
  it('stays in sync with the StartupMark union in the app', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'utils', 'startupTrace.ts'),
      'utf8',
    );
    const union = source.match(/export type StartupMark =([^;]+);/);
    expect(union).not.toBeNull();
    const names = [...union[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
    expect(STARTUP_MARKS).toEqual(names);
  });
});

describe('parseStartupTraceLog', () => {
  it('returns no marks for an empty log', () => {
    expect(parseStartupTraceLog('')).toEqual({ marks: {}, rawCount: 0 });
  });

  it('parses timings and JSON context', () => {
    const log =
      `${LOGCAT_PREFIX}[StartupTrace] first_content_commit ` +
      't=123.5ms mono=5123.5 wall=1790000000123 ' +
      '{"kind":"content","chapters":3,"nextUpReady":true}';
    expect(parseStartupTraceLog(log)).toEqual({
      marks: {
        first_content_commit: {
          name: 'first_content_commit',
          sinceEntryMs: 123.5,
          monotonicMs: 5123.5,
          wallMs: 1790000000123,
          context: { kind: 'content', chapters: 3, nextUpReady: true },
        },
      },
      rawCount: 1,
    });
  });

  it('sets context to null when the line has none', () => {
    const { marks } = parseStartupTraceLog(traceLine('db_open', 40));
    expect(marks.db_open).toEqual(mark('db_open', 40));
  });

  it('parses lines without a logcat prefix and with CRLF endings', () => {
    const log = [
      '[StartupTrace] js_entry t=0.0ms mono=5000.0 wall=1790000000000',
      '[StartupTrace] session_restored t=100.0ms mono=5100.0 wall=1790000000100 {"authenticated":true}',
      '',
    ].join('\r\n');
    const { marks, rawCount } = parseStartupTraceLog(log);
    expect(rawCount).toBe(2);
    expect(marks.js_entry).toEqual(mark('js_entry', 0));
    expect(marks.session_restored).toEqual(
      mark('session_restored', 100, { authenticated: true }),
    );
  });

  it('ignores unrelated and incomplete lines', () => {
    const log = [
      '--------- beginning of main',
      `${LOGCAT_PREFIX}Running "main"`,
      `${LOGCAT_PREFIX}db_open t=1.0ms mono=1.0 wall=1`,
      `${LOGCAT_PREFIX}[StartupTrace] db_open`,
      traceLine('js_entry', 0),
    ].join('\n');
    const { marks, rawCount } = parseStartupTraceLog(log);
    expect(Object.keys(marks)).toEqual(['js_entry']);
    expect(rawCount).toBe(1);
  });

  it('keeps the timing when the JSON context is malformed', () => {
    const log = [
      `${traceLine('chapters_read', 200)} {"count":`,
      traceLine('books_read', 210, { count: 1 }),
    ].join('\n');
    const { marks, rawCount } = parseStartupTraceLog(log);
    expect(rawCount).toBe(2);
    expect(marks.chapters_read).toEqual(mark('chapters_read', 200));
    expect(marks.books_read).toEqual(mark('books_read', 210, { count: 1 }));
  });

  it('keeps the first duplicate and counts every trace line', () => {
    const log = [
      traceLine('home_mount', 150, { kind: 'first' }),
      traceLine('home_mount', 90, { kind: 'second' }),
    ].join('\n');
    const { marks, rawCount } = parseStartupTraceLog(log);
    expect(marks.home_mount).toEqual(
      mark('home_mount', 150, { kind: 'first' }),
    );
    expect(rawCount).toBe(2);
  });

  it('parses every mark from a returning-user launch', () => {
    const run = returningUserRun();
    const log = Object.values(run.marks)
      .map(m => traceLine(m.name, m.sinceEntryMs, m.context ?? undefined))
      .join('\n');
    expect(parseStartupTraceLog(log)).toEqual({
      marks: run.marks,
      rawCount: 17,
    });
  });
});

describe('parseAmStartOutput', () => {
  it('parses a cold launch', () => {
    const output = [
      'Starting: Intent { cmp=org.etentechfoundation.fluent/.MainActivity }',
      'Status: ok',
      'LaunchState: COLD',
      'Activity: org.etentechfoundation.fluent/.MainActivity',
      'TotalTime: 812',
      'WaitTime: 830',
      'Complete',
    ].join('\n');
    expect(parseAmStartOutput(output)).toEqual({
      launchState: 'COLD',
      totalTimeMs: 812,
      waitTimeMs: 830,
    });
  });

  it('accepts CRLF output and preserves zero timings', () => {
    expect(
      parseAmStartOutput('LaunchState: HOT\r\nTotalTime: 0\r\nWaitTime: 4\r\n'),
    ).toEqual({ launchState: 'HOT', totalTimeMs: 0, waitTimeMs: 4 });
  });

  it('returns null only for the fields that are missing', () => {
    expect(parseAmStartOutput('Status: ok\nTotalTime: 812\n')).toEqual({
      launchState: null,
      totalTimeMs: 812,
      waitTimeMs: null,
    });
  });

  it('returns nulls for empty or error output', () => {
    const empty = { launchState: null, totalTimeMs: null, waitTimeMs: null };
    expect(parseAmStartOutput('')).toEqual(empty);
    expect(parseAmStartOutput('Error: Activity class does not exist.')).toEqual(
      empty,
    );
  });
});

describe('percentile', () => {
  it('returns null for an empty array', () => {
    expect(percentile([], 50)).toBeNull();
  });

  it('returns the only value for n=1', () => {
    expect([0, 50, 95, 100].map(p => percentile([42], p))).toEqual([
      42, 42, 42, 42,
    ]);
  });

  it('uses nearest rank for n=5', () => {
    const values = [10, 20, 30, 40, 50];
    expect([0, 20, 21, 50, 95, 100].map(p => percentile(values, p))).toEqual([
      10, 10, 20, 30, 50, 50,
    ]);
  });

  it('uses nearest rank without interpolation for n=10', () => {
    const values = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect([50, 90, 95].map(p => percentile(values, p))).toEqual([50, 90, 100]);
  });

  it('sorts numerically without mutating the input', () => {
    const values = [100, 9, -5, 20, 1];
    expect(percentile(values, 50)).toBe(9);
    expect(percentile(values, 0)).toBe(-5);
    expect(values).toEqual([100, 9, -5, 20, 1]);
  });
});

describe('summarizeRuns', () => {
  it('returns empty statistics when there are no runs', () => {
    const summary = summarizeRuns([]);
    expect(summary.runCount).toBe(0);
    expect(Object.keys(summary.milestones)).toEqual(STARTUP_MARKS);
    for (const name of STARTUP_MARKS) {
      expect(summary.milestones[name]).toEqual(EMPTY_STATS);
    }
    expect(summary.intervals).toEqual({
      blankMs: EMPTY_STATS,
      nextUpAfterFirstContentMs: EMPTY_STATS,
      chaptersToNextUpMs: EMPTY_STATS,
      sessionToFirstContentMs: EMPTY_STATS,
      amStartTotalTimeMs: EMPTY_STATS,
    });
    expect(summary.nextUpInFirstCommit).toEqual({ ready: 0, total: 0 });
    expect(summary.firstContentKinds).toEqual({});
    expect(summary.splashHideReasons).toEqual({});
  });

  it('summarizes a returning-user run with all marks', () => {
    const run = returningUserRun();
    const summary = summarizeRuns([run]);
    expect(summary.runCount).toBe(1);
    for (const name of STARTUP_MARKS) {
      const ms = run.marks[name].sinceEntryMs;
      expect(summary.milestones[name]).toEqual({ count: 1, p50: ms, p95: ms });
    }
    expect(summary.intervals).toEqual({
      blankMs: { count: 1, p50: 50, p95: 50 },
      nextUpAfterFirstContentMs: { count: 1, p50: 75, p95: 75 },
      chaptersToNextUpMs: { count: 1, p50: 225, p95: 225 },
      sessionToFirstContentMs: { count: 1, p50: 250, p95: 250 },
      amStartTotalTimeMs: { count: 1, p50: 800, p95: 800 },
    });
    expect(summary.nextUpInFirstCommit).toEqual({ ready: 0, total: 1 });
    expect(summary.firstContentKinds).toEqual({ content: 1 });
    expect(summary.splashHideReasons).toEqual({ 'home:content': 1 });
  });

  it('excludes loading commits from content intervals and readiness', () => {
    const loading = returningUserRun();
    loading.marks.first_content_commit.context = {
      kind: 'loading',
      nextUpReady: true,
    };
    loading.marks.splash_hide_requested.context = { reason: 'home:syncing' };
    const summary = summarizeRuns([loading]);
    expect(summary.intervals.blankMs).toEqual(EMPTY_STATS);
    expect(summary.intervals.nextUpAfterFirstContentMs).toEqual(EMPTY_STATS);
    expect(summary.intervals.sessionToFirstContentMs).toEqual(EMPTY_STATS);
    expect(summary.intervals.chaptersToNextUpMs.count).toBe(1);
    expect(summary.nextUpInFirstCommit).toEqual({ ready: 0, total: 0 });
    expect(summary.firstContentKinds).toEqual({ loading: 1 });
  });

  it('reports no blank or session-to-content time when login follows an auth splash hide', () => {
    const run = returningUserRun();
    run.marks.session_restored.context = { authenticated: false };
    run.marks.splash_hide_requested.context = { reason: 'auth' };
    const { intervals } = summarizeRuns([run]);
    expect(intervals.blankMs).toEqual(EMPTY_STATS);
    expect(intervals.sessionToFirstContentMs.count).toBe(0);
  });

  it('reports no blank time when login follows a fallback splash hide', () => {
    const run = returningUserRun();
    run.marks.session_restored.context = { authenticated: false };
    run.marks.splash_hide_requested.context = { reason: 'fallback' };
    run.marks.first_content_commit = mark('first_content_commit', 30000, {
      kind: 'content',
      nextUpReady: false,
    });
    const summary = summarizeRuns([run]);
    expect(summary.intervals.blankMs).toEqual(EMPTY_STATS);
    expect(summary.splashHideReasons).toEqual({ fallback: 1 });
  });

  it('still reports blank time for an authenticated fallback splash hide', () => {
    const run = returningUserRun();
    run.marks.splash_hide_requested.context = { reason: 'fallback' };
    const { intervals } = summarizeRuns([run]);
    expect(intervals.blankMs).toEqual({ count: 1, p50: 50, p95: 50 });
  });

  it.each([
    [{ reason: 'home:content' }, 1],
    [{ reason: 'home:empty' }, 1],
    [{ reason: 'fallback' }, 1],
    [{ reason: 'sync' }, 0],
    [{}, 0],
    [null, 0],
  ])('with splash context %j, counts %i blank interval(s)', (context, n) => {
    const { intervals } = summarizeRuns([
      makeRun({
        splash_hide_requested: [300, context],
        first_content_commit: 350,
      }),
    ]);
    expect(intervals.blankMs.count).toBe(n);
  });

  it('reports no blank time when another screen covers Home, but tallies the reason', () => {
    const run = returningUserRun();
    run.marks.splash_hide_requested.context = { reason: 'home:blurred' };
    const summary = summarizeRuns([run]);
    expect(summary.intervals).toEqual({
      ...summarizeRuns([returningUserRun()]).intervals,
      blankMs: EMPTY_STATS,
    });
    expect(summary.splashHideReasons).toEqual({ 'home:blurred': 1 });
  });

  it('tallies first content kinds, with unknown for missing context', () => {
    const summary = summarizeRuns([
      makeRun({ first_content_commit: [300, { kind: 'content' }] }),
      makeRun({ first_content_commit: [300, { kind: 'content' }] }),
      makeRun({ first_content_commit: [300, { kind: 'loading' }] }),
      makeRun({ first_content_commit: [300, {}] }),
      makeRun({ first_content_commit: 300 }),
      makeRun({ js_entry: 0 }),
    ]);
    expect(summary.firstContentKinds).toEqual({
      content: 2,
      loading: 1,
      unknown: 2,
    });
    expect(summary.nextUpInFirstCommit.total).toBe(4);
  });

  it('computes intervals per run before taking percentiles', () => {
    // Subtracting milestone medians would give 100, not the median interval.
    const homeRun = (hideMs, contentMs, totalTimeMs) =>
      makeRun(
        {
          splash_hide_requested: [hideMs, { reason: 'home:content' }],
          first_content_commit: contentMs,
        },
        totalTimeMs,
      );
    const summary = summarizeRuns([
      homeRun(100, 110, 700),
      homeRun(200, 500, 900),
      homeRun(290, 300, 800),
    ]);
    expect(summary.runCount).toBe(3);
    expect(summary.milestones.first_content_commit).toEqual({
      count: 3,
      p50: 300,
      p95: 500,
    });
    expect(summary.intervals.blankMs).toEqual({ count: 3, p50: 10, p95: 300 });
    expect(summary.intervals.amStartTotalTimeMs).toEqual({
      count: 3,
      p50: 800,
      p95: 900,
    });
  });

  it('clamps the blank interval when splash hides after first content', () => {
    const summary = summarizeRuns([
      makeRun({
        first_content_commit: 300,
        splash_hide_requested: [305, { reason: 'home:content' }],
      }),
    ]);
    expect(summary.intervals.blankMs).toEqual({ count: 1, p50: 0, p95: 0 });
  });

  it('keeps the other mark intervals signed', () => {
    const { intervals } = summarizeRuns([
      makeRun({
        nextup_ready: 250,
        chapters_read: 280,
        first_content_commit: 300,
        session_restored: 310,
      }),
    ]);
    expect(intervals.nextUpAfterFirstContentMs).toEqual({
      count: 1,
      p50: -50,
      p95: -50,
    });
    expect(intervals.chaptersToNextUpMs).toEqual({
      count: 1,
      p50: -30,
      p95: -30,
    });
    expect(intervals.sessionToFirstContentMs).toEqual({
      count: 1,
      p50: -10,
      p95: -10,
    });
  });

  it('excludes missing Home marks from signed-out runs', () => {
    const summary = summarizeRuns([signedOutRun(), returningUserRun()]);
    expect(summary.runCount).toBe(2);
    expect(summary.milestones.session_restored.count).toBe(2);
    expect(summary.milestones.home_mount).toEqual({
      count: 1,
      p50: 150,
      p95: 150,
    });
    expect(summary.intervals.blankMs).toEqual({ count: 1, p50: 50, p95: 50 });
    expect(summary.intervals.amStartTotalTimeMs).toEqual({
      count: 2,
      p50: 500,
      p95: 800,
    });
    expect(summary.nextUpInFirstCommit).toEqual({ ready: 0, total: 1 });
    expect(summary.splashHideReasons).toEqual({
      auth: 1,
      'home:content': 1,
    });
  });

  it('reports no Home data when every run is signed out', () => {
    const summary = summarizeRuns([signedOutRun()]);
    expect(summary.milestones.first_content_commit).toEqual(EMPTY_STATS);
    expect(summary.intervals.blankMs).toEqual(EMPTY_STATS);
    expect(summary.intervals.sessionToFirstContentMs).toEqual(EMPTY_STATS);
    expect(summary.nextUpInFirstCommit).toEqual({ ready: 0, total: 0 });
  });

  it('excludes a missing am start total', () => {
    const summary = summarizeRuns([
      makeRun({ js_entry: 0 }, null),
      makeRun({ js_entry: 0 }, 640),
    ]);
    expect(summary.intervals.amStartTotalTimeMs).toEqual({
      count: 1,
      p50: 640,
      p95: 640,
    });
  });

  it('counts nextUpReady only when it is exactly true', () => {
    const summary = summarizeRuns([
      makeRun({ first_content_commit: [300, { nextUpReady: true }] }),
      makeRun({ first_content_commit: [300, { nextUpReady: false }] }),
      makeRun({ first_content_commit: [300, { nextUpReady: 'true' }] }),
      makeRun({ first_content_commit: 300 }),
      makeRun({ js_entry: 0 }),
    ]);
    expect(summary.nextUpInFirstCommit).toEqual({ ready: 1, total: 4 });
  });

  it('tallies splash reasons, with unknown for missing context', () => {
    const summary = summarizeRuns([
      makeRun({ splash_hide_requested: [300, { reason: 'home:content' }] }),
      makeRun({ splash_hide_requested: [310, { reason: 'home:content' }] }),
      makeRun({ splash_hide_requested: [320, { reason: 'fallback' }] }),
      makeRun({ splash_hide_requested: [330, {}] }),
      makeRun({ splash_hide_requested: 340 }),
      makeRun({ js_entry: 0 }),
    ]);
    expect(summary.splashHideReasons).toEqual({
      'home:content': 2,
      fallback: 1,
      unknown: 2,
    });
  });
});

describe('formatMarkdownSummary', () => {
  it('renders milestone percentiles in a Markdown table', () => {
    const markdown = formatMarkdownSummary(
      summarizeRuns([
        makeRun({ home_mount: 150 }),
        makeRun({ home_mount: 275 }),
      ]),
      {},
    );
    expect(markdown).toMatch(/\|.*p50.*\|.*p95.*\|/i);
    expect(markdown).toMatch(/^\|(?:\s*:?-+:?\s*\|)+\s*$/m);
    expect(lineContaining(markdown, 'home_mount')).toMatch(
      /^\|.*\b150\b.*\|.*\b275\b.*\|/,
    );
  });

  it('includes key intervals, Next up readiness, and splash reasons', () => {
    const ready = returningUserRun();
    ready.marks.first_content_commit.context.nextUpReady = true;
    const markdown = formatMarkdownSummary(
      summarizeRuns([ready, returningUserRun()]),
      {},
    );
    expect(
      lineContaining(markdown, 'first_content_commit - splash_hide_requested'),
    ).toMatch(/\b50\b/);
    expect(
      lineContaining(markdown, 'nextup_ready - first_content_commit'),
    ).toMatch(/\b75\b/);
    expect(lineContaining(markdown, 'Next up ready in first commit')).toMatch(
      /\b1\s*\/\s*2\b/,
    );
    expect(lineContaining(markdown, 'home:content')).toMatch(/\b2\b/);
  });

  it('lists first content kinds only when there are some', () => {
    const markdown = formatMarkdownSummary(
      summarizeRuns([
        makeRun({ first_content_commit: [300, { kind: 'loading' }] }),
      ]),
    );
    expect(markdown).toContain('### First content kinds\n\n- loading: 1\n');
    expect(formatMarkdownSummary(summarizeRuns([]))).not.toContain(
      'First content kinds',
    );
  });

  it('includes the label when provided', () => {
    const markdown = formatMarkdownSummary(summarizeRuns([signedOutRun()]), {
      label: 'Pixel 6a baseline',
    });
    expect(markdown).toContain('Pixel 6a baseline');
  });

  it('formats missing data without leaking JavaScript values', () => {
    const markdown = formatMarkdownSummary(summarizeRuns([]), {});
    expect(markdown).toContain('Next up ready in first commit');
    expect(markdown).not.toMatch(/undefined|null|NaN|\[object Object\]/);
  });
});

describe('parseCliArgs', () => {
  it('uses the app defaults', () => {
    expect(parseCliArgs([])).toEqual({
      runs: 10,
      settleMs: 14000,
      package: 'org.etentechfoundation.fluent',
      activity: '.MainActivity',
      serial: null,
      outDir: null,
      parse: null,
      label: null,
      json: false,
    });
  });

  it('parses every live-run override', () => {
    expect(
      parseCliArgs([
        '--runs',
        '7',
        '--settle-ms',
        '2500',
        '--package',
        'com.example.app',
        '--activity',
        '.OtherActivity',
        '--serial',
        'emulator-5554',
        '--out-dir',
        '/tmp/cold-start',
        '--label',
        'Pixel 6a baseline',
        '--json',
      ]),
    ).toMatchObject({
      runs: 7,
      settleMs: 2500,
      package: 'com.example.app',
      activity: '.OtherActivity',
      serial: 'emulator-5554',
      outDir: '/tmp/cold-start',
      label: 'Pixel 6a baseline',
      json: true,
    });
  });

  it('keeps the other defaults for a partial override', () => {
    const defaults = parseCliArgs([]);
    expect(parseCliArgs(['--json', '--runs', '3'])).toEqual({
      ...defaults,
      runs: 3,
      json: true,
    });
  });

  it('parses --parse', () => {
    expect(parseCliArgs(['--parse', '/tmp/saved-runs']).parse).toBe(
      '/tmp/saved-runs',
    );
  });

  it('accepts a nested activity class', () => {
    expect(parseCliArgs(['--activity', '.Main$Inner_2']).activity).toBe(
      '.Main$Inner_2',
    );
  });

  it.each([
    [['--runs', '0'], '--runs must be an integer of at least 1'],
    [['--runs', '1.5'], '--runs must be an integer of at least 1'],
    [['--runs', 'abc'], '--runs must be an integer of at least 1'],
    [['--settle-ms', '-1'], '--settle-ms must be an integer of at least 0'],
    [['--serial'], '--serial needs a value'],
    [['--serial', '--json'], '--serial needs a value'],
    [['--nope'], 'Unknown argument: --nope'],
    [
      ['--parse', 'a', '--out-dir', 'b'],
      '--parse cannot be combined with --out-dir',
    ],
    [
      ['--out-dir', 'b', '--parse', 'a'],
      '--parse cannot be combined with --out-dir',
    ],
    [['--package', 'a.b;reboot'], '--package is not a valid'],
    [['--package', 'a.b$c'], '--package is not a valid'],
    [['--activity', '.Main reboot'], '--activity is not a valid'],
    [['--activity', '.Main$(reboot)'], '--activity is not a valid'],
    [['--activity', ".Main'"], '--activity is not a valid'],
  ])('rejects %j', (argv, message) => {
    expect(() => parseCliArgs(argv)).toThrow(message);
  });
});

describe('filterStartupTraceLines', () => {
  it('keeps only trace lines', () => {
    const line = traceLine('js_entry', 0);
    expect(
      filterStartupTraceLines(`token=secret\r\n${line}\r\nuser@example.com`),
    ).toBe(`${line}\n`);
    expect(filterStartupTraceLines('token=secret\n')).toBe('');
  });
});

describe('run files', () => {
  const AM_START_OK = 'Status: ok\nLaunchState: COLD\nTotalTime: 812\n';
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-start-test-'));
    jest.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function fakeDevice({ amStart = AM_START_OK, logcat = '' } = {}) {
    return {
      sleep: jest.fn(),
      execFileSync: jest.fn((_command, adbArgs) => {
        if (adbArgs.includes('start')) return amStart;
        return adbArgs.includes('-d') ? logcat : '';
      }),
    };
  }

  describe('loadRunsFromDir', () => {
    function writeLog(number, ms) {
      fs.writeFileSync(
        path.join(dir, `run-${number}.logcat.txt`),
        traceLine('home_mount', ms),
      );
    }

    it('rejects a directory with no runs', () => {
      expect(() => loadRunsFromDir(dir)).toThrow('No run-*.logcat.txt files');
    });

    it('loads a run whose amstart file is missing', () => {
      writeLog('01', 150);
      writeLog('02', 160);
      fs.writeFileSync(path.join(dir, 'run-02.amstart.txt'), AM_START_OK);
      const runs = loadRunsFromDir(dir);
      expect(runs.map(run => run.marks.home_mount.sinceEntryMs)).toEqual([
        150, 160,
      ]);
      expect(runs.map(run => run.amStart.totalTimeMs)).toEqual([null, 812]);
      expect(process.stderr.write.mock.calls).toEqual([
        [
          '[cold-start] run-01.logcat.txt has no amstart file; launch state not verified\n',
        ],
      ]);
    });

    it.each([
      ['a hot launch', 'Status: ok\nLaunchState: HOT\n', 'LaunchState: COLD'],
      ['a warm launch', 'Status: ok\nLaunchState: WARM\n', 'LaunchState: COLD'],
      [
        'an unknown launch state',
        'Status: ok\nLaunchState: UNKNOWN (0)\n',
        'LaunchState: COLD',
      ],
      ['no launch state', 'Status: ok\nTotalTime: 90\n', 'LaunchState: COLD'],
      ['a timeout', 'Status: timeout\nLaunchState: COLD\n', 'Status: ok'],
      ['no output', '', 'Status: ok'],
    ])('rejects a saved run with %s', (_name, amStart, expected) => {
      writeLog('01', 150);
      fs.writeFileSync(path.join(dir, 'run-01.amstart.txt'), AM_START_OK);
      writeLog('02', 20);
      fs.writeFileSync(path.join(dir, 'run-02.amstart.txt'), amStart);
      expect(() => loadRunsFromDir(dir)).toThrow(
        `run-02.amstart.txt: am start did not report "${expected}"`,
      );
    });

    it('sorts runs by number, not by name', () => {
      for (const number of ['100', '99', '02', '10']) {
        writeLog(number, Number(number));
      }
      expect(
        loadRunsFromDir(dir).map(run => run.marks.home_mount.sinceEntryMs),
      ).toEqual([2, 10, 99, 100]);
    });
  });

  describe('runMeasurements', () => {
    it('never writes unrelated logcat lines to disk', () => {
      const trace = traceLine('home_mount', 150);
      const device = fakeDevice({
        logcat: [
          `${LOGCAT_PREFIX}Authorization: Bearer secret-token`,
          trace,
          `${LOGCAT_PREFIX}signed in as user@example.com`,
          '12-28 16:20:00.456  99  99 I OtherApp: private message',
        ].join('\n'),
      });
      const outDir = path.join(dir, 'new');
      const args = parseCliArgs(['--runs', '2', '--out-dir', outDir]);
      const runs = runMeasurements(args, device);

      expect(fs.readdirSync(outDir).sort()).toEqual([
        'run-01.amstart.txt',
        'run-01.logcat.txt',
        'run-02.amstart.txt',
        'run-02.logcat.txt',
      ]);
      for (const run of ['run-01', 'run-02']) {
        const base = path.join(outDir, run);
        expect(fs.readFileSync(`${base}.logcat.txt`, 'utf8')).toBe(
          `${trace}\n`,
        );
        expect(fs.readFileSync(`${base}.amstart.txt`, 'utf8')).toBe(
          AM_START_OK,
        );
      }
      expect(loadRunsFromDir(outDir)).toEqual(runs);
    });

    it('sends the expected adb commands and waits', () => {
      const device = fakeDevice();
      runMeasurements(
        parseCliArgs(['--runs', '1', '--serial', 'emulator-5554']),
        device,
      );
      expect(
        device.execFileSync.mock.calls.map(([command, adbArgs]) =>
          [command, ...adbArgs].join(' '),
        ),
      ).toEqual([
        'adb -s emulator-5554 shell am force-stop org.etentechfoundation.fluent',
        'adb -s emulator-5554 logcat -c',
        "adb -s emulator-5554 shell am start -W -n 'org.etentechfoundation.fluent/.MainActivity'",
        'adb -s emulator-5554 logcat -d -v epoch',
      ]);
      expect(device.sleep.mock.calls).toEqual([[500], [14000]]);
    });

    it.each(['run-01.logcat.txt', 'run-07.amstart.txt'])(
      'refuses an output directory that contains %s',
      file => {
        fs.writeFileSync(path.join(dir, file), 'old');
        const device = fakeDevice();
        expect(() =>
          runMeasurements(parseCliArgs(['--out-dir', dir]), device),
        ).toThrow('pass a fresh directory');
        expect(device.execFileSync).not.toHaveBeenCalled();
        expect(fs.readdirSync(dir)).toEqual([file]);
      },
    );

    it.each(['summary.json', 'summary.md'])(
      'refuses an output directory that contains a stale %s',
      file => {
        const filePath = path.join(dir, file);
        fs.writeFileSync(filePath, 'old');
        const device = fakeDevice();
        expect(() =>
          runMeasurements(parseCliArgs(['--out-dir', dir]), device),
        ).toThrow('pass a fresh directory');
        expect(device.execFileSync).not.toHaveBeenCalled();
        expect(fs.readdirSync(dir)).toEqual([file]);
        expect(fs.readFileSync(filePath, 'utf8')).toBe('old');
      },
    );

    it.each([
      ['an error', 'Error: Activity class does not exist.\n'],
      ['an error despite an ok status', 'Status: ok\nError: failed\n'],
      ['a timeout', 'Status: timeout\nTotalTime: 10000\n'],
      ['no output', ''],
    ])('stops before settling when am start reports %s', (_name, amStart) => {
      const device = fakeDevice({ amStart });
      expect(() =>
        runMeasurements(parseCliArgs(['--out-dir', dir]), device),
      ).toThrow('am start did not report "Status: ok"');
      expect(device.sleep.mock.calls).toEqual([[500]]);
      expect(fs.readdirSync(dir)).toEqual([]);
    });

    it.each([
      ['hot', 'Status: ok\nLaunchState: HOT\nTotalTime: 90\n'],
      ['warm', 'Status: ok\nLaunchState: WARM\nTotalTime: 200\n'],
      ['unknown', 'Status: ok\nLaunchState: UNKNOWN (0)\nTotalTime: 90\n'],
      ['missing', 'Status: ok\nTotalTime: 90\n'],
    ])('saves nothing when the launch state is %s', (_name, amStart) => {
      const device = fakeDevice({ amStart });
      expect(() =>
        runMeasurements(parseCliArgs(['--out-dir', dir]), device),
      ).toThrow('am start did not report "LaunchState: COLD"');
      expect(device.sleep.mock.calls).toEqual([[500]]);
      expect(fs.readdirSync(dir)).toEqual([]);
    });
  });
});
