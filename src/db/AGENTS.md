# src/db — local SQLite

Agents: UI reads here after sync; writes happen only in the repository. See [`.cursor/rules/architecture.mdc`](../../.cursor/rules/architecture.mdc).

| File | Role |
| ---- | ---- |
| `schema.ts` | `CREATE TABLE` statements (baseline for migration v1) |
| `migrations.ts` | Versioned `PRAGMA user_version` runner + table-rebuild helper |
| `index.ts` | Open DB, pragmas, `runMigrations` |
| `db.ts` | `getDatabase()` / `setDatabase()` singleton |
| `repository.ts` | Inserts/upserts in transactions |
| `queries.ts` | SELECTs for UI |

## Rules

- Call `getDatabase()` only **after** `initializeDatabase()` (throws otherwise).
- Schema changes go through **versioned migrations** in `migrations.ts` — do not reintroduce ignore-errors `ALTER` arrays.
- Foreign keys are enabled in init; use transactions in `repository.ts`.
- Screens must not write SQL — use `queries.ts` / `repository.ts`.

## Adding a synced entity

1. Table in `schema.ts` **and** a new migration version that applies it for existing installs
2. Types in `src/types/db/types.ts`
3. API + sync step (`services/`)
4. Inserts in `repository.ts`
5. Reads in `queries.ts` if UI needs them

## Migrations

- `runMigrations(db)` applies steps with `version > PRAGMA user_version`, once each, in a transaction.
- Use `rebuildTable()` for SQLite FK/default/type changes (#99 / #103).
- Current schema version: see `CURRENT_SCHEMA_VERSION` in `migrations.ts` (v3 = `projects.metadata`; v4 = `chapter_assignments` assigned-user FK + `idx_ca_assigned_user`; v5 = `user_projects.user_id` FK; v6 = `recordings.recorded_by_user_id`; v7 = `recordings.is_latest` renamed to `is_selected`; v8 = `download_queue` table #51; v9 = `download_queue.user_id` #53; v10 = user-scoped `idx_dq_active_resource` #53; v11 = `chapter_claim_queue` table; v12 = `recordings.is_canonical`; v13 = `chapter_assignments.has_conflict` #260; v14 = `recordings.version_token`; v15 = pericope tables; v16 = bible_texts server-id remap flag #469; v17 = recordings granularity + verse range #410; v18 = `project_units_name`; v19 = `recordings_project_unit_id`; v20 = download_queue scoped identity #504; v21 = recording `server_take_id` + `recording_deletions` #716; v22 = Reference Images `kind` backfill #417; v23 = `stage_advance_queue` #257; v24 = `bible_text_absences`; v25 = recording upload-intent trigger; v26 = `recordings.recorded_with_pending_claim` #1094; v27 = `chapter_assignments.claim_conflict_user_id` #1094; v28 = `recordings.alternate_notice` #1098).
- Unit tests: `migrations.test.ts` uses an in-memory fake driver. Real-SQLite proof (Node `node:sqlite`, no native dep) is `migrations.realSqlite.test.ts` via `src/test/realSqlite.ts` (#718).

## Recordings linkage

- Canonical link is `recordings.bible_text_id → bible_texts.id` (not `chapter_assignment_id`).
- **`bible_texts.id` is the Fluent API verse id** (bulk-texts `verses[].id`), not a local surrogate — upload sends it as `bibleTextId` (#469).
- Chapter aggregates join assignments → chapter `bible_texts` → latest recordings for the active user (`RECORDINGS_JOIN_CA` binds `recorded_by_user_id`).
- Capture attribution: `recorded_by_user_id` from `getActiveUserId()` (#105); take / `is_selected` scoped per user.
