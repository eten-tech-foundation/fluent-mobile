import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { stageSendKept } from '../constants/messages';
import {
  getChapterAssignmentById,
  hasPendingStageAdvance,
} from '../db/queries';
import type { DraftingUnit } from '../services/draftingUnitPreference';
import { normalizeChapterStatus } from '../services/mapChapterAssignment';
import {
  readStageSend,
  sendChapterToStage,
  type StageSendCheck,
} from '../services/stageSend';
import { getActiveUserGeneration } from '../services/storage';
import { logger } from '../utils/logger';
import { parseUserId } from '../utils/parseUserId';
import type { StageAdvanceDestination } from '../utils/stageAdvancement';
import {
  getWorkflowStage,
  isPastDraft,
  isStageAhead,
} from '../utils/workflowStage';
import {
  stageSendBlockReason,
  stageSendDialogProps,
  stageSendFailure,
  type StageSendPhase,
} from './stageSendDialog';
import { useDraftingUnit } from './useDraftingUnit';

const log = logger.create('useChapterSends');

/** Chapters the gate reads at once; each takes several queries. */
export const SEND_READ_BATCH = 5;

export type SendableChapter = {
  id: number;
  displayLabel: string;
  /** Raw `chapter_assignments.status`. */
  assignmentStatus?: string;
};

export type ChapterSend = {
  destination: StageAdvanceDestination;
  /** Why Send is shown but disabled; null when it can go. */
  blocked: string | null;
};

type Asking = {
  scope: string;
  chapterId: number;
  chapterName: string;
  /** What the dialog asked about; a different next stage isn't sent. */
  destination: StageAdvanceDestination;
  phase: StageSendPhase;
  message?: string;
};

/**
 * Why a candidate has no Send: the gate says my draft isn't fully recorded,
 * or the check itself failed.
 */
export type NoSendReason = 'incomplete' | 'failed';

type Checks = {
  scope: string;
  byId: ReadonlyMap<number, StageSendCheck | NoSendReason>;
};

/** The account as it is now, so A → B → A isn't the first A. */
function scopeOf(userId: number, unit: DraftingUnit): string {
  return `${getActiveUserGeneration()}:${userId}:${unit}`;
}

/**
 * The gate's answer, or why there's no Send. Null when there's nothing to say:
 * one is queued, or the chapter isn't this account's to send.
 */
