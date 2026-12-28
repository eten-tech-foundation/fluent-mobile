import type {
  DB,
  QueryResult,
  Scalar,
  Transaction,
} from '@op-engineering/op-sqlite';
import {
  createTableQueries,
  RECORDING_UPLOAD_INTENT_TRIGGER_SQL,
} from './schema';
import { logger } from '../utils/logger';

const log = logger.create('Migrations');

/** Anything that can run SQL (DB or in-transaction handle). */
export type SqlExecutor = {
  execute: (query: string, params?: Scalar[]) => Promise<QueryResult>;
};

export type Migration = {
  version: number;
  name: string;
  up: (db: SqlExecutor) => Promise<void>;
};

export const CURRENT_SCHEMA_VERSION = 26;

export async function getUserVersion(db: SqlExecutor): Promise<number> {
  const result = await db.execute('PRAGMA user_version');
  const row = result.rows[0] as { user_version?: number } | undefined;
  return row?.user_version ?? 0;
}

export async function setUserVersion(
  db: SqlExecutor,
  version: number,
): Promise<void> {
  await db.execute(`PRAGMA user_version = ${version}`);
}

export async function columnExists(
  db: SqlExecutor,
  tableName: string,
  columnName: string,
): Promise<boolean> {
  const result = await db.execute(`PRAGMA table_info(${tableName})`);
  return result.rows.some(row => row.name === columnName);
}

export async function addColumnIfMissing(
  db: SqlExecutor,
  tableName: string,
  columnName: string,
  columnSql: string,
): Promise<void> {
  if (await columnExists(db, tableName, columnName)) {
    return;
  }
  await db.execute(
    `ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnSql}`,
  );
}

export type RebuildTableOptions = {
  tableName: string;
  /** CREATE TABLE for the temporary `_new` table (must use `${tableName}_new`). */
  createSql: string;
  /** INSERT INTO … SELECT … FROM old table. */
  copySql: string;
  /** Indexes to recreate after rename. */
  indexes?: string[];
};

/**
 * SQLite table rebuild for FK / default / column-type changes.
 * Pattern: create `_new` → copy → drop old → rename → indexes.
 * Used by #99 (`chapter_assignments`) and #103 (`user_projects`).
 */
export async function rebuildTable(
  db: SqlExecutor,
  options: RebuildTableOptions,
): Promise<void> {
  const { tableName, createSql, copySql, indexes = [] } = options;
  const tempName = `${tableName}_new`;

  await db.execute(createSql);
  await db.execute(copySql);
  await db.execute(`DROP TABLE ${tableName}`);
  await db.execute(`ALTER TABLE ${tempName} RENAME TO ${tableName}`);

  for (const indexSql of indexes) {
    await db.execute(indexSql);
  }
}

async function applyBaselineSchema(db: SqlExecutor): Promise<void> {
  for (const query of createTableQueries) {
    await db.execute(query);
  }
}

async function applyVerseProgressColumns(db: SqlExecutor): Promise<void> {
  await addColumnIfMissing(
    db,
    'chapter_assignments',
    'peer_checker_id',
    'INTEGER',
  );
  await addColumnIfMissing(
    db,
    'chapter_assignments',
    'total_verses',
    'INTEGER NOT NULL DEFAULT 0',
  );
  await addColumnIfMissing(
    db,
    'chapter_assignments',
    'completed_verses',
    'INTEGER NOT NULL DEFAULT 0',
  );
}

/**
 * Restore `assigned_user_id` FK + `status` default + My Work index (#99).
 * Orphan assignment user ids are nulled so the copy succeeds with FKs on.
 * `user_projects.user_id` FK rebuild is owned by #103.
 */
