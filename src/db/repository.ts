import { getDatabase } from './db';
import { chapterCompletedAfterPull } from '../utils/chapterCompletionSyncGuard';
import { logger } from '../utils/logger';
import * as DBTypes from '../types/db/types';
import { Scalar, Transaction } from '@op-engineering/op-sqlite';
import { StageAdvanceStatus } from '@/utils/stageAdvancement';
import { insertStageAdvanceQueueEntry } from './stageAdvanceQueueRepository';
import { uploadProjectUnitSql } from './recordingsRepository';

const log = logger.create('DBRepository');

async function insertLanguageTx(tx: Transaction, lang: DBTypes.Language) {
  await tx.execute(
    `INSERT OR IGNORE INTO languages
    (id, lang_name, lang_name_localized, lang_code_iso_639_3, script_direction)
    VALUES (?, ?, ?, ?, ?)`,
    [
      lang.id,
      lang.langName,
      lang.langNameLocalized ?? null,
      lang.langCode ?? null,
      lang.scriptDirection ?? 'ltr',
    ],
  );
  const values = [
    lang.langName,
    lang.langNameLocalized ?? null,
    lang.langCode ?? null,
    lang.scriptDirection ?? 'ltr',
  ];
  await tx.execute(
    `UPDATE languages SET
      lang_name = ?, lang_name_localized = ?,
      lang_code_iso_639_3 = ?, script_direction = ?
    WHERE id = ? AND (lang_name IS NOT ? OR lang_name_localized IS NOT ?
      OR lang_code_iso_639_3 IS NOT ? OR script_direction IS NOT ?)`,
    [...values, lang.id, ...values],
  );
}

async function insertBookTx(tx: Transaction, book: DBTypes.Book) {
  if (!book.eng_display_name) return;
  await tx.execute(
    `INSERT OR IGNORE INTO books (id, code, eng_display_name) VALUES (?, ?, ?)`,
    [book.id, book.code, book.eng_display_name],
  );
  await tx.execute(
    `UPDATE books SET code = ?, eng_display_name = ?
    WHERE id = ? AND (code IS NOT ? OR eng_display_name IS NOT ?)`,
    [
      book.code,
      book.eng_display_name,
      book.id,
      book.code,
      book.eng_display_name,
    ],
  );
}

async function insertBibleTx(tx: Transaction, bible: DBTypes.Bible) {
  if (!bible.name || !bible.abbreviation) return;
  await tx.execute(
    `INSERT OR IGNORE INTO bibles (id, language_id, name, abbreviation) VALUES (?, ?, ?, ?)`,
    [bible.id, bible.languageId, bible.name, bible.abbreviation],
  );
  const values = [bible.languageId, bible.name, bible.abbreviation];
  await tx.execute(
    `UPDATE bibles SET language_id = ?, name = ?, abbreviation = ?
    WHERE id = ? AND (language_id IS NOT ? OR name IS NOT ? OR abbreviation IS NOT ?)`,
    [...values, bible.id, ...values],
  );
}

async function insertProjectUnitTx(
  tx: Transaction,
  unit: { id: number; projectId: number; name?: string | null },
) {
  const suppliedName = unit.name;
  const name =
    suppliedName === undefined || suppliedName === null
      ? ''
      : suppliedName.trim();
  await tx.execute(
    `INSERT OR IGNORE INTO project_units (id, project_id, status, name) VALUES (?, ?, ?, ?)`,
    [unit.id, unit.projectId, 'not_started', name],
  );
  await tx.execute(
    `UPDATE project_units SET project_id = ? WHERE id = ? AND project_id IS NOT ?`,
    [unit.projectId, unit.id, unit.projectId],
  );
  if (suppliedName === undefined || suppliedName === null) {
    return;
  }
  await tx.execute(
    `UPDATE project_units SET name = ? WHERE id = ? AND name IS NOT ?`,
    [name, unit.id, name],
  );
}

function buildStubEmail(userId: number): string {
  return `stub+${userId}@fluent.local`;
}

/**
 * Insert minimal stub rows for any assignee/peer-checker id referenced by a
 * sync batch but not yet present locally, satisfying assigned_user_id's FK
 * without nulling real server assignments (#428). Placeholder email keeps
 * the NOT NULL UNIQUE constraint happy; real profile sync is a future ticket.
 */
async function ensureUserStubs(
  tx: Transaction,
  userIds: number[],
): Promise<{ stubbedCount: number }> {
  if (userIds.length === 0) return { stubbedCount: 0 };
  const known = await loadKnownUserIds(tx, userIds);
  const missing = userIds.filter(id => !known.has(id));
  for (const id of missing) {
    await tx.execute(`INSERT OR IGNORE INTO users (id, email) VALUES (?, ?)`, [
      id,
      buildStubEmail(id),
    ]);
  }
  return { stubbedCount: missing.length };
}

async function loadKnownUserIds(
  tx: Transaction,
  userIds: number[],
): Promise<Set<number>> {
  const known = new Set<number>();
  if (userIds.length === 0) return known;

  const placeholders = userIds.map(() => '?').join(',');
  const result = await tx.execute(
    `SELECT id FROM users WHERE id IN (${placeholders})`,
    userIds,
  );
  for (const row of result.rows) {
    const id = Number((row as { id: number }).id);
    if (Number.isFinite(id)) known.add(id);
  }
  return known;
}

export type ChapterAssignmentParentContext = {
  knownProjectIds: ReadonlySet<number>;
  knownBibleIds: ReadonlySet<number>;
  knownBookIds: ReadonlySet<number>;
  knownProjectUnitIds: ReadonlySet<number>;
  projectUnitToProjectId: ReadonlyMap<number, number>;
};

export type ChapterAssignmentSkipReason =
  | 'missing_chapter_assignment_id'
  | 'missing_project_unit'
  | 'missing_bible'
  | 'missing_book';

export type SkippedChapterAssignment = {
  chapterAssignmentId: number;
  reason: ChapterAssignmentSkipReason;
};

const SKIP_LOG_ID_LIMIT = 20;
const SKIP_LOG_SAMPLE_LIMIT = 5;

