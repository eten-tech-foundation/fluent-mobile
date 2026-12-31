import { getDatabase } from './db';
import { emitDownloadQueueChanged } from '../utils/downloadQueueEvents';
import { logger } from '../utils/logger';
import type { Transaction } from '@op-engineering/op-sqlite';
import type {
  DownloadedProjectInventory,
  DownloadQueueItem,
  DownloadQueueStatus,
  DownloadQueueSnapshot,
  DownloadTier,
} from '../types/download/types';

const log = logger.create('DownloadQueueRepo');

type DownloadQueueRow = {
  id: string;
  project_id: number;
  user_id: number | null;
  tier: number;
  kind: string;
  resource_name: string;
  label: string;
  source_url: string | null;
  file_ext: string | null;
  status: DownloadQueueStatus;
  progress: number;
  bytes_total: number | null;
  local_file_path: string | null;
  resume_data: string | null;
  queue_order: number;
  serialized_content: string | null;
  resource_id: string | null;
  book_code: string | null;
  start_chapter: number | null;
  end_chapter: number | null;
  verse_start: number | null;
  verse_end: number | null;
};

function newDownloadQueueId(): string {
  return `dlq_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

/**
 * Queue row identity: scoped by project and user so the same manifest
 * resource (e.g. `source-bible-text-MRK-1`) can be queued independently by
 * each project/user. Hyphen-separated (not `:`) because the id ends up in
 * downloaded file names via downloadResourcePath. Keep in sync with the
 * v20 migration in migrations.ts.
 */
export function buildDownloadQueueId(
  projectId: number,
  userId: number | null | undefined,
  resourceId: string,
): string {
  return `${projectId}-${userId ?? 0}-${resourceId}`;
}

function mapRow(row: DownloadQueueRow): DownloadQueueItem {
  return {
    id: row.id,
    // Raw manifest member id (falls back to id for rows without one).
    resourceId: row.resource_id ?? row.id,
    tier: row.tier as DownloadTier,
    kind: row.kind as DownloadQueueItem['kind'],
    resourceName: row.resource_name,
    label: row.label,
    progress: row.progress,
    status: row.status,
    projectId: row.project_id,
    userId: row.user_id ?? undefined,
    sourceUrl: row.source_url ?? undefined,
    fileExt: row.file_ext ?? undefined,
    bytesTotal: row.bytes_total ?? undefined,
    localFilePath: row.local_file_path ?? undefined,
    resumeData: row.resume_data ?? undefined,
    serializedContent: row.serialized_content ?? undefined,
    bookCode: row.book_code ?? undefined,
    startChapter: row.start_chapter ?? undefined,
    endChapter: row.end_chapter ?? undefined,
    verseStart: row.verse_start ?? undefined,
    verseEnd: row.verse_end ?? undefined,
  };
}

export type EnqueueDownloadItemInput = {
  /**
   * Raw resource/manifest id. The repository scopes it by project + user to
   * build the stored queue `id`. Kept as `id` so existing callers are
   * unchanged. Omit to get a generated queue id.
   */
  id?: string;
  /** Optional explicit raw resource id; defaults to `id`. */
  resourceId?: string;
  projectId: number;
  userId: number;
  tier: DownloadTier;
  kind: 'text' | 'audio' | 'image';
  resourceName: string;
  label: string;
  sourceUrl?: string;
  fileExt?: string;
  bytesTotal?: number;
  serializedContent?: string;
  bookCode?: string;
  startChapter?: number;
  endChapter?: number;
  verseStart?: number;
  verseEnd?: number;
};

/**
 * Returns the stored (scoped) queue ids of the rows actually inserted. Rows
 * that already exist for the same project + user + resource are skipped.
 */
export async function enqueueDownloadItems(
  items: EnqueueDownloadItemInput[],
): Promise<string[]> {
  if (items.length === 0) return [];

  const db = getDatabase();
  const now = new Date().toISOString();
  const ids: string[] = [];

  await db.transaction(async (tx: Transaction) => {
    const maxResult = await tx.execute(
      `SELECT MAX(queue_order) AS max_order FROM download_queue`,
    );
    let nextOrder =
      Number(
        (maxResult.rows?.[0] as { max_order?: number | null } | undefined)
          ?.max_order ?? 0,
      ) + 1;

    const sorted = [...items].sort((a, b) => a.tier - b.tier);

    for (const item of sorted) {
      const rawResourceId = item.resourceId ?? item.id;
      const id = rawResourceId
        ? buildDownloadQueueId(item.projectId, item.userId, rawResourceId)
        : newDownloadQueueId();
      const resourceId = rawResourceId ?? id;

      // Same catalog id + same URL + same payload → keep existing row (incl. completed).
      // Same id + changed URL → reset to queued so Aquifer re-uploads refetch (#446).
      // Same id + null URL + changed serialized_content → reset so draft-text
      // re-enqueue refreshes translated verses (stable draft-text-<assignmentId>).
      // SQLite `IS NOT` is null-safe (both-NULL → false), unlike `!=`.
      const result = await tx.execute(
        `INSERT INTO download_queue (
           id, project_id, user_id, tier, kind, resource_name, label, source_url,
           file_ext, status, progress, bytes_total, local_file_path, resume_data, queue_order,
           created_at, updated_at, serialized_content, resource_id,
           book_code, start_chapter, end_chapter, verse_start, verse_end
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source_url = excluded.source_url,
           file_ext = excluded.file_ext,
           bytes_total = excluded.bytes_total,
           status = 'queued',
           progress = 0,
           local_file_path = NULL,
           resume_data = NULL,
           serialized_content = excluded.serialized_content,
           resource_id = excluded.resource_id,
           book_code = excluded.book_code,
           start_chapter = excluded.start_chapter,
           end_chapter = excluded.end_chapter,
           verse_start = excluded.verse_start,
           verse_end = excluded.verse_end,
           updated_at = excluded.updated_at
         WHERE (
             download_queue.source_url IS NOT excluded.source_url
             OR download_queue.serialized_content IS NOT excluded.serialized_content
           )
           AND download_queue.status != 'downloading'`,
        [
          id,
          item.projectId,
          item.userId,
          item.tier,
          item.kind,
          item.resourceName,
          item.label,
          item.sourceUrl ?? null,
          item.fileExt ?? null,
          item.bytesTotal ?? null,
          nextOrder,
          now,
          now,
          item.serializedContent ?? null,
          resourceId,
          item.bookCode ?? null,
          item.startChapter ?? null,
          item.endChapter ?? null,
          item.verseStart ?? null,
          item.verseEnd ?? null,
        ],
      );
      if (result.rowsAffected > 0) {
        ids.push(id);
        nextOrder += 1;
      }
    }
  });

  log.info('Enqueued download items', { count: ids.length });
  if (ids.length > 0) {
    emitDownloadQueueChanged();
  }
  return ids;
}

export async function markDownloadItemDownloading(id: string): Promise<void> {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = await db.execute(
    `UPDATE download_queue
     SET status = 'downloading', updated_at = ?
     WHERE id = ? AND status != 'completed'`,
    [now, id],
  );
  if ((result.rowsAffected ?? 0) > 0) {
    emitDownloadQueueChanged();
  }
}

export async function updateDownloadItemProgress(
  id: string,
  progress: number,
): Promise<void> {
  const db = getDatabase();
  const now = new Date().toISOString();
  await db.execute(
    `UPDATE download_queue
     SET progress = ?, updated_at = ?
     WHERE id = ? AND status = 'downloading'`,
    [progress, now, id],
  );
}

export async function markDownloadItemPaused(
  id: string,
  resumeData?: string,
): Promise<boolean> {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = await db.execute(
    `UPDATE download_queue
     SET status = 'paused', resume_data = COALESCE(?, resume_data), updated_at = ?
     WHERE id = ? AND status IN ('queued', 'downloading', 'paused')`,
    [resumeData ?? null, now, id],
  );
  const updated = (result.rowsAffected ?? 0) > 0;
  if (updated) {
    emitDownloadQueueChanged();
  }
  return updated;
}

export async function markDownloadItemCancelled(
  id: string,
  resumeData?: string,
): Promise<void> {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = await db.execute(
    `UPDATE download_queue
     SET status = 'cancelled', resume_data = COALESCE(?, resume_data), updated_at = ?
     WHERE id = ? AND status != 'completed'`,
    [resumeData ?? null, now, id],
  );
  if ((result.rowsAffected ?? 0) > 0) {
    emitDownloadQueueChanged();
  }
}

/** Persist cancel for in-flight project rows when the worker lost its active handle. */
export async function cancelProjectDownloadTransfers(
  projectId: number,
  userId: number,
): Promise<void> {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = await db.execute(
    `UPDATE download_queue
     SET status = 'cancelled', updated_at = ?
     WHERE project_id = ? AND user_id = ? AND status IN ('downloading', 'paused')`,
    [now, projectId, userId],
  );
  if ((result.rowsAffected ?? 0) > 0) {
    emitDownloadQueueChanged();
  }
}

export async function markDownloadItemCompleted(
  id: string,
  localFilePath: string,
  bytesTotal?: number,
): Promise<void> {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = await db.execute(
    `UPDATE download_queue
 SET status = 'completed', progress = 1, local_file_path = ?,
     bytes_total = COALESCE(?, bytes_total), resume_data = NULL,
     serialized_content = NULL, updated_at = ?
 WHERE id = ?`,
    [localFilePath, bytesTotal ?? null, now, id],
  );
  if ((result.rowsAffected ?? 0) > 0) {
    emitDownloadQueueChanged();
  }
}

/**
 * Clean-restart reset (#886): the partial bytes were rejected (Range
 * ignored, size/identity mismatch, expired URL body), so drop resume state
 * and progress and return the row to `queued`. `local_file_path` is kept so
 * the restart writes to the same destination.
 *
 * Returns true when a row was updated. Pass `includeCancelled: true` only when
 * explicitly restarting a cancelled row in `processNext` (#1048).
 */
export async function clearDownloadItemResumeState(
  id: string,
  options?: { includeCancelled?: boolean },
): Promise<boolean> {
  const db = getDatabase();
  const now = new Date().toISOString();
  const sql = options?.includeCancelled
    ? `UPDATE download_queue
       SET status = 'queued', progress = 0, resume_data = NULL, updated_at = ?
       WHERE id = ? AND status != 'completed'`
    : `UPDATE download_queue
       SET status = 'queued', progress = 0, resume_data = NULL, updated_at = ?
       WHERE id = ? AND status NOT IN ('cancelled', 'completed')`;
  const result = await db.execute(sql, [now, id]);
  const updated = (result.rowsAffected ?? 0) > 0;
  if (updated) {
    emitDownloadQueueChanged();
  }
  return updated;
}

export async function markDownloadItemFailed(id: string): Promise<void> {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = await db.execute(
    `UPDATE download_queue SET status = 'failed', updated_at = ? WHERE id = ?`,
    [now, id],
  );
  if ((result.rowsAffected ?? 0) > 0) {
    emitDownloadQueueChanged();
  }
}

/**
 * Resumable rows for one account (#1048). Rows are always user-scoped so an
 * account switch can never resume or label another account's downloads.
 * Legacy rows with a NULL `user_id` belong to no account and are intentionally
 * invisible here (enqueue always sets `user_id`, so only pre-attribution rows
 * are affected).
 */
export async function getResumableDownloadItems(
  userId: number,
  includeCancelled = false,
): Promise<DownloadQueueItem[]> {
  const db = getDatabase();
  const statuses = includeCancelled
    ? ['queued', 'downloading', 'paused', 'cancelled', 'failed']
    : ['queued', 'downloading', 'paused', 'failed'];
  const placeholders = statuses.map(() => '?').join(', ');
  const result = await db.execute(
    `SELECT * FROM download_queue
     WHERE status IN (${placeholders}) AND user_id = ?
     ORDER BY queue_order ASC`,
    [...statuses, userId],
  );
  const rows = (result.rows ?? []) as unknown as DownloadQueueRow[];
  return rows.map(mapRow);
}

export async function deleteDownloadItem(id: string): Promise<void> {
  const db = getDatabase();
  const result = await db.execute(`DELETE FROM download_queue WHERE id = ?`, [
    id,
  ]);
  if ((result.rowsAffected ?? 0) > 0) {
    emitDownloadQueueChanged();
  }
}

/**
 * Active + failed rows for Sync / Prepare Offline UI. Completed and cancelled
 * are omitted from `items` and from aggregate totals so cancelled work cannot
 * inflate remaining counts or keep the Downloads section visible (#147).
 * Scoped to one account (#1048).
 */
export async function getDownloadQueueSnapshot(
  userId: number,
): Promise<DownloadQueueSnapshot> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT * FROM download_queue
     WHERE status NOT IN ('completed', 'cancelled') AND user_id = ?
     ORDER BY queue_order ASC`,
    [userId],
  );
  const rows = (result.rows ?? []) as unknown as DownloadQueueRow[];
  const items = rows.map(mapRow);

  const countResult = await db.execute(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
     FROM download_queue
     WHERE status != 'cancelled' AND user_id = ?`,
    [userId],
  );
  const counts = countResult.rows?.[0] as
    | { total: number; completed: number }
    | undefined;
  const totalCount = Number(counts?.total ?? 0);
  const completedCount = Number(counts?.completed ?? 0);

  const aggregateProgress =
    totalCount > 0
      ? rows.reduce((sum, r) => sum + r.progress, 0) / totalCount +
        completedCount / totalCount
      : 0;

  const primaryProjectId = items[0]?.projectId;

  return {
    items,
    completedCount,
    totalCount,
    aggregateProgress: Math.min(1, aggregateProgress),
    primaryProjectId,
  };
}

export async function getDownloadedResourcesByProject(
  projectId: number,
  userId: number,
): Promise<DownloadQueueItem[]> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT * FROM download_queue
     WHERE project_id = ? AND status = 'completed' AND user_id = ?
     ORDER BY resource_name`,
    [projectId, userId],
  );
  const rows = (result.rows ?? []) as unknown as DownloadQueueRow[];
  return rows.map(mapRow);
}

