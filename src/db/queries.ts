import { getDatabase } from './db';
import { uploadProjectUnitSql } from './recordingsRepository';
import { logger } from '../utils/logger';
import * as DBTypes from '../types/db/types';
import { parseUserId } from '../utils/parseUserId';
import { ensureUserProjectMembership } from './repository';
import { deriveChapterSyncState } from '../utils/chapterSyncState';
import {
  formatLastActivity,
  pickLastActivityIso,
} from '../utils/formatLastActivity';
import { deriveProjectSyncState } from '../utils/projectSyncState';
import {
  buildMyWorkChapterFilter,
  classifyMyWorkListAccess,
  normalizeMyWorkGrantProjectIds,
} from '../utils/myWorkChapterFilter';
import {
  getBadgeStage,
  getWorkflowStage,
  isPastDraft,
  isPastPeerCheck,
} from '../utils/workflowStage';
import {
  deriveChapterOwnershipState,
  resolveStageAssigneeId,
} from '../utils/chapterOwnershipState';
import { unitRecordedStatus } from '../utils/bibleTabUnits';

/** Where the database's write counter stood; compare with `sameDatabaseWrites`. */
export type DatabaseWriteMark = { connection: object; changes: number };

let sameTurnWriteMark: Promise<DatabaseWriteMark | null> | null = null;

/**
 * Rows the app has written since the database opened (SQLite
 * `total_changes()`). Every app write goes through this one connection and
 * this read runs after the writes queued before it, so an unchanged mark
 * means nothing at all was written in between. `null` when unreadable.
 *
 * Callers in the same synchronous turn (Home's lists on one focus) share one
 * read: no write can be seen to finish within a turn, so it is the same answer.
 */
export function getDatabaseWriteMark(): Promise<DatabaseWriteMark | null> {
  if (sameTurnWriteMark) return sameTurnWriteMark;
  const mark = readDatabaseWriteMark();
  sameTurnWriteMark = mark;
  void Promise.resolve().then(() => {
    if (sameTurnWriteMark === mark) sameTurnWriteMark = null;
  });
  return mark;
}

async function readDatabaseWriteMark(): Promise<DatabaseWriteMark | null> {
  try {
    const db = getDatabase();
    const result = await db.execute('SELECT total_changes() AS changes');
    const changes = Number(result.rows?.[0]?.changes);
    return Number.isFinite(changes) ? { connection: db, changes } : null;
  } catch (error) {
    log.warn('Could not read the database write count', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export function sameDatabaseWrites(
  a: DatabaseWriteMark | null,
  b: DatabaseWriteMark | null,
): boolean {
  return (
    a !== null &&
    b !== null &&
    a.connection === b.connection &&
    a.changes === b.changes
  );
}

function parseConnectivityProfile(
  metadata: string | null,
): DBTypes.ConnectivityProfile | null {
  if (!metadata) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (!parsed || typeof parsed !== 'object') return null;

    const profile = (parsed as Record<string, unknown>).connectivityProfile;
    return profile === 'usually_connected' ||
      profile === 'sometimes_connected' ||
      profile === 'rarely_connected'
      ? profile
      : null;
  } catch {
    return null;
  }
}

const log = logger.create('DBQueries');

const BIBLE_TEXTS_MATCH_CA = `
  bt.bible_id = ca.bible_id
  AND bt.book_id = ca.book_id
  AND bt.chapter_number = ca.chapter_number
`;

/**
 * A take counts toward a chapter assignment only when it was recorded in that
 * assignment's project unit, or is a legacy (pre-#613) row with no unit. The
 * same bible+book+chapter can be assigned in several units (#613).
 * Requires `ca` in scope.
 */
const RECORDING_IN_ASSIGNMENT_UNIT = `(r.project_unit_id IS NULL OR r.project_unit_id = ca.project_unit_id)`;

/**
 * Optional `AND (project_unit_id IS NULL OR project_unit_id = ?)` for queries
 * scoped to one chapter's unit (#613). Empty when the unit is unknown.
 */
function recordingUnitScope(
  projectUnitId: number | null | undefined,
  alias = 'r',
): { sql: string; params: number[] } {
  if (
    projectUnitId === null ||
    projectUnitId === undefined ||
    !Number.isFinite(projectUnitId)
  ) {
    return { sql: '', params: [] };
  }
  return {
    sql: `AND (${alias}.project_unit_id IS NULL OR ${alias}.project_unit_id = ?)`,
    params: [projectUnitId],
  };
}

/** Recordings are keyed by bible_text_id; join verses for the chapter assignment.
 * Bound `recorded_by_user_id = ?` scopes aggregates to the active account (#105).
 * `is_selected` marks the take chosen as the active draft (#71).
 * Takes are further scoped to the assignment's project unit (#613).
 */
export const RECORDINGS_JOIN_CA = `
  LEFT JOIN bible_texts bt_r
    ON bt_r.bible_id = ca.bible_id
    AND bt_r.book_id = ca.book_id
    AND bt_r.chapter_number = ca.chapter_number
  LEFT JOIN recordings r ON r.bible_text_id = bt_r.id
    AND r.is_selected = 1
    AND ${RECORDING_IN_ASSIGNMENT_UNIT}
    AND r.recorded_by_user_id = ?`;

const RECORDING_AGGREGATES = `
  COUNT(DISTINCT CASE WHEN r.id IS NOT NULL AND r.is_selected = 1 THEN r.id END) AS recording_count,
  COUNT(DISTINCT CASE
    WHEN r.id IS NOT NULL AND r.is_selected = 1
      AND r.sync_status NOT IN ('uploaded', 'conflicted') THEN r.id
  END) AS pending_count,
  MAX(CASE WHEN r.is_selected = 1 THEN r.updated_at END) AS last_recording_activity`;

/** 1 when this user still has a stage change waiting to sync (#257). */
const PENDING_STAGE_ADVANCE_SELECT = `
  EXISTS (
    SELECT 1 FROM stage_advance_queue saq
    WHERE saq.chapter_assignment_id = ca.id
      AND saq.user_id = ?
      AND saq.sync_status = 'pending'
  ) AS has_pending_stage_advance`;

function isPendingStageAdvanceFlag(
  value: number | boolean | null | undefined,
): boolean {
  return value === true || Number(value) === 1;
}

function isUserRow(row: unknown): row is DBTypes.UserRow {
  if (!row || typeof row !== 'object') return false;

  const candidate = row as Record<string, unknown>;
  const isNullableString = (value: unknown) =>
    value === null || value === undefined || typeof value === 'string';

  return (
    typeof candidate.id === 'number' &&
    typeof candidate.email === 'string' &&
    isNullableString(candidate.username) &&
    isNullableString(candidate.first_name) &&
    isNullableString(candidate.last_name)
  );
}

function mapProjectSummaryRow(
  row: DBTypes.ProjectSummaryRow,
): DBTypes.ProjectSummary {
  return {
    id: row.id,
    name: row.name,
    source_language_id: row.source_language_id,
    target_language_id: row.target_language_id,
    source_language_name: row.source_language_name,
    target_language_name: row.target_language_name,
    isActive: Boolean(row.is_active),
    status: row.status,
    updatedAt: row.updated_at,
    connectivityProfile: parseConnectivityProfile(row.metadata),
    chapterCount: Number(row.chapter_count) || 0,
    syncState: deriveProjectSyncState(
      Number(row.recording_count) || 0,
      Number(row.pending_count) || 0,
    ),
  };
}

type ProjectSummaryBaseRow = Omit<
  DBTypes.ProjectSummaryRow,
  'chapter_count' | 'recording_count' | 'pending_count'
>;

type ProjectRecordingCounts = {
  recording_count: number;
  pending_count: number;
};

/** Project list fields for Home / prepare offline — no chapter or recording joins. */
async function fetchProjectSummaryBases(
  userId: number,
): Promise<ProjectSummaryBaseRow[]> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT
       p.id,
       p.name,
       p.source_language_id,
       p.target_language_id,
       p.is_active,
       p.status,
       p.updated_at,
       p.metadata,
       sl.lang_name AS source_language_name,
       tl.lang_name AS target_language_name
     FROM projects p
     INNER JOIN user_projects up ON up.project_id = p.id
     LEFT JOIN languages sl ON p.source_language_id = sl.id
     LEFT JOIN languages tl ON p.target_language_id = tl.id
     WHERE up.user_id = ?
     ORDER BY p.name COLLATE NOCASE;`,
    [userId],
  );

  return (result?.rows as unknown as ProjectSummaryBaseRow[]) || [];
}

/** Chapter counts per project — avoids joining bible_texts for the Projects tab. */
async function fetchProjectChapterCounts(
  userId: number,
): Promise<Map<number, number>> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT
       pu.project_id AS id,
       COUNT(DISTINCT ca.id) AS chapter_count
     FROM chapter_assignments ca
     INNER JOIN project_units pu ON ca.project_unit_id = pu.id
     INNER JOIN user_projects up ON up.project_id = pu.project_id
     WHERE up.user_id = ?
     GROUP BY pu.project_id;`,
    [userId],
  );

  const counts = new Map<number, number>();
  for (const row of (result.rows ?? []) as Array<{
    id: number;
    chapter_count: number;
  }>) {
    counts.set(row.id, Number(row.chapter_count) || 0);
  }
  return counts;
}

