import { getDatabase } from '../db';
import { logger } from '@/utils/logger';
import { Transaction } from '@op-engineering/op-sqlite';

const log = logger.create('ChapterClaimsRepository');

export type ChapterAssignmentForClaim = {
  chapterAssignmentId: number;
  assignedUserId: number | null;
};

export async function getChapterAssignmentById(
  chapterAssignmentId: number,
): Promise<ChapterAssignmentForClaim | null> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT id AS chapter_assignment_id, assigned_user_id
     FROM chapter_assignments
     WHERE id = ?`,
    [chapterAssignmentId],
  );
  const row = result.rows?.[0] as
    | { chapter_assignment_id: number; assigned_user_id: number | null }
    | undefined;
  if (!row) return null;
  return {
    chapterAssignmentId: Number(row.chapter_assignment_id),
    assignedUserId:
      row.assigned_user_id === null || row.assigned_user_id === undefined
        ? null
        : Number(row.assigned_user_id),
  };
}

export async function claimChapterOffline(
  chapterAssignmentId: number,
  userId: number,
): Promise<boolean> {
  const db = getDatabase();
  const target = await getChapterAssignmentById(chapterAssignmentId);
  if (!target) {
    log.info('No chapter assignment found for claim', {
      chapterAssignmentId,
    });
    return false;
  }
  if (target.assignedUserId !== null) {
    return false;
  }

  const claimedAt = new Date().toISOString();
  let claimed = false;
  await db.transaction(async (tx: Transaction) => {
    claimed = await claimChapterInTransaction(
      tx,
      target.chapterAssignmentId,
      userId,
      claimedAt,
    );
  });
  return claimed;
}

/**
 * Assign an unassigned chapter locally and queue its claim, inside the
 * caller's transaction. Resolves false when the chapter already has an
 * assignee. Shared by a first recording (#268) and the automatic claim for
 * held takes after the account is added back (#855).
 */
export async function claimChapterInTransaction(
  tx: Transaction,
  chapterAssignmentId: number,
  userId: number,
  claimedAt: string,
): Promise<boolean> {
  const updateResult = await tx.execute(
    `UPDATE chapter_assignments
     SET assigned_user_id = ?
     WHERE id = ? AND assigned_user_id IS NULL`,
    [userId, chapterAssignmentId],
  );
  if ((updateResult.rowsAffected ?? 0) !== 1) {
    return false;
  }
  await tx.execute(
    `INSERT INTO chapter_claim_queue
      (chapter_assignment_id, user_id, claimed_at, sync_status)
     VALUES (?, ?, ?, 'pending')`,
    [chapterAssignmentId, userId, claimedAt],
  );
  log.info('Enqueued offline chapter claim', { chapterAssignmentId, userId });
  return true;
}

/**
 * Undo an account's claim that has not gone to the server, inside the
 * caller's transaction (#1094). It applies only when the account has no take
 * left in the chapter (any status: a remaining take keeps the claim, and so
 * does an uploaded one) and the claim is still `pending` in the queue. An
 * online claim has no queue row and a confirmed claim has none left, so
 * neither is touched. The owner is cleared only while it is still this
 * account. Resolves true when the claim was undone.
 */
export async function undoUnsentChapterClaimInTransaction(
  tx: Transaction,
  chapterAssignmentId: number,
  userId: number,
): Promise<boolean> {
  const takesLeft = await tx.execute(
    `SELECT 1 AS found
     FROM recordings r
     JOIN bible_texts rbt ON rbt.id = r.bible_text_id
     JOIN chapter_assignments ca ON ca.id = ?
     WHERE r.recorded_by_user_id = ?
       AND rbt.bible_id = ca.bible_id
       AND rbt.book_id = ca.book_id
       AND rbt.chapter_number = ca.chapter_number
       AND (r.project_unit_id IS NULL
            OR r.project_unit_id <= 0
            OR r.project_unit_id = ca.project_unit_id)
     LIMIT 1`,
    [chapterAssignmentId, userId],
  );
  if ((takesLeft.rows?.length ?? 0) > 0) return false;

  const owned = await tx.execute(
    `SELECT 1 AS found FROM chapter_assignments
     WHERE id = ? AND assigned_user_id = ?`,
    [chapterAssignmentId, userId],
  );
  if ((owned.rows?.length ?? 0) === 0) return false;

  const removed = await tx.execute(
    `DELETE FROM chapter_claim_queue
     WHERE chapter_assignment_id = ? AND user_id = ? AND sync_status = 'pending'`,
    [chapterAssignmentId, userId],
  );
  if ((removed.rowsAffected ?? 0) === 0) return false;

  await tx.execute(
    `UPDATE chapter_assignments SET assigned_user_id = NULL
     WHERE id = ? AND assigned_user_id = ?`,
    [chapterAssignmentId, userId],
  );
  log.info('Undid unsent chapter claim after its last take was deleted', {
    chapterAssignmentId,
    userId,
  });
  return true;
}
