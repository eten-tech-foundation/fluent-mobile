import type { DB } from '@op-engineering/op-sqlite';
import { createRealSqliteDb } from '../test/realSqlite';
import { runMigrations } from './migrations';
import {
  addRecordingTake,
  deleteRecordingTake,
  getCoveredChapterStatuses,
  getReadOnlyTakeIds,
  getReadOnlyTakeIdsAmong,
  selectRecordingTake,
  setCanonicalTake,
} from './recordingsRepository';
import {
  insertChapterAssignmentSyncData,
  updateChapterAssignmentStatusLocally,
} from './repository';
import { hasPendingStageAdvance } from './queries';

let mockDb: DB;
let mockActiveUser = '4';
jest.mock('./db', () => ({ getDatabase: () => mockDb }));
jest.mock('../services/storage', () => ({
  getActiveUserId: () => mockActiveUser,
  getUserIdSync: () => mockActiveUser,
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));
jest.mock('../services/recordingDataEvents', () => ({
  emitRecordingDataChanged: jest.fn(),
}));

const DRAFTER = 4;
const CHECKER = 6;
/** Neither the drafter nor the checker. */
const THIRD = 8;

async function setChapter(
  status: string,
  peerCheckerId: number | null = null,
  id = 7,
) {
  await mockDb.execute(
    'UPDATE chapter_assignments SET status = ?, peer_checker_id = ? WHERE id = ?',
    [status, peerCheckerId, id],
  );
}

async function chapterStatus(): Promise<string> {
  const { rows } = await mockDb.execute(
    'SELECT status FROM chapter_assignments WHERE id = 7',
  );
  return String(rows[0]?.status);
}

/** Record as `userId`, stamping the chapter's status the way the app does. */
async function record(id: string, userId: number, bibleTextId = 11) {
  mockActiveUser = String(userId);
  await addRecordingTake({
    id,
    bibleTextId,
    projectUnitId: 580,
    localFilePath: `file:///${id}.m4a`,
    recordedStatus: await chapterStatus(),
  });
}

/** Record a passage over chapters 1 and 2 (assignments 7 and 8). */
async function recordAcross(id: string, userId: number) {
  mockActiveUser = String(userId);
  await addRecordingTake({
    id,
    bibleTextId: 11,
    projectUnitId: 580,
    localFilePath: `file:///${id}.m4a`,
    granularity: 'pericope',
    startChapter: 1,
    startVerse: 1,
    endChapter: 2,
    endVerse: 1,
    recordedStatus: await chapterStatus(),
    recordedChapterStatuses: await getCoveredChapterStatuses({
      bibleTextId: 11,
      startChapter: 1,
      endChapter: 2,
      projectUnitId: 580,
    }),
  });
}

/** What the passage player hides the delete action on. */
const readOnlyInUi = (userId: number) => getReadOnlyTakeIds(1, 1, 580, userId);

/** Why a delete did or didn't happen, as the hook and the player see it. */
async function deleteResultAs(userId: number, id: string) {
  mockActiveUser = String(userId);
  return deleteRecordingTake(id);
}

const deleteAs = async (userId: number, id: string): Promise<boolean> =>
  (await deleteResultAs(userId, id)) === 'deleted';

/** Record with no project unit, as takes from before #613 are stored. */
async function recordWithoutUnit(id: string, userId: number) {
  mockActiveUser = String(userId);
  await addRecordingTake({
    id,
    bibleTextId: 11,
    projectUnitId: null,
    localFilePath: `file:///${id}.m4a`,
    recordedStatus: await chapterStatus(),
  });
}

async function takes(): Promise<Record<string, unknown>[]> {
  const { rows } = await mockDb.execute(
    'SELECT id, recorded_status, is_canonical FROM recordings ORDER BY id',
  );
  return rows as Record<string, unknown>[];
}

const takeIds = async () => (await takes()).map(row => row.id);

describe('read-only takes against real SQLite (#887)', () => {
  beforeEach(async () => {
    mockActiveUser = String(DRAFTER);
    mockDb = createRealSqliteDb();
    await runMigrations(mockDb);
    await mockDb.execute(`
      INSERT INTO users (id, email) VALUES (4, 'drafter@example.test'), (6, 'checker@example.test'), (8, 'third@example.test');
      INSERT INTO languages (id, lang_name, script_direction) VALUES (1, 'English', 'ltr');
      INSERT INTO books (id, code, eng_display_name) VALUES (1, 'GEN', 'Genesis');
      INSERT INTO bibles (id, language_id, name, abbreviation) VALUES (1, 1, 'Test Bible', 'TST');
      INSERT INTO projects (id, name, source_language_id, target_language_id, is_active, status, updated_at)
        VALUES (100, 'Project', 1, 1, 1, 'not_assigned', '2026-10-26');
      INSERT INTO project_units (id, project_id, status, name)
        VALUES (580, 100, 'not_started', 'One'), (581, 100, 'not_started', 'Two');
      INSERT INTO bible_texts (id, bible_id, book_id, chapter_number, verse_number, text)
        VALUES (11, 1, 1, 1, 1, 'one'), (12, 1, 1, 1, 2, 'two'), (21, 1, 1, 2, 1, 'three');
      INSERT INTO chapter_assignments
        (id, project_unit_id, bible_id, book_id, chapter_number, assigned_user_id, status, updated_at)
        VALUES (7, 580, 1, 1, 1, 4, 'draft', '2026-10-26'),
               (8, 580, 1, 1, 2, 4, 'draft', '2026-10-26'),
               (9, 581, 1, 1, 1, 4, 'draft', '2026-10-26');
    `);
  });

  afterEach(async () => {
    await mockDb.close();
  });

  it('keeps every Drafter take once the chapter is sent, while the send is still queued (AC1, AC4)', async () => {
    await record('v1-a', DRAFTER);
    await record('v1-b', DRAFTER);
    await record('v2', DRAFTER, 12);

    await updateChapterAssignmentStatusLocally(
      7,
      'peer_check',
      undefined,
      DRAFTER,
    );
    expect(await hasPendingStageAdvance(7)).toBe(true);

    for (const id of ['v1-a', 'v1-b', 'v2']) {
      await expect(deleteAs(DRAFTER, id)).resolves.toBe(false);
    }
    expect(await takeIds()).toEqual(['v1-a', 'v1-b', 'v2']);
  });

  it('still refuses after a pull that has not seen the queued send (AC4)', async () => {
    await record('v1', DRAFTER);
    await updateChapterAssignmentStatusLocally(
      7,
      'peer_check',
      undefined,
      DRAFTER,
    );
    await insertChapterAssignmentSyncData([
      {
        chapterAssignmentId: 7,
        projectId: 100,
        projectUnitId: 580,
        bibleId: 1,
        bookId: 1,
        chapterNumber: 1,
        chapterStatus: 'draft',
        assignedUserId: DRAFTER,
        updatedAt: '2026-10-27T00:00:00.000Z',
      },
    ]);

    await expect(deleteAs(DRAFTER, 'v1')).resolves.toBe(false);
    expect(await takeIds()).toEqual(['v1']);
  });

  it('lets a Peer Checker delete their take until Community Review (AC2)', async () => {
    await setChapter('peer_check', CHECKER);
    await record('check-1', CHECKER);
    await record('check-2', CHECKER);

    await expect(deleteAs(CHECKER, 'check-1')).resolves.toBe(true);
    expect(await takeIds()).toEqual(['check-2']);

    await setChapter('community_review', CHECKER);
    await expect(deleteAs(CHECKER, 'check-2')).resolves.toBe(false);
    expect(await takeIds()).toEqual(['check-2']);
  });

  it("makes the Peer Checker's take official and keeps the Drafter's (AC3)", async () => {
    await record('draft', DRAFTER);
    await setCanonicalTake('draft');
    await setChapter('peer_check', CHECKER);
    await record('check', CHECKER);

    await selectRecordingTake('check');
    await setCanonicalTake('check');

    expect(await takes()).toEqual([
      { id: 'check', recorded_status: 'peer_check', is_canonical: 1 },
      { id: 'draft', recorded_status: 'draft', is_canonical: 0 },
    ]);
    await expect(deleteAs(DRAFTER, 'draft')).resolves.toBe(false);
    expect(await takeIds()).toEqual(['check', 'draft']);
  });

  it('deletes as before in Draft, including a take that started the chapter (AC6)', async () => {
    await setChapter('not_started');
    await record('first', DRAFTER);
    await setChapter('draft');
    await record('second', DRAFTER);

    await expect(deleteAs(DRAFTER, 'first')).resolves.toBe(true);
    await expect(deleteAs(DRAFTER, 'second')).resolves.toBe(true);
    expect(await takeIds()).toEqual([]);
  });

  it("still refuses another account's take in the current status", async () => {
    await record('draft', DRAFTER);
    await expect(deleteAs(CHECKER, 'draft')).resolves.toBe(false);
    expect(await takeIds()).toEqual(['draft']);
  });

  it("ignores the same chapter's status in another milestone", async () => {
    await record('v1', DRAFTER);
    await setChapter('peer_check', null, 9);
    await expect(deleteAs(DRAFTER, 'v1')).resolves.toBe(true);
  });

  it("lists only this account's takes whose chapter moved", async () => {
    await record('mine', DRAFTER);
    await record('theirs', THIRD);
    expect(await readOnlyInUi(DRAFTER)).toEqual([]);

    await setChapter('peer_check', CHECKER);
    await record('mine-now', DRAFTER);
    expect(await readOnlyInUi(DRAFTER)).toEqual(['mine']);
  });

  describe('a take with no project unit, on a chapter two units share', () => {
    it.each([
      ['the first unit', 7],
      ['the second unit', 9],
    ])('is kept once %s moves', async (_unit, assignmentId) => {
      await recordWithoutUnit('no-unit', DRAFTER);
      expect(await readOnlyInUi(DRAFTER)).toEqual([]);

      await setChapter('peer_check', CHECKER, assignmentId);

      expect(await readOnlyInUi(DRAFTER)).toEqual(['no-unit']);
      expect(await getReadOnlyTakeIds(1, 1, 581, DRAFTER)).toEqual(['no-unit']);
      await expect(deleteResultAs(DRAFTER, 'no-unit')).resolves.toBe(
        'read-only',
      );
      expect(await takeIds()).toEqual(['no-unit']);
    });

    it('is deleted while neither unit has moved', async () => {
      await recordWithoutUnit('no-unit', DRAFTER);
      await expect(deleteAs(DRAFTER, 'no-unit')).resolves.toBe(true);
      expect(await takeIds()).toEqual([]);
    });
  });

  it('says why a delete did not happen', async () => {
    await record('mine', DRAFTER);
    await setChapter('peer_check', CHECKER);

    await expect(deleteResultAs(DRAFTER, 'mine')).resolves.toBe('read-only');
    // Another account learns only that it isn't theirs, whatever the status.
    await expect(deleteResultAs(CHECKER, 'mine')).resolves.toBe('not-owned');
    await expect(deleteResultAs(DRAFTER, 'gone')).resolves.toBe('missing');
    expect(await takeIds()).toEqual(['mine']);
  });

  it('finds the read-only takes among the ids it is given', async () => {
    await record('old', DRAFTER);
    await record('other-old', DRAFTER, 12);
    await setChapter('peer_check', CHECKER);
    await record('new', CHECKER);

    expect(await getReadOnlyTakeIdsAmong(['old', 'new', 'gone'])).toEqual([
      'old',
    ]);
    expect(await getReadOnlyTakeIdsAmong([])).toEqual([]);
  });

  describe('the status read as a single-chapter capture starts', () => {
    const read = (projectUnitId: number | null, chapter = 1, verseId = 11) =>
      getCoveredChapterStatuses({
        bibleTextId: verseId,
        startChapter: chapter,
        endChapter: chapter,
        projectUnitId,
      });

    it('comes from this project unit, including a send still queued offline', async () => {
      await setChapter('community_review', null, 9);
      await updateChapterAssignmentStatusLocally(
        7,
        'peer_check',
        undefined,
        DRAFTER,
      );
      expect(await hasPendingStageAdvance(7)).toBe(true);

      expect(await read(580)).toEqual({ 1: 'peer_check' });
      expect(await read(581)).toEqual({ 1: 'community_review' });
    });

    it('is only guessed without a project unit when one unit has the chapter', async () => {
      await setChapter('peer_check', null, 8);
      expect(await read(null, 2, 21)).toEqual({ 2: 'peer_check' });
      // Units 580 and 581 share chapter 1.
      expect(await read(null)).toEqual({});
    });
  });

  describe('a passage across chapters', () => {
    it.each([
      // [chapter 1, chapter 2] at capture
      ['draft', 'draft'],
      ['peer_check', 'draft'],
      ['draft', 'peer_check'],
      ['not_started', 'community_review'],
    ])(
      'deletes a take recorded at %s and %s when neither moved',
      async (one, two) => {
        await setChapter(one, null, 7);
        await setChapter(two, null, 8);
        await recordAcross('span', THIRD);

        expect(await readOnlyInUi(THIRD)).toEqual([]);
        await expect(deleteAs(THIRD, 'span')).resolves.toBe(true);
        expect(await takeIds()).toEqual([]);
      },
    );

    it.each([
      // [chapter 1, chapter 2] at capture, then [assignment, its new status]
      ['draft', 'draft', 7, 'peer_check'],
      ['draft', 'draft', 8, 'peer_check'],
      ['peer_check', 'draft', 7, 'community_review'],
      // Chapter 2 catches up with chapter 1, but it still moved.
      ['peer_check', 'draft', 8, 'peer_check'],
      ['draft', 'peer_check', 7, 'peer_check'],
      ['draft', 'peer_check', 8, 'community_review'],
    ])(
      'keeps a take recorded at %s and %s once assignment %d is at %s',
      async (one, two, moved, status) => {
        await setChapter(one, null, 7);
        await setChapter(two, null, 8);
        await recordAcross('span', THIRD);
        await setChapter(status, null, moved);

        expect(await readOnlyInUi(THIRD)).toEqual(['span']);
        await expect(deleteAs(THIRD, 'span')).resolves.toBe(false);
        expect(await takeIds()).toEqual(['span']);
      },
    );
  });

  describe('takes recorded before the upgrade', () => {
    /** Put the takes back on the version-25 schema, then upgrade again. */
    async function upgrade() {
      await mockDb.execute(
        'ALTER TABLE recordings DROP COLUMN recorded_status',
      );
      await mockDb.execute(
        'ALTER TABLE recordings DROP COLUMN recorded_chapter_statuses',
      );
      await mockDb.execute('PRAGMA user_version = 25');
      await runMigrations(mockDb);
    }

    it.each([
      // [chapter status, peer checker, recorded by, stored stage]
      ['not_started', null, DRAFTER, 'draft'],
      ['draft', null, DRAFTER, 'draft'],
      ['peer_check', CHECKER, DRAFTER, null],
      // A pull can reassign the chapter, so neither role says when it was made.
      ['peer_check', CHECKER, CHECKER, null],
      ['peer_check', null, CHECKER, null],
      ['community_review', CHECKER, CHECKER, null],
      ['community_review', CHECKER, DRAFTER, null],
      // Recorded at an open Peer Check that someone else then sent, becoming
      // its checker.
      ['community_review', CHECKER, THIRD, null],
      ['linguist_check', CHECKER, CHECKER, null],
    ])(
      'at %s with checker %p, a take by user %p gets %p',
      async (status, checker, recordedBy, stage) => {
        await record('old', recordedBy);
        await setChapter(status, checker);
        await upgrade();

        expect((await takes())[0]?.recorded_status).toBe(stage);
        await expect(deleteAs(recordedBy, 'old')).resolves.toBe(stage !== null);
      },
    );

    it.each([
      ['no checker', null],
      ['the first drafter as checker', DRAFTER],
    ])(
      'keeps a Draft take after its chapter is reassigned and sent, with %s',
      async (_case, checker) => {
        await record('old', DRAFTER);
        await mockDb.execute(
          'UPDATE chapter_assignments SET assigned_user_id = ? WHERE id = 7',
          [THIRD],
        );
        await setChapter('peer_check', checker);
        await upgrade();

        expect((await takes())[0]?.recorded_status).toBeNull();
        expect(await readOnlyInUi(DRAFTER)).toEqual(['old']);
        await expect(deleteAs(DRAFTER, 'old')).resolves.toBe(false);
        expect(await takeIds()).toEqual(['old']);
      },
    );

    it('keeps an upgraded Draft take once its chapter is sent', async () => {
      await record('old', DRAFTER);
      await upgrade();
      await setChapter('peer_check');
      await expect(deleteAs(DRAFTER, 'old')).resolves.toBe(false);
      expect(await takeIds()).toEqual(['old']);
    });
  });
});
