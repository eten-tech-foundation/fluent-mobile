import { theme } from '../../theme';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSync } from '../../hooks/useSync';
import { useRouter } from 'expo-router';
import { usePreferences } from '../../hooks/usePreferences';
import { useConnectivity } from '../../hooks/useConnectivity';
import { usePendingUploads } from '../../hooks/usePendingUploads';
import { useOtherAccountNeedsSignIn } from '../../hooks/useOtherAccountNeedsSignIn';
import { useUploadSessionState } from '../../hooks/useUploadSessionState';
import { useHeldRecordings } from '../../hooks/useHeldRecordings';
import { useMetadataSyncActive } from '../../hooks/useMetadataSyncActive';
import { SettingsToggleRow } from '../../components/ui/SettingsListRow';
import { ScreenContainer } from '../../components/layout/ScreenContainer';
import { UploadProgressBar } from '../../components/ui/UploadProgressBar';
import { StackScreenHeader } from '../../components/layout/StackScreenHeader';
import { SyncStatusIndicator } from '../../components/ui/SyncStatusIndicator';
import { CloudSyncStatusIcon } from '../../components/ui/CloudSyncStatusIcon';
import { SyncActionControls } from '../../components/ui/SyncActionControls';
import {
  formatUnuploadablePendingMessage,
  SYNC_NOW_CELLULAR_DISABLED_MESSAGE,
  TRANSFER_OFFLINE_MESSAGE,
} from '../../constants/messages';
import { DownloadProgressSection } from '../../components/ui/DownloadProgressSection';
import { useDownloadQueue } from '../../hooks/useDownloadQueue';
import { hasPendingChapterClaimsForUser } from '../../db/queries';
import { getActiveUserId } from '../../services/storage';
import { formatSyncStatusLabel } from '../../utils/syncStatusState';
import {
  isEffectivelyOnlineForTransfer,
  isWaitingWifiForTransfer,
} from '../../utils/transportPolicy';
import { hrefs } from '../../navigation/hrefs';
import { hideSplash } from '../../navigation/splashGate';
import { SyncPageStatus } from '../../types/sync/types';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { HeldRecordingsSection } from '../../components/ui/HeldRecordingsSection';
import { OtherAccountsUploadNotice } from '../../components/ui/OtherAccountsUploadNotice';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { logger } from '../../utils/logger';

const log = logger.create('SyncScreen');

