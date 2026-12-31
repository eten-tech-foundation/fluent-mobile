import type { DB } from '@op-engineering/op-sqlite';
import { createRealSqliteDb } from '../test/realSqlite';
import { runMigrations } from './migrations';
import { addRecordingTake, deleteRecordingTake } from './recordingsRepository';

let mockDb: DB;
let mockActiveUserId = '7';
jest.mock('./db', () => ({ getDatabase: () => mockDb }));
jest.mock('../services/storage', () => ({
  getActiveUserId: () => mockActiveUserId,
}));
jest.mock('../services/recordingDataEvents', () => ({
  emitRecordingDataChanged: jest.fn(),
}));

const ME = 7;
const OTHER = 8;
const CHAPTER_ASSIGNMENT = 100;

async function seedChapter(
  assignedUserId: number | null,
  options: { id?: number; unit?: number; book?: number } = {},
) {
  await mockDb.execute(
    `INSERT INTO chapter_assignments
       (id, project_unit_id, bible_id, book_id, chapter_number,
        assigned_user_id, status, updated_at)
     VALUES (?, ?, 1, ?, 1, ?, 'draft', '2026-01-01')`,
    [
      options.id ?? CHAPTER_ASSIGNMENT,
      options.unit ?? 12,
      options.book ?? 40,
      assignedUserId,
    ],
  );
}

async function queueClaim(
  userId: number,
  syncStatus = 'pending',
  chapterAssignmentId = CHAPTER_ASSIGNMENT,
) {
  await mockDb.execute(
    `INSERT INTO chapter_claim_queue
       (chapter_assignment_id, user_id, claimed_at, sync_status)
     VALUES (?, ?, '2026-01-01', ?)`,
    [chapterAssignmentId, userId, syncStatus],
  );
}

async function addTake(
  id: string,
  options: {
    userId?: number | null;
    bibleTextId?: number;
    projectUnitId?: number;
  } = {},
) {
  await addRecordingTake({
    id,
    bibleTextId: options.bibleTextId ?? 42,
    projectUnitId: options.projectUnitId ?? 12,
    recordedByUserId: options.userId === undefined ? ME : options.userId,
    localFilePath: `file:///${id}.m4a`,
  });
}

async function owner(chapterAssignmentId = CHAPTER_ASSIGNMENT) {
  const result = await mockDb.execute(
    'SELECT assigned_user_id AS owner FROM chapter_assignments WHERE id = ?',
    [chapterAssignmentId],
  );
  const raw = (result.rows[0] as { owner: number | null }).owner;
  return raw === null ? null : Number(raw);
}

async function queueRows(chapterAssignmentId = CHAPTER_ASSIGNMENT) {
  const result = await mockDb.execute(
    `SELECT user_id, sync_status FROM chapter_claim_queue
     WHERE chapter_assignment_id = ? ORDER BY id`,
    [chapterAssignmentId],
  );
  return result.rows.map(row => ({
    userId: Number((row as { user_id: number }).user_id),
    status: String((row as { sync_status: string }).sync_status),
  }));
}

