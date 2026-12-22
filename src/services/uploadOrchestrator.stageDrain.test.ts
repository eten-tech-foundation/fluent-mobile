// Production wiring (#257, #886): `pushPendingStageAdvancesAfterUpload` must turn
// a drain that resolved with `{ failed > 0 }` or offline `{ deferred > 0 }` into
// a session failure so the bounded retry runs and `complete` (which refreshes
// My Work) only follows a confirmed drain. The drain itself is mocked at its
// production result contract.
import type { UploadSessionEvent } from './syncEvents';
import { AuthError } from './authError';
import { ApiError } from '../types/api/errors';
import { UploadNetworkInterruptedError } from '../utils/networkError';
import {
  SESSION_RETRY_MAX_ATTEMPTS,
  sessionRetryDelayMs,
  startUploadOrchestrator,
  stopUploadOrchestrator,
} from './uploadOrchestrator';
type ConnectivityListener = (
  online: boolean,
  wifi: boolean,
  cellular?: boolean,
  type?: string,
) => void;
const mockReconcileHeldRecordings = jest.fn();
const mockHasHeldRecordingsForUser = jest.fn();
const mockGetPendingUploadChapters = jest.fn();
const mockListeners = new Set<ConnectivityListener>();
const mockSyncCompleteListeners = new Set<() => void>();
const mockDrain = jest.fn();
const mockClaimsDrain = jest.fn();
const mockOtherAccountClaimsDrain = jest.fn();
const mockGetPendingStageAdvances = jest.fn();
const mockGetPendingChapterClaims = jest.fn();
const mockEmit = jest.fn();
const mockGetCredentials = jest.fn();
const mockSetReauthRequired = jest.fn();
const mockEmitReauth = jest.fn();
const mockIsReauthRequired = jest.fn();
const mockEmitHeldRecordingsChanged = jest.fn();

