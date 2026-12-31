import type { DB } from '@op-engineering/op-sqlite';
import { createRealSqliteDb } from '../test/realSqlite';
import { runMigrations } from './migrations';
import { addRecordingTake } from './recordingsRepository';
import { getPendingRecordings } from './repository';

let mockDb: DB;
jest.mock('./db', () => ({ getDatabase: () => mockDb }));
jest.mock('../services/storage', () => ({ getActiveUserId: () => '7' }));
jest.mock('../services/recordingDataEvents', () => ({
  emitRecordingDataChanged: jest.fn(),
}));

const ME = 7;
const OWNER = 8;

async function seedChapter(options: {
  status: string;
  assignedUserId: number | null;
}): Promise<void> {
  await mockDb.execute(
    `INSERT INTO chapter_assignments
       (id, project_unit_id, bible_id, book_id, chapter_number,
        assigned_user_id, status, updated_at)
     VALUES (100, 12, 1, 40, 1, ?, ?, '2026-01-01')`,
    [options.assignedUserId, options.status],
  );
}

async function queueClaim(userId: number, chapterAssignmentId = 100) {
  await mockDb.execute(
    `INSERT INTO chapter_claim_queue
       (chapter_assignment_id, user_id, claimed_at, sync_status)
     VALUES (?, ?, '2026-01-01', 'pending')`,
    [chapterAssignmentId, userId],
  );
}

async function markOf(id: string): Promise<number | null> {
  const result = await mockDb.execute(
    'SELECT recorded_with_pending_claim AS mark FROM recordings WHERE id = ?',
    [id],
  );
  const raw = (result.rows[0] as { mark: number | null }).mark;
  return raw === null ? null : Number(raw);
}

function addTake(
  id: string,
  recordedByUserId: number = ME,
  extra: { recordedWithPendingClaim?: boolean; projectUnitId?: number } = {},
) {
  return addRecordingTake({
    id,
    bibleTextId: 42,
    projectUnitId: extra.projectUnitId ?? 12,
    recordedByUserId,
    localFilePath: `file:///${id}.m4a`,
    recordedWithPendingClaim: extra.recordedWithPendingClaim,
  });
}