/** Recording sync aggregates — starts from recordings, not all bible_texts rows. */
async function fetchProjectRecordingCounts(
  userId: number,
): Promise<Map<number, ProjectRecordingCounts>> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT
       pu.project_id AS id,
       COUNT(DISTINCT r.id) AS recording_count,
       COUNT(DISTINCT CASE
         WHEN r.sync_status NOT IN ('uploaded', 'conflicted') THEN r.id
       END) AS pending_count
     FROM recordings r
     INNER JOIN bible_texts bt_r ON r.bible_text_id = bt_r.id
     INNER JOIN chapter_assignments ca
       ON bt_r.bible_id = ca.bible_id
       AND bt_r.book_id = ca.book_id
       AND bt_r.chapter_number = ca.chapter_number
     INNER JOIN project_units pu ON ca.project_unit_id = pu.id
     INNER JOIN user_projects up ON up.project_id = pu.project_id
     WHERE up.user_id = ?
       AND r.is_selected = 1
       AND ${RECORDING_IN_ASSIGNMENT_UNIT}
       AND r.recorded_by_user_id = ?
     GROUP BY pu.project_id;`,
    [userId, userId],
  );

  const counts = new Map<number, ProjectRecordingCounts>();
  for (const row of (result.rows ?? []) as Array<{
    id: number;
    recording_count: number;
    pending_count: number;
  }>) {
    counts.set(row.id, {
      recording_count: Number(row.recording_count) || 0,
      pending_count: Number(row.pending_count) || 0,
    });
  }
  return counts;
}

export async function getProjectsWithSummary(
  userId: number,
  options?: { throwOnError?: boolean },
): Promise<DBTypes.ProjectSummary[]> {
  try {
    await ensureUserProjectMembership(userId);

    const [bases, chapterCounts, recordingCounts] = await Promise.all([
      fetchProjectSummaryBases(userId),
      fetchProjectChapterCounts(userId),
      fetchProjectRecordingCounts(userId),
    ]);

    const rows: DBTypes.ProjectSummaryRow[] = bases.map(row => {
      const recordings = recordingCounts.get(row.id);
      return {
        ...row,
        chapter_count: chapterCounts.get(row.id) ?? 0,
        recording_count: recordings?.recording_count ?? 0,
        pending_count: recordings?.pending_count ?? 0,
      };
    });

    log.info('Projects with summary fetched', { count: rows.length });
    return rows.map(mapProjectSummaryRow);
  } catch (error) {
    log.error('Error fetching projects with summary', {
      error: error instanceof Error ? error.message : String(error),
    });
    if (options?.throwOnError) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    return [];
  }
}

type MilestoneSummaryBaseRow = {
  id: number;
  name: string;
  project_id: number;
  project_name: string;
  target_language_name: string;
  milestone_count: number;
};

type MilestoneSummaryRow = MilestoneSummaryBaseRow & {
  recording_count: number;
  pending_count: number;
};

function mapMilestoneSummaryRow(
  row: MilestoneSummaryRow,
): DBTypes.MilestoneSummary {
  return {
    id: Number(row.id),
    name: row.name,
    projectId: Number(row.project_id),
    projectName: row.project_name,
    targetLanguageName: row.target_language_name,
    milestoneCount: Number(row.milestone_count) || 0,
    syncState: deriveProjectSyncState(
      Number(row.recording_count) || 0,
      Number(row.pending_count) || 0,
    ),
  };
}

/** Milestone list fields for Home — no chapter or recording joins. */
async function fetchMilestoneSummaryBases(
  userId: number,
): Promise<MilestoneSummaryBaseRow[]> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT
       pu.id,
       COALESCE(NULLIF(pu.name, ''), p.name, 'Milestone ' || pu.id) AS name,
       p.id AS project_id,
       p.name AS project_name,
       tl.lang_name AS target_language_name,
       (
         SELECT COUNT(*)
         FROM project_units pu2
         WHERE pu2.project_id = p.id
       ) AS milestone_count
     FROM project_units pu
     INNER JOIN projects p ON p.id = pu.project_id
     INNER JOIN user_projects up ON up.project_id = p.id
     LEFT JOIN languages tl ON p.target_language_id = tl.id
     WHERE up.user_id = ?
     ORDER BY p.name COLLATE NOCASE, name COLLATE NOCASE;`,
    [userId],
  );

  return (result?.rows as unknown as MilestoneSummaryBaseRow[]) || [];
}

/** Recording sync aggregates per unit — starts from recordings, not all bible_texts. */
async function fetchMilestoneRecordingCounts(
  userId: number,
): Promise<Map<number, ProjectRecordingCounts>> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT
       pu.id AS id,
       COUNT(DISTINCT r.id) AS recording_count,
       COUNT(DISTINCT CASE
         WHEN r.sync_status NOT IN ('uploaded', 'conflicted') THEN r.id
       END) AS pending_count
     FROM recordings r
     INNER JOIN bible_texts bt_r ON r.bible_text_id = bt_r.id
     INNER JOIN chapter_assignments ca
       ON bt_r.bible_id = ca.bible_id
       AND bt_r.book_id = ca.book_id
       AND bt_r.chapter_number = ca.chapter_number
     INNER JOIN project_units pu ON ca.project_unit_id = pu.id
     INNER JOIN user_projects up ON up.project_id = pu.project_id
     WHERE up.user_id = ?
       AND r.is_selected = 1
       AND ${RECORDING_IN_ASSIGNMENT_UNIT}
       AND r.recorded_by_user_id = ?
     GROUP BY pu.id;`,
    [userId, userId],
  );

  const counts = new Map<number, ProjectRecordingCounts>();
  for (const row of (result.rows ?? []) as Array<{
    id: number;
    recording_count: number;
    pending_count: number;
  }>) {
    counts.set(row.id, {
      recording_count: Number(row.recording_count) || 0,
      pending_count: Number(row.pending_count) || 0,
    });
  }
  return counts;
}

export async function getMilestonesWithSummary(
  userId: number,
): Promise<DBTypes.MilestoneSummary[]> {
  try {
    await ensureUserProjectMembership(userId);

    const [bases, recordingCounts] = await Promise.all([
      fetchMilestoneSummaryBases(userId),
      fetchMilestoneRecordingCounts(userId),
    ]);

    const rows: MilestoneSummaryRow[] = bases.map(row => {
      const recordings = recordingCounts.get(row.id);
      return {
        ...row,
        recording_count: recordings?.recording_count ?? 0,
        pending_count: recordings?.pending_count ?? 0,
      };
    });

    log.info('Milestones with summary fetched', { count: rows.length });
    return rows.map(mapMilestoneSummaryRow);
  } catch (error) {
    log.error('Error fetching milestones with summary', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

export async function getProjectUnits(projectId: number) {
  const db = getDatabase();
  try {
    const result = await db.execute(
      'SELECT * FROM project_units WHERE project_id = ?;',
      [Number(projectId)],
    );
    return result?.rows || [];
  } catch (error) {
    log.error('Error fetching project units', { error });
    return [];
  }
}

const sameTurnUserReads = new Map<
  number,
  { connection: object; read: Promise<DBTypes.User | null> }
>();

/**
 * The local profile row for `userId`. The launch header and the account drawer
 * both read it in one synchronous turn; those calls share one read, since no
 * write can be seen to finish within a turn. It is per user and per
 * connection, so another account or a replaced database never shares, and a
 * later turn reads again (a failed read is retried then). Each caller gets its
 * own copy.
 */
export function getUserById(userId: number): Promise<DBTypes.User | null> {
  let connection: object | null = null;
  try {
    connection = getDatabase();
  } catch {
    // readUserById reports an unopened database.
  }
  const shared = sameTurnUserReads.get(userId);
  if (shared && connection !== null && shared.connection === connection) {
    return shared.read.then(copyUser);
  }
  const read = readUserById(userId);
  if (connection !== null) {
    const entry = { connection, read };
    sameTurnUserReads.set(userId, entry);
    void Promise.resolve().then(() => {
      if (sameTurnUserReads.get(userId) === entry) {
        sameTurnUserReads.delete(userId);
      }
    });
  }
  return read.then(copyUser);
}

function copyUser(user: DBTypes.User | null): DBTypes.User | null {
  return user ? { ...user } : null;
}

async function readUserById(userId: number): Promise<DBTypes.User | null> {
  try {
    const db = getDatabase();
    const result = await db.execute(
      `SELECT id, username, email, first_name, last_name
       FROM users
       WHERE id = ?
       LIMIT 1;`,
      [userId],
    );
    const row = result?.rows?.[0];

    if (!isUserRow(row)) return null;

    return {
      id: row.id,
      username: row.username ?? undefined,
      email: row.email,
      firstName: row.first_name ?? undefined,
      lastName: row.last_name ?? undefined,
    };
  } catch (error) {
    log.error('Error fetching user by id', { error, userId });
    return null;
  }
}

export async function getChapterAssignmentById(
  id: number,
): Promise<DBTypes.ChapterAssignmentData | null> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT 
        ca.id,
        ca.project_unit_id,
        pu.project_id,
        ca.bible_id,
        ca.book_id,
        ca.chapter_number,
        ca.assigned_user_id,
        ca.peer_checker_id,
        ca.status,
        ca.submitted_time,
        ca.updated_at,
        ca.has_conflict,
        ca.total_verses,
        b.code as book_code,
        b.eng_display_name as book_name,
        bi.name as bible_name,
        bi.abbreviation as bible_abbreviation,
        sl.lang_code_iso_639_3 as source_language_code
      FROM chapter_assignments ca
      LEFT JOIN project_units pu ON pu.id = ca.project_unit_id
      LEFT JOIN projects p ON pu.project_id = p.id
      LEFT JOIN languages sl ON p.source_language_id = sl.id
      LEFT JOIN books b ON ca.book_id = b.id
      LEFT JOIN bibles bi ON ca.bible_id = bi.id
      WHERE ca.id = ?`,
      [id],
    );

    const row = (result?.rows as unknown as DBTypes.ChapterAssignmentRow[])?.at(
      0,
    );
    if (!row) return null;

    return {
      id: row.id,
      projectUnitId: row.project_unit_id,
      projectId: row.project_id,
      bibleId: row.bible_id,
      bookId: row.book_id,
      chapterNumber: row.chapter_number,
      assignedUserId: row.assigned_user_id,
      peerCheckerId: row.peer_checker_id,
      status: row.status,
      submittedTime: row.submitted_time ?? undefined,
      updatedAt: row.updated_at,
      bookCode: row.book_code,
      bookName: row.book_name,
      bibleName: row.bible_name,
      bibleAbbreviation: row.bible_abbreviation,
      sourceLanguageCode: row.source_language_code?.trim() || undefined,
      hasConflict: Number(row.has_conflict) === 1,
      totalVerses: Number(row.total_verses) || 0,
    };
  } catch (error) {
    log.error('Error fetching chapter assignment by ID:', { error });
    throw error;
  }
}

