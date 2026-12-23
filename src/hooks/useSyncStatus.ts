import { useEffect, useState } from 'react';
import { usePreferences } from './usePreferences';
import { useConnectivity } from './useConnectivity';
import { useLocalSyncHealth } from './useLocalSyncHealth';
import { usePendingUploads } from './usePendingUploads';
import { useReauthRequired } from './useReauthRequired';
import {
  onMetadataSyncStatusChanged,
  onSyncComplete,
} from '../services/syncEvents';
import { hasPersistedMetadataSyncErrors } from '../utils/metadataSyncErrors';
import { deriveSyncStatus, type SyncStatus } from '../utils/syncStatusState';
import { isEffectivelyOnlineForTransfer } from '../utils/transportPolicy';

const STATUSES_PENDING_COULD_OUTRANK: ReadonlySet<SyncStatus> = new Set([
  'online_synced',
  'online_needs_sync',
  'offline_synced',
]);

interface UseSyncStatusOptions {
  isSyncing: boolean;
  refreshKey?: number;
}

export function useSyncStatus({
  isSyncing,
  refreshKey = 0,
}: UseSyncStatusOptions) {
  const {
    isOnline,
    isLinkOnline,
    isWifi,
    connectionType,
    hasResolved,
    hasTransferResolved,
  } = useConnectivity();
  const { uploadOverCellular } = usePreferences();
  const {
    pendingCount,
    failedCount,
    failedErrorText,
    hasPendingUploads,
    hasFailedUploads,
    countsUnknown,
    countsRead,
    isUploading,
    uploadProgress,
  } = usePendingUploads(refreshKey);
  const { needsDownloadSync, missingTextChapters } =
    useLocalSyncHealth(refreshKey);
  const { reauthRequired } = useReauthRequired();
  // Persisted metadata errors are read in the effects below, not in a lazy
  // useState init, so mount does not read them twice.
  const [hasMetadataSyncError, setHasMetadataSyncError] = useState(false);

  useEffect(() => {
    setHasMetadataSyncError(hasPersistedMetadataSyncErrors());
  }, [refreshKey]);

  useEffect(() => {
    const resample = () => {
      setHasMetadataSyncError(hasPersistedMetadataSyncErrors());
    };
    const offComplete = onSyncComplete(resample);
    const offMetadata = onMetadataSyncStatusChanged(resample);
    return () => {
      offComplete();
      offMetadata();
    };
  }, []);

  // Metadata sync_error_* / active-user reauth only — do not fold into
  // needsDownloadSync (Home auto-repair stays assignee-repair-only).
  const hasSyncRetryWork = hasMetadataSyncError || reauthRequired;
  // Same reason: fetchable text keeps Sync offered without auto-triggering it.
  const needsTextSync = missingTextChapters > 0;

  const effectivelyOnline =
    hasResolved &&
    hasTransferResolved &&
    isOnline &&
    isEffectivelyOnlineForTransfer({
      isOnline: isLinkOnline,
      isWifi,
      uploadOverCellular,
      connectionType,
    });

  // Unknown until both answers are in, unless /health already confirms
  // offline. A down link reaches us as that answer; the transport snapshot
  // alone can't tell down from not-yet-known.
  const connectivityPending =
    !hasResolved || (isOnline && !hasTransferResolved);

  const derivedStatus = deriveSyncStatus({
    isOnline: effectivelyOnline,
    connectivityPending,
    isSyncing,
    hasPendingUploads: hasPendingUploads || countsUnknown,
    isUploading,
    hasFailedUploads,
    needsDownloadSync,
    hasSyncRetryWork,
    needsTextSync,
  });
  // Before the first count read (held until Home paints on launch, #1002)
  // zero pending is not an answer: stay neutral instead of a state that
  // pending uploads would have outranked.
  const status =
    !countsRead && STATUSES_PENDING_COULD_OUTRANK.has(derivedStatus)
      ? 'checking'
      : derivedStatus;

  return {
    status,
    isOnline: effectivelyOnline,
    pendingCount,
    failedCount,
    failedErrorText,
    hasPendingUploads,
    hasFailedUploads,
    isUploading,
    uploadProgress,
    needsDownloadSync,
    hasSyncRetryWork,
    needsTextSync,
    missingTextChapters,
  };
}
