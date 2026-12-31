import { renderHook, act, waitFor } from '@testing-library/react-native';
import { usePrepareOfflineDownload } from './usePrepareOfflineDownload';
import type {
  PrepareOfflineCatalog,
  PrepareOfflineResourceManifestItem,
} from '../types/prepareOffline/types';
import { TRANSFER_OFFLINE_MESSAGE } from '../constants/messages';

const MANIFEST_MEMBER: PrepareOfflineResourceManifestItem = {
  id: 'source-bible-audio-MRK-1',
  tier: 1,
  kind: 'audio',
  resourceName: 'Source Bible Audio',
  label: 'Audio',
  required: true,
  removable: false,
  bytesTotal: 1024,
  sourceUrl: 'https://example.com/audio.mp3',
  fileExt: 'mp3',
  languageCode: 'eng',
  bookCode: 'MRK',
  startChapter: 1,
  endChapter: 1,
};

const mockStart = jest.fn();
const mockPause = jest.fn();
const mockResume = jest.fn();
const mockCancel = jest.fn();
const mockRefresh = jest.fn();
const mockIsUserPausedItem = jest.fn<
  boolean,
  [{ id: string; userId?: number }]
>(() => false);

let mockSnapshot = {
  items: [] as {
    id: string;
    tier: 1;
    label: string;
    progress: number;
    status: string;
    projectId: number;
    userId?: number;
  }[],
  completedCount: 0,
  totalCount: 0,
  aggregateProgress: 0,
};

let mockWorkerState: 'idle' | 'downloading' | 'paused' | 'cancelled' = 'idle';

let mockConnectivity = {
  isOnline: true,
  isLinkOnline: true,
  isWifi: true,
  isCellular: false,
  connectionType: 'wifi',
  hasResolved: true,
  hasTransferResolved: true,
  connectivityPending: false,
  transferConnectivityPending: false,
};

jest.mock('./useDownloadQueue', () => ({
  useDownloadQueue: () => ({
    snapshot: mockSnapshot,
    workerSessionState: mockWorkerState,
    isUserPausedItem: mockIsUserPausedItem,
    start: mockStart,
    pause: mockPause,
    resume: mockResume,
    cancel: mockCancel,
    refresh: mockRefresh,
  }),
}));

jest.mock('./useConnectivity', () => ({
  useConnectivity: () => mockConnectivity,
}));

jest.mock('./usePreferences', () => ({
  usePreferences: () => ({
    uploadOverCellular: false,
    preferences: { uploadOverCellular: false },
    setUploadOverCellular: jest.fn(),
    setPreferences: jest.fn(),
    reload: jest.fn(),
  }),
}));

jest.mock('../services/prepareOfflineDownload', () => ({
  enqueuePrepareOfflineDownload: jest.fn(() =>
    Promise.resolve(['tier-1-source-bible-text']),
  ),
}));

jest.mock('../services/prepareOfflineResources', () => ({
  hydratePrepareOfflineTextContent: jest.fn(async (_projectId, items) => items),
  persistSourceAudioMetaForManifestContexts: jest.fn(async () => undefined),
}));

jest.mock('../services/sync', () => ({
  syncBibleTextsForChapters: jest.fn(async () => undefined),
}));

jest.mock('../services/storage', () => ({
  setPrepareOfflineDownloadStarted: jest.fn(),
  getPrepareOfflineDownloadStarted: jest.fn(() => false),
}));

jest.mock('../db/repository', () => ({
  getResumableDownloadItems: jest.fn(() =>
    Promise.resolve([
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0,
        status: 'queued',
        projectId: 1,
      },
    ]),
  ),
  getDownloadedResourcesByProject: jest.fn(() => Promise.resolve([])),
  cancelProjectDownloadTransfers: jest.fn(() => Promise.resolve()),
}));

const catalog: PrepareOfflineCatalog = {
  items: [
    {
      id: 'tier-1-source-bible-text',
      tier: 1,
      kind: 'text',
      groupName: 'Source Bible',
      label: 'Text',
      bytes: 1024,
      status: 'selected',
      required: true,
      removable: false,
      manifestMembers: [MANIFEST_MEMBER],
    },
  ],
  groups: [],
};

