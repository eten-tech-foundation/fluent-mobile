import type { DownloadQueueItem } from '../types/download/types';
import { emitDownloadQueueChanged } from '../utils/downloadQueueEvents';
import { logger } from '../utils/logger';
import { getSharedDownloadQueueWorker } from './downloadQueueWorkerSingleton';
import { getActiveUserId } from './storage';

const log = logger.create('downloadQueueAccount');

/**
 * Numeric id of the active account for download-queue scoping (#1048), or
 * `null` when nobody is signed in (or the stored id is not a positive number).
 */
export function getActiveDownloadUserId(): number | null {
  const userId = Number(getActiveUserId());
  return Number.isFinite(userId) && userId > 0 ? userId : null;
}

/**
 * Fail-closed admission for worker batches (#1048): only the active account's
 * rows may run. When nobody is signed in, account-owned rows are dropped and
 * unscoped rows (legacy / unit fixtures) may still proceed.
 */
export function filterDownloadItemsForActiveAccount(
  items: DownloadQueueItem[],
): DownloadQueueItem[] {
  const activeUserId = getActiveDownloadUserId();
  if (activeUserId === null) {
    return items.filter(item => typeof item.userId !== 'number');
  }
  return items.filter(item => item.userId === activeUserId);
}

let pendingSuspend: Promise<void> | null = null;

/**
 * Account switch / sign-out (#1048): pause the previous account's in-flight
 * download (resume data and progress stay in `download_queue`) and return the
 * shared worker to idle so the next account's queue can start. Nothing is
 * cancelled or deleted, so the previous account resumes where it left off
 * when it becomes active again.
 */
export function suspendDownloadQueueForAccountSwitch(): Promise<void> {
  const run = (async () => {
    try {
      await getSharedDownloadQueueWorker().suspendForAccountSwitch();
    } catch (error) {
      log.error('Failed to suspend download queue on account switch', {
        error,
      });
    } finally {
      // Mounted queue consumers re-read for the new active account.
      emitDownloadQueueChanged();
    }
  })();
  const tracked = run.finally(() => {
    if (pendingSuspend === tracked) {
      pendingSuspend = null;
    }
  });
  pendingSuspend = tracked;
  return tracked;
}

/** Resolves once any in-flight account-switch suspension has settled. */
export async function waitForDownloadQueueSuspend(): Promise<void> {
  await pendingSuspend;
}
