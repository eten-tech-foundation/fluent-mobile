# SQLite Hydration Write Cost Investigation (#762)

- **Issue:** [#762](https://github.com/eten-tech-foundation/fluent-mobile/issues/762)
- **Date:** 2026-12-16
- **Repo baseline analyzed:** `d5aa9eabf81815e2b54552f6ea7b9b824ab03bd6`
- **Reproducible benchmark:** `scripts/benchmark-sqlite-hydration.mjs`
- **Regression check:** `scripts/benchmark-sqlite-hydration.test.cjs`
- **Decision:** **Defer production repository changes** until Android device/emulator profiling confirms that SQLite write time is a material portion of end-to-end Android sync wall time.

## Scope and current HEAD status

Issue #762 referenced commit `fe0117412a1f29fec2182e6b6aa0ed8b60e93955`, before commit `23b36d88` (#934) landed bounded SQLite chunking for several bulk hydration paths. In current `HEAD`:

| Hydration path | File | Current `HEAD` behavior | Still per-row? |
| --- | --- | --- | --- |
| `insertMasterData` (languages, bibles) | `src/db/repository.ts` | Chunked (`MASTER_DATA_CHUNK_ROWS = 100`, `<= 500` binds) via `upsertCatalogueChunks` (`SELECT` + multi-row `INSERT OR IGNORE` for absent rows; per-row `INSERT OR IGNORE` + `UPDATE` for changed rows). | Only changed rows + `books` (66 rows) |
| `insertBibleTexts` | `src/db/repository.ts` | Chunked (`BIBLE_TEXT_CHUNK_VERSES = 100`, `<= 600` binds) for **all-new** chunks via `isNewBibleTextChunk` + `insertNewBibleTextChunk`. If any verse in a 100-verse chunk already exists, falls back to per-verse `upsertBibleTextVerse`. | **Yes on warm/mixed chunks** (2 statements/verse, unconditional `UPDATE text`) |
| `upsertPericopeSet` | `src/db/repositories/pericopesRepository.ts` | `DELETE` + chunked multi-row `INSERT ... ON CONFLICT DO UPDATE` (`PERICOPE_INSERT_CHUNK_ROWS = 100`, `<= 700` binds). | No (already batched) |
| `insertChapterAssignmentSyncData` | `src/db/repository.ts` | Per-row `insertChapterAssignmentTx` (`15` binds/row, `ON CONFLICT(id) DO UPDATE` with correlated `EXISTS` on `stage_advance_queue`) plus per-row `insertProjectUnitTx`. | **Yes (100% per-row)** |

**Driver note (`@op-engineering/op-sqlite`):** `Transaction` exposes `execute`, `commit`, and `rollback`, not `prepareStatement` or `executeBatch` (those live on `DB`). Inside `db.transaction(...)`, bounded multi-row SQL works directly with the existing `Transaction` interface, whereas prepared statements would require a different transaction/driver pattern.

## Methodology and environment

- **Command:** `node scripts/benchmark-sqlite-hydration.mjs --iterations 15 --warmup 3 --json`
- **Host:** Node `v24.14.0`, SQLite `3.51.2` (`node:sqlite` `DatabaseSync`), `darwin/arm64`, Apple M1 Pro (10 cores)
- **Database state:** Isolated scratch SQLite files in `os.tmpdir()` using the exact table definitions, indexes, and `recordings_upload_intent_changed` trigger from `src/db/schema.ts` for the benchmarked tables (`users`, `languages`, `books`, `bibles`, `projects`, `project_units`, `chapter_assignments`, `stage_advance_queue`, `bible_texts`, `recordings`, `pericope_sets`, `pericope_verses`; unrelated tables such as `download_queue`, `user_projects`, `chapter_claim_queue`, `recording_deletions`, and `bible_text_absences` are omitted), plus pragmas from `src/db/index.ts` (`foreign_keys=ON`, `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=5000`). Each measured iteration clones an identical checkpointed base snapshot before starting the timer and deletes its scratch files afterward. No user databases or QA data are touched.
- **Fixtures (synthetic, deterministic):**
  - Master data: `1,000` languages, `66` books, `400` bibles (`1,466` rows)
  - Bible texts: `1,500` verses (`50` chapters x `30` verses) + `60` `recordings` rows referencing verses; warm mixed reconcile applies `75` text-only edits (exact `5%`, `i % 20 === 1`) and `30` server-id remaps (exact `2%`, `i % 50 === 0`, including `1` colliding PK-swap pair at indices `0` and `50` that both have seeded `recordings` FKs, exercising `parkBibleTextRow` and `recordings_upload_intent_changed`)
  - Pericopes: `1,533` verses replacing one book while preserving a second pericope set
  - Chapter assignments: `1,200` assignments across `20` project units, `2` bibles, `66` books, plus `30` pending `stage_advance_queue` rows and mixed `hasConflict` known/unknown values
- **Parameter bound:** Every chunked variant stays under SQLite's legacy `999`-variable ceiling (`<= 500` binds for master data, `<= 600` for bible texts, `<= 700` for pericopes, `<= 520` / `<= 780` at `60` rows x `13` binds for chapter assignments).

## Critical limitations (do not extrapolate to Android)

1. **No Android JS/native overhead measurement:** Desktop `node:sqlite` executes synchronous C++ bindings on host CPU and SSD. It does not measure React Native / Hermes JS execution, `op-sqlite` async JSI/bridge serialization, Android flash storage latency, or thermal throttling.
2. **No end-to-end sync claim:** This benchmark isolates SQLite write transactions only. It does not measure HTTP fetch, JSON parsing, retry logic, KV writes, or React Query invalidation, and cannot identify whether SQLite writes are the runtime hot path on Android.
3. **Memory metrics are coarse desktop deltas:** `maxHeapDeltaKB` and `maxRssDeltaKB` reflect Node V8 heap and host RSS differences around each iteration (sensitive to GC timing), not Android Hermes/native memory. Multi-row chunking allocates bounded per-chunk SQL strings and flat parameter arrays proportional to `chunkSize * columns` (at most `700` scalar binds per statement in tested variants).
4. **Isolated `os.tmpdir()` scratch files and host filesystem variance:** Every iteration clones and commits a fresh temporary SQLite file in `os.tmpdir()` (`APFS` on macOS). Host OS disk/WAL contention can produce single-iteration tail outliers (for example, `master-warm-10pct-changed` `multi-row-upsert-tx` reached a `71.245 ms` max/p95 despite a `2.312 ms` median and `1.239 ms` IQR). Medians and IQR are reported alongside `stdDev`, `p95`, `min`, and `max`.

## Results (15 measured iterations, 3 warmup, identical base DB state)

### Workload A: Master data (`1,466` rows)

| Scenario | Variant | Median (ms) | IQR (ms) | StdDev (ms) | p95 (ms) | Min-Max (ms) | Stmts | Max binds | Chunk | SQLite changes | Max Heap/RSS delta (KB) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `master-cold` | `per-row-tx (pre-#934)` | 12.255 | 0.956 | 2.546 | 21.391 | 11.036-21.391 | 2932 | 9 | 1 | 1466 | 1212 / 544 |
| `master-cold` | `prepared-tx` | 3.014 | 0.283 | 0.214 | 3.598 | 2.764-3.598 | 2932 | 9 | 1 | 1466 | 1621 / 16 |
| `master-cold` | `head-chunked-tx (#934)` | 2.977 | 0.249 | 1.190 | 7.686 | 2.611-7.686 | 160 | 500 | 100 | 1466 | 984 / 944 |
| `master-cold` | `multi-row-upsert-tx` | 2.031 | 0.215 | 0.122 | 2.254 | 1.810-2.254 | 15 | 500 | 100 | 1466 | 396 / 16 |
| `master-warm-unchanged` | `per-row-tx (pre-#934)` | 11.038 | 1.265 | 0.667 | 12.558 | 10.348-12.558 | 2932 | 9 | 1 | 0 | 921 / 912 |
| `master-warm-unchanged` | `prepared-tx` | 2.350 | 0.117 | 0.250 | 3.291 | 2.224-3.291 | 2932 | 9 | 1 | 0 | 1621 / 176 |
| `master-warm-unchanged` | `head-chunked-tx (#934)` | 1.947 | 0.167 | 0.158 | 2.436 | 1.830-2.436 | 146 | 100 | 100 | 0 | 1286 / 128 |
| `master-warm-unchanged` | `multi-row-upsert-tx` | 1.522 | 0.107 | 0.078 | 1.741 | 1.425-1.741 | 15 | 500 | 100 | 0 | 395 / 16 |
| `master-warm-10pct-changed` | `per-row-tx (pre-#934)` | 12.660 | 1.359 | 0.737 | 13.274 | 11.260-13.274 | 2932 | 9 | 1 | 141 | 921 / 96 |
| `master-warm-10pct-changed` | `prepared-tx` | 2.884 | 0.217 | 0.149 | 3.158 | 2.619-3.158 | 2932 | 9 | 1 | 141 | 1582 / 16 |
| `master-warm-10pct-changed` | `head-chunked-tx (#934)` | 3.887 | 0.293 | 0.444 | 5.493 | 3.501-5.493 | 426 | 100 | 100 | 141 | 1371 / 192 |
| `master-warm-10pct-changed` | `multi-row-upsert-tx` | 2.312 | 1.239 | 19.411 | 71.245 | 1.893-71.245 | 15 | 500 | 100 | 141 | 393 / 32 |

### Workload B: Bible texts (`1,500` verses, `60` recordings FK)

| Scenario | Variant | Median (ms) | IQR (ms) | StdDev (ms) | p95 (ms) | Min-Max (ms) | Stmts | Max binds | Chunk | SQLite changes | Max Heap/RSS delta (KB) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `bible-texts-cold` | `per-row-tx (pre-#934)` | 29.445 | 1.724 | 1.486 | 32.949 | 27.998-32.949 | 4500 | 6 | 1 | 1500 | 793 / 1536 |
| `bible-texts-cold` | `prepared-tx` | 5.614 | 0.291 | 1.027 | 9.486 | 5.333-9.486 | 4500 | 6 | 1 | 1500 | 579 / 16 |
| `bible-texts-cold` | `head-chunked-tx (#934)` | 5.867 | 1.187 | 0.639 | 7.496 | 5.248-7.496 | 45 | 600 | 100 | 1500 | 1360 / 1296 |
| `bible-texts-cold` | `bounded-chunk-upsert-tx` | 5.274 | 0.211 | 0.214 | 5.876 | 4.890-5.876 | 45 | 600 | 100 | 1500 | 1688 / 80 |
| `bible-texts-warm-unchanged` | `per-row-tx (pre-#934)` | 11.446 | 0.539 | 0.686 | 13.678 | 10.989-13.678 | 3000 | 4 | 1 | 1500 | 967 / 1216 |
| `bible-texts-warm-unchanged` | `prepared-tx` | 2.609 | 0.178 | 0.146 | 3.023 | 2.440-3.023 | 3000 | 4 | 1 | 1500 | 842 / 112 |
| `bible-texts-warm-unchanged` | `head-chunked-tx (#934)` | 12.519 | 1.144 | 0.730 | 14.373 | 11.783-14.373 | 3015 | 100 | 100 | 1500 | 1862 / 224 |
| `bible-texts-warm-unchanged` | `bounded-chunk-upsert-tx` | 4.853 | 0.246 | 0.444 | 6.484 | 4.574-6.484 | 30 | 400 | 100 | 0 | 3904 / 160 |
| `bible-texts-warm-mixed-remap` | `per-row-tx (pre-#934)` | 14.256 | 1.452 | 0.905 | 16.834 | 13.610-16.834 | 3124 | 6 | 1 | 1625 | 994 / 336 |
| `bible-texts-warm-mixed-remap` | `prepared-tx` | 4.565 | 0.501 | 0.928 | 8.019 | 4.121-8.019 | 3124 | 6 | 1 | 1625 | 886 / 112 |
| `bible-texts-warm-mixed-remap` | `head-chunked-tx (#934)` | 15.836 | 1.386 | 0.954 | 18.347 | 14.688-18.347 | 3139 | 100 | 100 | 1625 | 1859 / 240 |
| `bible-texts-warm-mixed-remap` | `bounded-chunk-upsert-tx` | 8.852 | 1.260 | 0.893 | 11.466 | 8.131-11.466 | 229 | 400 | 100 | 230 | 3906 / 3696 |

### Workload C: Pericope book replacement (`1,533` verses)

| Scenario | Variant | Median (ms) | IQR (ms) | StdDev (ms) | p95 (ms) | Min-Max (ms) | Stmts | Max binds | Chunk | SQLite changes | Max Heap/RSS delta (KB) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pericope-book-replace` | `per-row-tx (pre-#934)` | 14.048 | 1.123 | 1.624 | 20.183 | 13.478-20.183 | 1534 | 7 | 1 | 2033 | 349 / 32 |
| `pericope-book-replace` | `prepared-tx` | 4.224 | 0.359 | 0.182 | 4.583 | 3.988-4.583 | 1534 | 7 | 1 | 2033 | 279 / 16 |
| `pericope-book-replace` | `head-chunked-tx (#934)` | 5.151 | 0.394 | 0.239 | 5.662 | 4.788-5.662 | 17 | 700 | 100 | 2033 | 580 / 16 |

### Workload D: Chapter assignments (`1,200` assignments, `30` pending `stage_advance_queue`)

| Scenario | Variant | Median (ms) | IQR (ms) | StdDev (ms) | p95 (ms) | Min-Max (ms) | Stmts | Max binds | Chunk | SQLite changes | Max Heap/RSS delta (KB) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `chapter-assignments-cold` | `head-per-row-tx (HEAD)` | 55.527 | 1.345 | 1.561 | 60.665 | 54.421-60.665 | 1200 | 15 | 1 | 1200 | 827 / 32 |
| `chapter-assignments-cold` | `prepared-tx` | 4.373 | 2.427 | 3.470 | 17.696 | 4.059-17.696 | 1200 | 15 | 1 | 1200 | 817 / 32 |
| `chapter-assignments-cold` | `multi-row-upsert-tx` | 6.236 | 0.351 | 0.504 | 8.074 | 5.958-8.074 | 40 | 520 | 60 | 1200 | 882 / 32 |
| `chapter-assignments-warm-unchanged` | `head-per-row-tx (HEAD)` | 51.422 | 0.703 | 0.943 | 54.870 | 50.922-54.870 | 1200 | 15 | 1 | 0 | 827 / 16 |
| `chapter-assignments-warm-unchanged` | `prepared-tx` | 1.919 | 0.119 | 0.293 | 3.029 | 1.851-3.029 | 1200 | 15 | 1 | 0 | 817 / 0 |
| `chapter-assignments-warm-unchanged` | `multi-row-upsert-tx` | 4.503 | 0.132 | 0.167 | 5.095 | 4.379-5.095 | 40 | 520 | 60 | 0 | 877 / 0 |
| `chapter-assignments-warm-10pct-changed` | `head-per-row-tx (HEAD)` | 52.280 | 1.040 | 0.513 | 52.830 | 51.379-52.830 | 1200 | 15 | 1 | 120 | 827 / 16 |
| `chapter-assignments-warm-10pct-changed` | `prepared-tx` | 2.720 | 0.396 | 0.784 | 5.354 | 2.618-5.354 | 1200 | 15 | 1 | 120 | 770 / 16 |
| `chapter-assignments-warm-10pct-changed` | `multi-row-upsert-tx` | 5.607 | 0.179 | 0.189 | 5.844 | 5.115-5.844 | 40 | 520 | 60 | 120 | 877 / 16 |

## Equivalence and rollback verification

Every variant in all 10 scenarios passed automated verification in `scripts/benchmark-sqlite-hydration.mjs` (and in `scripts/benchmark-sqlite-hydration.test.cjs`, including a timed text-report smoke run and CLI round-validation checks):

- **Row equivalence:** Post-transaction dumps of all affected tables matched the per-row reference variant byte-for-byte, including:
  - FK ordering (`languages` -> `bibles`, `bible_texts` <- `recordings`, `chapter_assignments` <- `stage_advance_queue`)
  - `recordings.bible_text_id` remapping and `recordings_upload_intent_changed` trigger updates on `bible_texts` server-id changes, including a colliding PK-swap pair that exercises `parkBibleTextRow`
  - Untouched pericope sets during single-book replacement
  - `stage_advance_queue` `EXISTS` guard, `MAX(total_verses)`, and `has_conflict` known/unknown semantics on `chapter_assignments`
- **Rollback equivalence:** Injecting a mid-batch constraint/FK failure inside the transaction on both cold and warm populated snapshots (`master-cold`, `bible-texts-cold`, `bible-texts-warm-mixed-remap`, `pericope-book-replace`, `chapter-assignments-cold`, `chapter-assignments-warm-10pct-changed`) threw, and rollback restored the captured table dumps exactly, including pre-existing rows, `recordings.bible_text_id`, and `recordings.upload_intent_version`.

## Key observations and next steps

1. **Already addressed in `HEAD` (#934):** Cold master-data, cold bible-text, and pericope book replacement are already chunked at `100` rows/statement (`<= 700` binds), cutting statement counts by 18x-100x versus pre-#934 per-row loops.
2. **Largest remaining unbatched write path in `HEAD`:** `insertChapterAssignmentSyncData` still executes 1 statement per row (`1,200` statements for `1,200` rows). On desktop scratch SQLite, re-preparing the 15-bind `ON CONFLICT ... EXISTS` query per row dominates (`51-56 ms` median); a `60`-row multi-row upsert (`<= 780` binds, `40` statements) drops desktop SQLite time to `4.5-6.2 ms` while preserving exact `has_conflict` and `stage_advance_queue` semantics.
3. **Warm bible-text reconcile fallback:** On warm `bible_texts` chunks, `HEAD`'s `isNewBibleTextChunk` returns `false` if even one verse exists locally, falling back to `3,015` statements and `1,500` unconditional `UPDATE text` writes even when 0 verses changed. Checking `text` equality and batching updates reduced statements to `30` (`0` writes) on unchanged warm re-sync and `229` (`230` writes, including `recordings` FK remaps and trigger updates) on mixed 5%-edit/2%-remap reconcile, at the cost of reading full `text` columns in the chunk lookup (higher temporary heap delta: `~3.9 MB` vs `~1.9 MB` in Node).
4. **Why production changes are deferred:** On desktop scratch SQLite, even the slowest unbatched `1,200`-row path is ~56 ms. While Android `op-sqlite` per-call async bridge overhead could amplify 1,200-3,000 statements materially, desktop SQLite cannot prove that. Before changing production repository SQL, capture timed Android device/emulator sync spans for `insertChapterAssignmentSyncData` and warm `insertBibleTexts` on representative production-sized payloads.