function countSkipReasons(
  skipped: SkippedChapterAssignment[],
): Partial<Record<ChapterAssignmentSkipReason, number>> {
  const counts: Partial<Record<ChapterAssignmentSkipReason, number>> = {};
  for (const { reason } of skipped) {
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return counts;
}

function collectIdsFromRows(rows: unknown[], key = 'id'): Set<number> {
  const ids = new Set<number>();
  for (const row of rows) {
    const id = Number((row as Record<string, number>)[key]);
    if (Number.isFinite(id) && id > 0) ids.add(id);
  }
  return ids;
}

async function loadChapterAssignmentParentContext(
  tx: Transaction,
): Promise<ChapterAssignmentParentContext> {
  const projects = await tx.execute('SELECT id FROM projects');
  const bibles = await tx.execute('SELECT id FROM bibles');
  const books = await tx.execute('SELECT id FROM books');
  const units = await tx.execute('SELECT id, project_id FROM project_units');

  const knownProjectUnitIds = new Set<number>();
  const projectUnitToProjectId = new Map<number, number>();
  for (const row of units.rows) {
    const id = Number((row as { id: number }).id);
    const projectId = Number((row as { project_id: number }).project_id);
    if (!Number.isFinite(id) || id <= 0) continue;
    knownProjectUnitIds.add(id);
    if (Number.isFinite(projectId) && projectId > 0) {
      projectUnitToProjectId.set(id, projectId);
    }
  }

  return {
    knownProjectIds: collectIdsFromRows(projects.rows),
    knownBibleIds: collectIdsFromRows(bibles.rows),
    knownBookIds: collectIdsFromRows(books.rows),
    knownProjectUnitIds,
    projectUnitToProjectId,
  };
}

/** Resolve project_units to upsert before chapter assignment inserts (#234). */
export function resolveProjectUnitsForSync(
  assignments: DBTypes.ChapterAssignment[],
  knownProjectIds: ReadonlySet<number>,
  projectUnitToProjectId: ReadonlyMap<number, number>,
): Map<number, { id: number; projectId: number }> {
  const unitsMap = new Map<number, { id: number; projectId: number }>();

  for (const assignment of assignments) {
    if (!assignment.projectUnitId) continue;
    if (unitsMap.has(assignment.projectUnitId)) continue;

    const resolvedProjectId =
      assignment.projectId && knownProjectIds.has(assignment.projectId)
        ? assignment.projectId
        : projectUnitToProjectId.get(assignment.projectUnitId);

    if (!resolvedProjectId || !knownProjectIds.has(resolvedProjectId)) {
      continue;
    }

    unitsMap.set(assignment.projectUnitId, {
      id: assignment.projectUnitId,
      projectId: resolvedProjectId,
    });
  }

  return unitsMap;
}

/** Split assignments by resolvable FK parents (#234). */
export function partitionAssignmentsWithValidParents(
  assignments: DBTypes.ChapterAssignment[],
  parentContext: ChapterAssignmentParentContext,
  unitsToUpsert: ReadonlyMap<number, { id: number; projectId: number }>,
): {
  valid: DBTypes.ChapterAssignment[];
  skipped: SkippedChapterAssignment[];
} {
  const validProjectUnitIds = new Set([
    ...parentContext.knownProjectUnitIds,
    ...unitsToUpsert.keys(),
  ]);

  const valid: DBTypes.ChapterAssignment[] = [];
  const skipped: SkippedChapterAssignment[] = [];

  for (const assignment of assignments) {
    if (!assignment?.chapterAssignmentId) {
      skipped.push({
        chapterAssignmentId: 0,
        reason: 'missing_chapter_assignment_id',
      });
      continue;
    }

    const chapterAssignmentId = assignment.chapterAssignmentId;
    if (
      !assignment.projectUnitId ||
      !validProjectUnitIds.has(assignment.projectUnitId)
    ) {
      skipped.push({
        chapterAssignmentId,
        reason: 'missing_project_unit',
      });
      continue;
    }
    if (
      !assignment.bibleId ||
      !parentContext.knownBibleIds.has(assignment.bibleId)
    ) {
      skipped.push({
        chapterAssignmentId,
        reason: 'missing_bible',
      });
      continue;
    }
    if (
      !assignment.bookId ||
      !parentContext.knownBookIds.has(assignment.bookId)
    ) {
      skipped.push({
        chapterAssignmentId,
        reason: 'missing_book',
      });
      continue;
    }
    valid.push(assignment);
  }

  return { valid, skipped };
}

/** Keep only assignments whose FK parents exist or will be upserted (#234). */
export function filterAssignmentsWithValidParents(
  assignments: DBTypes.ChapterAssignment[],
  parentContext: ChapterAssignmentParentContext,
  unitsToUpsert: ReadonlyMap<number, { id: number; projectId: number }>,
): DBTypes.ChapterAssignment[] {
  return partitionAssignmentsWithValidParents(
    assignments,
    parentContext,
    unitsToUpsert,
  ).valid;
}

function collectAssigneeIds(
  assignments: DBTypes.ChapterAssignment[],
): number[] {
  const ids = new Set<number>();
  for (const a of assignments) {
    if (typeof a.assignedUserId === 'number' && a.assignedUserId > 0) {
      ids.add(a.assignedUserId);
    }
    if (typeof a.peerCheckerId === 'number' && a.peerCheckerId > 0) {
      ids.add(a.peerCheckerId);
    }
  }
  return [...ids];
}

/** A queued stage advance keeps the local peer checker and status. */
const STAGE_ADVANCE_PENDING = `EXISTS (
  SELECT 1 FROM stage_advance_queue saq
  WHERE saq.chapter_assignment_id = chapter_assignments.id
    AND saq.sync_status = 'pending'
)`;
const PEER_CHECKER_AFTER_PULL = `CASE WHEN ${STAGE_ADVANCE_PENDING}
  THEN chapter_assignments.peer_checker_id ELSE excluded.peer_checker_id END`;
const STATUS_AFTER_PULL = `CASE WHEN ${STAGE_ADVANCE_PENDING}
  THEN chapter_assignments.status ELSE excluded.status END`;
const TOTAL_VERSES_AFTER_PULL =
  'MAX(chapter_assignments.total_verses, excluded.total_verses)';

async function insertChapterAssignmentTx(
  tx: Transaction,
  assignment: DBTypes.ChapterAssignment,
  pullRevision?: number,
) {
  if (!assignment?.chapterAssignmentId) return;
  if (
    pullRevision !== undefined &&
    chapterCompletedAfterPull(assignment.chapterAssignmentId, pullRevision)
  ) {
    return;
  }

  const hasConflictKnown = typeof assignment.hasConflict === 'boolean' ? 1 : 0;
  const claimConflictUserIdKnown =
    assignment.claimConflictUserId !== undefined ? 1 : 0;
  await tx.execute(
    `INSERT INTO chapter_assignments
    (id, project_unit_id, bible_id, book_id, chapter_number,
     assigned_user_id, peer_checker_id, status, submitted_time, updated_at,
     total_verses, completed_verses, has_conflict, claim_conflict_user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project_unit_id = excluded.project_unit_id,
      bible_id = excluded.bible_id,
      book_id = excluded.book_id,
      chapter_number = excluded.chapter_number,
      assigned_user_id = excluded.assigned_user_id,
      peer_checker_id = ${PEER_CHECKER_AFTER_PULL},
      status = ${STATUS_AFTER_PULL},
      submitted_time = excluded.submitted_time,
      updated_at = excluded.updated_at,
      total_verses = ${TOTAL_VERSES_AFTER_PULL},
      completed_verses = excluded.completed_verses,
      has_conflict = CASE
        WHEN ? = 1 THEN excluded.has_conflict
        ELSE chapter_assignments.has_conflict
      END,
      claim_conflict_user_id = CASE
        WHEN ? = 1 THEN excluded.claim_conflict_user_id
        ELSE chapter_assignments.claim_conflict_user_id
      END
    WHERE project_unit_id IS NOT excluded.project_unit_id
      OR bible_id IS NOT excluded.bible_id
      OR book_id IS NOT excluded.book_id
      OR chapter_number IS NOT excluded.chapter_number
      OR assigned_user_id IS NOT excluded.assigned_user_id
      OR peer_checker_id IS NOT ${PEER_CHECKER_AFTER_PULL}
      OR status IS NOT ${STATUS_AFTER_PULL}
      OR submitted_time IS NOT excluded.submitted_time
      OR updated_at IS NOT excluded.updated_at
      OR total_verses IS NOT ${TOTAL_VERSES_AFTER_PULL}
      OR completed_verses IS NOT excluded.completed_verses
      OR (? = 1 AND has_conflict IS NOT excluded.has_conflict)
      OR (? = 1 AND claim_conflict_user_id IS NOT excluded.claim_conflict_user_id)`,
    [
      assignment.chapterAssignmentId,
      assignment.projectUnitId,
      assignment.bibleId,
      assignment.bookId,
      assignment.chapterNumber,
      assignment.assignedUserId ?? null,
      assignment.peerCheckerId ?? null,
      assignment.chapterStatus ?? 'not_started',
      assignment.submittedTime ?? null,
      assignment.updatedAt ?? new Date().toISOString(),
      assignment.totalVerses ?? 0,
      assignment.completedVerses ?? 0,
      assignment.hasConflict === true ? 1 : 0,
      assignment.claimConflictUserId ?? null,
      hasConflictKnown,
      claimConflictUserIdKnown,
      hasConflictKnown,
      claimConflictUserIdKnown,
    ],
  );
}

function getUniqueProjectUnits(assignments: DBTypes.ChapterAssignment[]) {
  const unitsMap = new Map<number, { id: number; projectId: number }>();

  for (const assignment of assignments) {
    if (!assignment.projectUnitId || !assignment.projectId) continue;
    if (unitsMap.has(assignment.projectUnitId)) continue;

    unitsMap.set(assignment.projectUnitId, {
      id: assignment.projectUnitId,
      projectId: assignment.projectId,
    });
  }

  return unitsMap;
}

export async function insertUser(user: DBTypes.User) {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    await tx.execute(
      `INSERT OR IGNORE INTO users
      (id, username, email, first_name, last_name)
      VALUES (?, ?, ?, ?, ?)`,
      [
        user.id,
        user.username ?? null,
        user.email,
        user.firstName ?? null,
        user.lastName ?? null,
      ],
    );
    await tx.execute(
      `UPDATE users SET username = ?, email = ?, first_name = ?, last_name = ? WHERE id = ?`,
      [
        user.username ?? null,
        user.email,
        user.firstName ?? null,
        user.lastName ?? null,
        user.id,
      ],
    );
  });
}

export async function insertLanguages(data: DBTypes.Language[]) {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    for (const lang of data) {
      await insertLanguageTx(tx, lang);
    }
  });
}

export async function insertBooks(data: DBTypes.Book[]) {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    for (const book of data) {
      await insertBookTx(tx, book);
    }
  });
}

export async function insertBibles(data: DBTypes.Bible[]) {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    for (const bible of data) {
      await insertBibleTx(tx, bible);
    }
  });
}

/** 100 rows x 5 binds stays under SQLite's legacy 999-variable limit. */
const MASTER_DATA_CHUNK_ROWS = 100;

/**
 * Same stored result as `upsertRow` per row, in a few statements per chunk:
 * absent rows go in one INSERT OR IGNORE, stored rows run `upsertRow` only
 * when a value differs. Chunks with unusual or repeated ids use `upsertRow`.
 */
