#!/usr/bin/env node
'use strict';

/**
 * Measures Android cold starts from the `[StartupTrace]` lines written by
 * src/utils/startupTrace.ts. The installed build must have been made with
 * EXPO_PUBLIC_STARTUP_TRACE=1.
 *
 *   node scripts/measure-cold-start.cjs --runs 10 --out-dir /tmp/cold-start
 *   node scripts/measure-cold-start.cjs --parse /tmp/cold-start --json
 *
 * Only `[StartupTrace]` lines are parsed or saved; the rest of logcat can hold
 * other apps' and users' data, so it is never printed or written to disk.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

/** Launch order. Kept in sync with the `StartupMark` union by the tests. */
const STARTUP_MARKS = [
  'js_entry',
  'db_open',
  'migrations_done',
  'paused_takes_cleared',
  'session_restored',
  'app_tree_render',
  'route_group_mounted',
  'splash_hide_requested',
  'splash_hidden',
  'home_mount',
  'chapters_read',
  'books_read',
  'first_content_commit',
  'nextup_ready',
  'health_resolved',
  'metadata_refresh_complete',
  'tier1_complete',
];

const TRACE_TAG = '[StartupTrace]';
const TRACE_LINE =
  /\[StartupTrace\] (\w+) t=(-?\d+(?:\.\d+)?)ms mono=(-?\d+(?:\.\d+)?) wall=(\d+(?:\.\d+)?)(?:\s+(.*))?$/;

const INTERVAL_LABELS = {
  blankMs:
    'Blank after splash (first_content_commit - splash_hide_requested, min 0)',
  nextUpAfterFirstContentMs:
    'Next up after first content (nextup_ready - first_content_commit)',
  chaptersToNextUpMs: 'Chapters to Next up (nextup_ready - chapters_read)',
  sessionToFirstContentMs:
    'Session to first content (first_content_commit - session_restored)',
  amStartTotalTimeMs: 'am start TotalTime',
};

const MISSING = '—';
const TEARDOWN_PAUSE_MS = 500;
const ADB_MAX_BUFFER = 32 * 1024 * 1024;
const OUTPUT_FILE =
  /^(?:run-.*\.(?:logcat|amstart)\.txt|summary\.(?:json|md))$/;

const USAGE = `Usage: node scripts/measure-cold-start.cjs [options]
  --runs <n>          Cold starts to measure (default 10)
  --settle-ms <ms>    Wait after launch before reading logcat (default 14000)
  --package <id>      Application id (default org.etentechfoundation.fluent)
  --activity <name>   Launch activity (default .MainActivity)
  --serial <serial>   adb device serial
  --out-dir <path>    Save run files and summaries; must not hold earlier ones
  --parse <dir>       Summarize saved run files instead of using a device
  --label <text>      Label for the summary
  --json              Print JSON instead of Markdown`;

function parseContext(text) {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return typeof value === 'object' ? value : null;
  } catch {
    // logcat can truncate a line; its timing is still valid.
    return null;
  }
}

/** Keeps the first record of each mark; `rawCount` includes duplicates. */
function parseStartupTraceLog(log) {
  const marks = {};
  let rawCount = 0;
  for (const line of log.split(/\r?\n/)) {
    const match = TRACE_LINE.exec(line);
    if (!match) continue;
    rawCount += 1;
    const [, name, sinceEntry, monotonic, wall, context] = match;
    if (Object.hasOwn(marks, name)) continue;
    marks[name] = {
      name,
      sinceEntryMs: Number(sinceEntry),
      monotonicMs: Number(monotonic),
      wallMs: Number(wall),
      context: parseContext(context),
    };
  }
  return { marks, rawCount };
}

/**
 * Throws unless `am start -W` reports a successful cold launch. A missing or
 * unknown LaunchState is rejected too: it cannot be shown to be cold.
 */
function assertColdStart(output) {
  const isOk = !output.includes('Error:') && /^Status:[ \t]*ok\b/m.test(output);
  if (isOk && parseAmStartOutput(output).launchState === 'COLD') return;
  throw new Error(
    `am start did not report "${isOk ? 'LaunchState: COLD' : 'Status: ok'}": ${
      output.trim() || '(no output)'
    }`,
  );
}

