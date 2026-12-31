// #854 / #855: queued claims from two accounts, A (7) and the active B (8).
// Runs the production adapter, claim and stage-advance wrappers, recording
// worker, membership gate and held reconcile against real SQLite. Only the
// API, connectivity, keychain and KV storage are fakes.
jest.mock('@op-engineering/op-sqlite', () => {
  const kv = new Map<string, string>();
  return {
    Storage: jest.fn().mockImplementation(() => ({
      getItemSync: (key: string) => kv.get(key) ?? null,
      setItemSync: (key: string, value: string) => {
        kv.set(key, value);
      },
      removeItemSync: (key: string) => {
        kv.delete(key);
      },
    })),
  };
});

type ConnectivityListener = (
  online: boolean,
  wifi: boolean,
  cellular?: boolean,
  type?: string,
) => void;
const mockListeners = new Set<ConnectivityListener>();
const mockClaim = jest.fn();
const mockUploadVerseAudio = jest.fn();
const mockGetUserProjects = jest.fn();
const mockGetChapterAssignment = jest.fn();
const mockSubmitChapterAssignment = jest.fn();

jest.mock('./api', () => ({
  FluentAPI: {
    claimChapterAssignment: (...args: unknown[]) => mockClaim(...args),
    uploadVerseAudio: (...args: unknown[]) => mockUploadVerseAudio(...args),
    getUserProjects: (...args: unknown[]) => mockGetUserProjects(...args),
    getChapterAssignment: (...args: unknown[]) =>
      mockGetChapterAssignment(...args),
    submitChapterAssignment: (...args: unknown[]) =>
      mockSubmitChapterAssignment(...args),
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
    isCellular: false,
    connectionType: 'wifi',
  }),
  getRecentOnlineReachability: () => null,
  SERVER_REACHABILITY_FRESH_MS: 5000,
}));
jest.mock('./userPreferences', () => ({
  getUploadOverCellular: () => false,
  subscribeToPreference: () => () => undefined,
}));
jest.mock('./keychain', () => ({
  getCredentials: async (id: string) => ({
    token: id === '7' ? 'token-A' : 'token-B',
  }),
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

import type { DB } from '@op-engineering/op-sqlite';
import * as FileSystem from 'expo-file-system/legacy';
import { setDatabase } from '../db/db';
import { runMigrations } from '../db/migrations';
import { resetFileSystemMock } from '../test/mocks/expo-file-system';
import { createRealSqliteDb, isNodeSqliteAvailable } from '../test/realSqlite';
import {
  ApiError,
  VERSE_AUDIO_ACCESS_DENIED_MESSAGE,
} from '../types/api/errors';
import { AuthError } from './authError';
import { authToken } from './authToken';
import {
  __resetRecordingSyncForTests,
  registerRecordingUploadWorker,
} from './recordingSync';
import { __resetStageAdvanceSyncForTests } from './stageAdvanceSync';
import {
  clearReauthRequired,
  isReauthRequired,
  setActiveUserId,
} from './storage';
import { onUploadSessionEvent, type UploadSessionEvent } from './syncEvents';
import {
  cancelUploadSession,
  SESSION_RETRY_MAX_ATTEMPTS,
  sessionRetryDelayMs,
  setChapterUploadWorker,
  startUploadOrchestrator,
  stopUploadOrchestrator,
} from './uploadOrchestrator';

const describeReal = isNodeSqliteAvailable() ? describe : describe.skip;

const A = 7;
const B = 8;
/** Assignment N is chapter N, whose only verse is bible text N. */
const CHAPTERS = [1, 2, 3];

async function fixtureDb(): Promise<DB> {
  const db = createRealSqliteDb();
  await runMigrations(db);
  await db.execute(`
    INSERT INTO users(id, email) VALUES (7, 'a@example.test'), (8, 'b@example.test');
    INSERT INTO languages(id, lang_name, script_direction) VALUES (1, 'Fixture', 'ltr');
    INSERT INTO books(id, code, eng_display_name) VALUES (40, 'MAT', 'Matthew');
    INSERT INTO bibles(id, language_id, name, abbreviation) VALUES (1, 1, 'Fixture', 'FIX');
    INSERT INTO projects(id, name, source_language_id, target_language_id, is_active, status, updated_at)
      VALUES (1, 'Fixture', 1, 1, 1, 'not_assigned', '2026-01-01');
    INSERT INTO user_projects(user_id, project_id) VALUES (7, 1), (8, 1);
    INSERT INTO project_units(id, project_id, status, name) VALUES (12, 1, 'not_started', '');
  `);
  for (const chapter of CHAPTERS) {
    await db.execute(
      `INSERT INTO chapter_assignments(id, project_unit_id, bible_id, book_id,
         chapter_number, assigned_user_id, status, updated_at)
       VALUES (?, 12, 1, 40, ?, ?, 'draft', '2026-01-01')`,
      [chapter, chapter, B],
    );
    await db.execute(
      `INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text)
       VALUES (?, 1, 40, ?, 1, 'Fixture')`,
      [chapter, chapter],
    );
  }
  return db;
}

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

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 5));
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await tick();
};
const until = async (condition: () => boolean | Promise<boolean>) => {
  // The active account's claim wrapper waits 500 + 1000 ms between attempts.
  const deadline = Date.now() + 5000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await tick();
  }
};

