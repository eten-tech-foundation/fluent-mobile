import {
  applyChapterClaimResponse,
  markChapterClaimQueueEntryRejected,
  resolveChapterClaimQueueEntry,
  setChapterAssignmentConflict,
} from '../db/repository';
import {
  getChapterAssignmentById,
  getPendingChapterClaims,
  isChapterClaimQueueEntryPending,
  getRejectedChapterClaims,
} from '../db/queries';
import { isApiError } from '../types/api/errors';
import { logger } from '../utils/logger';
import { FluentAPI } from './api';
import { isAuthError } from './authError';
import { normalizeChapterStatus } from './mapChapterAssignment';
import type { NormalizedClaimChapterAssignmentResponse } from '../types/api/chapterClaim';

const log = logger.create('ChapterClaimSync');

function isFinitePositiveId(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/** The stages a claim can still race for. Anything else is past Draft (S6). */
const CLAIMABLE_STATUSES = new Set(['not_started', 'draft']);

function isPastDraft(status: string | null | undefined): boolean {
  return !CLAIMABLE_STATUSES.has(normalizeChapterStatus(status));
}

/** Body message of the 403 fluent-api's claim policy sends for a denied claim. */
const CLAIM_POLICY_DENIED_MESSAGE = 'Forbidden';

/**
 * Claim 404, or the claim policy's 403 `Forbidden`, means fluent-api will not
 * return a race conflict for this reconnect (PM assign, elapsed
 * CLAIM_RACE_WINDOW, etc.) — treat as a terminal conflict (stop retrying),
 * persisted after the assignment pull (#610). fluent-api answers that 403
 * instead of 404 when the caller can read the assignment but the claim is
 * denied, e.g. a rival holds complete work or the caller's own chapter is past
 * draft (#1041). Any other 403 never judged the claim, so the row stays
 * pending: an inactive account (`User account is inactive`, sent before the
 * policy runs) or a proxy error page.
 */
export function isClaimHeldByOtherError(error: unknown): boolean {
  if (!isApiError(error)) {
    return false;
  }
  if (error.status === 404) {
    return true;
  }
  return error.status === 403 && error.message === CLAIM_POLICY_DENIED_MESSAGE;
}

/**
 * Pushes a chapter claim to the server (#268). The owner and the stage the
 * server answers are stored for the winner and the loser alike. Race losers
 * also persist `has_conflict` locally (#271 / #470); a claim on a chapter that
 * is already past Draft (S6) stores them without flagging a conflict.
 *
 * `token` must be the session of `userId` — the server assigns the chapter to
 * the bearer, not to the queued user id (#886). Omit only when `userId` is the
 * active session.
 */
export async function syncChapterClaim(
  chapterAssignmentId: number,
  userId: number,
  token?: string,
): Promise<NormalizedClaimChapterAssignmentResponse> {
  const response = await FluentAPI.claimChapterAssignment(
    chapterAssignmentId,
    userId,
    token,
  );
  const stored = {
    assignedUserId: response.assignedUserId,
    status: response.status,
    claimConflictUserId: response.claimConflictUserId,
  };
  if (response.hasClaimConflict) {
    // The flag goes first so a failed owner/stage write cannot lose it. The
    // offline claim wrote this account as owner; the server's owner wins.
    await setChapterAssignmentConflict(chapterAssignmentId, true);
    await applyChapterClaimResponse(chapterAssignmentId, stored);
  } else if (response.assignedUserId === userId) {
    await applyChapterClaimResponse(chapterAssignmentId, stored);
  } else if (isFinitePositiveId(response.assignedUserId)) {
    // Definitive loss: another assignee without relying on the optional flag.
    // A chapter already past Draft is not a race (S6, #1094 item 4): the API
    // answers 200 and flags nothing, so the app must not invent a conflict.
    if (!isPastDraft(response.status)) {
      await setChapterAssignmentConflict(chapterAssignmentId, true);
    }
    await applyChapterClaimResponse(chapterAssignmentId, stored);
  }
  return response;
}

export type SyncPendingChapterClaimsResult = {
  synced: number;
  conflicts: number;
  failed: number;
  /** Rows left queued because Fluent was unreachable (#886); set by the drain wrapper. */
  deferred?: number;
};

/**
 * Syncs pending offline claims from `chapter_claim_queue` for the given user (#271).
 * Resolves each row on a definitive API outcome (win, conflict flag, other
 * finite assignee). A claim 404 or the claim policy's 403 (#610, #1041) counts as a conflict but marks the row
 * `claim_rejected` instead of resolving it — conflict is persisted and the row
 * dropped by `reconcilePendingClaimsAfterAssignmentPull` after the pull. Leaves rows pending on
 * transient failure, any other 403 (e.g. an inactive account) or malformed /
 * non-finite assignee so the next sync cycle retries (#470). An expired session
 * (`AuthError`) is rethrown so the caller can mark the account for re-auth
 * instead of retrying with it (#886).
 */
export async function syncPendingChapterClaims(
  userId: number,
  token?: string,
): Promise<SyncPendingChapterClaimsResult> {
  const pending = await getPendingChapterClaims();
  let synced = 0;
  let conflicts = 0;
  let failed = 0;

  for (const row of pending) {
    if (row.userId !== userId) {
      continue;
    }
    // The snapshot above can be stale: the claim may have been undone since.
    if (!(await isChapterClaimQueueEntryPending(row.id))) {
      continue;
    }

    try {
      const response = await syncChapterClaim(
        row.chapterAssignmentId,
        row.userId,
        token,
      );
      if (response.hasClaimConflict) {
        conflicts += 1;
        await resolveChapterClaimQueueEntry(row.id);
      } else if (response.assignedUserId === row.userId) {
        synced += 1;
        await resolveChapterClaimQueueEntry(row.id);
      } else if (isFinitePositiveId(response.assignedUserId)) {
        conflicts += 1;
        await resolveChapterClaimQueueEntry(row.id);
      } else {
        failed += 1;
        log.warn('Leaving claim queue row pending — ambiguous API response', {
          queueId: row.id,
          chapterAssignmentId: row.chapterAssignmentId,
          userId: row.userId,
          assignedUserId: response.assignedUserId,
          hasClaimConflict: response.hasClaimConflict,
        });
      }
    } catch (error) {
      if (isAuthError(error)) {
        throw error;
      }
      if (isClaimHeldByOtherError(error)) {
        // Terminal for claim retries, but do NOT write has_conflict or drop the
        // row yet: the assignment pull that follows would clear a pre-pull flag.
        // reconcilePendingClaimsAfterAssignmentPull persists conflict + resolves.
        conflicts += 1;
        await markChapterClaimQueueEntryRejected(row.id);
        log.info(
          'Pending claim rejected (claim 404/403); conflict after pull',
          {
            queueId: row.id,
            chapterAssignmentId: row.chapterAssignmentId,
            userId: row.userId,
          },
        );
        continue;
      }
      failed += 1;
    }
  }

  return { synced, conflicts, failed };
}

/**
 * Run AFTER the last assignment pull of a sync pass (#610). A pull upserts
 * `has_conflict` from the server and can clear a flag written earlier, so
 * conflicts are persisted here (login runs it after Tier 2, #1041):
 * 1. Rows the claim POST rejected with 404 or 403 (PM assign, expired race window,
 *    still unassigned) get `has_conflict` + queue resolve. When the server
 *    confirms the claimant holds the chapter (e.g. 403 because their own
 *    chapter is past draft, #1041), the row is resolved without a conflict.
 *    The confirmation is the chapter being in `serverAssignedChapterIds` (the
 *    `assignedChapters` My Work returned in this sync) while the pulled
 *    assignee is still the claimant. The local assignee alone is not enough:
 *    it can be the provisional value `claimChapterOffline` wrote.
 * 2. Still-pending rows whose chapter is now assigned to someone else get
 *    `has_conflict` + queue resolve.
 */
export async function reconcilePendingClaimsAfterAssignmentPull(
  userId: number,
  serverAssignedChapterIds: readonly number[],
): Promise<{ conflicts: number }> {
  let conflicts = 0;
  const confirmedByServer = new Set(serverAssignedChapterIds);

  const rejected = await getRejectedChapterClaims();
  for (const row of rejected) {
    if (row.userId !== userId) {
      continue;
    }
    let rejectedAssignment;
    try {
      rejectedAssignment = await getChapterAssignmentById(
        row.chapterAssignmentId,
      );
    } catch (error) {
      log.error('Failed to read chapter assignment while reconciling claims', {
        error,
        chapterAssignmentId: row.chapterAssignmentId,
      });
      continue;
    }
    if (
      rejectedAssignment?.assignedUserId === userId &&
      confirmedByServer.has(row.chapterAssignmentId)
    ) {
      // The server confirms the caller holds the chapter: no rival, no conflict.
      await resolveChapterClaimQueueEntry(row.id);
      continue;
    }
    // A 404/403 is the API refusing the claim, not the S6 answer (that is a 200
    // with the stage and owner, handled in `syncChapterClaim`), so it stays flagged.
    await setChapterAssignmentConflict(row.chapterAssignmentId, true);
    await resolveChapterClaimQueueEntry(row.id);
    conflicts += 1;
    log.info(
      'Rejected claim (404/403) conflict persisted after assignment pull',
      {
        queueId: row.id,
        chapterAssignmentId: row.chapterAssignmentId,
        userId: row.userId,
      },
    );
  }

  const pending = await getPendingChapterClaims();

  for (const row of pending) {
    if (row.userId !== userId) {
      continue;
    }

    let assignment;
    try {
      assignment = await getChapterAssignmentById(row.chapterAssignmentId);
    } catch (error) {
      log.error('Failed to read chapter assignment while reconciling claims', {
        error,
        chapterAssignmentId: row.chapterAssignmentId,
      });
      continue;
    }
    const assignee = assignment?.assignedUserId;
    if (
      assignee === null ||
      assignee === undefined ||
      !isFinitePositiveId(assignee) ||
      assignee === userId
    ) {
      continue;
    }

    // Same S6 rule as the claim response: past Draft there is no race to flag.
    if (!isPastDraft(assignment?.status)) {
      await setChapterAssignmentConflict(row.chapterAssignmentId, true);
    }
    await resolveChapterClaimQueueEntry(row.id);
    conflicts += 1;
    log.info('Pending claim conflicted after assignment pull', {
      queueId: row.id,
      chapterAssignmentId: row.chapterAssignmentId,
      userId: row.userId,
      assignedUserId: assignee,
    });
  }

  return { conflicts };
}
