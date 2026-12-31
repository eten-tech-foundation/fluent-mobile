import { act, renderHook, waitFor } from '@testing-library/react-native';
import {
  getDownloadQueueSnapshot,
  getResumableDownloadItems,
  markDownloadItemCancelled,
} from '../db/repository';
import {
  getActiveUserId,
  getActiveUserGeneration,
  setPrepareOfflineDownloadStarted,
} from '../services/storage';
import { getTransferTransportSnapshot } from '../services/connectivity';
import { getSharedDownloadQueueWorker } from '../services/downloadQueueWorkerSingleton';
import { getUploadOverCellular } from '../services/userPreferences';
import { emitDownloadQueueChanged } from '../utils/downloadQueueEvents';
import { useDownloadQueue } from './useDownloadQueue';
import type { DownloadQueueItem } from '../types/download/types';

const mockWorkerStart = jest.fn<
  Promise<void>,
  [
    DownloadQueueItem[],
    ((items: readonly DownloadQueueItem[]) => void)?,
    (() => boolean)?,
  ]
>();
const admitWorkerStart = async (
  items: DownloadQueueItem[],
  onAdmitted?: (items: readonly DownloadQueueItem[]) => void,
) => {
  if (items.length) onAdmitted?.(items);
};
const mockWorkerResume = jest.fn();
const mockWorkerCancel = jest.fn();
const mockGetState = jest.fn();
const mockIsUserPausedItem = jest.fn();

jest.mock('../services/connectivity', () => ({
  getTransferTransportSnapshot: jest.fn(),
}));

jest.mock('../services/userPreferences', () => ({
  getUploadOverCellular: jest.fn(() => false),
}));

jest.mock('../db/repository', () => ({
  markDownloadItemCancelled: jest.fn(async () => undefined),
  getDownloadQueueSnapshot: jest.fn(() =>
    Promise.resolve({
      items: [],
      completedCount: 0,
      totalCount: 0,
      aggregateProgress: 0,
    }),
  ),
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
}));

jest.mock('../services/storage', () => ({
  getActiveUserId: jest.fn(() => '1'),
  getActiveUserGeneration: jest.fn(() => 0),
  setPrepareOfflineDownloadStarted: jest.fn(),
}));

jest.mock('../services/downloadQueueWorkerSingleton', () => ({
  getSharedDownloadQueueWorker: jest.fn(),
}));

jest.mock('../utils/logger', () => ({
  logger: {
    create: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }),
  },
}));

const queuedItem = {
  id: 'tier-1-source-bible-text',
  tier: 1 as const,
  label: 'Text',
  progress: 0,
  status: 'queued' as const,
  projectId: 1,
  userId: 1,
};