async function upsertCatalogueChunks<T extends { id: number }>(
  tx: Transaction,
  rows: T[],
  table: 'languages' | 'bibles',
  columns: readonly string[],
  values: (row: T) => Scalar[],
  upsertRow: (tx: Transaction, row: T) => Promise<void>,
) {
  for (let i = 0; i < rows.length; i += MASTER_DATA_CHUNK_ROWS) {
    const chunk = rows.slice(i, i + MASTER_DATA_CHUNK_ROWS);
    const ids = chunk.map(row => row.id);
    if (
      !ids.every(id => Number.isSafeInteger(id)) ||
      new Set(ids).size !== ids.length
    ) {
      for (const row of chunk) {
        await upsertRow(tx, row);
      }
      continue;
    }

    const stored = await tx.execute(
      `SELECT id, ${columns.join(', ')} FROM ${table}
       WHERE id IN (${ids.map(() => '?').join(', ')})`,
      ids,
    );
    const storedById = new Map(
      (stored.rows ?? []).map(row => [Number(row.id), row]),
    );

    const absent = chunk.filter(row => !storedById.has(row.id));
    if (absent.length > 0) {
      const placeholders = `(${['?', ...columns.map(() => '?')].join(', ')})`;
      await tx.execute(
        `INSERT OR IGNORE INTO ${table} (id, ${columns.join(', ')})
         VALUES ${absent.map(() => placeholders).join(', ')}`,
        absent.flatMap(row => [row.id, ...values(row)]),
      );
    }

    for (const row of chunk) {
      const current = storedById.get(row.id);
      if (
        current &&
        values(row).some((value, c) => current[columns[c]] !== value)
      ) {
        await upsertRow(tx, row);
      }
    }
  }
}

export async function insertMasterData(
  languages: DBTypes.Language[],
  books: DBTypes.Book[],
  bibles: DBTypes.Bible[],
) {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    await upsertCatalogueChunks(
      tx,
      languages,
      'languages',
      [
        'lang_name',
        'lang_name_localized',
        'lang_code_iso_639_3',
        'script_direction',
      ],
      lang => [
        lang.langName,
        lang.langNameLocalized ?? null,
        lang.langCode ?? null,
        lang.scriptDirection ?? 'ltr',
      ],
      insertLanguageTx,
    );
    for (const book of books) {
      await insertBookTx(tx, book);
    }
    await upsertCatalogueChunks(
      tx,
      bibles.filter(bible => bible.name && bible.abbreviation),
      'bibles',
      ['language_id', 'name', 'abbreviation'],
      bible => [bible.languageId, bible.name, bible.abbreviation],
      insertBibleTx,
    );
  });
}

