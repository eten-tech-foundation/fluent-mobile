// #854: account A (10) cannot upload until someone acts; account B (12) is
// active. Runs the production adapter, the real recording worker, the real
// membership gate, the real session events and the real Home consumer. SQLite,
// the API, the keychain and connectivity are mocked.
import * as FileSystem from 'expo-file-system/legacy';
import { renderHook, waitFor } from '@testing-library/react-native';
import { resetFileSystemMock } from '../test/mocks/expo-file-system';
import { useHomeSyncState } from '../hooks/useHomeSyncState';
import { ApiError } from '../types/api/errors';
import type { PendingRecording } from '../types/db/types';
import type { PendingUploadChapter } from '../db/queries';
import { authToken } from './authToken';
import {
  __resetRecordingSyncForTests,
  registerRecordingUploadWorker,
} from './recordingSync';
import { onUploadSessionEvent, type UploadSessionEvent } from './syncEvents';
import {
  SESSION_RETRY_MAX_ATTEMPTS,
  sessionRetryDelayMs,
  setChapterUploadWorker,
  startUploadOrchestrator,
  stopUploadOrchestrator,
} from './uploadOrchestrator';

type ConnectivityListener = (
  online: boolean,
  wifi: boolean,
  cellular?: boolean,
  type?: string,
) => void;

const A = 10;
const B = 12;

const mockListeners = new Set<ConnectivityListener>();
const mockKv = new Map<string, string>();
const mockReauth = new Set<string>();
const mockTokens = new Map<string, string>();
const mockUploadVerseAudio = jest.fn();
const mockGetUserProjects = jest.fn();
const mockMarkFailed = jest.fn();
let mockPending: PendingRecording[] = [];
let mockStageOwners: number[] = [];
let mockWaitingOnStage = new Set<string>();
/** Accounts whose stage advance the server fails, or the link drops on. */
const mockStageFailing = new Set<number>();
const mockStageOffline = new Set<number>();
/** Order in which work reached the server. */
let mockServerLog: string[] = [];

