import type { DialogProps } from '../components/ui/Dialog';
import {
  RECORD_AUDIO_CONFLICT_WARNING,
  RECORD_STAGE_ADVANCE_UNUPLOADABLE_WARNING,
  STAGE_SEND_CANCEL,
  STAGE_SEND_COMPLETE_FAILED,
  STAGE_SEND_CONFIRM,
  STAGE_SEND_FAILED,
  STAGE_SEND_OK,
  STAGE_SEND_RETRY,
  STAGE_SEND_SENDING,
  stageQueuedTitle,
  stageSendBlocked,
} from '../constants/messages';
import { normalizeChapterStatus } from '../services/mapChapterAssignment';
import {
  StageSendBlockedError,
  type StageSendCheck,
} from '../services/stageSend';
import { CHAPTER_ASSIGNMENT_STATUS } from '../types/db/types';
import {
  stageAdvanceConfirmBody,
  type StageAdvanceDestination,
} from '../utils/stageAdvancement';

/** `kept`: nothing to retry; the server decided. */
export type StageSendPhase = 'confirm' | 'sending' | 'failed' | 'kept';

const CONFIRM_LABEL: Record<StageSendPhase, string> = {
  confirm: STAGE_SEND_CONFIRM,
  sending: STAGE_SEND_SENDING,
  failed: STAGE_SEND_RETRY,
  kept: STAGE_SEND_OK,
};

/** The Send question, the same on the passage, the book page and Home. */
export function stageSendDialogProps({
  phase,
  destination,
  chapterName,
  message,
  onConfirm,
  onCancel,
}: {
  phase: StageSendPhase;
  destination: StageAdvanceDestination;
  chapterName: string;
  message?: string;
  onConfirm: () => void;
  onCancel: () => void;
}): Omit<DialogProps, 'visible'> {
  return {
    title: `${destination.buttonLabel}?`,
    message:
      message ??
      stageAdvanceConfirmBody(chapterName, destination.destinationLabel),
    confirmLabel: CONFIRM_LABEL[phase],
    cancelLabel: STAGE_SEND_CANCEL,
    onConfirm,
    onCancel,
  };
}

export function stageSendFailure(
  error: unknown,
  destination: StageAdvanceDestination,
): string {
  if (error instanceof StageSendBlockedError) {
    return stageSendBlocked(destination.destinationLabel);
  }
  return destination.nextStatus === 'complete'
    ? STAGE_SEND_COMPLETE_FAILED
    : STAGE_SEND_FAILED;
}

/** Why the gate shows Send but won't take it; null when it will. */
export function stageSendBlockReason(
  check: Pick<StageSendCheck, 'hasConflict' | 'hasUnuploadableTakes'>,
): string | null {
  if (check.hasConflict) return RECORD_AUDIO_CONFLICT_WARNING;
  if (check.hasUnuploadableTakes) {
    return RECORD_STAGE_ADVANCE_UNUPLOADABLE_WARNING;
  }
  return null;
}

/** e.g. "Waiting to send to Peer Check": a queued send already moved the stage. */
export function stageQueuedTitleFor(status: string | undefined): string {
  const label: string | undefined = status
    ? CHAPTER_ASSIGNMENT_STATUS[
        normalizeChapterStatus(status) as keyof typeof CHAPTER_ASSIGNMENT_STATUS
      ]
    : undefined;
  return stageQueuedTitle(label);
}