export async function insertProjects(data: DBTypes.Project[]) {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    for (const project of data) {
      if (!project?.id || !project?.name) continue;

      const sourceLangId =
        project.sourceLanguageId ?? project.source_language_id;
      const targetLangId =
        project.targetLanguageId ?? project.target_language_id;

      if (!sourceLangId || !targetLangId) continue;

      const metadataJson = project.metadata
        ? JSON.stringify(project.metadata)
        : null;

      await tx.execute(
        `INSERT OR IGNORE INTO projects
        (id, name, source_language_id, target_language_id, is_active, status, updated_at, metadata, pericope_set_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          project.id,
          project.name,
          sourceLangId,
          targetLangId,
          project.isActive ? 1 : 0,
          project.status ?? 'not_assigned',
          project.updatedAt ?? new Date().toISOString(),
          metadataJson,
          project.pericopeSetId ?? null,
        ],
      );
      const values = [
        project.name,
        sourceLangId,
        targetLangId,
        project.isActive ? 1 : 0,
        project.status ?? 'not_assigned',
        project.updatedAt ?? new Date().toISOString(),
        metadataJson,
        project.pericopeSetId ?? null,
      ];
      await tx.execute(
        `UPDATE projects SET
          name = ?, source_language_id = ?, target_language_id = ?,
          is_active = ?, status = ?, updated_at = ?, metadata = ?, pericope_set_id = ?
        WHERE id = ? AND (name IS NOT ? OR source_language_id IS NOT ?
          OR target_language_id IS NOT ? OR is_active IS NOT ? OR status IS NOT ?
          OR updated_at IS NOT ? OR metadata IS NOT ? OR pericope_set_id IS NOT ?)`,
        [...values, project.id, ...values],
      );
    }
  });
}

export async function insertChapterAssignments(
  data: DBTypes.ChapterAssignment[],
) {
  const db = getDatabase();
  const userIds = collectAssigneeIds(data);
  await db.transaction(async (tx: Transaction) => {
    await ensureUserStubs(tx, userIds);
    for (const assignment of data) {
      await insertChapterAssignmentTx(tx, assignment);
    }
  });
}

export async function insertProjectUnits(
  assignments: DBTypes.ChapterAssignment[],
) {
  const db = getDatabase();
  const unitsMap = getUniqueProjectUnits(assignments);

  if (unitsMap.size > 0) {
    await db.transaction(async (tx: Transaction) => {
      for (const unit of unitsMap.values()) {
        await insertProjectUnitTx(tx, unit);
      }
    });
  }
}

export async function upsertProjectUnits(
  units: Array<{ id: number; projectId: number; name: string }>,
) {
  if (units.length === 0) return;
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    for (const unit of units) {
      await insertProjectUnitTx(tx, unit);
    }
  });
}

export type InsertChapterAssignmentSyncResult = {
  insertedCount: number;
  skipped: SkippedChapterAssignment[];
};

export async function insertChapterAssignmentSyncData(
  assignments: DBTypes.ChapterAssignment[],
  pullRevision?: number,
): Promise<InsertChapterAssignmentSyncResult> {
  const db = getDatabase();
  const userIds = collectAssigneeIds(assignments);
  let insertedCount = 0;
  let skipped: SkippedChapterAssignment[] = [];

  await db.transaction(async (tx: Transaction) => {
    const { stubbedCount } = await ensureUserStubs(tx, userIds);
    const parentContext = await loadChapterAssignmentParentContext(tx);
    const unitsMapForFilter = resolveProjectUnitsForSync(
      assignments,
      parentContext.knownProjectIds,
      parentContext.projectUnitToProjectId,
    );
    const partitioned = partitionAssignmentsWithValidParents(
      assignments,
      parentContext,
      unitsMapForFilter,
    );
    const validAssignments = partitioned.valid;
    skipped = partitioned.skipped;
    insertedCount = validAssignments.length;
    const unitsMap = resolveProjectUnitsForSync(
      validAssignments,
      parentContext.knownProjectIds,
      parentContext.projectUnitToProjectId,
    );
    const skippedCount = skipped.length;

    log.info('insertChapterAssignmentSyncData', {
      assignmentsCount: assignments.length,
      insertCount: insertedCount,
      skippedCount,
      unitsMapSize: unitsMap.size,
      distinctAssigneesAndCheckers: userIds.length,
    });

    if (stubbedCount > 0) {
      log.info('Stubbed missing user rows for assignee/peer-checker ids', {
        stubbedCount,
      });
    }

    if (skippedCount > 0) {
      log.warn('Skipping chapter assignments with missing FK parents', {
        skippedCount,
        skippedIds: skipped
          .slice(0, SKIP_LOG_ID_LIMIT)
          .map(entry => entry.chapterAssignmentId),
        skipReasons: countSkipReasons(skipped),
        skippedSample: skipped.slice(0, SKIP_LOG_SAMPLE_LIMIT),
        knownProjects: parentContext.knownProjectIds.size,
        knownBibles: parentContext.knownBibleIds.size,
        knownBooks: parentContext.knownBookIds.size,
      });
    }

    for (const unit of unitsMap.values()) {
      await insertProjectUnitTx(tx, unit);
    }
    for (const assignment of validAssignments) {
      await insertChapterAssignmentTx(tx, assignment, pullRevision);
    }
  });

  return { insertedCount, skipped };
}

type BibleChapterGroup = Map<
  number,
  Array<{ bookId: number; chapterNumber: number }>
>;

function chapterRowsToBibleGroups(
  rows: DBTypes.ChapterRow[],
): BibleChapterGroup {
  const bibleGroups: BibleChapterGroup = new Map();

  for (const row of rows) {
    if (!bibleGroups.has(row.bible_id)) {
      bibleGroups.set(row.bible_id, []);
    }
    bibleGroups.get(row.bible_id)!.push({
      bookId: row.book_id,
      chapterNumber: row.chapter_number,
    });
  }

  return bibleGroups;
}

/**
 * Full-catalogue chapters for bible-text sync: assignments on projects where
 * any eligible known user has `user_projects` membership (not assignee-only).
 * Empty `userIds` returns an empty Map (no unscoped fallback).
 *
 * Chapters recorded in `bible_text_absences` are left out so a background pass
 * stops re-requesting text the bible does not contain. Scoped passes (My Work,
 * recording-linked, explicit Download, drafting ensure) stay unfiltered, so a
 * server-side fix is picked up there and clears the absence.
 */
export async function getChaptersToSync(userIds: number[]) {
  const db = getDatabase();

  if (userIds.length === 0) {
    return new Map();
  }

  try {
    const placeholders = userIds.map(() => '?').join(',');
    const result = await db.execute(
      `
      SELECT DISTINCT ca.bible_id, ca.book_id, ca.chapter_number
      FROM chapter_assignments ca
      INNER JOIN project_units pu ON pu.id = ca.project_unit_id
      INNER JOIN user_projects up ON up.project_id = pu.project_id
      WHERE up.user_id IN (${placeholders})
        AND NOT EXISTS (
          SELECT 1 FROM bible_text_absences a
          WHERE a.bible_id = ca.bible_id
            AND a.book_id = ca.book_id
            AND a.chapter_number = ca.chapter_number
        )
      ORDER BY ca.bible_id, ca.book_id, ca.chapter_number
    `,
      userIds,
    );

    const rows = result.rows as unknown as DBTypes.ChapterRow[];
    return chapterRowsToBibleGroups(rows);
  } catch (error) {
    // A failed required read must not look like "no chapters" — that path
    // zeroes the bible count and clears the remap flag (#886). Callers
    // run inside retrySyncStep / the login sync and decide.
    log.error('Error getting chapters to sync:', { error });
    throw error;
  }
}

/**
 * My Work chapters only (assigned or peer-check) for progressive login Tier 1 (#670).
 */
export async function getMyWorkChaptersToSync(
  userId: number,
): Promise<BibleChapterGroup> {
  const db = getDatabase();

  try {
    const result = await db.execute(
      `
      SELECT DISTINCT bible_id, book_id, chapter_number
      FROM chapter_assignments
      WHERE assigned_user_id = ? OR peer_checker_id = ?
      ORDER BY bible_id, book_id, chapter_number
    `,
      [userId, userId],
    );

    const rows = result.rows as unknown as DBTypes.ChapterRow[];
    return chapterRowsToBibleGroups(rows);
  } catch (error) {
    // A failed required read must not look like "no chapters" — that path
    // zeroes the bible count and clears the remap flag (#886). Callers
    // run inside retrySyncStep / the login sync and decide.
    log.error('Error getting My Work chapters to sync:', { error });
    throw error;
  }
}

/**
 * Chapters referenced by local recordings (#469 remap). Includes verses whose
 * chapter is no longer in chapter_assignments so recording-linked ids still remap.
 */
export async function getRecordingLinkedChaptersToSync(): Promise<BibleChapterGroup> {
  const db = getDatabase();

  try {
    const result = await db.execute(`
      SELECT DISTINCT bt.bible_id AS bible_id,
                      bt.book_id AS book_id,
                      bt.chapter_number AS chapter_number
      FROM recordings r
      JOIN bible_texts bt ON bt.id = r.bible_text_id
      ORDER BY bt.bible_id, bt.book_id, bt.chapter_number
    `);

    const rows = result.rows as unknown as DBTypes.ChapterRow[];
    return chapterRowsToBibleGroups(rows);
  } catch (error) {
    // A failed required read must not look like "no chapters" — that path
    // zeroes the bible count and clears the remap flag (#886). Callers
    // run inside retrySyncStep / the login sync and decide.
    log.error('Error getting recording-linked chapters to sync:', { error });
    throw error;
  }
}

export interface BibleTextChapterRef {
  bibleId: number;
  bookId: number;
  chapterNumber: number;
}

/**
 * Mark chapters the API has no text for, so later catalogue passes stop
 * re-requesting them and the text sync does not fail over an absence the
 * bible is simply not expected to cover.
 */
export async function recordBibleTextAbsences(
  chapters: BibleTextChapterRef[],
): Promise<void> {
  if (!chapters.length) return;
  const db = getDatabase();
  const recordedAt = new Date().toISOString();

  try {
    await db.transaction(async (tx: Transaction) => {
      for (const chapter of chapters) {
        await tx.execute(
          `INSERT OR REPLACE INTO bible_text_absences
            (bible_id, book_id, chapter_number, recorded_at)
           VALUES (?, ?, ?, ?)`,
          [chapter.bibleId, chapter.bookId, chapter.chapterNumber, recordedAt],
        );
      }
    });
  } catch (error) {
    log.error('Error recording bible text absences:', { error });
    throw error;
  }
}

/** Chapters already known absent for one bible, so self-heals stay cheap. */
export async function getBibleTextAbsencesForBible(
  bibleId: number,
): Promise<Array<{ bookId: number; chapterNumber: number }>> {
  const db = getDatabase();

  try {
    const result = await db.execute(
      `SELECT book_id, chapter_number FROM bible_text_absences WHERE bible_id = ?`,
      [bibleId],
    );
    const rows = (result.rows ?? []) as unknown as Array<{
      book_id: number;
      chapter_number: number;
    }>;
    return rows.map(row => ({
      bookId: Number(row.book_id),
      chapterNumber: Number(row.chapter_number),
    }));
  } catch (error) {
    log.error('Error reading bible text absences:', { error, bibleId });
    return [];
  }
}

/** Drop absence rows once a chapter does return verses (server-side fix). */
export async function clearBibleTextAbsences(
  chapters: BibleTextChapterRef[],
): Promise<void> {
  if (!chapters.length) return;
  const db = getDatabase();

  try {
    await db.transaction(async (tx: Transaction) => {
      for (const chapter of chapters) {
        await tx.execute(
          `DELETE FROM bible_text_absences
           WHERE bible_id = ? AND book_id = ? AND chapter_number = ?`,
          [chapter.bibleId, chapter.bookId, chapter.chapterNumber],
        );
      }
    });
  } catch (error) {
    log.error('Error clearing bible text absences:', { error });
    throw error;
  }
}

/** 100 verses x 6 binds stays under SQLite's legacy 999-variable limit. */
const BIBLE_TEXT_CHUNK_VERSES = 100;

export async function insertBibleTexts(data: DBTypes.BibleText[]) {
  const db = getDatabase();

  if (!data?.length) return;

  const verses = data.flatMap(chapter => chapter.verses);
  try {
    await db.transaction(async (tx: Transaction) => {
      for (let i = 0; i < verses.length; i += BIBLE_TEXT_CHUNK_VERSES) {
        const chunk = verses.slice(i, i + BIBLE_TEXT_CHUNK_VERSES);
        if (await isNewBibleTextChunk(tx, chunk)) {
          await insertNewBibleTextChunk(tx, chunk);
          continue;
        }
        for (const verse of chunk) {
          await upsertBibleTextVerse(tx, verse);
        }
      }
    });
  } catch (error) {
    log.error('Error inserting bible texts:', { error });
    throw error;
  }
}

/**
 * True only when every verse has a valid, unique server id and natural key
 * and neither identity exists locally, so a plain insert cannot collide and
 * no recording remap applies. Anything else takes the per-verse path.
 */
async function isNewBibleTextChunk(
  tx: Transaction,
  chunk: DBTypes.Verse[],
): Promise<boolean> {
  const ids = new Set<number>();
  const keys = new Set<string>();
  for (const verse of chunk) {
    if (!Number.isFinite(verse.id) || verse.id <= 0) return false;
    const key = `${verse.bible_id}:${verse.book_id}:${verse.chapter_number}:${verse.verse_number}`;
    if (ids.has(verse.id) || keys.has(key)) return false;
    ids.add(verse.id);
    keys.add(key);
  }

  const byId = await tx.execute(
    `SELECT id FROM bible_texts WHERE id IN (${chunk
      .map(() => '?')
      .join(', ')})`,
    chunk.map(verse => verse.id),
  );
  if (byId.rows?.length) return false;

  const byNatural = await tx.execute(
    `SELECT id FROM bible_texts
     WHERE (bible_id, book_id, chapter_number, verse_number) IN
       (VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')})`,
    chunk.flatMap(verse => [
      verse.bible_id,
      verse.book_id,
      verse.chapter_number,
      verse.verse_number,
    ]),
  );
  return !byNatural.rows?.length;
}

async function insertNewBibleTextChunk(
  tx: Transaction,
  chunk: DBTypes.Verse[],
): Promise<void> {
  await tx.execute(
    `INSERT INTO bible_texts
      (id, bible_id, book_id, chapter_number, verse_number, text)
     VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`,
    chunk.flatMap(verse => [
      verse.id,
      verse.bible_id,
      verse.book_id,
      verse.chapter_number,
      verse.verse_number,
      verse.text,
    ]),
  );
}

/**
 * Persist a verse using the server bible-text id as PK (#469).
 * When a local autoincrement id differs, remaps recordings then replaces the row.
 */
type BibleTextIdentityRow = {
  id: number;
  bible_id: number;
  book_id: number;
  chapter_number: number;
  verse_number: number;
  text: string;
};

function parkedBibleTextVerseNumber(id: number): number {
  return -Math.abs(id) - 1_000_000;
}

async function parkBibleTextRow(
  tx: Transaction,
  row: BibleTextIdentityRow,
): Promise<void> {
  const parkedId = parkedBibleTextVerseNumber(row.id);
  await tx.execute(
    `UPDATE bible_texts
     SET verse_number = ?
     WHERE id = ?`,
    [parkedId, row.id],
  );
  await tx.execute(
    `INSERT INTO bible_texts
      (id, bible_id, book_id, chapter_number, verse_number, text)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      parkedId,
      row.bible_id,
      row.book_id,
      row.chapter_number,
      row.verse_number,
      row.text,
    ],
  );
  await tx.execute(
    `UPDATE recordings SET bible_text_id = ? WHERE bible_text_id = ?`,
    [parkedId, row.id],
  );
  await tx.execute(`DELETE FROM bible_texts WHERE id = ?`, [row.id]);
}

export async function upsertBibleTextVerse(
  tx: Transaction,
  verse: DBTypes.Verse,
): Promise<void> {
  const serverId = verse.id;
  if (!Number.isFinite(serverId) || serverId <= 0) {
    throw new Error(
      `Missing or invalid bible text id for verse ${verse.bible_id}/${verse.book_id}/${verse.chapter_number}:${verse.verse_number}`,
    );
  }

  const naturalKeyParams = [
    verse.bible_id,
    verse.book_id,
    verse.chapter_number,
    verse.verse_number,
  ] as const;

  const byNatural = await tx.execute(
    `SELECT id FROM bible_texts
     WHERE bible_id = ? AND book_id = ? AND chapter_number = ? AND verse_number = ?`,
    [...naturalKeyParams],
  );
  const localId = Number(
    (byNatural.rows?.[0] as { id?: number } | undefined)?.id,
  );

  if (Number.isFinite(localId) && localId === serverId) {
    await tx.execute(`UPDATE bible_texts SET text = ? WHERE id = ?`, [
      verse.text,
      serverId,
    ]);
    return;
  }

  if (Number.isFinite(localId) && localId !== serverId) {
    // Free the natural key while keeping the old PK until recordings remapped.
    // Negative verse_number is never used by real Bible data.
    await tx.execute(
      `UPDATE bible_texts
       SET verse_number = ?
       WHERE id = ?`,
      [parkedBibleTextVerseNumber(localId), localId],
    );
  }

  const byPk = await tx.execute(
    `SELECT id, bible_id, book_id, chapter_number, verse_number, text
     FROM bible_texts WHERE id = ?`,
    [serverId],
  );
  const serverRow =
    (byPk.rows?.[0] as BibleTextIdentityRow | undefined) ?? null;

  if (
    serverRow &&
    (serverRow.bible_id !== verse.bible_id ||
      serverRow.book_id !== verse.book_id ||
      serverRow.chapter_number !== verse.chapter_number ||
      serverRow.verse_number !== verse.verse_number)
  ) {
    await parkBibleTextRow(tx, serverRow);
  }

  await tx.execute(
    `INSERT INTO bible_texts
      (id, bible_id, book_id, chapter_number, verse_number, text)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       bible_id = excluded.bible_id,
       book_id = excluded.book_id,
       chapter_number = excluded.chapter_number,
       verse_number = excluded.verse_number,
       text = excluded.text`,
    [
      serverId,
      verse.bible_id,
      verse.book_id,
      verse.chapter_number,
      verse.verse_number,
      verse.text,
    ],
  );

  if (Number.isFinite(localId) && localId !== serverId) {
    await tx.execute(
      `UPDATE recordings SET bible_text_id = ? WHERE bible_text_id = ?`,
      [serverId, localId],
    );
    await tx.execute(`DELETE FROM bible_texts WHERE id = ?`, [localId]);
  }
}

export async function checkIfTextsSynced(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
): Promise<boolean> {
  const db = getDatabase();

  try {
    const result = await db.execute(
      `SELECT COUNT(*) as count FROM bible_texts 
       WHERE bible_id = ? AND book_id = ? AND chapter_number = ?`,
      [bibleId, bookId, chapterNumber],
    );

    const rows = result.rows as unknown as DBTypes.CountRow[];
    return (rows[0]?.count ?? 0) > 0;
  } catch (error) {
    log.error('Error checking if texts synced:', { error });
    return false;
  }
}

/** True when any language row is missing ISO-639-3 (pre-mapApiLanguage sync). */
export async function hasLanguagesMissingIsoCode(): Promise<boolean> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT 1 AS missing
       FROM languages
       WHERE lang_code_iso_639_3 IS NULL
          OR TRIM(lang_code_iso_639_3) = ''
       LIMIT 1`,
    );
    return (result.rows?.length ?? 0) > 0;
  } catch (error) {
    log.error('Error checking language ISO codes:', { error });
    return true;
  }
}

const MASTER_PARENT_ID_TABLES = {
  languages: 'languages',
  books: 'books',
  bibles: 'bibles',
  projects: 'projects',
} as const;

export type MasterParentIdTable = keyof typeof MASTER_PARENT_ID_TABLES;

/** Which of the requested master-parent ids already exist locally. */
export async function selectExistingIds(
  table: MasterParentIdTable,
  ids: number[],
): Promise<Set<number>> {
  const unique = [
    ...new Set(
      ids.filter(id => typeof id === 'number' && Number.isFinite(id) && id > 0),
    ),
  ];
  if (unique.length === 0) {
    return new Set();
  }

  const db = getDatabase();
  const placeholders = unique.map(() => '?').join(',');
  const result = await db.execute(
    `SELECT id FROM ${MASTER_PARENT_ID_TABLES[table]} WHERE id IN (${placeholders})`,
    unique,
  );
  return new Set(
    ((result.rows ?? []) as Array<{ id: number }>).map(row => Number(row.id)),
  );
}

export async function insertUserProjects(userId: number, projectIds: number[]) {
  if (projectIds.length === 0) return;

  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    for (const projectId of projectIds) {
      await tx.execute(
        `INSERT OR IGNORE INTO user_projects (user_id, project_id) VALUES (?, ?)`,
        [userId, projectId],
      );
    }
  });
}

