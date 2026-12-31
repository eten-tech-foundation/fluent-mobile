import { startDownloadQueueAutoResume } from './downloadQueueAutoResume';
import { getTransferTransportSnapshot } from './connectivity';
import { getSharedDownloadQueueWorker } from './downloadQueueWorkerSingleton';
import {
  getUploadOverCellular,
  subscribeToPreference,
} from './userPreferences';

const mockSubscribe = jest.fn();
const mockGetResumable = jest.fn();
const mockWorkerStart = jest.fn();
const mockWorkerPause = jest.fn();
const mockWorkerResume = jest.fn();
const mockGetState = jest.fn();
const mockGetPauseReason = jest.fn();
const mockIsUserPausedItem = jest.fn();
const mockHasInterruptedPause = jest.fn();

jest.mock('./userPreferences', () => ({
  getUploadOverCellular: jest.fn(() => false),
  subscribeToPreference: jest.fn(() => jest.fn()),
}));

jest.mock('./connectivity', () => ({
  subscribeToTransferTransport: (...args: unknown[]) => mockSubscribe(...args),
  getTransferTransportSnapshot: jest.fn(),
}));

jest.mock('../db/repository', () => ({
  getResumableDownloadItems: (...args: unknown[]) => mockGetResumable(...args),
}));

let mockActiveUserId: number | null = 7;
let mockSuspendPromise: Promise<void> | null = null;
jest.mock('./downloadQueueAccount', () => ({
  getActiveDownloadUserId: () => mockActiveUserId,
  waitForDownloadQueueSuspend: () => mockSuspendPromise ?? Promise.resolve(),
}));

jest.mock('./downloadQueueWorkerSingleton', () => ({
  getSharedDownloadQueueWorker: jest.fn(),
}));

const mockGetTransferTransportSnapshot =
  getTransferTransportSnapshot as jest.MockedFunction<
    typeof getTransferTransportSnapshot
  >;

function mockTransport(
  snapshot: Awaited<ReturnType<typeof getTransferTransportSnapshot>>,
) {
  mockGetTransferTransportSnapshot.mockResolvedValue(snapshot);
}