jest.mock('../db/queries', () => ({
  getDevicePendingUploadChapters: () => mockGetPendingUploadChapters(),
  getPendingChapterClaims: () => mockGetPendingChapterClaims(),
}));
jest.mock('../db/stageAdvanceQueueRepository', () => ({
  getPendingStageAdvances: () => mockGetPendingStageAdvances(),
}));
jest.mock('../db/repositories/heldRecordingsRepository', () => ({
  reconcileHeldRecordings: (...args: unknown[]) =>
    mockReconcileHeldRecordings(...args),
  getRecordingOwnerIds: async (id: number | null) => (id === null ? [] : [id]),
  hasHeldRecordingsForUser: (userId: number) =>
    mockHasHeldRecordingsForUser(userId),
}));
// Membership refresh is exercised in projectMembership.test.ts; here it must
// resolve so these drain sessions still run (#848).
const mockRefreshOwners = jest.fn();
jest.mock('./projectMembership', () => {
  let verified = new Set<number>();
  return {
    refreshProjectMembership: async () => undefined,
    refreshMembershipForOwners: async (ids: number[]) => {
      mockRefreshOwners([...ids].sort((a, b) => a - b));
      verified = new Set(ids);
      return verified;
    },
    getVerifiedMembershipOwners: () => verified,
    beginMembershipCheck: () => 1,
    invalidateVerifiedMembershipOwners: () => {
      verified = new Set();
    },
  };
});
jest.mock('./connectivity', () => ({
  subscribeToConnectivity: (listener: ConnectivityListener) => {
    mockListeners.add(listener);
    return () => mockListeners.delete(listener);
  },
  getConnectivitySnapshot: async () => ({
    isOnline: true,
    isWifi: true,
    connectionType: 'wifi',
  }),
  getRecentOnlineReachability: () => null,
}));
jest.mock('./userPreferences', () => ({
  getUploadOverCellular: () => false,
  subscribeToPreference: () => () => undefined,
}));
jest.mock('./storage', () => ({
  isReauthRequired: (id: string) => mockIsReauthRequired(id),
  getActiveUserId: () => '10',
  getSyncPausedUntilMs: () => null,
  setSyncPausedUntilMs: jest.fn(),
  setReauthRequired: (id: string) => mockSetReauthRequired(id),
}));
jest.mock('./sync', () => ({
  syncPendingChapterClaimsForUser: (...args: unknown[]) =>
    mockClaimsDrain(...args),
  syncPendingStageAdvancesForAccounts: (...args: unknown[]) =>
    mockDrain(...args),
}));
jest.mock('./chapterClaimSync', () => ({
  syncPendingChapterClaims: (...args: unknown[]) =>
    mockOtherAccountClaimsDrain(...args),
}));
jest.mock('./keychain', () => ({
  getCredentials: (id: string) => mockGetCredentials(id),
}));
jest.mock('./syncEvents', () => ({
  emitHeldRecordingsChanged: () => mockEmitHeldRecordingsChanged(),
  emitUploadSessionEvent: (event: UploadSessionEvent) => mockEmit(event),
  emitAuthReauthRequired: (id: string) => mockEmitReauth(id),
  onSyncComplete: (fn: () => void) => {
    mockSyncCompleteListeners.add(fn);
    return () => mockSyncCompleteListeners.delete(fn);
  },
}));
jest.mock('../utils/logger', () => ({
  logger: {
    create: () => ({
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
  },
}));

const stubWorker = { uploadChapter: jest.fn().mockResolvedValue(undefined) };

type Timer = { callback: () => void; delay: number; cancelled: boolean };
let timers: Timer[] = [];
const schedule = (callback: () => void, delay: number) => {
  const timer: Timer = {
    callback: () => {
      timer.cancelled = true;
      callback();
    },
    delay,
    cancelled: false,
  };
  timers.push(timer);
  return () => {
    timer.cancelled = true;
  };
};
const waitFor = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !condition(); i += 1) {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  expect(condition()).toBe(true);
};
const settle = async (): Promise<void> => {
  await new Promise<void>(resolve => setTimeout(resolve, 20));
};
const armedTimers = () => timers.filter(timer => !timer.cancelled);
const connect = () => {
  for (const listener of [...mockListeners]) {
    listener(true, true, false, 'wifi');
  }
};
const eventTypes = () =>
  mockEmit.mock.calls.map(([event]) => (event as UploadSessionEvent).type);

beforeEach(() => {
  stopUploadOrchestrator();
  jest.clearAllMocks();
  mockListeners.clear();
  mockSyncCompleteListeners.clear();
  mockGetCredentials.mockResolvedValue({ token: 'token-10' });
  mockIsReauthRequired.mockReturnValue(false);
  timers = [];
  mockGetPendingUploadChapters.mockResolvedValue([]);
  mockGetPendingStageAdvances.mockResolvedValue([{ id: 1, userId: 10 }]);
  mockGetPendingChapterClaims.mockResolvedValue([]);
  mockClaimsDrain.mockResolvedValue({ synced: 0, conflicts: 0, failed: 0 });
  mockOtherAccountClaimsDrain.mockResolvedValue({
    synced: 0,
    conflicts: 0,
    failed: 0,
  });
  mockReconcileHeldRecordings.mockResolvedValue({ held: 0, released: 0 });
  mockHasHeldRecordingsForUser.mockResolvedValue(false);
});
afterEach(() => {
  stopUploadOrchestrator();
});

describe('stage drain result contract (#257)', () => {
  it('fails closed before draining a claim with missing captured-owner credentials', async () => {
    mockGetCredentials.mockResolvedValue(null);
    mockGetPendingChapterClaims.mockResolvedValue([{ id: 1, userId: 10 }]);
    startUploadOrchestrator({ schedule, worker: stubWorker });
    connect();
    await waitFor(() => mockSetReauthRequired.mock.calls.length > 0);
    expect(mockSetReauthRequired).toHaveBeenCalledWith('10');
    expect(mockEmitReauth).toHaveBeenCalledWith('10');
    expect(mockClaimsDrain).not.toHaveBeenCalled();
    expect(mockDrain).not.toHaveBeenCalled();
    expect(stubWorker.uploadChapter).not.toHaveBeenCalled();
    expect(eventTypes()).not.toContain('complete');
  });

  it('retries when the drain resolves with failed rows, then completes after a confirmed drain', async () => {
    mockDrain
      .mockResolvedValueOnce({ synced: 0, dropped: 0, failed: 1 })
      .mockResolvedValueOnce({ synced: 1, dropped: 0, failed: 0 });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => mockDrain.mock.calls.length === 1);
    await waitFor(() => armedTimers().length === 1);

    expect(eventTypes()).not.toContain('complete');
    expect(armedTimers().map(timer => timer.delay)).toEqual([
      sessionRetryDelayMs(1),
    ]);

    armedTimers()[0]?.callback();
    await waitFor(() => eventTypes().includes('complete'));
    expect(mockDrain).toHaveBeenCalledTimes(2);
    expect(eventTypes().filter(type => type === 'complete')).toHaveLength(1);
  });

  it('retries when the drain defers offline rows, and does not emit complete', async () => {
    mockDrain.mockResolvedValue({
      synced: 0,
      dropped: 0,
      failed: 0,
      deferred: 2,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => mockDrain.mock.calls.length === 1);
    await waitFor(() => armedTimers().length === 1);

    expect(eventTypes()).not.toContain('complete');
    expect(armedTimers().map(timer => timer.delay)).toEqual([
      sessionRetryDelayMs(1),
    ]);
  });

  it('emits complete on the first pass when the drain confirms every row', async () => {
    mockDrain.mockResolvedValue({ synced: 1, dropped: 0, failed: 0 });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => eventTypes().includes('complete'));

    expect(mockDrain).toHaveBeenCalledTimes(1);
    expect(armedTimers()).toHaveLength(0);
  });

  it('stops retrying once the budget is spent on permanently pending rows, without complete', async () => {
    mockDrain.mockResolvedValue({ synced: 0, dropped: 0, failed: 1 });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    for (let attempt = 1; attempt < SESSION_RETRY_MAX_ATTEMPTS; attempt += 1) {
      await waitFor(() => mockDrain.mock.calls.length === attempt);
      await waitFor(() => armedTimers().length === 1);
      armedTimers()[0]?.callback();
    }
    await waitFor(
      () => mockDrain.mock.calls.length === SESSION_RETRY_MAX_ATTEMPTS,
    );
    await settle();

    expect(armedTimers()).toHaveLength(0);
    expect(eventTypes()).not.toContain('complete');
  });

  it('treats offline-deferred rows as a connectivity pause, not complete or a retry (#886)', async () => {
    mockDrain.mockResolvedValue({
      synced: 0,
      dropped: 0,
      failed: 0,
      deferred: 1,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => mockDrain.mock.calls.length === 1);
    await waitFor(() => eventTypes().includes('paused'));

    expect(mockEmit).toHaveBeenCalledWith({
      type: 'paused',
      reason: 'connectivity',
    });
    expect(eventTypes()).not.toContain('complete');
    expect(eventTypes()).not.toContain('idle');
    expect(armedTimers()).toHaveLength(1);
  });

  it('does not retry or complete when the session is stopped during the drain', async () => {
    let finishDrain!: (value: {
      synced: number;
      dropped: number;
      failed: number;
    }) => void;
    mockDrain.mockImplementation(
      () =>
        new Promise(resolve => {
          finishDrain = resolve;
        }),
    );
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => mockDrain.mock.calls.length === 1);
    stopUploadOrchestrator();
    finishDrain({ synced: 0, dropped: 0, failed: 1 });
    await settle();

    expect(armedTimers()).toHaveLength(0);
    expect(eventTypes()).not.toContain('complete');
  });
});