/**
 * The names a passage route shows for a chapter assignment, named as on
 * Home: the project, its milestone and the target language.
 */
export async function getChapterRouteNames(id: number): Promise<{
  projectName: string;
  milestoneName: string;
  language: string;
} | null> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT
        p.name AS project_name,
        COALESCE(NULLIF(pu.name, ''), p.name, 'Milestone ' || pu.id) AS milestone_name,
        tl.lang_name AS target_language_name
      FROM chapter_assignments ca
      JOIN project_units pu ON ca.project_unit_id = pu.id
      JOIN projects p ON pu.project_id = p.id
      LEFT JOIN languages tl ON p.target_language_id = tl.id
      WHERE ca.id = ?`,
      [id],
    );
    const row = result.rows?.[0] as
      | {
          project_name: string | null;
          milestone_name: string | null;
          target_language_name: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      projectName: row.project_name ?? '',
      milestoneName: row.milestone_name ?? '',
      language: row.target_language_name ?? '',
    };
  } catch (error) {
    log.error('Error fetching chapter route names', { error });
    throw error;
  }
}

/**
 * Chapters in the user's projects whose verse text is not on the device and
 * is not already known to be absent from its bible — i.e. text a sync could
 * still fetch. Drives the "updates available" sync chrome.
 */
export async function countChaptersMissingBibleText(
  userIds: number[],
): Promise<number> {
  if (userIds.length === 0) return 0;
  const db = getDatabase();
  const placeholders = userIds.map(() => '?').join(',');

  try {
    const result = await db.execute(
      `SELECT COUNT(*) AS count FROM (
         SELECT DISTINCT ca.bible_id, ca.book_id, ca.chapter_number
         FROM chapter_assignments ca
         INNER JOIN project_units pu ON pu.id = ca.project_unit_id
         INNER JOIN user_projects up ON up.project_id = pu.project_id
         WHERE up.user_id IN (${placeholders})
           AND NOT EXISTS (
             SELECT 1 FROM bible_texts bt
             WHERE bt.bible_id = ca.bible_id
               AND bt.book_id = ca.book_id
               AND bt.chapter_number = ca.chapter_number
           )
           AND NOT EXISTS (
             SELECT 1 FROM bible_text_absences a
             WHERE a.bible_id = ca.bible_id
               AND a.book_id = ca.book_id
               AND a.chapter_number = ca.chapter_number
           )
       )`,
      userIds,
    );
    return Number(result.rows?.[0]?.count) || 0;
  } catch (error) {
    log.error('Error counting chapters missing bible text', { error });
    throw error;
  }
}

/** A chapter send still sitting in the local stage-advance queue. */
export async function hasPendingStageAdvance(
  chapterAssignmentId: number,
): Promise<boolean> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT 1 AS pending
       FROM stage_advance_queue
       WHERE chapter_assignment_id = ? AND sync_status = 'pending'
       LIMIT 1`,
      [chapterAssignmentId],
    );
    return (result.rows?.length ?? 0) > 0;
  } catch (error) {
    log.error('Error fetching pending stage advance', {
      error,
      chapterAssignmentId,
    });
    throw error;
  }
}

/** Chapter-level unresolved audio-take conflict rollup (#260). */
export type PendingChapterClaim = {
  id: number;
  chapterAssignmentId: number;
  userId: number;
  claimedAt: string;
};

/** Offline chapter claims waiting to be pushed on reconnect (#271). */
export async function getPendingChapterClaims(): Promise<
  PendingChapterClaim[]
> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT id, chapter_assignment_id, user_id, claimed_at
       FROM chapter_claim_queue
       WHERE sync_status = 'pending'
       ORDER BY claimed_at ASC`,
    );
    const rows = result.rows ?? [];
    return rows.map(row => ({
      id: Number(row.id),
      chapterAssignmentId: Number(row.chapter_assignment_id),
      userId: Number(row.user_id),
      claimedAt: String(row.claimed_at),
    }));
  } catch (error) {
    log.error('Error fetching pending chapter claims', { error });
    throw error;
  }
}

/** True when the active user still has offline claims to push (#611). */
export async function hasPendingChapterClaimsForUser(
  userId: number,
): Promise<boolean> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT 1 AS present
       FROM chapter_claim_queue
       WHERE sync_status = 'pending' AND user_id = ?
       LIMIT 1`,
      [userId],
    );
    return (result.rows?.length ?? 0) > 0;
  } catch (error) {
    log.error('Error checking pending chapter claims', { error, userId });
    throw error;
  }
}

/**
 * True when the user has a claim row that still needs an assignment pull:
 * `pending` (not pushed yet) or `claim_rejected` (the server answered 404/403
 * and the reconcile after the pull resolves it). The catalogue quiet window
 * must not skip the server for either (#1041).
 */
export async function hasPendingOrRejectedChapterClaimsForUser(
  userId: number,
): Promise<boolean> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT 1 AS present
       FROM chapter_claim_queue
       WHERE sync_status IN ('pending', 'claim_rejected') AND user_id = ?
       LIMIT 1`,
      [userId],
    );
    return (result.rows?.length ?? 0) > 0;
  } catch (error) {
    log.error('Error checking pending or rejected chapter claims', {
      error,
      userId,
    });
    throw error;
  }
}

export async function hasPendingStageAdvancesForUser(
  userId: number,
): Promise<boolean> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT 1 AS present
       FROM stage_advance_queue
       WHERE sync_status = 'pending' AND user_id = ?
       LIMIT 1`,
      [userId],
    );
    return (result.rows?.length ?? 0) > 0;
  } catch (error) {
    log.error('Error checking pending stage advances', { error, userId });
    throw error;
  }
}

/**
 * Claims the server rejected with 404 or 403 (`sync_status = 'claim_rejected'`).
 * Kept after the claim POST so conflict can be persisted once the assignment
 * pull has run — a pre-pull `has_conflict` write is overwritten by the pull (#610).
 */
export async function getRejectedChapterClaims(): Promise<
  PendingChapterClaim[]
> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT id, chapter_assignment_id, user_id, claimed_at
       FROM chapter_claim_queue
       WHERE sync_status = 'claim_rejected'
       ORDER BY claimed_at ASC`,
    );
    const rows = result.rows ?? [];
    return rows.map(row => ({
      id: Number(row.id),
      chapterAssignmentId: Number(row.chapter_assignment_id),
      userId: Number(row.user_id),
      claimedAt: String(row.claimed_at),
    }));
  } catch (error) {
    log.error('Error fetching rejected chapter claims', { error });
    throw error;
  }
}

export async function getChapterHasConflict(
  chapterAssignmentId: number,
): Promise<boolean> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT has_conflict FROM chapter_assignments WHERE id = ?`,
      [chapterAssignmentId],
    );
    const row = result?.rows?.[0] as { has_conflict?: number } | undefined;
    return Number(row?.has_conflict) === 1;
  } catch (error) {
    log.error('Error fetching chapter conflict status', {
      error,
      chapterAssignmentId,
    });
    return false;
  }
}

