type Row = {
  id: string;
  project_id: number;
  user_id: number | null;
  tier: number;
  kind: string;
  resource_name: string;
  label: string;
  source_url: string | null;
  file_ext: string | null;
  status:
    | 'queued'
    | 'downloading'
    | 'paused'
    | 'cancelled'
    | 'completed'
    | 'failed';
  progress: number;
  bytes_total: number | null;
  local_file_path: string | null;
  resume_data: string | null;
  queue_order: number;
  created_at: string;
  updated_at: string;
  resource_id?: string | null;
  serialized_content?: string | null;
};

let rows: Row[] = [];

function clone(row: Row): Row {
  return { ...row };
}

export function resetDownloadQueueDbMock(): void {
  rows = [];
}

export function __getDownloadQueueRows(): Row[] {
  return rows.map(clone);
}

type ExecuteResult = { rows: unknown[]; rowsAffected?: number };

/**
 * Match the whole WHERE clause: checking only the status fragment would still
 * pass if `id = ? AND …` were weakened to `id = ? OR …`.
 */
function whereClause(normalized: string, allowed: string[]): string {
  const clause = normalized.slice(normalized.indexOf(' WHERE ') + 1);
  if (!allowed.includes(clause)) {
    throw new Error(`Unexpected WHERE in download_queue mock: ${normalized}`);
  }
  return clause;
}

