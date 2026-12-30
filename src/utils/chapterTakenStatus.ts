import type { ChapterAssignmentData } from '../types/db/types';
import { ASSIGNEE_GATED_STATUSES } from './stageAdvancement';

/**
 * True when someone else holds an exclusive assignee slot the current user
 * does not (the drafter slot only, before Peer Check).
 */
export function isChapterTakenByOther(
  chapterData: ChapterAssignmentData,
  currentUserId: number | null,
): boolean {
  if (currentUserId === null) {
    return false;
  }

  const status = (chapterData.status ?? '').trim().toLowerCase();
  // Community / linguist / theological / consultant review are open to every
  // translator. Stale drafter/checker ids from earlier stages must not banner
  // or disable capture.
  if (!ASSIGNEE_GATED_STATUSES.has(status)) {
    return false;
  }
  // Not started and Draft belong to the drafter alone: a PM-set peer checker is
  // not a participant yet (so the claim loser in S5 stays blocked), and no
  // drafter means the chapter is still claimable.
  if (status === '' || status === 'not_started' || status === 'draft') {
    return (
      typeof chapterData.assignedUserId === 'number' &&
      chapterData.assignedUserId !== currentUserId
    );
  }
  // Unassigned Peer Check is open: drafter slot must not banner other peers.
  if (typeof chapterData.peerCheckerId !== 'number') {
    return false;
  }

  const iAmAssigned =
    chapterData.assignedUserId === currentUserId ||
    chapterData.peerCheckerId === currentUserId;
  if (iAmAssigned) {
    return false;
  }

  return (
    typeof chapterData.assignedUserId === 'number' ||
    typeof chapterData.peerCheckerId === 'number'
  );
}
