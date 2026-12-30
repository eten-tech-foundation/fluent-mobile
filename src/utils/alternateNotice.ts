import type { AlternateNotice } from '../db/repositories/alternateNoticesRepository';
import { getWorkflowStage, getWorkflowStageLabel } from './workflowStage';

/**
 * The simple message for takes the server stored as alternates because the
 * chapter had already moved on (S6, #1098). No option to discard: the audio
 * is already saved.
 */
export function alternateNoticeMessage(notice: AlternateNotice): string {
  const { takeCount, bookName, chapterNumber, status } = notice;
  // Same stage names as the rest of the app (e.g. "Community Check").
  const workflowStage = getWorkflowStage(status);
  const stage = workflowStage ? getWorkflowStageLabel(workflowStage) : null;
  const subject =
    takeCount === 1
      ? '1 recording was saved as an alternate'
      : `${takeCount} recordings were saved as alternates`;
  // The stage shown is the chapter's stage now. Back in drafting it no longer
  // explains the notice, so say only that the chapter moved on.
  const movedOn = ['', 'not_started', 'draft'].includes(
    status.trim().toLowerCase(),
  );
  const where =
    stage && !movedOn ? `is already in ${stage}` : 'had already moved on';
  return `${subject}, because ${bookName} ${chapterNumber} ${where}.`;
}
