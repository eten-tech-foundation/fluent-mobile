import React from 'react';
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import {
  SYNC_NOW_CELLULAR_DISABLED_MESSAGE,
  SYNC_NOW_OFFLINE_MESSAGE,
} from '../../components/ui/SyncActionControls';
import { formatUnuploadablePendingMessage } from '../../constants/messages';
import type { HeldRecording } from '../../db/repositories/heldRecordingsRepository';
import SyncScreen from './SyncScreen';

const mockGoBack = jest.fn();
const mockPush = jest.fn();
const mockTriggerSync = jest.fn();
const mockPauseUploadSession = jest.fn();
const mockCancelUploadSession = jest.fn();
const mockSyncNowUploads = jest.fn();
const mockHasPendingChapterClaimsForUser = jest.fn();
const mockGetActiveUserId = jest.fn();

let mockPageStatus = 'pending';
/** Return mockPageStatus as is, even when retry work would make it pending. */
let mockForcePageStatus = false;
let mockCellularBlocked = false;
let mockIsOnline = true;
let mockIsLinkOnline = true;
let mockConnectivityPending = false;
let mockTransferConnectivityPending = false;
let mockIsSyncing = false;
let mockDisplayText = 'Last synced: Just now';
let mockStateType: 'normal' | 'syncing' | 'never' | 'error' = 'normal';
let mockPendingUploads = {
  hasPendingUploads: true,
  hasFailedUploads: false,
  failedCount: 0,
  failedErrorText: null as string | null,
  pendingCount: 1,
  pendingChapterCount: 1,
  unuploadableCount: 0,
  hasUnuploadablePending: false,
  isUploading: false,
  uploadProgress: null,
  countsUnknown: false,
  countsRead: true,
};
let mockSessionError: string | null = null;
let mockHeldRecordings: HeldRecording[] = [];
let mockMetadataSyncActive = false;
let mockProgressCurrentChapter: {
  bookId: number;
  chapterNumber: number;
  completedTakes: number;
  failedTakes: number;
  totalTakes: number;
} | null = null;
const mockPause = jest.fn();
const mockCancel = jest.fn();
const mockResumeUploads = jest.fn();
const mockSyncNowFromHook = jest.fn();
const mockUseHeldRecordings = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: () => ({
    back: mockGoBack,
    push: mockPush,
  }),
}));

jest.mock('../../hooks/useDownloadQueue', () => ({
  useDownloadQueue: () => ({
    snapshot: { primaryProjectId: undefined },
    hasDownloads: false,
  }),
}));

jest.mock('../../hooks/useConnectivity', () => ({
  useConnectivity: () => ({
    isOnline: mockIsOnline,
    isLinkOnline: mockIsLinkOnline,
    isWifi: mockIsLinkOnline && !mockCellularBlocked,
    connectionType: mockCellularBlocked ? 'cellular' : 'wifi',
    connectivityPending: mockConnectivityPending,
    transferConnectivityPending: mockTransferConnectivityPending,
    hasResolved: !mockConnectivityPending,
    hasTransferResolved: !mockTransferConnectivityPending,
  }),
}));

jest.mock('../../hooks/usePreferences', () => ({
  usePreferences: () => ({
    uploadOverCellular: false,
    setUploadOverCellular: jest.fn(),
  }),
}));

jest.mock('../../hooks/useSync', () => ({
  useSync: jest.fn(({ onSyncComplete }: { onSyncComplete?: () => void }) => {
    mockTriggerSync.mockImplementation(() => {
      onSyncComplete?.();
    });
    return {
      triggerSync: mockTriggerSync,
      isSyncing: mockIsSyncing,
      displayText: mockDisplayText,
      stateType: mockStateType,
    };
  }),
}));

jest.mock('../../services/syncEvents', () => ({
  emitUploadSessionEvent: jest.fn(),
  emitAuthReauthRequired: jest.fn(),
  onSyncComplete: jest.fn(),
}));

jest.mock('../../hooks/usePendingUploads', () => ({
  usePendingUploads: () => mockPendingUploads,
}));

jest.mock('../../hooks/usePlaybackEngine', () => ({
  usePlaybackEngine: () => ({
    status: 'idle',
    positionMs: 0,
    durationMs: 0,
    load: jest.fn(),
    play: jest.fn(async () => undefined),
    resume: jest.fn(),
    pause: jest.fn(),
    seek: jest.fn(),
    stop: jest.fn(),
  }),
}));