export async function getChapterAssignmentsWithBooks(projectUnitId: number) {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT 
        ca.id,
        ca.chapter_number,
        ca.status,
        b.eng_display_name as book_name,
        ca.assigned_user_id
      FROM chapter_assignments ca
      LEFT JOIN books b ON ca.book_id = b.id
      WHERE ca.project_unit_id = ?
      ORDER BY b.id, ca.chapter_number`,
      [Number(projectUnitId)],
    );
    log.info('Chapter assignments with books fetched', {
      count: result?.rows?.length,
    });
    return (result?.rows as unknown as DBTypes.ChapterListItem[]) || [];
  } catch (error) {
    log.error('Error fetching chapter assignments with books:', { error });
    return [];
  }
}

function mapChapterActivityFields(row: {
  updated_at?: string | null;
  submitted_time?: string | null;
  last_recording_activity?: string | null;
}) {
  const lastActivityAt = pickLastActivityIso(
    row.updated_at,
    row.submitted_time,
    row.last_recording_activity,
  );

  return {
    lastActivityAt,
    lastActivityLabel: formatLastActivity(lastActivityAt),
  };
}

function mapChapterRowCore(
  row: Pick<
    DBTypes.ProjectChapterRow,
    | 'id'
    | 'book_name'
    | 'chapter_number'
    | 'status'
    | 'updated_at'
    | 'submitted_time'
    | 'last_recording_activity'
    | 'recording_count'
    | 'pending_count'
    | 'total_verses'
    | 'completed_verses'
    | 'downloaded_verses'
    | 'assigned_user_id'
    | 'peer_checker_id'
    | 'has_conflict'
  > &
    Pick<DBTypes.MyWorkChapterRow, 'has_pending_stage_advance'>,
  currentUserId: number,
) {
  const recordingCount = Number(row.recording_count) || 0;
  const pendingCount = Number(row.pending_count) || 0;
  const activity = mapChapterActivityFields(row);

  return {
    id: row.id,
    displayLabel: `${row.book_name} ${row.chapter_number}`,
    bookName: row.book_name,
    chapterNumber: row.chapter_number,
    syncState: deriveChapterSyncState(
      recordingCount,
      pendingCount,
      isPendingStageAdvanceFlag(row.has_pending_stage_advance),
    ),
    ownershipState: deriveChapterOwnershipState(
      resolveStageAssigneeId(
        row.status,
        row.assigned_user_id,
        row.peer_checker_id,
      ),
      currentUserId,
    ),
    lastActivityAt: activity.lastActivityAt,
    lastActivityLabel: activity.lastActivityLabel,
    completedVerses: Number(row.completed_verses) || 0,
    totalVerses: Number(row.total_verses) || 0,
    downloadedVerses: Number(row.downloaded_verses) || 0,
    hasConflict: Number(row.has_conflict) === 1,
  };
}

function mapMyWorkChapterRow(
  row: DBTypes.MyWorkChapterRow,
  currentUserId: number,
  grantProjectIds: readonly number[],
  translatorProjectIds: readonly number[],
): DBTypes.MyWorkChapter | null {
  const projectUnitId = Number(row.project_unit_id);
  const projectId = Number(row.project_id);
  const bibleId = Number(row.bible_id);
  const bookId = Number(row.book_id);
  const assignedUserId =
    row.assigned_user_id == null ? null : Number(row.assigned_user_id);
  const peerCheckerId =
    row.peer_checker_id == null ? null : Number(row.peer_checker_id);
  const bookCode =
    typeof row.book_code === 'string' ? row.book_code.trim() : '';
  const safeProjectId = Number.isFinite(projectId) ? projectId : 0;
  const safeAssignedUserId =
    assignedUserId != null && Number.isFinite(assignedUserId)
      ? assignedUserId
      : null;
  const safePeerCheckerId =
    peerCheckerId != null && Number.isFinite(peerCheckerId)
      ? peerCheckerId
      : null;

  const pendingStageAdvance = isPendingStageAdvanceFlag(
    row.has_pending_stage_advance,
  );
  const listAccess = classifyMyWorkListAccess({
    userId: currentUserId,
    assignmentStatus: row.status,
    assignedUserId: safeAssignedUserId,
    peerCheckerId: safePeerCheckerId,
    projectId: safeProjectId,
    grantProjectIds,
    translatorProjectIds,
    hasPendingStageAdvance: pendingStageAdvance,
  });
  if (listAccess === null) {
    return null;
  }

  return {
    ...mapChapterRowCore(row, currentUserId),
    assignmentStatus: row.status,
    workflowStage: getBadgeStage(row.status),
    projectName: row.project_name,
    milestoneName: row.milestone_name,
    targetLanguageName: row.target_language_name,
    projectUnitId: Number.isFinite(projectUnitId) ? projectUnitId : 0,
    projectId: safeProjectId,
    bibleId: Number.isFinite(bibleId) ? bibleId : 0,
    bookId: Number.isFinite(bookId) ? bookId : 0,
    bookCode,
    assignedUserId: safeAssignedUserId,
    peerCheckerId: safePeerCheckerId,
    listAccess,
    hasPendingStageAdvance: pendingStageAdvance,
  };
}

function mapProjectChapterRow(
  row: DBTypes.ProjectChapterRow,
  currentUserId: number,
): DBTypes.ProjectChapter {
  return {
    ...mapChapterRowCore(row, currentUserId),
    workflowStage: getWorkflowStage(row.status) ?? 'not_started',
  };
}

export async function getMilestoneChapters(
  projectUnitId: number,
  userId: number,
): Promise<DBTypes.ProjectChapter[]> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT
        ca.id,
        ca.book_id,
        ca.chapter_number,
        ca.status,
        ca.updated_at,
        ca.submitted_time,
        ca.assigned_user_id,
        ca.peer_checker_id,
        b.eng_display_name AS book_name,
        ${RECORDING_AGGREGATES},
        (
          SELECT COUNT(*)
          FROM bible_texts bt
          WHERE ${BIBLE_TEXTS_MATCH_CA}
        ) AS downloaded_verses,
        ca.total_verses,
        ca.completed_verses,
        ca.has_conflict
      FROM chapter_assignments ca
      JOIN books b ON ca.book_id = b.id
      JOIN project_units pu ON ca.project_unit_id = pu.id
      JOIN user_projects up ON up.project_id = pu.project_id
      ${RECORDINGS_JOIN_CA}
      WHERE pu.id = ? AND up.user_id = ?
      GROUP BY ca.id
      ORDER BY b.id, ca.chapter_number`,
      [userId, Number(projectUnitId), userId],
    );

    const rows = (result?.rows as unknown as DBTypes.ProjectChapterRow[]) || [];
    const chapters = rows.map(row => mapProjectChapterRow(row, userId));

    log.info('Milestone chapters fetched', {
      projectUnitId,
      count: chapters.length,
    });
    return chapters;
  } catch (error) {
    log.error('Error fetching milestone chapters', { error, projectUnitId });
    throw error;
  }
}

export type GetMyWorkChaptersOptions = {
  /** Project IDs with a known Project Observer grant for the active user. */
  grantProjectIds?: readonly number[];
  /** Project IDs with a known Project Translator grant for open Peer Check. */
  translatorProjectIds?: readonly number[];
  /**
   * When true, SQL failures throw instead of returning `[]`. Default keeps
   * the empty-list fallback for callers that treat read failure as "nothing
   * visible" (e.g. first-visible chapter groups). Home's hook opts in so a
   * failed read cannot clear `error` as a successful empty list.
   */
  throwOnError?: boolean;
};

export async function getMyWorkChapters(
  userId: number,
  options?: GetMyWorkChaptersOptions,
): Promise<DBTypes.MyWorkChapter[]> {
  const db = getDatabase();
  const grantProjectIds = normalizeMyWorkGrantProjectIds(
    options?.grantProjectIds,
  );
  const translatorProjectIds = normalizeMyWorkGrantProjectIds(
    options?.translatorProjectIds,
  );
  const filter = buildMyWorkChapterFilter(
    userId,
    grantProjectIds,
    translatorProjectIds,
  );
  try {
    const result = await db.execute(
      `SELECT
        ca.id,
        ca.book_id,
        ca.chapter_number,
        ca.status,
        ca.updated_at,
        ca.submitted_time,
        ca.assigned_user_id,
        ca.peer_checker_id,
        ca.project_unit_id,
        ca.bible_id,
        pu.project_id,
        b.code AS book_code,
        b.eng_display_name AS book_name,
        pu.project_id,
        ca.project_unit_id,
        p.name AS project_name,
        COALESCE(NULLIF(pu.name, ''), p.name, 'Milestone ' || pu.id) AS milestone_name,
        tl.lang_name AS target_language_name,
        ${RECORDING_AGGREGATES},
        ${PENDING_STAGE_ADVANCE_SELECT},
        (
          SELECT COUNT(*)
          FROM bible_texts bt
          WHERE ${BIBLE_TEXTS_MATCH_CA}
        ) AS downloaded_verses,
        ca.total_verses,
        ca.completed_verses,
        ca.has_conflict
      FROM chapter_assignments ca
      JOIN books b ON ca.book_id = b.id
      JOIN project_units pu ON ca.project_unit_id = pu.id
      JOIN projects p ON pu.project_id = p.id
      LEFT JOIN languages tl ON p.target_language_id = tl.id
      ${RECORDINGS_JOIN_CA}
      WHERE ${filter.whereSql}
      GROUP BY ca.id
      ORDER BY b.id, ca.chapter_number`,
      [userId, userId, ...filter.params],
    );

    const rows = (result?.rows as unknown as DBTypes.MyWorkChapterRow[]) || [];
    const chapters = rows
      .map(row =>
        mapMyWorkChapterRow(row, userId, grantProjectIds, translatorProjectIds),
      )
      .filter((chapter): chapter is DBTypes.MyWorkChapter => chapter !== null);

    log.info('My work chapters fetched', { count: chapters.length });
    return chapters;
  } catch (error) {
    log.error('Error fetching my work chapters', {
      error: error instanceof Error ? error.message : String(error),
    });
    if (options?.throwOnError) {
      throw error;
    }
    return [];
  }
}

/**
 * The chapter My Work lists first for this user, by the same eligibility and
 * order as Home, in every bible that carries it. Empty when nothing is listed
 * or the read fails.
 */
export async function getFirstVisibleMyWorkChapterGroups(
  userId: number,
  options?: GetMyWorkChaptersOptions,
): Promise<Map<number, Array<{ bookId: number; chapterNumber: number }>>> {
  const chapters = await getMyWorkChapters(userId, options);
  const groups = new Map<
    number,
    Array<{ bookId: number; chapterNumber: number }>
  >();
  const first = chapters[0];
  if (!first) return groups;
  for (const chapter of chapters) {
    if (
      chapter.bookId === first.bookId &&
      chapter.chapterNumber === first.chapterNumber &&
      chapter.bibleId > 0 &&
      !groups.has(chapter.bibleId)
    ) {
      groups.set(chapter.bibleId, [
        { bookId: chapter.bookId, chapterNumber: chapter.chapterNumber },
      ]);
    }
  }
  return groups;
}

type HomeBookChapterRow = {
  id: number;
  status: string;
  assigned_user_id: number | null;
  peer_checker_id: number | null;
  book_id: number;
  book_name: string;
  project_unit_id: number;
  project_id: number;
  project_name: string;
  milestone_name: string;
  target_language_name: string;
  has_recordings: number;
  pending_uploads: number;
};