let events: UploadSessionEvent[] = [];
const ended = () =>
  events.filter(event => event.type === 'idle' || event.type === 'complete');
const completed = () => events.some(event => event.type === 'complete');
/** Run `trigger` and return how the session it starts ends. */
const session = async (trigger: () => void) => {
  const before = ended().length;
  trigger();
  await until(() => ended().length > before);
  const end = ended()[before];
  await flush();
  return end;
};
const setOnline = (online: boolean) => {
  for (const listener of [...mockListeners]) {
    listener(online, online, false, online ? 'wifi' : 'none');
  }
};
const connect = () => setOnline(true);

const unavailable = () => new ApiError(503, 'unavailable');

describeReal('queued claims from two accounts (#854, real SQLite)', () => {
  let db: DB;
  let unsubscribeEvents: () => void = () => undefined;
  /** What the server answers for a chapter's claim; the default is a win. */
  let claimAnswers: Map<number, Error | 'conflict'>;
  /** Chapters the server assigned to someone, so takes on them are allowed. */
  let serverAssigned: Set<number>;

  const queueClaim = async (chapter: number, owner: number) => {
    serverAssigned.delete(chapter);
    await db.execute(
      `UPDATE chapter_assignments SET assigned_user_id = ?, status = 'not_started'
       WHERE id = ?`,
      [owner, chapter],
    );
    await db.execute(
      `INSERT INTO chapter_claim_queue(chapter_assignment_id, user_id, claimed_at, sync_status)
       VALUES (?, ?, ?, 'pending')`,
      [chapter, owner, `2026-01-0${chapter}`],
    );
  };
  const saveTake = async (
    id: string,
    chapter: number,
    owner: number,
    status = 'pending',
  ) => {
    const path = `file:///mock-document/${id}.m4a`;
    await FileSystem.writeAsStringAsync(path, 'fake-audio');
    // Not selected: stored only, so no activation read-back is involved.
    await db.execute(
      `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
         local_file_path, is_selected, sync_status, start_chapter, start_verse,
         end_chapter, end_verse, created_at, updated_at)
       VALUES (?, ?, ?, 12, ?, 0, ?, ?, 1, ?, 1, '2026-01-01', '2026-01-01')`,
      [id, chapter, owner, path, status, chapter, chapter],
    );
  };
  const takeStatus = async (id: string) =>
    String(
      (
        await db.execute('SELECT sync_status FROM recordings WHERE id = ?', [
          id,
        ])
      ).rows[0]?.sync_status,
    );
  const queuedClaims = async () =>
    (
      await db.execute(
        `SELECT chapter_assignment_id AS id FROM chapter_claim_queue
         WHERE sync_status = 'pending' ORDER BY id`,
      )
    ).rows.map(row => Number(row.id));
  const hasConflict = async (chapter: number) =>
    Number(
      (
        await db.execute(
          'SELECT has_conflict FROM chapter_assignments WHERE id = ?',
          [chapter],
        )
      ).rows[0]?.has_conflict,
    ) === 1;

  beforeEach(async () => {
    stopUploadOrchestrator();
    __resetRecordingSyncForTests();
    __resetStageAdvanceSyncForTests();
    resetFileSystemMock();
    mockListeners.clear();
    setActiveUserId(String(B));
    clearReauthRequired(String(A));
    clearReauthRequired(String(B));
    authToken.set('token-B');
    timers = [];
    events = [];
    claimAnswers = new Map();
    serverAssigned = new Set(CHAPTERS);
    db = await fixtureDb();
    setDatabase(db);
    unsubscribeEvents = onUploadSessionEvent(event => events.push(event));

    mockGetUserProjects.mockReset().mockResolvedValue([{ id: 1 }]);
    mockGetChapterAssignment.mockReset();
    mockSubmitChapterAssignment.mockReset();
    mockClaim
      .mockReset()
      .mockImplementation(async (chapter: number, userId: number) => {
        const answer = claimAnswers.get(chapter);
        if (answer instanceof Error) throw answer;
        serverAssigned.add(chapter);
        const lost = answer === 'conflict';
        return {
          chapterAssignmentId: chapter,
          assignedUserId: lost ? 99 : userId,
          status: 'not_started',
          hasClaimConflict: lost,
        };
      });
    mockUploadVerseAudio
      .mockReset()
      .mockImplementation(async ({ bibleTextId }: { bibleTextId: number }) => {
        if (!serverAssigned.has(bibleTextId)) {
          throw new ApiError(404, VERSE_AUDIO_ACCESS_DENIED_MESSAGE);
        }
        return {
          id: bibleTextId,
          projectUnitId: 12,
          bibleTextId,
          uploadedBy: 1,
          versionToken: 1,
          conflictStatus: 'clean',
          takeId: bibleTextId,
          activeTakeId: bibleTextId,
          takes: [],
        };
      });
    registerRecordingUploadWorker();
    startUploadOrchestrator({ schedule });
  });

  afterEach(async () => {
    stopUploadOrchestrator();
    await flush();
    unsubscribeEvents();
    setChapterUploadWorker(null);
    authToken.set(null);
    await db.close();
  });

  describe("A's claim fails", () => {
    beforeEach(async () => {
      await queueClaim(1, A);
      claimAnswers.set(1, unavailable());
    });

    it('retries it, without completing, when it is the only work', async () => {
      expect(await session(connect)).toEqual({ type: 'idle' });
      expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);

      claimAnswers.clear();
      expect(await session(fireRetry)).toEqual({ type: 'complete' });
      expect(await queuedClaims()).toEqual([]);
      expect(mockClaim.mock.calls).toEqual([
        [1, A, 'token-A'],
        [1, A, 'token-A'],
      ]);
      expect(armedDelays()).toEqual([]);
    });

    it("retries it, without completing, beside B's unrelated take", async () => {
      await saveTake('b-take', 2, B);

      expect(await session(connect)).toEqual({
        type: 'idle',
        contentChanged: true,
      });
      expect(await takeStatus('b-take')).toBe('uploaded');
      expect(completed()).toBe(false);
      expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);

      // The retries stay bounded, and never turn into a completion.
      for (let i = 1; i < SESSION_RETRY_MAX_ATTEMPTS; i += 1) {
        expect(armedDelays()).toEqual([sessionRetryDelayMs(i)]);
        await session(fireRetry);
      }
      expect(armedDelays()).toEqual([]);
      expect(completed()).toBe(false);
      expect(await queuedClaims()).toEqual([1]);
    });

    it("uploads A's take on that chapter by itself once the claim lands", async () => {
      await saveTake('a-take', 1, A);
      await saveTake('b-take', 2, B);

      expect(await session(connect)).toEqual({
        type: 'idle',
        contentChanged: true,
      });
      // The masked 404 is a refusal, so only the claim can ask for a retry.
      expect(await takeStatus('a-take')).not.toBe('uploaded');
      expect(completed()).toBe(false);
      expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);

      claimAnswers.clear();
      fireRetry();
      await until(async () => (await takeStatus('a-take')) === 'uploaded');
      await flush();

      expect(ended().at(-1)).toEqual({ type: 'complete' });
      expect(armedDelays()).toEqual([]);
      expect(
        mockUploadVerseAudio.mock.calls.map(([take, token]) => [
          (take as { bibleTextId: number }).bibleTextId,
          token,
        ]),
      ).toEqual([
        [1, 'token-A'],
        [2, 'token-B'],
        [1, 'token-A'],
      ]);
    });
  });

  it("keeps A's retry when a third account's claim then hits a database error", async () => {
    const C = 9;
    await db.execute(
      `INSERT INTO users(id, email) VALUES (9, 'c@example.test')`,
    );
    await queueClaim(1, A);
    await queueClaim(3, C);
    await saveTake('b-take', 2, B);
    claimAnswers.set(1, unavailable());
    // The server refuses C's claim, and saving that refusal fails.
    claimAnswers.set(3, new ApiError(403, 'Forbidden'));
    await db.execute(`
      CREATE TRIGGER claim_write_fails BEFORE UPDATE ON chapter_claim_queue
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END
    `);

    // Losing the owners here would report `complete` and arm no retry.
    expect(await session(connect)).toEqual({
      type: 'idle',
      contentChanged: true,
    });
    expect(await takeStatus('b-take')).toBe('uploaded');
    expect(await queuedClaims()).toEqual([1, 3]);
    expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);

    await db.execute('DROP TRIGGER claim_write_fails');
    claimAnswers.clear();
    expect(await session(fireRetry)).toEqual({ type: 'complete' });
    expect(mockClaim.mock.calls.map(call => call.slice(0, 2))).toEqual([
      [1, A],
      [3, C],
      [1, A],
      [3, C],
    ]);
    expect(await queuedClaims()).toEqual([]);
    expect(armedDelays()).toEqual([]);
  });

  it.each([
    ['the active account', B, A],
    ['another account', A, B],
  ])(
    'starts nothing when a claim of %s lands after Cancel with a take held',
    async (_who, owner, nextOwner) => {
      await saveTake('held-take', 1, owner, 'held');
      await queueClaim(1, owner);
      await queueClaim(3, nextOwner);
      let land: () => void = () => undefined;
      const answer = mockClaim.getMockImplementation()!;
      mockClaim.mockImplementationOnce(
        (...args: unknown[]) =>
          new Promise(resolve => {
            land = () => resolve(answer(...args));
          }),
      );
      connect();
      await until(() => mockClaim.mock.calls.length === 1);
      await cancelUploadSession();
      const before = events.length;

      land();
      await until(async () => !(await queuedClaims()).includes(1));
      await flush();

      expect(mockClaim).toHaveBeenCalledTimes(1);
      expect(mockUploadVerseAudio).not.toHaveBeenCalled();
      expect(await takeStatus('held-take')).toBe('held');
      expect(await queuedClaims()).toEqual([3]);
      expect(events).toHaveLength(before);
      expect(armedDelays()).toEqual([]);

      // The take was ready to go: only the cancel held it back.
      setOnline(false);
      expect(await session(connect)).toEqual({ type: 'complete' });
      expect(await takeStatus('held-take')).toBe('uploaded');
    },
  );

  it("still completes past B's own failed claim beside takes (#886)", async () => {
    await queueClaim(3, B);
    claimAnswers.set(3, unavailable());
    await saveTake('b-take', 2, B);

    expect(await session(connect)).toEqual({ type: 'complete' });
    expect(await takeStatus('b-take')).toBe('uploaded');
    expect(await queuedClaims()).toEqual([3]);
    expect(armedDelays()).toEqual([]);
  }, 15000);

  describe('a claim that landed before the push failed', () => {
    it("reports B's lost race when a later claim fails every attempt", async () => {
      await queueClaim(1, B);
      await queueClaim(3, B);
      claimAnswers.set(1, 'conflict');
      claimAnswers.set(3, unavailable());

      // The conflict is saved in the first of the wrapper's three attempts.
      expect(await session(connect)).toEqual({
        type: 'idle',
        contentChanged: true,
      });
      expect(mockClaim.mock.calls.map(([chapter]) => chapter)).toEqual([
        1, 3, 3, 3,
      ]);
      expect(await hasConflict(1)).toBe(true);
      expect(await queuedClaims()).toEqual([3]);

      // Reported once.
      expect(await session(fireRetry)).toEqual({ type: 'idle' });
    }, 15000);

    it("reports B's landed claim when its token is then rejected", async () => {
      await queueClaim(1, B);
      await queueClaim(3, B);
      claimAnswers.set(3, new AuthError('expired', 'TOKEN_EXPIRED'));

      expect(await session(connect)).toEqual({
        type: 'idle',
        contentChanged: true,
      });
      expect(await queuedClaims()).toEqual([3]);
      expect(isReauthRequired(String(B))).toBe(true);
      expect(completed()).toBe(false);
    });

    it("reports A's landed claim, retries its failed one, and releases its held take", async () => {
      await saveTake('a-held', 1, A, 'held');
      await queueClaim(1, A);
      await queueClaim(3, A);
      claimAnswers.set(3, unavailable());

      expect(await session(connect)).toEqual({
        type: 'idle',
        contentChanged: true,
      });
      expect(await queuedClaims()).toEqual([3]);
      expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);

      await session(fireRetry);
      expect(await takeStatus('a-held')).toBe('uploaded');
      expect(completed()).toBe(false);
    });

    it('reports it after the link drops on the next claim', async () => {
      await queueClaim(1, A);
      await queueClaim(3, A);
      let dropLink: (error: Error) => void = () => undefined;
      const answer = mockClaim.getMockImplementation()!;
      mockClaim.mockImplementation((chapter: number, ...rest: unknown[]) =>
        chapter === 3
          ? new Promise((_resolve, reject) => {
              dropLink = reject;
            })
          : answer(chapter, ...rest),
      );

      connect();
      await until(() => mockClaim.mock.calls.length === 2);
      setOnline(false);
      await until(() => events.at(-1)?.type === 'paused');
      dropLink(new ApiError(0, 'Network request failed'));
      await flush();
      expect(ended()).toEqual([]);

      mockClaim.mockImplementation(answer);
      claimAnswers.set(3, unavailable());
      expect(await session(connect)).toEqual({
        type: 'idle',
        contentChanged: true,
      });
      expect(await session(fireRetry)).toEqual({ type: 'idle' });
    });
  });

  it('leaves the next session alone when a claim lands after an account switch', async () => {
    await saveTake('a-held', 1, A, 'held');
    await queueClaim(1, A);
    let land: () => void = () => undefined;
    const answer = mockClaim.getMockImplementation()!;
    mockClaim.mockImplementationOnce(
      (...args: unknown[]) =>
        new Promise(resolve => {
          land = () => resolve(answer(...args));
        }),
    );
    connect();
    await until(() => mockClaim.mock.calls.length === 1);

    // What an account switch does to the orchestrator.
    stopUploadOrchestrator();
    startUploadOrchestrator({ schedule });
    claimAnswers.set(1, unavailable());
    expect(await session(connect)).toEqual({ type: 'idle' });
    const before = events.length;
    const membershipChecks = mockGetUserProjects.mock.calls.length;

    claimAnswers.clear();
    land();
    await flush();
    expect(await queuedClaims()).toEqual([]);
    expect(events).toHaveLength(before);
    expect(mockGetUserProjects).toHaveBeenCalledTimes(membershipChecks);

    // The new session's own retry still picks the take up.
    await session(fireRetry);
    expect(await takeStatus('a-held')).toBe('uploaded');
  });

  it("reports B's landed stage advance when its token is then rejected", async () => {
    for (const chapter of [1, 3]) {
      await db.execute(
        `INSERT INTO stage_advance_queue(chapter_assignment_id, user_id, from_status,
           to_status, created_at, sync_status)
         VALUES (?, ?, 'draft', 'peer_check', ?, 'pending')`,
        [chapter, B, `2026-01-0${chapter}`],
      );
    }
    mockGetChapterAssignment.mockImplementation(async (chapter: number) => {
      if (chapter === 3) throw new AuthError('expired', 'TOKEN_EXPIRED');
      return { chapterAssignmentId: chapter, status: 'draft' };
    });
    mockSubmitChapterAssignment.mockImplementation(async (chapter: number) => ({
      chapterAssignmentId: chapter,
      status: 'peer_check',
    }));

    expect(await session(connect)).toEqual({
      type: 'idle',
      contentChanged: true,
    });
    expect(mockSubmitChapterAssignment.mock.calls).toEqual([[1, 'token-B']]);
    expect(isReauthRequired(String(B))).toBe(true);
    expect(completed()).toBe(false);
    expect(armedDelays()).toEqual([sessionRetryDelayMs(1)]);
  });
});
