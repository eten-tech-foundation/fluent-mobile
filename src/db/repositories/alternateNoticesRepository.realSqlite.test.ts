import type { DB } from '@op-engineering/op-sqlite';
import {
  createRealSqliteDb,
  isNodeSqliteAvailable,
} from '../../test/realSqlite';
import { runMigrations } from '../migrations';
import { markRecordingUploaded } from '../repository';
import {
  dismissAlternateNotices,
  getAlternateNotices,
} from './alternateNoticesRepository';

let mockDb: DB;
jest.mock('../db', () => ({ getDatabase: () => mockDb }));

const describeReal = isNodeSqliteAvailable() ? describe : describe.skip;

const ME = 7;
const OTHER = 9;

async function seedTake(
  id: string,
  options: { userId?: number; bibleTextId?: number } = {},
): Promise<void> {
  await mockDb.execute(
    `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
       local_file_path, sync_status, created_at, updated_at)
     VALUES (?, ?, ?, 12, ?, 'pending', '2026-01-01', '2026-01-01')`,
    [id, options.bibleTextId ?? 42, options.userId ?? ME, `file:///${id}.m4a`],
  );
}

/** What the upload worker does for a take the server stored as an alternate (S6). */
function uploadedAsAlternate(id: string) {
  return markRecordingUploaded(id, 'blob', 1, 500, undefined, undefined, {
    alternateNotice: true,
  });
}

async function noticeOf(id: string): Promise<number | null> {
  const result = await mockDb.execute(
    'SELECT alternate_notice AS notice FROM recordings WHERE id = ?',
    [id],
  );
  const raw = (result.rows[0] as { notice: number | null }).notice;
  return raw === null ? null : Number(raw);
}

