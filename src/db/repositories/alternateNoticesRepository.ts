import { getDatabase } from '../db';
import { uploadProjectUnitSql } from '../recordingsRepository';

/** One chapter whose takes were saved as alternates and not told about yet (S6). */
export type AlternateNotice = {
  chapterAssignmentId: number;
  bookName: string;
  chapterNumber: number;
  /** The chapter's stage now (`chapter_assignments.status`). */
  status: string;
  takeCount: number;
  /** The takes this notice counts; `dismissAlternateNotices` marks exactly these. */
  takeIds: string[];
};

/** Takes of `recordings r` with a notice still to show, with their chapter in `ca`. */
const NOTICE_TAKES_FROM_SQL = `FROM recordings r
  JOIN bible_texts bt ON bt.id = r.bible_text_id
  JOIN chapter_assignments ca
    ON ca.project_unit_id = ${uploadProjectUnitSql('r.project_unit_id')}
   AND ca.bible_id = bt.bible_id
   AND ca.book_id = bt.book_id
   AND ca.chapter_number = bt.chapter_number
  JOIN books b ON b.id = ca.book_id
  WHERE r.alternate_notice = 1
    AND r.recorded_by_user_id = ?`;

/**
 * The chapters where this account's takes were saved as alternates, because
 * the chapter had already moved on when they uploaded (S6). Rows stay until
 * `dismissAlternateNotices` runs, so the notice shows once per upload.
 */
export async function getAlternateNotices(
  userId: number,
): Promise<AlternateNotice[]> {
  const db = getDatabase();
  const result = await db.execute(
    `SELECT ca.id AS chapter_assignment_id,
            ca.status AS status,
            ca.chapter_number AS chapter_number,
            b.eng_display_name AS book_name,
            COUNT(*) AS take_count,
            json_group_array(r.id) AS take_ids
     ${NOTICE_TAKES_FROM_SQL}
     GROUP BY ca.id
     ORDER BY ca.id`,
    [userId],
  );
  return (result.rows ?? []).map(row => ({
    chapterAssignmentId: Number(row.chapter_assignment_id),
    bookName: String(row.book_name ?? ''),
    chapterNumber: Number(row.chapter_number),
    status: String(row.status ?? ''),
    takeCount: Number(row.take_count),
    takeIds: JSON.parse(String(row.take_ids ?? '[]')) as string[],
  }));
}

/**
 * Marks the given takes as told. Only the takes the person saw: a take marked
 * after the notice was read keeps its own notice.
 */
export async function dismissAlternateNotices(
  userId: number,
  takeIds: readonly string[],
): Promise<void> {
  if (takeIds.length === 0) return;
  const db = getDatabase();
  const placeholders = takeIds.map(() => '?').join(', ');
  await db.execute(
    `UPDATE recordings SET alternate_notice = 0
     WHERE alternate_notice = 1
       AND recorded_by_user_id = ?
       AND id IN (${placeholders})`,
    [userId, ...takeIds],
  );
}