/**
 * Repopulates user_projects when empty — e.g. after the membership table was
 * added or when chapter assignments synced before project membership rows.
 * Resolves to the user's membership count when nothing was written, or null
 * after a backfill (count again).
 */
export async function ensureUserProjectMembership(
  userId: number,
): Promise<number | null> {
  const db = getDatabase();
  const countResult = await db.execute(
    'SELECT COUNT(*) as count FROM user_projects WHERE user_id = ?',
    [userId],
  );
  const count = Number(countResult.rows?.[0]?.count ?? 0);
  if (count > 0) {
    return count;
  }

  const assignmentProjects = await db.execute(
    `SELECT DISTINCT pu.project_id AS project_id
     FROM chapter_assignments ca
     INNER JOIN project_units pu ON ca.project_unit_id = pu.id
     WHERE ca.assigned_user_id = ? OR ca.peer_checker_id = ?`,
    [userId, userId],
  );
  const projectIds = (
    (assignmentProjects.rows ?? []) as { project_id: number }[]
  )
    .map(row => row.project_id)
    .filter(id => Number.isFinite(id) && id > 0);

  if (projectIds.length === 0) {
    return 0;
  }

  log.info('Backfilling user_projects from chapter assignments', {
    userId,
    projectCount: projectIds.length,
  });
  await insertUserProjects(userId, projectIds);
  return null;
}

export async function getLocalProjectIds(): Promise<number[]> {
  const db = getDatabase();
  try {
    const result = await db.execute('SELECT id FROM projects');
    const rows = result.rows as unknown as { id: number }[];
    return rows.map(r => r.id);
  } catch (error) {
    log.error('Error getting local project IDs:', { error });
    return [];
  }
}

export async function userHasLocalProjects(userId: number): Promise<boolean> {
  const db = getDatabase();
  const result = await db.execute(
    'SELECT COUNT(*) as count FROM user_projects WHERE user_id = ?',
    [userId],
  );
  return Number(result.rows?.[0]?.count ?? 0) > 0;
}

