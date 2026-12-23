const mockGetSyncError = jest.fn();
const mockKv = new Map<string, string>();

jest.mock('@op-engineering/op-sqlite', () => ({
  Storage: jest.fn().mockImplementation(() => ({
    getItemSync: (key: string) => mockKv.get(key) ?? null,
    setItemSync: (key: string, value: string) => {
      mockKv.set(key, value);
    },
    removeItemSync: (key: string) => {
      mockKv.delete(key);
    },
  })),
}));

jest.mock('expo-router', () => ({
  useFocusEffect: () => {},
}));

jest.mock('./useConnectivity', () => ({
  useConnectivity: jest.fn(),
}));

jest.mock('./usePreferences', () => ({
  usePreferences: jest.fn(),
}));

jest.mock('./usePendingUploads', () => ({
  usePendingUploads: jest.fn(),
}));

jest.mock('./useLocalSyncHealth', () => ({
  useLocalSyncHealth: jest.fn(),
}));

jest.mock('./useReauthRequired', () => ({
  useReauthRequired: jest.fn(),
}));

jest.mock('../services/storage', () => {
  const actual = jest.requireActual('../services/storage');
  return {
    ...actual,
    getSyncError: (key: string) => mockGetSyncError(key),
  };
});

import { act, renderHook, waitFor } from '@testing-library/react-native';
import { emitMetadataSyncStatusChanged } from '../services/syncEvents';
import {
  addKnownUserId,
  clearReauthRequired,
  KV_KEYS,
  setReauthRequired,
  setUserEmail,
  setUserSync,
} from '../services/storage';
import { useConnectivity } from './useConnectivity';
import { usePreferences } from './usePreferences';
import { usePendingUploads } from './usePendingUploads';
import { useLocalSyncHealth } from './useLocalSyncHealth';
import { useReauthRequired } from './useReauthRequired';
import { useSyncStatus } from './useSyncStatus';

const mockUseConnectivity = useConnectivity as jest.MockedFunction<
  typeof useConnectivity
>;
const mockUsePreferences = usePreferences as jest.MockedFunction<
  typeof usePreferences
>;
const mockUsePendingUploads = usePendingUploads as jest.MockedFunction<
  typeof usePendingUploads
>;
const mockUseLocalSyncHealth = useLocalSyncHealth as jest.MockedFunction<
  typeof useLocalSyncHealth
>;
const mockUseReauthRequired = useReauthRequired as jest.MockedFunction<
  typeof useReauthRequired
>;

function mockOnlineWifi() {
  mockUseConnectivity.mockReturnValue({
    isOnline: true,
    isLinkOnline: true,
    isWifi: true,
    isCellular: false,
    connectionType: 'wifi',
    hasResolved: true,
    hasTransferResolved: true,
    connectivityPending: false,
    transferConnectivityPending: false,
  });
  mockUsePreferences.mockReturnValue({
    uploadOverCellular: false,
    preferences: { uploadOverCellular: false },
    setUploadOverCellular: jest.fn(),
    setPreferences: jest.fn(),
    reload: jest.fn(),
  });
}