function parseAmStartOutput(output) {
  const launchState = /^LaunchState:[ \t]*(\S+)/m.exec(output);
  const totalTime = /^TotalTime:[ \t]*(\d+)/m.exec(output);
  const waitTime = /^WaitTime:[ \t]*(\d+)/m.exec(output);
  return {
    launchState: launchState ? launchState[1] : null,
    totalTimeMs: totalTime ? Number(totalTime[1]) : null,
    waitTimeMs: waitTime ? Number(waitTime[1]) : null,
  };
}

/** Nearest-rank percentile: always an observed value, never interpolated. */
function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p * sorted.length) / 100));
  return sorted[rank - 1];
}

function computeStats(values) {
  const present = values.filter(value => value !== null);
  return {
    count: present.length,
    p50: percentile(present, 50),
    p95: percentile(present, 95),
  };
}

function markMs(run, name) {
  return run.marks[name]?.sinceEntryMs ?? null;
}

function elapsedMs(run, from, to) {
  const start = markMs(run, from);
  const end = markMs(run, to);
  return start === null || end === null ? null : end - start;
}

/** A `loading` commit is the first-sync spinner, not content. */
function hasContentCommit({ marks }) {
  const commit = marks.first_content_commit;
  return commit !== undefined && commit.context?.kind !== 'loading';
}

/**
 * Only a hide that uncovers Home can leave it blank. After an `auth` hide, the
 * time to first content is the user logging in. `home:blurred` means another
 * screen is on top of Home.
 */
function splashHideUncoversHome({ marks }) {
  const reason = marks.splash_hide_requested?.context?.reason;
  return (
    reason === 'fallback' ||
    (typeof reason === 'string' &&
      reason.startsWith('home:') &&
      reason !== 'home:blurred')
  );
}

function runIntervals(run) {
  const hasContent = hasContentCommit(run);
  const restoredUnauthenticated =
    run.marks.session_restored?.context?.authenticated === false;
  const blank =
    hasContent && !restoredUnauthenticated && splashHideUncoversHome(run)
      ? elapsedMs(run, 'splash_hide_requested', 'first_content_commit')
      : null;
  return {
    // Content committed before the splash hides means no blank screen at all.
    blankMs: blank === null ? null : Math.max(0, blank),
    nextUpAfterFirstContentMs: hasContent
      ? elapsedMs(run, 'first_content_commit', 'nextup_ready')
      : null,
    chaptersToNextUpMs: elapsedMs(run, 'chapters_read', 'nextup_ready'),
    sessionToFirstContentMs:
      hasContent && !restoredUnauthenticated
        ? elapsedMs(run, 'session_restored', 'first_content_commit')
        : null,
    amStartTotalTimeMs: run.amStart?.totalTimeMs ?? null,
  };
}

function summarizeRuns(runs) {
  const milestones = {};
  for (const name of STARTUP_MARKS) {
    milestones[name] = computeStats(runs.map(run => markMs(run, name)));
  }

  const perRun = runs.map(runIntervals);
  const intervals = {};
  for (const key of Object.keys(INTERVAL_LABELS)) {
    intervals[key] = computeStats(perRun.map(values => values[key]));
  }

  const nextUpInFirstCommit = { ready: 0, total: 0 };
  const firstContentKinds = {};
  const splashHideReasons = {};
  for (const run of runs) {
    const { marks } = run;
    if (marks.first_content_commit) {
      const kind = marks.first_content_commit.context?.kind ?? 'unknown';
      firstContentKinds[kind] = (firstContentKinds[kind] ?? 0) + 1;
    }
    if (hasContentCommit(run)) {
      nextUpInFirstCommit.total += 1;
      if (marks.first_content_commit.context?.nextUpReady === true) {
        nextUpInFirstCommit.ready += 1;
      }
    }
    if (marks.splash_hide_requested) {
      const reason = marks.splash_hide_requested.context?.reason ?? 'unknown';
      splashHideReasons[reason] = (splashHideReasons[reason] ?? 0) + 1;
    }
  }

  return {
    runCount: runs.length,
    milestones,
    intervals,
    nextUpInFirstCommit,
    firstContentKinds,
    splashHideReasons,
  };
}

function formatMs(value) {
  return value === null ? MISSING : String(Math.round(value * 10) / 10);
}