async function readSend(
  chapterAssignmentId: number,
  userId: number,
  draftingUnit: DraftingUnit,
): Promise<StageSendCheck | NoSendReason | null> {
  try {
    const [check, waiting] = await Promise.all([
      readStageSend({ chapterAssignmentId, userId, draftingUnit }),
      hasPendingStageAdvance(chapterAssignmentId),
    ]);
    if (waiting) return null;
    if (check?.visibility.visible) return check;
    // Read again rather than trust the list, which can still show a draft just
    // after its send: the gate refuses my own draft only for its recordings.
    const chapter = await getChapterAssignmentById(chapterAssignmentId);
    return chapter?.assignedUserId === userId &&
      !isPastDraft(getWorkflowStage(chapter.status))
      ? 'incomplete'
      : null;
  } catch (error) {
    log.warn('Stage send check failed', {
      chapterAssignmentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

/**
 * Which chapters in a list this account may send on now, and the dialog that
 * sends one. Only the chapters `findCandidates` returns are read from the
 * gate, a few at a time, when the list changes, on focus and after a send.
 * `sendChapterToStage` checks the gate again before it writes. A result that
 * lands after the account changed or the screen unmounted is dropped; one that
 * lands after the screen was only left still re-reads the list.
 */
export function useChapterSends({
  chapters,
  findCandidates,
  onSent,
}: {
  chapters: readonly SendableChapter[];
  /** Memoize: a new function reads the gate again. */
  findCandidates: (userId: number) => number[] | Promise<number[]>;
  /** Re-reads the list once a send is written. */
  onSent: () => void;
}) {
  const { draftingUnit } = useDraftingUnit();
  const userId = parseUserId();
  const scope = userId === null ? null : scopeOf(userId, draftingUnit);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const [checks, setChecks] = useState<Checks | null>(null);
  const [version, setVersion] = useState(0);
  useFocusEffect(
    useCallback(() => {
      // `version` reads again after a send, even if the list came back equal.
      void version;
      if (userId === null || scope === null) return;
      let cancelled = false;
      (async () => {
        const byId = new Map<number, StageSendCheck | NoSendReason>();
        try {
          const ids = await findCandidates(userId);
          for (let i = 0; i < ids.length; i += SEND_READ_BATCH) {
            if (cancelled) return;
            await Promise.all(
              ids.slice(i, i + SEND_READ_BATCH).map(async id => {
                const check = await readSend(id, userId, draftingUnit);
                if (check) byId.set(id, check);
              }),
            );
          }
        } catch (error) {
          log.warn('Could not look for chapters to send', {
            error: error instanceof Error ? error.message : String(error),
          });
          byId.clear();
        }
        if (cancelled) return;
        setChecks(prev =>
          byId.size === 0 && !prev?.byId.size ? prev : { scope, byId },
        );
      })();
      return () => {
        cancelled = true;
      };
    }, [version, userId, scope, draftingUnit, findCandidates]),
  );

  const { sends, noSends } = useMemo(() => {
    const offered = new Map<number, ChapterSend>();
    const refused = new Map<number, NoSendReason>();
    if (checks !== null && checks.scope === scope) {
      for (const [id, check] of checks.byId) {
        if (typeof check === 'string') {
          refused.set(id, check);
          continue;
        }
        const { destination, disabled } = check.visibility;
        if (!destination) continue;
        const reason = stageSendBlockReason(check);
        offered.set(id, {
          destination,
          blocked: disabled ? reason ?? '' : null,
        });
      }
    }
    return { sends: offered, noSends: refused };
  }, [checks, scope]);

  const [asking, setAsking] = useState<Asking | null>(null);
  /** Sends in flight, by account and chapter: each is submitted once. */
  const busy = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Leaving the screen closes the dialog for good: a send still in flight
  // finds it gone (`settle`), and only re-reads the list.
  useFocusEffect(useCallback(() => () => setAsking(null), []));

  const open = useCallback(
    (chapter: SendableChapter) => {
      const send = sends.get(chapter.id);
      if (scope === null || !send || send.blocked !== null) return;
      if (busy.current.has(`${scope}:${chapter.id}`)) return;
      setAsking({
        scope,
        chapterId: chapter.id,
        chapterName: chapter.displayLabel,
        destination: send.destination,
        phase: 'confirm',
      });
    },
    [sends, scope],
  );

  const shown =
    asking && asking.scope === scope && stillAsks(asking, sends, chapters)
      ? asking
      : null;
  // Dropped for good: it doesn't come back if the stage or account does.
  const dropped = asking !== null && !shown;
  useEffect(() => {
    if (dropped) setAsking(null);
  }, [dropped]);

  const cancel = useCallback(() => {
    setAsking(a => (a?.phase === 'sending' ? a : null));
  }, []);

  const confirm = useCallback(() => {
    if (userId === null || !shown || shown.phase === 'sending') return;
    if (shown.phase === 'kept') {
      setAsking(null);
      return;
    }
    const { scope: started, chapterId, chapterName, destination } = shown;
    const key = `${started}:${chapterId}`;
    if (busy.current.has(key)) return;
    busy.current.add(key);
    const sending: Asking = { ...shown, phase: 'sending', message: undefined };
    const stale = () =>
      !mounted.current ||
      scopeRef.current !== started ||
      parseUserId() !== userId ||
      scopeOf(userId, draftingUnit) !== started;
    /** Moves this send's dialog on, and never one opened since. */
    const settle = (next: Asking | null) =>
      setAsking(a => (a === sending ? next : a));

    setAsking(sending);
    sendChapterToStage({
      chapterAssignmentId: chapterId,
      userId,
      draftingUnit,
      to: destination.nextStatus,
    })
      .then(result => {
        if (stale()) {
          settle(null);
          return;
        }
        // Gone at once, ahead of the re-read.
        setChecks(prev => {
          if (!prev?.byId.has(chapterId)) return prev;
          const byId = new Map(prev.byId);
          byId.delete(chapterId);
          return { ...prev, byId };
        });
        settle(
          result === 'kept'
            ? { ...sending, phase: 'kept', message: stageSendKept(chapterName) }
            : null,
        );
        onSent();
      })
      .catch(error => {
        log.warn('Stage send failed', {
          chapterAssignmentId: chapterId,
          to: destination.nextStatus,
          error: error instanceof Error ? error.message : String(error),
        });
        settle(
          stale()
            ? null
            : {
                ...sending,
                phase: 'failed',
                message: stageSendFailure(error, destination),
              },
        );
      })
      .finally(() => {
        busy.current.delete(key);
        setVersion(v => v + 1);
      });
  }, [shown, userId, draftingUnit, onSent]);

  const dialog = shown
    ? stageSendDialogProps({ ...shown, onConfirm: confirm, onCancel: cancel })
    : null;

  return { sends, noSends, open, dialog };
}

/**
 * An unanswered question about a stage the chapter has left isn't asked, and
 * a failure isn't retried once the chapter reached that stage or left the list.
 */
function stillAsks(
  asking: Asking,
  sends: ReadonlyMap<number, ChapterSend>,
  chapters: readonly SendableChapter[],
): boolean {
  const { nextStatus } = asking.destination;
  if (asking.phase === 'confirm') {
    const send = sends.get(asking.chapterId);
    return send?.blocked === null && send.destination.nextStatus === nextStatus;
  }
  if (asking.phase !== 'failed') return true;
  const chapter = chapters.find(c => c.id === asking.chapterId);
  if (!chapter) return false;
  const status = normalizeChapterStatus(chapter.assignmentStatus);
  return status !== nextStatus && !isStageAhead(status, nextStatus);
}