jest.mock('../db/queries', () => ({
  getDevicePendingUploadChapters: async () => {
    const chapters = new Map<string, PendingUploadChapter>();
    for (const { bookId, chapterNumber } of mockPending) {
      chapters.set(`${bookId}:${chapterNumber}`, { bookId, chapterNumber });
    }
    return [...chapters.values()];
  },
  getPendingChapterClaims: async () => [],
  getTakeIdsWaitingOnOtherAccounts: async () =>
    mockStageOwners.length > 0 ? mockWaitingOnStage : new Set<string>(),
  getDatabaseWriteMark: async () => null,
  getProjectsWithSummary: async () => [],
  isUserAssignedToProject: async () => false,
  hasPendingChapterClaimsForUser: async () => false,
  hasPendingStageAdvancesForUser: async () => false,
}));
jest.mock('../db/stageAdvanceQueueRepository', () => ({
  getPendingStageAdvances: async () =>
    mockStageOwners.map((userId, index) => ({ id: index + 1, userId })),
}));
jest.mock('../db/repositories/heldRecordingsRepository', () => ({
  RELEASED_FROM_HOLD_MARKER: 'released_from_hold',
  reconcileHeldRecordings: async () => ({ held: 0, released: 0 }),
  hasHeldRecordingsForUser: async () => false,
  hasRecordingsAffectedByMembership: async () => mockPending.length > 0,
  returnRecordingToHold: jest.fn(),
  getRecordingOwnerIds: async (activeUserId: number) => [
    ...new Set([
      activeUserId,
      ...mockPending.map(take => take.recordedByUserId as number),
    ]),
  ],
}));
jest.mock('../db/repository', () => ({
  getPendingRecordings: async (chapter?: PendingUploadChapter) =>
    mockPending.filter(
      take =>
        !chapter ||
        (take.bookId === chapter.bookId &&
          take.chapterNumber === chapter.chapterNumber),
    ),
  getPendingRecordingDeletions: async () => [],
  clearRecordingDeletion: jest.fn(),
  getLatestVersionToken: async () => undefined,
  setRecordingSyncStatus: async () => true,
  markRecordingUploaded: async (id: string) => {
    mockPending = mockPending.filter(take => take.id !== id);
    return true;
  },
  markRecordingAndChapterConflicted: jest.fn(),
  markRecordingFailed: async (...args: unknown[]) => {
    mockMarkFailed(...args);
    return true;
  },
  updateRecordingVersionToken: jest.fn(),
  raiseVerseVersionToken: jest.fn(),
  insertUserProjects: async () => undefined,
  reconcileUserProjects: async () => undefined,
  selectExistingIds: async (_table: string, ids: number[]) => new Set(ids),
}));
jest.mock('./api', () => ({
  FluentAPI: {
    uploadVerseAudio: (...args: unknown[]) => mockUploadVerseAudio(...args),
    getUserProjects: (...args: unknown[]) => mockGetUserProjects(...args),
    deleteVerseAudioTake: jest.fn(),
  },
}));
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
  kvStorage: {
    getItemSync: (key: string) => mockKv.get(key) ?? null,
    setItemSync: (key: string, value: string) => mockKv.set(key, value),
    removeItemSync: (key: string) => mockKv.delete(key),
  },
  getActiveUserId: () => '12',
  getSyncPausedUntilMs: () => null,
  setSyncPausedUntilMs: jest.fn(),
  isReauthRequired: (id: string) => mockReauth.has(id),
  setReauthRequired: (id: string) => {
    const changed = !mockReauth.has(id);
    mockReauth.add(id);
    return changed;
  },
  getPrepareOfflineDownloadStarted: () => false,
}));
jest.mock('./sync', () => ({
  syncPendingChapterClaimsForUser: jest.fn(),
  syncPendingStageAdvancesForAccounts: async (tokens: Map<number, string>) => {
    // One advance per account, each on its own chapter, with the drain's rules.
    const unsentOwners: number[] = [];
    const ownTakesOwners: number[] = [];
    const failedOwners: number[] = [];
    let synced = 0;
    let deferred = 0;
    for (const owner of [...mockStageOwners]) {
      if (!tokens.has(owner)) {
        unsentOwners.push(owner);
      } else if (mockPending.some(row => row.recordedByUserId === owner)) {
        ownTakesOwners.push(owner);
      } else if (mockStageOffline.has(owner)) {
        deferred += 1;
      } else if (mockStageFailing.has(owner)) {
        failedOwners.push(owner);
      } else {
        synced += 1;
        mockServerLog.push(`stage:${owner}`);
        mockStageOwners = mockStageOwners.filter(id => id !== owner);
      }
    }
    return {
      synced,
      dropped: 0,
      failed: failedOwners.length,
      deferred,
      blocked: 0,
      ...(failedOwners.length > 0 ? { failedOwners } : {}),
      ...(ownTakesOwners.length > 0 ? { ownTakesOwners } : {}),
      ...(unsentOwners.length > 0 ? { unsentOwners } : {}),
    };
  },
}));
jest.mock('./chapterClaimSync', () => ({
  syncPendingChapterClaims: jest.fn(),
}));
jest.mock('./keychain', () => ({
  getCredentials: async (id: string) => {
    const token = mockTokens.get(id);
    return token ? { token } : null;
  },
  getCredentialsVersion: () => 0,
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

// Home's other inputs: quiet, so only the upload session can bump its key.
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useIsFocused: () => true,
  useLocalSearchParams: () => ({}),
}));
jest.mock('../hooks/usePreferences', () => ({
  usePreferences: () => ({ uploadOverCellular: false }),
}));
jest.mock('../hooks/useConnectivity', () => ({
  useConnectivity: () => ({
    isOnline: true,
    hasResolved: true,
    isLinkOnline: true,
    isWifi: true,
    connectionType: 'wifi',
    hasTransferResolved: true,
  }),
}));
jest.mock('../hooks/useSync', () => ({
  useSync: () => ({ isSyncing: false, triggerSync: jest.fn() }),
}));
jest.mock('../hooks/useSyncStatus', () => ({
  useSyncStatus: () => ({
    status: 'online_synced',
    needsDownloadSync: false,
    isOnline: true,
    failedErrorText: null,
    hasPendingUploads: false,
  }),
}));
jest.mock('../hooks/useGlobalSyncStatus', () => ({
  useGlobalSyncStatus: () => false,
}));
jest.mock('../hooks/useReauthRequired', () => {
  const refreshReauthRequired = jest.fn();
  return {
    useReauthRequired: () => ({ reauthRequired: false, refreshReauthRequired }),
  };
});
jest.mock('./launchRecoveryGate', () => ({
  launchRecoveryGate: {
    isSettled: () => true,
    whenSettled: () => Promise.resolve(),
  },
}));
jest.mock('../utils/parseUserId', () => ({ parseUserId: () => 12 }));