/** A milestone with no chapters yet: the left join's lone row. */
type HomeBookRow =
  | HomeBookChapterRow
  | (Omit<HomeBookChapterRow, 'id' | 'status' | 'book_id' | 'book_name'> & {
      id: null;
      status: null;
      book_id: null;
      book_name: null;
    });

type ChapterTurn = 'mine' | 'withOthers' | 'open' | 'complete';

function chapterTurn(row: HomeBookChapterRow, userId: number): ChapterTurn {
  const stage = getWorkflowStage(row.status);
  if (stage === 'complete') return 'complete';
  if (stage !== 'not_started' && stage !== 'draft' && stage !== 'peer_check') {
    return 'withOthers';
  }
  const assignee = resolveStageAssigneeId(
    row.status,
    row.assigned_user_id,
    row.peer_checker_id,
  );
  if (assignee === userId) return 'mine';
  if (assignee === null || assignee === undefined) {
    // An unassigned peer check waits on the project manager, not a claim.
    return stage === 'peer_check' ? 'withOthers' : 'open';
  }
  return 'withOthers';
}

/**
 * Next Home's books: every chapter in the milestones I belong to, as one row
 * per book and milestone, counted by whose turn it is. A milestone with no
 * chapters yet still lists, as on Legacy Milestones. Books with my chapters
 * come first, then canonical book order.
 */
