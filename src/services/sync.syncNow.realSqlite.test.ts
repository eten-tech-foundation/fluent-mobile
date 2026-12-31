/**
 * Sync Now against real SQLite and a mocked API (#1097).
 *
 * The PM resolves a claim conflict on web. Sync Now has to bring the new owner
 * and the cleared warning to the phone even when an earlier step fails, and a
 * tap must not reuse a Sync Now that already started fetching.
 */
const mockKv = new Map<string, string>();
jest.mock('@op-engineering/op-sqlite', () => ({
  Storage: jest.fn().mockImplementation(() => ({
    getItemSync: (k: string) => mockKv.get(k) ?? null,
    setItemSync: (k: string, v: string) => void mockKv.set(k, String(v)),
    removeItemSync: (k: string) => void mockKv.delete(k),
    getAllKeys: () => [...mockKv.keys()],
  })),
}));
jest.mock('./connectivity', () => ({
  getConnectivitySnapshot: jest.fn().mockResolvedValue({
    isOnline: true,
    isWifi: true,
    isCellular: false,
    connectionType: 'wifi',
  }),
  SERVER_REACHABILITY_FRESH_MS: 5000,
}));
jest.mock('./keychain', () => ({
  getCredentials: jest.fn().mockResolvedValue({ token: 't' }),
  getTempCredentials: jest.fn(),
  clearCredentials: jest.fn(),
}));
jest.mock('./userOrgGrants', () => ({
  getObserverProjectIds: jest.fn(() => []),
  persistOrgGrantsFromUserResponse: jest.fn(),
  refreshUserOrgGrants: jest.fn().mockResolvedValue(undefined),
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
jest.mock('./api', () => ({
  FluentAPI: {
    getLanguages: jest.fn(),
    getBooks: jest.fn(),
    getBibles: jest.fn(),
    getUserProjects: jest.fn(),
    getUserMilestones: jest.fn(),
    getChapterAssignments: jest.fn(),
    getUserChapterAssignments: jest.fn(),
    getBibleTexts: jest.fn(),
    getPericopeSets: jest.fn(),
    getPericopeSet: jest.fn(),
    getLanguage: jest.fn(),
    getBook: jest.fn(),
    getBible: jest.fn(),
  },
}));

import type { DB } from '@op-engineering/op-sqlite';
import { setDatabase } from '../db/db';
import { runMigrations } from '../db/migrations';
import { createRealSqliteDb, isNodeSqliteAvailable } from '../test/realSqlite';
import { FluentAPI } from './api';
import {
  getLastSyncedAt,
  getUserBibleTextSyncedAt,
  getUserLastSyncedAt,
  setCatalogueQuietSince,
  setUserLastSyncedAt,
  setUserSync,
} from './storage';
import { AuthError } from './authError';
import * as sync from './sync';

const describeReal = isNodeSqliteAvailable() ? describe : describe.skip;

const api = FluentAPI as unknown as Record<string, jest.Mock>;
const T0 = '2026-12-04T10:00:00.000Z';
const T1 = '2026-12-04T11:00:00.000Z';

let db: DB;
/** The server as the PM leaves it: who owns chapter 10 and whether the claim flag is still set. */
let server: { owner: number; claim: boolean; updatedAt: string };

const chapterRow = () => ({
  chapterAssignmentId: 10,
  projectId: 1,
  projectUnitId: 12,
  bibleId: 1,
  bookId: 40,
  chapterNumber: 3,
  assignedUserId: server.owner,
  peerCheckerId: null,
  status: 'draft',
  submittedTime: null,
  updatedAt: server.updatedAt,
  hasClaimConflict: server.claim,
});

async function localChapter(): Promise<{ owner: number; conflict: number }> {
  const result = await db.execute(
    'SELECT assigned_user_id AS o, has_conflict AS c FROM chapter_assignments WHERE id = 10',
  );
  const r = result.rows[0] as { o: number; c: number };
  return { owner: r.o, conflict: r.c };
}

function syncNow(): Promise<string> {
  return sync.syncAllUsers().then(
    () => 'ok',
    (e: Error) => `error: ${e.message}`,
  );
}

/** The PM resolved on web after account 7 lost the claim: 7 owns the chapter, no flag. */
function pmResolved(updatedAt = '2026-12-04T10:30:00.000Z') {
  server = { owner: 7, claim: false, updatedAt };
}

beforeEach(async () => {
  mockKv.clear();
  sync.__resetFullSyncSingleFlightForTests();
  sync.__resetMetadataRefreshFreshnessForTests();
  // Retry and backoff delays inside sync must not slow the test down.
  jest.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
    setImmediate(fn);
    return 0;
  }) as unknown as typeof setTimeout);
  db = createRealSqliteDb();
  await runMigrations(db);
  setDatabase(db);
  await db.execute(`
    INSERT INTO users(id, email) VALUES (7, 'a@example.test'), (8, 'b@example.test');
    INSERT INTO languages(id, lang_name, script_direction) VALUES (1, 'F', 'ltr');
    INSERT INTO books(id, code, eng_display_name) VALUES (40, 'PSA', 'Psalms');
    INSERT INTO bibles(id, language_id, name, abbreviation) VALUES (1, 1, 'F', 'F');
    INSERT INTO pericope_sets(id, name) VALUES (1, 'Set');
    INSERT INTO projects(id, name, source_language_id, target_language_id, is_active, status, updated_at, pericope_set_id) VALUES (1, 'F', 1, 1, 1, 'active', '2026-01-01', 1);
    INSERT INTO project_units(id, project_id, status, name) VALUES (12, 1, 'not_started', '');
    INSERT INTO user_projects(user_id, project_id) VALUES (7, 1);
    INSERT INTO chapter_assignments(id, project_unit_id, bible_id, book_id, chapter_number, assigned_user_id, status, updated_at, has_conflict) VALUES (10, 12, 1, 40, 3, 8, 'draft', '${T0}', 1);
    INSERT INTO chapter_assignments(id, project_unit_id, bible_id, book_id, chapter_number, assigned_user_id, status, updated_at, has_conflict) VALUES (11, 12, 1, 40, 4, 7, 'draft', '${T0}', 0);`);
  setUserSync('7', 'a@example.test');
  setUserLastSyncedAt('7', T0);
  Object.values(api).forEach(m => m.mockReset());
  ['getLanguages', 'getBooks', 'getBibles', 'getPericopeSets'].forEach(k =>
    api[k].mockResolvedValue([]),
  );
  api.getUserMilestones.mockResolvedValue({
    data: [
      {
        id: 12,
        projectId: 1,
        name: '',
        status: 'not_started',
        projectUnitId: 12,
      },
    ],
  });
  api.getPericopeSet.mockResolvedValue({ status: 304, etag: null });
  api.getUserProjects.mockResolvedValue({
    data: [
      {
        id: 1,
        name: 'F',
        sourceLanguage: 1,
        targetLanguage: 1,
        sourceLanguageId: 1,
        targetLanguageId: 1,
        isActive: true,
        status: 'active',
        updatedAt: '2026-01-01',
        pericopeSetId: 1,
      },
    ],
  });
  api.getLanguage.mockResolvedValue({
    id: 1,
    langName: 'F',
    scriptDirection: 'ltr',
  });
  api.getBible.mockResolvedValue({
    id: 1,
    languageId: 1,
    name: 'F',
    abbreviation: 'F',
  });
  api.getBook.mockResolvedValue({
    id: 40,
    code: 'PSA',
    eng_display_name: 'Psalms',
  });
  api.getBibleTexts.mockResolvedValue({ syncedAt: T1, data: [] });
  // Same rule as fluent-api: /chapter-assignments is filtered by updatedAt.
  api.getChapterAssignments.mockImplementation(
    async (_user: number, after?: string) => ({
      syncedAt: T1,
      data: !after || server.updatedAt > after ? [chapterRow()] : [],
    }),
  );
  api.getUserChapterAssignments.mockImplementation(async () => ({
    assignedChapters: [],
    peerCheckChapters: [],
  }));
});