jest.mock('../../hooks/useHeldRecordings', () => ({
  useHeldRecordings: (...args: unknown[]) => {
    mockUseHeldRecordings(...args);
    return {
      recordings: mockHeldRecordings,
      loading: false,
    };
  },
}));

jest.mock('../../hooks/useUploadSessionState', () => ({
  useUploadSessionState: (opts?: { hasClaimsOrSyncRetryWork?: boolean }) => ({
    pageStatus:
      !mockForcePageStatus &&
      opts?.hasClaimsOrSyncRetryWork &&
      (mockPageStatus === 'uploadComplete' || mockPageStatus === 'allComplete')
        ? 'pending'
        : mockPageStatus,
    progressUploaded: 0,
    progressTotal: 3,
    progressCurrentChapter: mockProgressCurrentChapter,
    nextRetryAt: undefined,
    sessionError: mockSessionError,
    isControlPending: false,
    isStartControlPending: false,
    pause: mockPause,
    cancel: mockCancel,
    resumeUploads: mockResumeUploads,
    syncNowUploads: mockSyncNowFromHook,
  }),
}));

jest.mock('../../db/queries', () => ({
  hasPendingChapterClaimsForUser: (...args: unknown[]) =>
    mockHasPendingChapterClaimsForUser(...args),
}));

jest.mock('../../hooks/useMetadataSyncActive', () => ({
  useMetadataSyncActive: () => mockMetadataSyncActive,
}));