export async function getHomeBookSummaries(
  userId: number,
): Promise<DBTypes.HomeBookSummary[]> {
  try {
    await ensureUserProjectMembership(userId);
    const db = getDatabase();
    const result = await db.execute(
      `SELECT
        ca.id,
        ca.status,
        ca.assigned_user_id,
        ca.peer_checker_id,
        ca.book_id,
        b.eng_display_name AS book_name,
        pu.id AS project_unit_id,
        pu.project_id,
        p.name AS project_name,
        COALESCE(NULLIF(pu.name, ''), p.name, 'Milestone ' || pu.id) AS milestone_name,
        tl.lang_name AS target_language_name,
        EXISTS (
          SELECT 1
          FROM bible_texts bt
          JOIN recordings r ON r.bible_text_id = bt.id
          WHERE ${BIBLE_TEXTS_MATCH_CA}
            AND ${RECORDING_IN_ASSIGNMENT_UNIT}
        ) AS has_recordings,
        (
          SELECT COUNT(*)
          FROM bible_texts bt
          JOIN recordings r ON r.bible_text_id = bt.id
          WHERE ${BIBLE_TEXTS_MATCH_CA}
            AND ${RECORDING_IN_ASSIGNMENT_UNIT}
            AND r.is_selected = 1
            AND r.recorded_by_user_id = ?
            AND r.sync_status NOT IN ('uploaded', 'conflicted')
        ) AS pending_uploads
      FROM project_units pu
      JOIN projects p ON pu.project_id = p.id
      JOIN user_projects up ON up.project_id = pu.project_id
      LEFT JOIN chapter_assignments ca ON ca.project_unit_id = pu.id
      LEFT JOIN books b ON ca.book_id = b.id
      LEFT JOIN languages tl ON p.target_language_id = tl.id
      WHERE up.user_id = ?
      ORDER BY b.id IS NULL, b.id, pu.id, ca.chapter_number`,
      [userId, userId],
    );

    const rows = (result?.rows as unknown as HomeBookRow[]) || [];
    const books = new Map<string, DBTypes.HomeBookSummary>();
    for (const row of rows) {
      const projectUnitId = Number(row.project_unit_id);
      const empty = row.id === null;
      const bookId = empty ? null : Number(row.book_id);
      const key = `${projectUnitId}:${bookId ?? 'empty'}`;
      const book = books.get(key) ?? {
        key,
        bookId,
        bookName: row.book_name ?? row.milestone_name,
        projectId: Number(row.project_id),
        projectUnitId,
        projectName: row.project_name,
        milestoneName: row.milestone_name,
        targetLanguageName: row.target_language_name,
        firstChapterId: empty ? null : Number(row.id),
        mine: 0,
        withOthers: 0,
        open: 0,
        complete: 0,
        totalChapters: 0,
        recordedChapters: 0,
        checkedChapters: 0,
        pendingUploads: 0,
      };
      books.set(key, book);
      if (row.id === null) continue;
      book[chapterTurn(row, userId)] += 1;
      const stage = getWorkflowStage(row.status);
      book.totalChapters += 1;
      if (Number(row.has_recordings) === 1 || isPastDraft(stage)) {
        book.recordedChapters += 1;
      }
      if (isPastPeerCheck(stage)) book.checkedChapters += 1;
      book.pendingUploads += Number(row.pending_uploads) || 0;
    }

    const all = Array.from(books.values());
    const summaries = [
      ...all.filter(b => b.mine > 0),
      ...all.filter(b => b.mine === 0),
    ];
    log.info('Home book summaries fetched', { count: summaries.length });
    return summaries;
  } catch (error) {
    log.error('Error fetching home book summaries', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/** SQL predicate + params scoping a row to the active user (#105). */
function recordedByUserPredicate(alias: string, userId: number | null): string {
  return `${alias}.recorded_by_user_id ${userId === null ? 'IS NULL' : '= ?'}`;
}

/**
 * Same eligibility as `getPendingRecordings` (positive bible_text_id,
 * INNER JOIN bible_texts). Verse and pericope takes are uploadable (#584);
 * stitched display rows are not.
 *
 * Active-user scope stays on these UI queries (#105) for the user's own
 * drafts. #701: a pending canonical designation must sync under whichever
 * account is active (upload uses the owner's credentials), so canonical
 * rows are counted regardless of owner.
 *
 * #701 PM rule: the canonical take is what syncs as the server's selected
 * take. A merely-selected pending take on a verse that has a canonical take
 * (same bible text + unit) is deferred, so it is excluded here and pending
 * counts only reflect work the upload worker will actually send. Non-selected
 * takes count too: every take uploads (#716).
 */
function uploadablePendingWhere(userId: number | null): string {
  return `
    (
      r.is_canonical = 1
      OR (
        ${recordedByUserPredicate('r', userId)}
        AND NOT (
          r.is_selected = 1
          AND EXISTS (
            SELECT 1 FROM recordings c
            WHERE c.bible_text_id = r.bible_text_id
              AND c.is_canonical = 1
              AND c.project_unit_id IS r.project_unit_id
          )
        )
      )
    )
    AND IFNULL(r.granularity, 'verse') IN ('verse', 'pericope')
    AND r.sync_status NOT IN ('uploaded', 'conflicted', 'held')
    AND r.bible_text_id > 0
  `;
}

/**
 * Upload-eligible takes from any account on the device (#854). Must match the
 * filter in `getPendingRecordings` (repository.ts), which the chapter pass
 * reads: no owner filter, held takes left out (#855).
 */
function deviceUploadablePendingWhere(): string {
  return `
    NOT (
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
  `;
}

/**
 * Queued server take deletes for the active user (#716). A chapter whose
 * only remaining work is one of these rows must still start the upload
 * worker, which runs the delete pass before uploads.
 */
function pendingDeletionWhere(userId: number | null): string {
  return `d.bible_text_id > 0 AND ${recordedByUserPredicate('d', userId)}`;
}

function pendingUploadUserParams(userId: number | null): number[] {
  return userId === null ? [] : [userId, userId];
}

/** Recordings and queued take deletes the upload orchestrator will process. */
export async function getPendingUploadCount(): Promise<number> {
  const db = getDatabase();
  const userId = parseUserId();
  try {
    const result = await db.execute(
      `SELECT (
         SELECT COUNT(*)
         FROM recordings r
         JOIN bible_texts bt ON bt.id = r.bible_text_id
         WHERE ${uploadablePendingWhere(userId)}
       ) + (
         SELECT COUNT(*)
         FROM recording_deletions d
         JOIN bible_texts bt ON bt.id = d.bible_text_id
         WHERE ${pendingDeletionWhere(userId)}
       ) AS count`,
      pendingUploadUserParams(userId),
    );
    return Number(result.rows?.[0]?.count) || 0;
  } catch (error) {
    log.error('Error fetching pending upload count', { error });
    throw error;
  }
}

/**
 * Recordings still only on this device (#622). Includes pericope and failed
 * takes. The upload worker's verse-only count stays on getPendingUploadCount.
 */
export async function getUnsyncedRecordingCount(): Promise<number> {
  const db = getDatabase();
  const userId = parseUserId();
  try {
    const result = await db.execute(
      `SELECT COUNT(*) AS count
       FROM recordings r
       WHERE r.sync_status NOT IN ('uploaded', 'conflicted')
         AND ${recordedByUserPredicate('r', userId)};`,
      userId === null ? [] : [userId],
    );
    return Number(result.rows?.[0]?.count) || 0;
  } catch (error) {
    log.error('Error fetching unsynced recording count', { error });
    throw error;
  }
}

export type UnuploadablePendingSummary = {
  orphanBibleText: number;
  pericopeOnly: number;
  other: number;
  total: number;
};

/**
 * True when this chapter has selected pending takes the upload worker will
 * never send: not a verse or pericope take (#584), or without a bible text.
 * Used to block stage advance (#585) so Peer Check is not entered without
 * server audio.
 */
export async function chapterHasUnuploadableSelectedTakes(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
): Promise<boolean> {
  const db = getDatabase();
  const userId = parseUserId();
  try {
    // The chapter overlaps a take when it is the anchor chapter or falls inside
    // the stored range (cross-chapter pericopes anchored in an earlier chapter).
    const params: number[] = [
      bibleId,
      bookId,
      ...(userId !== null ? [userId] : []),
      chapterNumber,
      chapterNumber,
      chapterNumber,
    ];
    const result = await db.execute(
      `SELECT COUNT(*) AS count
       FROM recordings r
       JOIN bible_texts bt ON bt.id = r.bible_text_id
       WHERE r.is_selected = 1
         AND r.sync_status NOT IN ('uploaded', 'conflicted')
         AND bt.bible_id = ?
         AND bt.book_id = ?
         AND ${recordedByUserPredicate('r', userId)}
         AND NOT (
           r.bible_text_id > 0
           AND IFNULL(r.granularity, 'verse') IN ('verse', 'pericope')
         )
         AND (
           bt.chapter_number = ?
           OR (
             r.start_chapter > 0
             AND r.start_chapter <= ?
             AND r.end_chapter >= ?
           )
         )`,
      params,
    );
    return (Number(result.rows?.[0]?.count) || 0) > 0;
  } catch (error) {
    log.error('Error checking chapter unuploadable takes', {
      error,
      bookId,
      chapterNumber,
    });
    // Fail closed: do not allow advance when we cannot verify uploadability.
    return true;
  }
}

/**
 * Pending selected takes that the worker will never process (silent no-op
 * if we counted them as uploadable). Missing assignment is not a bucket —
 * the worker attempts those rows and fails at runtime (#548).
 *
 * `pericopeOnly` is a legacy field name: it now counts unsupported
 * granularities (e.g. stitched), not uploadable pericope takes (#584).
 */
export async function getUnuploadablePendingSummary(): Promise<UnuploadablePendingSummary> {
  const db = getDatabase();
  const userId = parseUserId();
  try {
    const result = await db.execute(
      `SELECT
         COALESCE(SUM(CASE
           WHEN r.bible_text_id IS NULL OR r.bible_text_id <= 0 OR bt.id IS NULL
           THEN 1 ELSE 0 END), 0) AS orphan_bible_text,
         COALESCE(SUM(CASE
           WHEN bt.id IS NOT NULL AND r.bible_text_id > 0
            AND IFNULL(r.granularity, 'verse') NOT IN ('verse', 'pericope')
           THEN 1 ELSE 0 END), 0) AS pericope_only,
         COALESCE(SUM(CASE
           WHEN NOT (
             r.bible_text_id IS NULL OR r.bible_text_id <= 0 OR bt.id IS NULL
           ) AND NOT (
             bt.id IS NOT NULL AND r.bible_text_id > 0
             AND IFNULL(r.granularity, 'verse') NOT IN ('verse', 'pericope')
           )
           THEN 1 ELSE 0 END), 0) AS other
       FROM recordings r
       LEFT JOIN bible_texts bt ON bt.id = r.bible_text_id
       WHERE r.is_selected = 1
         AND r.sync_status NOT IN ('uploaded', 'conflicted')
         AND ${recordedByUserPredicate('r', userId)}
         AND NOT (
           bt.id IS NOT NULL
           AND r.bible_text_id > 0
           AND IFNULL(r.granularity, 'verse') IN ('verse', 'pericope')
         )`,
      userId === null ? [] : [userId],
    );
    const row = result.rows?.[0];
    const orphanBibleText = Number(row?.orphan_bible_text) || 0;
    const pericopeOnly = Number(row?.pericope_only) || 0;
    const other = Number(row?.other) || 0;
    return {
      orphanBibleText,
      pericopeOnly,
      other,
      total: orphanBibleText + pericopeOnly + other,
    };
  } catch (error) {
    log.error('Error fetching unuploadable pending summary', { error });
    throw error;
  }
}

/** `onError` runs when the read failed and the 0 is not an answer. */
export async function getFailedUploadCount(
  onError?: () => void,
): Promise<number> {
  const db = getDatabase();
  const userId = parseUserId();
  try {
    const result = await db.execute(
      `SELECT COUNT(*) AS count
       FROM recordings
       WHERE is_selected = 1 AND sync_status = 'failed'
         AND recorded_by_user_id ${userId === null ? 'IS NULL' : '= ?'};`,
      userId === null ? [] : [userId],
    );
    return Number(result.rows?.[0]?.count) || 0;
  } catch (error) {
    log.error('Error fetching failed upload count', { error });
    onError?.();
    return 0;
  }
}

export type FailedUploadErrorSummary = {
  latestMessage: string;
  /** Distinct upload_error values among older failed rows (excluding latest). */
  extraDistinctCount: number;
};

/**
 * Latest selected failed `upload_error` for the active user.
 * When several distinct messages exist, `extraDistinctCount` is the number of
 * other distinct errors (caller appends “(+N more)” after sanitization).
 */
export async function getFailedUploadErrorSummary(
  onError?: () => void,
): Promise<FailedUploadErrorSummary | null> {
  const db = getDatabase();
  const userId = parseUserId();
  try {
    const result = await db.execute(
      `SELECT upload_error
       FROM recordings
       WHERE is_selected = 1 AND sync_status = 'failed'
         AND upload_error IS NOT NULL AND TRIM(upload_error) != ''
         AND recorded_by_user_id ${userId === null ? 'IS NULL' : '= ?'}
       ORDER BY updated_at DESC;`,
      userId === null ? [] : [userId],
    );
    const rows = result.rows ?? [];
    if (rows.length === 0) {
      return null;
    }

    const messages = rows.map(row => String(row.upload_error).trim());
    const latestMessage = messages[0];
    const others = new Set(
      messages.slice(1).filter(msg => msg !== latestMessage),
    );

    return {
      latestMessage,
      extraDistinctCount: others.size,
    };
  } catch (error) {
    log.error('Error fetching failed upload error summary', { error });
    onError?.();
    return null;
  }
}

export type PendingUploadChapter = {
  bookId: number;
  chapterNumber: number;
};

/**
 * Distinct chapters with upload-eligible takes or a queued take delete from
 * any account on the device (#854). The upload session uses this instead of
 * the active-user list so another account's work uploads (as that account)
 * without switching to it. Eligibility matches `getPendingRecordings`, which
 * the chapter pass reads. UI counts stay active-user scoped.
 */
export async function getDevicePendingUploadChapters(
  onError?: () => void,
): Promise<PendingUploadChapter[]> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT book_id, chapter_number FROM (
         SELECT bt.book_id AS book_id, bt.chapter_number AS chapter_number
         FROM recordings r
         JOIN bible_texts bt ON bt.id = r.bible_text_id
         WHERE ${deviceUploadablePendingWhere()}
         UNION
         SELECT bt.book_id AS book_id, bt.chapter_number AS chapter_number
         FROM recording_deletions d
         JOIN bible_texts bt ON bt.id = d.bible_text_id
         WHERE d.bible_text_id > 0
       )
       ORDER BY book_id, chapter_number`,
    );
    const rows = result.rows ?? [];
    return rows.map(row => ({
      bookId: Number(row.book_id),
      chapterNumber: Number(row.chapter_number),
    }));
  } catch (error) {
    log.error('Error fetching device pending upload chapters', { error });
    onError?.();
    return [];
  }
}

export type OtherAccountsPendingSummary = {
  /** Takes, take deletes and stage changes other accounts still have to upload. */
  count: number;
  /** Other accounts with any queued work (including claims), for sign-in checks. */
  ownerIds: number[];
};

/**
 * Upload work queued on this device by accounts other than the active one
 * (#854). Uses the same take eligibility as the device upload list; held takes
 * (owner removed from the project, #855) are not counted. Legacy takes with no
 * recorded owner belong to the active account and are not counted.
 */
export async function getOtherAccountsPendingSummary(
  activeUserId: number | null,
): Promise<OtherAccountsPendingSummary> {
  if (activeUserId === null) return { count: 0, ownerIds: [] };
  const db = getDatabase();
  const result = await db.execute(
    `SELECT owner_id, SUM(n) AS n FROM (
       SELECT r.recorded_by_user_id AS owner_id, 1 AS n
       FROM recordings r
       JOIN bible_texts bt ON bt.id = r.bible_text_id
       WHERE ${deviceUploadablePendingWhere()}
       UNION ALL
       SELECT d.recorded_by_user_id AS owner_id, 1 AS n
       FROM recording_deletions d
       WHERE d.bible_text_id > 0
       UNION ALL
       SELECT s.user_id AS owner_id, 1 AS n
       FROM stage_advance_queue s
       WHERE s.sync_status = 'pending'
       UNION ALL
       SELECT q.user_id AS owner_id, 0 AS n
       FROM chapter_claim_queue q
       WHERE q.sync_status = 'pending'
     )
     WHERE owner_id IS NOT NULL AND owner_id <> ?
     GROUP BY owner_id
     ORDER BY owner_id`,
    [activeUserId],
  );
  let count = 0;
  const ownerIds: number[] = [];
  for (const row of result.rows ?? []) {
    const ownerId = Number(row.owner_id);
    if (!Number.isFinite(ownerId) || ownerId <= 0) continue;
    ownerIds.push(ownerId);
    count += Number(row.n ?? 0);
  }
  return { count, ownerIds };
}

/**
 * Takes that must wait for another account's stage advance (#854 / #847).
 *
 * A take is held back when a different account on this device queued a stage
 * advance on the take's chapter before the take was recorded, and that
 * advance has not reached the server yet. Uploading first would reach the
 * server while the chapter is still at the earlier stage, which rejects the
 * take (as a 404) instead of accepting it.
 *
 * Exception: when that account's membership was just confirmed and it is no
 * longer a member of the chapter's project, its advance cannot land (#855),
 * so it does not hold anyone else's takes.
 *
 * The take's project unit is resolved the way the upload resolves it
 * (`uploadProjectUnitSql`), so a take only waits on its own project's chapter.
 *
 * Read errors propagate: the caller defers rather than uploading past an
 * unknown order.
 */
export async function getTakeIdsWaitingOnOtherAccounts(
  takeIds: readonly string[],
  activeUserId: number | null,
  verifiedOwnerIds: readonly number[],
): Promise<Set<string>> {
  if (takeIds.length === 0) return new Set();
  const db = getDatabase();
  const takePlaceholders = takeIds.map(() => '?').join(', ');
  const removedOwnerFilter =
    verifiedOwnerIds.length === 0
      ? ''
      : `AND NOT (
           s.user_id IN (${verifiedOwnerIds.map(() => '?').join(', ')})
           AND NOT EXISTS (
             SELECT 1
             FROM project_units pu
             JOIN user_projects up ON up.project_id = pu.project_id
             WHERE pu.id = ca.project_unit_id
               AND up.user_id = s.user_id
           )
         )`;
  const result = await db.execute(
    `SELECT DISTINCT r.id AS id
     FROM recordings r
     JOIN bible_texts bt ON bt.id = r.bible_text_id
     JOIN chapter_assignments ca
       ON ca.bible_id = bt.bible_id
      AND ca.book_id = bt.book_id
      AND ca.chapter_number = bt.chapter_number
      AND ca.project_unit_id = ${uploadProjectUnitSql('r.project_unit_id')}
     JOIN stage_advance_queue s ON s.chapter_assignment_id = ca.id
     WHERE r.id IN (${takePlaceholders})
       AND s.sync_status = 'pending'
       AND s.user_id <> COALESCE(r.recorded_by_user_id, ?)
       AND s.created_at <= r.created_at
       ${removedOwnerFilter}`,
    [...takeIds, activeUserId, ...verifiedOwnerIds],
  );
  return new Set((result.rows ?? []).map(row => String(row.id)));
}

/**
 * Distinct chapters with upload-eligible takes or a queued take delete for
 * the active user (JOIN bible_texts). The upload engine (#150) returns
 * before the delete pass when this list is empty, so a chapter whose only
 * remaining work is `recording_deletions` must still appear here (#716).
 */
export async function getPendingUploadChapters(
  onError?: () => void,
): Promise<PendingUploadChapter[]> {
  const db = getDatabase();
  const userId = parseUserId();
  try {
    const result = await db.execute(
      `SELECT book_id, chapter_number FROM (
         SELECT bt.book_id AS book_id, bt.chapter_number AS chapter_number
         FROM recordings r
         JOIN bible_texts bt ON bt.id = r.bible_text_id
         WHERE ${uploadablePendingWhere(userId)}
         UNION
         SELECT bt.book_id AS book_id, bt.chapter_number AS chapter_number
         FROM recording_deletions d
         JOIN bible_texts bt ON bt.id = d.bible_text_id
         WHERE ${pendingDeletionWhere(userId)}
       )
       ORDER BY book_id, chapter_number`,
      pendingUploadUserParams(userId),
    );
    const rows = result.rows ?? [];
    return rows.map(row => ({
      bookId: Number(row.book_id),
      chapterNumber: Number(row.chapter_number),
    }));
  } catch (error) {
    log.error('Error fetching pending upload chapters', { error });
    onError?.();
    return [];
  }
}

/**
 * True when this assignment still has takes or take-deletes the upload
 * worker will send. Drain must not PATCH Peer Check until this is false —
 * the verse-audio API 404s once the chapter has left draft (#257).
 * Query errors fail closed so a PATCH cannot race a stuck read.
 */
export async function assignmentHasPendingUploads(
  chapterAssignmentId: number,
  userId: number,
  /**
   * Only count work recorded at or before this time (ISO). A stage advance
   * waits for the takes and deletes that came before it, never for ones
   * recorded after it was queued (#854): those may themselves be waiting on
   * another account's later stage advance.
   */
  recordedBefore?: string,
): Promise<boolean> {
  // The account's own held takes count too (#855). A held take is earlier
  // work still waiting for membership, not work that will never upload: if
  // the advance went first, the take would reach a chapter that had already
  // moved on once it is released, and be rejected.
  const db = getDatabase();
  const takeCutoff =
    recordedBefore === undefined ? '' : 'AND r.created_at <= ?';
  const deleteCutoff =
    recordedBefore === undefined ? '' : 'AND d.created_at <= ?';
  const cutoffParams = recordedBefore === undefined ? [] : [recordedBefore];
  try {
    const result = await db.execute(
      `SELECT (
         SELECT COUNT(*)
         FROM recordings r
         JOIN bible_texts bt ON bt.id = r.bible_text_id
         JOIN chapter_assignments ca
           ON ca.bible_id = bt.bible_id
          AND ca.book_id = bt.book_id
          AND ca.chapter_number = bt.chapter_number
          AND (r.project_unit_id IS NULL OR r.project_unit_id = ca.project_unit_id)
         WHERE ca.id = ?
           AND ${uploadablePendingWhere(userId)}
           ${takeCutoff}
       ) + (
         SELECT COUNT(*)
         FROM recording_deletions d
         JOIN bible_texts bt ON bt.id = d.bible_text_id
         JOIN chapter_assignments ca
           ON ca.bible_id = bt.bible_id
          AND ca.book_id = bt.book_id
          AND ca.chapter_number = bt.chapter_number
          AND d.project_unit_id = ca.project_unit_id
         WHERE ca.id = ?
           AND ${pendingDeletionWhere(userId)}
           ${deleteCutoff}
       ) + (
         SELECT COUNT(*)
         FROM recordings r
         JOIN bible_texts bt ON bt.id = r.bible_text_id
         JOIN chapter_assignments ca
           ON ca.bible_id = bt.bible_id
          AND ca.book_id = bt.book_id
          AND ca.chapter_number = bt.chapter_number
          AND (r.project_unit_id IS NULL OR r.project_unit_id = ca.project_unit_id)
         WHERE ca.id = ?
           AND r.sync_status = 'held'
           AND r.recorded_by_user_id = ?
           AND IFNULL(r.granularity, 'verse') IN ('verse', 'pericope')
           AND r.bible_text_id > 0
           ${takeCutoff}
       ) AS count`,
      [
        chapterAssignmentId,
        userId,
        ...cutoffParams,
        chapterAssignmentId,
        userId,
        ...cutoffParams,
        chapterAssignmentId,
        userId,
        ...cutoffParams,
      ],
    );
    return Number(result.rows?.[0]?.count ?? 0) > 0;
  } catch (error) {
    log.error('Error checking assignment pending uploads', {
      chapterAssignmentId,
      error,
    });
    return true;
  }
}

export async function getBibleTexts(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
  onError?: () => void,
): Promise<DBTypes.VerseData[]> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT
        bible_id,
        book_id,
        chapter_number,
        verse_number,
        text
      FROM bible_texts
      WHERE bible_id = ? AND book_id = ? AND chapter_number = ?
      ORDER BY verse_number`,
      [bibleId, bookId, chapterNumber],
    );

    const rows = (result?.rows as unknown as DBTypes.VerseRow[]) || [];

    return rows.map(row => ({
      bibleId: row.bible_id,
      bookId: row.book_id,
      chapterNumber: row.chapter_number,
      verseNumber: row.verse_number,
      text: row.text,
    }));
  } catch (error) {
    log.error('Error fetching bible texts', { error });
    onError?.();
    return [];
  }
}