afterEach(async () => {
  jest.restoreAllMocks();
  await db.close();
});

describeReal('Sync Now fetches assignments when an earlier step fails', () => {
  it('updates the owner and the warning on a normal Sync Now', async () => {
    pmResolved();

    expect(await syncNow()).toBe('ok');

    expect(await localChapter()).toEqual({ owner: 7, conflict: 0 });
  });

  it.each([
    'getBibles',
    'getPericopeSets',
    'getUserProjects',
    'getUserMilestones',
  ])(
    'still updates the chapter and ends with the error when %s fails',
    async key => {
      pmResolved();
      const lastSyncedBefore = getLastSyncedAt();
      api[key].mockRejectedValue(new Error(`${key} down`));

      expect(await syncNow()).toBe(`error: ${key} down`);

      expect(await localChapter()).toEqual({ owner: 7, conflict: 0 });
      expect(getLastSyncedAt()).toBe(lastSyncedBefore);
    },
  );

  it('pulls pericopes and Bible text when nothing fails', async () => {
    pmResolved();

    await syncNow();

    expect(api.getPericopeSet).toHaveBeenCalled();
    expect(api.getBibleTexts).toHaveBeenCalled();
  });

  it('does not pull pericopes or Bible text when the base data failed', async () => {
    pmResolved();
    api.getBibles.mockRejectedValue(new Error('bibles down'));

    await syncNow();

    expect(api.getPericopeSet).not.toHaveBeenCalled();
    expect(api.getBibleTexts).not.toHaveBeenCalled();
    expect(getUserBibleTextSyncedAt('7')).toBe('');
  });

  it('skips only the pericopes when the pericope sets failed', async () => {
    pmResolved();
    api.getPericopeSets.mockRejectedValue(new Error('sets down'));

    await syncNow();

    expect(api.getPericopeSet).not.toHaveBeenCalled();
    expect(api.getBibleTexts).toHaveBeenCalled();
  });

  it('moves the assignment cursor when only the projects step failed', async () => {
    pmResolved();
    api.getUserProjects.mockRejectedValue(new Error('projects down'));

    await syncNow();

    expect(getUserLastSyncedAt('7')).toBe(T1);
  });

  it('ends with a session error when sign-in expired in an earlier step, and still pulls assignments', async () => {
    pmResolved();
    api.getUserProjects.mockRejectedValue(new AuthError('expired'));

    expect(await syncNow()).toBe(
      'error: Session expired. Please sign in again.',
    );

    expect(await localChapter()).toEqual({ owner: 7, conflict: 0 });
  });

  it('does not fail the sync when another account fails an earlier step', async () => {
    pmResolved();
    setUserSync('8', 'b@example.test');
    setUserSync('7', 'a@example.test');
    const projects = await api.getUserProjects();
    api.getUserProjects.mockImplementation(async (userId: number) => {
      if (userId === 8) throw new Error('account 8 projects down');
      return projects;
    });

    expect(await syncNow()).toBe('ok');

    expect(await localChapter()).toEqual({ owner: 7, conflict: 0 });
  });

  it('keeps the chapters of a project already stored when the pull also returns one that is not', async () => {
    pmResolved();
    api.getUserProjects.mockRejectedValue(new Error('projects down'));
    api.getChapterAssignments.mockImplementation(async () => ({
      syncedAt: T1,
      data: [
        chapterRow(),
        {
          ...chapterRow(),
          chapterAssignmentId: 20,
          projectId: 2,
          projectUnitId: 22,
          chapterNumber: 5,
        },
      ],
    }));

    expect(await syncNow()).toBe('error: projects down');

    expect(await localChapter()).toEqual({ owner: 7, conflict: 0 });
    // The membership of the missing project is not inserted, so the account's
    // own chapter work still runs and the cursor stays where it was.
    expect(api.getUserChapterAssignments).toHaveBeenCalled();
    const members = await db.execute(
      'SELECT project_id AS p FROM user_projects WHERE user_id = 7 ORDER BY project_id',
    );
    expect(members.rows.map(r => (r as { p: number }).p)).toEqual([1]);
  });

  it('keeps the first error when permissions, projects and assignments all fail', async () => {
    pmResolved();
    api.getUserProjects.mockRejectedValue(new Error('projects down'));
    api.getChapterAssignments.mockRejectedValue(new Error('assignments down'));

    expect(await syncNow()).toBe('error: projects down');
  });
});