export default function SyncScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { snapshot, hasDownloads } = useDownloadQueue();
  const [refreshKey, setRefreshKey] = useState(0);
  const [hasPendingClaims, setHasPendingClaims] = useState(false);

  useEffect(() => {
    log.info('sync screen mounted');
  }, []);

  const {
    isOnline,
    isLinkOnline,
    isWifi,
    connectionType,
    connectivityPending,
    transferConnectivityPending,
  } = useConnectivity();
  const { uploadOverCellular, setUploadOverCellular } = usePreferences();
  const {
    hasPendingUploads,
    hasFailedUploads,
    failedCount,
    pendingCount,
    failedErrorText,
    pendingChapterCount,
    unuploadableCount,
    hasUnuploadablePending,
    countsUnknown,
    countsRead,
    isUploading,
    uploadProgress,
    otherAccountsPendingCount,
    otherAccountOwnerIds,
  } = usePendingUploads(refreshKey);
  const otherAccountNeedsSignIn = useOtherAccountNeedsSignIn(
    otherAccountOwnerIds,
    refreshKey,
  );
  // Other accounts' queued work uploads in this account's session (#854), so
  // it keeps the page out of "all synced" and Sync Now on screen. The owner
  // list covers every kind of queued work, including an offline claim, which
  // the upload count does not include.
  const hasOtherAccountsPending =
    otherAccountsPendingCount > 0 || otherAccountOwnerIds.length > 0;

  const { triggerSync, isSyncing, displayText, stateType } = useSync({
    onSyncComplete: () => {
      setRefreshKey(key => key + 1);
    },
  });

  // Keep Sync Now visible while claims (or any Sync metadata error) still need
  // a push — otherwise uploadComplete hides the only way to retry (#611 F-alt).
  const hasClaimsOrSyncRetryWork = hasPendingClaims || stateType === 'error';

  const {
    pageStatus,
    progressUploaded,
    progressTotal,
    progressCurrentChapter,
    nextRetryAt,
    sessionError,
    isControlPending,
    isStartControlPending,
    pause,
    cancel,
    syncNowUploads,
  } = useUploadSessionState({
    hasPendingUploads: hasPendingUploads || hasOtherAccountsPending,
    hasFailedUploads,
    hasUnuploadablePending,
    countsUnknown,
    hasClaimsOrSyncRetryWork,
    hasDownloads,
    uploadProgress,
  });

  const { recordings: heldRecordings, loading: heldRecordingsLoading } =
    useHeldRecordings(refreshKey);
  const metadataSyncActive = useMetadataSyncActive();

  useEffect(() => {
    let cancelled = false;
    const activeUserId = Number(getActiveUserId());
    if (!Number.isFinite(activeUserId) || activeUserId <= 0) {
      setHasPendingClaims(false);
      return;
    }
    void hasPendingChapterClaimsForUser(activeUserId)
      .then(pending => {
        if (!cancelled) {
          setHasPendingClaims(pending);
        }
      })
      .catch(error => {
        log.warn('Failed to load pending chapter claims for Sync UI', {
          error,
        });
        // Fail open so a transient DB error cannot hide Sync Now (#611).
        if (!cancelled) {
          setHasPendingClaims(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const transferTransport = useMemo(
    () => ({
      isOnline: isLinkOnline,
      isWifi,
      connectionType,
      uploadOverCellular,
    }),
    [isLinkOnline, isWifi, connectionType, uploadOverCellular],
  );
  const effectivelyOnline =
    !connectivityPending &&
    !transferConnectivityPending &&
    isOnline &&
    isEffectivelyOnlineForTransfer(transferTransport);
  const waitingWifi =
    !transferConnectivityPending && isWaitingWifiForTransfer(transferTransport);
  const transportOffline = !transferConnectivityPending && !isLinkOnline;
  const fluentUnreachable = !connectivityPending && !isOnline;
  // Do not gate Sync Now on unuploadable/pericope-only pending takes — users
  // still need metadata/download sync (#584). Upload session no-ops when the
  // chapter queue is empty.
  const syncNowDisabled =
    connectivityPending ||
    transferConnectivityPending ||
    waitingWifi ||
    transportOffline ||
    fluentUnreachable;
  const syncNowDisabledHint =
    connectivityPending || transferConnectivityPending
      ? undefined
      : transportOffline
      ? TRANSFER_OFFLINE_MESSAGE
      : waitingWifi
      ? SYNC_NOW_CELLULAR_DISABLED_MESSAGE
      : undefined;

  const runSyncNow = useCallback(async () => {
    if (syncNowDisabled) {
      return;
    }

    if (!isSyncing) {
      void triggerSync();
    }
    await syncNowUploads();
    setRefreshKey(key => key + 1);
  }, [syncNowDisabled, isSyncing, triggerSync, syncNowUploads]);

  const handlePause = useCallback(async () => {
    await pause();
  }, [pause]);

  const handleResume = useCallback(async () => {
    await runSyncNow();
  }, [runSyncNow]);

  const handleCancel = useCallback(async () => {
    await cancel();
    setRefreshKey(key => key + 1);
  }, [cancel]);

  const status = pageStatus;
  const currentChapter = progressCurrentChapter;
  const heldRecordingsVisible =
    !heldRecordingsLoading && heldRecordings.length > 0;
  const metadataOnlySyncing =
    metadataSyncActive &&
    !isUploading &&
    status !== 'syncing' &&
    status !== 'paused' &&
    status !== 'held';
  /** Show pause/cancel while uploading; prefer paused once user pauses. */
  const controlStatus: SyncPageStatus =
    status === 'paused'
      ? 'paused'
      : isUploading || status === 'syncing'
      ? 'syncing'
      : status;
  const startBusy =
    controlStatus === 'paused' ? false : isStartControlPending || isUploading;

  // Zero unread counts derive "All synced"; see the status section below.
  // Held recordings suppress the "All synced"/"Upload complete" label, and a
  // metadata-only sync has no upload progress to show.
  const secondaryContent =
    !countsRead ||
    metadataOnlySyncing ||
    (heldRecordingsVisible &&
      !hasPendingUploads &&
      (status === 'allComplete' || status === 'uploadComplete'))
      ? null
      : renderSecondaryContent(
          status,
          progressUploaded,
          progressTotal,
          nextRetryAt,
          isUploading,
          pendingChapterCount,
          hasPendingUploads,
          hasFailedUploads,
          currentChapter,
        );

  return (
    <ScreenContainer>
      <StackScreenHeader title="Sync" onBack={() => router.back()} />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: theme.spacing.lg + insets.bottom },
        ]}
        testID="sync-screen"
        // The upload notification opens Sync straight from a cold start,
        // with no Home under it to take the splash down.
        onLayout={() => hideSplash('sync')}
      >
        <View style={styles.statusSection}>
          {/* A cold open from the upload notification reads the counts after
              this screen's first paint (#1002); until then there is no
              answer to show, and zero would read as "all synced". */}
          {countsRead ? (
            <>
              <SyncStatusIndicator
                status={status}
                isOnline={effectivelyOnline}
                hasPendingUploads={
                  hasPendingUploads || hasOtherAccountsPending || countsUnknown
                }
                hasFailedUploads={hasFailedUploads}
                isUploading={isUploading}
                isMetadataSyncing={metadataOnlySyncing}
                hasHeldRecordings={heldRecordingsVisible}
              />

              {renderStatusLine(
                status,
                effectivelyOnline,
                hasPendingUploads,
                hasFailedUploads,
                failedCount,
                isUploading,
                hasUnuploadablePending,
                pendingChapterCount,
                countsUnknown,
                heldRecordingsVisible ? heldRecordings.length : 0,
                metadataOnlySyncing,
                hasOtherAccountsPending,
                otherAccountNeedsSignIn,
              )}
              <OtherAccountsUploadNotice
                pendingCount={otherAccountsPendingCount}
                needsSignIn={otherAccountNeedsSignIn}
              />
            </>
          ) : null}
          {pendingChapterCount === 0 &&
          (hasUnuploadablePending || hasPendingUploads) ? (
            <Text style={styles.errorText} testID="sync-unuploadable-error">
              {formatUnuploadablePendingMessage(
                unuploadableCount > 0 ? unuploadableCount : pendingCount,
              )}
            </Text>
          ) : null}
          {hasFailedUploads && failedErrorText ? (
            <Text style={styles.errorText} testID="sync-failed-error">
              {failedErrorText}
            </Text>
          ) : null}
          {stateType === 'error' ? (
            <Text style={styles.errorText} testID="sync-metadata-error">
              {displayText}
            </Text>
          ) : null}
          {sessionError ? (
            <Text style={styles.errorText} testID="sync-retry-error">
              {sessionError}
            </Text>
          ) : null}
        </View>
        {secondaryContent ? (
          <View style={styles.uploadSection} testID="sync-upload-section">
            {secondaryContent}
          </View>
        ) : null}
        {heldRecordingsVisible ? (
          <HeldRecordingsSection recordings={heldRecordings} />
        ) : null}
        <View style={styles.controlsSection}>
          <SyncActionControls
            status={controlStatus}
            onPause={() => {
              void handlePause();
            }}
            onResume={() => {
              void handleResume();
            }}
            onCancel={() => {
              void handleCancel();
            }}
            onSyncNow={() => {
              void runSyncNow();
            }}
            syncNowDisabled={syncNowDisabled}
            syncNowDisabledHint={syncNowDisabledHint}
            busy={startBusy}
            controlPending={isControlPending}
          />
        </View>
        {hasDownloads ? (
          <DownloadProgressSection
            snapshot={snapshot}
            onManageDownloads={() => {
              router.push(
                hrefs.prepareForOffline(
                  snapshot.primaryProjectId !== undefined
                    ? { projectId: snapshot.primaryProjectId }
                    : undefined,
                ),
              );
            }}
          />
        ) : null}
        <View style={styles.cellularSection}>
          <SettingsToggleRow
            title="Upload/Download over cellular"
            subtitle="Use mobile data to upload recordings and download resources when WiFi isn't available."
            value={uploadOverCellular}
            onValueChange={setUploadOverCellular}
            testID="sync-upload-cellular"
          />
        </View>
      </ScrollView>
    </ScreenContainer>
  );
}

/**
 * Status copy mirrors Lovable Sync page (`tmp/lovable-ux/page-sync.json` /
 * `xT` map in lovable.js): Syncing… / Online · upload pending / etc.
 * Failed uploads reuse pending chrome with a failure detail + Sync Now retry.
 */
function renderStatusLine(
  status: SyncPageStatus,
  isOnline: boolean,
  hasPendingUploads: boolean,
  hasFailedUploads: boolean,
  failedCount: number,
  isUploading: boolean,
  hasUnuploadablePending: boolean,
  pendingChapterCount: number,
  countsUnknown: boolean,
  heldCount: number,
  metadataOnlySyncing: boolean,
  hasOtherAccountsPending: boolean,
  otherAccountNeedsSignIn: boolean,
) {
  // Paused wins over a lingering take-upload flag so the status line, the
  // progress card, and the controls all describe the same state (#600).
  if (status === 'paused') {
    return (
      <>
        <Text style={styles.statusTitle}>Paused</Text>
        <Text style={styles.statusSubtitle}>
          Upload will stay paused until you resume.
        </Text>
      </>
    );
  }

  if (status === 'syncing' || isUploading) {
    return (
      <>
        <Text style={styles.statusTitle}>Syncing…</Text>
        <Text style={styles.statusSubtitle}>
          Uploading your recordings to Fluent.
        </Text>
      </>
    );
  }

  if (metadataOnlySyncing) {
    return (
      <>
        <Text style={styles.statusTitle}>Syncing…</Text>
        <Text style={styles.statusSubtitle} testID="sync-metadata-syncing">
          Syncing project data with Fluent.
        </Text>
      </>
    );
  }

  if (countsUnknown) {
    return (
      <>
        <Text style={styles.statusTitle}>Couldn't check pending uploads</Text>
        <Text style={styles.statusSubtitle}>
          Pending work on this device could not be counted. Try again later.
        </Text>
      </>
    );
  }

  if (status === 'held' && isOnline && pendingChapterCount > 0) {
    return (
      <>
        <Text style={styles.statusTitle}>Upload waiting · drafting open</Text>
        <Text style={styles.statusSubtitle} testID="sync-held-subtitle">
          Saved on this device. Uploads start when you leave drafting, or tap
          Sync Now.
        </Text>
      </>
    );
  }

  if (heldCount > 0 && !hasPendingUploads) {
    return (
      <>
        <Text style={styles.statusTitle}>
          {isOnline ? 'Online · recordings held' : 'Offline · recordings held'}
        </Text>
        <Text style={styles.statusSubtitle}>
          {heldCount === 1
            ? "1 recording wasn't uploaded because you were removed from its project."
            : `${heldCount} recordings weren't uploaded because you were removed from their projects.`}
          {!isOnline && ' Saved on this device until membership returns.'}
        </Text>
      </>
    );
  }

  if (hasFailedUploads && isOnline && pendingChapterCount > 0) {
    return (
      <>
        <Text style={styles.statusTitle}>Online · upload pending</Text>
        <Text style={styles.statusSubtitle}>
          {formatSyncStatusLabel('online_failed', { failedCount })}
        </Text>
      </>
    );
  }

  if (hasPendingUploads && pendingChapterCount > 0) {
    return (
      <>
        <Text style={styles.statusTitle}>
          {isOnline ? 'Online · upload pending' : 'Offline · upload pending'}
        </Text>
        <Text style={styles.statusSubtitle}>
          {isOnline
            ? 'Connected to Fluent. Work will upload shortly.'
            : 'Saved on this device. Will sync when Fluent is reachable.'}
        </Text>
        {!isOnline && (
          <CantReachFluentPill hasPendingUploads={hasPendingUploads} />
        )}
      </>
    );
  }

  if (hasUnuploadablePending || hasPendingUploads) {
    return (
      <>
        <Text style={styles.statusTitle}>
          {isOnline
            ? "Online · some takes can't upload"
            : "Offline · some takes can't upload"}
        </Text>
        <Text style={styles.statusSubtitle}>
          These recordings stay on this device until they can be uploaded.
        </Text>
        {!isOnline && <CantReachFluentPill hasPendingUploads={false} />}
      </>
    );
  }

  if (hasOtherAccountsPending) {
    return (
      <>
        <Text style={styles.statusTitle}>
          {isOnline ? 'Online · upload pending' : 'Offline · upload pending'}
        </Text>
        <Text
          style={styles.statusSubtitle}
          testID="sync-other-accounts-subtitle"
        >
          {!isOnline
            ? 'Saved on this device. Will sync when Fluent is reachable.'
            : otherAccountNeedsSignIn
            ? 'Saved on this device. Uploads when that account signs in again.'
            : 'Work from other accounts on this device will upload shortly.'}
        </Text>
        {!isOnline && <CantReachFluentPill hasPendingUploads />}
      </>
    );
  }

  return (
    <>
      <Text style={styles.statusTitle}>
        {isOnline ? 'Online · all synced' : 'Offline · nothing pending'}
      </Text>
      <Text style={styles.statusSubtitle}>
        {isOnline
          ? 'All work has been uploaded to Fluent.'
          : 'No connection to Fluent. Nothing waiting to upload.'}
      </Text>
      {!isOnline && (
        <CantReachFluentPill hasPendingUploads={hasPendingUploads} />
      )}
    </>
  );
}

function CantReachFluentPill({
  hasPendingUploads,
}: {
  hasPendingUploads: boolean;
}) {
  return (
    <View style={styles.pill}>
      <CloudSyncStatusIcon
        status={hasPendingUploads ? 'offline_pending' : 'offline_synced'}
        size={16}
        cloudColor={theme.colors.mutedForeground}
        decorative
      />
      <Text style={styles.pillText}>Can't reach Fluent</Text>
    </View>
  );
}

function renderSecondaryContent(
  status: SyncPageStatus,
  uploadedChapters: number,
  totalChapters: number,
  nextRetryAt: Date | undefined,
  isUploading: boolean,
  pendingChapterCount: number,
  hasPendingUploads: boolean,
  hasFailedUploads: boolean,
  currentChapter: {
    bookId: number;
    chapterNumber: number;
    completedTakes: number;
    failedTakes: number;
    totalTakes: number;
  } | null,
) {
  switch (status) {
    case 'syncing':
      return (
        <UploadProgressBar
          uploadedChapters={uploadedChapters}
          totalChapters={totalChapters}
          currentChapter={currentChapter}
        />
      );

    case 'paused':
      return (
        <>
          <UploadProgressBar
            uploadedChapters={uploadedChapters}
            totalChapters={totalChapters}
            frozen
          />
          <Text style={styles.pausedLabel}>Paused</Text>
          <Text style={styles.retryText}>{formatRetryText(nextRetryAt)}</Text>
        </>
      );

    case 'held':
    case 'pending':
      // Queued rows are not active transfers (including offline pending work).
      if (!isUploading || (!hasPendingUploads && !hasFailedUploads)) {
        return null;
      }
      return (
        <UploadProgressBar
          uploadedChapters={uploadedChapters}
          totalChapters={
            totalChapters > 0 ? totalChapters : pendingChapterCount
          }
          currentChapter={currentChapter}
        />
      );

    case 'uploadComplete':
      return <Text style={styles.completeLabel}>Upload complete</Text>;

    case 'allComplete':
      return <Text style={styles.completeLabel}>All synced</Text>;

    default:
      return null;
  }
}

function formatRetryText(nextRetryAt?: Date): string {
  if (!nextRetryAt) {
    return '';
  }

  const diffMs = nextRetryAt.getTime() - Date.now();
  if (diffMs <= 0) {
    return 'Resumes automatically shortly.';
  }

  const totalMinutes = Math.round(diffMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours === 0) {
    return `Resumes automatically in ${minutes}m.`;
  }

  return `Resumes automatically in ${hours}h ${minutes}m.`;
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  content: {
    alignItems: 'center',
    paddingBottom: theme.spacing.lg,
  },
  statusSection: {
    width: '100%',
    alignItems: 'center',
    paddingVertical: theme.spacing.xl,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.cardBackground,
  },

  uploadSection: {
    width: '100%',
    borderBottomWidth: 1,
    paddingVertical: theme.spacing.lg,
    paddingHorizontal: theme.spacing.md,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.cardBackground,
  },

  controlsSection: {
    width: '90%',
    paddingVertical: theme.spacing.lg,
  },

  cellularSection: {
    width: '100%',
    backgroundColor: theme.colors.cardBackground,
    overflow: 'hidden',
  },
  pausedLabel: {
    fontSize: theme.typography.sizes.md,
    fontWeight: theme.typography.weights.bold,
    color: theme.colors.foreground,
  },
  statusTitle: {
    fontSize: theme.typography.sizes.md,
    fontWeight: theme.typography.weights.bold,
    color: theme.colors.foreground,
    textAlign: 'center',
  },
  statusSubtitle: {
    fontSize: theme.typography.sizes.sm,
    color: theme.colors.mutedForeground,
    textAlign: 'center',
  },
  errorText: {
    marginTop: theme.spacing.sm,
    fontSize: theme.typography.sizes.sm,
    color: theme.colors.destructive,
    textAlign: 'center',
  },
  retryText: {
    fontSize: theme.typography.sizes.sm,
    color: theme.colors.mutedForeground,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.xs,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.xs,
    borderRadius: theme.radius.full,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  pillText: {
    fontSize: theme.typography.sizes.sm,
    color: theme.colors.foreground,
  },
  completeLabel: {
    fontSize: theme.typography.sizes.md,
    fontWeight: theme.typography.weights.bold,
    color: theme.colors.foreground,
    textAlign: 'center',
    paddingVertical: theme.spacing.lg,
  },
});