function take(id: string, owner: number, chapterNumber = 1): PendingRecording {
  return {
    id,
    bibleTextId: owner,
    localFilePath: `file:///mock-document/${id}.m4a`,
    durationMs: 1000,
    bookId: 1,
    chapterNumber,
    projectUnitId: 5,
    recordedByUserId: owner,
    granularity: 'verse',
    startChapter: null,
    startVerse: null,
    endChapter: null,
    endVerse: null,
    isCanonical: false,
    // Stored-only: no activation read-back in these scenarios.
    isSelected: false,
  };
}

const accepted = (bibleTextId: number) => ({
  id: bibleTextId,
  projectUnitId: 5,
  bibleTextId,
  uploadedBy: bibleTextId,
  versionToken: 1,
  conflictStatus: 'clean',
  takeId: bibleTextId,
  activeTakeId: bibleTextId,
  takes: [],
});

/** The server's answer per account token; the default accepts the take. */
let refusals: Map<string, ApiError>;

type Timer = { callback: () => void; delay: number; cancelled: boolean };
let timers: Timer[] = [];
const schedule = (callback: () => void, delay: number) => {
  const timer = { callback, delay, cancelled: false };
  timers.push(timer);
  return () => {
    timer.cancelled = true;
  };
};
const armedDelays = () =>
  timers.filter(timer => !timer.cancelled).map(timer => timer.delay);
const fireRetry = () => {
  const timer = timers.find(entry => !entry.cancelled);
  if (!timer) throw new Error('no retry timer armed');
  timer.cancelled = true;
  timer.callback();
};

let events: UploadSessionEvent[] = [];
let unsubscribeEvents: () => void = () => undefined;
const ended = () =>
  events.filter(event => event.type === 'idle' || event.type === 'complete');
const flush = async () => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
};

/** Run `trigger` and wait until the session it starts has fully ended. */
const session = async (trigger: () => void) => {
  const before = ended().length;
  trigger();
  // A retryable 5xx uses the worker's own 500 + 1000 ms backoff first.
  await waitFor(() => expect(ended()).toHaveLength(before + 1), {
    timeout: 4000,
  });
  await flush();
  return ended().at(-1);
};
const connect = () => {
  for (const listener of [...mockListeners]) {
    listener(true, true, false, 'wifi');
  }
};

const setPending = async (...takes: PendingRecording[]) => {
  mockPending = [...mockPending, ...takes];
  for (const { localFilePath } of takes) {
    await FileSystem.writeAsStringAsync(localFilePath, 'fake-audio');
  }
};
const pendingIds = () => mockPending.map(({ id }) => id);
const sentTokens = () =>
  mockUploadVerseAudio.mock.calls.map(call => call[1] as string);

const renderHome = () =>
  renderHook(() =>
    useHomeSyncState({ postLoginSyncActive: false, userSwitchEpoch: 0 }),
  );