export async function restoreChapterAssignmentAssignedUserIntegrity(
  db: SqlExecutor,
): Promise<void> {
  await rebuildTable(db, {
    tableName: 'chapter_assignments',
    createSql: `CREATE TABLE chapter_assignments_new (
      id               INTEGER PRIMARY KEY,
      project_unit_id  INTEGER NOT NULL REFERENCES project_units(id) ON DELETE CASCADE,
      bible_id         INTEGER NOT NULL REFERENCES bibles(id),
      book_id          INTEGER NOT NULL REFERENCES books(id),
      chapter_number   INTEGER NOT NULL,
      assigned_user_id INTEGER REFERENCES users(id),
      peer_checker_id  INTEGER,
      status           TEXT NOT NULL DEFAULT 'not_started',
      submitted_time   TEXT,
      updated_at       TEXT NOT NULL,
      total_verses     INTEGER NOT NULL DEFAULT 0,
      completed_verses INTEGER NOT NULL DEFAULT 0,
      UNIQUE (project_unit_id, bible_id, book_id, chapter_number)
    )`,
    copySql: `INSERT INTO chapter_assignments_new (
      id, project_unit_id, bible_id, book_id, chapter_number,
      assigned_user_id, peer_checker_id, status, submitted_time, updated_at,
      total_verses, completed_verses
    )
    SELECT
      ca.id,
      ca.project_unit_id,
      ca.bible_id,
      ca.book_id,
      ca.chapter_number,
      CASE WHEN u.id IS NOT NULL THEN ca.assigned_user_id ELSE NULL END,
      ca.peer_checker_id,
      COALESCE(ca.status, 'not_started'),
      ca.submitted_time,
      ca.updated_at,
      COALESCE(ca.total_verses, 0),
      COALESCE(ca.completed_verses, 0)
    FROM chapter_assignments ca
    LEFT JOIN users u ON u.id = ca.assigned_user_id`,
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_ca_project_unit ON chapter_assignments(project_unit_id)',
      'CREATE INDEX IF NOT EXISTS idx_ca_assigned_user ON chapter_assignments(assigned_user_id)',
    ],
  });
}

/**
 * Add `user_projects.user_id` FK to `users(id)` (#103).
 * Orphan membership rows (unknown user or project) are dropped so the copy
 * succeeds with foreign keys enabled.
 */
export async function restoreUserProjectsUserIntegrity(
  db: SqlExecutor,
): Promise<void> {
  await rebuildTable(db, {
    tableName: 'user_projects',
    createSql: `CREATE TABLE user_projects_new (
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, project_id)
    )`,
    copySql: `INSERT INTO user_projects_new (user_id, project_id)
    SELECT up.user_id, up.project_id
    FROM user_projects up
    INNER JOIN users u ON u.id = up.user_id
    INNER JOIN projects p ON p.id = up.project_id`,
    indexes: [
      'CREATE INDEX IF NOT EXISTS idx_up_user ON user_projects(user_id)',
    ],
  });
}

/**
 * Attribute recordings to the capturing account (#105).
 * Existing rows stay nullable; new captures set `recorded_by_user_id`.
 */
export async function addRecordingsRecordedByUser(
  db: SqlExecutor,
): Promise<void> {
  // Mid-version fixtures may lack `recordings`; production always has it after v1.
  const info = await db.execute('PRAGMA table_info(recordings)');
  if (!info.rows.length) {
    return;
  }
  await addColumnIfMissing(
    db,
    'recordings',
    'recorded_by_user_id',
    'INTEGER REFERENCES users(id)',
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_rec_verse_user
     ON recordings(bible_text_id, recorded_by_user_id, is_latest)`,
  );
}

async function applyProjectMetadataColumn(db: SqlExecutor): Promise<void> {
  await addColumnIfMissing(db, 'projects', 'metadata', 'TEXT');
}

/**
 * Rename `recordings.is_latest` → `is_selected` (#71).
 * After #71, the flag marks the take chosen as the active draft, which is
 * not necessarily the most recently recorded take
 * */
export async function renameRecordingsIsLatestToIsSelected(
  db: SqlExecutor,
): Promise<void> {
  const info = await db.execute('PRAGMA table_info(recordings)');
  if (!info.rows.length) {
    return;
  }
  const hasOldColumn = info.rows.some(
    row => (row as { name?: string }).name === 'is_latest',
  );
  const hasNewColumn = info.rows.some(
    row => (row as { name?: string }).name === 'is_selected',
  );
  if (hasNewColumn || !hasOldColumn) {
    return;
  }
  await db.execute(
    'ALTER TABLE recordings RENAME COLUMN is_latest TO is_selected',
  );

  await db.execute('DROP INDEX IF EXISTS idx_rec_verse');
  await db.execute('DROP INDEX IF EXISTS idx_rec_verse_user');

  await db.execute(`
  CREATE INDEX IF NOT EXISTS idx_rec_verse
  ON recordings(bible_text_id, is_selected)
`);

  await db.execute(`
  CREATE INDEX IF NOT EXISTS idx_rec_verse_user
  ON recordings(bible_text_id, recorded_by_user_id, is_selected)
`);
}

export async function addRecordingsCanonicalColumn(
  db: SqlExecutor,
): Promise<void> {
  const info = await db.execute('PRAGMA table_info(recordings)');
  if (!info.rows.length) {
    return;
  }
  await addColumnIfMissing(
    db,
    'recordings',
    'is_canonical',
    'INTEGER NOT NULL DEFAULT 0',
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_rec_canonical
     ON recordings(bible_text_id, is_canonical)`,
  );
}

