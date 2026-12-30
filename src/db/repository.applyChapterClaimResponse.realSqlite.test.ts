jest.mock('@op-engineering/op-sqlite', () => ({
  Storage: jest.fn().mockImplementation(() => ({
    getItemSync: jest.fn(() => null),
    setItemSync: jest.fn(),
    removeItemSync: jest.fn(),
  })),
}));

import { setDatabase } from './db';
import { runMigrations } from './migrations';
import {
  applyChapterClaimResponse,
  insertChapterAssignmentSyncData,
} from './repository';
import { createRealSqliteDb, isNodeSqliteAvailable } from '../test/realSqlite';
import type { ChapterAssignment } from '../types/db/types';

const describeReal = isNodeSqliteAvailable() ? describe : describe.skip;

type Db = ReturnType<typeof createRealSqliteDb>;

const JOAO = 6;
const MARIA = 4;
const UNKNOWN_USER = 99;

/** João claimed offline: `claimChapterOffline` wrote him as the owner. */
const offlineClaim: ChapterAssignment = {
  chapterAssignmentId: 10,
  projectUnitId: 3,
  projectId: 2,
  bibleId: 1,
  bookId: 1,
  chapterNumber: 37,
  assignedUserId: JOAO,
  chapterStatus: 'not_started',
  updatedAt: '2026-11-05T20:25:24Z',
  totalVerses: 36,
  completedVerses: 0,
  hasConflict: false,
};

async function seed(db: Db) {
  await runMigrations(db);
  await db.execute(
    "INSERT INTO languages (id, lang_name, script_direction) VALUES (1, 'Gujarati', 'ltr')",
  );
  await db.execute(
    "INSERT INTO books (id, code, eng_display_name) VALUES (1, 'GEN', 'Genesis')",
  );
  await db.execute(
    "INSERT INTO bibles (id, language_id, name, abbreviation) VALUES (1, 1, 'GUJ', 'GUJ')",
  );
  await db.execute(
    "INSERT INTO projects (id, name, source_language_id, target_language_id, updated_at) VALUES (2, 'P', 1, 1, '2026-11-01')",
  );
  await db.execute(
    `INSERT INTO users (id, email) VALUES (${MARIA}, 'maria@x'), (${JOAO}, 'joao@x')`,
  );
}

async function row(db: Db, id = 10) {
  const result = await db.execute(
    'SELECT * FROM chapter_assignments WHERE id = ?',
    [id],
  );
  return result.rows?.[0] as Record<string, unknown>;
}