describe('downloadQueueAutoResume', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockActiveUserId = 7;
    mockSuspendPromise = null;
    mockSubscribe.mockReturnValue(jest.fn());
    mockGetResumable.mockResolvedValue([]);
    mockWorkerStart.mockResolvedValue(undefined);
    mockWorkerPause.mockResolvedValue(undefined);
    mockWorkerResume.mockResolvedValue(undefined);
    mockGetState.mockReturnValue('idle');
    mockGetPauseReason.mockReturnValue(null);
    mockIsUserPausedItem.mockReturnValue(false);
    mockHasInterruptedPause.mockReturnValue(false);
    (getSharedDownloadQueueWorker as jest.Mock).mockReturnValue({
      getState: mockGetState,
      getPauseReason: mockGetPauseReason,
      start: mockWorkerStart,
      pause: mockWorkerPause,
      resume: mockWorkerResume,
      isUserPausedItem: mockIsUserPausedItem,
      hasInterruptedPause: mockHasInterruptedPause,
    });
    (getUploadOverCellular as jest.Mock).mockReturnValue(false);
    mockTransport({
      isLinkOnline: true,
      isWifi: true,
      isCellular: false,
      connectionType: 'wifi',
    });
  });

  const fireConnectivity = async () => {
    startDownloadQueueAutoResume();
    const listener = mockSubscribe.mock.calls[0][0] as () => void;
    listener();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  };

  it('does not resume when the link is offline', async () => {
    mockTransport({
      isLinkOnline: false,
      isWifi: true,
      isCellular: false,
      connectionType: 'wifi',
    });

    await fireConnectivity();

    expect(mockGetResumable).not.toHaveBeenCalled();
    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it('does not resume on cellular when uploadOverCellular is false', async () => {
    mockTransport({
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
    });

    await fireConnectivity();

    expect(mockGetResumable).not.toHaveBeenCalled();
    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it('resumes cancelled queue items on Wi-Fi', async () => {
    mockGetResumable.mockResolvedValue([
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.5,
        status: 'cancelled',
        projectId: 1,
        userId: 7,
      },
    ]);

    await fireConnectivity();

    expect(mockGetResumable).toHaveBeenCalledWith(7, true);
    expect(mockWorkerStart).toHaveBeenCalledWith([
      expect.objectContaining({ status: 'cancelled' }),
    ]);
  });

  it('resumes on cellular when uploadOverCellular is enabled', async () => {
    (getUploadOverCellular as jest.Mock).mockReturnValue(true);
    mockTransport({
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
    });
    mockGetResumable.mockResolvedValue([
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.5,
        status: 'cancelled',
        projectId: 1,
        userId: 7,
      },
    ]);

    await fireConnectivity();

    expect(mockGetResumable).toHaveBeenCalledWith(7, true);
    expect(mockWorkerStart).toHaveBeenCalledWith([
      expect.objectContaining({ status: 'cancelled' }),
    ]);
  });

  it('re-evaluates when uploadOverCellular preference changes', async () => {
    let prefListener: (() => void) | undefined;
    (subscribeToPreference as jest.Mock).mockImplementation(
      (_key: string, listener: () => void) => {
        prefListener = listener;
        return jest.fn();
      },
    );
    mockGetResumable.mockResolvedValue([
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.5,
        status: 'cancelled',
        projectId: 1,
        userId: 7,
      },
    ]);

    startDownloadQueueAutoResume();
    mockTransport({
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
    });
    (getUploadOverCellular as jest.Mock).mockReturnValue(true);

    prefListener?.();
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }

    expect(mockGetResumable).toHaveBeenCalledWith(7, true);
    expect(mockWorkerStart).toHaveBeenCalled();
  });

  it('skips auto-resume while worker is actively downloading on allowed transport', async () => {
    mockGetState.mockReturnValue('downloading');

    await fireConnectivity();

    expect(mockGetResumable).not.toHaveBeenCalled();
    expect(mockWorkerStart).not.toHaveBeenCalled();
    expect(mockWorkerPause).not.toHaveBeenCalled();
  });

  it('does not queue a restart while Cancel still owns the worker', async () => {
    mockGetState.mockReturnValue('cancelled');

    await fireConnectivity();

    expect(mockGetResumable).not.toHaveBeenCalled();
    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it('does not queue a restart when Cancel begins during the resumable read', async () => {
    mockGetResumable.mockImplementation(async () => {
      mockGetState.mockReturnValue('cancelled');
      return [
        {
          id: 'tier-1-source-bible-text',
          tier: 1,
          label: 'Text',
          progress: 0.5,
          status: 'queued',
          projectId: 1,
          userId: 7,
        },
      ];
    });

    await fireConnectivity();

    expect(mockGetResumable).toHaveBeenCalledWith(7, true);
    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it('starts cancelled items on the next transport event once Cancel has finished', async () => {
    mockGetResumable.mockResolvedValue([
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.5,
        status: 'cancelled',
        projectId: 1,
        userId: 7,
      },
    ]);
    mockGetState.mockReturnValue('cancelled');
    await fireConnectivity();
    expect(mockWorkerStart).not.toHaveBeenCalled();

    mockGetState.mockReturnValue('idle');
    const listener = mockSubscribe.mock.calls[0][0] as () => void;
    listener();
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    expect(mockWorkerStart).toHaveBeenCalledTimes(1);
    expect(mockWorkerStart).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'tier-1-source-bible-text' }),
    ]);
  });

  it('pauses an active download when transport becomes blocked', async () => {
    mockGetState.mockReturnValue('downloading');
    mockTransport({
      isLinkOnline: true,
      isWifi: false,
      isCellular: true,
      connectionType: 'cellular',
    });

    await fireConnectivity();

    expect(mockWorkerPause).toHaveBeenCalledWith('transport');
    expect(mockWorkerStart).not.toHaveBeenCalled();
    expect(mockGetResumable).not.toHaveBeenCalled();
  });

  it('resumes a transport-paused worker when transport allows transfer again', async () => {
    mockGetState.mockReturnValue('paused');
    mockGetPauseReason.mockReturnValue('transport');

    await fireConnectivity();

    expect(mockWorkerResume).toHaveBeenCalled();
    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it('does not auto-resume a user-paused worker when transport allows transfer', async () => {
    mockGetState.mockReturnValue('paused');
    mockGetPauseReason.mockReturnValue('user');

    await fireConnectivity();

    expect(mockWorkerResume).not.toHaveBeenCalled();
    expect(mockWorkerStart).not.toHaveBeenCalled();
  });

  it('does not start worker after unsubscribe while resumable fetch is pending', async () => {
    let resolveResumable: (value: unknown[]) => void = () => undefined;
    mockGetResumable.mockImplementation(
      () =>
        new Promise<unknown[]>(resolve => {
          resolveResumable = resolve;
        }),
    );

    const stop = startDownloadQueueAutoResume();
    const listener = mockSubscribe.mock.calls[0][0] as () => void;

    listener();
    stop();

    resolveResumable([
      {
        id: 'tier-1-source-bible-text',
        tier: 1,
        label: 'Text',
        progress: 0.5,
        status: 'cancelled',
        projectId: 1,
        userId: 7,
      },
    ]);

    await Promise.resolve();
    await Promise.resolve();

    expect(mockWorkerStart).not.toHaveBeenCalled();
  });
  describe('account scoping (#1048)', () => {
    const item = (id: string, userId: number) => ({
      id,
      tier: 1,
      label: `Label ${userId}`,
      progress: 0.5,
      status: 'paused',
      projectId: 1,
      userId,
    });

    it('asks the repository only for the active account and starts only its rows', async () => {
      mockActiveUserId = 8;
      mockGetResumable.mockResolvedValue([item('b-1', 8), item('a-1', 7)]);

      await fireConnectivity();

      expect(mockGetResumable).toHaveBeenCalledWith(8, true);
      expect(mockWorkerStart).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'b-1', userId: 8 }),
      ]);
    });

    it('does not auto-resume items the user paused before an account switch', async () => {
      mockGetResumable.mockResolvedValue([item('a-1', 7), item('a-2', 7)]);
      mockIsUserPausedItem.mockImplementation((id: string) => id === 'a-1');

      await fireConnectivity();

      expect(mockWorkerStart).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'a-2' }),
      ]);
    });

    it('recovers only this account’s known interrupted downloading rows', async () => {
      mockGetResumable.mockResolvedValue([
        { ...item('interrupted', 7), status: 'downloading' },
        { ...item('unrelated', 7), status: 'downloading' },
        { ...item('other-account', 8), status: 'downloading' },
      ]);
      mockHasInterruptedPause.mockImplementation(
        (id: string) => id !== 'unrelated',
      );
      await fireConnectivity();
      expect(mockWorkerStart).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'interrupted', userId: 7 }),
      ]);
    });

    it('does nothing while nobody is signed in', async () => {
      mockActiveUserId = null;

      await fireConnectivity();

      expect(mockGetResumable).not.toHaveBeenCalled();
      expect(mockWorkerStart).not.toHaveBeenCalled();
    });

    it('does not start rows read for the previous account when the account switched mid-read', async () => {
      let resolveResumable!: (value: unknown[]) => void;
      mockGetResumable.mockImplementation(
        () =>
          new Promise<unknown[]>(resolve => {
            resolveResumable = resolve;
          }),
      );
      startDownloadQueueAutoResume();
      const listener = mockSubscribe.mock.calls[0][0] as () => void;
      listener();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(mockGetResumable).toHaveBeenCalledWith(7, true);

      mockActiveUserId = 8;
      resolveResumable([item('a-1', 7)]);
      await new Promise<void>(resolve => setTimeout(resolve, 0));

      expect(mockWorkerStart).not.toHaveBeenCalled();
    });

    it('waits for the previous account suspension before reading worker state or starting', async () => {
      let finishSuspend: () => void = () => undefined;
      mockSuspendPromise = new Promise<void>(resolve => {
        finishSuspend = resolve;
      });
      mockGetResumable.mockResolvedValue([item('a-1', 7)]);

      await fireConnectivity();
      expect(mockGetState).not.toHaveBeenCalled();
      expect(mockWorkerStart).not.toHaveBeenCalled();

      finishSuspend();
      for (let i = 0; i < 8; i++) {
        await Promise.resolve();
      }

      expect(mockWorkerStart).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'a-1' }),
      ]);
    });
  });
});