async function applyDownloadQueueTable(db: SqlExecutor): Promise<void> {
  await db.execute(
    `CREATE TABLE IF NOT EXISTS download_queue (
      id              TEXT PRIMARY KEY,
      project_id      INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      tier            INTEGER NOT NULL,
      kind            TEXT NOT NULL,
      resource_name   TEXT NOT NULL,
      label           TEXT NOT NULL,
      source_url      TEXT,
      file_ext        TEXT,
      status          TEXT NOT NULL DEFAULT 'queued',
      progress        REAL NOT NULL DEFAULT 0,
      bytes_total     INTEGER,
      local_file_path TEXT,
      resume_data     TEXT,
      queue_order     INTEGER NOT NULL,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    )`,
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_dq_project ON download_queue(project_id)`,
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_dq_status ON download_queue(status)`,
  );
  await db.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_dq_active_resource
     ON download_queue(project_id, kind, resource_name)
     WHERE status != 'completed'`,
  );
  await addColumnIfMissing(db, 'download_queue', 'source_url', 'TEXT');
  await addColumnIfMissing(db, 'download_queue', 'file_ext', 'TEXT');
  await addColumnIfMissing(db, 'download_queue', 'resume_data', 'TEXT');
  await addColumnIfMissing(db, 'download_queue', 'serialized_content', 'TEXT');
}

async function addDownloadQueueUserId(db: SqlExecutor): Promise<void> {
  await addColumnIfMissing(
    db,
    'download_queue',
    'user_id',
    'INTEGER REFERENCES users(id) ON DELETE CASCADE',
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_dq_user ON download_queue(user_id)`,
  );
}