describe('usePrepareOfflineDownload', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const { syncBibleTextsForChapters } = jest.requireMock('../services/sync');
    const {
      hydratePrepareOfflineTextContent,
      persistSourceAudioMetaForManifestContexts,
    } = jest.requireMock('../services/prepareOfflineResources');
    const { enqueuePrepareOfflineDownload } = jest.requireMock(
      '../services/prepareOfflineDownload',
    );
    const {
      getDownloadedResourcesByProject,
      getResumableDownloadItems,
      cancelProjectDownloadTransfers,
    } = jest.requireMock('../db/repository');
    const { getPrepareOfflineDownloadStarted } = jest.requireMock(
      '../services/storage',
    );
    syncBibleTextsForChapters.mockReset().mockResolvedValue(undefined);
    hydratePrepareOfflineTextContent
      .mockReset()
      .mockImplementation(async (_projectId: number, items: unknown) => items);
    persistSourceAudioMetaForManifestContexts
      .mockReset()
      .mockResolvedValue(undefined);
    enqueuePrepareOfflineDownload
      .mockReset()
      .mockResolvedValue(['tier-1-source-bible-text']);
    getDownloadedResourcesByProject.mockReset().mockResolvedValue([]);
    getResumableDownloadItems.mockReset().mockResolvedValue([
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0,
        status: 'queued',
        projectId: 1,
      },
    ]);
    cancelProjectDownloadTransfers.mockReset().mockResolvedValue(undefined);
    getPrepareOfflineDownloadStarted.mockReset().mockReturnValue(false);
    mockSnapshot = {
      items: [],
      completedCount: 0,
      totalCount: 0,
      aggregateProgress: 0,
    };
    mockWorkerState = 'idle';
    mockConnectivity = {
      isOnline: true,
      isLinkOnline: true,
      isWifi: true,
      isCellular: false,
      connectionType: 'wifi',
      hasResolved: true,
      hasTransferResolved: true,
      connectivityPending: false,
      transferConnectivityPending: false,
    };
    mockStart.mockResolvedValue({ ok: true });
    mockPause.mockResolvedValue(undefined);
    mockIsUserPausedItem.mockReset().mockReturnValue(false);
    mockResume.mockResolvedValue({ ok: true });
    mockCancel.mockImplementation(
      async (_scope?: unknown, beforeRelease?: () => Promise<void>) => {
        await beforeRelease?.();
        return true;
      },
    );
    mockRefresh.mockResolvedValue(undefined);
  });

  it('starts in idle session', async () => {
    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    expect(result.current.session).toBe('idle');
  });

  it('shows downloading session immediately when handleDownload starts', async () => {
    const { syncBibleTextsForChapters } = jest.requireMock('../services/sync');
    let resolveSync: (() => void) | undefined;
    syncBibleTextsForChapters.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveSync = resolve;
        }),
    );

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    let downloadPromise!: Promise<void>;
    await act(() => {
      downloadPromise = result.current.handleDownload();
    });

    expect(result.current.session).toBe('downloading');
    expect(result.current.busy).toBe(false);

    await act(async () => {
      resolveSync?.();
      await downloadPromise;
    });
  });

  it('runs a cancel tapped during kickoff after enqueue finishes without starting the worker', async () => {
    const { syncBibleTextsForChapters } = jest.requireMock('../services/sync');
    let resolveSync: (() => void) | undefined;
    syncBibleTextsForChapters.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveSync = resolve;
        }),
    );

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    let downloadPromise!: Promise<void>;
    await act(() => {
      downloadPromise = result.current.handleDownload();
    });

    expect(result.current.session).toBe('downloading');

    await act(async () => {
      await result.current.cancel();
    });

    await act(async () => {
      resolveSync?.();
      await downloadPromise;
    });

    expect(mockStart).not.toHaveBeenCalled();
    expect(mockCancel).toHaveBeenCalled();
  });

  it('runs a pause tapped during kickoff after enqueue finishes without starting the worker', async () => {
    const { syncBibleTextsForChapters } = jest.requireMock('../services/sync');
    let resolveSync: (() => void) | undefined;
    syncBibleTextsForChapters.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveSync = resolve;
        }),
    );

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    let downloadPromise!: Promise<void>;
    await act(() => {
      downloadPromise = result.current.handleDownload();
    });

    expect(result.current.session).toBe('downloading');

    await act(async () => {
      await result.current.pause();
    });

    await act(async () => {
      resolveSync?.();
      await downloadPromise;
    });

    expect(mockStart).not.toHaveBeenCalled();
    expect(mockPause).toHaveBeenCalled();
  });

  it('transitions to downloading after handleDownload', async () => {
    mockWorkerState = 'downloading';
    mockSnapshot.items = [
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.1,
        status: 'queued',
        projectId: 1,
      },
    ];

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    await waitFor(() => {
      expect(result.current.session).toBe('downloading');
    });
    expect(mockStart).toHaveBeenCalled();
  });

  it('explains a download rejected by the worker without a transport error', async () => {
    mockStart.mockResolvedValueOnce({ ok: false });
    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => result.current.handleDownload());

    expect(result.current.session).toBe('idle');
    expect(result.current.downloadErrorMessage).toBe(
      'Could not start the download. Try again.',
    );
    expect(result.current.transportBlocked).toBe(false);
  });

  it('transitions to paused when worker is paused', async () => {
    mockWorkerState = 'paused';
    mockSnapshot.items = [
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.5,
        status: 'paused',
        projectId: 1,
      },
    ];

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await waitFor(() => {
      expect(result.current.session).toBe('paused');
    });
  });

  it.each(['resume', 'cancel'] as const)(
    'restores queued-only manual pause across A → B → A for %s',
    async action => {
      const queueRow = {
        id: MANIFEST_MEMBER.id,
        tier: 1 as const,
        label: 'Audio',
        progress: 0.5,
        status: 'queued',
        projectId: 1,
        userId: 42,
      };
      mockSnapshot = { ...mockSnapshot, items: [queueRow] };
      mockWorkerState = 'paused';
      let userId = 42;
      const { result, rerender } = await renderHook(() =>
        usePrepareOfflineDownload({
          projectId: 1,
          userId,
          catalog,
          selectedItems: catalog.items,
          canDownload: true,
          bibleTextChapters: [],
          manifestContexts: [],
        }),
      );
      expect(result.current.session).toBe('paused');

      mockWorkerState = 'idle';
      mockSnapshot = {
        ...mockSnapshot,
        items: [{ ...queueRow, id: 'b-row', userId: 77 }],
      };
      mockIsUserPausedItem.mockImplementation(
        (item?: { id: string; userId?: number }) =>
          item?.id === queueRow.id && item.userId === 42,
      );
      userId = 77;
      await rerender(undefined);
      expect(result.current.session).toBe('idle');

      mockSnapshot = { ...mockSnapshot, items: [queueRow] };
      userId = 42;
      await rerender(undefined);
      expect(result.current.session).toBe('paused');
      expect(result.current.catalogWithProgress.items[0].progress).toBe(0.5);
      expect(mockResume).not.toHaveBeenCalled();
      expect(mockStart).not.toHaveBeenCalled();

      await act(async () => result.current.handleDownload());
      expect(mockStart).not.toHaveBeenCalled();
      await act(async () => result.current[action]());
      expect(
        action === 'resume' ? mockResume : mockCancel,
      ).toHaveBeenCalledWith({ projectId: 1, userId: 42 });
      mockIsUserPausedItem.mockReset().mockReturnValue(false);
    },
  );

  it.each([false, true])(
    'ignores a late Cancel after switching accounts (result %s)',
    async cancelled => {
      const a = {
        id: 'a',
        tier: 1 as const,
        label: 'A',
        progress: 0.5,
        status: 'queued',
        projectId: 1,
        userId: 42,
      };
      mockSnapshot = { ...mockSnapshot, items: [a] };
      mockIsUserPausedItem.mockImplementation(item => item.id === a.id);
      let finishCancel!: (value: boolean) => void;
      mockCancel.mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            finishCancel = resolve;
          }),
      );
      let userId = 42;
      const { result, rerender } = await renderHook(() =>
        usePrepareOfflineDownload({
          projectId: 1,
          userId,
          catalog,
          selectedItems: catalog.items,
          canDownload: true,
          bibleTextChapters: [],
          manifestContexts: [],
        }),
      );
      expect(result.current.session).toBe('paused');
      let pending!: Promise<void>;
      await act(async () => {
        pending = result.current.cancel();
      });
      expect(mockCancel).toHaveBeenCalledWith({ projectId: 1, userId: 42 });

      userId = 77;
      mockSnapshot = {
        ...mockSnapshot,
        items: [{ ...a, id: 'b', userId, status: 'downloading' }],
      };
      await rerender(undefined);
      expect(result.current.session).toBe('downloading');
      await act(async () => {
        finishCancel(cancelled);
        await pending;
      });
      expect(result.current.session).toBe('downloading');
      expect(result.current.busy).toBe(false);
      expect(
        jest.requireMock('../db/repository').cancelProjectDownloadTransfers,
      ).not.toHaveBeenCalled();
    },
  );

  it('returns to idle after cancel without resetting forceIdle for queued rows', async () => {
    mockSnapshot.items = [
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.5,
        status: 'cancelled',
        projectId: 1,
      },
      {
        id: 'tier-1-source-bible-audio',
        tier: 1,
        label: 'Audio',
        progress: 0,
        status: 'queued',
        projectId: 1,
      },
    ];

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.cancel();
    });

    expect(result.current.session).toBe('idle');
    expect(mockCancel).toHaveBeenCalled();
    expect(
      jest.requireMock('../db/repository').cancelProjectDownloadTransfers,
    ).toHaveBeenCalledWith(1, 42);
  });

  it('cancels the project rows before the worker releases waiting starts', async () => {
    const events: string[] = [];
    jest
      .requireMock('../db/repository')
      .cancelProjectDownloadTransfers.mockImplementation(async () => {
        events.push('project-cancelled');
      });
    mockCancel.mockImplementationOnce(
      async (_scope?: unknown, beforeRelease?: () => Promise<void>) => {
        await beforeRelease?.();
        events.push('released');
        return true;
      },
    );
    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.cancel();
    });

    expect(events).toEqual(['project-cancelled', 'released']);
  });

  it.each([
    ['project', { projectId: 2, userId: 42 }],
    ['account', { projectId: 1, userId: 77 }],
  ])(
    'skips the project cancel when the %s changes before beforeRelease runs',
    async (_label, nextProps) => {
      let runBeforeRelease!: () => void;
      const gate = new Promise<void>(resolve => {
        runBeforeRelease = resolve;
      });
      const released = jest.fn();
      mockCancel.mockImplementationOnce(
        async (_scope?: unknown, beforeRelease?: () => Promise<void>) => {
          await gate;
          await beforeRelease!();
          released();
          return true;
        },
      );
      const { result, rerender } = await renderHook(
        (props: { projectId: number; userId: number }) =>
          usePrepareOfflineDownload({
            ...props,
            catalog,
            selectedItems: catalog.items,
            canDownload: true,
            bibleTextChapters: [],
            manifestContexts: [],
          }),
        { initialProps: { projectId: 1, userId: 42 } },
      );
      let pending!: Promise<void>;
      await act(async () => {
        pending = result.current.cancel();
      });

      await rerender(nextProps);
      await act(async () => {
        runBeforeRelease();
        await pending;
      });

      expect(released).toHaveBeenCalledTimes(1);
      expect(
        jest.requireMock('../db/repository').cancelProjectDownloadTransfers,
      ).not.toHaveBeenCalled();
    },
  );

  it('stays idle when worker is paused for a different project', async () => {
    mockWorkerState = 'paused';
    mockSnapshot.items = [
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.5,
        status: 'paused',
        projectId: 99,
      },
    ];

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    expect(result.current.session).toBe('idle');
  });

  it('stays idle with queued rows when worker is idle (no fake pause controls)', async () => {
    mockWorkerState = 'idle';
    mockSnapshot.items = [
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0,
        status: 'queued',
        projectId: 1,
      },
    ];

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    expect(result.current.session).toBe('idle');
  });

  it('sets busy while pause is in flight', async () => {
    let resolvePause: () => void = () => undefined;
    mockPause.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolvePause = resolve;
        }),
    );

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(() => {
      void result.current.pause();
    });

    await waitFor(() => {
      expect(result.current.busy).toBe(true);
    });

    await act(async () => {
      resolvePause();
    });

    await waitFor(() => {
      expect(result.current.busy).toBe(false);
    });
  });

  it('ignores concurrent pause invocations while one is in flight', async () => {
    let resolvePause: () => void = () => undefined;
    mockPause.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolvePause = resolve;
        }),
    );

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(() => {
      void result.current.pause();
      void result.current.pause();
    });

    await waitFor(() => {
      expect(result.current.busy).toBe(true);
    });
    expect(mockPause).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePause();
    });

    await waitFor(() => {
      expect(result.current.busy).toBe(false);
    });
  });

  it('transitions to complete when session started and all selected items finish', async () => {
    const { getDownloadedResourcesByProject } =
      jest.requireMock('../db/repository');

    const { result, rerender } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    // The text lands as downloaded and the queue drains. A new snapshot object
    // makes the hook re-read the downloaded rows.
    getDownloadedResourcesByProject.mockResolvedValue([
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 1,
        status: 'completed',
        projectId: 1,
        userId: 42,
      },
    ]);
    mockSnapshot = { ...mockSnapshot, items: [] };
    await rerender(undefined);

    await waitFor(() => {
      expect(result.current.session).toBe('complete');
    });
    expect(result.current.inventoryRefreshSignal).toBe('1');
  });

  it('restores complete session on mount when download started and all items are on device', async () => {
    const { getDownloadedResourcesByProject } =
      jest.requireMock('../db/repository');
    const { getPrepareOfflineDownloadStarted } = jest.requireMock(
      '../services/storage',
    );

    getPrepareOfflineDownloadStarted.mockReturnValue(true);
    getDownloadedResourcesByProject.mockResolvedValue([
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 1,
        status: 'completed',
        projectId: 1,
        userId: 42,
      },
    ]);

    const completedCatalog: PrepareOfflineCatalog = {
      items: [{ ...catalog.items[0], status: 'completed' }],
      groups: [],
    };

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog: completedCatalog,
        selectedItems: completedCatalog.items,
        canDownload: false,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await waitFor(() => {
      expect(result.current.session).toBe('complete');
    });
  });

  it('keeps inventoryRefreshSignal stable while queue progress updates', async () => {
    const multiItemCatalog: PrepareOfflineCatalog = {
      items: [
        catalog.items[0],
        {
          id: 'tier-1-source-bible-audio',
          tier: 1,
          kind: 'audio',
          groupName: 'Source Bible Audio',
          label: 'Audio',
          bytes: 2048,
          status: 'selected',
          required: true,
          removable: false,
          manifestMembers: [MANIFEST_MEMBER],
        },
      ],
      groups: [],
    };

    mockWorkerState = 'downloading';
    mockSnapshot = {
      items: [
        {
          id: 'tier-1-source-bible-text',
          tier: 1,
          label: 'Text',
          progress: 0.25,
          status: 'downloading',
          projectId: 1,
        },
        {
          id: 'tier-1-source-bible-audio',
          tier: 1,
          label: 'Audio',
          progress: 0,
          status: 'queued',
          projectId: 1,
        },
      ],
      completedCount: 0,
      totalCount: 2,
      aggregateProgress: 0.125,
    };

    const { result, rerender } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog: multiItemCatalog,
        selectedItems: multiItemCatalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await waitFor(() => {
      expect(result.current.session).toBe('downloading');
    });
    expect(result.current.inventoryRefreshSignal).toBe('0');

    mockSnapshot = {
      ...mockSnapshot,
      completedCount: 1,
      aggregateProgress: 0.5,
    };
    await rerender(undefined);

    expect(result.current.session).toBe('downloading');
    expect(result.current.inventoryRefreshSignal).toBe('0');
  });

  it('enqueues newly selected items even when the raw canDownload prop is stale/false, as long as canDownloadNow is true', async () => {
    // Regression test: after a cancel, `canDownload` (the raw prop, driven
    // by the mock-status catalog) can be false while `canDownloadNow`
    // (which also checks the real queue via hasResumableQueueWork) is true.
    // handleDownload() must gate enqueuePrepareOfflineDownload on
    // canDownloadNow, not the raw canDownload prop — otherwise newly
    // selected resources never get written to download_queue and nothing
    // new starts downloading (#147 QA bug 3).
    const { enqueuePrepareOfflineDownload } = jest.requireMock(
      '../services/prepareOfflineDownload',
    );

    mockSnapshot.items = [
      {
        id: 'tier-1-source-bible-audio',
        tier: 1,
        label: 'Audio',
        progress: 0,
        status: 'cancelled',
        projectId: 1,
      },
    ];

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: false, // stale mock-status value, as it would be post-cancel
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    expect(result.current.canDownload).toBe(true);

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(enqueuePrepareOfflineDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 42,
        projectId: 1,
        items: catalog.items,
      }),
    );
  });

  it('blocks download when transport is not allowed on cellular', async () => {
    mockConnectivity = {
      isOnline: true,
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
      hasResolved: true,
      hasTransferResolved: true,
      connectivityPending: false,
      transferConnectivityPending: false,
    };

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    expect(result.current.transportBlocked).toBe(true);
    expect(result.current.canDownload).toBe(false);
    expect(result.current.transportBlockedMessage).toContain('WiFi');
  });

  it('does not enqueue or start when handleDownload is invoked on cellular with toggle off', async () => {
    const { enqueuePrepareOfflineDownload } = jest.requireMock(
      '../services/prepareOfflineDownload',
    );
    mockConnectivity = {
      isOnline: true,
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
      hasResolved: true,
      hasTransferResolved: true,
      connectivityPending: false,
      transferConnectivityPending: false,
    };

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(enqueuePrepareOfflineDownload).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('surfaces a retryable footer error when bible text sync fails during prepare', async () => {
    const { syncBibleTextsForChapters } = jest.requireMock('../services/sync');
    const { enqueuePrepareOfflineDownload } = jest.requireMock(
      '../services/prepareOfflineDownload',
    );
    syncBibleTextsForChapters.mockRejectedValueOnce(new Error('sync down'));

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [{ bibleId: 10, bookId: 1, chapterNumber: 1 }],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(enqueuePrepareOfflineDownload).not.toHaveBeenCalled();
    expect(result.current.transportBlocked).toBe(false);
    expect(result.current.canDownload).toBe(true);
    expect(result.current.downloadErrorMessage).toContain(
      'Could not prepare Bible text',
    );

    syncBibleTextsForChapters.mockResolvedValueOnce(undefined);
    await act(async () => {
      await result.current.handleDownload();
    });

    expect(syncBibleTextsForChapters).toHaveBeenCalledTimes(2);
    expect(enqueuePrepareOfflineDownload).toHaveBeenCalledTimes(1);
    expect(result.current.downloadErrorMessage).toBeUndefined();
  });

  it('surfaces a retryable footer error when text hydration fails during prepare', async () => {
    const { hydratePrepareOfflineTextContent } = jest.requireMock(
      '../services/prepareOfflineResources',
    );
    const { enqueuePrepareOfflineDownload } = jest.requireMock(
      '../services/prepareOfflineDownload',
    );
    hydratePrepareOfflineTextContent.mockRejectedValueOnce(
      new Error('No content returned for text item x'),
    );

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(enqueuePrepareOfflineDownload).not.toHaveBeenCalled();
    expect(result.current.transportBlocked).toBe(false);
    expect(result.current.canDownload).toBe(true);
    expect(result.current.downloadErrorMessage).toContain(
      'Could not load resource content',
    );

    hydratePrepareOfflineTextContent.mockImplementationOnce(
      async (_projectId: number, items: unknown) => items,
    );
    await act(async () => {
      await result.current.handleDownload();
    });

    expect(hydratePrepareOfflineTextContent).toHaveBeenCalledTimes(2);
    expect(enqueuePrepareOfflineDownload).toHaveBeenCalledTimes(1);
    expect(result.current.downloadErrorMessage).toBeUndefined();
  });

  it('surfaces a retryable footer error when enqueue throws during prepare', async () => {
    const { enqueuePrepareOfflineDownload } = jest.requireMock(
      '../services/prepareOfflineDownload',
    );
    enqueuePrepareOfflineDownload.mockRejectedValueOnce(
      new Error('queue write failed'),
    );

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(result.current.transportBlocked).toBe(false);
    expect(result.current.canDownload).toBe(true);
    expect(result.current.downloadErrorMessage).toContain(
      'Could not start the download',
    );

    enqueuePrepareOfflineDownload.mockResolvedValueOnce(undefined);
    await act(async () => {
      await result.current.handleDownload();
    });

    expect(enqueuePrepareOfflineDownload).toHaveBeenCalledTimes(2);
    expect(result.current.downloadErrorMessage).toBeUndefined();
  });

  it('continues download when source-audio meta persist throws unexpectedly', async () => {
    const { persistSourceAudioMetaForManifestContexts } = jest.requireMock(
      '../services/prepareOfflineResources',
    );
    const { enqueuePrepareOfflineDownload } = jest.requireMock(
      '../services/prepareOfflineDownload',
    );
    persistSourceAudioMetaForManifestContexts.mockRejectedValueOnce(
      new Error('unexpected meta failure'),
    );

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(enqueuePrepareOfflineDownload).toHaveBeenCalledTimes(1);
    expect(result.current.downloadErrorMessage).toBeUndefined();
    expect(result.current.transportBlocked).toBe(false);
  });

  it('persists source-audio meta from manifestContexts at download time', async () => {
    const { persistSourceAudioMetaForManifestContexts } = jest.requireMock(
      '../services/prepareOfflineResources',
    );
    const contexts = [
      {
        languageCode: 'eng',
        bookCode: 'MRK',
        bookId: 20,
        startChapter: 1,
        endChapter: 2,
        bibleId: 10,
      },
    ];

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: contexts,
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(persistSourceAudioMetaForManifestContexts).toHaveBeenCalledWith(
      1,
      contexts,
    );
  });

  it('does not resume when handleResume is invoked on cellular with toggle off', async () => {
    mockConnectivity = {
      isOnline: true,
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
      hasResolved: true,
      hasTransferResolved: true,
      connectivityPending: false,
      transferConnectivityPending: false,
    };

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.resume();
    });

    expect(mockResume).not.toHaveBeenCalled();
  });

  it('surfaces a message when resume is rejected by the transfer gate', async () => {
    mockResume.mockResolvedValue({ ok: false, gate: 'waiting_wifi' });

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.resume();
    });

    expect(mockResume).toHaveBeenCalled();
    expect(result.current.transportBlocked).toBe(true);
    expect(result.current.transportBlockedMessage).toContain('WiFi');
  });

  it('does not treat Fluent health-down as transport offline while the link is up', async () => {
    mockConnectivity = {
      isOnline: false,
      isLinkOnline: true,
      isWifi: true,
      isCellular: false,
      connectionType: 'wifi',
      hasResolved: true,
      hasTransferResolved: true,
      connectivityPending: false,
      transferConnectivityPending: false,
    };

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    expect(result.current.transportBlocked).toBe(false);
    expect(result.current.transportBlockedMessage).toBeUndefined();
  });

  it('does not show the waiting-WiFi message while connectivity is still resolving', async () => {
    mockConnectivity = {
      isOnline: true,
      isLinkOnline: true,
      isWifi: true,
      isCellular: false,
      connectionType: 'wifi',
      hasResolved: false,
      hasTransferResolved: false,
      connectivityPending: true,
      transferConnectivityPending: true,
    };

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    expect(result.current.canDownload).toBe(false);
    expect(result.current.transportBlocked).toBe(true);
    expect(result.current.transportBlockedMessage).toBeUndefined();
  });

  it('shows the offline message when prepare download is blocked without a link', async () => {
    mockConnectivity = {
      isOnline: false,
      isLinkOnline: false,
      isWifi: false,
      isCellular: false,
      connectionType: 'none',
      hasResolved: true,
      hasTransferResolved: true,
      connectivityPending: false,
      transferConnectivityPending: false,
    };

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    expect(result.current.transportBlocked).toBe(true);
    expect(result.current.canDownload).toBe(false);
    expect(result.current.transportBlockedMessage).toBe(
      TRANSFER_OFFLINE_MESSAGE,
    );
    expect(result.current.transportBlockedMessage).not.toContain('WiFi');
  });

  it('rolls back and surfaces a message when start is blocked after enqueue', async () => {
    const { cancelProjectDownloadTransfers } =
      jest.requireMock('../db/repository');
    mockStart.mockResolvedValue({ ok: false, gate: 'waiting_wifi' });

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(cancelProjectDownloadTransfers).toHaveBeenCalledWith(1, 42);
    expect(result.current.transportBlocked).toBe(true);
    expect(result.current.transportBlockedMessage).toContain('WiFi');
    expect(result.current.session).toBe('idle');
    const { setPrepareOfflineDownloadStarted } = jest.requireMock(
      '../services/storage',
    );
    expect(setPrepareOfflineDownloadStarted).not.toHaveBeenCalled();
  });

  it('clears a start-gate transport error when the session changes', async () => {
    mockStart.mockResolvedValue({ ok: false, gate: 'waiting_wifi' });

    const { result, rerender } = await renderHook(
      ({ projectId }: { projectId: number }) =>
        usePrepareOfflineDownload({
          projectId,
          userId: 42,
          catalog,
          selectedItems: catalog.items,
          canDownload: true,
          bibleTextChapters: [],
          manifestContexts: [],
        }),
      { initialProps: { projectId: 1 } },
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(result.current.transportBlocked).toBe(true);

    await rerender({ projectId: 2 });

    expect(result.current.transportBlocked).toBe(false);
    expect(result.current.transportBlockedMessage).toBeUndefined();
  });

  it('clears a start-gate transport error when connectivity changes', async () => {
    mockStart.mockResolvedValue({ ok: false, gate: 'waiting_wifi' });

    const { result, rerender } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(result.current.transportBlocked).toBe(true);

    mockConnectivity = {
      ...mockConnectivity,
      connectionType: 'ethernet',
    };
    await rerender({});

    expect(result.current.transportBlocked).toBe(false);
    expect(result.current.transportBlockedMessage).toBeUndefined();
  });

  it('uses full catalog size for download button label after cancel', async () => {
    mockSnapshot.items = [
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.5,
        status: 'cancelled',
        projectId: 1,
      },
    ];

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog,
        selectedItems: catalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await waitFor(() => {
      expect(result.current.downloadButtonLabel).toBe('Download 1 KB');
    });
  });

  it('keeps Download disabled for unassigned zero-chapter selection even with leftover resumable queue rows', async () => {
    // #580 / B.7: leftover queued/cancelled/failed/paused rows must not
    // enable Download when pendingBytes is 0 (no chapter selected). Resume
    // those rows through pause/resume controls instead.
    mockSnapshot.items = [
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.25,
        status: 'cancelled',
        projectId: 1,
      },
      {
        id: 'tier-1-source-bible-audio',
        tier: 1,
        label: 'Audio',
        progress: 0,
        status: 'queued',
        projectId: 1,
      },
    ];

    const emptyCatalog: PrepareOfflineCatalog = { items: [], groups: [] };

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog: emptyCatalog,
        selectedItems: [],
        canDownload: false,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    expect(result.current.canDownload).toBe(false);
    expect(result.current.downloadButtonLabel).toBe('Download 0 B');
  });

  it('does not start the worker when Download is tapped with zero pending bytes and leftover queue', async () => {
    const { enqueuePrepareOfflineDownload } = jest.requireMock(
      '../services/prepareOfflineDownload',
    );

    mockSnapshot.items = [
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0,
        status: 'cancelled',
        projectId: 1,
      },
    ];

    const emptyCatalog: PrepareOfflineCatalog = { items: [], groups: [] };

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog: emptyCatalog,
        selectedItems: [],
        canDownload: false,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(enqueuePrepareOfflineDownload).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
    expect(result.current.canDownload).toBe(false);
  });

  it('fail-before/pass-after: footer totals use merged selected summary after completed size recovery (#756)', async () => {
    const { getDownloadedResourcesByProject } =
      jest.requireMock('../db/repository');

    const unknownMember: PrepareOfflineResourceManifestItem = {
      id: 'ref-img-1',
      tier: 3,
      kind: 'image',
      resourceName: 'Reference Images',
      label: 'Image',
      required: false,
      removable: true,
      bytesTotal: 0,
      sourceUrl: 'https://example.com/img.jpg',
      fileExt: 'jpg',
      languageCode: 'eng',
    };
    const knownMember: PrepareOfflineResourceManifestItem = {
      ...MANIFEST_MEMBER,
      id: 'known-audio-1',
      bytesTotal: 1024,
    };

    const selectedCatalog: PrepareOfflineCatalog = {
      items: [
        {
          id: 'Source Bible:audio',
          tier: 1,
          kind: 'audio',
          groupName: 'Source Bible',
          label: 'Audio',
          bytes: 1024,
          sizeKnown: true,
          status: 'selected',
          required: true,
          removable: false,
          manifestMembers: [knownMember],
        },
        {
          id: 'Reference Images:image',
          tier: 3,
          kind: 'image',
          groupName: 'Reference Images',
          label: 'Image',
          bytes: 0,
          sizeKnown: false,
          status: 'selected',
          required: false,
          removable: true,
          manifestMembers: [unknownMember],
        },
      ],
      groups: [],
    };

    getDownloadedResourcesByProject.mockResolvedValue([
      {
        id: '1-42-known-audio-1',
        resourceId: 'known-audio-1',
        tier: 1,
        label: 'Audio',
        progress: 1,
        status: 'completed',
        projectId: 1,
        userId: 42,
        bytesTotal: 1024,
      },
      {
        id: '1-42-ref-img-1',
        resourceId: 'ref-img-1',
        tier: 3,
        label: 'Image',
        progress: 1,
        status: 'completed',
        projectId: 1,
        userId: 42,
        bytesTotal: 4096,
      },
    ]);

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog: selectedCatalog,
        selectedItems: selectedCatalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await waitFor(() => {
      expect(result.current.totalBytes).toBe(5120);
      expect(result.current.totalBytesIncomplete).toBe(false);
    });
    // CTA path already uses mergedSelectedItems — totals must agree.
    expect(result.current.downloadButtonLabel).toBe('All on device');
  });

  it('fail-before/pass-after: merged footer keeps incomplete + Included/zero semantics (#756)', async () => {
    const { getDownloadedResourcesByProject } =
      jest.requireMock('../db/repository');

    const unknownMember: PrepareOfflineResourceManifestItem = {
      id: 'ref-img-2',
      tier: 3,
      kind: 'image',
      resourceName: 'Reference Images',
      label: 'Image',
      required: false,
      removable: true,
      bytesTotal: 0,
      sourceUrl: 'https://example.com/img2.jpg',
      fileExt: 'jpg',
      languageCode: 'eng',
    };

    const selectedCatalog: PrepareOfflineCatalog = {
      items: [
        {
          id: 'Source Bible:text',
          tier: 1,
          kind: 'text',
          groupName: 'Source Bible',
          label: 'Text',
          bytes: 0,
          sizeKnown: true,
          displayValue: 'Included',
          status: 'completed',
          required: true,
          removable: false,
          manifestMembers: [],
        },
        {
          id: 'Reference Images:image',
          tier: 3,
          kind: 'image',
          groupName: 'Reference Images',
          label: 'Image',
          bytes: 0,
          sizeKnown: false,
          status: 'selected',
          required: false,
          removable: true,
          manifestMembers: [unknownMember],
        },
      ],
      groups: [],
    };

    // Completed without positive bytesTotal — wire 0 ambiguity; stay incomplete.
    getDownloadedResourcesByProject.mockResolvedValue([
      {
        id: '1-42-ref-img-2',
        resourceId: 'ref-img-2',
        tier: 3,
        label: 'Image',
        progress: 1,
        status: 'completed',
        projectId: 1,
        userId: 42,
        bytesTotal: 0,
      },
    ]);

    const { result } = await renderHook(() =>
      usePrepareOfflineDownload({
        projectId: 1,
        userId: 42,
        catalog: selectedCatalog,
        selectedItems: selectedCatalog.items,
        canDownload: true,
        bibleTextChapters: [],
        manifestContexts: [],
      }),
    );

    await waitFor(() => {
      expect(result.current.totalBytes).toBe(0);
      expect(result.current.totalBytesIncomplete).toBe(true);
    });
  });
});