describeReal('alternate notices (S6)', () => {
  beforeEach(async () => {
    mockDb = createRealSqliteDb();
    await runMigrations(mockDb);
    await mockDb.execute(`
      INSERT INTO users(id, email) VALUES (7, 'me@example.test');
      INSERT INTO users(id, email) VALUES (8, 'owner@example.test');
      INSERT INTO users(id, email) VALUES (9, 'other@example.test');
      INSERT INTO languages(id, lang_name, script_direction) VALUES (1, 'Fixture', 'ltr');
      INSERT INTO books(id, code, eng_display_name) VALUES (40, 'MAT', 'Matthew');
      INSERT INTO books(id, code, eng_display_name) VALUES (41, 'MRK', 'Mark');
      INSERT INTO bibles(id, language_id, name, abbreviation) VALUES (1, 1, 'Fixture', 'FIX');
      INSERT INTO projects(id, name, source_language_id, target_language_id, is_active, status, updated_at)
        VALUES (1, 'Fixture', 1, 1, 1, 'not_assigned', '2026-01-01');
      INSERT INTO project_units(id, project_id, status, name) VALUES (12, 1, 'not_started', '');
      INSERT INTO chapter_assignments(id, project_unit_id, bible_id, book_id, chapter_number, assigned_user_id, status, updated_at)
        VALUES (100, 12, 1, 40, 1, 8, 'peer_check', '2026-01-01');
      INSERT INTO chapter_assignments(id, project_unit_id, bible_id, book_id, chapter_number, assigned_user_id, status, updated_at)
        VALUES (101, 12, 1, 41, 1, 8, 'community_review', '2026-01-01');
      INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text) VALUES (42, 1, 40, 1, 1, 'a');
      INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text) VALUES (43, 1, 40, 1, 2, 'b');
      INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text) VALUES (44, 1, 41, 1, 1, 'c');
    `);
  });

  afterEach(async () => {
    await mockDb.close();
  });

  describe('markRecordingUploaded', () => {
    it('leaves no notice on a take that uploaded normally', async () => {
      await seedTake('normal');
      await markRecordingUploaded('normal', 'blob', 1, 500);
      await expect(noticeOf('normal')).resolves.toBeNull();
    });

    it('marks a take that was stored as an alternate', async () => {
      await seedTake('alt');
      await uploadedAsAlternate('alt');
      await expect(noticeOf('alt')).resolves.toBe(1);
    });

    it('clears an untold notice when the take later uploads normally', async () => {
      await seedTake('retake', { bibleTextId: 42 });
      await uploadedAsAlternate('retake');
      await markRecordingUploaded('retake', 'blob', 2, 501);

      await expect(noticeOf('retake')).resolves.toBeNull();
      await expect(getAlternateNotices(ME)).resolves.toEqual([]);
    });

    it('keeps a notice already told (0) when the take later uploads normally', async () => {
      await seedTake('told', { bibleTextId: 42 });
      await uploadedAsAlternate('told');
      const [seen] = await getAlternateNotices(ME);
      await dismissAlternateNotices(ME, seen.takeIds);
      await markRecordingUploaded('told', 'blob', 2, 501);

      await expect(noticeOf('told')).resolves.toBe(0);
    });
  });

  describe('getAlternateNotices', () => {
    it('counts the takes and names the chapter and its current stage', async () => {
      await seedTake('a', { bibleTextId: 42 });
      await seedTake('b', { bibleTextId: 43 });
      await uploadedAsAlternate('a');
      await uploadedAsAlternate('b');

      await expect(getAlternateNotices(ME)).resolves.toEqual([
        {
          chapterAssignmentId: 100,
          bookName: 'Matthew',
          chapterNumber: 1,
          status: 'peer_check',
          takeCount: 2,
          takeIds: expect.arrayContaining(['a', 'b']),
        },
      ]);
    });

    it('lists one notice per chapter', async () => {
      await seedTake('a', { bibleTextId: 42 });
      await seedTake('c', { bibleTextId: 44 });
      await uploadedAsAlternate('a');
      await uploadedAsAlternate('c');

      const notices = await getAlternateNotices(ME);
      expect(notices.map(n => [n.chapterAssignmentId, n.takeCount])).toEqual([
        [100, 1],
        [101, 1],
      ]);
    });

    it('ignores takes that uploaded normally, are still pending, or belong to another account', async () => {
      await seedTake('normal', { bibleTextId: 42 });
      await markRecordingUploaded('normal', 'blob', 1, 500);
      await seedTake('pending', { bibleTextId: 43 });
      await seedTake('theirs', { bibleTextId: 42, userId: OTHER });
      await uploadedAsAlternate('theirs');

      await expect(getAlternateNotices(ME)).resolves.toEqual([]);
    });

    it('drops a notice once its take is deleted', async () => {
      await seedTake('a');
      await uploadedAsAlternate('a');
      await mockDb.execute("DELETE FROM recordings WHERE id = 'a'");

      await expect(getAlternateNotices(ME)).resolves.toEqual([]);
    });
  });

  describe('dismissAlternateNotices', () => {
    it('stops listing the chapter and does not touch another chapter or account', async () => {
      await seedTake('a', { bibleTextId: 42 });
      await seedTake('c', { bibleTextId: 44 });
      await seedTake('theirs', { bibleTextId: 42, userId: OTHER });
      await uploadedAsAlternate('a');
      await uploadedAsAlternate('c');
      await uploadedAsAlternate('theirs');

      const [first] = await getAlternateNotices(ME);
      await dismissAlternateNotices(ME, first.takeIds);

      const mine = await getAlternateNotices(ME);
      expect(mine.map(n => n.chapterAssignmentId)).toEqual([101]);
      await expect(getAlternateNotices(OTHER)).resolves.toHaveLength(1);
      await expect(noticeOf('a')).resolves.toBe(0);
    });

    it('keeps the notice of a take that was marked after the person saw the message', async () => {
      await seedTake('a', { bibleTextId: 42 });
      await uploadedAsAlternate('a');
      const [seen] = await getAlternateNotices(ME);

      await seedTake('late', { bibleTextId: 43 });
      await uploadedAsAlternate('late');
      await dismissAlternateNotices(ME, seen.takeIds);

      const after = await getAlternateNotices(ME);
      expect(after).toHaveLength(1);
      expect(after[0].takeIds).toEqual(['late']);
    });

    it('does not mark another account take even when its id is passed', async () => {
      await seedTake('theirs', { userId: OTHER });
      await uploadedAsAlternate('theirs');

      await dismissAlternateNotices(ME, ['theirs']);

      await expect(noticeOf('theirs')).resolves.toBe(1);
    });

    it('does nothing for an empty list', async () => {
      await expect(dismissAlternateNotices(ME, [])).resolves.toBeUndefined();
    });

    it('does not show the notice again when a later take uploads normally', async () => {
      await seedTake('a', { bibleTextId: 42 });
      await uploadedAsAlternate('a');
      const [seen] = await getAlternateNotices(ME);
      await dismissAlternateNotices(ME, seen.takeIds);

      await seedTake('later', { bibleTextId: 43 });
      await markRecordingUploaded('later', 'blob', 2, 501);

      await expect(getAlternateNotices(ME)).resolves.toEqual([]);
    });
  });

  describe('the chapter join', () => {
    it('keeps two project units with the same chapter apart', async () => {
      await mockDb.execute(`
        INSERT INTO project_units(id, project_id, status, name) VALUES (13, 1, 'not_started', '');
        INSERT INTO chapter_assignments(id, project_unit_id, bible_id, book_id, chapter_number, assigned_user_id, status, updated_at)
          VALUES (102, 13, 1, 40, 1, 8, 'community_review', '2026-01-01');
      `);
      await seedTake('unit12', { bibleTextId: 42 });
      await mockDb.execute(
        `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
           local_file_path, sync_status, created_at, updated_at)
         VALUES ('unit13', 42, 7, 13, 'file:///unit13.m4a', 'pending', '2026-01-01', '2026-01-01')`,
      );
      await uploadedAsAlternate('unit12');
      await uploadedAsAlternate('unit13');

      const notices = await getAlternateNotices(ME);
      expect(
        notices.map(n => [n.chapterAssignmentId, n.status, n.takeCount]),
      ).toEqual([
        [100, 'peer_check', 1],
        [102, 'community_review', 1],
      ]);
    });

    it('keeps two chapters of the same book apart', async () => {
      await mockDb.execute(`
        INSERT INTO chapter_assignments(id, project_unit_id, bible_id, book_id, chapter_number, assigned_user_id, status, updated_at)
          VALUES (103, 12, 1, 40, 2, 8, 'peer_check', '2026-01-01');
        INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text) VALUES (45, 1, 40, 2, 1, 'd');
      `);
      await seedTake('c1', { bibleTextId: 42 });
      await seedTake('c2', { bibleTextId: 45 });
      await uploadedAsAlternate('c1');
      await uploadedAsAlternate('c2');

      const notices = await getAlternateNotices(ME);
      expect(
        notices.map(n => [n.chapterAssignmentId, n.chapterNumber]),
      ).toEqual([
        [100, 1],
        [103, 2],
      ]);
    });

    it('finds the chapter for a take recorded without a project unit when only one unit has it', async () => {
      await mockDb.execute(
        `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
           local_file_path, sync_status, created_at, updated_at)
         VALUES ('nounit', 42, 7, NULL, 'file:///nounit.m4a', 'pending', '2026-01-01', '2026-01-01')`,
      );
      await uploadedAsAlternate('nounit');

      const notices = await getAlternateNotices(ME);
      expect(notices.map(n => n.chapterAssignmentId)).toEqual([100]);
    });

    it('finds the chapter of a pericope take through its anchor verse', async () => {
      await mockDb.execute(
        `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
           local_file_path, granularity, start_chapter, start_verse, end_chapter, end_verse,
           sync_status, created_at, updated_at)
         VALUES ('peri', 42, 7, 12, 'file:///peri.m4a', 'pericope', 1, 1, 1, 2,
           'pending', '2026-01-01', '2026-01-01')`,
      );
      await uploadedAsAlternate('peri');

      const notices = await getAlternateNotices(ME);
      expect(notices.map(n => [n.chapterAssignmentId, n.takeCount])).toEqual([
        [100, 1],
      ]);
    });
  });

  it('does not set a notice when the upload intent moved on before the mark', async () => {
    await seedTake('stale');
    await mockDb.execute(
      "UPDATE recordings SET upload_intent_version = 3 WHERE id = 'stale'",
    );

    const matched = await markRecordingUploaded(
      'stale',
      'blob',
      1,
      500,
      1,
      undefined,
      { alternateNotice: true },
    );

    expect(matched).toBe(false);
    await expect(noticeOf('stale')).resolves.toBeNull();
    const row = await mockDb.execute(
      "SELECT sync_status AS s, upload_intent_version AS v FROM recordings WHERE id = 'stale'",
    );
    expect(row.rows[0]).toEqual({ s: 'pending', v: 3 });
  });
});
