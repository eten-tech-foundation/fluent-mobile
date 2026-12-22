import {
  deleteStageAdvanceQueueEntry,
  getPendingStageAdvances,
  type PendingStageAdvance,
} from '../db/stageAdvanceQueueRepository';
import { assignmentHasPendingUploads } from '../db/queries';
import { setChapterAssignmentStatus } from '../db/repository';
import { logger } from '../utils/logger';
import { isApiError } from '../types/api/errors';
import type { ApiChapterAssignment } from '../types/api/types';
import { isAuthError } from './authError';
import { FluentAPI } from './api';
import {
  getWorkflowStage,
  isStageAhead,
  pickLowerStageStatus,
} from '../utils/workflowStage';

const log = logger.create('StageAdvanceSync');

export type SyncPendingStageAdvancesResult = {
  synced: number;
  dropped: number;
  failed: number;
  /**
   * This drain's rows left pending behind another account's earlier stage
   * change on the chapter. Not a failure: they go once that change lands (#854).
   */
  blocked: number;
  /**
   * Accounts with a row that was tried and failed; a retry may send it. This
   * and the next two lists are set by multi-account drains only, absent when
   * empty. They account for every row left pending: each one either names its
   * own account here or sits behind a row that does (#854).
   */
  failedOwners?: number[];
  /** Accounts with a row waiting for their own earlier takes or deletes. */
  ownTakesOwners?: number[];
  /** Accounts with a row this drain could not try: no token, or a rejected one. */
  unsentOwners?: number[];
};

type DrainOptions = {
  /**
   * Multi-account drains only: called when an account's token is rejected.
   * Returning true absorbs the 401: that account's rows stay pending while
   * the other accounts keep draining (#854). Returning false (the active
   * account) rethrows it, so its session fails into the sign-in path.
   */
  onOwnerAuthFailure?: (userId: number) => boolean;
  /**
   * Called once rows have landed or resolved, before any later throw. May be
   * called more than once per drain. A caller that joins a running drain hears
   * at once about rows that drain already landed, since the shared result
   * counts them too.
   */
  onLanded?: () => void;
};

/** One running or queued drain. Its listeners go away with it. */
type InFlightDrain = {
  pass: Promise<SyncPendingStageAdvancesResult>;
  landedListeners: Set<() => void>;
  landed: boolean;
};

const inFlight = new Map<string, InFlightDrain>();
// A call that joins a pass already in flight may have been triggered after that
// pass read its state (e.g. takes just finished uploading). Run one more pass.
const rerunRequested = new Set<string>();
/**
 * The newest token map a joining caller brought, so the follow-up pass it
 * requested uses it (an account may have signed in again since the pass
 * started).
 */
const latestTokens = new Map<string, ReadonlyMap<number, string | undefined>>();
/** Settles when the last queued drain finishes; null when none is running. */
let drainLock: Promise<unknown> | null = null;