describe('claim push result contract (#886)', () => {
  it('treats an offline-deferred claim push as a connectivity pause, not something to upload past', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([{ id: 1, userId: 10 }]);
    mockClaimsDrain.mockResolvedValue({
      synced: 0,
      conflicts: 0,
      failed: 0,
      deferred: 1,
    });
    mockDrain.mockResolvedValue({
      synced: 0,
      dropped: 0,
      failed: 0,
      deferred: 0,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => mockClaimsDrain.mock.calls.length === 1);
    await waitFor(() => eventTypes().includes('paused'));

    expect(mockClaimsDrain).toHaveBeenCalledWith(
      10,
      'token-10',
      expect.any(Function),
    );
    expect(mockEmit).toHaveBeenCalledWith({
      type: 'paused',
      reason: 'connectivity',
    });
    expect(mockDrain).not.toHaveBeenCalled();
    expect(eventTypes()).not.toContain('complete');
    expect(eventTypes()).not.toContain('idle');
  });

  it('runs a claim-only session on reconnect when only a queued claim is pending', async () => {
    mockGetPendingStageAdvances.mockResolvedValue([]);
    mockGetPendingChapterClaims.mockResolvedValue([{ id: 1, userId: 10 }]);
    mockDrain.mockResolvedValue({
      synced: 0,
      dropped: 0,
      failed: 0,
      deferred: 0,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => eventTypes().includes('complete'));

    expect(mockGetPendingChapterClaims).toHaveBeenCalled();
    expect(mockClaimsDrain).toHaveBeenCalledWith(
      10,
      'token-10',
      expect.any(Function),
    );
    expect(stubWorker.uploadChapter).not.toHaveBeenCalled();
  });

  describe('a claim that lands for held takes (#855)', () => {
    beforeEach(() => {
      mockGetPendingStageAdvances.mockResolvedValue([]);
      mockDrain.mockResolvedValue({
        synced: 0,
        dropped: 0,
        failed: 0,
        deferred: 0,
      });
      // The automatic claim stays queued until a push lands it.
      let claimQueued = true;
      mockGetPendingChapterClaims.mockImplementation(async () =>
        claimQueued ? [{ id: 1, userId: 10 }] : [],
      );
      mockClaimsDrain.mockImplementation(
        async (
          _userId: number,
          _token: string,
          onProgress: (progress: string) => void,
        ) => {
          const synced = claimQueued ? 1 : 0;
          if (claimQueued) onProgress('applied');
          claimQueued = false;
          if (synced > 0) onProgress('claimed');
          return { synced, conflicts: 0, failed: 0 };
        },
      );
    });

    it('runs a follow-up session so the held takes release and upload', async () => {
      mockHasHeldRecordingsForUser.mockResolvedValue(true);
      startUploadOrchestrator({ schedule, worker: stubWorker });

      connect();
      await waitFor(() => mockReconcileHeldRecordings.mock.calls.length >= 2);
      await settle();

      expect(mockHasHeldRecordingsForUser).toHaveBeenCalledWith(10);
      // One reconcile per session: the claim session, then the follow-up
      // that releases the takes now that the claim has landed.
      expect(mockReconcileHeldRecordings).toHaveBeenCalledTimes(2);
    });

    it('does not run a follow-up session when the account holds nothing', async () => {
      startUploadOrchestrator({ schedule, worker: stubWorker });

      connect();
      await waitFor(() => eventTypes().includes('complete'));
      await settle();

      expect(mockReconcileHeldRecordings).toHaveBeenCalledTimes(1);
    });
  });

  it('releases and uploads held takes automatically on the next metadata sync after PM reassignment (#855)', async () => {
    mockGetPendingStageAdvances.mockResolvedValue([]);
    mockGetPendingChapterClaims.mockResolvedValue([]);
    let reassigned = false;
    let pendingChapters: Array<{ bookId: number; chapterNumber: number }> = [];
    mockGetPendingUploadChapters.mockImplementation(async () => [
      ...pendingChapters,
    ]);
    mockReconcileHeldRecordings.mockImplementation(async () => {
      if (reassigned && pendingChapters.length === 0) {
        pendingChapters = [{ bookId: 1, chapterNumber: 1 }];
        return { held: 0, released: 1 };
      }
      return { held: 0, released: 0 };
    });
    const worker = {
      uploadChapter: jest.fn().mockImplementation(async () => {
        pendingChapters = [];
      }),
    };

    startUploadOrchestrator({ schedule, worker });
    connect();
    await waitFor(() => mockReconcileHeldRecordings.mock.calls.length === 1);
    await waitFor(() => eventTypes().includes('idle'));

    // Before PM reassignment, the held takes stay on device and nothing uploads.
    expect(mockReconcileHeldRecordings).toHaveBeenCalledTimes(1);
    expect(mockReconcileHeldRecordings).toHaveBeenNthCalledWith(1, 10, [10]);
    expect(mockEmitHeldRecordingsChanged).not.toHaveBeenCalled();
    expect(worker.uploadChapter).not.toHaveBeenCalled();

    // PM reassigns the chapter and the next metadata sync completes.
    reassigned = true;
    for (const listener of [...mockSyncCompleteListeners]) {
      listener();
    }

    await waitFor(() => eventTypes().includes('complete'));
    expect(mockReconcileHeldRecordings).toHaveBeenCalledTimes(2);
    expect(mockReconcileHeldRecordings).toHaveBeenNthCalledWith(2, 10, [10]);
    expect(mockEmitHeldRecordingsChanged).toHaveBeenCalledTimes(1);
    expect(worker.uploadChapter).toHaveBeenCalledTimes(1);
    expect(worker.uploadChapter).toHaveBeenCalledWith(
      { bookId: 1, chapterNumber: 1 },
      expect.any(AbortSignal),
      expect.any(Function),
    );
  });

  it('runs the claim push on reconnect when the claim queue cannot be read', async () => {
    mockGetPendingStageAdvances.mockResolvedValue([]);
    mockGetPendingChapterClaims.mockRejectedValue(new Error('db closed'));
    mockDrain.mockResolvedValue({
      synced: 0,
      dropped: 0,
      failed: 0,
      deferred: 0,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => eventTypes().includes('complete'));

    expect(mockClaimsDrain).toHaveBeenCalledWith(
      10,
      'token-10',
      expect.any(Function),
    );
  });

  it('retries a drain-only session when the claim push leaves rows failed', async () => {
    mockGetPendingStageAdvances.mockResolvedValue([]);
    mockGetPendingChapterClaims.mockResolvedValue([{ id: 1, userId: 10 }]);
    mockClaimsDrain.mockResolvedValue({ synced: 0, conflicts: 0, failed: 1 });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => mockClaimsDrain.mock.calls.length === 1);
    await waitFor(() => armedTimers().length === 1);

    expect(eventTypes()).not.toContain('complete');
    expect(armedTimers().map(timer => timer.delay)).toEqual([
      sessionRetryDelayMs(1),
    ]);
  });

  it('still drains queued stage advances when the claim push soft-fails, then retries', async () => {
    mockGetPendingStageAdvances.mockResolvedValue([{ id: 1, userId: 10 }]);
    mockGetPendingChapterClaims.mockResolvedValue([{ id: 1, userId: 10 }]);
    mockClaimsDrain.mockResolvedValue({ synced: 0, conflicts: 0, failed: 1 });
    mockDrain.mockResolvedValue({
      synced: 1,
      dropped: 0,
      failed: 0,
      deferred: 0,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => mockDrain.mock.calls.length === 1);
    await waitFor(() => armedTimers().length === 1);

    expect(mockClaimsDrain).toHaveBeenCalledTimes(1);
    expect(eventTypes()).not.toContain('complete');
    expect(armedTimers().map(timer => timer.delay)).toEqual([
      sessionRetryDelayMs(1),
    ]);
  });

  it('stays idle on reconnect with no chapters, stage rows or claims', async () => {
    mockGetPendingStageAdvances.mockResolvedValue([]);
    mockGetPendingChapterClaims.mockResolvedValue([]);
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => eventTypes().includes('idle'));
    await settle();

    expect(mockClaimsDrain).not.toHaveBeenCalled();
    expect(eventTypes()).not.toContain('complete');
  });
});

describe('queued work from other accounts on this device (#854)', () => {
  it("pushes another account's claims and stage advances with that account's own token", async () => {
    mockGetCredentials.mockImplementation(async (id: string) => ({
      token: `token-${id}`,
    }));
    mockGetPendingChapterClaims.mockResolvedValue([
      { id: 1, userId: 10 },
      { id: 2, userId: 20 },
    ]);
    mockGetPendingStageAdvances.mockResolvedValue([
      { id: 1, userId: 20 },
      { id: 2, userId: 10 },
    ]);
    mockDrain.mockResolvedValue({
      synced: 2,
      dropped: 0,
      failed: 0,
      deferred: 0,
      blocked: 0,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => eventTypes().includes('complete'));

    // The active account's claims go through the sync-error-tracking wrapper;
    // another account's drain directly, outside the active account's sync
    // error state.
    expect(mockClaimsDrain.mock.calls).toEqual([
      [10, 'token-10', expect.any(Function)],
    ]);
    expect(mockOtherAccountClaimsDrain.mock.calls).toEqual([
      [20, 'token-20', expect.any(Function)],
    ]);
    expect(mockDrain).toHaveBeenCalledWith(
      new Map([
        [20, 'token-20'],
        [10, 'token-10'],
      ]),
      expect.any(Function),
    );
    expect(mockSetReauthRequired).not.toHaveBeenCalled();
  });

  it("keeps a signed-out account pending and flagged, and still completes the active account's session", async () => {
    mockGetCredentials.mockImplementation(async (id: string) =>
      id === '20' ? null : { token: `token-${id}` },
    );
    mockGetPendingChapterClaims.mockResolvedValue([
      { id: 1, userId: 10 },
      { id: 2, userId: 20 },
    ]);
    mockGetPendingStageAdvances.mockResolvedValue([
      { id: 1, userId: 20 },
      { id: 2, userId: 10 },
    ]);
    mockDrain.mockResolvedValue({
      synced: 1,
      dropped: 0,
      failed: 0,
      deferred: 0,
      blocked: 0,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => eventTypes().includes('complete'));

    // The active account's work still goes; the other account's never borrows it.
    expect(mockClaimsDrain.mock.calls).toEqual([
      [10, 'token-10', expect.any(Function)],
    ]);
    expect(mockOtherAccountClaimsDrain).not.toHaveBeenCalled();
    expect(mockDrain).toHaveBeenCalledWith(
      new Map([[10, 'token-10']]),
      expect.any(Function),
    );
    // Flagged for the Sync page, but the active account is not sent to sign-in.
    expect(mockSetReauthRequired).toHaveBeenCalledWith('20');
    expect(mockEmitReauth).not.toHaveBeenCalled();
    expect(armedTimers()).toHaveLength(0);
  });

  it("does not complete while the active account's stage advance waits behind a signed-out account", async () => {
    mockGetCredentials.mockImplementation(async (id: string) =>
      id === '20' ? null : { token: `token-${id}` },
    );
    mockGetPendingStageAdvances.mockResolvedValue([
      { id: 1, userId: 20 },
      { id: 2, userId: 10 },
    ]);
    mockDrain.mockResolvedValue({
      synced: 0,
      dropped: 0,
      failed: 0,
      deferred: 0,
      blocked: 1,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => mockDrain.mock.calls.length === 1);
    await waitFor(() => eventTypes().includes('idle'));
    await settle();

    expect(eventTypes()).not.toContain('complete');
    // Only a sign-in can release it, so no retry is spent on it.
    expect(armedTimers()).toHaveLength(0);
  });

  it('retries a blocked stage advance when no account must sign in', async () => {
    mockDrain.mockResolvedValue({
      synced: 0,
      dropped: 0,
      failed: 0,
      deferred: 0,
      blocked: 1,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => armedTimers().length === 1);

    expect(eventTypes()).not.toContain('complete');
  });

  it("keeps another account's claims queued when its session is rejected, and flags it", async () => {
    mockGetCredentials.mockImplementation(async (id: string) => ({
      token: `token-${id}`,
    }));
    mockGetPendingChapterClaims.mockResolvedValue([
      { id: 1, userId: 20 },
      { id: 2, userId: 10 },
    ]);
    mockGetPendingStageAdvances.mockResolvedValue([]);
    mockOtherAccountClaimsDrain.mockRejectedValue(
      new AuthError('expired', 'TOKEN_EXPIRED'),
    );
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => eventTypes().includes('complete'));

    expect(mockSetReauthRequired).toHaveBeenCalledWith('20');
    expect(mockEmitReauth).not.toHaveBeenCalled();
    expect(mockClaimsDrain).toHaveBeenCalledWith(
      10,
      'token-10',
      expect.any(Function),
    );
  });

  it("still ends the session into sign-in when the active account's claim push is rejected", async () => {
    mockGetPendingChapterClaims.mockResolvedValue([{ id: 1, userId: 10 }]);
    mockClaimsDrain.mockRejectedValue(
      new AuthError('expired', 'TOKEN_EXPIRED'),
    );
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => mockClaimsDrain.mock.calls.length === 1);
    await settle();

    expect(eventTypes()).not.toContain('complete');
    expect(mockDrain).not.toHaveBeenCalled();
  });
});

describe('membership refresh for stage-advance-only accounts (#854)', () => {
  it('checks an account whose only queued work is a stage advance', async () => {
    // Account 20 has no takes on the device, only a queued stage advance.
    mockGetCredentials.mockImplementation(async (id: string) => ({
      token: `token-${id}`,
    }));
    mockGetPendingStageAdvances.mockResolvedValue([{ id: 1, userId: 20 }]);
    mockDrain.mockResolvedValue({
      synced: 1,
      dropped: 0,
      failed: 0,
      deferred: 0,
      blocked: 0,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => eventTypes().includes('complete'));

    // The active account (take owners list) plus the stage-only account.
    expect(mockRefreshOwners).toHaveBeenCalledWith([10, 20]);
  });
});

describe('cancelling during the claim push (#854)', () => {
  it("does not start another account's claims after a cancel", async () => {
    mockGetCredentials.mockImplementation(async (id: string) => ({
      token: `token-${id}`,
    }));
    mockGetPendingChapterClaims.mockResolvedValue([
      { id: 1, userId: 10 },
      { id: 2, userId: 20 },
    ]);
    // The late claim leaves a held take ready to release (#855).
    mockHasHeldRecordingsForUser.mockResolvedValue(true);
    let releaseActive!: () => void;
    mockClaimsDrain.mockImplementation(
      (
        _userId: number,
        _token: string,
        onProgress: (progress: string) => void,
      ) =>
        new Promise(resolve => {
          releaseActive = () => {
            onProgress('applied');
            onProgress('claimed');
            resolve({ synced: 1, conflicts: 0, failed: 0, deferred: 0 });
          };
        }),
    );
    const orchestrator = startUploadOrchestrator({
      schedule,
      worker: stubWorker,
    });

    connect();
    await waitFor(() => mockClaimsDrain.mock.calls.length === 1);
    await orchestrator.cancel();
    releaseActive();
    await settle();

    // The follow-up was asked for, and the cancel still holds.
    expect(mockHasHeldRecordingsForUser).toHaveBeenCalledWith(10);
    expect(mockClaimsDrain).toHaveBeenCalledTimes(1);
    expect(mockReconcileHeldRecordings).toHaveBeenCalledTimes(1);
    expect(mockOtherAccountClaimsDrain).not.toHaveBeenCalled();
    expect(mockDrain).not.toHaveBeenCalled();
    expect(stubWorker.uploadChapter).not.toHaveBeenCalled();
  });
});

describe("another account's claim push throws (#854)", () => {
  beforeEach(() => {
    mockGetCredentials.mockImplementation(async (id: string) => ({
      token: `token-${id}`,
    }));
    mockGetPendingStageAdvances.mockResolvedValue([]);
    mockGetPendingChapterClaims.mockResolvedValue([
      { id: 1, userId: 20 },
      { id: 2, userId: 30 },
      { id: 3, userId: 10 },
    ]);
  });

  it('pauses for connectivity on a network interruption instead of charging an account', async () => {
    mockOtherAccountClaimsDrain
      .mockResolvedValueOnce({ synced: 0, conflicts: 0, failed: 1 })
      .mockRejectedValueOnce(new UploadNetworkInterruptedError('link dropped'));
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => eventTypes().includes('paused'));

    expect(mockEmit).toHaveBeenCalledWith({
      type: 'paused',
      reason: 'connectivity',
    });
    expect(mockClaimsDrain).not.toHaveBeenCalled();
    expect(eventTypes()).not.toContain('idle');
    expect(eventTypes()).not.toContain('complete');
  });

  it('pauses beside queued takes on a raw transport error, then pushes every claim again on reconnect', async () => {
    let chapters = [{ bookId: 1, chapterNumber: 1 }];
    mockGetPendingUploadChapters.mockImplementation(async () => chapters);
    const worker = {
      uploadChapter: jest.fn(async () => {
        chapters = [];
      }),
    };
    // Account 20 is already collected for a retry when the link drops on 30.
    mockOtherAccountClaimsDrain
      .mockResolvedValueOnce({ synced: 0, conflicts: 0, failed: 1 })
      .mockRejectedValueOnce(new ApiError(0, 'Network request failed'));
    startUploadOrchestrator({ schedule, worker });

    connect();
    await waitFor(() => armedTimers().length === 1);

    expect(mockEmit).toHaveBeenLastCalledWith({
      type: 'paused',
      reason: 'connectivity',
    });
    expect(worker.uploadChapter).not.toHaveBeenCalled();
    expect(mockClaimsDrain).not.toHaveBeenCalled();
    expect(eventTypes()).not.toContain('idle');

    armedTimers()[0]?.callback();
    await waitFor(() => eventTypes().includes('complete'));

    expect(
      mockOtherAccountClaimsDrain.mock.calls.map(([userId]) => userId),
    ).toEqual([20, 30, 20, 30]);
    expect(worker.uploadChapter).toHaveBeenCalledTimes(1);
  });

  it('retries only that account on an abort nobody signaled, without pausing', async () => {
    mockOtherAccountClaimsDrain.mockRejectedValueOnce(
      Object.assign(new Error('Aborted'), { name: 'AbortError' }),
    );
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => armedTimers().length === 1);

    expect(mockOtherAccountClaimsDrain).toHaveBeenCalledTimes(2);
    expect(mockClaimsDrain).toHaveBeenCalledTimes(1);
    expect(eventTypes()).toContain('idle');
    expect(eventTypes()).not.toContain('paused');
    expect(eventTypes()).not.toContain('complete');
  });

  it('stays quiet when a cancel makes the in-flight claim push fail', async () => {
    mockGetPendingUploadChapters.mockResolvedValue([
      { bookId: 1, chapterNumber: 1 },
    ]);
    let failDrain!: (error: Error) => void;
    mockOtherAccountClaimsDrain.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failDrain = reject;
        }),
    );
    const orchestrator = startUploadOrchestrator({
      schedule,
      worker: stubWorker,
    });

    connect();
    await waitFor(() => mockOtherAccountClaimsDrain.mock.calls.length === 1);
    await orchestrator.cancel();
    failDrain(new ApiError(0, 'Network request failed'));
    await settle();

    expect(eventTypes().at(-1)).toBe('cancelled');
    expect(eventTypes()).not.toContain('paused');
    expect(armedTimers()).toHaveLength(0);
    expect(mockOtherAccountClaimsDrain).toHaveBeenCalledTimes(1);
    expect(mockClaimsDrain).not.toHaveBeenCalled();
    expect(stubWorker.uploadChapter).not.toHaveBeenCalled();
  });
});