export async function userHasLocalChapterAssignments(
  userId: number,
): Promise<boolean> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT COUNT(*) as count
     FROM chapter_assignments ca
     INNER JOIN project_units pu ON pu.id = ca.project_unit_id
     INNER JOIN user_projects up ON up.project_id = pu.project_id
     WHERE up.user_id = ?
       AND (ca.assigned_user_id = ? OR ca.peer_checker_id = ?)`,
    [userId, userId, userId],
  );
  return Number(result.rows?.[0]?.count ?? 0) > 0;
}

/**
 * SQL boolean (1/0) for `PendingRecording.holdPrimary` (#1094, S6): the
 * chapter has left Draft under another owner, and the take was recorded with a
 * pending claim (mark 1) or before the mark existed (NULL, unknown: when in
 * doubt it must not replace the primary). A take recorded without a pending
 * claim (mark 0) had the turn, e.g. a peer checker, and follows the normal
 * rule. "S6" is the scenario where a claim loser's take arrives after the
 * chapter moved on (#1094). Needs `r` (recordings) and `bt` (bible_texts) in
 * scope; `hca` must be unused elsewhere in the query.
 */
function holdPrimarySql(projectUnitExpr: string): string {
  return `CASE WHEN IFNULL(r.recorded_with_pending_claim, 1) = 1
      AND EXISTS (
        SELECT 1 FROM chapter_assignments hca
        WHERE hca.project_unit_id = ${projectUnitExpr}
          AND hca.bible_id = bt.bible_id
          AND hca.book_id = bt.book_id
          AND hca.chapter_number = bt.chapter_number
          AND hca.assigned_user_id IS NOT NULL
          AND hca.assigned_user_id != r.recorded_by_user_id
          AND LOWER(TRIM(IFNULL(hca.status, ''))) NOT IN ('', 'not_started', 'draft')
      )
    THEN 1 ELSE 0 END`;
}

/**
 * Every take not yet uploaded (not uploaded/conflicted), selected or not
 * (#716). Canonical and selected takes upload with `activate=true`; other
 * takes upload with `activate=false` so the server's active take is unchanged.
 * A `holdPrimary` take (#1094) also uploads with `activate=false`.
 *
 * Pericope takes (#584) upload via PUT /verse-audio/{projectUnitId}/range
 * (fluent-api#377); verse takes keep the single-bibleTextId path.
 *
 * #701: pending canonical designations are included even when not the
 * owner's active draft — designation alone must sync (replaces #279, where
 * it was sent only with the owning account's upload).
 *
 * #701 PM rule: the canonical take is what syncs as the server's selected
 * take. When a verse (+unit) has a canonical take, a merely-selected
 * pending take is deferred — it becomes eligible again once the canonical
 * designation moves off the verse.
 */
export async function getPendingRecordings(chapter?: {
  bookId: number;
  chapterNumber: number;
}): Promise<DBTypes.PendingRecording[]> {
  const db = getDatabase();
  const params: number[] = [];
  let chapterFilter = '';
  if (chapter) {
    chapterFilter = 'AND bt.book_id = ? AND bt.chapter_number = ?';
    params.push(chapter.bookId, chapter.chapterNumber);
  }

  // Prefer capture-time project_unit_id (#613). Fall back only when exactly
  // one chapter_assignments row matches bible+book+chapter (never ORDER BY
  // ca.id LIMIT 1 across multiple units — that uploaded to the wrong project).
  const result = await db.execute(
    `SELECT
       r.id AS id,
       r.bible_text_id AS bible_text_id,
       r.local_file_path AS local_file_path,
       r.duration_ms AS duration_ms,
       r.recorded_by_user_id AS recorded_by_user_id,
       IFNULL(r.granularity, 'verse') AS granularity,
       r.start_chapter AS start_chapter,
       r.start_verse AS start_verse,
       r.end_chapter AS end_chapter,
       r.end_verse AS end_verse,
       r.is_canonical AS is_canonical,
       r.is_selected AS is_selected,
       r.upload_intent_version AS upload_intent_version,
       r.upload_error AS upload_error,
       bt.book_id AS book_id,
       bt.chapter_number AS chapter_number,
       ${uploadProjectUnitSql('r.project_unit_id')} AS project_unit_id,
       ${holdPrimarySql(
         uploadProjectUnitSql('r.project_unit_id'),
       )} AS hold_primary
     FROM recordings r
     JOIN bible_texts bt ON bt.id = r.bible_text_id
     WHERE NOT (
       r.is_canonical = 0
       AND r.is_selected = 1
       AND EXISTS (
         SELECT 1 FROM recordings c
         WHERE c.bible_text_id = r.bible_text_id
           AND c.is_canonical = 1
           AND c.project_unit_id IS r.project_unit_id
       )
     )
       AND IFNULL(r.granularity, 'verse') IN ('verse', 'pericope')
       AND r.sync_status NOT IN ('uploaded', 'conflicted', 'held')
       AND r.bible_text_id > 0
       ${chapterFilter}
     ORDER BY bt.book_id, bt.chapter_number, r.bible_text_id`,
    params,
  );

  const rows = result.rows ?? [];
  const toNullableInt = (value: unknown): number | null => {
    if (value === null || value === undefined) {
      return null;
    }
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  return rows.map(row => {
    const projectUnitRaw = row.project_unit_id;
    const projectUnitId =
      projectUnitRaw === null || projectUnitRaw === undefined
        ? null
        : Number(projectUnitRaw);
    const durationRaw = row.duration_ms;
    const recordedByRaw = row.recorded_by_user_id;
    const recordedByUserId =
      recordedByRaw === null || recordedByRaw === undefined
        ? null
        : Number(recordedByRaw);
    const granularityRaw = String(row.granularity ?? 'verse');
    const granularity =
      granularityRaw === 'pericope'
        ? ('pericope' as const)
        : ('verse' as const);
    return {
      id: String(row.id),
      bibleTextId: Number(row.bible_text_id),
      localFilePath: String(row.local_file_path),
      durationMs:
        durationRaw === null || durationRaw === undefined
          ? null
          : Number(durationRaw),
      bookId: Number(row.book_id),
      chapterNumber: Number(row.chapter_number),
      projectUnitId:
        projectUnitId !== null && Number.isFinite(projectUnitId)
          ? projectUnitId
          : null,
      recordedByUserId:
        recordedByUserId !== null && Number.isFinite(recordedByUserId)
          ? recordedByUserId
          : null,
      granularity,
      startChapter: toNullableInt(row.start_chapter),
      startVerse: toNullableInt(row.start_verse),
      endChapter: toNullableInt(row.end_chapter),
      endVerse: toNullableInt(row.end_verse),
      isCanonical: Number(row.is_canonical) === 1,
      isSelected: Number(row.is_selected) === 1,
      uploadIntentVersion: Number(row.upload_intent_version ?? 0),
      holdPrimary: Number(row.hold_primary) === 1,
      uploadError:
        row.upload_error === null || row.upload_error === undefined
          ? null
          : String(row.upload_error),
    };
  });
}

export async function setRecordingSyncStatus(
  id: string,
  status: DBTypes.RecordingSyncStatus,
  expectedIntentVersion?: number,
): Promise<boolean> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  const result = await db.execute(
    `UPDATE recordings
     SET sync_status = ?, updated_at = ?
     WHERE id = ?${
       expectedIntentVersion === undefined
         ? ''
         : ' AND upload_intent_version = ?'
     }`,
    [
      status,
      updatedAt,
      id,
      ...(expectedIntentVersion === undefined ? [] : [expectedIntentVersion]),
    ],
  );
  return (result.rowsAffected ?? 0) > 0;
}

/**
 * What POST /chapter-assignments/:id/claim answered, written to the local
 * assignment: the owner and the stage, for the winner and the loser alike.
 *
 * The owner is skipped when it is not a real id, and a missing user gets a stub
 * row first because `assigned_user_id` has a foreign key. The stage is
 * normalised like `normalizeChapterStatus` (kept in services, so mirrored here)
 * and follows the assignment pull: a queued stage advance keeps the local
 * stage, so an advance made offline is not taken back to Draft. `has_conflict`
 * is not touched here (see `setChapterAssignmentConflict`). The account that
 * lost the race is stored when the API names one and otherwise left as it is,
 * unlike the assignment pull, where an explicit null clears it (#1094).
 */
export async function applyChapterClaimResponse(
  chapterAssignmentId: number,
  response: {
    assignedUserId: number;
    status: string | null | undefined;
    /** First account that lost the race, when the API says (#1094). */
    claimConflictUserId?: number | null;
  },
): Promise<void> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  const ownerId =
    Number.isFinite(response.assignedUserId) && response.assignedUserId > 0
      ? response.assignedUserId
      : null;
  const status = response.status?.trim().toLowerCase() || null;
  const loserId =
    typeof response.claimConflictUserId === 'number' &&
    Number.isFinite(response.claimConflictUserId) &&
    response.claimConflictUserId > 0
      ? response.claimConflictUserId
      : null;
  await db.transaction(async (tx: Transaction) => {
    const known = await tx.execute(
      'SELECT 1 AS found FROM chapter_assignments WHERE id = ?',
      [chapterAssignmentId],
    );
    if ((known.rows?.length ?? 0) === 0) {
      return;
    }
    if (ownerId !== null) {
      await ensureUserStubs(tx, [ownerId]);
    }
    await tx.execute(
      `UPDATE chapter_assignments
       SET assigned_user_id = COALESCE(?, assigned_user_id),
           status = CASE
             WHEN ? IS NULL OR ${STAGE_ADVANCE_PENDING} THEN status
             ELSE ?
           END,
           claim_conflict_user_id = COALESCE(?, claim_conflict_user_id),
           updated_at = ?
       WHERE id = ?`,
      [ownerId, status, status, loserId, updatedAt, chapterAssignmentId],
    );
  });
}

export async function setChapterAssignmentConflict(
  chapterAssignmentId: number,
  hasConflict: boolean,
): Promise<void> {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    await tx.execute(
      `UPDATE chapter_assignments SET has_conflict = ? WHERE id = ?`,
      [hasConflict ? 1 : 0, chapterAssignmentId],
    );
  });
}

/**
 * Mark a queued claim as server-rejected (claim 404 or 403). Stops claim retries
 * without dropping the row, so `has_conflict` can be persisted after the
 * assignment pull (#610).
 */
export async function markChapterClaimQueueEntryRejected(
  id: number,
): Promise<void> {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    await tx.execute(
      `UPDATE chapter_claim_queue SET sync_status = 'claim_rejected' WHERE id = ?`,
      [id],
    );
  });
}

export async function resolveChapterClaimQueueEntry(id: number): Promise<void> {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    await tx.execute(`DELETE FROM chapter_claim_queue WHERE id = ?`, [id]);
  });
}

/**
 * Immediately apply a local stage advance and enqueue it in the same
 * transaction (#257). Optional peerCheckerId is set when an unassigned Peer
 * Check is sent to Community Review. Drain owns the server PATCH.
 */
export async function updateChapterAssignmentStatusLocally(
  chapterAssignmentId: number,
  status: StageAdvanceStatus,
  peerCheckerId: number | undefined,
  userId: number,
): Promise<void> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  const submittedTime = new Date().toISOString();
  await db.transaction(async (tx: Transaction) => {
    const current = await tx.execute(
      `SELECT status FROM chapter_assignments WHERE id = ?`,
      [chapterAssignmentId],
    );
    const currentRow = current.rows?.[0] as { status?: string } | undefined;
    // Never apply a local advance that cannot be queued: it would look sent
    // but never reach the server, and the next pull would revert it.
    if (!currentRow) {
      throw new Error(
        `Chapter assignment ${chapterAssignmentId} not found locally`,
      );
    }
    // An empty status is the start of the chain (`'' → peer_check` is allowed).
    const fromStatus = String(currentRow.status ?? '').trim() || 'not_started';
    if (peerCheckerId !== undefined) {
      await tx.execute(
        `UPDATE chapter_assignments
         SET status = ?,
             submitted_time = ?,
             updated_at = ?,
             peer_checker_id = ?
         WHERE id = ?`,
        [status, submittedTime, updatedAt, peerCheckerId, chapterAssignmentId],
      );
    } else {
      await tx.execute(
        `UPDATE chapter_assignments
         SET status = ?,
             submitted_time = ?,
             updated_at = ?
         WHERE id = ?`,
        [status, submittedTime, updatedAt, chapterAssignmentId],
      );
    }
    await insertStageAdvanceQueueEntry(tx, {
      chapterAssignmentId,
      userId,
      fromStatus,
      toStatus: status,
      peerCheckerId: peerCheckerId ?? null,
      createdAt: updatedAt,
    });
  });
}

/** Write a resolved status without enqueueing. Used when a queued advance loses to a lower server stage (#257). */
export async function setChapterAssignmentStatus(
  chapterAssignmentId: number,
  status: string,
): Promise<void> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  await db.transaction(async (tx: Transaction) => {
    await tx.execute(
      `UPDATE chapter_assignments SET status = ?, updated_at = ? WHERE id = ?`,
      [status, updatedAt, chapterAssignmentId],
    );
  });
}

export async function markRecordingUploaded(
  id: string,
  blobKey: string,
  versionToken: number,
  serverTakeId: number | null = null,
  expectedIntentVersion?: number,
  acceptedScope?: DBTypes.AcceptedRecordingScope,
  options?: { alternateNotice?: boolean },
): Promise<boolean> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  // A take the server stored as an alternate (S6): remember to tell the person
  // who recorded it. Written with the upload so it cannot be missed. A normal
  // upload clears a notice that was not yet told, so a stale one is not shown
  // for a take that now lives as the primary.
  const result = await db.execute(
    `UPDATE recordings
     SET sync_status = 'uploaded',
         blob_key = ?,
         version_token = ?,
         server_take_id = COALESCE(?, server_take_id),
         upload_error = NULL,
         updated_at = ?,
         alternate_notice = CASE
           WHEN ? = 1 THEN 1
           WHEN alternate_notice = 1 THEN NULL
           ELSE alternate_notice
         END
     WHERE id = ?${
       expectedIntentVersion === undefined
         ? ''
         : ' AND upload_intent_version = ?'
     }`,
    [
      blobKey,
      versionToken,
      serverTakeId,
      updatedAt,
      options?.alternateNotice ? 1 : 0,
      id,
      ...(expectedIntentVersion === undefined ? [] : [expectedIntentVersion]),
    ],
  );
  const matched = (result.rowsAffected ?? 0) > 0;
  if (!matched && expectedIntentVersion !== undefined && acceptedScope) {
    // The bytes were accepted, but a later user action owns the sync marker.
    await db.execute(
      `UPDATE recordings
       SET blob_key = COALESCE(blob_key, ?),
           server_take_id = COALESCE(server_take_id, ?),
           version_token = CASE WHEN version_token IS NULL OR version_token < ?
             THEN ? ELSE version_token END
       WHERE id = ? AND bible_text_id = ? AND project_unit_id IS ?
         AND local_file_path = ? AND recorded_by_user_id IS ?`,
      [
        blobKey,
        serverTakeId,
        versionToken,
        versionToken,
        id,
        acceptedScope.bibleTextId,
        acceptedScope.projectUnitId,
        acceptedScope.localFilePath,
        acceptedScope.recordedByUserId,
      ],
    );
  }
  return matched;
}

export async function markRecordingConflicted(
  id: string,
  versionToken: number,
): Promise<void> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  await db.execute(
    `UPDATE recordings
     SET sync_status = 'conflicted',
         version_token = ?,
         upload_error = NULL,
         updated_at = ?
     WHERE id = ?`,
    [versionToken, updatedAt, id],
  );
}

/**
 * Update only the version_token for a recording without changing its sync_status.
 * Used when extracting currentVersionToken from a 409 response before retry.
 */
export async function updateRecordingVersionToken(
  id: string,
  versionToken: number,
): Promise<void> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  await db.execute(
    `UPDATE recordings
     SET version_token = ?,
         updated_at = ?
     WHERE id = ?`,
    [versionToken, updatedAt, id],
  );
}

/**
 * Atomically mark both recording and its chapter as conflicted (#256).
 * Runs both updates in a single transaction to prevent inconsistent state
 * if one operation fails. Used when server returns conflictStatus: 'conflict'
 * (upload was accepted but flagged as conflicting with another take).
 */
export async function markRecordingAndChapterConflicted(
  recordingId: string,
  bibleTextId: number,
  versionToken: number,
  serverTakeId: number | null = null,
  expectedIntentVersion?: number,
  acceptedScope?: DBTypes.AcceptedRecordingScope,
): Promise<boolean> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();

  let matched = false;
  await db.transaction(async (tx: Transaction) => {
    // Mark recording as conflicted
    const result = await tx.execute(
      `UPDATE recordings
       SET sync_status = 'conflicted',
           version_token = ?,
           server_take_id = COALESCE(?, server_take_id),
           upload_error = NULL,
           updated_at = ?
       WHERE id = ?${
         expectedIntentVersion === undefined
           ? ''
           : ' AND upload_intent_version = ?'
       }`,
      [
        versionToken,
        serverTakeId,
        updatedAt,
        recordingId,
        ...(expectedIntentVersion === undefined ? [] : [expectedIntentVersion]),
      ],
    );
    matched = (result.rowsAffected ?? 0) > 0;
    if (!matched && expectedIntentVersion !== undefined && acceptedScope) {
      await tx.execute(
        `UPDATE recordings SET server_take_id = COALESCE(server_take_id, ?),
           version_token = CASE WHEN version_token IS NULL OR version_token < ?
             THEN ? ELSE version_token END
         WHERE id = ? AND bible_text_id = ? AND project_unit_id IS ?
           AND local_file_path = ? AND recorded_by_user_id IS ?`,
        [
          serverTakeId,
          versionToken,
          versionToken,
          recordingId,
          acceptedScope.bibleTextId,
          acceptedScope.projectUnitId,
          acceptedScope.localFilePath,
          acceptedScope.recordedByUserId,
        ],
      );
    }
    if (!matched) return;

    // Mark chapter as having conflict (for #260 UI indicator)
    await tx.execute(
      `UPDATE chapter_assignments
       SET has_conflict = 1,
           updated_at = ?
       WHERE id IN (
         SELECT ca.id
         FROM chapter_assignments ca
         INNER JOIN bible_texts bt
           ON ca.bible_id = bt.bible_id
          AND ca.book_id = bt.book_id
          AND ca.chapter_number = bt.chapter_number
         WHERE bt.id = ?
       )`,
      [updatedAt, bibleTextId],
    );
  });
  return matched;
}

/**
 * Raise the unit's local version token after a server write that did not go
 * through an upload of this row, such as a take delete that promoted a new
 * active take (#716). Never lowers a newer token already stored.
 */
export async function raiseVerseVersionToken(
  bibleTextId: number,
  projectUnitId: number,
  versionToken: number,
): Promise<void> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  await db.execute(
    `UPDATE recordings
     SET version_token = ?, updated_at = ?
     WHERE bible_text_id = ?
       AND project_unit_id IS ?
       AND (version_token IS NULL OR version_token < ?)`,
    [versionToken, updatedAt, bibleTextId, projectUnitId, versionToken],
  );
}

export async function getLatestVersionToken(
  bibleTextId: number,
  projectUnitId: number | null,
): Promise<number | undefined> {
  const db = getDatabase();
  // The server keeps one version token per (projectUnitId, bibleTextId).
  // Scope the MAX to this unit; a higher token from another unit for the
  // same verse is not accepted for this unit, and the server returns 200
  // without changing the active take (no 409).
  const result = await db.execute(
    `SELECT MAX(version_token) AS version_token FROM recordings
     WHERE bible_text_id = ?
       AND project_unit_id IS ?
       AND version_token IS NOT NULL`,
    [bibleTextId, projectUnitId],
  );
  const row = (
    result?.rows as { version_token: number | null }[] | undefined
  )?.[0];
  return row?.version_token ?? undefined;
}

/** Propagate chapter-level conflict indicator locally (#256 / #260 consumption). */
export async function markChapterHasConflictForVerse(
  bibleTextId: number,
): Promise<void> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  await db.execute(
    `UPDATE chapter_assignments
     SET has_conflict = 1,
         updated_at = ?
     WHERE id IN (
       SELECT ca.id
       FROM chapter_assignments ca
       INNER JOIN bible_texts bt
         ON ca.bible_id = bt.bible_id
        AND ca.book_id = bt.book_id
        AND ca.chapter_number = bt.chapter_number
       WHERE bt.id = ?
     )`,
    [updatedAt, bibleTextId],
  );
}

export async function markRecordingFailed(
  id: string,
  uploadError: string,
  expectedIntentVersion?: number,
  serverTakeId?: number | null,
): Promise<boolean> {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();
  const result = await db.execute(
    `UPDATE recordings
     SET sync_status = 'failed',
         upload_error = ?,
         server_take_id = COALESCE(?, server_take_id),
         updated_at = ?
     WHERE id = ?${
       expectedIntentVersion === undefined
         ? ''
         : ' AND upload_intent_version = ?'
     }`,
    [
      uploadError,
      serverTakeId ?? null,
      updatedAt,
      id,
      ...(expectedIntentVersion === undefined ? [] : [expectedIntentVersion]),
    ],
  );
  return (result.rowsAffected ?? 0) > 0;
}

/** True when the user has project chapters locally but none have assignee/checker set. */
export async function userNeedsAssigneeRepair(
  userId: number,
): Promise<boolean> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT
       COUNT(*) AS total,
       SUM(
         CASE
           WHEN ca.assigned_user_id IS NOT NULL OR ca.peer_checker_id IS NOT NULL THEN 1
           ELSE 0
         END
       ) AS with_role
     FROM chapter_assignments ca
     INNER JOIN project_units pu ON pu.id = ca.project_unit_id
     INNER JOIN user_projects up ON up.project_id = pu.project_id
     WHERE up.user_id = ?`,
    [userId],
  );
  const row = result.rows?.[0] as
    | { total: number; with_role: number }
    | undefined;
  const total = Number(row?.total ?? 0);
  const withRole = Number(row?.with_role ?? 0);
  return total > 0 && withRole === 0;
}