export async function getDownloadedResourcesInventory(
  userId: number,
): Promise<DownloadedProjectInventory[]> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT * FROM download_queue
     WHERE status = 'completed' AND user_id = ?
     ORDER BY project_id, resource_name`,
    [userId],
  );
  const rows = (result.rows ?? []) as unknown as DownloadQueueRow[];
  const byProject = new Map<number, DownloadQueueItem[]>();

  for (const row of rows) {
    const item = mapRow(row);
    const projectId = item.projectId;
    if (projectId === undefined) continue;
    byProject.set(projectId, [...(byProject.get(projectId) ?? []), item]);
  }

  return [...byProject.entries()].map(([projectId, resources]) => ({
    projectId,
    resources,
    totalBytes: resources.reduce(
      (sum, resource) => sum + (resource.bytesTotal ?? 0),
      0,
    ),
  }));
}

/**
 * Status by RAW resource id (manifest member id) for one project. Pass
 * `userId` to restrict to that account's rows — without it, rows from every
 * user on the device for this project are merged (last row wins).
 */
export async function getDownloadQueueStatusMap(
  projectId: number,
  userId?: number,
): Promise<Map<string, DownloadQueueStatus>> {
  const db = getDatabase();
  const result =
    userId === undefined
      ? await db.execute(
          `SELECT COALESCE(resource_id, id) AS resource_id, status
           FROM download_queue WHERE project_id = ?`,
          [projectId],
        )
      : await db.execute(
          `SELECT COALESCE(resource_id, id) AS resource_id, status
           FROM download_queue WHERE project_id = ? AND user_id = ?`,
          [projectId, userId],
        );
  const rows = (result.rows ?? []) as unknown as Array<{
    resource_id: string;
    status: DownloadQueueStatus;
  }>;
  return new Map(rows.map(row => [row.resource_id, row.status]));
}

export async function getDownloadedResourcesForChapter(
  projectId: number,
  userId: number,
  resourceName: string,
  kind: 'text' | 'audio' | 'image',
  bookCode: string,
  chapter: number,
): Promise<DownloadQueueItem[]> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT * FROM download_queue
     WHERE project_id = ? AND user_id = ? AND status = 'completed'
       AND resource_name = ? AND kind = ? AND book_code = ?
       AND start_chapter <= ? AND end_chapter >= ?
     ORDER BY verse_start IS NOT NULL, verse_start, queue_order`,
    [projectId, userId, resourceName, kind, bookCode, chapter, chapter],
  );
  const rows = (result.rows ?? []) as unknown as DownloadQueueRow[];
  return rows.map(mapRow);
}