jest.mock('../../services/storage', () => ({
  getActiveUserId: () => mockGetActiveUserId(),
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

jest.mock('../../services/uploadOrchestrator', () => ({
  pauseUploadSession: (...args: unknown[]) => mockPauseUploadSession(...args),
  cancelUploadSession: (...args: unknown[]) => mockCancelUploadSession(...args),
  syncNowUploads: (...args: unknown[]) => mockSyncNowUploads(...args),
}));

jest.mock('react-native-svg', () => {
  const MockReact = require('react');
  const { View } = require('react-native');
  const MockSvg = ({ children }: { children?: unknown }) =>
    MockReact.createElement(View, null, children);
  return {
    __esModule: true,
    default: MockSvg,
    Circle: MockSvg,
    Path: MockSvg,
    G: MockSvg,
  };
});

jest.mock('lucide-react-native', () => {
  const MockReact = require('react');
  const { View } = require('react-native');
  const MockIcon = () => MockReact.createElement(View);
  return {
    ChevronLeft: MockIcon,
    Pause: MockIcon,
    Play: MockIcon,
    X: MockIcon,
    CircleAlert: MockIcon,
  };
});

jest.mock('../../components/layout/ScreenContainer', () => ({
  ScreenContainer: ({ children }: { children: React.ReactNode }) => children,
}));

jest.mock('../../components/ui/CloudSyncStatusIcon', () => {
  const MockReact = require('react');
  const { View } = require('react-native');
  return {
    CloudSyncStatusIcon: (props: Record<string, unknown>) =>
      MockReact.createElement(View, { ...props, testID: 'sync-status-cloud' }),
  };
});

const mockHideSplash = jest.fn();
jest.mock('../../navigation/splashGate', () => ({
  hideSplash: (...args: unknown[]) => mockHideSplash(...args),
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

describe('SyncScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPageStatus = 'pending';
    mockForcePageStatus = false;
    mockCellularBlocked = false;
    mockIsOnline = true;
    mockIsLinkOnline = true;
    mockConnectivityPending = false;
    mockTransferConnectivityPending = false;
    mockIsSyncing = false;
    mockMetadataSyncActive = false;
    mockProgressCurrentChapter = null;
    mockDisplayText = 'Last synced: Just now';
    mockStateType = 'normal';
    mockPendingUploads = {
      hasPendingUploads: true,
      hasFailedUploads: false,
      failedCount: 0,
      failedErrorText: null,
      pendingCount: 1,
      pendingChapterCount: 1,
      unuploadableCount: 0,
      hasUnuploadablePending: false,
      isUploading: false,
      uploadProgress: null,
      countsUnknown: false,
      countsRead: true,
    };
    mockSessionError = null;
    mockHeldRecordings = [];
    mockPause.mockResolvedValue(undefined);
    mockCancel.mockResolvedValue(undefined);
    mockResumeUploads.mockResolvedValue(undefined);
    mockSyncNowFromHook.mockResolvedValue(undefined);
    mockGetActiveUserId.mockReturnValue('1');
    mockHasPendingChapterClaimsForUser.mockResolvedValue(false);
  });

  it('takes the splash down when opened straight from the upload notification', async () => {
    await render(<SyncScreen />);
    expect(mockHideSplash).not.toHaveBeenCalled();

    await fireEvent(screen.getByTestId('sync-screen'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 360, height: 640 } },
    });

    expect(mockHideSplash).toHaveBeenCalledWith('sync');
    await waitFor(() =>
      expect(mockHasPendingChapterClaimsForUser).toHaveBeenCalled(),
    );
  });

  it('shows Sync Now when only pending chapter claims remain (#611)', async () => {
    mockPageStatus = 'uploadComplete';
    mockPendingUploads = {
      ...mockPendingUploads,
      hasPendingUploads: false,
      pendingCount: 0,
      pendingChapterCount: 0,
    };
    mockHasPendingChapterClaimsForUser.mockResolvedValue(true);

    await render(<SyncScreen />);

    await waitFor(() => {
      expect(screen.getByTestId('sync-action-sync-now')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('sync-action-sync-now'));
    await waitFor(() => {
      expect(mockSyncNowFromHook).toHaveBeenCalledTimes(1);
      expect(mockTriggerSync).toHaveBeenCalledTimes(1);
    });
  });

  it('shows Sync Now when a Sync metadata error remains with no uploads (#611)', async () => {
    mockPageStatus = 'uploadComplete';
    mockStateType = 'error';
    mockDisplayText = 'Sync failed: chapter claims';
    mockPendingUploads = {
      ...mockPendingUploads,
      hasPendingUploads: false,
      pendingCount: 0,
      pendingChapterCount: 0,
    };

    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-action-sync-now')).toBeTruthy();
    expect(screen.getByTestId('sync-metadata-error')).toHaveTextContent(
      'Sync failed: chapter claims',
    );
  });

  it('calls syncNowUploads and triggerSync when Sync Now is pressed', async () => {
    await render(<SyncScreen />);

    await fireEvent.press(screen.getByTestId('sync-action-sync-now'));

    await waitFor(() => {
      expect(mockSyncNowFromHook).toHaveBeenCalledTimes(1);
      expect(mockTriggerSync).toHaveBeenCalledTimes(1);
    });
  });

  it('calls pause when Pause is pressed during syncing', async () => {
    mockPageStatus = 'syncing';
    await render(<SyncScreen />);

    await fireEvent.press(screen.getByTestId('sync-action-pause'));

    await waitFor(() => {
      expect(mockPause).toHaveBeenCalledTimes(1);
    });
  });

  it('calls cancel when Cancel is pressed during syncing', async () => {
    mockPageStatus = 'syncing';
    await render(<SyncScreen />);
    expect(screen.getByText('Uploading')).toBeTruthy();
    expect(screen.getByText('0 of 3 chapters uploaded')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('sync-action-cancel'));

    await waitFor(() => {
      expect(mockCancel).toHaveBeenCalledTimes(1);
    });
  });

  it('shows Paused instead of All synced when the session is paused', async () => {
    mockPageStatus = 'paused';
    mockPendingUploads = {
      ...mockPendingUploads,
      hasPendingUploads: false,
      pendingCount: 0,
      pendingChapterCount: 0,
      isUploading: true,
    };
    await render(<SyncScreen />);

    expect(screen.getAllByText('Paused').length).toBeGreaterThan(0);
    expect(screen.queryByText('Syncing…')).toBeNull();
    expect(screen.queryByText('Online · all synced')).toBeNull();
    expect(
      screen.queryByText('All work has been uploaded to Fluent.'),
    ).toBeNull();
    expect(screen.getByTestId('sync-action-resume')).toBeTruthy();
    expect(screen.getByTestId('sync-action-controls-paused')).toBeTruthy();
  });

  it('calls syncNowUploads and triggerSync when Resume is pressed', async () => {
    mockPageStatus = 'paused';
    await render(<SyncScreen />);

    await fireEvent.press(screen.getByTestId('sync-action-resume'));

    await waitFor(() => {
      expect(mockSyncNowFromHook).toHaveBeenCalledTimes(1);
      expect(mockTriggerSync).toHaveBeenCalledTimes(1);
    });
  });

  it('calls syncNowUploads but not triggerSync on Resume when metadata sync is in flight', async () => {
    mockPageStatus = 'paused';
    mockIsSyncing = true;
    await render(<SyncScreen />);

    await fireEvent.press(screen.getByTestId('sync-action-resume'));

    await waitFor(() => {
      expect(mockSyncNowFromHook).toHaveBeenCalledTimes(1);
      expect(mockTriggerSync).not.toHaveBeenCalled();
    });
  });

  it('still calls syncNowUploads when Sync Now is pressed during metadata sync', async () => {
    mockIsSyncing = true;
    await render(<SyncScreen />);

    await fireEvent.press(screen.getByTestId('sync-action-sync-now'));

    await waitFor(() => {
      expect(mockSyncNowFromHook).toHaveBeenCalledTimes(1);
      expect(mockTriggerSync).not.toHaveBeenCalled();
    });
  });

  it('disables Sync Now when cellular is blocked', async () => {
    mockCellularBlocked = true;
    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-action-sync-now')).toBeDisabled();
    expect(
      screen.getByTestId('sync-action-sync-now-disabled-hint'),
    ).toHaveTextContent(SYNC_NOW_CELLULAR_DISABLED_MESSAGE);
  });

  it('disables Sync Now with an offline reason when transport is offline', async () => {
    mockIsOnline = false;
    mockIsLinkOnline = false;
    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-action-sync-now')).toBeDisabled();
    expect(
      screen.getByTestId('sync-action-sync-now-disabled-hint'),
    ).toHaveTextContent(SYNC_NOW_OFFLINE_MESSAGE);

    await fireEvent.press(screen.getByTestId('sync-action-sync-now'));
    expect(mockSyncNowFromHook).not.toHaveBeenCalled();
    expect(mockTriggerSync).not.toHaveBeenCalled();
  });

  it.each([
    ['offline transport', false, false],
    ['unreachable Fluent', false, true],
    ['online idle queue', true, true],
  ] as const)(
    'does not describe pending work as Uploading with no active session: %s',
    async (_label, isOnline, isLinkOnline) => {
      mockIsOnline = isOnline;
      mockIsLinkOnline = isLinkOnline;
      await render(<SyncScreen />);

      expect(
        screen.getByText(
          isOnline ? 'Online · upload pending' : 'Offline · upload pending',
        ),
      ).toBeTruthy();
      expect(screen.queryByText('Uploading')).toBeNull();
      expect(screen.queryByText('0%')).toBeNull();
      expect(screen.queryByText(/of .* chapters uploaded/)).toBeNull();
      expect(screen.queryByTestId('sync-upload-section')).toBeNull();
      expect(mockSyncNowFromHook).not.toHaveBeenCalled();
    },
  );

  describe('truthful progress (#886)', () => {
    it('shows Syncing… instead of all synced while a metadata pass started elsewhere is in flight', async () => {
      mockPageStatus = 'allComplete';
      mockMetadataSyncActive = true;
      mockPendingUploads = {
        ...mockPendingUploads,
        hasPendingUploads: false,
        pendingCount: 0,
        pendingChapterCount: 0,
      };
      await render(<SyncScreen />);

      expect(screen.getByText('Syncing…')).toBeTruthy();
      expect(screen.getByTestId('sync-metadata-syncing')).toBeTruthy();
      // The indicator spins too — it must not look idle while metadata syncs.
      expect(screen.getByTestId('sync-status-cloud').props).toEqual(
        expect.objectContaining({ status: 'online_syncing', animated: true }),
      );
      expect(screen.queryByText('Online · all synced')).toBeNull();
    });

    it('keeps the upload copy when takes are uploading during a metadata pass', async () => {
      mockPageStatus = 'syncing';
      mockMetadataSyncActive = true;
      await render(<SyncScreen />);

      expect(
        screen.getByText('Uploading your recordings to Fluent.'),
      ).toBeTruthy();
      expect(screen.queryByTestId('sync-metadata-syncing')).toBeNull();
    });

    it('shows the held state with Sync Now while drafting holds automatic uploads', async () => {
      mockPageStatus = 'held';
      await render(<SyncScreen />);

      expect(screen.getByText('Upload waiting · drafting open')).toBeTruthy();
      expect(screen.getByTestId('sync-held-subtitle')).toBeTruthy();
      expect(screen.queryByText('Online · upload pending')).toBeNull();
      expect(screen.getByTestId('sync-action-sync-now')).toBeTruthy();
      expect(screen.queryByTestId('sync-upload-section')).toBeNull();
    });

    it('shows per-take progress for the chapter uploading now', async () => {
      mockPageStatus = 'syncing';
      mockProgressCurrentChapter = {
        bookId: 1,
        chapterNumber: 7,
        completedTakes: 2,
        failedTakes: 0,
        totalTakes: 10,
      };
      await render(<SyncScreen />);

      expect(screen.getByText('0 of 3 chapters uploaded')).toBeTruthy();
      expect(
        screen.getByTestId('upload-progress-current-chapter'),
      ).toHaveTextContent('Chapter 7: 2 of 10 takes uploaded');
    });
  });

  it('keeps the upload section while pending and an upload session is active', async () => {
    mockPageStatus = 'pending';
    mockPendingUploads = {
      ...mockPendingUploads,
      isUploading: true,
    };
    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-upload-section')).toBeTruthy();
    expect(screen.getByText('Uploading')).toBeTruthy();
    // progressUploaded/progressTotal come from the session mock (0/3).
    expect(screen.getByText('0 of 3 chapters uploaded')).toBeTruthy();
  });

  it('does not show the transport-offline hint when only Fluent health is down', async () => {
    mockIsOnline = false;
    mockIsLinkOnline = true;
    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-action-sync-now')).toBeDisabled();
    expect(
      screen.queryByTestId('sync-action-sync-now-disabled-hint'),
    ).toBeNull();
  });

  it('disables Sync Now until connectivity has resolved', async () => {
    mockConnectivityPending = true;
    mockTransferConnectivityPending = true;
    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-action-sync-now')).toBeDisabled();
    expect(
      screen.queryByTestId('sync-action-sync-now-disabled-hint'),
    ).toBeNull();

    await fireEvent.press(screen.getByTestId('sync-action-sync-now'));
    expect(mockSyncNowFromHook).not.toHaveBeenCalled();
  });

  it('keeps Sync Now enabled when only failed unuploadable recordings remain (#584)', async () => {
    mockPendingUploads = {
      ...mockPendingUploads,
      hasPendingUploads: false,
      hasFailedUploads: true,
      failedCount: 1,
      pendingCount: 0,
      pendingChapterCount: 0,
      unuploadableCount: 1,
      hasUnuploadablePending: true,
    };
    await render(<SyncScreen />);

    expect(screen.getByText("Online · some takes can't upload")).toBeTruthy();
    expect(screen.queryByText('Online · upload pending')).toBeNull();
    expect(screen.getByTestId('sync-action-sync-now')).not.toBeDisabled();
    await fireEvent.press(screen.getByTestId('sync-action-sync-now'));
    await waitFor(() => {
      expect(mockSyncNowFromHook).toHaveBeenCalledTimes(1);
      expect(mockTriggerSync).toHaveBeenCalledTimes(1);
    });
  });

  it('shows no status until the first count read lands (#1002)', async () => {
    mockPageStatus = 'allComplete';
    mockPendingUploads = {
      ...mockPendingUploads,
      hasPendingUploads: false,
      pendingCount: 0,
      pendingChapterCount: 0,
      countsRead: false,
    };
    const { rerender } = await render(<SyncScreen />);

    expect(screen.queryByText('Online · all synced')).toBeNull();
    expect(screen.queryByText('Offline · nothing pending')).toBeNull();
    expect(screen.queryByText('All synced')).toBeNull();

    mockPendingUploads = { ...mockPendingUploads, countsRead: true };
    await rerender(<SyncScreen />);

    expect(screen.getByText('Online · all synced')).toBeTruthy();
    expect(screen.getByText('All synced')).toBeTruthy();
  });

  it('does not show All synced when pending counts are unknown', async () => {
    mockPageStatus = 'pending';
    mockPendingUploads = {
      ...mockPendingUploads,
      hasPendingUploads: false,
      pendingCount: 0,
      pendingChapterCount: 0,
      unuploadableCount: 0,
      hasUnuploadablePending: false,
      countsUnknown: true,
    };
    await render(<SyncScreen />);

    expect(screen.queryByText('Online · all synced')).toBeNull();
    expect(screen.queryByText('Upload complete')).toBeNull();
    expect(
      screen.queryByText('All work has been uploaded to Fluent.'),
    ).toBeNull();
    expect(screen.getByText("Couldn't check pending uploads")).toBeTruthy();
  });

  it('surfaces unuploadable pending instead of a successful no-op', async () => {
    mockPendingUploads = {
      ...mockPendingUploads,
      hasPendingUploads: false,
      pendingCount: 0,
      pendingChapterCount: 0,
      unuploadableCount: 3,
      hasUnuploadablePending: true,
    };
    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-unuploadable-error')).toHaveTextContent(
      formatUnuploadablePendingMessage(3),
    );
    expect(screen.queryByText('Work will upload shortly.')).toBeNull();
    expect(screen.queryByText('Upload complete')).toBeNull();
    expect(
      screen.queryByText('All work has been uploaded to Fluent.'),
    ).toBeNull();
    // Sync Now stays available for metadata/download sync (#584).
    expect(screen.getByTestId('sync-action-sync-now')).not.toBeDisabled();
    expect(
      screen.queryByTestId('sync-action-sync-now-disabled-hint'),
    ).toBeNull();
  });

  it('does not promise a successful upload when count>0 but chapters are empty', async () => {
    mockPendingUploads = {
      ...mockPendingUploads,
      hasPendingUploads: true,
      pendingCount: 3,
      pendingChapterCount: 0,
      unuploadableCount: 3,
      hasUnuploadablePending: true,
    };
    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-unuploadable-error')).toHaveTextContent(
      formatUnuploadablePendingMessage(3),
    );
    expect(screen.queryByText('Work will upload shortly.')).toBeNull();
    expect(
      screen.queryByText('All work has been uploaded to Fluent.'),
    ).toBeNull();
    // Sync Now stays available for metadata/download sync (#584).
    expect(screen.getByTestId('sync-action-sync-now')).not.toBeDisabled();
    expect(
      screen.queryByTestId('sync-action-sync-now-disabled-hint'),
    ).toBeNull();
  });

  it('does not start sync while connectivity is still pending', async () => {
    mockConnectivityPending = true;
    mockTransferConnectivityPending = true;
    await render(<SyncScreen />);

    await fireEvent.press(screen.getByTestId('sync-action-sync-now'));

    expect(mockSyncNowFromHook).not.toHaveBeenCalled();
    expect(mockTriggerSync).not.toHaveBeenCalled();
  });

  it('shows metadata sync failures from useSync', async () => {
    mockStateType = 'error';
    mockDisplayText = 'Sync failed: chapter claims';
    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-metadata-error')).toHaveTextContent(
      'Sync failed: chapter claims',
    );
  });

  describe('metadata error with no upload work (#670)', () => {
    const noUploads = {
      hasPendingUploads: false,
      pendingCount: 0,
      pendingChapterCount: 0,
    };

    beforeEach(() => {
      mockStateType = 'error';
      mockDisplayText = 'Sync failed: bible texts';
      mockPendingUploads = { ...mockPendingUploads, ...noUploads };
    });

    it.each([
      ['pending', false],
      ['uploadComplete', false],
      ['allComplete', false],
      ['allComplete', true],
    ])(
      'shows Updates available instead of all synced (%s, forced: %s)',
      async (pageStatus, forced) => {
        mockPageStatus = pageStatus;
        mockForcePageStatus = forced;
        await render(<SyncScreen />);

        expect(screen.getByText('Updates available')).toBeTruthy();
        expect(screen.queryByText('Online · all synced')).toBeNull();
        expect(
          screen.queryByText('All work has been uploaded to Fluent.'),
        ).toBeNull();
        expect(screen.queryByText('All synced')).toBeNull();
        expect(screen.getByTestId('sync-status-cloud').props.status).toBe(
          'online_needs_sync',
        );
        expect(screen.getByTestId('sync-metadata-error')).toHaveTextContent(
          'Sync failed: bible texts',
        );
        if (!forced) {
          expect(screen.getByTestId('sync-action-sync-now')).not.toBeDisabled();
        }
      },
    );

    it('keeps the offline copy', async () => {
      mockIsOnline = false;
      mockIsLinkOnline = false;
      await render(<SyncScreen />);

      expect(screen.getByText('Offline · nothing pending')).toBeTruthy();
      expect(
        screen.getByText('No connection to Fluent. Nothing waiting to upload.'),
      ).toBeTruthy();
      expect(screen.queryByText('Updates available')).toBeNull();
      expect(screen.getByTestId('sync-metadata-error')).toBeTruthy();
    });

    it.each([
      [
        'pending uploads',
        { hasPendingUploads: true, pendingCount: 1, pendingChapterCount: 1 },
        'Online · upload pending',
        'online_pending',
      ],
      [
        'failed uploads',
        { hasFailedUploads: true, failedCount: 1, pendingChapterCount: 1 },
        '1 upload failed. Open Sync page to retry.',
        'online_failed',
      ],
      [
        'unuploadable pending',
        { hasUnuploadablePending: true, unuploadableCount: 1 },
        "Online · some takes can't upload",
        'online_synced',
      ],
      [
        'unknown counts',
        { countsUnknown: true },
        "Couldn't check pending uploads",
        'online_pending',
      ],
    ])(
      'keeps the current copy and icon for %s',
      async (_label, uploads, copy, icon) => {
        mockPendingUploads = { ...mockPendingUploads, ...uploads };
        await render(<SyncScreen />);

        expect(screen.getByText(copy)).toBeTruthy();
        expect(screen.queryByText('Updates available')).toBeNull();
        expect(screen.getByTestId('sync-status-cloud').props.status).toBe(icon);
      },
    );

    it.each([
      ['uploading', 'syncing', false, 'Uploading your recordings to Fluent.'],
      ['metadata sync', 'pending', true, 'Syncing project data with Fluent.'],
      ['paused', 'paused', false, 'Upload will stay paused until you resume.'],
    ])(
      'keeps the current copy while %s',
      async (_label, pageStatus, metadataActive, copy) => {
        mockPageStatus = pageStatus;
        mockMetadataSyncActive = metadataActive;
        await render(<SyncScreen />);

        expect(screen.getByText(copy)).toBeTruthy();
        expect(screen.queryByText('Updates available')).toBeNull();
        expect(screen.getByTestId('sync-status-cloud').props.status).toBe(
          'online_syncing',
        );
      },
    );

    it('keeps the held copy and icon when held recordings are present', async () => {
      mockHeldRecordings = [
        {
          id: 'held-1',
          reason: 'removed',
          projectId: 100,
          projectName: 'Alpha',
          bookId: 1,
          bookName: 'Genesis',
          chapterNumber: 1,
          verseNumber: 5,
          granularity: 'verse',
          startChapter: null,
          startVerse: null,
          endChapter: null,
          endVerse: null,
          takeNumber: 1,
          localFilePath: 'file:///mock-document/held-1.m4a',
          durationMs: 2000,
        },
      ];
      await render(<SyncScreen />);

      expect(screen.getByText('Online · recordings held')).toBeTruthy();
      expect(screen.queryByText('Updates available')).toBeNull();
      expect(screen.getByTestId('sync-status-cloud').props.status).toBe(
        'online_pending',
      );
    });

    it('still shows all synced without a metadata error', async () => {
      mockStateType = 'normal';
      mockDisplayText = 'Last synced: Just now';
      mockPageStatus = 'allComplete';
      await render(<SyncScreen />);

      expect(screen.getByText('Online · all synced')).toBeTruthy();
      expect(
        screen.getByText('All work has been uploaded to Fluent.'),
      ).toBeTruthy();
      expect(screen.getByText('All synced')).toBeTruthy();
      expect(screen.queryByText('Updates available')).toBeNull();
      expect(screen.getByTestId('sync-status-cloud').props.status).toBe(
        'online_synced',
      );
    });
  });

  it('shows sanitized upload_error when selected takes have failed', async () => {
    mockPendingUploads = {
      ...mockPendingUploads,
      hasFailedUploads: true,
      failedCount: 1,
      failedErrorText:
        'Audio storage is currently unavailable. Try again later.',
    };
    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-failed-error')).toHaveTextContent(
      'Audio storage is currently unavailable. Try again later.',
    );
  });

  it('does not show sync-failed-error when failed uploads have no upload_error text', async () => {
    mockPendingUploads = {
      ...mockPendingUploads,
      hasFailedUploads: true,
      failedCount: 1,
      failedErrorText: null,
    };
    await render(<SyncScreen />);

    expect(screen.queryByTestId('sync-failed-error')).toBeNull();
  });

  it('shows held recordings grouped by project and chapter with playback rows (#855)', async () => {
    mockPageStatus = 'allComplete';
    mockPendingUploads = {
      ...mockPendingUploads,
      hasPendingUploads: false,
      pendingCount: 0,
      pendingChapterCount: 0,
    };
    mockHeldRecordings = [
      {
        id: 'held-1',
        reason: 'removed',
        projectId: 100,
        projectName: 'Alpha',
        bookId: 1,
        bookName: 'Genesis',
        chapterNumber: 1,
        verseNumber: 5,
        granularity: 'verse',
        startChapter: null,
        startVerse: null,
        endChapter: null,
        endVerse: null,
        takeNumber: 1,
        localFilePath: 'file:///mock-document/held-1.m4a',
        durationMs: 2000,
      },
      {
        id: 'held-2',
        reason: 'removed',
        projectId: 100,
        projectName: 'Alpha',
        bookId: 1,
        bookName: 'Genesis',
        chapterNumber: 2,
        verseNumber: 7,
        granularity: 'verse',
        startChapter: null,
        startVerse: null,
        endChapter: null,
        endVerse: null,
        takeNumber: 1,
        localFilePath: 'file:///mock-document/held-2.m4a',
        durationMs: 3000,
      },
    ];

    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-held-section')).toBeTruthy();
    expect(
      screen.getByText(
        'You were removed from Alpha. 2 recordings were not sent.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('sync-held-help')).toHaveTextContent(
      /Contact your project manager if the removal seems wrong\./,
    );
    expect(screen.getByTestId('sync-held-help')).toHaveTextContent(
      /These recordings stay on this device\./,
    );
    expect(screen.getByTestId('sync-held-chapter-100:1:1')).toBeTruthy();
    expect(screen.getByTestId('sync-held-chapter-100:1:2')).toBeTruthy();
    expect(screen.getByText('v. 5')).toBeTruthy();
    expect(screen.getByText('v. 7')).toBeTruthy();
    // Held work is not "all synced" and shows no upload-complete banner.
    expect(screen.getByText('Online · recordings held')).toBeTruthy();
    // The status cloud must not signal synced while recordings are held.
    expect(screen.getByTestId('sync-status-cloud').props.status).toBe(
      'online_pending',
    );
    expect(screen.queryByText('Online · all synced')).toBeNull();
    expect(screen.queryByText('All synced')).toBeNull();
    expect(
      screen.queryByText('All work has been uploaded to Fluent.'),
    ).toBeNull();
  });

  it('does not render the held section when nothing is held', async () => {
    await render(<SyncScreen />);

    expect(screen.queryByTestId('sync-held-section')).toBeNull();
    expect(screen.queryByTestId('sync-held-banner')).toBeNull();
  });

  it('passes an incrementing refreshKey to useHeldRecordings after Sync Now (#855)', async () => {
    await render(<SyncScreen />);
    expect(mockUseHeldRecordings).toHaveBeenCalledWith(0);

    await fireEvent.press(screen.getByTestId('sync-action-sync-now'));

    await waitFor(() => {
      const keys = mockUseHeldRecordings.mock.calls.map(([key]) => key);
      expect(keys[keys.length - 1]).toBeGreaterThan(0);
    });
  });

  it('passes an incrementing refreshKey to useHeldRecordings after Cancel (#855)', async () => {
    mockPageStatus = 'syncing';
    await render(<SyncScreen />);
    expect(mockUseHeldRecordings).toHaveBeenCalledWith(0);

    await fireEvent.press(screen.getByTestId('sync-action-cancel'));

    await waitFor(() => {
      expect(mockUseHeldRecordings).toHaveBeenLastCalledWith(1);
    });
  });

  it('shows failed upload detail while offline', async () => {
    mockIsOnline = false;
    mockIsLinkOnline = false;
    mockPendingUploads = {
      ...mockPendingUploads,
      hasPendingUploads: false,
      hasFailedUploads: true,
      failedCount: 1,
      failedErrorText:
        'Missing projectUnitId for recording (no matching chapter assignment)',
    };
    await render(<SyncScreen />);

    expect(screen.getByTestId('sync-failed-error')).toHaveTextContent(
      'Missing projectUnitId for recording (no matching chapter assignment)',
    );
    expect(screen.queryByText(/Open Sync page to retry\./)).toBeNull();
  });
});