beforeEach(() => {
  stopUploadOrchestrator();
  __resetRecordingSyncForTests();
  jest.clearAllMocks();
  resetFileSystemMock();
  mockListeners.clear();
  mockKv.clear();
  mockReauth.clear();
  mockTokens.clear();
  mockTokens.set(String(B), 'token-B');
  mockPending = [];
  mockStageOwners = [];
  mockWaitingOnStage = new Set();
  mockStageFailing.clear();
  mockStageOffline.clear();
  mockServerLog = [];
  refusals = new Map();
  timers = [];
  events = [];
  unsubscribeEvents = onUploadSessionEvent(event => events.push(event));
  authToken.set('token-B');
  mockGetUserProjects.mockResolvedValue([{ id: 1 }]);
  mockUploadVerseAudio.mockImplementation(
    async (input: { bibleTextId: number }, token: string) => {
      const refusal = refusals.get(token);
      if (refusal) throw refusal;
      mockServerLog.push(`take:${input.bibleTextId}`);
      return accepted(input.bibleTextId);
    },
  );
  registerRecordingUploadWorker();
  startUploadOrchestrator({ schedule });
});

afterEach(async () => {
  stopUploadOrchestrator();
  await flush();
  unsubscribeEvents();
  setChapterUploadWorker(null);
  __resetRecordingSyncForTests();
  authToken.set(null);
});

describe('a signed-out account beside the active one (#854)', () => {
  it.each([
    ['the same chapter', 1],
    ['another chapter', 2],
  ])(
    "uploads B's take in %s, refreshes Home, and leaves A pending for sign-in",
    async (_case, bChapter) => {
      await setPending(take('a-take', A), take('b-take', B, bChapter));
      const home = await renderHome();
      const before = home.result.current.refreshKey;

      const end = await session(connect);

      expect(end).toEqual({ type: 'idle', contentChanged: true });
      await waitFor(() =>
        expect(home.result.current.refreshKey).toBe(before + 1),
      );
      expect(events.some(event => event.type === 'complete')).toBe(false);
      expect(pendingIds()).toEqual(['a-take']);
      expect(mockReauth.has(String(A))).toBe(true);
      expect(mockMarkFailed).not.toHaveBeenCalled();
      // B's token never carries A's take, and no retry is spent waiting on A.
      expect(sentTokens()).toEqual(['token-B']);
      expect(armedDelays()).toEqual([]);
    },
  );

  it('does not refresh Home again while only A is left', async () => {
    await setPending(take('a-take', A));
    const home = await renderHome();
    const before = home.result.current.refreshKey;

    expect(await session(connect)).toEqual({ type: 'idle' });

    expect(home.result.current.refreshKey).toBe(before);
    expect(armedDelays()).toEqual([]);
  });

  it("retries B's transient 5xx after more blocked sessions than the budget allows", async () => {
    await setPending(take('a-take', A));
    for (let i = 0; i <= SESSION_RETRY_MAX_ATTEMPTS; i += 1) {
      await session(connect);
    }
    expect(armedDelays()).toEqual([]);

    await setPending(take('b-take', B));
    const home = await renderHome();
    const before = home.result.current.refreshKey;
    refusals.set('token-B', new ApiError(500, 'server error'));
    await session(connect);

    // The first retry of a full budget.
    expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);
    expect(pendingIds()).toEqual(['a-take', 'b-take']);
    expect(home.result.current.refreshKey).toBe(before);

    refusals.clear();
    const end = await session(fireRetry);

    expect(end).toEqual({ type: 'idle', contentChanged: true });
    await waitFor(() =>
      expect(home.result.current.refreshKey).toBe(before + 1),
    );
    expect(pendingIds()).toEqual(['a-take']);
    expect(armedDelays()).toEqual([]);
  }, 15000);

  it("still bounds B's own retries when its failure persists", async () => {
    await setPending(take('a-take', A), take('b-take', B));
    // 503 is not repeated inside the worker, so each session fails at once.
    refusals.set('token-B', new ApiError(503, 'unavailable'));

    await session(connect);
    for (let i = 1; i < SESSION_RETRY_MAX_ATTEMPTS; i += 1) {
      expect(armedDelays()).toEqual([sessionRetryDelayMs(i)]);
      await session(fireRetry);
    }

    expect(armedDelays()).toEqual([]);
    expect(sentTokens()).toHaveLength(SESSION_RETRY_MAX_ATTEMPTS);
    expect(events.some(event => event.type === 'complete')).toBe(false);
  });

  it("retries when B's own membership cannot be confirmed", async () => {
    await setPending(take('a-take', A), take('b-take', B));
    mockGetUserProjects.mockRejectedValueOnce(new ApiError(500, 'boom'));

    await session(connect);
    expect(sentTokens()).toEqual([]);
    expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);

    await session(fireRetry);
    expect(pendingIds()).toEqual(['a-take']);
    expect(armedDelays()).toEqual([]);
  });

  it('uploads A and completes once A signs in again', async () => {
    await setPending(take('a-take', A), take('b-take', B));
    await session(connect);

    mockTokens.set(String(A), 'token-A');
    mockReauth.delete(String(A));
    const end = await session(connect);

    expect(end).toEqual({ type: 'complete' });
    expect(pendingIds()).toEqual([]);
    expect(sentTokens()).toEqual(['token-B', 'token-A']);
  });

  it("holds B's later take behind A's stage advance without retries, then sends both in order", async () => {
    await setPending(take('b-take', B));
    mockStageOwners = [A];
    mockWaitingOnStage = new Set(['b-take']);

    expect(await session(connect)).toEqual({ type: 'idle' });
    expect(mockServerLog).toEqual([]);
    expect(pendingIds()).toEqual(['b-take']);
    expect(mockReauth.has(String(A))).toBe(true);
    expect(armedDelays()).toEqual([]);

    mockTokens.set(String(A), 'token-A');
    mockReauth.delete(String(A));
    expect(await session(connect)).toEqual({ type: 'complete' });
    expect(mockServerLog).toEqual([`stage:${A}`, `take:${B}`]);
  });
});

