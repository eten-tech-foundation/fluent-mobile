'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.join(__dirname, '..');
const scriptPath = path.join(repoRoot, 'scripts/benchmark-sqlite-hydration.mjs');

function hasNodeSqlite() {
  const probe = spawnSync(
    process.execPath,
    ['-e', "const s = require('node:sqlite'); const db = new s.DatabaseSync(':memory:'); db.close();"],
    { encoding: 'utf8', timeout: 5000 },
  );
  return probe.status === 0;
}

const describeSqlite = hasNodeSqlite() ? describe : describe.skip;

describeSqlite('benchmark-sqlite-hydration (#762)', () => {
  it('verifies row equivalence, rollback equivalence, and parameter bounds across all hydration scenarios', () => {
    const result = spawnSync(
      process.execPath,
      [scriptPath, '--verify-only', '--json'],
      {
        encoding: 'utf8',
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000,
      },
    );

    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);

    expect(report.environment.sqliteLegacyMaxParams).toBe(999);
    expect(report.scenarios.map(s => s.scenarioId)).toEqual([
      'master-cold',
      'master-warm-unchanged',
      'master-warm-10pct-changed',
      'bible-texts-cold',
      'bible-texts-warm-unchanged',
      'bible-texts-warm-mixed-remap',
      'pericope-book-replace',
      'chapter-assignments-cold',
      'chapter-assignments-warm-unchanged',
      'chapter-assignments-warm-10pct-changed',
    ]);

    for (const scenario of report.scenarios) {
      for (const variant of scenario.variants) {
        expect(variant.equivalenceVerified).toBe(true);
        expect(variant.maxBindsPerStatement).toBeLessThanOrEqual(999);
      }
    }

    const rollbackScenarios = [
      'master-cold',
      'bible-texts-cold',
      'bible-texts-warm-mixed-remap',
      'pericope-book-replace',
      'chapter-assignments-cold',
      'chapter-assignments-warm-10pct-changed',
    ];
    for (const id of rollbackScenarios) {
      const scenario = report.scenarios.find(s => s.scenarioId === id);
      expect(scenario).toBeDefined();
      for (const variant of scenario.variants) {
        expect(variant.rollbackVerified).toBe(true);
      }
    }

    const warmUnchangedBible = report.scenarios.find(
      s => s.scenarioId === 'bible-texts-warm-unchanged',
    );
    const headWarmBible = warmUnchangedBible.variants.find(v =>
      v.variant.startsWith('head-chunked-tx'),
    );
    const boundedWarmBible = warmUnchangedBible.variants.find(
      v => v.variant === 'bounded-chunk-upsert-tx',
    );
    expect(headWarmBible.sqliteChanges).toBe(1500);
    expect(boundedWarmBible.sqliteChanges).toBe(0);
  });

  it('runs a minimal timed text report smoke check', () => {
    const result = spawnSync(
      process.execPath,
      [scriptPath, '--iterations', '1', '--warmup', '0'],
      {
        encoding: 'utf8',
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000,
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('SQLite Hydration Write Benchmark (#762');
    expect(result.stdout).toContain('bible-texts-warm-mixed-remap');
    expect(result.stdout).toContain('median=');
    expect(result.stdout).toContain('iqr=');
    expect(result.stdout).toContain('p95=');
    expect(result.stdout).toContain('rollback=ok');
  });

  it('rejects invalid --iterations and --warmup CLI values', () => {
    for (const args of [
      ['--iterations', '0'],
      ['--iterations', 'abc'],
      ['--iterations'],
      ['--warmup', '-1'],
      ['--warmup', 'NaN'],
    ]) {
      const result = spawnSync(process.execPath, [scriptPath, ...args], {
        encoding: 'utf8',
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Invalid|Missing/);
    }
  });
});