function statsRow(label, stats) {
  return `| ${label} | ${stats.count} | ${formatMs(stats.p50)} | ${formatMs(
    stats.p95,
  )} |`;
}

function formatMarkdownSummary(summary, { label } = {}) {
  const { ready, total } = summary.nextUpInFirstCommit;
  const kinds = Object.entries(summary.firstContentKinds);
  const reasons = Object.entries(summary.splashHideReasons);
  return [
    `## Cold start summary${label ? `: ${label}` : ''}`,
    '',
    `Runs: ${summary.runCount}. Percentiles are nearest rank.`,
    '',
    '### Milestones (ms since js_entry)',
    '',
    '| Milestone | n | p50 | p95 |',
    '| --- | ---: | ---: | ---: |',
    ...STARTUP_MARKS.map(name => statsRow(name, summary.milestones[name])),
    '',
    '### Intervals (ms)',
    '',
    '| Interval | n | p50 | p95 |',
    '| --- | ---: | ---: | ---: |',
    ...Object.entries(INTERVAL_LABELS).map(([key, text]) =>
      statsRow(text, summary.intervals[key]),
    ),
    '',
    `Next up ready in first commit: ${ready}/${total}`,
    '',
    ...(kinds.length > 0
      ? [
          '### First content kinds',
          '',
          ...kinds.map(([kind, count]) => `- ${kind}: ${count}`),
          '',
        ]
      : []),
    '### Splash hide reasons',
    '',
    ...(reasons.length > 0
      ? reasons.map(([reason, count]) => `- ${reason}: ${count}`)
      : ['- none recorded']),
    '',
  ].join('\n');
}

function parseInteger(flag, value, min) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min) {
    throw new Error(`${flag} must be an integer of at least ${min}`);
  }
  return number;
}

/** adb joins its arguments into a command line for the device's shell. */
function parseIdentifier(flag, value, pattern) {
  if (!pattern.test(value)) {
    throw new Error(`${flag} is not a valid Android identifier: ${value}`);
  }
  return value;
}

const VALUE_FLAGS = {
  '--runs': ['runs', value => parseInteger('--runs', value, 1)],
  '--settle-ms': ['settleMs', value => parseInteger('--settle-ms', value, 0)],
  '--package': [
    'package',
    value => parseIdentifier('--package', value, /^[A-Za-z0-9_.]+$/),
  ],
  '--activity': [
    'activity',
    value => parseIdentifier('--activity', value, /^[A-Za-z0-9_.$]+$/),
  ],
  '--serial': ['serial', String],
  '--out-dir': ['outDir', String],
  '--parse': ['parse', String],
  '--label': ['label', String],
};

function parseCliArgs(argv) {
  const args = {
    runs: 10,
    settleMs: 14000,
    package: 'org.etentechfoundation.fluent',
    activity: '.MainActivity',
    serial: null,
    outDir: null,
    parse: null,
    label: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--json') {
      args.json = true;
      continue;
    }
    if (!Object.hasOwn(VALUE_FLAGS, flag)) {
      throw new Error(`Unknown argument: ${flag}`);
    }
    i += 1;
    const value = argv[i];
    if (!value || value.startsWith('--')) {
      throw new Error(`${flag} needs a value`);
    }
    const [key, convert] = VALUE_FLAGS[flag];
    args[key] = convert(value);
  }
  if (args.parse && args.outDir) {
    throw new Error('--parse cannot be combined with --out-dir');
  }
  return args;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The only logcat lines that may be kept; see the privacy note above. */
function filterStartupTraceLines(log) {
  return log
    .split(/\r?\n/)
    .filter(line => line.includes(TRACE_TAG))
    .map(line => `${line}\n`)
    .join('');
}

function toRun(traceLog, amStartOutput) {
  return {
    ...parseStartupTraceLog(traceLog),
    amStart: parseAmStartOutput(amStartOutput),
  };
}