describe('a signed-in account whose take is refused beside the active one (#854)', () => {
  beforeEach(async () => {
    mockTokens.set(String(A), 'token-A');
    await setPending(take('a-take', A), take('b-take', B));
  });

  it('keeps a permanent refusal pending without spending retries', async () => {
    refusals.set('token-A', new ApiError(403, 'Forbidden'));

    expect(await session(connect)).toEqual({
      type: 'idle',
      contentChanged: true,
    });
    expect(pendingIds()).toEqual(['a-take']);
    expect(mockMarkFailed).toHaveBeenCalledWith('a-take', 'Forbidden', 0);
    expect(armedDelays()).toEqual([]);
  });

  it('still retries a transient failure automatically', async () => {
    refusals.set('token-A', new ApiError(503, 'unavailable'));

    expect(await session(connect)).toEqual({
      type: 'idle',
      contentChanged: true,
    });
    expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);

    refusals.clear();
    expect(await session(fireRetry)).toEqual({ type: 'complete' });
    expect(pendingIds()).toEqual([]);
  });
});

describe('separate retry budgets per account (#854)', () => {
  const unavailable = () => new ApiError(503, 'unavailable');

  /** Run a session, then every retry it arms; returns the delays used. */
  const runUntilNoRetry = async () => {
    const delays: number[] = [];
    await session(connect);
    while (armedDelays().length > 0 && delays.length < 10) {
      delays.push(...armedDelays());
      await session(fireRetry);
    }
    return delays;
  };
  const fullBudget = Array.from(
    { length: SESSION_RETRY_MAX_ATTEMPTS - 1 },
    (_, index) => sessionRetryDelayMs(index + 1),
  );

  beforeEach(() => {
    mockTokens.set(String(A), 'token-A');
  });

  it.each([
    [
      'take',
      async () => {
        refusals.set('token-A', unavailable());
        await setPending(take('a-take', A));
      },
    ],
    [
      'stage advance',
      async () => {
        mockStageFailing.add(A);
        mockStageOwners = [A];
      },
    ],
    [
      'membership check',
      async () => {
        mockGetUserProjects.mockImplementation(async (userId: number) => {
          if (userId === A) throw unavailable();
          return [{ id: 1 }];
        });
        await setPending(take('a-take', A));
      },
    ],
  ])(
    "gives B its whole budget after A's failing %s spent A's",
    async (_kind, failA) => {
      await failA();
      expect(await runUntilNoRetry()).toEqual(fullBudget);

      refusals.set('token-B', unavailable());
      await setPending(take('b-take', B));
      expect(await runUntilNoRetry()).toEqual(fullBudget);

      expect(pendingIds()).toContain('b-take');
      expect(events.some(event => event.type === 'complete')).toBe(false);
    },
  );

  it("gives B's stage advance its whole budget after A's spent A's", async () => {
    mockStageFailing.add(A).add(B);
    mockStageOwners = [A];
    expect(await runUntilNoRetry()).toEqual(fullBudget);

    mockStageOwners = [A, B];
    expect(await runUntilNoRetry()).toEqual(fullBudget);
    expect(mockStageOwners).toEqual([A, B]);
    expect(events.some(event => event.type === 'complete')).toBe(false);
  });

  it("retries B's own stage failure beside an unrelated signed-out account", async () => {
    mockTokens.delete(String(A));
    mockStageFailing.add(B);
    mockStageOwners = [A, B];

    expect(await session(connect)).toEqual({ type: 'idle' });
    expect(mockReauth.has(String(A))).toBe(true);
    expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);
  });

  it("holds B's later take behind A's refused take and advance without retries, then sends all in order", async () => {
    refusals.set('token-A', new ApiError(403, 'Forbidden'));
    await setPending(take('a-take', A), take('b-take', B));
    mockStageOwners = [A];
    mockWaitingOnStage = new Set(['b-take']);

    expect(await session(connect)).toEqual({ type: 'idle' });
    expect(mockServerLog).toEqual([]);
    expect(pendingIds()).toEqual(['a-take', 'b-take']);
    expect(mockStageOwners).toEqual([A]);
    expect(sentTokens()).toEqual(['token-A']);
    expect(armedDelays()).toEqual([]);

    refusals.clear();
    expect(await session(connect)).toEqual({ type: 'complete' });
    expect(mockServerLog).toEqual([`take:${A}`, `stage:${A}`, `take:${B}`]);
  });
});