async function scopeDownloadQueueActiveResourceIndex(
  db: SqlExecutor,
): Promise<void> {
  await db.execute(`DROP INDEX IF EXISTS idx_dq_active_resource`);
  await db.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_dq_active_resource
     ON download_queue(user_id, project_id, kind, resource_name)
     WHERE status != 'completed'`,
  );
}

async function applyStageAdvanceQueueTable(db: SqlExecutor): Promise<void> {
  await db.execute(
    `CREATE TABLE IF NOT EXISTS stage_advance_queue (
      id                    INTEGER PRIMARY KEY,
      chapter_assignment_id INTEGER NOT NULL REFERENCES chapter_assignments(id) ON DELETE CASCADE,
      user_id               INTEGER NOT NULL REFERENCES users(id),
      from_status           TEXT NOT NULL,
      to_status             TEXT NOT NULL,
      peer_checker_id       INTEGER,
      created_at            TEXT NOT NULL,
      sync_status           TEXT NOT NULL DEFAULT 'pending'
    )`,
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_saq_chapter_assignment ON stage_advance_queue(chapter_assignment_id)`,
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_saq_status ON stage_advance_queue(sync_status)`,
  );
}

async function applyBibleTextAbsencesTable(db: SqlExecutor): Promise<void> {
  await db.execute(
    `CREATE TABLE IF NOT EXISTS bible_text_absences (
      bible_id       INTEGER NOT NULL,
      book_id        INTEGER NOT NULL,
      chapter_number INTEGER NOT NULL,
      recorded_at    TEXT NOT NULL,
      PRIMARY KEY (bible_id, book_id, chapter_number)
    )`,
  );
}

async function applyChapterClaimQueueTable(db: SqlExecutor): Promise<void> {
  await db.execute(
    `CREATE TABLE IF NOT EXISTS chapter_claim_queue (
      id                    INTEGER PRIMARY KEY,
      chapter_assignment_id INTEGER NOT NULL REFERENCES chapter_assignments(id) ON DELETE CASCADE,
      user_id               INTEGER NOT NULL REFERENCES users(id),
      claimed_at            TEXT NOT NULL,
      sync_status           TEXT NOT NULL DEFAULT 'pending'
    )`,
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_ccq_chapter_assignment ON chapter_claim_queue(chapter_assignment_id)`,
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_ccq_status ON chapter_claim_queue(sync_status)`,
  );
}

/** Chapter-level unresolved audio-take conflict rollup (#260 / fluent-api#271). */
async function addChapterAssignmentHasConflict(db: SqlExecutor): Promise<void> {
  const info = await db.execute('PRAGMA table_info(chapter_assignments)');
  if (info.rows.length) {
    await addColumnIfMissing(
      db,
      'chapter_assignments',
      'has_conflict',
      'INTEGER NOT NULL DEFAULT 0',
    );
  }

  // Repair preview installs that ran #260's former v12 before main assigned
  // v12 to recordings.is_canonical. Both operations are idempotent.
  await addRecordingsCanonicalColumn(db);
}

async function applyPericopeTables(db: SqlExecutor): Promise<void> {
  await db.execute(
    `CREATE TABLE IF NOT EXISTS pericope_sets (
      id          INTEGER PRIMARY KEY,
      name        TEXT NOT NULL,
      description TEXT
    )`,
  );
  await db.execute(
    `CREATE TABLE IF NOT EXISTS pericope_verses (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      pericope_set_id INTEGER REFERENCES pericope_sets(id),
      book_id         INTEGER NOT NULL REFERENCES books(id),
      chapter_number  INTEGER NOT NULL,
      verse_number    INTEGER NOT NULL,
      section         INTEGER,
      pericope_number TEXT NOT NULL,
      pericope_title  TEXT,
      UNIQUE (pericope_set_id, book_id, chapter_number, verse_number)
    )`,
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_pv_book_chapter
     ON pericope_verses(book_id, chapter_number)`,
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_pv_pericope
     ON pericope_verses(pericope_set_id, book_id, pericope_number, chapter_number, verse_number)`,
  );

  const projectsInfo = await db.execute('PRAGMA table_info(projects)');
  if (projectsInfo.rows.length) {
    await addColumnIfMissing(db, 'projects', 'pericope_set_id', 'INTEGER');
  }
}

/**
 * Server take ids on recordings plus a queue of on-device deletes still to be
 * sent to `DELETE /verse-audio/.../takes/{takeId}` (#716 / fluent-api#465).
 * Takes uploaded before this version have no server take id and are not queued.
 */
async function addRecordingServerTakeIdAndDeletions(
  db: SqlExecutor,
): Promise<void> {
  const info = await db.execute('PRAGMA table_info(recordings)');
  if (info.rows.length) {
    await addColumnIfMissing(db, 'recordings', 'server_take_id', 'INTEGER');
  }
  await db.execute(
    `CREATE TABLE IF NOT EXISTS recording_deletions (
      id                    TEXT PRIMARY KEY,
      project_unit_id       INTEGER NOT NULL,
      bible_text_id         INTEGER NOT NULL,
      server_take_id        INTEGER NOT NULL,
      recorded_by_user_id   INTEGER,
      created_at            TEXT NOT NULL
    )`,
  );
}

/** Per-unit version token for conflict detection (#256 / fluent-api#271). */
async function addRecordingsVersionToken(db: SqlExecutor): Promise<void> {
  const info = await db.execute('PRAGMA table_info(recordings)');
  if (info.rows.length) {
    await addColumnIfMissing(db, 'recordings', 'version_token', 'INTEGER');
  }
}

/**
 * Existing installs used SQLite autoincrement for bible_texts.id while the API
 * expects server verse ids on upload (#469). Flag a one-shot full bible-text
 * re-fetch; insertBibleTexts remaps recordings when ids differ.
 *
 * KV is required dynamically so migrations.test does not load native Storage.
 */
/** Named project units (milestones) for Home #333. Empty name displays as parent project. */
async function addProjectUnitsNameColumn(db: SqlExecutor): Promise<void> {
  const info = await db.execute('PRAGMA table_info(project_units)');
  if (!info.rows.length) {
    return;
  }
  await addColumnIfMissing(
    db,
    'project_units',
    'name',
    "TEXT NOT NULL DEFAULT ''",
  );
}

async function addRecordingsGranularityColumns(db: SqlExecutor): Promise<void> {
  const info = await db.execute('PRAGMA table_info(recordings)');
  if (!info.rows.length) {
    return;
  }
  await addColumnIfMissing(
    db,
    'recordings',
    'granularity',
    "TEXT NOT NULL DEFAULT 'verse'",
  );
  await addColumnIfMissing(
    db,
    'recordings',
    'start_chapter',
    'INTEGER NOT NULL DEFAULT 0',
  );
  await addColumnIfMissing(
    db,
    'recordings',
    'start_verse',
    'INTEGER NOT NULL DEFAULT 0',
  );
  await addColumnIfMissing(
    db,
    'recordings',
    'end_chapter',
    'INTEGER NOT NULL DEFAULT 0',
  );
  await addColumnIfMissing(
    db,
    'recordings',
    'end_verse',
    'INTEGER NOT NULL DEFAULT 0',
  );

  // Backfill verse ranges from the anchor bible_text. Harmless no-op in the
  // migrations fake DB (no UPDATE support); real SQLite applies this.
  await db.execute(
    `UPDATE recordings
     SET granularity = 'verse',
         start_chapter = COALESCE(
           (SELECT chapter_number FROM bible_texts WHERE bible_texts.id = recordings.bible_text_id),
           start_chapter
         ),
         start_verse = COALESCE(
           (SELECT verse_number FROM bible_texts WHERE bible_texts.id = recordings.bible_text_id),
           start_verse
         ),
         end_chapter = COALESCE(
           (SELECT chapter_number FROM bible_texts WHERE bible_texts.id = recordings.bible_text_id),
           end_chapter
         ),
         end_verse = COALESCE(
           (SELECT verse_number FROM bible_texts WHERE bible_texts.id = recordings.bible_text_id),
           end_verse
         )
     WHERE granularity IS NULL OR granularity = 'verse'`,
  );
}

async function markBibleTextsServerIdsRemap(db: SqlExecutor): Promise<void> {
  const result = await db.execute('SELECT COUNT(*) AS count FROM bible_texts');
  const count = Number(
    (result.rows?.[0] as { count?: number } | undefined)?.count ?? 0,
  );
  if (count > 0) {
    const { markBibleTextsServerIdRemapPending } =
      require('../services/storage') as typeof import('../services/storage');
    markBibleTextsServerIdRemapPending();
    log.info('Marked bible texts server-id remap pending', { rowCount: count });
  }
}

/**
 * Scope `download_queue` identity by project + user (#504).
 *
 * - Adds `resource_id` (the raw manifest member id used for status lookups).
 * - Adds `serialized_content` for installs that reached v8 before this column
 *   existed there — `applyDownloadQueueTable` (v8) does not re-run on already-
 *   upgraded devices, so it must also be added here or enqueueDownloadItems
 *   fails with "no column named serialized_content" on every upgraded install.
 * - Rewrites existing `id`s to `<projectId>-<userId>-<oldId>` and keeps the
 *   old id in `resource_id`. Both assignments read the OLD row values, and
 *   the `resource_id IS NULL` guard makes the rewrite run once per row.
 * - Drops the unique `idx_dq_active_resource` index: after #504 there is one
 *   queue row per manifest member, and many members share
 *   (user, project, kind, resource_name), so that index made
 *   `ON CONFLICT DO NOTHING` silently drop every member after the first.
 *   Uniqueness now comes from the scoped primary key.
 * - Replaces it with a plain lookup index (`idx_dq_project_user_resource`)
 *   plus a scope index (`idx_dq_scope`) for book/chapter lookups.
 * - Adds nullable scope columns (`book_code`, `start_chapter`, `end_chapter`,
 *   `verse_start`, `verse_end`) so downloaded resources can be mapped back to
 *   book/chapter/verse offline. NULL verse fields mean chapter-level.
 */
export async function scopeDownloadQueueIdentity(
  db: SqlExecutor,
): Promise<void> {
  const info = await db.execute('PRAGMA table_info(download_queue)');
  if (!info.rows.length) {
    return;
  }
  await addColumnIfMissing(db, 'download_queue', 'resource_id', 'TEXT');
  await addColumnIfMissing(db, 'download_queue', 'serialized_content', 'TEXT');
  await addColumnIfMissing(db, 'download_queue', 'book_code', 'TEXT');
  await addColumnIfMissing(db, 'download_queue', 'start_chapter', 'INTEGER');
  await addColumnIfMissing(db, 'download_queue', 'end_chapter', 'INTEGER');
  await addColumnIfMissing(db, 'download_queue', 'verse_start', 'INTEGER');
  await addColumnIfMissing(db, 'download_queue', 'verse_end', 'INTEGER');
  await db.execute(
    `UPDATE download_queue
        SET resource_id = id,
            id = project_id || '-' || COALESCE(user_id, 0) || '-' || id
        WHERE resource_id IS NULL`,
  );
  await db.execute(`DROP INDEX IF EXISTS idx_dq_active_resource`);
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_dq_project_user_resource
        ON download_queue(project_id, user_id, resource_id)`,
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_dq_scope
        ON download_queue(project_id, user_id, resource_name, book_code, start_chapter)`,
  );
}

/** Ordered schema migrations. Version 1 = current CREATE IF NOT EXISTS baseline. */
export const migrations: Migration[] = [
  {
    version: 1,
    name: 'baseline_schema',
    up: applyBaselineSchema,
  },
  {
    version: 2,
    name: 'chapter_assignment_verse_progress',
    up: applyVerseProgressColumns,
  },
  {
    version: 3,
    name: 'project_metadata_column',
    up: applyProjectMetadataColumn,
  },
  {
    version: 4,
    name: 'chapter_assignment_assigned_user_integrity',
    up: restoreChapterAssignmentAssignedUserIntegrity,
  },
  {
    version: 5,
    name: 'user_projects_user_integrity',
    up: restoreUserProjectsUserIntegrity,
  },
  {
    version: 6,
    name: 'recordings_recorded_by_user',
    up: addRecordingsRecordedByUser,
  },
  {
    version: 7,
    name: 'recordings_is_selected_rename',
    up: renameRecordingsIsLatestToIsSelected,
  },
  {
    version: 8,
    name: 'download_queue_table',
    up: applyDownloadQueueTable,
  },
  {
    version: 9,
    name: 'download_queue_user_id',
    up: addDownloadQueueUserId,
  },
  {
    version: 10,
    name: 'download_queue_user_scoped_active_index',
    up: scopeDownloadQueueActiveResourceIndex,
  },
  {
    version: 11,
    name: 'chapter_claim_queue_table',
    up: applyChapterClaimQueueTable,
  },
  {
    version: 12,
    name: 'recordings_canonical_column',
    up: addRecordingsCanonicalColumn,
  },
  {
    version: 13,
    name: 'chapter_assignment_has_conflict',
    up: addChapterAssignmentHasConflict,
  },
  {
    version: 14,
    name: 'add_recordings_version_token',
    up: addRecordingsVersionToken,
  },
  {
    version: 15,
    name: 'pericope_tables',
    up: applyPericopeTables,
  },
  {
    version: 16,
    name: 'bible_texts_server_ids',
    up: markBibleTextsServerIdsRemap,
  },
  {
    version: 17,
    name: 'recordings_granularity',
    up: addRecordingsGranularityColumns,
  },
  {
    version: 18,
    name: 'project_units_name',
    up: addProjectUnitsNameColumn,
  },
  {
    version: 19,
    name: 'recordings_project_unit_id',
    up: addRecordingsProjectUnitId,
  },
  {
    version: 20,
    name: 'download_queue_scoped_identity',
    up: scopeDownloadQueueIdentity,
  },
  {
    version: 21,
    name: 'recording_server_take_id_and_deletions',
    up: addRecordingServerTakeIdAndDeletions,
  },
  {
    version: 22,
    name: 'download_queue_reference_images_kind',
    up: backfillDownloadQueueReferenceImagesKind,
  },
  {
    version: 23,
    name: 'stage_advance_queue_table',
    up: applyStageAdvanceQueueTable,
  },
  {
    version: 24,
    name: 'bible_text_absences_table',
    up: applyBibleTextAbsencesTable,
  },
  {
    version: 25,
    name: 'recording_upload_intent_version',
    up: async db => {
      await addColumnIfMissing(
        db,
        'recordings',
        'upload_intent_version',
        'INTEGER NOT NULL DEFAULT 0',
      );
      await db.execute(RECORDING_UPLOAD_INTENT_TRIGGER_SQL);
    },
  },
  {
    version: 26,
    name: 'recordings_recorded_status',
    up: addRecordingsRecordedStatus,
  },
];

/**
 * Store the chapter stage each take was recorded under (#887). Takes already
 * on the phone get one only where who may record at each stage settles it:
 * - the chapter is still in Draft;
 * - at Peer Check, the take is the checker's (or, with none assigned, not the
 *   drafter's).
 * The rest stay NULL, which is read-only once the chapter is past Draft. That
 * includes every take at Community Review or later: with no checker assigned,
 * anyone but the drafter could record at Peer Check, so who recorded a take
 * doesn't say which of the two stages it came from.
 *
 * The status is the take's first chapter's. `recorded_chapter_statuses` stays
 * NULL, so other chapters an existing take covers count as unknown.
 */
async function addRecordingsRecordedStatus(db: SqlExecutor): Promise<void> {
  await addColumnIfMissing(db, 'recordings', 'recorded_status', 'TEXT');
  await addColumnIfMissing(
    db,
    'recordings',
    'recorded_chapter_statuses',
    'TEXT',
  );
  await db.execute(
    `UPDATE recordings
     SET recorded_status = (
       SELECT CASE
         WHEN LOWER(TRIM(ca.status)) IN ('', 'not_started', 'draft')
           THEN 'draft'
         WHEN LOWER(TRIM(ca.status)) = 'peer_check'
           AND recordings.recorded_by_user_id <> ca.assigned_user_id
           AND recordings.recorded_by_user_id =
             COALESCE(ca.peer_checker_id, recordings.recorded_by_user_id)
           THEN 'peer_check'
       END
       FROM bible_texts bt
       JOIN chapter_assignments ca
         ON ca.bible_id = bt.bible_id
        AND ca.book_id = bt.book_id
        AND ca.chapter_number = bt.chapter_number
       WHERE bt.id = recordings.bible_text_id
         AND ca.project_unit_id = recordings.project_unit_id
     )
     WHERE recorded_status IS NULL`,
  );
}

/**
 * Persist the project unit a take was recorded in so upload does not pick the
 * lowest matching chapter_assignments.id when two units share bible+book (#613).
 * Backfill only when exactly one assignment matches (fail closed on ambiguity).
 */
async function addRecordingsProjectUnitId(db: SqlExecutor): Promise<void> {
  const info = await db.execute('PRAGMA table_info(recordings)');
  if (!info.rows.length) {
    return;
  }
  await addColumnIfMissing(
    db,
    'recordings',
    'project_unit_id',
    'INTEGER REFERENCES project_units(id)',
  );
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_rec_project_unit ON recordings(project_unit_id)`,
  );
  await db.execute(
    `UPDATE recordings
     SET project_unit_id = (
       SELECT ca.project_unit_id
       FROM chapter_assignments ca
       JOIN bible_texts bt ON bt.id = recordings.bible_text_id
       WHERE ca.bible_id = bt.bible_id
         AND ca.book_id = bt.book_id
         AND ca.chapter_number = bt.chapter_number
         AND (
           SELECT COUNT(DISTINCT ca2.project_unit_id)
           FROM chapter_assignments ca2
           WHERE ca2.bible_id = bt.bible_id
             AND ca2.book_id = bt.book_id
             AND ca2.chapter_number = bt.chapter_number
         ) = 1
       LIMIT 1
     )
     WHERE project_unit_id IS NULL`,
  );
}

