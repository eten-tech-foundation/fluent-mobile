import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  getDownloadedResourcesByProject,
  getResumableDownloadItems,
  cancelProjectDownloadTransfers,
} from '../db/repository';
import { useDownloadQueue } from './useDownloadQueue';
import { enqueuePrepareOfflineDownload } from '../services/prepareOfflineDownload';
import { getPrepareOfflineDownloadStarted } from '../services/storage';
import {
  PrepareOfflineCatalog,
  PrepareOfflineResourceItem,
} from '../types/prepareOffline/types';
import type { DownloadQueueItem } from '../types/download/types';
import type { WorkerSessionState } from '../services/downloadQueueWorker';
import { mergeQueueIntoPrepareOfflineCatalog } from '../utils/mergeQueueIntoPrepareOfflineCatalog';
import {
  computeRemainingBytes,
  hasPendingDownloadWork,
  sortItemsForPrepareOfflineDownload,
} from '../utils/prepareOfflineCatalog';
import {
  hydratePrepareOfflineTextContent,
  persistSourceAudioMetaForManifestContexts,
} from '../services/prepareOfflineResources';
import type { PrepareOfflineManifestContext } from '../utils/buildManifestContexts';
import { syncBibleTextsForChapters } from '../services/sync';
import {
  formatDownloadButtonLabel,
  summarizeDownloadSizes,
} from '../utils/prepareOfflineSizeSemantics';
import { logger } from '../utils/logger';
import {
  isTransportBlockedForTransfer,
  type TransportGate,
} from '../utils/transportPolicy';
import { useConnectivity } from './useConnectivity';
import { usePreferences } from './usePreferences';
import {
  TRANSFER_OFFLINE_MESSAGE,
  TRANSFER_WAITING_WIFI_MESSAGE,
} from '../constants/messages';

const log = logger.create('usePrepareOfflineDownload');

export type PrepareOfflineDownloadSession =
  | 'idle'
  | 'downloading'
  | 'paused'
  | 'complete';

type PendingSessionAction = 'pause' | 'resume' | 'cancel';

function messageForTransferGate(gate: TransportGate): string {
  return gate === 'offline'
    ? TRANSFER_OFFLINE_MESSAGE
    : TRANSFER_WAITING_WIFI_MESSAGE;
}

export interface UsePrepareOfflineDownloadInput {
  projectId: number | null;
  userId: number | null;
  catalog: PrepareOfflineCatalog;
  selectedItems: PrepareOfflineResourceItem[];
  canDownload: boolean;
  bibleTextChapters: Array<{
    bibleId: number;
    bookId: number;
    chapterNumber: number;
  }>;
  manifestContexts: PrepareOfflineManifestContext[];
}

function deriveSession(
  workerState: WorkerSessionState,
  projectId: number | null,
  queueItems: { projectId?: number; status: string }[],
  sessionStarted: boolean,
  selectedComplete: boolean,
  forceIdle: boolean,
): PrepareOfflineDownloadSession {
  if (forceIdle) {
    return 'idle';
  }

  if (projectId === null) {
    return 'idle';
  }

  const projectItems = queueItems.filter(item => item.projectId === projectId);

  if (sessionStarted && selectedComplete) {
    return 'complete';
  }

  const projectHasPaused = projectItems.some(item => item.status === 'paused');
  const projectHasDownloading = projectItems.some(
    item => item.status === 'downloading',
  );
  const projectHasActiveWork = projectItems.some(item =>
    ['downloading', 'paused', 'queued'].includes(item.status),
  );

  if (projectHasPaused) {
    return 'paused';
  }

  if (workerState === 'paused' && projectHasActiveWork) {
    return 'paused';
  }

  if (
    projectHasDownloading ||
    (workerState === 'downloading' && projectHasActiveWork)
  ) {
    return 'downloading';
  }

  return 'idle';
}