/** Manual captures have no amstart file, so they load with a warning. */
function readSavedAmStart(dir, number) {
  const file = `run-${number}.amstart.txt`;
  const filePath = path.join(dir, file);
  if (!fs.existsSync(filePath)) {
    process.stderr.write(
      `[cold-start] run-${number}.logcat.txt has no amstart file; launch state not verified\n`,
    );
    return '';
  }
  const output = fs.readFileSync(filePath, 'utf8');
  try {
    assertColdStart(output);
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
  return output;
}

function loadRunsFromDir(dir) {
  const files = fs
    .readdirSync(dir)
    .map(file => /^run-(\d+)\.logcat\.txt$/.exec(file))
    .filter(Boolean)
    .sort((a, b) => Number(a[1]) - Number(b[1]));
  if (files.length === 0) {
    throw new Error(`No run-*.logcat.txt files in ${dir}`);
  }
  return files.map(([file, number]) =>
    toRun(
      fs.readFileSync(path.join(dir, file), 'utf8'),
      readSavedAmStart(dir, number),
    ),
  );
}

function measureRun(args, index, { adb, wait }) {
  adb(['shell', 'am', 'force-stop', args.package]);
  wait(TEARDOWN_PAUSE_MS);
  adb(['logcat', '-c']);
  const amStartOutput = adb([
    'shell',
    'am',
    'start',
    '-W',
    '-n',
    // Quoted so the device's shell does not expand `$` in a nested class name.
    `'${args.package}/${args.activity}'`,
  ]);
  assertColdStart(amStartOutput);
  wait(args.settleMs);
  const traceLog = filterStartupTraceLines(
    adb(['logcat', '-d', '-v', 'epoch']),
  );

  if (args.outDir) {
    const base = path.join(
      args.outDir,
      `run-${String(index).padStart(2, '0')}`,
    );
    fs.writeFileSync(`${base}.logcat.txt`, traceLog);
    fs.writeFileSync(`${base}.amstart.txt`, amStartOutput);
  }
  return toRun(traceLog, amStartOutput);
}

/**
 * Leftover runs would be mixed into a later `--parse` of the directory, and
 * leftover summaries would be overwritten.
 */
function prepareOutDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (fs.readdirSync(dir).some(file => OUTPUT_FILE.test(file))) {
    throw new Error(
      `${dir} already contains run or summary files; pass a fresh directory to --out-dir`,
    );
  }
}

/** `deps` lets the tests replace adb and the waits. */
function runMeasurements(args, deps = {}) {
  const exec = deps.execFileSync ?? execFileSync;
  const wait = deps.sleep ?? sleep;
  const adb = adbArgs =>
    exec('adb', [...(args.serial ? ['-s', args.serial] : []), ...adbArgs], {
      encoding: 'utf8',
      maxBuffer: ADB_MAX_BUFFER,
      // Let adb's own errors (no device, unauthorized) reach the terminal.
      stdio: ['ignore', 'pipe', 'inherit'],
    });

  if (args.outDir) prepareOutDir(args.outDir);
  const runs = [];
  for (let index = 1; index <= args.runs; index += 1) {
    const run = measureRun(args, index, { adb, wait });
    runs.push(run);
    const progress = [
      ['first_content_commit', markMs(run, 'first_content_commit')],
      ['blank', runIntervals(run).blankMs],
    ].map(
      ([name, ms]) => `${name}=${ms === null ? 'n/a' : `${formatMs(ms)}ms`}`,
    );
    process.stderr.write(
      `[cold-start] run ${index}/${args.runs}: ${progress.join(' ')}\n`,
    );
  }
  return runs;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const runs = args.parse ? loadRunsFromDir(args.parse) : runMeasurements(args);
  const summary = summarizeRuns(runs);
  const markdown = formatMarkdownSummary(summary, { label: args.label });
  const json = `${JSON.stringify(
    { label: args.label, ...summary, runs },
    null,
    2,
  )}\n`;

  if (args.outDir) {
    fs.writeFileSync(path.join(args.outDir, 'summary.json'), json);
    fs.writeFileSync(path.join(args.outDir, 'summary.md'), markdown);
  }
  process.stdout.write(args.json ? json : markdown);

  if (runs.every(run => run.rawCount === 0)) {
    throw new Error(
      `No ${TRACE_TAG} lines found. Was the app built with EXPO_PUBLIC_STARTUP_TRACE=1?`,
    );
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[cold-start] ${error.message}\n`);
    if (/^(Unknown argument|--)/.test(error.message)) {
      process.stderr.write(`${USAGE}\n`);
    }
    process.exitCode = 1;
  }
}

module.exports = {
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
};