/**
 * Legacy Prepare Offline persisted Reference Images as `kind = 'text'`.
 * Resources offline gating requires `kind = 'image'` for the `imagesMaps`
 * slot (#417). New enqueue already writes `image` (PR #676).
 */
export async function backfillDownloadQueueReferenceImagesKind(
  db: SqlExecutor,
): Promise<void> {
  const info = await db.execute('PRAGMA table_info(download_queue)');
  if (!info.rows.length) {
    return;
  }
  await db.execute(
    `UPDATE download_queue
        SET kind = 'image'
      WHERE resource_name = 'Reference Images'
        AND kind = 'text'`,
  );
}

/**
 * Apply migrations with `version > PRAGMA user_version`, each once, in order.
 * Each step runs inside a DB transaction; `user_version` advances on success.
 */
export async function runMigrations(
  db: DB,
  steps: Migration[] = migrations,
): Promise<void> {
  const current = await getUserVersion(db);
  const pending = [...steps]
    .filter(step => step.version > current)
    .sort((a, b) => a.version - b.version);

  if (pending.length === 0) {
    log.info('Schema up to date', { userVersion: current });
    return;
  }

  for (const step of pending) {
    log.info('Applying migration', {
      version: step.version,
      name: step.name,
    });

    await db.transaction(async (tx: Transaction) => {
      await step.up(tx);
      await setUserVersion(tx, step.version);
    });
  }

  const next = await getUserVersion(db);
  log.info('Migrations complete', { userVersion: next });
}