/**
 * All queue rows for a project/user whose raw resource_id starts with `prefix`.
 * Used by draft-chapter download (#508 / #704) for progress + purge.
 */
export async function getDownloadQueueItemsByResourcePrefix(
  projectId: number,
  userId: number,
  resourceIdPrefix: string,
): Promise<DownloadQueueItem[]> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT * FROM download_queue
     WHERE project_id = ? AND user_id = ?
       AND COALESCE(resource_id, id) LIKE ?
     ORDER BY queue_order ASC`,
    [projectId, userId, `${resourceIdPrefix}%`],
  );
  const rows = (result.rows ?? []) as unknown as DownloadQueueRow[];
  return rows.map(mapRow);
}

/**
 * Re-queue failed/cancelled/paused items for retry without clearing
 * resume_data or local_file_path (retain partial bytes — #508).
 */
export async function requeueDownloadItems(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = getDatabase();
  const now = new Date().toISOString();
  const placeholders = ids.map(() => '?').join(', ');
  const result = await db.execute(
    `UPDATE download_queue
     SET status = 'queued', updated_at = ?
     WHERE id IN (${placeholders})
       AND status IN ('failed', 'cancelled', 'paused')`,
    [now, ...ids],
  );
  if ((result.rowsAffected ?? 0) > 0) {
    emitDownloadQueueChanged();
  }
}