describe('useSyncStatus cellular gate', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockKv.clear();
    mockGetSyncError.mockReturnValue(undefined);
    mockUseReauthRequired.mockReturnValue({
      reauthRequired: false,
      refreshReauthRequired: jest.fn(),
    });
    mockUsePendingUploads.mockReturnValue({
      pendingCount: 0,
      pendingChapterCount: 0,
      failedCount: 0,
      unuploadableCount: 0,
      hasPendingUploads: false,
      hasFailedUploads: false,
      hasUnuploadablePending: false,
      countsUnknown: false,
      countsRead: true,
      failedErrorText: null,
      isUploading: false,
      uploadProgress: null,
    });
    mockUseLocalSyncHealth.mockReturnValue({
      needsDownloadSync: false,
      missingTextChapters: 0,
      checking: false,
    });
  });

  it('treats cellular as offline for sync chrome when uploadOverCellular is off', async () => {
    mockUseConnectivity.mockReturnValue({
      isOnline: true,
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
      hasResolved: true,
      hasTransferResolved: true,
      connectivityPending: false,
      transferConnectivityPending: false,
    });
    mockUsePreferences.mockReturnValue({
      uploadOverCellular: false,
      preferences: { uploadOverCellular: false },
      setUploadOverCellular: jest.fn(),
      setPreferences: jest.fn(),
      reload: jest.fn(),
    });

    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.isOnline).toBe(false);
      expect(result.current.status).toBe('offline_synced');
    });
  });

  it('treats ethernet as online for sync chrome without the cellular toggle', async () => {
    mockUseConnectivity.mockReturnValue({
      isOnline: true,
      isLinkOnline: true,
      isWifi: false,
      isCellular: false,
      connectionType: 'ethernet',
      hasResolved: true,
      hasTransferResolved: true,
      connectivityPending: false,
      transferConnectivityPending: false,
    });
    mockUsePreferences.mockReturnValue({
      uploadOverCellular: false,
      preferences: { uploadOverCellular: false },
      setUploadOverCellular: jest.fn(),
      setPreferences: jest.fn(),
      reload: jest.fn(),
    });

    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.isOnline).toBe(true);
      expect(result.current.status).toBe('online_synced');
    });
  });

  it('does not report all-synced when pending counts are unknown', async () => {
    mockUsePendingUploads.mockReturnValue({
      pendingCount: 0,
      pendingChapterCount: 0,
      failedCount: 0,
      unuploadableCount: 0,
      hasPendingUploads: false,
      hasFailedUploads: false,
      hasUnuploadablePending: false,
      countsUnknown: true,
      countsRead: true,
      failedErrorText: null,
      isUploading: false,
      uploadProgress: null,
    });
    mockUseConnectivity.mockReturnValue({
      isOnline: true,
      isLinkOnline: true,
      isWifi: true,
      isCellular: false,
      connectionType: 'wifi',
      hasResolved: true,
      hasTransferResolved: true,
      connectivityPending: false,
      transferConnectivityPending: false,
    });
    mockUsePreferences.mockReturnValue({
      uploadOverCellular: false,
      preferences: { uploadOverCellular: false },
      setUploadOverCellular: jest.fn(),
      setPreferences: jest.fn(),
      reload: jest.fn(),
    });

    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.status).not.toBe('online_synced');
      expect(result.current.status).not.toBe('offline_synced');
    });
  });

  it('allows cellular when uploadOverCellular is on', async () => {
    mockUseConnectivity.mockReturnValue({
      isOnline: true,
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
      hasResolved: true,
      hasTransferResolved: true,
      connectivityPending: false,
      transferConnectivityPending: false,
    });
    mockUsePreferences.mockReturnValue({
      uploadOverCellular: true,
      preferences: { uploadOverCellular: true },
      setUploadOverCellular: jest.fn(),
      setPreferences: jest.fn(),
      reload: jest.fn(),
    });

    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.isOnline).toBe(true);
      expect(result.current.status).toBe('online_synced');
    });
  });
});