export function __resetStageAdvanceSyncForTests(): void {
  inFlight.clear();
  rerunRequested.clear();
  latestTokens.clear();
  drainLock = null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function distinct(ids: Iterable<number>): number[] {
  return [...new Set(ids)];
}

function normalizeStatus(status: string): string {
  return status.trim().toLowerCase();
}

function readServerStatus(
  assignment: ApiChapterAssignment,
): string | undefined {
  const raw = assignment.status ?? assignment.chapterStatus;
  if (typeof raw !== 'string') return undefined;
  const normalized = normalizeStatus(raw);
  // An empty status is not a stage the server confirmed; do not write it locally.
  return normalized === '' ? undefined : normalized;
}

async function dropResolved(
  row: PendingStageAdvance,
  serverStatus: string,
): Promise<void> {
  const toStatus = normalizeStatus(row.toStatus);
  await setChapterAssignmentStatus(
    row.chapterAssignmentId,
    pickLowerStageStatus(serverStatus, toStatus),
  );
  await deleteStageAdvanceQueueEntry(row.id);
}

/**
 * Push pending stage advances for one user. GET before every PATCH, including
 * a retry of a row left pending. Overlapping calls for the same user join the
 * pass in flight, which then runs once more so the joiner's trigger is not
 * answered with a stale read. Drains for different users run one after
 * another, never at the same time (#854).
 *
 * Another account's earlier queued row on the same chapter holds this user's
 * row (`blocked`), so a single-user drain can never send a later stage change
 * ahead of an earlier one from this device (#854).
 */
export async function syncPendingStageAdvances(
  userId: number,
  token?: string,
): Promise<SyncPendingStageAdvancesResult> {
  return runSingleFlight(new Map([[userId, token]]), {});
}

/**
 * Push every listed account's pending stage advances in queue order, each with
 * that account's own token (#854). A row from an account not listed (no stored
 * session) holds later rows on its chapter. An account whose token is rejected
 * is reported through `onOwnerAuthFailure` and its rows stay pending; the
 * other accounts keep draining.
 */
export async function drainStageAdvancesForAccounts(
  tokens: ReadonlyMap<number, string>,
  onOwnerAuthFailure: (userId: number) => boolean,
  onLanded?: () => void,
): Promise<SyncPendingStageAdvancesResult> {
  return runSingleFlight(tokens, { onOwnerAuthFailure, onLanded });
}

function runSingleFlight(
  tokens: ReadonlyMap<number, string | undefined>,
  options: DrainOptions,
): Promise<SyncPendingStageAdvancesResult> {
  // Single-user and multi-account drains handle a 401 differently (rethrow vs
  // absorb), so a caller only joins a drain of its own mode.
  const key = `${options.onOwnerAuthFailure ? 'multi' : 'single'}:${[
    ...tokens.keys(),
  ]
    .sort((a, b) => a - b)
    .join(',')}`;
  const existing = inFlight.get(key);
  if (existing) {
    latestTokens.set(key, tokens);
    rerunRequested.add(key);
    if (options.onLanded) {
      existing.landedListeners.add(options.onLanded);
      if (existing.landed) options.onLanded();
    }
    return existing.pass;
  }
  const landedListeners = new Set<() => void>();
  if (options.onLanded) landedListeners.add(options.onLanded);
  const notifyLanded = (): void => {
    drain.landed = true;
    for (const listener of landedListeners) listener();
  };
  // Drains with different keys can touch the same rows (a multi-account drain
  // covers every single-user one). Submit advances whatever stage the server
  // is on, so two drains sending one row would move the chapter twice (#854).
  // Run every drain one at a time behind a single lock.
  const run = () =>
    runDrainPasses(key, tokens, { ...options, onLanded: notifyLanded });
  const pass = (drainLock ? drainLock.then(run) : run()).finally(() => {
    rerunRequested.delete(key);
    latestTokens.delete(key);
    inFlight.delete(key);
    if (drainLock === settled) drainLock = null;
  });
  const settled = pass.catch(() => undefined);
  drainLock = settled;
  // Assigned before any row can land: a drain first awaits its queue read.
  const drain: InFlightDrain = { pass, landedListeners, landed: false };
  inFlight.set(key, drain);
  return pass;
}

async function runDrainPasses(
  key: string,
  tokens: ReadonlyMap<number, string | undefined>,
  options: DrainOptions,
): Promise<SyncPendingStageAdvancesResult> {
  let total = await drainStageAdvances(tokens, options);
  while (rerunRequested.delete(key)) {
    const next = await drainStageAdvances(
      latestTokens.get(key) ?? tokens,
      options,
    );
    const failedOwners = distinct([
      ...(total.failedOwners ?? []),
      ...(next.failedOwners ?? []),
    ]);
    total = {
      // Rows still blocked or waiting after the last pass, not a running sum.
      ...next,
      synced: total.synced + next.synced,
      dropped: total.dropped + next.dropped,
      failed: total.failed + next.failed,
      ...(failedOwners.length > 0 ? { failedOwners } : {}),
    };
  }
  return total;
}

async function drainStageAdvances(
  tokens: ReadonlyMap<number, string | undefined>,
  options: DrainOptions,
): Promise<SyncPendingStageAdvancesResult> {
  const pending = await getPendingStageAdvances();
  let synced = 0;
  let dropped = 0;
  let failed = 0;
  let blocked = 0;
  // Chapters whose earlier row was tried and left pending, and why.
  const holds = new Map<number, { userId: number; ownTakes: boolean }>();
  // Chapters with an earlier queued stage change this drain cannot send (another
  // account's, or one whose session expired). A later row on the same chapter
  // waits for it: sending it first would find the server a stage behind and
  // the keep-lower rule would silently drop it (#854 / #847).
  const blockedAssignmentIds = new Set<number>();
  const signInRequiredOwners = new Set<number>();
  const unsentOwners = new Set<number>();

  for (const row of pending) {
    const token = tokens.get(row.userId);
    if (!tokens.has(row.userId) || signInRequiredOwners.has(row.userId)) {
      // That account's own rows wait for it to sign in (the Sync page says
      // so); only other accounts' rows held behind them count as `blocked`.
      unsentOwners.add(row.userId);
      blockedAssignmentIds.add(row.chapterAssignmentId);
      continue;
    }
    if (blockedAssignmentIds.has(row.chapterAssignmentId)) {
      log.info('Holding stage advance behind an earlier one on this device', {
        chapterAssignmentId: row.chapterAssignmentId,
        userId: row.userId,
      });
      blocked += 1;
      continue;
    }
    const hold = holds.get(row.chapterAssignmentId);
    if (hold) {
      if (hold.userId !== row.userId) blocked += 1;
      continue;
    }

    const holdRest = (ownTakes = false): void => {
      // Later chained rows (same assignment, later from/to) stay pending.
      holds.set(row.chapterAssignmentId, { userId: row.userId, ownTakes });
    };

    try {
      let serverStatus: string | undefined;
      try {
        const assignment = await FluentAPI.getChapterAssignment(
          row.chapterAssignmentId,
          token,
        );
        serverStatus = readServerStatus(assignment);
      } catch (error) {
        if (isAuthError(error)) throw error;
        log.warn('Leaving stage advance pending: GET assignment failed', {
          chapterAssignmentId: row.chapterAssignmentId,
          error: errorMessage(error),
        });
        failed += 1;
        holdRest();
        continue;
      }

      const fromStatus = normalizeStatus(row.fromStatus);
      const toStatus = normalizeStatus(row.toStatus);

      if (serverStatus === undefined) {
        log.warn('Leaving stage advance pending: server status missing', {
          chapterAssignmentId: row.chapterAssignmentId,
          fromStatus,
          toStatus,
        });
        failed += 1;
        holdRest();
        continue;
      }

      if (serverStatus === toStatus) {
        try {
          await deleteStageAdvanceQueueEntry(row.id);
          dropped += 1;
        } catch (error) {
          log.warn('Stage advance row delete failed; leaving pending', {
            chapterAssignmentId: row.chapterAssignmentId,
            error: errorMessage(error),
          });
          failed += 1;
          holdRest();
        }
        continue;
      }

      if (isStageAhead(serverStatus, toStatus)) {
        try {
          await dropResolved(row, serverStatus);
          dropped += 1;
        } catch (error) {
          if (isAuthError(error)) throw error;
          log.warn('Stage advance keep-higher drop failed; leaving pending', {
            chapterAssignmentId: row.chapterAssignmentId,
            error: errorMessage(error),
          });
          failed += 1;
          holdRest();
        }
        continue;
      }

      if (serverStatus !== fromStatus) {
        // Server behind `from`: keep-lower and drop.
        if (isStageAhead(fromStatus, serverStatus)) {
          try {
            log.info('Server is behind the queued from-status; keeping lower', {
              chapterAssignmentId: row.chapterAssignmentId,
              fromStatus,
              toStatus,
              serverStatus,
            });
            await dropResolved(row, serverStatus);
            dropped += 1;
          } catch (error) {
            if (isAuthError(error)) throw error;
            log.warn('Stage advance keep-lower drop failed; leaving pending', {
              chapterAssignmentId: row.chapterAssignmentId,
              error: errorMessage(error),
            });
            failed += 1;
            holdRest();
          }
          continue;
        }
        // Unknown/unexpected status: leave pending so a later GET can still
        // PATCH (#257 / review).
        if (
          getWorkflowStage(serverStatus) === null ||
          getWorkflowStage(fromStatus) === null
        ) {
          log.warn('Leaving stage advance pending: unrecognized stage', {
            chapterAssignmentId: row.chapterAssignmentId,
            fromStatus,
            toStatus,
            serverStatus,
          });
          failed += 1;
          holdRest();
          continue;
        }
        // Otherwise the server moved forward from `from` but is still short of
        // `to` (e.g. a new chapter queued not_started → peer_check; claim and
        // takes upload moved it to draft). Continue to the PATCH from there.
      }

      // Only this row's own account's takes and deletes, recorded before it
      // was queued, hold it. Holding on every account's takes, or on this
      // account's later takes, could deadlock with takes that wait on another
      // account's later stage advance (#854): the order is the order the
      // work happened.
      if (
        await assignmentHasPendingUploads(
          row.chapterAssignmentId,
          row.userId,
          row.createdAt,
        )
      ) {
        log.info('Holding stage advance until chapter uploads finish', {
          chapterAssignmentId: row.chapterAssignmentId,
          userId: row.userId,
        });
        holdRest(true);
        continue;
      }

      let patched: Awaited<
        ReturnType<typeof FluentAPI.submitChapterAssignment>
      >;
      try {
        patched = await FluentAPI.submitChapterAssignment(
          row.chapterAssignmentId,
          token,
        );
      } catch (error) {
        if (isAuthError(error)) throw error;
        if (isApiError(error) && error.status === 400) {
          try {
            const again = await FluentAPI.getChapterAssignment(
              row.chapterAssignmentId,
              token,
            );
            const after = readServerStatus(again);
            if (
              after !== undefined &&
              (after === toStatus || isStageAhead(after, toStatus))
            ) {
              await dropResolved(row, after);
              dropped += 1;
              continue;
            }
          } catch (followUp) {
            if (isAuthError(followUp)) throw followUp;
          }
        }
        log.warn('Stage advance PATCH failed; leaving pending', {
          chapterAssignmentId: row.chapterAssignmentId,
          fromStatus,
          toStatus,
          serverStatus,
          status: isApiError(error) ? error.status : undefined,
        });
        failed += 1;
        holdRest();
        continue;
      }

      // One PATCH may advance only a single stage. If the response shows a known
      // stage still below the target, keep the row so the next pass PATCHes again
      // instead of deleting it and letting a pull revert the local advance.
      const patchedStatus =
        patched !== null && typeof patched === 'object'
          ? readServerStatus(patched as ApiChapterAssignment)
          : undefined;
      if (
        patchedStatus !== undefined &&
        isStageAhead(toStatus, patchedStatus)
      ) {
        log.warn(
          'Stage advance PATCH landed below the target; leaving pending',
          {
            chapterAssignmentId: row.chapterAssignmentId,
            fromStatus,
            toStatus,
            patchedStatus,
          },
        );
        failed += 1;
        holdRest();
        continue;
      }

      try {
        await deleteStageAdvanceQueueEntry(row.id);
        synced += 1;
      } catch (error) {
        log.warn('Stage advance row delete failed; leaving pending', {
          chapterAssignmentId: row.chapterAssignmentId,
          error: errorMessage(error),
        });
        failed += 1;
        holdRest();
      }
    } catch (error) {
      // Multi-account drains absorb one owner's 401 so the other accounts
      // still drain; that owner's rows (and later rows on the same chapter)
      // stay pending until it signs in again (#854).
      if (!isAuthError(error) || !options.onOwnerAuthFailure?.(row.userId)) {
        throw error;
      }
      signInRequiredOwners.add(row.userId);
      unsentOwners.add(row.userId);
      blockedAssignmentIds.add(row.chapterAssignmentId);
    } finally {
      // Before a rethrown 401 discards the counts (#854).
      if (synced + dropped > 0) options.onLanded?.();
    }
  }

  const result = { synced, dropped, failed, blocked };
  // A single-user drain's caller already knows whose rows these are.
  if (!options.onOwnerAuthFailure) return result;
  const holders = [...holds.values()];
  const failedOwners = distinct(
    holders.filter(hold => !hold.ownTakes).map(hold => hold.userId),
  );
  const ownTakesOwners = distinct(
    holders.filter(hold => hold.ownTakes).map(hold => hold.userId),
  );
  return {
    ...result,
    ...(failedOwners.length > 0 ? { failedOwners } : {}),
    ...(ownTakesOwners.length > 0 ? { ownTakesOwners } : {}),
    ...(unsentOwners.size > 0 ? { unsentOwners: [...unsentOwners] } : {}),
  };
}
