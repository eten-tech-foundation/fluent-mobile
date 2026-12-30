/**
 * Two offline devices send the same chapter to Community Review: what the
 * second device shows after it syncs, in the order the app really syncs
 * (assignment pull first, then the stage advance upload).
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
    getChapterAssignment: jest.fn(),
    submitChapterAssignment: jest.fn(),
  },
}));

import type { DB } from '@op-engineering/op-sqlite';
import { setDatabase } from '../db/db';
import { runMigrations } from '../db/migrations';
import {
  setChapterAssignmentPeerChecker,
  updateChapterAssignmentStatusLocally,
} from '../db/repository';
import { createRealSqliteDb, isNodeSqliteAvailable } from '../test/realSqlite';
import { FluentAPI } from './api';
import { setUserLastSyncedAt, setUserSync } from './storage';
import * as sync from './sync';

const describeReal = isNodeSqliteAvailable() ? describe : describe.skip;

const api = FluentAPI as unknown as Record<string, jest.Mock>;
const T0 = '2026-12-04T10:00:00.000Z';
const T_SERVER_ADVANCE = '2026-12-04T10:30:00.000Z';
const T_PULL_1 = '2026-12-04T11:00:00.000Z';
const T_PULL_2 = '2026-12-04T12:00:00.000Z';

let db: DB;
/** Device 1 (user 5) already sent chapter 10 to Community Review and set itself peer checker. */
const serverRow = {
  chapterAssignmentId: 10,
  projectId: 1,
  projectUnitId: 12,
  bibleId: 1,
  bookId: 40,
  chapterNumber: 3,
  assignedUserId: 4,
  peerCheckerId: 5,
  status: 'community_review',
  chapterStatus: 'community_review',
  submittedTime: null,
  updatedAt: T_SERVER_ADVANCE,
  hasClaimConflict: false,
};

async function localChapter() {
  const result = await db.execute(
    'SELECT status, peer_checker_id AS peer FROM chapter_assignments WHERE id = 10',
  );
  const r = result.rows[0] as { status: string; peer: number | null };
  return { status: r.status, peer: r.peer };
}

beforeEach(async () => {
  mockKv.clear();
  sync.__resetFullSyncSingleFlightForTests();
  sync.__resetMetadataRefreshFreshnessForTests();
  db = createRealSqliteDb();
  await runMigrations(db);
  setDatabase(db);
  await db.execute(`
    INSERT INTO users(id, email) VALUES (4, 'a@example.test'), (5, 'd1@example.test'), (6, 'd2@example.test');
    INSERT INTO languages(id, lang_name, script_direction) VALUES (1, 'F', 'ltr');
    INSERT INTO books(id, code, eng_display_name) VALUES (40, 'PSA', 'Psalms');
    INSERT INTO bibles(id, language_id, name, abbreviation) VALUES (1, 1, 'F', 'F');
    INSERT INTO projects(id, name, source_language_id, target_language_id, is_active, status, updated_at) VALUES (1, 'F', 1, 1, 1, 'active', '2026-01-01');
    INSERT INTO project_units(id, project_id, status, name) VALUES (12, 1, 'not_started', '');
    INSERT INTO user_projects(user_id, project_id) VALUES (6, 1);
    INSERT INTO chapter_assignments(id, project_unit_id, bible_id, book_id, chapter_number, assigned_user_id, status, updated_at) VALUES (10, 12, 1, 40, 3, 4, 'peer_check', '${T0}');`);
  // This device is user 6; its last assignment pull was at T0.
  setUserSync('6', 'd2@example.test');
  setUserLastSyncedAt('6', T0);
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
  api.getBibleTexts.mockResolvedValue({ syncedAt: T_PULL_1, data: [] });
  // Same rule as fluent-api: /self/chapter-assignments/all is filtered by updatedAt.
  let pulls = 0;
  api.getChapterAssignments.mockImplementation(
    async (_user: number, after?: string) => ({
      syncedAt: ++pulls === 1 ? T_PULL_1 : T_PULL_2,
      data: !after || serverRow.updatedAt > after ? [serverRow] : [],
    }),
  );
  // User 6 is neither the assignee nor the peer checker on the server.
  api.getUserChapterAssignments.mockResolvedValue({
    assignedChapters: [],
    peerCheckChapters: [],
  });
  // The server is already at the stage this device queued.
  api.getChapterAssignment.mockResolvedValue({
    ...serverRow,
    id: 10,
  });
});

afterEach(async () => {
  await db.close();
});

describeReal('Two offline advances to Community Review (second device)', () => {
  async function secondDeviceAdvancedOffline() {
    await updateChapterAssignmentStatusLocally(10, 'community_review', 6, 6);
    expect(await localChapter()).toEqual({
      status: 'community_review',
      peer: 6,
    });
  }

  it('drops the second advance without sending it', async () => {
    await secondDeviceAdvancedOffline();

    await sync.syncAllUsers();

    expect(api.getChapterAssignment).toHaveBeenCalledWith(
      10,
      expect.any(String),
    );
    expect(api.submitChapterAssignment).not.toHaveBeenCalled();
    const queue = await db.execute(
      'SELECT COUNT(*) AS n FROM stage_advance_queue',
    );
    expect(Number((queue.rows[0] as { n: number }).n)).toBe(0);
  });

  // The pull runs before the drain, so it sees the queued advance and keeps
  // peer checker 6; the drain then deletes the row and the cursor moves past the
  // server's change. The next pull does not return the chapter, and user 6 is
  // neither assignee nor peer checker, so `/self/chapter-assignments` does not
  // list it either. The drain therefore takes the server's peer checker from the
  // GET it already made. The local advance is stamped with the real clock, so
  // the drain must not compare local `updated_at`.
  it('takes the server peer checker on the first sync and keeps it on the next', async () => {
    await secondDeviceAdvancedOffline();

    await sync.syncAllUsers();
    expect(await localChapter()).toEqual({
      status: 'community_review',
      peer: 5,
    });

    // Later syncs keep the server's value.
    await sync.syncAllUsers();
    expect(await localChapter()).toEqual({
      status: 'community_review',
      peer: 5,
    });
  });

  it('keeps the local peer checker when the local stage no longer matches the target', async () => {
    await secondDeviceAdvancedOffline();
    await db.execute(
      `UPDATE chapter_assignments SET status = 'peer_check' WHERE id = 10`,
    );

    await setChapterAssignmentPeerChecker(10, 5, 'community_review');

    expect(await localChapter()).toEqual({
      status: 'peer_check',
      peer: 6,
    });
  });

  it('does not overwrite the local peer checker when a newer local advance lands during the drain GET', async () => {
    await secondDeviceAdvancedOffline();
    // While the drain's GET is in flight, this device moves the chapter on to
    // a different stage. The server answer that follows is stale for it.
    api.getChapterAssignment.mockImplementationOnce(async () => {
      await db.execute(
        `UPDATE chapter_assignments SET status = 'peer_check' WHERE id = 10`,
      );
      return { ...serverRow, id: 10 };
    });

    await sync.syncAllUsers();

    expect(await localChapter()).toEqual({
      status: 'peer_check',
      peer: 6,
    });
  });
});