describeReal(
  'Sync Now does not reuse a Sync Now that is already running',
  () => {
    /** Hold the first Sync Now inside its Bible text pull, after assignments were fetched. */
    function holdFirstSyncAtBibleTexts() {
      let release!: () => void;
      const gate = new Promise<void>(r => {
        release = r;
      });
      let reached!: () => void;
      const at = new Promise<void>(r => {
        reached = r;
      });
      api.getBibleTexts.mockImplementation(async () => {
        reached();
        await gate;
        return { syncedAt: T1, data: [] };
      });
      return { release, at };
    }

    it('does a new fetch for a tap that arrives while another Sync Now is running', async () => {
      server = { owner: 8, claim: true, updatedAt: T0 };
      const { release, at } = holdFirstSyncAtBibleTexts();

      const first = syncNow();
      await at;
      pmResolved('2026-12-04T11:30:00.000Z');
      const second = syncNow();
      release();
      await Promise.all([first, second]);

      expect(api.getChapterAssignments).toHaveBeenCalledTimes(2);
      expect(await localChapter()).toEqual({ owner: 7, conflict: 0 });
    });

    it('lets quick repeated taps share one extra fetch', async () => {
      server = { owner: 8, claim: true, updatedAt: T0 };
      const { release, at } = holdFirstSyncAtBibleTexts();

      const first = syncNow();
      await at;
      pmResolved('2026-12-04T11:30:00.000Z');
      const taps = [syncNow(), syncNow(), syncNow()];
      release();
      await Promise.all([first, ...taps]);

      expect(api.getChapterAssignments).toHaveBeenCalledTimes(2);
    });

    it('still joins a Sync Now that has not started yet', async () => {
      pmResolved();

      await Promise.all([syncNow(), syncNow()]);

      expect(api.getChapterAssignments).toHaveBeenCalledTimes(1);
    });

    // Guards that the `started` flag leaves the automatic refresh untouched.
    it('keeps the 15 minute wait of the automatic refresh', async () => {
      pmResolved();
      setCatalogueQuietSince('7', Date.now() - 60_000);

      await sync.refreshChapterMetadataIfOnline(7);

      expect(api.getChapterAssignments).not.toHaveBeenCalled();
    });
  },
);