describe('useSyncStatus metadata / reauth retry work', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockKv.clear();
    mockGetSyncError.mockReturnValue(undefined);
    mockUseReauthRequired.mockReturnValue({
      reauthRequired: false,
      refreshReauthRequired: jest.fn(),
    });
    mockUsePendingUploads.mockReturnValue({
      pendingCount: 0,
      pendingChapterCount: 0,
      failedCount: 0,
      unuploadableCount: 0,
      hasPendingUploads: false,
      hasFailedUploads: false,
      hasUnuploadablePending: false,
      countsUnknown: false,
      countsRead: true,
      failedErrorText: null,
      isUploading: false,
      uploadProgress: null,
    });
    mockUseLocalSyncHealth.mockReturnValue({
      needsDownloadSync: false,
      missingTextChapters: 0,
      checking: false,
    });
    mockOnlineWifi();
  });

  it('is online_needs_sync when active-user reauth is required (empty media queues)', async () => {
    mockUseReauthRequired.mockReturnValue({
      reauthRequired: true,
      refreshReauthRequired: jest.fn(),
    });

    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe('online_needs_sync');
      expect(result.current.status).not.toBe('online_synced');
      expect(result.current.hasSyncRetryWork).toBe(true);
      // Auto-repair must stay assignee-repair-only.
      expect(result.current.needsDownloadSync).toBe(false);
    });
  });

  it('is online_needs_sync when verse text is still missing locally', async () => {
    mockUseLocalSyncHealth.mockReturnValue({
      needsDownloadSync: false,
      missingTextChapters: 1071,
      checking: false,
    });

    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe('online_needs_sync');
      expect(result.current.needsTextSync).toBe(true);
      // Home auto-repair keys off needsDownloadSync, which must stay false.
      expect(result.current.needsDownloadSync).toBe(false);
    });
  });

  it('is online_needs_sync when SYNC_ERROR_BIBLE_TEXTS is persisted', async () => {
    mockGetSyncError.mockImplementation((key: string) =>
      key === KV_KEYS.SYNC_ERROR_BIBLE_TEXTS ? 'Not Found' : undefined,
    );

    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe('online_needs_sync');
      expect(result.current.hasSyncRetryWork).toBe(true);
      expect(result.current.needsDownloadSync).toBe(false);
    });
  });

  it('is online_needs_sync when SYNC_ERROR_USER is persisted (401 / auth failure)', async () => {
    mockGetSyncError.mockImplementation((key: string) =>
      key === KV_KEYS.SYNC_ERROR_USER ? 'Unauthorized' : undefined,
    );

    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe('online_needs_sync');
      expect(result.current.hasSyncRetryWork).toBe(true);
    });
  });

  it('is online_synced when no metadata errors and no active-user reauth', async () => {
    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe('online_synced');
      expect(result.current.hasSyncRetryWork).toBe(false);
    });
  });

  it('shows Updates available after a Home pull stores a metadata error', async () => {
    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe('online_synced');
    });

    mockGetSyncError.mockImplementation((key: string) =>
      key === KV_KEYS.SYNC_ERROR_PROJECTS ? 'upstream' : undefined,
    );
    expect(result.current.status).toBe('online_synced');

    await act(() => {
      emitMetadataSyncStatusChanged();
    });

    await waitFor(() => {
      expect(result.current.status).toBe('online_needs_sync');
      expect(result.current.hasSyncRetryWork).toBe(true);
    });
  });

  it('returns to All synced after a later Home pull clears the metadata error', async () => {
    mockGetSyncError.mockImplementation((key: string) =>
      key === KV_KEYS.SYNC_ERROR_PROJECTS ? 'upstream' : undefined,
    );

    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe('online_needs_sync');
    });

    mockGetSyncError.mockReturnValue(undefined);
    expect(result.current.status).toBe('online_needs_sync');

    await act(() => {
      emitMetadataSyncStatusChanged();
    });

    await waitFor(() => {
      expect(result.current.status).toBe('online_synced');
      expect(result.current.hasSyncRetryWork).toBe(false);
    });
  });

  it('does not treat inactive-user reauth as Home retry work (active-account isolation)', async () => {
    // Drive the real hook so isolation goes through isReauthRequiredForActiveUser
    // (inactive flag set, active user clear) — not a stubbed false return.
    const { useReauthRequired: realUseReauthRequired } = jest.requireActual<
      typeof import('./useReauthRequired')
    >('./useReauthRequired');
    mockUseReauthRequired.mockImplementation(realUseReauthRequired);

    setUserSync('1', 'one@example.com');
    addKnownUserId('2');
    setUserEmail('2', 'two@example.com');
    setReauthRequired('2');

    try {
      const { result } = await renderHook(() =>
        useSyncStatus({ isSyncing: false, refreshKey: 0 }),
      );

      await waitFor(() => {
        expect(result.current.status).toBe('online_synced');
        expect(result.current.hasSyncRetryWork).toBe(false);
      });
    } finally {
      clearReauthRequired('2');
    }
  });
});