describe('landed work reaches Home when the session does not finish (#854)', () => {
  /** Run `trigger` and wait until the network drop pauses its session. */
  const interrupted = async (trigger: () => void) => {
    trigger();
    await waitFor(() =>
      expect(events.at(-1)).toEqual({ type: 'paused', reason: 'connectivity' }),
    );
    await flush();
  };

  beforeEach(() => {
    mockTokens.set(String(A), 'token-A');
  });

  it("refreshes Home for B's landed advance and retries only A's failed one", async () => {
    mockStageOwners = [B, A];
    mockStageFailing.add(A);
    const home = await renderHome();
    const before = home.result.current.refreshKey;

    expect(await session(connect)).toEqual({
      type: 'idle',
      contentChanged: true,
    });
    await waitFor(() =>
      expect(home.result.current.refreshKey).toBe(before + 1),
    );
    expect(mockServerLog).toEqual([`stage:${B}`]);
    expect(mockStageOwners).toEqual([A]);
    expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);

    mockStageFailing.clear();
    expect(await session(fireRetry)).toEqual({ type: 'complete' });
  });

  it.each([
    [
      'take',
      B,
      async () => {
        await setPending(take('b-take', B));
        mockStageOwners = [B];
      },
      `take:${B}`,
    ],
    [
      'stage advance',
      A,
      async () => {
        mockStageOwners = [B, A];
      },
      `stage:${B}`,
    ],
  ])(
    "tells Home about B's landed %s after the network drops on the next request",
    async (_kind, dropsOn, queueWork, landed) => {
      await queueWork();
      mockStageOffline.add(dropsOn);
      const home = await renderHome();
      const before = home.result.current.refreshKey;

      await interrupted(connect);
      expect(mockServerLog).toEqual([landed]);
      expect(home.result.current.refreshKey).toBe(before);

      // Back online, but nothing new lands: the earlier work is still reported.
      mockStageOffline.clear();
      mockStageFailing.add(dropsOn);
      expect(await session(fireRetry)).toEqual({
        type: 'idle',
        contentChanged: true,
      });
      expect(mockServerLog).toEqual([landed]);
      await waitFor(() =>
        expect(home.result.current.refreshKey).toBe(before + 1),
      );

      // And reported once.
      expect(await session(fireRetry)).toEqual({ type: 'idle' });
      expect(home.result.current.refreshKey).toBe(before + 1);
    },
  );
});