const PROJECT_UNIT_PENDING_UPLOAD_GUARD = `
  AND NOT EXISTS (
    SELECT 1
    FROM chapter_assignments ca
    INNER JOIN bible_texts bt
      ON bt.bible_id = ca.bible_id
      AND bt.book_id = ca.book_id
      AND bt.chapter_number = ca.chapter_number
    INNER JOIN recordings r ON r.bible_text_id = bt.id
      AND r.sync_status NOT IN ('uploaded', 'conflicted')
      AND (r.project_unit_id IS NULL OR r.project_unit_id = ca.project_unit_id)
    WHERE ca.project_unit_id = pu.id
  )`;

// Shared project_units + ON DELETE CASCADE on chapter_assignments: a
// single-account DELETE would wipe another local member's assignments.
const PROJECT_UNIT_OTHER_LOCAL_MEMBER_GUARD = `
  AND NOT EXISTS (
    SELECT 1
    FROM user_projects up2
    WHERE up2.project_id = pu.project_id
      AND up2.user_id != ?
  )`;

function milestoneIdsToDrop(
  userId: number,
  currentUnitIds: number[],
): { sql: string; params: number[] } {
  const notIn =
    currentUnitIds.length > 0
      ? `AND pu.id NOT IN (${currentUnitIds.map(() => '?').join(',')})`
      : '';
  return {
    sql: `SELECT pu.id
          FROM project_units pu
          INNER JOIN user_projects up ON up.project_id = pu.project_id
          WHERE up.user_id = ?
            ${notIn}
            ${PROJECT_UNIT_OTHER_LOCAL_MEMBER_GUARD}
            ${PROJECT_UNIT_PENDING_UPLOAD_GUARD}`,
    params:
      currentUnitIds.length > 0
        ? [userId, ...currentUnitIds, userId]
        : [userId, userId],
  };
}