describe('useSyncStatus before reachability is known', () => {
  type Connectivity = ReturnType<typeof useConnectivity>;
  const unresolved: Connectivity = {
    isOnline: true,
    isLinkOnline: false,
    isWifi: true,
    isCellular: false,
    connectionType: 'wifi',
    hasResolved: false,
    hasTransferResolved: false,
    connectivityPending: true,
    transferConnectivityPending: true,
  };
  const resolved = (patch: Partial<Connectivity>): Connectivity => ({
    ...unresolved,
    hasResolved: true,
    hasTransferResolved: true,
    connectivityPending: false,
    transferConnectivityPending: false,
    ...patch,
  });

  beforeEach(() => {
    jest.resetAllMocks();
    mockKv.clear();
    mockGetSyncError.mockReturnValue(undefined);
    mockUseReauthRequired.mockReturnValue({
      reauthRequired: false,
      refreshReauthRequired: jest.fn(),
    });
    mockUsePendingUploads.mockReturnValue({
      pendingCount: 0,
      pendingChapterCount: 0,
      failedCount: 0,
      unuploadableCount: 0,
      hasPendingUploads: false,
      hasFailedUploads: false,
      hasUnuploadablePending: false,
      countsUnknown: false,
      countsRead: true,
      failedErrorText: null,
      isUploading: false,
      uploadProgress: null,
    });
    mockUseLocalSyncHealth.mockReturnValue({
      needsDownloadSync: false,
      missingTextChapters: 0,
      checking: false,
    });
    mockOnlineWifi();
  });

  it('shows checking, not offline, then online once /health answers', async () => {
    mockUseConnectivity.mockReturnValue(unresolved);
    const { result, rerender } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );
    expect(result.current.status).toBe('checking');
    // Still not online for anything that gates on it.
    expect(result.current.isOnline).toBe(false);

    mockUseConnectivity.mockReturnValue(resolved({ isLinkOnline: true }));
    await rerender({});
    expect(result.current.status).toBe('online_synced');
    expect(result.current.isOnline).toBe(true);
  });

  it('shows checking, then offline once /health fails', async () => {
    mockUseConnectivity.mockReturnValue(unresolved);
    const { result, rerender } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );
    expect(result.current.status).toBe('checking');

    mockUseConnectivity.mockReturnValue(
      resolved({ isOnline: false, isLinkOnline: true }),
    );
    await rerender({});
    expect(result.current.status).toBe('offline_synced');
  });

  it('keeps checking while /health said online but the link is unknown', async () => {
    mockUseConnectivity.mockReturnValue({
      ...unresolved,
      hasResolved: true,
      connectivityPending: false,
    });
    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );
    expect(result.current.status).toBe('checking');
    expect(result.current.isOnline).toBe(false);
  });

  it('is offline as soon as /health fails, before the link answers', async () => {
    mockUseConnectivity.mockReturnValue({
      ...unresolved,
      isOnline: false,
      hasResolved: true,
      connectivityPending: false,
    });
    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );
    expect(result.current.status).toBe('offline_synced');
  });

  it('keeps checking when only the transport snapshot says no link', async () => {
    // NetInfo's first `unknown` state reads as no link; that isn't offline.
    mockUseConnectivity.mockReturnValue({
      ...unresolved,
      isLinkOnline: false,
      hasTransferResolved: true,
      transferConnectivityPending: false,
    });
    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );
    expect(result.current.status).toBe('checking');
  });

  it('is offline with pending uploads once a down link is reported', async () => {
    mockUseConnectivity.mockReturnValue(
      resolved({ isOnline: false, isLinkOnline: false }),
    );
    mockUsePendingUploads.mockReturnValue({
      pendingCount: 2,
      pendingChapterCount: 1,
      failedCount: 0,
      unuploadableCount: 0,
      hasPendingUploads: true,
      hasFailedUploads: false,
      hasUnuploadablePending: false,
      countsUnknown: false,
      countsRead: true,
      failedErrorText: null,
      isUploading: false,
      uploadProgress: null,
    });
    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );
    expect(result.current.status).toBe('offline_pending');
  });

  it('shows pending uploads once reachability resolves', async () => {
    mockUseConnectivity.mockReturnValue(unresolved);
    mockUsePendingUploads.mockReturnValue({
      pendingCount: 0,
      pendingChapterCount: 0,
      failedCount: 0,
      unuploadableCount: 0,
      hasPendingUploads: false,
      hasFailedUploads: false,
      hasUnuploadablePending: false,
      countsUnknown: true,
      countsRead: true,
      failedErrorText: null,
      isUploading: false,
      uploadProgress: null,
    });
    const { result, rerender } = await renderHook(() =>
      useSyncStatus({ isSyncing: false, refreshKey: 0 }),
    );
    expect(result.current.status).toBe('checking');

    mockUseConnectivity.mockReturnValue(resolved({ isLinkOnline: true }));
    await rerender({});
    // Unknown counts still never read as all synced.
    expect(result.current.status).toBe('online_pending');
  });

  it.each([
    ['online', resolved({ isLinkOnline: true })],
    ['offline', resolved({ isOnline: false, isLinkOnline: false })],
  ])(
    'stays checking while %s until the first count read lands (#1002)',
    async (_label, connectivity) => {
      mockUseConnectivity.mockReturnValue(connectivity);
      const counts = {
        pendingCount: 2,
        pendingChapterCount: 1,
        failedCount: 0,
        unuploadableCount: 0,
        hasPendingUploads: true,
        hasFailedUploads: false,
        hasUnuploadablePending: false,
        countsUnknown: false,
        failedErrorText: null,
        isUploading: false,
        uploadProgress: null,
      };
      mockUsePendingUploads.mockReturnValue({
        ...counts,
        pendingCount: 0,
        pendingChapterCount: 0,
        hasPendingUploads: false,
        countsRead: false,
      });
      const { result, rerender } = await renderHook(() =>
        useSyncStatus({ isSyncing: false, refreshKey: 0 }),
      );
      expect(result.current.status).toBe('checking');

      mockUsePendingUploads.mockReturnValue({ ...counts, countsRead: true });
      await rerender({});
      expect(result.current.status).not.toBe('checking');
      expect(result.current.status).toMatch(/_pending$/);
    },
  );

  it('still shows a running sync while the counts are unread (#1002)', async () => {
    mockUseConnectivity.mockReturnValue(resolved({ isLinkOnline: true }));
    mockUsePendingUploads.mockReturnValue({
      pendingCount: 0,
      pendingChapterCount: 0,
      failedCount: 0,
      unuploadableCount: 0,
      hasPendingUploads: false,
      hasFailedUploads: false,
      hasUnuploadablePending: false,
      countsUnknown: false,
      countsRead: false,
      failedErrorText: null,
      isUploading: false,
      uploadProgress: null,
    });
    const { result } = await renderHook(() =>
      useSyncStatus({ isSyncing: true, refreshKey: 0 }),
    );
    expect(result.current.status).toBe('online_syncing');
  });
});