async function mockExecute(
  sql: string,
  params: unknown[] = [],
): Promise<ExecuteResult> {
  const normalized = sql.replace(/\s+/g, ' ').trim();

  if (normalized.startsWith('SELECT MAX(queue_order)')) {
    const max = rows.reduce((m, r) => Math.max(m, r.queue_order), 0);
    return { rows: [{ max_order: max || null }] };
  }

  if (normalized.startsWith('INSERT INTO download_queue')) {
    const [
      id,
      projectId,
      userId,
      tier,
      kind,
      resourceName,
      label,
      sourceUrl,
      fileExt,
      bytesTotal,
      queueOrder,
      createdAt,
      updatedAt,
      serializedContent,
      resourceId,
    ] = params as [
      string,
      number,
      number,
      number,
      string,
      string,
      string,
      string | null,
      string | null,
      number | null,
      number,
      string,
      string,
      string | null,
      string,
    ];
    const existing = rows.find(r => r.id === id);
    if (existing) {
      // Mirrors ON CONFLICT(id) DO UPDATE … WHERE (source_url IS NOT excluded
      // OR serialized_content IS NOT excluded) AND status != 'downloading'
      // (#446 + draft-text null-URL refresh).
      const sourceUnchanged = existing.source_url === sourceUrl;
      const contentUnchanged =
        (existing.serialized_content ?? null) === (serializedContent ?? null);
      if (
        existing.status === 'downloading' ||
        (sourceUnchanged && contentUnchanged)
      ) {
        return { rows: [], rowsAffected: 0 };
      }
      existing.source_url = sourceUrl;
      existing.file_ext = fileExt;
      existing.bytes_total = bytesTotal;
      existing.status = 'queued';
      existing.progress = 0;
      existing.local_file_path = null;
      existing.resume_data = null;
      existing.serialized_content = serializedContent;
      existing.resource_id = resourceId;
      existing.updated_at = updatedAt;
      return { rows: [], rowsAffected: 1 };
    }
    rows.push({
      id,
      project_id: projectId,
      user_id: userId,
      tier,
      kind,
      resource_name: resourceName,
      label,
      source_url: sourceUrl,
      file_ext: fileExt,
      status: 'queued',
      progress: 0,
      bytes_total: bytesTotal,
      local_file_path: null,
      resume_data: null,
      queue_order: queueOrder,
      created_at: createdAt,
      updated_at: updatedAt,
      serialized_content: serializedContent,
      resource_id: resourceId,
    });
    return { rows: [], rowsAffected: 1 };
  }

  if (
    normalized ===
    "UPDATE download_queue SET progress = ?, updated_at = ? WHERE id = ? AND status = 'downloading'"
  ) {
    const [progress, updatedAt, id] = params as [number, string, string];

    rows = rows.map(r =>
      r.id === id && r.status === 'downloading'
        ? { ...r, progress, updated_at: updatedAt }
        : r,
    );

    return { rows: [] };
  }

  if (
    normalized.startsWith("UPDATE download_queue SET status = 'downloading'")
  ) {
    const [updatedAt, id] = params as [string, string];
    let rowsAffected = 0;
    rows = rows.map(r => {
      if (r.id === id && r.status !== 'completed') {
        rowsAffected += 1;
        return { ...r, status: 'downloading', updated_at: updatedAt };
      }
      return r;
    });
    return { rows: [], rowsAffected };
  }

  if (normalized.startsWith("UPDATE download_queue SET status = 'paused'")) {
    const [resumeData, updatedAt, id] = params as [
      string | null,
      string,
      string,
    ];
    whereClause(normalized, [
      "WHERE id = ? AND status IN ('queued', 'downloading', 'paused')",
    ]);
    let rowsAffected = 0;
    rows = rows.map(r => {
      if (
        r.id === id &&
        (r.status === 'queued' ||
          r.status === 'downloading' ||
          r.status === 'paused')
      ) {
        rowsAffected += 1;
        return {
          ...r,
          status: 'paused',
          resume_data: resumeData ?? r.resume_data,
          updated_at: updatedAt,
        };
      }
      return r;
    });
    return { rows: [], rowsAffected };
  }

  if (
    normalized.includes('project_id = ?') &&
    normalized.includes("status IN ('downloading', 'paused')") &&
    normalized.startsWith("UPDATE download_queue SET status = 'cancelled'")
  ) {
    const [updatedAt, projectId, userId] = params as [string, number, number];
    let rowsAffected = 0;
    rows = rows.map(r => {
      if (
        r.project_id === projectId &&
        r.user_id === userId &&
        (r.status === 'downloading' || r.status === 'paused')
      ) {
        rowsAffected += 1;
        return { ...r, status: 'cancelled', updated_at: updatedAt };
      }
      return r;
    });
    return { rows: [], rowsAffected };
  }

  if (normalized.startsWith("UPDATE download_queue SET status = 'cancelled'")) {
    const [resumeData, updatedAt, id] = params as [
      string | null,
      string,
      string,
    ];
    let rowsAffected = 0;
    rows = rows.map(r => {
      if (r.id === id && r.status !== 'completed') {
        rowsAffected += 1;
        return {
          ...r,
          status: 'cancelled',
          resume_data: resumeData ?? r.resume_data,
          updated_at: updatedAt,
        };
      }
      return r;
    });
    return { rows: [], rowsAffected };
  }

  if (normalized.startsWith("UPDATE download_queue SET status = 'completed'")) {
    const [localFilePath, bytesTotal, updatedAt, id] = params as [
      string,
      number | null,
      string,
      string,
    ];
    let rowsAffected = 0;
    rows = rows.map(r => {
      if (r.id === id) {
        rowsAffected += 1;
        return {
          ...r,
          status: 'completed',
          progress: 1,
          local_file_path: localFilePath,
          bytes_total: bytesTotal ?? r.bytes_total,
          resume_data: null,
          updated_at: updatedAt,
        };
      }
      return r;
    });
    return { rows: [], rowsAffected };
  }

  if (normalized.startsWith("UPDATE download_queue SET status = 'failed'")) {
    const [updatedAt, id] = params as [string, string];
    let rowsAffected = 0;
    rows = rows.map(r => {
      if (r.id === id) {
        rowsAffected += 1;
        return { ...r, status: 'failed', updated_at: updatedAt };
      }
      return r;
    });
    return { rows: [], rowsAffected };
  }

  if (
    normalized.startsWith(
      "UPDATE download_queue SET status = 'queued', progress = 0, resume_data = NULL",
    )
  ) {
    const [updatedAt, id] = params as [string, string];
    const skipsCancelled =
      "WHERE id = ? AND status NOT IN ('cancelled', 'completed')";
    const guardsCancelled =
      whereClause(normalized, [
        skipsCancelled,
        "WHERE id = ? AND status != 'completed'",
      ]) === skipsCancelled;
    let rowsAffected = 0;
    rows = rows.map(r => {
      if (
        r.id === id &&
        r.status !== 'completed' &&
        (!guardsCancelled || r.status !== 'cancelled')
      ) {
        rowsAffected += 1;
        return {
          ...r,
          status: 'queued',
          progress: 0,
          resume_data: null,
          updated_at: updatedAt,
        };
      }
      return r;
    });
    return { rows: [], rowsAffected };
  }

  if (
    normalized.startsWith("UPDATE download_queue SET status = 'queued'") &&
    normalized.includes("status IN ('failed', 'cancelled', 'paused')")
  ) {
    const [updatedAt, ...ids] = params as [string, ...string[]];
    const idSet = new Set(ids);
    let rowsAffected = 0;
    rows = rows.map(r => {
      if (
        idSet.has(r.id) &&
        (r.status === 'failed' ||
          r.status === 'cancelled' ||
          r.status === 'paused')
      ) {
        rowsAffected += 1;
        return { ...r, status: 'queued', updated_at: updatedAt };
      }
      return r;
    });
    return { rows: [], rowsAffected };
  }

  if (
    normalized.includes('COALESCE(resource_id, id) LIKE ?') &&
    normalized.startsWith('SELECT * FROM download_queue')
  ) {
    const [projectId, userId, likePattern] = params as [number, number, string];
    const prefix = likePattern.endsWith('%')
      ? likePattern.slice(0, -1)
      : likePattern;
    return {
      rows: rows
        .filter(r => {
          const resourceId = r.resource_id ?? r.id;
          return (
            r.project_id === projectId &&
            r.user_id === userId &&
            resourceId.startsWith(prefix)
          );
        })
        .sort((a, b) => a.queue_order - b.queue_order)
        .map(clone),
    };
  }

  if (normalized.startsWith('DELETE FROM download_queue WHERE id = ?')) {
    const id = params[0] as string;
    const before = rows.length;
    rows = rows.filter(r => r.id !== id);
    return { rows: [], rowsAffected: before - rows.length };
  }

  if (
    normalized.startsWith(
      "SELECT * FROM download_queue WHERE status NOT IN ('completed', 'cancelled')",
    )
  ) {
    const userId = params[0] as number;
    return {
      rows: rows
        .filter(
          r =>
            r.status !== 'completed' &&
            r.status !== 'cancelled' &&
            r.user_id === userId,
        )
        .sort((a, b) => a.queue_order - b.queue_order)
        .map(clone),
    };
  }

  if (
    normalized.startsWith(
      "SELECT * FROM download_queue WHERE status != 'completed'",
    )
  ) {
    return {
      rows: rows
        .filter(r => r.status !== 'completed')
        .sort((a, b) => a.queue_order - b.queue_order)
        .map(clone),
    };
  }

  if (normalized.startsWith('SELECT * FROM download_queue WHERE status IN')) {
    // Params: the status list, then the account id (#1048).
    const userId = params[params.length - 1] as number;
    const statuses = new Set(params.slice(0, -1) as Row['status'][]);
    return {
      rows: rows
        .filter(r => statuses.has(r.status) && r.user_id === userId)
        .sort((a, b) => a.queue_order - b.queue_order)
        .map(clone),
    };
  }

  if (normalized.startsWith('SELECT COUNT(*) AS total')) {
    const countUserId = params[0] as number;
    const countable = (
      normalized.includes("status != 'cancelled'")
        ? rows.filter(r => r.status !== 'cancelled')
        : rows
    ).filter(r => r.user_id === countUserId);
    const total = countable.length;
    const completed = countable.filter(r => r.status === 'completed').length;
    return { rows: [{ total, completed }] };
  }

  if (
    normalized.startsWith(
      "SELECT * FROM download_queue WHERE project_id = ? AND status = 'completed' AND user_id = ?",
    )
  ) {
    const [projectId, userId] = params as [number, number];
    return {
      rows: rows
        .filter(
          r =>
            r.project_id === projectId &&
            r.status === 'completed' &&
            r.user_id === userId,
        )
        .sort((a, b) => a.resource_name.localeCompare(b.resource_name))
        .map(clone),
    };
  }

  if (
    normalized.startsWith('SELECT * FROM download_queue WHERE project_id = ?')
  ) {
    const projectId = params[0] as number;
    return {
      rows: rows
        .filter(r => r.project_id === projectId && r.status === 'completed')
        .sort((a, b) => a.resource_name.localeCompare(b.resource_name))
        .map(clone),
    };
  }

  if (
    normalized.startsWith(
      "SELECT * FROM download_queue WHERE status = 'completed' AND user_id = ?",
    )
  ) {
    const userId = params[0] as number;
    return {
      rows: rows
        .filter(r => r.status === 'completed' && r.user_id === userId)
        .sort((a, b) => a.project_id - b.project_id)
        .map(clone),
    };
  }

  if (
    normalized.startsWith(
      "SELECT * FROM download_queue WHERE status = 'completed'",
    )
  ) {
    return {
      rows: rows
        .filter(r => r.status === 'completed')
        .sort((a, b) => a.project_id - b.project_id)
        .map(clone),
    };
  }

  throw new Error(`Unhandled SQL in download_queue mock: ${normalized}`);
}