export async function reconcileUserMilestones(
  userId: number,
  currentUnitIds: number[],
): Promise<void> {
  const db = getDatabase();
  const { sql, params } = milestoneIdsToDrop(userId, currentUnitIds);
  await db.transaction(async (tx: Transaction) => {
    const selected = await tx.execute(sql, params);
    const unitIds = (selected.rows ?? []).map(row =>
      Number((row as { id: number }).id),
    );
    if (unitIds.length === 0) return;

    const placeholders = unitIds.map(() => '?').join(',');
    // recordings.project_unit_id has no ON DELETE action. Null it on the
    // snapshotted units so an uploaded take does not block membership cleanup.
    // Re-running the pending-upload guard after this write would keep a unit
    // whose protection only appears once project_unit_id is NULL.
    const detached = await tx.execute(
      `UPDATE recordings
       SET project_unit_id = NULL
       WHERE project_unit_id IN (${placeholders})`,
      unitIds,
    );
    const result = await tx.execute(
      `DELETE FROM project_units
       WHERE id IN (${placeholders})`,
      unitIds,
    );
    if (detached.rowsAffected) {
      log.info('Detached recordings from removed project_units', {
        userId,
        detachedCount: detached.rowsAffected,
      });
    }
    if (result.rowsAffected) {
      log.info('Reconciled stale project_units', {
        userId,
        removedCount: result.rowsAffected,
      });
    }
  });
}

export async function reconcileUserProjects(
  userId: number,
  currentProjectIds: number[],
): Promise<void> {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    let result;
    if (currentProjectIds.length > 0) {
      const placeholders = currentProjectIds.map(() => '?').join(',');
      result = await tx.execute(
        `DELETE FROM user_projects
         WHERE user_id = ? AND project_id NOT IN (${placeholders})`,
        [userId, ...currentProjectIds],
      );
    } else {
      result = await tx.execute(`DELETE FROM user_projects WHERE user_id = ?`, [
        userId,
      ]);
    }
    if (result.rowsAffected) {
      log.info('Reconciled stale user_projects', {
        userId,
        removedCount: result.rowsAffected,
      });
    }
  });
}

export async function reconcileUserChapterWork(
  userId: number,
  currentAssignedIds: number[],
  currentPeerCheckIds: number[],
): Promise<void> {
  const db = getDatabase();
  await db.transaction(async (tx: Transaction) => {
    if (currentAssignedIds.length > 0) {
      const placeholders = currentAssignedIds.map(() => '?').join(',');
      // Keep provisional "mine" while an offline claim is still queued (#611).
      const result = await tx.execute(
        `UPDATE chapter_assignments
         SET assigned_user_id = NULL
         WHERE assigned_user_id = ? AND id NOT IN (${placeholders})
           AND NOT EXISTS (
             SELECT 1 FROM chapter_claim_queue ccq
             WHERE ccq.chapter_assignment_id = chapter_assignments.id
               AND ccq.user_id = ?
               AND ccq.sync_status = 'pending'
           )`,
        [userId, ...currentAssignedIds, userId],
      );
      if (result.rowsAffected) {
        log.info('Reconciled stale assigned_user_id', {
          userId,
          count: result.rowsAffected,
        });
      }
    } else {
      log.info(
        'Skipping assigned_user_id wipe — empty result not trusted as authoritative',
        { userId },
      );
    }

    if (currentPeerCheckIds.length > 0) {
      const placeholders = currentPeerCheckIds.map(() => '?').join(',');
      const result = await tx.execute(
        `UPDATE chapter_assignments
         SET peer_checker_id = NULL
         WHERE peer_checker_id = ? AND id NOT IN (${placeholders})`,
        [userId, ...currentPeerCheckIds],
      );
      if (result.rowsAffected) {
        log.info('Reconciled stale peer_checker_id', {
          userId,
          count: result.rowsAffected,
        });
      }
    } else {
      log.info(
        'Skipping peer_checker_id wipe — empty result not trusted as authoritative',
        { userId },
      );
    }
  });
}

export async function isUserProjectMember(
  userId: number,
  projectId: number,
): Promise<boolean> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT COUNT(*) as count FROM user_projects WHERE user_id = ? AND project_id = ?`,
    [userId, projectId],
  );
  return Number(result.rows?.[0]?.count ?? 0) > 0;
}

export { claimChapterOffline } from './repositories/chapterClaimsRepository';

export {
  addRecordingTake,
  getRecordingById,
  getLatestRecordingForVerse,
  getTakesForVerse,
  getAllTakesForVerse,
  verseHasMultipleRecorders,
  deleteRecordingTake,
  selectRecordingTake,
  reassertRecordingActivation,
  setCanonicalTake,
  findOfficialAtOtherAnchor,
  getPendingRecordingDeletions,
  clearRecordingDeletion,
} from './recordingsRepository';
export type {
  AddRecordingTakeInput,
  VerseTakeView,
} from './recordingsRepository';

export {
  enqueueDownloadItems,
  updateDownloadItemProgress,
  markDownloadItemPaused,
  markDownloadItemCancelled,
  cancelProjectDownloadTransfers,
  markDownloadItemCompleted,
  markDownloadItemFailed,
  deleteDownloadItem,
  getResumableDownloadItems,
  getDownloadQueueSnapshot,
  getDownloadedResourcesByProject,
  getDownloadedResourcesInventory,
} from './downloadQueueRepository';

export type { EnqueueDownloadItemInput } from './downloadQueueRepository';

export {
  insertPericopeSets,
  getProjectPericopeSetId,
  getChaptersNeedingPericopeSync,
  upsertPericopeSet,
} from './repositories/pericopesRepository';