describe('recordings.recorded_with_pending_claim (#1094, S6)', () => {
  beforeEach(async () => {
    mockDb = createRealSqliteDb();
    await runMigrations(mockDb);
    await mockDb.execute(`
      INSERT INTO users(id, email) VALUES (7, 'me@example.test');
      INSERT INTO users(id, email) VALUES (8, 'owner@example.test');
      INSERT INTO languages(id, lang_name, script_direction) VALUES (1, 'Fixture', 'ltr');
      INSERT INTO books(id, code, eng_display_name) VALUES (40, 'MAT', 'Matthew');
      INSERT INTO books(id, code, eng_display_name) VALUES (41, 'MRK', 'Mark');
      INSERT INTO bibles(id, language_id, name, abbreviation) VALUES (1, 1, 'Fixture', 'FIX');
      INSERT INTO projects(id, name, source_language_id, target_language_id, is_active, status, updated_at)
        VALUES (1, 'Fixture', 1, 1, 1, 'not_assigned', '2026-01-01');
      INSERT INTO project_units(id, project_id, status, name) VALUES (12, 1, 'not_started', '');
      INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text)
        VALUES (42, 1, 40, 1, 1, 'Fixture');
      INSERT INTO bible_texts(id, bible_id, book_id, chapter_number, verse_number, text)
        VALUES (43, 1, 41, 1, 1, 'Other chapter');
    `);
  });

  afterEach(async () => {
    await mockDb.close();
  });

  describe('column', () => {
    it('exists after the migration and is NULL (unknown) on a row written without it', async () => {
      await mockDb.execute(
        `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
           local_file_path, created_at, updated_at)
         VALUES ('legacy', 42, 7, 12, 'file:///legacy.m4a', '2026-01-01', '2026-01-01')`,
      );
      await expect(markOf('legacy')).resolves.toBeNull();
    });
  });

  describe('addRecordingTake', () => {
    it('writes 0 when the account has no pending claim on the chapter', async () => {
      await seedChapter({ status: 'draft', assignedUserId: ME });
      await addTake('take-a');
      await expect(markOf('take-a')).resolves.toBe(0);
    });

    it('writes 1 when the account has a pending claim on the take chapter', async () => {
      await seedChapter({ status: 'draft', assignedUserId: ME });
      await queueClaim(ME);
      await addTake('take-a');
      await expect(markOf('take-a')).resolves.toBe(1);
    });

    it("writes 0 when the pending claim is another account's", async () => {
      await seedChapter({ status: 'draft', assignedUserId: OWNER });
      await queueClaim(OWNER);
      await addTake('take-a', ME);
      await expect(markOf('take-a')).resolves.toBe(0);
    });

    it('writes 0 when the pending claim is on another chapter', async () => {
      await seedChapter({ status: 'draft', assignedUserId: ME });
      await mockDb.execute(
        `INSERT INTO chapter_assignments
           (id, project_unit_id, bible_id, book_id, chapter_number,
            assigned_user_id, status, updated_at)
         VALUES (101, 12, 1, 41, 1, 7, 'draft', '2026-01-01')`,
      );
      await queueClaim(ME, 101);
      await addTake('take-a');
      await expect(markOf('take-a')).resolves.toBe(0);
    });

    it('writes 0 when the queued claim is no longer pending', async () => {
      await seedChapter({ status: 'draft', assignedUserId: ME });
      await mockDb.execute(
        `INSERT INTO chapter_claim_queue
           (chapter_assignment_id, user_id, claimed_at, sync_status)
         VALUES (100, 7, '2026-01-01', 'claim_rejected')`,
      );
      await addTake('take-a');
      await expect(markOf('take-a')).resolves.toBe(0);
    });

    it('writes 0 when the pending claim is on another project unit of the same chapter', async () => {
      await seedChapter({ status: 'draft', assignedUserId: ME });
      await mockDb.execute(
        `INSERT INTO project_units(id, project_id, status, name) VALUES (13, 1, 'not_started', '')`,
      );
      await mockDb.execute(
        `INSERT INTO chapter_assignments
           (id, project_unit_id, bible_id, book_id, chapter_number,
            assigned_user_id, status, updated_at)
         VALUES (102, 13, 1, 40, 1, 7, 'draft', '2026-01-01')`,
      );
      await queueClaim(ME, 102);
      await addTake('take-a'); // recorded in unit 12
      await expect(markOf('take-a')).resolves.toBe(0);
    });

    it('writes 0 when the claim was already uploaded (no queue row left)', async () => {
      await seedChapter({ status: 'draft', assignedUserId: ME });
      await addTake('take-a');
      await expect(markOf('take-a')).resolves.toBe(0);
    });
  });

  describe('addRecordingTake with the claim still to be queued', () => {
    it('writes 1 when the caller says a claim goes out with the take', async () => {
      await seedChapter({ status: 'draft', assignedUserId: null });
      await addTake('take-a', ME, { recordedWithPendingClaim: true });
      await expect(markOf('take-a')).resolves.toBe(1);
    });

    it('writes 0 when the caller says no claim goes out', async () => {
      await seedChapter({ status: 'draft', assignedUserId: ME });
      await addTake('take-a', ME, { recordedWithPendingClaim: false });
      await expect(markOf('take-a')).resolves.toBe(0);
    });

    it('does not change the upload intent version', async () => {
      await seedChapter({ status: 'draft', assignedUserId: null });
      await addTake('take-a', ME, { recordedWithPendingClaim: true });
      const row = await mockDb.execute(
        'SELECT upload_intent_version AS v FROM recordings WHERE id = ?',
        ['take-a'],
      );
      expect(Number((row.rows[0] as { v: number }).v)).toBe(0);
    });
  });

  describe('getPendingRecordings holdPrimary', () => {
    async function holdPrimaryFor(options: {
      status: string;
      assignedUserId: number | null;
      mark: number | null;
      recordedBy?: number;
    }): Promise<boolean | undefined> {
      await seedChapter({
        status: options.status,
        assignedUserId: options.assignedUserId,
      });
      await mockDb.execute(
        `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
           local_file_path, recorded_with_pending_claim, created_at, updated_at)
         VALUES ('take', 42, ?, 12, 'file:///take.m4a', ?, '2026-01-01', '2026-01-01')`,
        [options.recordedBy ?? ME, options.mark],
      );
      const pending = await getPendingRecordings();
      expect(pending).toHaveLength(1);
      return pending[0].holdPrimary;
    }

    it.each(['peer_check', 'community_review', 'complete', ' Peer_Check '])(
      'holds a marked take when the chapter is in %p and belongs to someone else',
      async status => {
        await expect(
          holdPrimaryFor({ status, assignedUserId: OWNER, mark: 1 }),
        ).resolves.toBe(true);
      },
    );

    it('holds an unmarked (NULL) take in the same situation: when in doubt, it does not replace the primary', async () => {
      await expect(
        holdPrimaryFor({
          status: 'peer_check',
          assignedUserId: OWNER,
          mark: null,
        }),
      ).resolves.toBe(true);
    });

    it('does not hold a take recorded without a pending claim (mark 0): the account has the turn, e.g. as peer checker', async () => {
      await expect(
        holdPrimaryFor({
          status: 'peer_check',
          assignedUserId: OWNER,
          mark: 0,
        }),
      ).resolves.toBe(false);
    });

    it.each(['draft', 'not_started', ''])(
      'does not hold in %p: the chapter has not left Draft',
      async status => {
        await expect(
          holdPrimaryFor({ status, assignedUserId: OWNER, mark: 1 }),
        ).resolves.toBe(false);
      },
    );

    it('does not hold when the account is the chapter owner', async () => {
      await expect(
        holdPrimaryFor({ status: 'peer_check', assignedUserId: ME, mark: 1 }),
      ).resolves.toBe(false);
    });

    it('does not hold when the chapter has no owner', async () => {
      await expect(
        holdPrimaryFor({
          status: 'peer_check',
          assignedUserId: null,
          mark: 1,
        }),
      ).resolves.toBe(false);
    });

    it('does not hold when the past-Draft chapter belongs to a different unit or chapter', async () => {
      await seedChapter({ status: 'draft', assignedUserId: ME });
      await mockDb.execute(
        `INSERT INTO project_units(id, project_id, status, name) VALUES (13, 1, 'not_started', '')`,
      );
      await mockDb.execute(
        `INSERT INTO chapter_assignments
           (id, project_unit_id, bible_id, book_id, chapter_number,
            assigned_user_id, status, updated_at)
         VALUES (102, 13, 1, 40, 1, 8, 'peer_check', '2026-01-01'),
                (101, 12, 1, 40, 2, 8, 'peer_check', '2026-01-01')`,
      );
      await mockDb.execute(
        `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
           local_file_path, recorded_with_pending_claim, created_at, updated_at)
         VALUES ('take', 42, 7, 12, 'file:///take.m4a', 1, '2026-01-01', '2026-01-01')`,
      );
      const pending = await getPendingRecordings();
      expect(pending[0].holdPrimary).toBe(false);
    });

    it('holds a take with no capture unit when exactly one assignment maps the chapter', async () => {
      await seedChapter({ status: 'peer_check', assignedUserId: OWNER });
      await mockDb.execute(
        `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
           local_file_path, recorded_with_pending_claim, created_at, updated_at)
         VALUES ('take', 42, 7, NULL, 'file:///take.m4a', 1, '2026-01-01', '2026-01-01')`,
      );
      const pending = await getPendingRecordings();
      expect(pending[0].holdPrimary).toBe(true);
    });

    it('does not hold a take with no recorder', async () => {
      await seedChapter({ status: 'peer_check', assignedUserId: OWNER });
      await mockDb.execute(
        `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
           local_file_path, recorded_with_pending_claim, created_at, updated_at)
         VALUES ('take', 42, NULL, 12, 'file:///take.m4a', 1, '2026-01-01', '2026-01-01')`,
      );
      const pending = await getPendingRecordings();
      expect(pending[0].holdPrimary).toBe(false);
    });

    it('does not hold when no chapter assignment is on the device', async () => {
      await mockDb.execute(
        `INSERT INTO recordings(id, bible_text_id, recorded_by_user_id, project_unit_id,
           local_file_path, recorded_with_pending_claim, created_at, updated_at)
         VALUES ('take', 42, 7, 12, 'file:///take.m4a', 1, '2026-01-01', '2026-01-01')`,
      );
      const pending = await getPendingRecordings();
      expect(pending[0].holdPrimary).toBe(false);
    });
  });
});