describe('undoing an unsent chapter claim when its last take is deleted (#1094)', () => {
  beforeEach(async () => {
    mockActiveUserId = String(ME);
    mockDb = createRealSqliteDb();
    await runMigrations(mockDb);
    await mockDb.execute(`
      INSERT INTO users(id, email) VALUES (7, 'me@example.test');
      INSERT INTO users(id, email) VALUES (8, 'other@example.test');
      INSERT INTO languages(id, lang_name, script_direction) VALUES (1, 'Fixture', 'ltr');
      INSERT INTO books(id, code, eng_display_name) VALUES (40, 'MAT', 'Matthew');
      INSERT INTO books(id, code, eng_display_name) VALUES (41, 'MRK', 'Mark');
      INSERT INTO bibles(id, language_id, name, abbreviation) VALUES (1, 1, 'Fixture', 'FIX');
      INSERT INTO projects(id, name, source_language_id, target_language_id, is_active, status, updated_at)
        VALUES (1, 'Fixture', 1, 1, 1, 'not_assigned', '2026-01-01');
      INSERT INTO project_units(id, project_id, status, name) VALUES (12, 1, 'not_started', '');
      INSERT INTO project_units(id, project_id, status, name) VALUES (13, 1, 'not_started', '');
      INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text)
        VALUES (42, 1, 40, 1, 1, 'Verse 1');
      INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text)
        VALUES (43, 1, 40, 1, 2, 'Verse 2');
      INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text)
        VALUES (44, 1, 41, 1, 1, 'Other chapter');
      INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text)
        VALUES (45, 1, 40, 2, 1, 'Same book, chapter 2');
      INSERT INTO bibles(id, language_id, name, abbreviation) VALUES (2, 1, 'Second', 'SEC');
      INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text)
        VALUES (46, 2, 40, 1, 1, 'Same book and chapter, second bible');
    `);
  });

  afterEach(async () => {
    await mockDb.close();
  });

  it('removes the pending claim and empties the owner when the only take is deleted', async () => {
    await seedChapter(ME);
    await queueClaim(ME);
    await addTake('only');

    const result = await deleteRecordingTake('only');

    expect(result).toEqual({ applied: true, claimUndone: true });
    await expect(queueRows()).resolves.toEqual([]);
    await expect(owner()).resolves.toBeNull();
  });

  it('undoes the claim when the last of several takes (other verses) is deleted', async () => {
    await seedChapter(ME);
    await queueClaim(ME);
    await addTake('first');
    await addTake('second', { bibleTextId: 43 });

    await expect(deleteRecordingTake('first')).resolves.toMatchObject({
      claimUndone: false,
    });
    await expect(queueRows()).resolves.toHaveLength(1);
    await expect(owner()).resolves.toBe(ME);

    await expect(deleteRecordingTake('second')).resolves.toMatchObject({
      claimUndone: true,
    });
    await expect(queueRows()).resolves.toEqual([]);
    await expect(owner()).resolves.toBeNull();
  });

  it('keeps the claim while another take of the account is left in the chapter, whatever its status', async () => {
    await seedChapter(ME);
    await queueClaim(ME);
    await addTake('gone');
    await addTake('stays', { bibleTextId: 43 });
    await mockDb.execute(
      `UPDATE recordings SET sync_status = 'failed' WHERE id = 'stays'`,
    );

    const result = await deleteRecordingTake('gone');

    expect(result).toEqual({ applied: true, claimUndone: false });
    await expect(queueRows()).resolves.toEqual([
      { userId: ME, status: 'pending' },
    ]);
    await expect(owner()).resolves.toBe(ME);
  });

  it('keeps the claim when the remaining take is already uploaded', async () => {
    await seedChapter(ME);
    await queueClaim(ME);
    await addTake('gone');
    await addTake('sent', { bibleTextId: 43 });
    await mockDb.execute(
      `UPDATE recordings SET sync_status = 'uploaded' WHERE id = 'sent'`,
    );

    await deleteRecordingTake('gone');

    await expect(queueRows()).resolves.toHaveLength(1);
    await expect(owner()).resolves.toBe(ME);
  });

  it('is not kept alive by a take in another chapter', async () => {
    await seedChapter(ME);
    await seedChapter(null, { id: 101, book: 41 });
    await queueClaim(ME);
    await addTake('here');
    await addTake('elsewhere', { bibleTextId: 44 });

    await expect(deleteRecordingTake('here')).resolves.toMatchObject({
      claimUndone: true,
    });
    await expect(owner()).resolves.toBeNull();
  });

  it('is not kept alive by a take in chapter 2 of the same book or in another bible', async () => {
    await seedChapter(ME);
    await queueClaim(ME);
    await addTake('here');
    await addTake('chapter-two', { bibleTextId: 45 });
    await addTake('other-bible', { bibleTextId: 46 });

    await expect(deleteRecordingTake('here')).resolves.toMatchObject({
      claimUndone: true,
    });
    await expect(owner()).resolves.toBeNull();
  });

  it('is kept alive by a remaining take with an unknown capture unit (err towards keeping the claim)', async () => {
    await seedChapter(ME);
    await queueClaim(ME);
    await addTake('here');
    await mockDb.execute(
      `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
         local_file_path, created_at, updated_at)
       VALUES ('unit-unknown', 43, 7, NULL, 'file:///u.m4a', '2026-01-01', '2026-01-01')`,
    );

    await expect(deleteRecordingTake('here')).resolves.toMatchObject({
      claimUndone: false,
    });
    await expect(owner()).resolves.toBe(ME);
  });

  it.each(['held', 'conflicted', 'pending'])(
    'is kept alive by a remaining %s take',
    async status => {
      await seedChapter(ME);
      await queueClaim(ME);
      await addTake('here');
      await addTake('left', { bibleTextId: 43 });
      await mockDb.execute(
        'UPDATE recordings SET sync_status = ? WHERE id = ?',
        [status, 'left'],
      );

      await expect(deleteRecordingTake('here')).resolves.toMatchObject({
        claimUndone: false,
      });
      await expect(owner()).resolves.toBe(ME);
    },
  );

  it('is not kept alive by a take in another project unit of the same chapter', async () => {
    await seedChapter(ME);
    await seedChapter(null, { id: 102, unit: 13 });
    await queueClaim(ME);
    await addTake('here');
    await addTake('other-unit', { bibleTextId: 43, projectUnitId: 13 });

    await expect(deleteRecordingTake('here')).resolves.toMatchObject({
      claimUndone: true,
    });
    await expect(owner()).resolves.toBeNull();
    await expect(owner(102)).resolves.toBeNull();
  });

  it("does not touch another account's takes or claim on a shared device", async () => {
    await seedChapter(OTHER);
    await queueClaim(OTHER);
    await addTake('mine');
    await addTake('theirs', { userId: OTHER, bibleTextId: 43 });

    const result = await deleteRecordingTake('mine');

    expect(result).toEqual({ applied: true, claimUndone: false });
    await expect(queueRows()).resolves.toEqual([
      { userId: OTHER, status: 'pending' },
    ]);
    await expect(owner()).resolves.toBe(OTHER);
  });

  it('does not touch a claim the server already confirmed (no queue row)', async () => {
    await seedChapter(ME);
    await addTake('only');

    const result = await deleteRecordingTake('only');

    expect(result).toEqual({ applied: true, claimUndone: false });
    await expect(owner()).resolves.toBe(ME);
  });

  it('does not touch a queued claim that is no longer pending', async () => {
    await seedChapter(ME);
    await queueClaim(ME, 'claim_rejected');
    await addTake('only');

    const result = await deleteRecordingTake('only');

    expect(result).toMatchObject({ claimUndone: false });
    await expect(queueRows()).resolves.toEqual([
      { userId: ME, status: 'claim_rejected' },
    ]);
    await expect(owner()).resolves.toBe(ME);
  });

  it('leaves the owner alone when it is no longer this account', async () => {
    await seedChapter(OTHER);
    await queueClaim(ME);
    await addTake('only');

    const result = await deleteRecordingTake('only');

    expect(result).toMatchObject({ claimUndone: false });
    await expect(owner()).resolves.toBe(OTHER);
  });

  it('does not undo a claim for a take owned by another account (the delete is ignored)', async () => {
    await seedChapter(OTHER);
    await queueClaim(OTHER);
    await addTake('theirs', { userId: OTHER });

    const result = await deleteRecordingTake('theirs');

    expect(result).toEqual({ applied: false, claimUndone: false });
    await expect(owner()).resolves.toBe(OTHER);
    await expect(queueRows()).resolves.toHaveLength(1);
  });

  it('does nothing for an unattributed take', async () => {
    await seedChapter(ME);
    await queueClaim(ME);
    await addTake('legacy', { userId: null });

    const result = await deleteRecordingTake('legacy');

    expect(result).toEqual({ applied: true, claimUndone: false });
    await expect(owner()).resolves.toBe(ME);
    await expect(queueRows()).resolves.toHaveLength(1);
  });

  it('does nothing for a take that does not exist', async () => {
    await seedChapter(ME);
    await queueClaim(ME);

    await expect(deleteRecordingTake('missing')).resolves.toEqual({
      applied: false,
      claimUndone: false,
    });
    await expect(owner()).resolves.toBe(ME);
  });

  it('finds the chapter through the unique fallback when the take has no capture unit', async () => {
    await seedChapter(ME);
    await queueClaim(ME);
    await mockDb.execute(
      `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
         local_file_path, created_at, updated_at)
       VALUES ('no-unit', 42, 7, NULL, 'file:///no-unit.m4a', '2026-01-01', '2026-01-01')`,
    );

    await expect(deleteRecordingTake('no-unit')).resolves.toMatchObject({
      claimUndone: true,
    });
    await expect(owner()).resolves.toBeNull();
  });
});