export async function getRecordedVerseNumbers(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
  projectUnitId?: number | null,
): Promise<Set<number>> {
  const db = getDatabase();
  const userId = parseUserId();
  const unit = recordingUnitScope(projectUnitId);
  try {
    const result = await db.execute(
      `SELECT bt.verse_number
       FROM recordings r
       JOIN bible_texts bt ON bt.id = r.bible_text_id
       WHERE bt.bible_id = ?
         AND bt.book_id = ?
         AND bt.chapter_number = ?
         AND r.is_selected = 1
         AND r.recorded_by_user_id ${userId === null ? 'IS NULL' : '= ?'}
         ${unit.sql}`,
      [
        bibleId,
        bookId,
        chapterNumber,
        ...(userId === null ? [] : [userId]),
        ...unit.params,
      ],
    );

    const rows = (result?.rows as unknown as { verse_number: number }[]) || [];
    return new Set(rows.map(r => r.verse_number));
  } catch (error) {
    log.error('Error fetching recorded verse numbers', { error });
    return new Set();
  }
}

/** True when the user is assigned as translator or peer checker on any chapter in this project. */
export async function isUserAssignedToProject(
  userId: number,
  projectId: number,
): Promise<boolean> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT COUNT(*) as count
       FROM chapter_assignments ca
       INNER JOIN project_units pu ON pu.id = ca.project_unit_id
       WHERE pu.project_id = ?
          AND (ca.assigned_user_id = ? OR ca.peer_checker_id = ?)`,
      [projectId, userId, userId],
    );
    return Number(result.rows?.[0]?.count ?? 0) > 0;
  } catch (error) {
    log.error('Error checking project assignment', {
      error,
      userId,
      projectId,
    });
    return false;
  }
}
/** Resolve `bible_texts.id` for a verse — required for recording persistence. */
export async function getBibleTextId(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
  verseNumber: number,
  onError?: () => void,
): Promise<number | null> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT id FROM bible_texts
       WHERE bible_id = ? AND book_id = ? AND chapter_number = ? AND verse_number = ?
       LIMIT 1`,
      [bibleId, bookId, chapterNumber, verseNumber],
    );
    const row = (result?.rows as unknown as { id: number }[])?.[0];
    return row?.id ?? null;
  } catch (error) {
    log.error('Error resolving bible_text id', { error });
    onError?.();
    return null;
  }
}

export interface PericopeGroupResult {
  pericopeNumber: string;
  pericopeTitle: string | null;
  section: number | null;
  verses: { chapterNumber: number; verseNumber: number }[];
}