export function usePrepareOfflineDownload({
  bibleTextChapters,
  manifestContexts,
  projectId,
  userId,
  catalog,
  selectedItems,
  canDownload,
}: UsePrepareOfflineDownloadInput) {
  const {
    snapshot,
    start,
    pause,
    resume,
    cancel,
    refresh,
    workerSessionState,
    isUserPausedItem,
  } = useDownloadQueue();
  const { isLinkOnline, isWifi, connectionType, transferConnectivityPending } =
    useConnectivity();
  const { uploadOverCellular } = usePreferences();
  const transferInput = {
    isOnline: isLinkOnline,
    isWifi,
    connectionType,
    uploadOverCellular,
  };
  const transportBlocked =
    transferConnectivityPending || isTransportBlockedForTransfer(transferInput);
  const transportBlockedMessage = transferConnectivityPending
    ? undefined
    : transportBlocked
    ? !isLinkOnline
      ? TRANSFER_OFFLINE_MESSAGE
      : TRANSFER_WAITING_WIFI_MESSAGE
    : undefined;

  const [downloadTransportError, setDownloadTransportError] = useState<
    string | null
  >(null);
  // Retryable prepare failures (sync / hydrate / enqueue). Shown in the footer
  // but must not disable Download — unlike real transport-gate errors (#579).
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [downloadKickoff, setDownloadKickoff] = useState(false);
  const [sessionStarted, setSessionStarted] = useState(false);
  const [forceIdle, setForceIdle] = useState(false);
  const [completedQueueItems, setCompletedQueueItems] = useState<
    DownloadQueueItem[]
  >([]);
  const sessionKeyRef = useRef<string | null>(null);
  const sessionGenerationRef = useRef(0);
  const userCancelledRef = useRef(false);
  const sessionActionInFlightRef = useRef(false);
  const downloadInFlightRef = useRef(false);
  const pendingSessionActionRef = useRef<PendingSessionAction | null>(null);

  const sessionKey =
    projectId !== null ? `${projectId}:${userId ?? 'none'}` : null;

  const [inventoryRefreshGeneration, setInventoryRefreshGeneration] =
    useState(0);
  const previousSessionRef = useRef<PrepareOfflineDownloadSession>('idle');

  const releaseSessionAction = useCallback(() => {
    sessionActionInFlightRef.current = false;
    setBusy(false);
  }, []);

  const tryAcquireSessionAction = useCallback((): boolean => {
    if (sessionActionInFlightRef.current || busy) {
      return false;
    }
    sessionActionInFlightRef.current = true;
    setBusy(true);
    return true;
  }, [busy]);

  useLayoutEffect(() => {
    if (sessionKeyRef.current !== sessionKey) {
      sessionGenerationRef.current++;
      setBusy(false);
      setSessionStarted(false);
      setForceIdle(false);
      userCancelledRef.current = false;
      sessionActionInFlightRef.current = false;
      setInventoryRefreshGeneration(0);
      previousSessionRef.current = 'idle';
      setDownloadKickoff(false);
      downloadInFlightRef.current = false;
      pendingSessionActionRef.current = null;
      sessionKeyRef.current = sessionKey;
      setDownloadTransportError(null);
      setDownloadError(null);
    }
  }, [sessionKey]);

  useEffect(() => {
    setDownloadTransportError(null);
  }, [
    transferConnectivityPending,
    connectionType,
    isLinkOnline,
    isWifi,
    uploadOverCellular,
  ]);

  useEffect(() => {
    setDownloadError(null);
  }, [selectedItems]);

  useEffect(() => {
    if (projectId === null || userId === null) {
      setCompletedQueueItems([]);
      return;
    }

    let cancelled = false;
    getDownloadedResourcesByProject(projectId, userId)
      .then(items => {
        if (!cancelled) {
          setCompletedQueueItems(items);
        }
      })
      .catch(error => {
        log.error('Failed to load downloaded resources', { error, projectId });
      });

    return () => {
      cancelled = true;
    };
  }, [projectId, snapshot, userId]);

  const detachedPause = useMemo(
    () =>
      projectId !== null &&
      userId !== null &&
      snapshot.items.some(
        item =>
          item.projectId === projectId &&
          item.userId === userId &&
          isUserPausedItem(item),
      )
        ? { projectId, userId }
        : undefined,
    [isUserPausedItem, projectId, snapshot.items, userId],
  );

  // The worker is idle after switching away. Its account-scoped manual
  // pause marks still apply to queued rows, including between native items.
  const visibleQueueItems = useMemo(
    () =>
      snapshot.items.map(item =>
        item.userId === userId &&
        item.projectId === projectId &&
        (item.status === 'queued' || item.status === 'downloading') &&
        isUserPausedItem(item)
          ? { ...item, status: 'paused' as const }
          : item,
      ),
    [isUserPausedItem, projectId, snapshot.items, userId],
  );
  const allQueueItems = useMemo(
    () => [...visibleQueueItems, ...completedQueueItems],
    [visibleQueueItems, completedQueueItems],
  );

  const catalogWithProgress = useMemo(
    () =>
      mergeQueueIntoPrepareOfflineCatalog(
        catalog,
        allQueueItems,
        projectId,
        userId,
      ),
    [catalog, allQueueItems, projectId, userId],
  );

  const mergedSelectedItems = useMemo(
    () =>
      selectedItems.map(item => {
        const merged = catalogWithProgress.items.find(
          entry => entry.id === item.id,
        );
        return merged ?? item;
      }),
    [catalogWithProgress.items, selectedItems],
  );

  const selectedComplete = useMemo(
    () =>
      mergedSelectedItems.length > 0 &&
      mergedSelectedItems.every(item => item.status === 'completed'),
    [mergedSelectedItems],
  );

  useEffect(() => {
    if (projectId === null || userId === null) {
      return;
    }

    const projectItems = visibleQueueItems.filter(
      item =>
        item.projectId === projectId &&
        (item.userId === undefined || item.userId === userId),
    );

    const hasLiveTransfer = projectItems.some(
      item => item.status === 'downloading' || item.status === 'paused',
    );

    if (hasLiveTransfer) {
      setSessionStarted(true);
      if (!userCancelledRef.current) {
        setForceIdle(false);
      }
      return;
    }

    if (
      selectedComplete &&
      getPrepareOfflineDownloadStarted(String(userId), projectId)
    ) {
      setSessionStarted(true);
    }
  }, [projectId, userId, visibleQueueItems, selectedComplete]);

  const derivedSession = useMemo(
    () =>
      deriveSession(
        workerSessionState,
        projectId,
        visibleQueueItems.filter(
          item => item.userId === undefined || item.userId === userId,
        ),
        sessionStarted,
        selectedComplete,
        forceIdle,
      ),
    [
      workerSessionState,
      projectId,
      visibleQueueItems,
      userId,
      sessionStarted,
      selectedComplete,
      forceIdle,
    ],
  );

  const session = useMemo((): PrepareOfflineDownloadSession => {
    if (downloadKickoff) {
      return 'downloading';
    }
    return derivedSession;
  }, [downloadKickoff, derivedSession]);

  useEffect(() => {
    const previousSession = previousSessionRef.current;
    previousSessionRef.current = session;

    const wasTransferring =
      previousSession === 'downloading' || previousSession === 'paused';
    const downloadSettled =
      session === 'complete' || (wasTransferring && session === 'idle');

    if (downloadSettled && previousSession !== session) {
      setInventoryRefreshGeneration(generation => generation + 1);
    }
  }, [session]);

  const inventoryRefreshSignal = String(inventoryRefreshGeneration);

  const pendingBytes = useMemo(
    () => computeRemainingBytes(mergedSelectedItems),
    [mergedSelectedItems],
  );

  // Footer Total and idle CTA both derive from merged selected rows so queue
  // size recovery and selection stay consistent (#756).
  const selectedDownloadSummary = useMemo(
    () => summarizeDownloadSizes(mergedSelectedItems),
    [mergedSelectedItems],
  );

  const downloadButtonLabel = useMemo(() => {
    const pendingItems = mergedSelectedItems.filter(
      item => item.status !== 'completed',
    );
    const pendingSummary = summarizeDownloadSizes(pendingItems);
    if (pendingSummary.knownBytes > 0 || pendingSummary.hasUnknown) {
      return formatDownloadButtonLabel(pendingSummary);
    }

    return selectedDownloadSummary.knownBytes > 0 ||
      selectedDownloadSummary.hasUnknown
      ? 'All on device'
      : formatDownloadButtonLabel({ knownBytes: 0, hasUnknown: false });
  }, [mergedSelectedItems, selectedDownloadSummary]);

  const hasResumableQueueWork = useMemo(
    () =>
      projectId !== null &&
      snapshot.items.some(
        item =>
          item.projectId === projectId &&
          ['queued', 'cancelled', 'failed', 'paused'].includes(item.status),
      ),
    [projectId, snapshot.items],
  );

  // Leftover queue rows alone must not enable Download when there is nothing
  // selected to fetch (unassigned + 0 chapters → pendingBytes 0). Resume those
  // rows via pause/resume controls instead (#580 / #50 / #51).
  // Unknown-size rows still count as pending work even when known bytes are 0.
  const canDownloadNow =
    (pendingBytes > 0 || hasPendingDownloadWork(mergedSelectedItems)) &&
    (canDownload || hasResumableQueueWork);

  const handlePause = useCallback(async () => {
    if (downloadInFlightRef.current) {
      pendingSessionActionRef.current = 'pause';
      return;
    }

    if (!tryAcquireSessionAction()) {
      return;
    }
    try {
      log.info('Prepare offline download paused', { projectId });
      await pause();
    } finally {
      releaseSessionAction();
    }
  }, [pause, projectId, releaseSessionAction, tryAcquireSessionAction]);

  const handleResume = useCallback(async () => {
    if (downloadInFlightRef.current) {
      pendingSessionActionRef.current = 'resume';
      return;
    }

    if (transportBlocked) {
      log.info(
        'Prepare offline resume skipped until transport allows transfer',
      );
      return;
    }

    if (!tryAcquireSessionAction()) {
      return;
    }
    const generation = sessionGenerationRef.current;
    try {
      log.info('Prepare offline download resumed', { projectId });
      setForceIdle(false);
      const resumeResult = detachedPause
        ? await resume(detachedPause)
        : await resume();
      if (generation !== sessionGenerationRef.current) return;
      if (!resumeResult.ok && resumeResult.gate) {
        setDownloadTransportError(messageForTransferGate(resumeResult.gate));
      } else if (!resumeResult.ok && detachedPause) {
        setDownloadError('Could not resume the download. Try again.');
      } else {
        setDownloadError(null);
      }
    } finally {
      if (generation === sessionGenerationRef.current) releaseSessionAction();
    }
  }, [
    detachedPause,
    projectId,
    releaseSessionAction,
    resume,
    transportBlocked,
    tryAcquireSessionAction,
  ]);

  const handleCancel = useCallback(async () => {
    if (downloadInFlightRef.current) {
      pendingSessionActionRef.current = 'cancel';
      return;
    }

    if (!tryAcquireSessionAction()) {
      return;
    }
    const generation = sessionGenerationRef.current;
    const stillCurrent = () => generation === sessionGenerationRef.current;
    try {
      log.info('Prepare offline download cancelled', { projectId });
      const cancelled = detachedPause
        ? await cancel(detachedPause)
        : await cancel(undefined, async () => {
            // Before the worker is released: a draft download waiting on this
            // cancel must not start and then have its row cancelled here.
            if (stillCurrent() && projectId !== null && userId !== null) {
              await cancelProjectDownloadTransfers(projectId, userId);
            }
          });
      if (!cancelled || !stillCurrent()) return;
      await refresh();
      if (!stillCurrent()) return;
      userCancelledRef.current = true;
      setForceIdle(true);
    } finally {
      if (stillCurrent()) releaseSessionAction();
    }
  }, [
    cancel,
    detachedPause,
    projectId,
    refresh,
    releaseSessionAction,
    tryAcquireSessionAction,
    userId,
  ]);

  const flushPendingSessionAction = useCallback(async () => {
    const pending = pendingSessionActionRef.current;
    pendingSessionActionRef.current = null;
    if (!pending) {
      return;
    }

    if (pending === 'pause') {
      await handlePause();
      return;
    }

    if (pending === 'resume') {
      await handleResume();
      return;
    }

    await handleCancel();
  }, [handleCancel, handlePause, handleResume]);

  const handleDownload = useCallback(async () => {
    if (projectId === null || userId === null) {
      return;
    }

    if (transportBlocked) {
      log.info(
        'Prepare offline download skipped until transport allows transfer',
      );
      return;
    }

    if (downloadInFlightRef.current) {
      return;
    }

    if (!canDownloadNow || detachedPause) {
      return;
    }

    downloadInFlightRef.current = true;
    setDownloadKickoff(true);
    setDownloadTransportError(null);
    setDownloadError(null);
    try {
      try {
        await syncBibleTextsForChapters(bibleTextChapters);
      } catch (error) {
        log.error('Bible text sync failed during prepare offline', {
          error,
          projectId,
        });
        setDownloadError(
          'Could not prepare Bible text for offline. Try again.',
        );
        return; // the finally block still resets the kickoff state
      }
      let itemsToEnqueue = sortItemsForPrepareOfflineDownload(
        selectedItems,
        catalog.items,
      );
      try {
        itemsToEnqueue = await hydratePrepareOfflineTextContent(
          projectId,
          itemsToEnqueue,
          manifestContexts,
        );
      } catch (error) {
        log.error('Failed to load text content for download', {
          error,
          projectId,
        });
        setDownloadError(
          'Could not load resource content for download. Try again.',
        );
        return;
      }

      // Verse timestamps are only needed once the user downloads — persist
      // after hydration so catalog toggles do not fan out chapter-audio calls.
      // persistSourceAudioMetaForManifestContexts is best-effort internally;
      // still guard here so an unexpected throw cannot abort enqueue.
      try {
        await persistSourceAudioMetaForManifestContexts(
          projectId,
          manifestContexts,
        );
      } catch (error) {
        log.warn('source-audio meta persist unexpected failure', {
          error,
          projectId,
        });
      }

      setForceIdle(false);
      userCancelledRef.current = false;
      setSessionStarted(true);

      // Gate on canDownloadNow (real-queue-aware), not the raw canDownload
      // prop (mock-status-driven, never updated by cancel/download
      // activity) — otherwise newly selected resources after a cancel never
      // get written to download_queue and nothing new starts downloading.
      // Early return above already requires canDownloadNow.
      try {
        await enqueuePrepareOfflineDownload({
          userId,
          projectId,
          items: itemsToEnqueue,
        });
      } catch (error) {
        log.error('Failed to enqueue prepare offline download', {
          error,
          projectId,
        });
        setSessionStarted(false);
        setForceIdle(true);
        setDownloadError('Could not start the download. Try again.');
        return;
      }

      await refresh();

      const projectItems = (
        await getResumableDownloadItems(userId, true)
      ).filter(item => item.projectId === projectId);

      if (
        projectItems.length > 0 &&
        pendingSessionActionRef.current !== 'cancel' &&
        pendingSessionActionRef.current !== 'pause'
      ) {
        const startResult = await start(projectItems);
        if (!startResult.ok) {
          setSessionStarted(false);
          setForceIdle(true);
          if (startResult.gate) {
            if (projectId !== null && userId !== null) {
              await cancelProjectDownloadTransfers(projectId, userId);
            }
            setDownloadTransportError(messageForTransferGate(startResult.gate));
          } else {
            setDownloadError('Could not start the download. Try again.');
          }
          await refresh();
        }
      }
    } finally {
      downloadInFlightRef.current = false;
      setDownloadKickoff(false);
      await flushPendingSessionAction();
    }
  }, [
    bibleTextChapters,
    canDownloadNow,
    catalog.items,
    detachedPause,
    flushPendingSessionAction,
    manifestContexts,
    projectId,
    refresh,
    selectedItems,
    start,
    transportBlocked,
    userId,
  ]);

  return {
    session,
    busy,
    catalogWithProgress,
    downloadButtonLabel,
    totalBytes: selectedDownloadSummary.knownBytes,
    totalBytesIncomplete: selectedDownloadSummary.hasUnknown,
    canDownload: canDownloadNow && !transportBlocked,
    transportBlocked: transportBlocked || downloadTransportError !== null,
    transportBlockedMessage: downloadTransportError ?? transportBlockedMessage,
    downloadErrorMessage: downloadError ?? undefined,
    inventoryRefreshSignal,
    handleDownload,
    pause: handlePause,
    resume: handleResume,
    cancel: handleCancel,
  };
}