describe('useDownloadQueue transport gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWorkerStart.mockImplementation(admitWorkerStart);
    mockWorkerResume.mockResolvedValue(undefined);
    mockGetState.mockReturnValue('idle');
    jest.mocked(getActiveUserGeneration).mockReturnValue(0);
    mockIsUserPausedItem.mockReturnValue(false);
    mockWorkerCancel.mockResolvedValue(true);
    (getSharedDownloadQueueWorker as jest.Mock).mockReturnValue({
      getState: mockGetState,
      isUserPausedItem: mockIsUserPausedItem,
      start: mockWorkerStart,
      resume: mockWorkerResume,
      pause: jest.fn(),
      cancel: mockWorkerCancel,
    });
    (getUploadOverCellular as jest.Mock).mockReturnValue(false);
    (getTransferTransportSnapshot as jest.Mock).mockResolvedValue({
      isLinkOnline: true,
      isWifi: true,
      isCellular: false,
      connectionType: 'wifi',
    });
  });

  it.each(['resume', 'cancel'] as const)(
    'scopes detached manual %s to the returned account and project',
    async action => {
      const a = { ...queuedItem, id: 'paused-a', progress: 0.5 };
      const otherProject = { ...a, id: 'other-project', projectId: 2 };
      const otherAccount = { ...a, id: 'other-account', userId: 2 };
      const unpaused = { ...a, id: 'unpaused' };
      (getActiveUserId as jest.Mock).mockReturnValue('1');
      mockIsUserPausedItem.mockImplementation(id => id !== unpaused.id);
      (getResumableDownloadItems as jest.Mock).mockResolvedValueOnce([
        a,
        otherProject,
        otherAccount,
        unpaused,
      ]);
      const { result } = await renderHook(() => useDownloadQueue());
      await act(async () => {
        await result.current[action]({ projectId: 1, userId: 1 });
      });
      if (action === 'resume') {
        expect(mockWorkerStart).toHaveBeenCalledWith(
          [a],
          expect.any(Function),
          expect.any(Function),
        );
        expect(mockWorkerResume).not.toHaveBeenCalled();
      } else {
        expect(markDownloadItemCancelled).toHaveBeenCalledTimes(1);
        expect(markDownloadItemCancelled).toHaveBeenCalledWith(a.id);
        expect(mockWorkerCancel).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ['resume', false],
    ['resume', true],
    ['cancel', false],
    ['cancel', true],
  ] as const)(
    'rejects a stale detached %s after its queue query (round trip %s)',
    async (action, roundTrip) => {
      jest.mocked(getActiveUserId).mockReturnValue('1');
      mockIsUserPausedItem.mockReturnValue(true);
      let release!: (rows: DownloadQueueItem[]) => void;
      jest.mocked(getResumableDownloadItems).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            release = resolve;
          }),
      );
      const { result } = await renderHook(() => useDownloadQueue());
      let pending!: Promise<unknown>;
      await act(async () => {
        pending = result.current[action]({ projectId: 1, userId: 1 });
      });
      await waitFor(() => expect(release).toBeDefined());
      jest.mocked(getActiveUserId).mockReturnValue('2');
      jest.mocked(getActiveUserGeneration).mockReturnValue(1);
      if (roundTrip) {
        jest.mocked(getActiveUserId).mockReturnValue('1');
        jest.mocked(getActiveUserGeneration).mockReturnValue(2);
      }

      await act(async () => {
        release([queuedItem]);
        expect(await pending).toEqual(
          action === 'resume' ? { ok: false } : false,
        );
      });
      expect(mockWorkerStart).not.toHaveBeenCalled();
      expect(markDownloadItemCancelled).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'rejects a detached Resume during the transport await (second check %s)',
    async secondCheck => {
      jest.mocked(getActiveUserId).mockReturnValue('1');
      mockIsUserPausedItem.mockReturnValue(true);
      jest
        .mocked(getResumableDownloadItems)
        .mockResolvedValueOnce([queuedItem]);
      const connected = {
        isLinkOnline: true,
        isWifi: true,
        isCellular: false,
        connectionType: 'wifi' as const,
      };
      const transport = jest.mocked(getTransferTransportSnapshot);
      if (secondCheck) transport.mockResolvedValueOnce(connected);
      let release!: () => void;
      transport.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            release = () => resolve(connected);
          }),
      );
      const { result } = await renderHook(() => useDownloadQueue());
      let pending!: Promise<unknown>;
      await act(async () => {
        pending = result.current.resume({ projectId: 1, userId: 1 });
      });
      await waitFor(() => expect(release).toBeDefined());
      jest.mocked(getActiveUserId).mockReturnValue('2');
      jest.mocked(getActiveUserGeneration).mockReturnValue(1);
      jest.mocked(getActiveUserId).mockReturnValue('1');
      jest.mocked(getActiveUserGeneration).mockReturnValue(2);
      await act(async () => {
        release();
        expect(await pending).toEqual({ ok: false });
      });
      expect(mockWorkerStart).not.toHaveBeenCalled();
    },
  );

  it('stops detached cancellation between writes after an account round trip', async () => {
    jest.mocked(getActiveUserId).mockReturnValue('1');
    mockIsUserPausedItem.mockReturnValue(true);
    jest
      .mocked(getResumableDownloadItems)
      .mockResolvedValueOnce([
        queuedItem,
        { ...queuedItem, id: 'another-paused-row' },
      ]);
    let release!: () => void;
    jest.mocked(markDownloadItemCancelled).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        }),
    );
    const { result } = await renderHook(() => useDownloadQueue());
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = result.current.cancel({ projectId: 1, userId: 1 });
    });
    await waitFor(() => expect(release).toBeDefined());
    jest.mocked(getActiveUserId).mockReturnValue('2');
    jest.mocked(getActiveUserGeneration).mockReturnValue(1);
    jest.mocked(getActiveUserId).mockReturnValue('1');
    jest.mocked(getActiveUserGeneration).mockReturnValue(2);
    await act(async () => {
      release();
      expect(await pending).toBe(false);
    });
    expect(markDownloadItemCancelled).toHaveBeenCalledTimes(1);
    expect(markDownloadItemCancelled).toHaveBeenCalledWith(queuedItem.id);
  });

  it('skips start on cellular when the toggle is off', async () => {
    (getTransferTransportSnapshot as jest.Mock).mockResolvedValue({
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
    });

    const { result } = await renderHook(() => useDownloadQueue());

    await act(async () => {
      const gate = await result.current.start([queuedItem]);
      expect(gate).toEqual({ ok: false, gate: 'waiting_wifi' });
    });

    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it('skips start when the link is offline', async () => {
    (getTransferTransportSnapshot as jest.Mock).mockResolvedValue({
      isLinkOnline: false,
      isWifi: true,
      isCellular: false,
      connectionType: 'wifi',
    });

    const { result } = await renderHook(() => useDownloadQueue());

    await act(async () => {
      const gate = await result.current.start([queuedItem]);
      expect(gate).toEqual({ ok: false, gate: 'offline' });
    });

    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it('does not resume a paused worker on cellular when the toggle is off', async () => {
    mockGetState.mockReturnValue('paused');
    (getTransferTransportSnapshot as jest.Mock).mockResolvedValue({
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
    });

    const { result } = await renderHook(() => useDownloadQueue());

    await act(async () => {
      const gate = await result.current.resume();
      expect(gate).toEqual({ ok: false, gate: 'waiting_wifi' });
    });

    expect(mockWorkerResume).not.toHaveBeenCalled();
    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it('resumes a paused worker on Wi-Fi', async () => {
    mockGetState.mockReturnValue('paused');

    const { result } = await renderHook(() => useDownloadQueue());

    await act(async () => {
      await result.current.resume();
    });

    expect(mockWorkerResume).toHaveBeenCalled();
  });

  it('starts on cellular when the toggle is on', async () => {
    (getUploadOverCellular as jest.Mock).mockReturnValue(true);
    (getTransferTransportSnapshot as jest.Mock).mockResolvedValue({
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
    });

    const { result } = await renderHook(() => useDownloadQueue());

    await act(async () => {
      await result.current.start([queuedItem]);
    });

    expect(mockWorkerStart).toHaveBeenCalledWith(
      [queuedItem],
      expect.any(Function),
    );
  });

  it('resumes queued items on cellular when the toggle is on', async () => {
    (getUploadOverCellular as jest.Mock).mockReturnValue(true);
    (getTransferTransportSnapshot as jest.Mock).mockResolvedValue({
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
    });

    const { result } = await renderHook(() => useDownloadQueue());

    await act(async () => {
      await result.current.resume();
    });

    expect(mockWorkerStart).toHaveBeenCalled();
  });

  it('starts on ethernet without the cellular toggle', async () => {
    (getTransferTransportSnapshot as jest.Mock).mockResolvedValue({
      isLinkOnline: true,
      isWifi: false,
      isCellular: false,
      connectionType: 'ethernet',
    });

    const { result } = await renderHook(() => useDownloadQueue());

    await act(async () => {
      await result.current.start([queuedItem]);
    });

    expect(mockWorkerStart).toHaveBeenCalledWith(
      [queuedItem],
      expect.any(Function),
    );
  });
});

describe('useDownloadQueue idle discovery and active flags (#147)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWorkerStart.mockImplementation(admitWorkerStart);
    mockWorkerResume.mockResolvedValue(undefined);
    mockWorkerCancel.mockResolvedValue(undefined);
    mockGetState.mockReturnValue('idle');
    (getSharedDownloadQueueWorker as jest.Mock).mockReturnValue({
      getState: mockGetState,
      start: mockWorkerStart,
      resume: mockWorkerResume,
      pause: jest.fn(),
      cancel: mockWorkerCancel,
    });
    (getDownloadQueueSnapshot as jest.Mock).mockResolvedValue({
      items: [],
      completedCount: 0,
      totalCount: 0,
      aggregateProgress: 0,
    });
  });

  it('treats cancelled-only snapshots as inactive', async () => {
    (getDownloadQueueSnapshot as jest.Mock).mockResolvedValue({
      items: [
        {
          id: 'cancelled-1',
          tier: 1,
          label: 'Text',
          progress: 0.2,
          status: 'cancelled',
          projectId: 1,
        },
      ],
      completedCount: 0,
      totalCount: 0,
      aggregateProgress: 0,
    });

    const { result } = await renderHook(() => useDownloadQueue());

    await waitFor(() => {
      expect(result.current.hasDownloads).toBe(false);
    });
  });

  it('refreshes an idle mounted consumer when the queue changes externally', async () => {
    const { result } = await renderHook(() => useDownloadQueue());

    await waitFor(() => {
      expect(result.current.hasDownloads).toBe(false);
    });

    (getDownloadQueueSnapshot as jest.Mock).mockResolvedValue({
      items: [queuedItem],
      completedCount: 0,
      totalCount: 1,
      aggregateProgress: 0,
    });

    await act(async () => {
      emitDownloadQueueChanged();
    });

    await waitFor(() => {
      expect(result.current.hasDownloads).toBe(true);
      expect(result.current.snapshot.items).toHaveLength(1);
    });
  });

  it('notifies both mounted consumers and cleans up on unmount', async () => {
    const first = await renderHook(() => useDownloadQueue());
    const second = await renderHook(() => useDownloadQueue());

    await waitFor(() => {
      expect(first.result.current.hasDownloads).toBe(false);
      expect(second.result.current.hasDownloads).toBe(false);
    });

    const callsAfterMount = (getDownloadQueueSnapshot as jest.Mock).mock.calls
      .length;

    await second.unmount();

    (getDownloadQueueSnapshot as jest.Mock).mockResolvedValue({
      items: [queuedItem],
      completedCount: 0,
      totalCount: 1,
      aggregateProgress: 0,
    });

    await act(async () => {
      emitDownloadQueueChanged();
    });

    await waitFor(() => {
      expect(first.result.current.hasDownloads).toBe(true);
    });

    // Unmounted consumer must not keep refreshing.
    expect(
      (getDownloadQueueSnapshot as jest.Mock).mock.calls.length -
        callsAfterMount,
    ).toBe(1);
  });

  it('refreshes after cancel so resume can see the cleared queue', async () => {
    (getDownloadQueueSnapshot as jest.Mock)
      .mockResolvedValueOnce({
        items: [queuedItem],
        completedCount: 0,
        totalCount: 1,
        aggregateProgress: 0,
      })
      .mockResolvedValue({
        items: [],
        completedCount: 0,
        totalCount: 0,
        aggregateProgress: 0,
      });

    const { result } = await renderHook(() => useDownloadQueue());

    await waitFor(() => {
      expect(result.current.hasDownloads).toBe(true);
    });

    const beforeRelease = jest.fn(async () => undefined);
    await act(async () => {
      await result.current.cancel(undefined, beforeRelease);
    });

    expect(mockWorkerCancel).toHaveBeenCalledWith(beforeRelease);
    await waitFor(() => {
      expect(result.current.hasDownloads).toBe(false);
    });
  });
});

describe('useDownloadQueue account scoping (#1048)', () => {
  const emptySnapshot = {
    items: [],
    completedCount: 0,
    totalCount: 0,
    aggregateProgress: 0,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (getActiveUserId as jest.Mock).mockReturnValue('1');
    mockWorkerStart.mockImplementation(admitWorkerStart);
    mockGetState.mockReturnValue('idle');
    (getSharedDownloadQueueWorker as jest.Mock).mockReturnValue({
      getState: mockGetState,
      start: mockWorkerStart,
      resume: mockWorkerResume,
      pause: jest.fn(),
      cancel: mockWorkerCancel,
    });
    (getUploadOverCellular as jest.Mock).mockReturnValue(false);
    (getTransferTransportSnapshot as jest.Mock).mockResolvedValue({
      isLinkOnline: true,
      isWifi: true,
      isCellular: false,
      connectionType: 'wifi',
    });
    (getDownloadQueueSnapshot as jest.Mock).mockResolvedValue(emptySnapshot);
  });

  afterAll(() => {
    (getActiveUserId as jest.Mock).mockReturnValue('1');
  });

  it('reads the snapshot for the active account', async () => {
    (getActiveUserId as jest.Mock).mockReturnValue('42');

    await renderHook(() => useDownloadQueue());

    await waitFor(() => {
      expect(getDownloadQueueSnapshot).toHaveBeenCalledWith(42);
    });
  });

  it('shows an empty queue and skips the read when nobody is signed in', async () => {
    (getActiveUserId as jest.Mock).mockReturnValue('');

    const { result } = await renderHook(() => useDownloadQueue());

    await waitFor(() => {
      expect(result.current.hasDownloads).toBe(false);
    });
    expect(getDownloadQueueSnapshot).not.toHaveBeenCalled();
  });

  it('manual resume reads resumable rows for the active account only', async () => {
    (getActiveUserId as jest.Mock).mockReturnValue('42');

    const { result } = await renderHook(() => useDownloadQueue());
    await act(async () => {
      await result.current.resume();
    });

    expect(getResumableDownloadItems).toHaveBeenCalledWith(42, true);
    expect(mockWorkerStart).toHaveBeenCalled();
  });

  it('discards a resume query that raced an account switch', async () => {
    let resolveResumable!: (value: unknown) => void;
    (getActiveUserId as jest.Mock).mockReturnValue('7');
    (getResumableDownloadItems as jest.Mock).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveResumable = resolve;
        }),
    );

    const { result } = await renderHook(() => useDownloadQueue());
    let resumePromise!: Promise<unknown>;
    await act(async () => {
      resumePromise = result.current.resume();
    });

    await waitFor(() =>
      expect(getResumableDownloadItems).toHaveBeenCalledWith(7, true),
    );
    (getActiveUserId as jest.Mock).mockReturnValue('8');
    resolveResumable([{ ...queuedItem, id: 'a-1', userId: 7 }]);
    await act(async () => {
      await resumePromise;
    });

    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it.each(['idle', 'paused'])(
    'ignores a %s Resume after the initiating account switches during transport lookup',
    async state => {
      (getActiveUserId as jest.Mock).mockReturnValue('7');
      mockGetState.mockReturnValue(state);
      let release!: () => void;
      const { result } = await renderHook(() => useDownloadQueue());
      (getTransferTransportSnapshot as jest.Mock).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            release = () =>
              resolve({
                isLinkOnline: true,
                isWifi: true,
                isCellular: false,
                connectionType: 'wifi',
              });
          }),
      );
      let pending!: ReturnType<typeof result.current.resume>;
      await act(() => {
        pending = result.current.resume();
      });
      expect(release).toBeDefined();
      (getActiveUserId as jest.Mock).mockReturnValue('8');
      await act(async () => {
        release();
        expect(await pending).toEqual({ ok: false });
      });
      expect(getResumableDownloadItems).not.toHaveBeenCalled();
      expect(mockWorkerStart).not.toHaveBeenCalled();
      expect(mockWorkerResume).not.toHaveBeenCalled();
    },
  );

  it('marks Prepare Offline only when the worker actually admits the batch', async () => {
    (getActiveUserId as jest.Mock).mockReturnValue('1');
    mockWorkerStart.mockResolvedValueOnce(undefined);
    const { result } = await renderHook(() => useDownloadQueue());

    await act(async () => {
      expect(await result.current.start([queuedItem])).toEqual({ ok: false });
    });
    expect(setPrepareOfflineDownloadStarted).not.toHaveBeenCalled();

    let release!: () => void;
    mockWorkerStart.mockImplementationOnce((items, onAdmitted) => {
      onAdmitted?.(items);
      return new Promise(resolve => {
        release = resolve;
      });
    });
    await act(async () => {
      expect(await result.current.start([queuedItem])).toEqual({ ok: true });
    });
    expect(setPrepareOfflineDownloadStarted).toHaveBeenCalledWith('1', 1);
    await act(() => release());
  });

  it('start never hands another account rows to the worker', async () => {
    (getActiveUserId as jest.Mock).mockReturnValue('2');
    const mine = { ...queuedItem, id: 'mine', userId: 2 };
    const theirs = { ...queuedItem, id: 'theirs', userId: 1 };
    const legacy = { ...queuedItem, id: 'legacy', userId: undefined };

    const { result } = await renderHook(() => useDownloadQueue());
    await act(async () => {
      await result.current.start([theirs, legacy, mine]);
    });

    expect(mockWorkerStart).toHaveBeenCalledWith([mine], expect.any(Function));
  });

  it('does not mark Prepare Offline started for a foreign-only batch', async () => {
    (getActiveUserId as jest.Mock).mockReturnValue('2');
    const theirs = { ...queuedItem, id: 'theirs', userId: 1, projectId: 99 };

    const { result } = await renderHook(() => useDownloadQueue());
    await act(async () => {
      await result.current.start([theirs]);
    });

    expect(setPrepareOfflineDownloadStarted).not.toHaveBeenCalled();
    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it('drops a snapshot read that raced an account switch and shows the new account after the queue-changed event', async () => {
    let resolveFirst: (value: unknown) => void = () => undefined;
    (getDownloadQueueSnapshot as jest.Mock).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveFirst = resolve;
        }),
    );

    const { result } = await renderHook(() => useDownloadQueue());
    await waitFor(() => {
      expect(getDownloadQueueSnapshot).toHaveBeenCalledWith(1);
    });

    // Account 2 becomes active while account 1's read is still in flight.
    (getActiveUserId as jest.Mock).mockReturnValue('2');
    resolveFirst({
      items: [{ ...queuedItem, id: 'a-1', label: 'Account 1 label' }],
      completedCount: 0,
      totalCount: 1,
      aggregateProgress: 0,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.snapshot.items).toEqual([]);

    (getDownloadQueueSnapshot as jest.Mock).mockResolvedValue({
      items: [{ ...queuedItem, id: 'b-1', label: 'Account 2 label' }],
      completedCount: 0,
      totalCount: 1,
      aggregateProgress: 0,
    });
    await act(async () => {
      emitDownloadQueueChanged();
    });

    await waitFor(() => {
      expect(result.current.snapshot.items.map(item => item.label)).toEqual([
        'Account 2 label',
      ]);
    });
    expect(getDownloadQueueSnapshot).toHaveBeenLastCalledWith(2);
  });
});