jest.mock('./db', () => ({
  getDatabase: () => ({
    execute: mockExecute,
    transaction: async (
      fn: (tx: { execute: typeof mockExecute }) => Promise<void>,
    ) => {
      await fn({ execute: mockExecute });
    },
  }),
}));

import { prepareOfflineItemToEnqueueInputs } from '../utils/prepareOfflineQueueMapping';
import type {
  PrepareOfflineResourceItem,
  PrepareOfflineResourceManifestItem,
} from '../types/prepareOffline/types';
import { getDownloadedResourceSections } from '../services/resourcesInventory';
import {
  clearDownloadItemResumeState,
  deleteDownloadItem,
  enqueueDownloadItems,
  getDownloadedResourcesInventory,
  getDownloadedResourcesByProject,
  getDownloadQueueItemsByResourcePrefix,
  getDownloadQueueSnapshot,
  getResumableDownloadItems,
  markDownloadItemCompleted,
  markDownloadItemCancelled,
  cancelProjectDownloadTransfers,
  markDownloadItemFailed,
  markDownloadItemPaused,
  requeueDownloadItems,
  updateDownloadItemProgress,
  markDownloadItemDownloading,
} from './downloadQueueRepository';

const TEST_USER_ID = 7;

describe('downloadQueueRepository', () => {
  beforeEach(() => {
    resetDownloadQueueDbMock();
  });

  it('re-queues a completed row when sourceUrl changes under the same id (#446)', async () => {
    const [id] = await enqueueDownloadItems([
      {
        id: 'aquifer-1-audio',
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Audio',
        sourceUrl: 'https://cdn.example/a_v1.mp3',
        fileExt: 'mp3',
      },
    ]);
    await markDownloadItemCompleted(id, 'file:///local/a_v1.mp3');

    const sameUrl = await enqueueDownloadItems([
      {
        id: 'aquifer-1-audio',
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Audio',
        sourceUrl: 'https://cdn.example/a_v1.mp3',
        fileExt: 'mp3',
      },
    ]);
    expect(sameUrl).toEqual([]);
    expect(__getDownloadQueueRows()[0].status).toBe('completed');

    const changed = await enqueueDownloadItems([
      {
        id: 'aquifer-1-audio',
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Audio',
        sourceUrl: 'https://cdn.example/a_v2.mp3',
        fileExt: 'mp3',
      },
    ]);
    // Queue id is project+user scoped (#504); URL-change still re-queues (#446).
    expect(changed).toEqual([`1-${TEST_USER_ID}-aquifer-1-audio`]);
    const row = __getDownloadQueueRows()[0];
    expect(row.status).toBe('queued');
    expect(row.progress).toBe(0);
    expect(row.source_url).toBe('https://cdn.example/a_v2.mp3');
    expect(row.local_file_path).toBeNull();
  });

  it('re-queues a completed null-URL row when serialized_content changes (draft-text)', async () => {
    const resourceId = 'draft-text-9';
    const [id] = await enqueueDownloadItems([
      {
        id: resourceId,
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Draft chapter',
        label: 'Draft text',
        fileExt: 'json',
        serializedContent: JSON.stringify([{ id: 1, content: 'v1' }]),
      },
    ]);
    await markDownloadItemCompleted(id, 'file:///local/draft-text.json');

    const samePayload = await enqueueDownloadItems([
      {
        id: resourceId,
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Draft chapter',
        label: 'Draft text',
        fileExt: 'json',
        serializedContent: JSON.stringify([{ id: 1, content: 'v1' }]),
      },
    ]);
    expect(samePayload).toEqual([]);
    expect(__getDownloadQueueRows()[0].status).toBe('completed');
    expect(__getDownloadQueueRows()[0].serialized_content).toBe(
      JSON.stringify([{ id: 1, content: 'v1' }]),
    );

    const changed = await enqueueDownloadItems([
      {
        id: resourceId,
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Draft chapter',
        label: 'Draft text',
        fileExt: 'json',
        serializedContent: JSON.stringify([{ id: 1, content: 'v2' }]),
      },
    ]);
    expect(changed).toEqual([`1-${TEST_USER_ID}-${resourceId}`]);
    const row = __getDownloadQueueRows()[0];
    expect(row.status).toBe('queued');
    expect(row.progress).toBe(0);
    expect(row.source_url).toBeNull();
    expect(row.local_file_path).toBeNull();
    expect(row.serialized_content).toBe(
      JSON.stringify([{ id: 1, content: 'v2' }]),
    );
  });

  it('refreshes serialized_content on a failed null-URL row without waiting for delete', async () => {
    const resourceId = 'draft-text-9';
    const [id] = await enqueueDownloadItems([
      {
        id: resourceId,
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Draft chapter',
        label: 'Draft text',
        fileExt: 'json',
        serializedContent: JSON.stringify([{ id: 1, content: 'stale' }]),
      },
    ]);
    await markDownloadItemFailed(id);

    const refreshed = await enqueueDownloadItems([
      {
        id: resourceId,
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Draft chapter',
        label: 'Draft text',
        fileExt: 'json',
        serializedContent: JSON.stringify([{ id: 1, content: 'fresh' }]),
      },
    ]);
    expect(refreshed).toEqual([`1-${TEST_USER_ID}-${resourceId}`]);
    expect(__getDownloadQueueRows()[0].status).toBe('queued');
    expect(__getDownloadQueueRows()[0].serialized_content).toBe(
      JSON.stringify([{ id: 1, content: 'fresh' }]),
    );
  });

  it('enqueues items in tier order regardless of input array order', async () => {
    const ids = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 2,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Translation Notes — Text',
      },
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);

    expect(ids).toHaveLength(2);
    const stored = __getDownloadQueueRows().sort(
      (a, b) => a.queue_order - b.queue_order,
    );
    expect(stored[0].resource_name).toBe('Source Bible');
    expect(stored[0].tier).toBe(1);
    expect(stored[1].resource_name).toBe('Translation Notes');
    expect(stored[1].tier).toBe(2);
    expect(stored[0].status).toBe('queued');
    expect(stored[0].progress).toBe(0);
  });

  it('continues queue_order across multiple enqueue calls rather than restarting', async () => {
    await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);
    await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 2,
        kind: 'text',
        resourceName: 'Translation Words',
        label: 'Translation Words — Text',
      },
    ]);

    const stored = __getDownloadQueueRows().sort(
      (a, b) => a.queue_order - b.queue_order,
    );
    expect(stored[0].queue_order).toBeLessThan(stored[1].queue_order);
  });

  it('returns an empty array without touching the db when given no items', async () => {
    const ids = await enqueueDownloadItems([]);
    expect(ids).toEqual([]);
    expect(__getDownloadQueueRows()).toHaveLength(0);
  });

  it('updates progress and flips status to downloading', async () => {
    const [id] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);

    await markDownloadItemDownloading(id);
    await updateDownloadItemProgress(id, 0.42);

    const row = __getDownloadQueueRows().find(r => r.id === id);
    expect(row?.progress).toBe(0.42);
    expect(row?.status).toBe('downloading');
  });

  it('stores resource source metadata for the worker resolver', async () => {
    const [id] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
        sourceUrl: 'https://example.com/source.mp3',
        fileExt: 'mp3',
      },
    ]);

    const row = __getDownloadQueueRows().find(r => r.id === id);
    expect(row?.source_url).toBe('https://example.com/source.mp3');
    expect(row?.file_ext).toBe('mp3');
  });

  it('persists paused and cancelled state with resumable metadata', async () => {
    const [pausedId, cancelledId] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 2,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Translation Notes — Text',
      },
    ]);

    await markDownloadItemPaused(pausedId, '{"resumeData":"paused"}');
    await markDownloadItemCancelled(cancelledId, '{"resumeData":"cancelled"}');

    const rows = __getDownloadQueueRows();
    expect(rows.find(r => r.id === pausedId)?.status).toBe('paused');
    expect(rows.find(r => r.id === pausedId)?.resume_data).toBe(
      '{"resumeData":"paused"}',
    );
    expect(rows.find(r => r.id === cancelledId)?.status).toBe('cancelled');
    expect(rows.find(r => r.id === cancelledId)?.resume_data).toBe(
      '{"resumeData":"cancelled"}',
    );
  });

  it('cancelProjectDownloadTransfers marks downloading and paused rows cancelled', async () => {
    const [downloadingId, pausedId, otherAccountId, queuedId] =
      await enqueueDownloadItems([
        {
          projectId: 7,
          userId: TEST_USER_ID,
          tier: 1,
          kind: 'text',
          resourceName: 'Source Bible',
          label: 'Text',
        },
        {
          projectId: 7,
          userId: TEST_USER_ID,
          tier: 1,
          kind: 'audio',
          resourceName: 'Source Bible',
          label: 'Audio',
        },
        {
          projectId: 7,
          userId: TEST_USER_ID,
          tier: 2,
          kind: 'text',
          resourceName: 'Translation Words',
          label: 'Words Text',
        },
        {
          projectId: 7,
          userId: TEST_USER_ID + 1,
          tier: 1,
          kind: 'audio',
          resourceName: 'Source Bible',
          label: 'Other account audio',
        },
      ]);

    await markDownloadItemDownloading(downloadingId);
    await markDownloadItemPaused(pausedId, '{"resumeData":"paused"}');

    await markDownloadItemPaused(otherAccountId, 'keep');
    await cancelProjectDownloadTransfers(7, TEST_USER_ID);

    const rows = __getDownloadQueueRows();
    expect(rows.find(r => r.id === downloadingId)?.status).toBe('cancelled');
    expect(rows.find(r => r.id === pausedId)?.status).toBe('cancelled');
    expect(rows.find(r => r.id === queuedId)?.status).toBe('queued');
    expect(rows.find(r => r.id === otherAccountId)).toMatchObject({
      status: 'paused',
      resume_data: 'keep',
    });
  });

  it('returns resumable queue items in queue order', async () => {
    const [id1, id2] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 2,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Translation Notes — Text',
      },
    ]);
    await markDownloadItemPaused(id1, '{"resumeData":"paused"}');
    await markDownloadItemCancelled(id2, '{"resumeData":"cancelled"}');

    const withoutCancelled = await getResumableDownloadItems(TEST_USER_ID);
    const withCancelled = await getResumableDownloadItems(TEST_USER_ID, true);

    expect(withoutCancelled.map(item => item.id)).toEqual([id1]);
    expect(withCancelled.map(item => item.id)).toEqual([id1, id2]);
    expect(withCancelled[0].resumeData).toBe('{"resumeData":"paused"}');
  });

  describe('account scoping (#1048)', () => {
    const OTHER_USER_ID = 8;
    const seedTwoAccounts = async () => {
      const [mine] = await enqueueDownloadItems([
        {
          id: 'res-a',
          projectId: 1,
          userId: TEST_USER_ID,
          tier: 1,
          kind: 'audio',
          resourceName: 'Source Bible',
          label: 'Mine — Audio',
        },
      ]);
      const [theirs] = await enqueueDownloadItems([
        {
          id: 'res-a',
          projectId: 1,
          userId: OTHER_USER_ID,
          tier: 1,
          kind: 'audio',
          resourceName: 'Source Bible',
          label: 'Theirs — Audio',
        },
      ]);
      return { mine, theirs };
    };

    it('getResumableDownloadItems only returns the requested account rows', async () => {
      const { mine, theirs } = await seedTwoAccounts();
      await markDownloadItemPaused(theirs, '{"resumeData":"theirs"}');

      const forMe = await getResumableDownloadItems(TEST_USER_ID, true);
      const forThem = await getResumableDownloadItems(OTHER_USER_ID, true);

      expect(forMe.map(item => item.id)).toEqual([mine]);
      expect(forMe.every(item => item.label === 'Mine — Audio')).toBe(true);
      expect(forThem.map(item => item.id)).toEqual([theirs]);
      expect(forThem[0].resumeData).toBe('{"resumeData":"theirs"}');
    });

    it('getDownloadQueueSnapshot scopes items, counts and labels to one account', async () => {
      const { mine, theirs } = await seedTwoAccounts();
      await markDownloadItemCompleted(theirs, 'file:///theirs.mp3');

      const mineSnapshot = await getDownloadQueueSnapshot(TEST_USER_ID);
      const theirSnapshot = await getDownloadQueueSnapshot(OTHER_USER_ID);

      expect(mineSnapshot.items.map(item => item.id)).toEqual([mine]);
      expect(mineSnapshot.items[0].label).toBe('Mine — Audio');
      expect(mineSnapshot.totalCount).toBe(1);
      expect(mineSnapshot.completedCount).toBe(0);
      expect(theirSnapshot.items).toEqual([]);
      expect(theirSnapshot.totalCount).toBe(1);
      expect(theirSnapshot.completedCount).toBe(1);
    });

    it('returns nothing for an account with no rows', async () => {
      await seedTwoAccounts();

      expect(await getResumableDownloadItems(999, true)).toEqual([]);
      expect((await getDownloadQueueSnapshot(999)).totalCount).toBe(0);
    });
  });

  it('marks an item completed, sets progress to 1, and stores the file path', async () => {
    const [id] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);

    await markDownloadItemCompleted(id, 'file:///downloads/1/x.mp3', 12345);

    const row = __getDownloadQueueRows().find(r => r.id === id);
    expect(row?.status).toBe('completed');
    expect(row?.progress).toBe(1);
    expect(row?.local_file_path).toBe('file:///downloads/1/x.mp3');
    expect(row?.bytes_total).toBe(12345);
  });

  it('marks an item failed without altering progress', async () => {
    const [id] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);
    await markDownloadItemDownloading(id);
    await updateDownloadItemProgress(id, 0.5);

    await markDownloadItemFailed(id);

    const row = __getDownloadQueueRows().find(r => r.id === id);
    expect(row?.status).toBe('failed');
    expect(row?.progress).toBe(0.5);
  });

  it('deletes a queue row', async () => {
    const [id] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);

    await deleteDownloadItem(id);

    expect(__getDownloadQueueRows()).toHaveLength(0);
  });

  it('snapshot excludes completed items but counts them toward completedCount/totalCount', async () => {
    const [id1, id2] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 2,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Translation Notes — Text',
      },
    ]);
    await markDownloadItemCompleted(id1, 'file:///a.mp3');
    await markDownloadItemDownloading(id2);
    await updateDownloadItemProgress(id2, 0.3);

    const snapshot = await getDownloadQueueSnapshot(TEST_USER_ID);

    expect(snapshot.totalCount).toBe(2);
    expect(snapshot.completedCount).toBe(1);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0].id).toBe(id2);
    expect(snapshot.items[0].status).toBe('downloading');
    expect(snapshot.primaryProjectId).toBe(1);
  });

  it('snapshot excludes cancelled items from active rows and aggregate counts', async () => {
    const [activeId, cancelledId] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 2,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Translation Notes — Text',
      },
    ]);
    await markDownloadItemDownloading(activeId);
    await updateDownloadItemProgress(activeId, 0.4);
    await markDownloadItemCancelled(cancelledId);

    const snapshot = await getDownloadQueueSnapshot(TEST_USER_ID);

    expect(snapshot.items.map(item => item.id)).toEqual([activeId]);
    expect(snapshot.totalCount).toBe(1);
    expect(snapshot.completedCount).toBe(0);
    expect(snapshot.aggregateProgress).toBeCloseTo(0.4, 5);
  });

  it('snapshot with only cancelled rows looks empty for active downloads', async () => {
    const [id] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);
    await markDownloadItemCancelled(id);

    const snapshot = await getDownloadQueueSnapshot(TEST_USER_ID);

    expect(snapshot.items).toEqual([]);
    expect(snapshot.totalCount).toBe(0);
    expect(snapshot.completedCount).toBe(0);
    expect(snapshot.aggregateProgress).toBe(0);
  });

  it('does not apply a stale progress update after the item is paused', async () => {
    const [id] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);
    await markDownloadItemDownloading(id);
    await markDownloadItemPaused(id, 'resume-token');

    await updateDownloadItemProgress(id, 0.9);

    const row = __getDownloadQueueRows().find(r => r.id === id);
    expect(row?.progress).toBe(0);
  });

  it('does not apply a stale progress update after the item is cancelled', async () => {
    const [id] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);
    await markDownloadItemDownloading(id);
    await markDownloadItemCancelled(id, 'resume-token');

    await updateDownloadItemProgress(id, 0.9);

    const row = __getDownloadQueueRows().find(r => r.id === id);
    expect(row?.progress).toBe(0);
  });

  it('allows progress to apply again once a failed item is explicitly reactivated for retry', async () => {
    const [id] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);
    await markDownloadItemFailed(id);
    await updateDownloadItemProgress(id, 0.5); // should be ignored — still 'failed'
    const failedRow = __getDownloadQueueRows().find(r => r.id === id);

    expect(failedRow?.status).toBe('failed');
    expect(failedRow?.progress).toBe(0);

    await markDownloadItemDownloading(id);
    await updateDownloadItemProgress(id, 0.5); // now applies

    const row = __getDownloadQueueRows().find(r => r.id === id);
    expect(row?.status).toBe('downloading');
    expect(row?.progress).toBe(0.5);
  });

  it('snapshot aggregateProgress reflects completed + in-progress fractional credit', async () => {
    const [id1, id2] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 2,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Translation Notes — Text',
      },
    ]);
    await markDownloadItemCompleted(id1, 'file:///a.mp3');
    await markDownloadItemDownloading(id2);
    await updateDownloadItemProgress(id2, 0.5);

    const snapshot = await getDownloadQueueSnapshot(TEST_USER_ID);

    // 1 completed (full credit) + 1 at 0.5 progress, across 2 total items.
    expect(snapshot.aggregateProgress).toBeCloseTo(0.75, 5);
  });

  it('snapshot returns zeroed defaults for an empty queue', async () => {
    const snapshot = await getDownloadQueueSnapshot(TEST_USER_ID);

    expect(snapshot.items).toEqual([]);
    expect(snapshot.totalCount).toBe(0);
    expect(snapshot.completedCount).toBe(0);
    expect(snapshot.aggregateProgress).toBe(0);
    expect(snapshot.primaryProjectId).toBeUndefined();
  });

  it('getDownloadedResourcesByProject only returns completed items for that project', async () => {
    const [id1] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);
    const [id2] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 2,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Translation Notes — Text',
      },
    ]);
    const [id3] = await enqueueDownloadItems([
      {
        projectId: 2,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);

    await markDownloadItemCompleted(id1, 'file:///p1-a.mp3');
    // id2 left queued/incomplete for project 1.
    await markDownloadItemCompleted(id3, 'file:///p2-a.mp3');

    const project1Downloaded = await getDownloadedResourcesByProject(
      1,
      TEST_USER_ID,
    );

    expect(project1Downloaded).toHaveLength(1);
    expect(project1Downloaded[0].id).toBe(id1);
    expect(project1Downloaded.some(r => r.id === id2)).toBe(false);
    expect(project1Downloaded.some(r => r.id === id3)).toBe(false);
  });

  it('getDownloadedResourcesByProject excludes completed rows owned by another user', async () => {
    const OTHER_USER_ID = 99;

    const [ownedId] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);
    const [otherUserId] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: OTHER_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Translation Notes — Text',
      },
    ]);

    await markDownloadItemCompleted(ownedId, 'file:///owned.mp3');
    await markDownloadItemCompleted(otherUserId, 'file:///other.mp3');

    const projectDownloaded = await getDownloadedResourcesByProject(
      1,
      TEST_USER_ID,
    );

    expect(projectDownloaded).toHaveLength(1);
    expect(projectDownloaded[0].id).toBe(ownedId);
  });

  it('allows two users to enqueue the same active resource for the same project', async () => {
    const OTHER_USER_ID = 99;

    const [userOneId] = await enqueueDownloadItems([
      {
        id: 'user-7-source-bible-text',
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Source Bible',
        label: 'Source Bible — Text',
      },
    ]);
    const [userTwoId] = await enqueueDownloadItems([
      {
        id: 'user-99-source-bible-text',
        projectId: 1,
        userId: OTHER_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Source Bible',
        label: 'Source Bible — Text',
      },
    ]);

    expect(userOneId).toBe('1-7-user-7-source-bible-text');
    expect(userTwoId).toBe('1-99-user-99-source-bible-text');
    expect(__getDownloadQueueRows()).toHaveLength(2);
  });

  it('groups completed inventory by project with byte totals', async () => {
    const [id1] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);
    const [id2] = await enqueueDownloadItems([
      {
        projectId: 2,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Translation Notes — Text',
      },
    ]);

    await markDownloadItemCompleted(id1, 'file:///p1-a.mp3', 100);
    await markDownloadItemCompleted(id2, 'file:///p2-a.txt', 250);

    const inventory = await getDownloadedResourcesInventory(TEST_USER_ID);

    expect(inventory).toEqual([
      expect.objectContaining({
        projectId: 1,
        totalBytes: 100,
        resources: [expect.objectContaining({ id: id1 })],
      }),
      expect.objectContaining({
        projectId: 2,
        totalBytes: 250,
        resources: [expect.objectContaining({ id: id2 })],
      }),
    ]);
  });

  it('getDownloadedResourcesInventory excludes completed rows owned by another user', async () => {
    const OTHER_USER_ID = 99;

    const [ownedId] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);
    const [otherUserId] = await enqueueDownloadItems([
      {
        projectId: 2,
        userId: OTHER_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Translation Notes — Text',
      },
    ]);

    await markDownloadItemCompleted(ownedId, 'file:///owned.mp3', 100);
    await markDownloadItemCompleted(otherUserId, 'file:///other.mp3', 250);

    const inventory = await getDownloadedResourcesInventory(TEST_USER_ID);

    expect(inventory).toHaveLength(1);
    expect(inventory[0]).toEqual(
      expect.objectContaining({
        projectId: 1,
        totalBytes: 100,
        resources: [expect.objectContaining({ id: ownedId })],
      }),
    );
  });

  it('does not revive a completed item if a stale progress update arrives late', async () => {
    const [id] = await enqueueDownloadItems([
      {
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible',
        label: 'Source Bible — Audio',
      },
    ]);

    await markDownloadItemCompleted(id, 'file:///a.mp3');
    await updateDownloadItemProgress(id, 0.95);

    const row = __getDownloadQueueRows().find(r => r.id === id);
    expect(row?.status).toBe('completed');
    expect(row?.progress).toBe(1);
  });

  it('lists rows by resource_id prefix for draft chapter downloads', async () => {
    await enqueueDownloadItems([
      {
        id: 'draft-audio-9-3401',
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Draft Chapter',
        label: 'Draft audio',
      },
      {
        id: 'draft-text-9',
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'text',
        resourceName: 'Draft Chapter',
        label: 'Draft text',
      },
      {
        id: 'source-bible-audio-MRK-1',
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Source Bible Audio',
        label: 'Audio',
      },
    ]);

    const draftRows = await getDownloadQueueItemsByResourcePrefix(
      1,
      TEST_USER_ID,
      'draft-',
    );
    expect(draftRows.map(r => r.resourceId).sort()).toEqual([
      'draft-audio-9-3401',
      'draft-text-9',
    ]);
  });

  it('requeues failed items without clearing resume_data', async () => {
    const [id] = await enqueueDownloadItems([
      {
        id: 'draft-audio-9-3401',
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Draft Chapter',
        label: 'Draft audio',
      },
    ]);
    await markDownloadItemDownloading(id);
    await markDownloadItemPaused(id, '{"resumeData":"partial"}');
    await markDownloadItemFailed(id);

    await requeueDownloadItems([id]);
    const row = __getDownloadQueueRows().find(r => r.id === id);
    expect(row?.status).toBe('queued');
    expect(row?.resume_data).toBe('{"resumeData":"partial"}');
  });

  it('clearDownloadItemResumeState skips cancelled rows by default and resets them when includeCancelled is true', async () => {
    const [cancelledId, completedId] = await enqueueDownloadItems([
      {
        id: 'clean-reset-cancelled',
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Draft Chapter',
        label: 'Draft audio',
      },
      {
        id: 'clean-reset-completed',
        projectId: 1,
        userId: TEST_USER_ID,
        tier: 1,
        kind: 'audio',
        resourceName: 'Draft Chapter',
        label: 'Draft audio 2',
      },
    ]);
    await markDownloadItemDownloading(cancelledId);
    await updateDownloadItemProgress(cancelledId, 0.5);
    await markDownloadItemCancelled(cancelledId, '{"resumeData":"stale"}');
    await markDownloadItemCompleted(completedId, 'file:///docs/done.mp3', 10);

    await expect(clearDownloadItemResumeState(cancelledId)).resolves.toBe(
      false,
    );
    expect(
      __getDownloadQueueRows().find(r => r.id === cancelledId),
    ).toMatchObject({
      status: 'cancelled',
      progress: 0.5,
      resume_data: '{"resumeData":"stale"}',
    });

    await expect(
      clearDownloadItemResumeState(cancelledId, { includeCancelled: true }),
    ).resolves.toBe(true);
    expect(
      __getDownloadQueueRows().find(r => r.id === cancelledId),
    ).toMatchObject({
      status: 'queued',
      progress: 0,
      resume_data: null,
    });

    await expect(clearDownloadItemResumeState(completedId)).resolves.toBe(
      false,
    );
    expect(
      __getDownloadQueueRows().find(r => r.id === completedId)?.status,
    ).toBe('completed');

    await expect(
      clearDownloadItemResumeState(completedId, { includeCancelled: true }),
    ).resolves.toBe(false);
    expect(
      __getDownloadQueueRows().find(r => r.id === completedId)?.status,
    ).toBe('completed');
  });

  it('markDownloadItemPaused reports true only when an active row is updated and returns false for cancelled, failed, and completed rows', async () => {
    const [activeId, cancelledId, failedId, completedId] =
      await enqueueDownloadItems([
        {
          id: 'pause-active',
          projectId: 1,
          userId: TEST_USER_ID,
          tier: 1,
          kind: 'audio',
          resourceName: 'Draft Chapter',
          label: 'Active',
        },
        {
          id: 'pause-cancelled',
          projectId: 1,
          userId: TEST_USER_ID,
          tier: 1,
          kind: 'audio',
          resourceName: 'Draft Chapter',
          label: 'Cancelled',
        },
        {
          id: 'pause-failed',
          projectId: 1,
          userId: TEST_USER_ID,
          tier: 1,
          kind: 'audio',
          resourceName: 'Draft Chapter',
          label: 'Failed',
        },
        {
          id: 'pause-completed',
          projectId: 1,
          userId: TEST_USER_ID,
          tier: 1,
          kind: 'audio',
          resourceName: 'Draft Chapter',
          label: 'Completed',
        },
      ]);

    await markDownloadItemDownloading(activeId);
    await markDownloadItemCancelled(cancelledId, '{"resumeData":"stale"}');
    await markDownloadItemFailed(failedId);
    await markDownloadItemCompleted(completedId, 'file:///docs/done.mp3', 10);

    await expect(
      markDownloadItemPaused(activeId, '{"resumeData":"fresh"}'),
    ).resolves.toBe(true);
    expect(__getDownloadQueueRows().find(r => r.id === activeId)).toMatchObject(
      {
        status: 'paused',
        resume_data: '{"resumeData":"fresh"}',
      },
    );

    await expect(
      markDownloadItemPaused(cancelledId, '{"resumeData":"late"}'),
    ).resolves.toBe(false);
    expect(
      __getDownloadQueueRows().find(r => r.id === cancelledId),
    ).toMatchObject({
      status: 'cancelled',
      resume_data: '{"resumeData":"stale"}',
    });

    await expect(
      markDownloadItemPaused(failedId, '{"resumeData":"late"}'),
    ).resolves.toBe(false);
    expect(__getDownloadQueueRows().find(r => r.id === failedId)?.status).toBe(
      'failed',
    );

    await expect(
      markDownloadItemPaused(completedId, '{"resumeData":"late"}'),
    ).resolves.toBe(false);
    expect(
      __getDownloadQueueRows().find(r => r.id === completedId)?.status,
    ).toBe('completed');
  });

  it('maps Reference Images as kind image and surfaces imagesMaps after complete (#417)', async () => {
    const member: PrepareOfflineResourceManifestItem = {
      id: 'ref-img-gen-1',
      tier: 3,
      kind: 'image',
      resourceName: 'Reference Images',
      label: 'Genesis 1',
      required: false,
      removable: true,
      bytesTotal: 40,
      sourceUrl: 'https://cdn.example/gen1.png',
      fileExt: 'png',
      languageCode: 'eng',
    };
    const item: PrepareOfflineResourceItem = {
      id: 'ref-images',
      tier: 3,
      kind: 'image',
      groupName: 'Reference Images',
      label: 'Reference Images',
      bytes: 40,
      status: 'selected',
      manifestMembers: [member],
      required: false,
      removable: true,
    };

    const inputs = prepareOfflineItemToEnqueueInputs(item, 1, TEST_USER_ID);
    expect(inputs[0]?.kind).toBe('image');
    expect(inputs[0]?.resourceName).toBe('Reference Images');

    const [id] = await enqueueDownloadItems(inputs);
    await markDownloadItemCompleted(id, 'file:///docs/gen1.png', 40);

    await expect(
      getDownloadedResourceSections(1, TEST_USER_ID),
    ).resolves.toContain('imagesMaps');
  });
});
