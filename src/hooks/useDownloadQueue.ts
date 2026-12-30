import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DownloadQueueItem,
  DownloadQueueSnapshot,
} from '../types/download/types';
import {
  getDownloadQueueSnapshot,
  getResumableDownloadItems,
  markDownloadItemCancelled,
} from '../db/repository';
import type { WorkerSessionState } from '../services/downloadQueueWorker';
import { getActiveDownloadUserId } from '../services/downloadQueueAccount';
import { getSharedDownloadQueueWorker } from '../services/downloadQueueWorkerSingleton';
import { getTransferTransportSnapshot } from '../services/connectivity';
import { getUploadOverCellular } from '../services/userPreferences';
import { onDownloadQueueChanged } from '../utils/downloadQueueEvents';
import { logger } from '../utils/logger';
import {
  transferInputFromLinkSnapshot,
  transportAllowsTransfer,
  type TransportGate,
} from '../utils/transportPolicy';
import {
  getActiveUserGeneration,
  setPrepareOfflineDownloadStarted,
} from '../services/storage';

/** Statuses that keep the Downloads section / hasDownloads true. */
const ACTIVE_DOWNLOAD_STATUSES = new Set([
  'queued',
  'downloading',
  'paused',
  'failed',
]);

export type DownloadTransferResult =
  | { ok: true }
  | { ok: false; gate: TransportGate }
  | { ok: false; gate?: undefined };

type DetachedPauseScope = { projectId: number; userId: number };

const log = logger.create('useDownloadQueue');

/** Flip to `true` locally to preview #147 UI on Sync screen. Do not merge enabled. */
const DEV_PREVIEW_DOWNLOAD_QUEUE = false;

export const EMPTY_DOWNLOAD_SNAPSHOT: DownloadQueueSnapshot = {
  items: [],
  completedCount: 0,
  totalCount: 0,
  aggregateProgress: 0,
};

/**
 * Dev-only preview scenarios for device QA on the Sync screen's Downloads
 * section. Grouped under one Record so switching the active scenario is a
 * one-line key change below, and every scenario stays a genuine property
 * read (avoids unused-variable lint warnings on the ones not currently
 * selected).
 */
const DEV_PREVIEW_SCENARIOS: Record<string, DownloadQueueSnapshot> = {
  // Scenario 1 — design mockup: 81% on first item, rest queued.
  scenario1: {
    items: [
      {
        id: '1',
        tier: 1,
        label: 'Source Bible',
        progress: 0.81,
        status: 'downloading',
        projectId: 1,
      },
      {
        id: '2',
        tier: 1,
        label: 'Source Bible',
        progress: 0,
        status: 'queued',
        projectId: 1,
      },
      {
        id: '3',
        tier: 2,
        label: 'Translation Notes — Mark',
        progress: 0,
        status: 'queued',
      },
      {
        id: '4',
        tier: 2,
        label: 'Translation Words — Luke',
        progress: 0,
        status: 'queued',
      },
    ],
    completedCount: 0,
    totalCount: 4,
    aggregateProgress: 0.2,
    primaryProjectId: 1,
  },

  // Scenario 2 — mixed progress: 67%, 33%, 12%, 0% (+ 1 completed).
  scenario2: {
    items: [
      {
        id: '1',
        tier: 1,
        label: 'Source Bible',
        progress: 1,
        status: 'completed',
        projectId: 1,
      },
      {
        id: '2',
        tier: 1,
        label: 'Source Bible',
        progress: 0.67,
        status: 'downloading',
        projectId: 1,
      },
      {
        id: '3',
        tier: 2,
        label: 'Translation Notes — Mark',
        progress: 0.33,
        status: 'downloading',
      },
      {
        id: '4',
        tier: 2,
        label: 'Translation Words — Luke',
        progress: 0.12,
        status: 'downloading',
      },
      {
        id: '5',
        tier: 2,
        label: 'Matthew — Audio',
        progress: 0,
        status: 'queued',
      },
    ],
    completedCount: 1,
    totalCount: 5,
    aggregateProgress: 0.55,
    primaryProjectId: 1,
  },

  // Scenario 3 — nearly complete: first three 100%, last 85%.
  scenario3: {
    items: [
      {
        id: '1',
        tier: 1,
        label: 'Source Bible',
        progress: 1,
        status: 'downloading',
        projectId: 1,
      },
      {
        id: '2',
        tier: 1,
        label: 'Source Bible',
        progress: 1,
        status: 'downloading',
        projectId: 1,
      },
      {
        id: '3',
        tier: 2,
        label: 'Translation Notes — Mark',
        progress: 1,
        status: 'downloading',
      },
      {
        id: '4',
        tier: 2,
        label: 'Translation Words — Luke',
        progress: 0.85,
        status: 'downloading',
      },
    ],
    completedCount: 0,
    totalCount: 4,
    aggregateProgress: 0.96,
    primaryProjectId: 1,
  },

  // Scenario 4 — single item: verifies "1 item remaining" copy.
  scenario4: {
    items: [
      {
        id: '1',
        tier: 1,
        label: 'Source Bible',
        progress: 0.42,
        status: 'downloading',
        projectId: 1,
      },
    ],
    completedCount: 0,
    totalCount: 1,
    aggregateProgress: 0.42,
    primaryProjectId: 1,
  },
};