describe('another account whose stored session was rejected (#854)', () => {
  it("does not complete when the active account's stage advance is rejected", async () => {
    mockDrain.mockRejectedValue(new AuthError('expired', 'TOKEN_EXPIRED'));
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => mockDrain.mock.calls.length === 1);
    await settle();

    expect(eventTypes()).not.toContain('complete');
  });

  it('is not sent again, and does not keep the active account from completing', async () => {
    mockGetCredentials.mockImplementation(async (id: string) => ({
      token: `token-${id}`,
    }));
    mockIsReauthRequired.mockImplementation((id: string) => id === '20');
    mockGetPendingChapterClaims.mockResolvedValue([
      { id: 1, userId: 20 },
      { id: 2, userId: 10 },
    ]);
    mockGetPendingStageAdvances.mockResolvedValue([
      { id: 1, userId: 20 },
      { id: 2, userId: 10 },
    ]);
    mockDrain.mockResolvedValue({
      synced: 1,
      dropped: 0,
      failed: 0,
      deferred: 0,
      blocked: 0,
    });
    startUploadOrchestrator({ schedule, worker: stubWorker });

    connect();
    await waitFor(() => eventTypes().includes('complete'));

    expect(mockOtherAccountClaimsDrain).not.toHaveBeenCalled();
    expect(mockClaimsDrain.mock.calls).toEqual([
      [10, 'token-10', expect.any(Function)],
    ]);
    expect(mockDrain).toHaveBeenCalledWith(
      new Map([[10, 'token-10']]),
      expect.any(Function),
    );
    expect(mockEmitReauth).not.toHaveBeenCalled();
  });
});