export async function getPericopesForChapter(
  bookId: number,
  chapterNumber: number,
  pericopeSetId: number,
): Promise<PericopeGroupResult[]> {
  const db = getDatabase();
  try {
    const result = await db.execute(
      `SELECT pv.pericope_number, pv.pericope_title, pv.section,
              pv.chapter_number, pv.verse_number
       FROM pericope_verses pv
       WHERE pv.book_id = ? AND pv.pericope_set_id = ?
         AND EXISTS (
           SELECT 1
           FROM pericope_verses hit
           WHERE hit.book_id = pv.book_id
             AND hit.pericope_set_id = pv.pericope_set_id
             AND hit.pericope_number = pv.pericope_number
             AND (hit.section IS pv.section OR hit.section = pv.section)
             AND hit.chapter_number = ?
         )
       ORDER BY pv.chapter_number, pv.verse_number`,
      [bookId, pericopeSetId, chapterNumber],
    );
    const rows = (result.rows ?? []) as unknown as {
      pericope_number: string;
      pericope_title: string | null;
      section: number | null;
      chapter_number: number;
      verse_number: number;
    }[];

    const groups = new Map<string, PericopeGroupResult>();
    for (const row of rows) {
      const groupKey = `${row.section ?? ''}:${row.pericope_number}`;
      const existing = groups.get(groupKey);
      const verse = {
        chapterNumber: row.chapter_number,
        verseNumber: row.verse_number,
      };
      if (existing) {
        existing.verses.push(verse);
      } else {
        groups.set(groupKey, {
          pericopeNumber: row.pericope_number,
          pericopeTitle: row.pericope_title,
          section: row.section,
          verses: [verse],
        });
      }
    }
    // FCBH `section` is a harmony id, not reading order (Mark 1:16–20 is
    // section 2; Mark 1:1–5 is section 51). Sort groups by first verse.
    return Array.from(groups.values()).sort((a, b) => {
      const av = a.verses[0];
      const bv = b.verses[0];
      if (!av) return 1;
      if (!bv) return -1;
      if (av.chapterNumber !== bv.chapterNumber) {
        return av.chapterNumber - bv.chapterNumber;
      }
      return av.verseNumber - bv.verseNumber;
    });
  } catch (error) {
    log.error('Error fetching pericopes for chapter', {
      error,
      bookId,
      chapterNumber,
      pericopeSetId,
    });
    return [];
  }
}

/**
 * Selected take ranges for Bible-tab recorded/partial status (#408). An
 * unreadable answer is `[]`; `onError` tells a caller it was not a real one.
 * `recordedByUserId` is omitted to use the stored active user; pass `null` to
 * force unattributed rows (`IS NULL`), which is not the same as omitting it.
 */
export async function getSelectedTakeCoverages(
  bibleId: number,
  bookId: number,
  projectUnitId?: number | null,
  onError?: () => void,
  recordedByUserId?: number | null,
): Promise<
  {
    granularity: string;
    startChapter: number;
    startVerse: number;
    endChapter: number;
    endVerse: number;
  }[]
> {
  const db = getDatabase();
  const userId =
    recordedByUserId !== undefined ? recordedByUserId : parseUserId();
  const unit = recordingUnitScope(projectUnitId);
  try {
    const result = await db.execute(
      `SELECT r.granularity,
              r.start_chapter,
              r.start_verse,
              r.end_chapter,
              r.end_verse,
              bt.chapter_number,
              bt.verse_number
       FROM recordings r
       JOIN bible_texts bt ON bt.id = r.bible_text_id
       WHERE bt.bible_id = ?
         AND bt.book_id = ?
         AND r.is_selected = 1
         AND r.recorded_by_user_id ${userId === null ? 'IS NULL' : '= ?'}
         ${unit.sql}`,
      [bibleId, bookId, ...(userId === null ? [] : [userId]), ...unit.params],
    );
    const rows =
      (result?.rows as unknown as {
        granularity: string;
        start_chapter: number;
        start_verse: number;
        end_chapter: number;
        end_verse: number;
        chapter_number: number;
        verse_number: number;
      }[]) || [];
    return rows.map(row => {
      const hasRange = row.start_chapter > 0 && row.start_verse > 0;
      return {
        granularity: row.granularity,
        startChapter: hasRange ? row.start_chapter : row.chapter_number,
        startVerse: hasRange ? row.start_verse : row.verse_number,
        endChapter: hasRange ? row.end_chapter : row.chapter_number,
        endVerse: hasRange ? row.end_verse : row.verse_number,
      };
    });
  } catch (error) {
    log.error('Error fetching selected take coverages', { error });
    onError?.();
    return [];
  }
}

/**
 * The pericope a verse falls in, or null when it is in none. An unreadable
 * answer is null too; `onError` tells a caller it was not a real one (#899).
 */
export async function getPericopeForVerse(
  bookId: number,
  chapterNumber: number,
  verseNumber: number,
  pericopeSetId: number,
  onError?: () => void,
): Promise<PericopeGroupResult | null> {
  const db = getDatabase();
  try {
    const numberResult = await db.execute(
      `SELECT pericope_number, section FROM pericope_verses
       WHERE book_id = ? AND chapter_number = ? AND verse_number = ? AND pericope_set_id = ?
       LIMIT 1`,
      [bookId, chapterNumber, verseNumber, pericopeSetId],
    );
    const numberRow = numberResult.rows?.[0] as
      | { pericope_number?: string; section?: number | null }
      | undefined;
    const pericopeNumber = numberRow?.pericope_number;
    if (!pericopeNumber) return null;
    const section = numberRow?.section ?? null;

    const result = await db.execute(
      `SELECT pericope_title, chapter_number, verse_number
       FROM pericope_verses
       WHERE book_id = ? AND pericope_number = ? AND pericope_set_id = ?
         AND (section IS ? OR section = ?)
       ORDER BY chapter_number, verse_number`,
      [bookId, pericopeNumber, pericopeSetId, section, section],
    );
    const rows = (result.rows ?? []) as unknown as {
      pericope_title: string | null;
      chapter_number: number;
      verse_number: number;
    }[];
    if (!rows.length) return null;

    return {
      pericopeNumber,
      pericopeTitle: rows[0].pericope_title,
      section,
      verses: rows.map(r => ({
        chapterNumber: r.chapter_number,
        verseNumber: r.verse_number,
      })),
    };
  } catch (error) {
    log.error('Error fetching pericope for verse', {
      error,
      bookId,
      chapterNumber,
      verseNumber,
      pericopeSetId,
    });
    onError?.();
    return null;
  }
}

/** True when every verse in the chapter has a selected recording (verse mode) — #542. */
export async function isChapterFullyRecordedVerseMode(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
  projectUnitId?: number | null,
): Promise<boolean> {
  const db = getDatabase();
  const userId = parseUserId();
  const unit = recordingUnitScope(projectUnitId);
  try {
    const result = await db.execute(
      `SELECT
         COUNT(*) AS total,
         COUNT(DISTINCT CASE WHEN r.id IS NOT NULL THEN bt.verse_number END) AS recorded
       FROM bible_texts bt
       LEFT JOIN recordings r
         ON r.bible_text_id = bt.id
         AND r.is_selected = 1
         AND r.recorded_by_user_id ${userId === null ? 'IS NULL' : '= ?'}
         ${unit.sql}
       WHERE bt.bible_id = ? AND bt.book_id = ? AND bt.chapter_number = ?`,
      [
        ...(userId === null ? [] : [userId]),
        ...unit.params,
        bibleId,
        bookId,
        chapterNumber,
      ],
    );
    const row = result.rows?.[0] as
      | { total: number; recorded: number }
      | undefined;
    if (!row || Number(row.total) === 0) return false;
    return Number(row.recorded) === Number(row.total);
  } catch (error) {
    log.error('Error checking chapter verse-mode completeness', { error });
    return false;
  }
}

/** True when every pericope, and every chapter verse not covered by a pericope,
 *  has a selected recording (pericope mode) — #542 / #586.
 *  Pericope completeness uses the same verse-coverage rule as Bible-tab
 *  `unitRecordedStatus` (exact pericope-range take **or** stitched verse
 *  takes that together cover every verse in the pericope).
 *  A pericope set may not cover every verse in the chapter (e.g. narrative
 *  breaks, verses excluded from the harmony); those "ungrouped" verses must
 *  independently satisfy the same per-verse check as verse mode, or a
 *  chapter could report complete while a real verse has no take.
 */
export async function isChapterFullyRecordedPericopeMode(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
  pericopeSetId: number,
  projectUnitId?: number | null,
): Promise<boolean> {
  const chapterVerses = await getBibleTexts(bibleId, bookId, chapterNumber);
  if (chapterVerses.length === 0) return false;

  const pericopes = await getPericopesForChapter(
    bookId,
    chapterNumber,
    pericopeSetId,
  );

  const coveredVerseNumbers = new Set<number>();
  for (const pericope of pericopes) {
    for (const v of pericope.verses) {
      if (v.chapterNumber === chapterNumber) {
        coveredVerseNumbers.add(v.verseNumber);
      }
    }
  }

  const ungroupedVerseNumbers = chapterVerses
    .map(v => v.verseNumber)
    .filter(vn => !coveredVerseNumbers.has(vn));

  const coverages = await getSelectedTakeCoverages(
    bibleId,
    bookId,
    projectUnitId,
  );
  const pericopesComplete = pericopes.every(
    pericope => unitRecordedStatus(pericope.verses, coverages) === 'recorded',
  );
  if (!pericopesComplete) return false;

  if (ungroupedVerseNumbers.length === 0) return true;

  const recordedVerseNumbers = await getRecordedVerseNumbers(
    bibleId,
    bookId,
    chapterNumber,
    projectUnitId,
  );
  return ungroupedVerseNumbers.every(vn => recordedVerseNumbers.has(vn));
}