describeReal('applyChapterClaimResponse (real SQLite)', () => {
  let db: Db;

  beforeEach(async () => {
    db = createRealSqliteDb();
    setDatabase(db);
    await seed(db);
    await insertChapterAssignmentSyncData([offlineClaim]);
  });

  it('winner: stores the stage from the claim response and keeps the owner', async () => {
    await applyChapterClaimResponse(10, {
      assignedUserId: JOAO,
      status: 'draft',
    });

    expect(await row(db)).toMatchObject({
      assigned_user_id: JOAO,
      status: 'draft',
    });
  });

  it('loser: replaces the offline owner with the owner from the response', async () => {
    await applyChapterClaimResponse(10, {
      assignedUserId: MARIA,
      status: 'draft',
    });

    expect(await row(db)).toMatchObject({
      assigned_user_id: MARIA,
      status: 'draft',
    });
  });

  it('loser: creates a stub user when the owner is not on the device yet (FK)', async () => {
    await applyChapterClaimResponse(10, {
      assignedUserId: UNKNOWN_USER,
      status: 'draft',
    });

    expect(await row(db)).toMatchObject({ assigned_user_id: UNKNOWN_USER });
    const users = await db.execute('SELECT id FROM users WHERE id = ?', [
      UNKNOWN_USER,
    ]);
    expect(users.rows).toHaveLength(1);
  });

  it('S6: stores a stage past Draft and the other owner', async () => {
    await applyChapterClaimResponse(10, {
      assignedUserId: MARIA,
      status: 'peer_check',
    });

    expect(await row(db)).toMatchObject({
      assigned_user_id: MARIA,
      status: 'peer_check',
    });
  });

  it('does not take the chapter back to Draft while an advance is queued', async () => {
    await db.execute(
      "UPDATE chapter_assignments SET status = 'peer_check' WHERE id = 10",
    );
    await db.execute(
      `INSERT INTO stage_advance_queue
         (chapter_assignment_id, user_id, from_status, to_status, created_at, sync_status)
       VALUES (10, ${JOAO}, 'draft', 'peer_check', '2026-11-05T20:30:00Z', 'pending')`,
    );

    await applyChapterClaimResponse(10, {
      assignedUserId: JOAO,
      status: 'draft',
    });

    expect(await row(db)).toMatchObject({
      assigned_user_id: JOAO,
      status: 'peer_check',
    });
  });

  it('takes the response stage once the queued advance is no longer pending', async () => {
    await db.execute(
      "UPDATE chapter_assignments SET status = 'peer_check' WHERE id = 10",
    );
    await db.execute(
      `INSERT INTO stage_advance_queue
         (chapter_assignment_id, user_id, from_status, to_status, created_at, sync_status)
       VALUES (10, ${JOAO}, 'draft', 'peer_check', '2026-11-05T20:30:00Z', 'synced')`,
    );

    await applyChapterClaimResponse(10, {
      assignedUserId: JOAO,
      status: 'peer_check',
    });

    expect((await row(db)).status).toBe('peer_check');
  });

  it('never changes has_conflict', async () => {
    await db.execute(
      'UPDATE chapter_assignments SET has_conflict = 1 WHERE id = 10',
    );

    await applyChapterClaimResponse(10, {
      assignedUserId: MARIA,
      status: 'draft',
    });

    expect((await row(db)).has_conflict).toBe(1);
  });

  it.each([[0], [-1], [Number.NaN]])(
    'keeps the stored owner when the response owner is %p, and still stores the stage',
    async invalidOwner => {
      await applyChapterClaimResponse(10, {
        assignedUserId: invalidOwner,
        status: 'draft',
      });

      expect(await row(db)).toMatchObject({
        assigned_user_id: JOAO,
        status: 'draft',
      });
    },
  );

  it('keeps the stored stage when the response carries none', async () => {
    await applyChapterClaimResponse(10, {
      assignedUserId: MARIA,
      status: '',
    });

    expect(await row(db)).toMatchObject({
      assigned_user_id: MARIA,
      status: 'not_started',
    });
  });

  it('normalises the stage like the assignment pull does', async () => {
    await applyChapterClaimResponse(10, {
      assignedUserId: MARIA,
      status: ' Draft ',
    });

    expect((await row(db)).status).toBe('draft');
  });

  it('does nothing for a chapter that is not on the device', async () => {
    await applyChapterClaimResponse(404, {
      assignedUserId: UNKNOWN_USER,
      status: 'draft',
    });

    const chapters = await db.execute(
      'SELECT id FROM chapter_assignments WHERE id = 404',
    );
    expect(chapters.rows).toHaveLength(0);
    const users = await db.execute('SELECT id FROM users WHERE id = ?', [
      UNKNOWN_USER,
    ]);
    expect(users.rows).toHaveLength(0);
  });

  it('loser: stores who lost the claim from the response (#1094)', async () => {
    await applyChapterClaimResponse(10, {
      assignedUserId: MARIA,
      status: 'draft',
      claimConflictUserId: JOAO,
    });

    expect(await row(db)).toMatchObject({
      assigned_user_id: MARIA,
      claim_conflict_user_id: JOAO,
    });
  });

  it.each([null, undefined, 0, -1, Number.NaN])(
    'keeps the stored loser when the response carries %p',
    async value => {
      await db.execute(
        'UPDATE chapter_assignments SET claim_conflict_user_id = ? WHERE id = 10',
        [JOAO],
      );

      await applyChapterClaimResponse(10, {
        assignedUserId: MARIA,
        status: 'draft',
        claimConflictUserId: value,
      });

      expect(await row(db)).toMatchObject({ claim_conflict_user_id: JOAO });
    },
  );
});