/** Swap active scenario for device QA by changing the selected key. */
export const DEV_PREVIEW_DOWNLOAD_SNAPSHOT = DEV_PREVIEW_SCENARIOS.scenario4;

function hasActiveDownloads(snapshot: DownloadQueueSnapshot): boolean {
  return snapshot.items.some(item => ACTIVE_DOWNLOAD_STATUSES.has(item.status));
}

export { getSharedDownloadQueueWorker } from '../services/downloadQueueWorkerSingleton';

export function useDownloadQueue() {
  // Process-wide singleton — getSharedDownloadQueueWorker() does not recreate
  // queue state per hook consumer.
  const worker = getSharedDownloadQueueWorker();
  const [snapshot, setSnapshot] = useState<DownloadQueueSnapshot>(
    EMPTY_DOWNLOAD_SNAPSHOT,
  );
  const [workerSessionState, setWorkerSessionState] =
    useState<WorkerSessionState>(() => worker.getState());
  const refreshGenerationRef = useRef(0);

  const refresh = useCallback(async () => {
    if (__DEV__ && DEV_PREVIEW_DOWNLOAD_QUEUE) {
      setSnapshot(DEV_PREVIEW_DOWNLOAD_SNAPSHOT);
      return;
    }
    const generation = ++refreshGenerationRef.current;
    // Rows are read for the active account only; nobody signed in shows none (#1048).
    const userId = getActiveDownloadUserId();
    if (userId === null) {
      setSnapshot(EMPTY_DOWNLOAD_SNAPSHOT);
      setWorkerSessionState(worker.getState());
      return;
    }
    try {
      const next = await getDownloadQueueSnapshot(userId);
      // Drop a read that raced an account switch so labels never leak across accounts.
      if (
        generation !== refreshGenerationRef.current ||
        getActiveDownloadUserId() !== userId
      ) {
        return;
      }
      setSnapshot(next);
      setWorkerSessionState(worker.getState());
    } catch (error) {
      if (generation !== refreshGenerationRef.current) {
        return;
      }
      log.error('Failed to load download queue snapshot', { error });
    }
  }, [worker]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // External enqueue / cancel / complete while this screen is mounted (idle
  // Sync must discover new work without remounting — #147).
  useEffect(() => {
    return onDownloadQueueChanged(() => {
      void refresh();
    });
  }, [refresh]);

  // Poll while the worker or queue reports an active transfer so progress and
  // footer controls update during long-running start() (not only after it returns).
  useEffect(() => {
    const shouldPoll =
      workerSessionState === 'downloading' ||
      workerSessionState === 'paused' ||
      snapshot.items.some(item => item.status === 'downloading');

    if (!shouldPoll) {
      return;
    }

    const intervalId = setInterval(() => {
      void refresh();
    }, 500);

    return () => clearInterval(intervalId);
  }, [snapshot, workerSessionState, refresh]);

  const start = useCallback(
    async (
      items: DownloadQueueItem[],
      canAdmit?: () => boolean,
    ): Promise<DownloadTransferResult> => {
      if (canAdmit && !canAdmit()) return { ok: false };
      const userId = getActiveDownloadUserId();
      const transportSnapshot = await getTransferTransportSnapshot();
      if (
        userId === null ||
        getActiveDownloadUserId() !== userId ||
        (canAdmit && !canAdmit())
      ) {
        return { ok: false };
      }
      const uploadOverCellular = getUploadOverCellular();
      const gate = transportAllowsTransfer(
        transferInputFromLinkSnapshot(transportSnapshot, uploadOverCellular),
      );
      if (gate !== 'ok') {
        log.info('Download start skipped until transport allows transfer', {
          gate,
          isLinkOnline: transportSnapshot.isLinkOnline,
          isWifi: transportSnapshot.isWifi,
          isCellular: transportSnapshot.isCellular,
          connectionType: transportSnapshot.connectionType,
        });
        await refresh();
        return { ok: false, gate };
      }

      const ownItems = items.filter(item => item.userId === userId);
      if (ownItems.length === 0) return { ok: false };

      // Wait only for admission, not queue completion. The worker checks
      // ownership again after any account-switch suspension.
      const admitted = await new Promise<boolean>(resolve => {
        const onAdmitted = (batch: readonly DownloadQueueItem[]) => {
          const projectIds = new Set(
            batch
              .map(item => item.projectId)
              .filter((id): id is number => id !== undefined),
          );
          for (const projectId of projectIds) {
            try {
              setPrepareOfflineDownloadStarted(String(userId), projectId);
            } catch (error) {
              log.error('Could not record download admission', {
                error,
                projectId,
              });
            }
          }
          resolve(true);
        };
        const work = canAdmit
          ? worker.start(ownItems, onAdmitted, canAdmit)
          : worker.start(ownItems, onAdmitted);
        void work
          .then(
            () => resolve(false),
            error => {
              log.error('Download worker start failed', { error });
              resolve(false);
            },
          )
          .finally(() => {
            void refresh();
          });
      });

      await refresh();
      return admitted && (!canAdmit || canAdmit())
        ? { ok: true }
        : { ok: false };
    },
    [refresh, worker],
  );

  const pause = useCallback(async () => {
    await worker.pause();
    await refresh();
  }, [refresh, worker]);

  const resume = useCallback(
    async (scope?: DetachedPauseScope): Promise<DownloadTransferResult> => {
      const userId = getActiveDownloadUserId();
      if (userId === null || (scope && scope.userId !== userId))
        return { ok: false };
      const generation = getActiveUserGeneration();
      const stillCurrent = () =>
        getActiveDownloadUserId() === userId &&
        getActiveUserGeneration() === generation;
      const transportSnapshot = await getTransferTransportSnapshot();
      if (!stillCurrent()) return { ok: false };

      const uploadOverCellular = getUploadOverCellular();
      const gate = transportAllowsTransfer(
        transferInputFromLinkSnapshot(transportSnapshot, uploadOverCellular),
      );
      if (gate !== 'ok') {
        log.info('Download resume skipped until transport allows transfer', {
          gate,
          isLinkOnline: transportSnapshot.isLinkOnline,
          isWifi: transportSnapshot.isWifi,
          isCellular: transportSnapshot.isCellular,
          connectionType: transportSnapshot.connectionType,
        });
        await refresh();
        return { ok: false, gate };
      }

      if (!scope && worker.getState() === 'paused') {
        void worker.resume().finally(() => {
          void refresh();
        });
        await refresh();
        return { ok: true };
      }

      const items = await getResumableDownloadItems(userId, true);
      // Account may have switched while the query was in flight — discard A's
      // rows rather than admitting them under B (#1048 / CodeRabbit Major).
      if (!stillCurrent()) {
        await refresh();
        return { ok: false };
      }
      const resumable = scope
        ? items.filter(
            item =>
              item.userId === scope.userId &&
              item.projectId === scope.projectId &&
              item.status !== 'cancelled' &&
              worker.isUserPausedItem(item.id),
          )
        : items;
      if (scope) return start(resumable, stillCurrent);

      void worker.start(resumable).finally(() => {
        void refresh();
      });
      await refresh();
      return { ok: true };
    },
    [refresh, start, worker],
  );

  const cancel = useCallback(
    async (
      scope?: DetachedPauseScope,
      /** Shared-worker cancel only: runs before waiting starts are released. */
      beforeRelease?: () => Promise<void>,
    ): Promise<boolean> => {
      const generation = getActiveUserGeneration();
      const userId = getActiveDownloadUserId();
      const stillCurrent = () =>
        getActiveDownloadUserId() === userId &&
        getActiveUserGeneration() === generation;
      if (!scope) {
        const cancelled = await worker.cancel(beforeRelease);
        await refresh();
        return cancelled && stillCurrent();
      }
      if (userId !== scope.userId) return false;
      if (!stillCurrent()) return false;

      // A detached pause no longer owns the shared worker. Cancel only the
      // paused rows from this project, not whatever the worker is doing now.
      const rows = await getResumableDownloadItems(scope.userId);
      if (!stillCurrent()) return false;
      let cancelled = false;
      for (const item of rows) {
        if (!stillCurrent()) return false;
        if (
          item.userId === scope.userId &&
          item.projectId === scope.projectId &&
          worker.isUserPausedItem(item.id)
        ) {
          await markDownloadItemCancelled(item.id);
          cancelled = true;
        }
      }
      await refresh();
      return cancelled && stillCurrent();
    },
    [refresh, worker],
  );

  const isUserPausedItem = useCallback(
    (item: DownloadQueueItem) =>
      typeof item.userId === 'number' &&
      getActiveDownloadUserId() === item.userId &&
      worker.isUserPausedItem(item.id),
    [worker],
  );

  const hasDownloads = hasActiveDownloads(snapshot);

  return {
    snapshot,
    hasDownloads,
    workerSessionState,
    isUserPausedItem,
    start,
    pause,
    resume,
    cancel,
    refresh,
  };
}
