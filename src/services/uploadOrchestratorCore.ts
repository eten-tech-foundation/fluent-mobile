import type { PendingUploadChapter } from '../db/queries';
import { logger } from '../utils/logger';
import {
  isChapterUploadDeferredError,
  otherRetryOwnersOf,
  UploadWorkFailedError,
} from '../utils/chapterDeferredError';
import {
  isUploadNetworkInterruptedError,
  UploadNetworkInterruptedError,
} from '../utils/networkError';
import { transportAllowsTransfer } from '../utils/transportPolicy';
import type { UploadSessionEvent, UploadTakeProgress } from './syncEvents';
import { isAuthError } from './authError';

const log = logger.create('UploadOrchestrator');

export const PAUSE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Failed-session retries use #150's existing silent-retry default: three
 * attempts, delay `attempt * 500` ms (same as recording upload and metadata
 * sync). Longer escalation stays out of scope. Each `RetryOwner` has its own
 * three attempts (#854).
 */
export const SESSION_RETRY_MAX_ATTEMPTS = 3;

/**
 * Whose retry budget a failure uses: another account's id, or `active` for the
 * signed-in account and for failures that belong to no single account.
 */
export type RetryOwner = 'active' | number;

export function sessionRetryDelayMs(attempt: number): number {
  return attempt * 500;
}

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
}

export type UploadPhase =
  | 'idle'
  | 'syncing'
  | 'paused'
  | 'waiting_wifi'
  | 'offline';

/** Per-take progress inside one chapter pass (#886). */
export type TakeProgressListener = (progress: {
  completedTakes: number;
  failedTakes: number;
  totalTakes: number;
}) => void;

export type ChapterUploadWorker = {
  uploadChapter: (
    chapter: PendingUploadChapter,
    signal: AbortSignal,
    onTakeProgress?: TakeProgressListener,
  ) => Promise<void>;
  /**
   * Drain queued server take deletes (all owners) **once per session**, after
   * the claim push and before the first chapter, instead of re-scanning the
   * whole queue before every chapter (#886). Resolves with the number of
   * rows **the active account is shown as pending** that are left after a
   * terminal failure — the session still uploads every chapter, then ends
   * without `complete` so the bounded retry re-drains. Other owners' stuck
   * rows are logged and stay queued without blocking this user's session.
   * Throws on abort, network interruption and auth failure like `uploadChapter`.
   * `deferred`: rows left queued because their account must sign in again;
   * the session does not report `complete` while any remain (#854).
   * `deferredForActiveUser`: the subset owned by the active account. Only
   * these use the retry budget.
   */
  drainPendingDeletions?: (signal: AbortSignal) => Promise<{
    failed: number;
    deferred?: number;
    deferredForActiveUser?: number;
    /** Other accounts whose failed delete a retry may land. */
    retryOtherOwners?: readonly number[];
  }>;
};

/**
 * What one stage-advance push did, for the session's next round (#854).
 *
 * `retryOwners` and `waitsForAccountToAct` together explain every advance the
 * push left behind. Work held behind an advance therefore never needs a retry
 * of its own: the account at the front of the queue is retried or has to act.
 * Held work with neither set is unexplained and retried by the session.
 */
export type StagePushOutcome = {
  /** At least one queued stage advance landed (or resolved) on the server. */
  progressed: boolean;
  /** Rows left pending behind another account's earlier stage change. */
  blocked: number;
  /** Accounts whose advance failed, or was not tried, and may go on a retry. */
  retryOwners?: readonly RetryOwner[];
  /**
   * An advance is left that no retry can send: its account must sign in, or
   * its own earlier takes (refused, held, or retried in their own right) must
   * go first.
   */
  waitsForAccountToAct?: true;
  /**
   * The link dropped during the push. The session pauses for connectivity, and
   * whatever landed first (`progressed`) is still reported later.
   */
  interrupted?: true;
};

/**
 * Rounds of takes → stage advances in one session. Each extra round runs only
 * after a stage advance landed, which releases takes recorded after it by
 * another account (#854); the cap is a guard, not an expected limit.
 */
export const MAX_SESSION_ROUNDS = 10;

export class StageAdvancesBlockedError extends Error {
  constructor(blocked: number) {
    super(`Stage-advance drain left ${blocked} row(s) waiting on this device`);
    this.name = 'StageAdvancesBlockedError';
  }
}

export type UploadOrchestratorDeps = {
  subscribeToConnectivity: (
    onChange: (
      isOnline: boolean,
      isWifi: boolean,
      isCellular?: boolean,
      connectionType?: string,
    ) => void,
  ) => () => void;
  getUploadOverCellular: () => boolean;
  subscribeToUploadOverCellular: (
    listener: (value: boolean) => void,
  ) => () => void;
  /** `onError` runs when the read failed and the empty list is not an answer. */
  getPendingUploadChapters: (
    onError?: () => void,
  ) => Promise<PendingUploadChapter[]>;
  getPausedUntilMs: () => number | null;
  setPausedUntilMs: (ms: number | null) => void;
  now: () => number;
  pauseWindowMs: number;
  worker: ChapterUploadWorker | null;
  emit: (event: UploadSessionEvent) => void;
  /**
   * Fresh reachability for Sync Now / runSession (avoids stale cache vs Sync UI).
   * `allowRecent` lets the session started by an online publish reuse that
   * just-completed `/health` success instead of probing again.
   */
  getSessionTransportSnapshot?: (options?: {
    allowRecent: boolean;
  }) => Promise<{
    isOnline: boolean;
    isWifi: boolean;
    connectionType: string;
  }>;
  /**
   * Pause-window expiry and failed-session retry.
   * Defaults to setTimeout; tests inject a manual scheduler.
   */
  schedule?: (callback: () => void, delayMs: number) => () => void;
  /**
   * Push offline chapter claims before uploading takes (#611).
   * Soft-fail / auth behavior is owned by the injected implementation.
   * `signal` aborts with the session: no further account's claims start
   * after a cancel or pause (#854). `onLanded` is called as each claim outcome
   * is saved, so it counts even if the push then fails or is aborted.
   */
  pushPendingClaimsBeforeUpload?: (
    signal?: AbortSignal,
    onLanded?: () => void,
  ) => Promise<void>;
  /**
   * Push queued stage advances after takes finish (#257). Peer Check PATCH
   * before verse-audio upload 404s ("Verse audio recording not found").
   * A rejection fails the session: no `complete`, and the bounded retry
   * re-drains the stage-only remainder. Rows that failed are reported in the
   * outcome instead, next to what landed. The outcome also lets the session
   * upload takes another account's stage advance was holding back (#854);
   * `void` means nothing to report. `onLanded` is called when a row lands, so
   * it counts even if the push then rejects.
   */
  pushPendingStageAdvancesAfterUpload?: (
    onLanded?: () => void,
  ) => Promise<StagePushOutcome | void>;
  /**
   * True when the active user has a pending stage-advance row. Reconnect with
   * no takes still drains those rows (#257 Sync on Reconnect).
   */
  hasPendingStageAdvances?: () => Promise<boolean>;
  /**
   * Replace cached project membership with the server's current answer before
   * any held-recording reconciliation (#848). Cache-only reconciliation cannot
   * see a removal that happened while the device was offline, so this must run
   * first. A rejection means membership is unconfirmed: the session defers and
   * retries instead of uploading against a stale cache.
   */
  refreshMembershipBeforeUpload?: () => Promise<void>;
  /**
   * Return held takes to the queue when project membership is back (#855).
   * Runs before the pending-chapter read: held rows are excluded from that
   * read, so releasing them afterwards would leave them stuck on the device.
   * Resolves with the number of held rows still left on a terminal failure —
   * the session must not proceed past the failure, so the bounded retry
   * re-evaluates without deleting those takes.
   */
  reconcileHeldBeforeUpload?: () => Promise<{ held: number; released: number }>;
  /**
   * True when a take exists whose state project membership can change
   * (pending, failed, uploading or held). The membership request and the held
   * reconcile are skipped when it resolves false: with nothing on the device
   * there is nothing for them to affect, and an empty queue must not cost a
   * network request. A rejection is treated as true (fail toward checking).
   */
  hasRecordingsAffectedByMembership?: () => Promise<boolean>;
  /**
   * True when the active user has a queued offline chapter claim. A reconnect
   * with no takes and no stage rows still runs a session so the claim is
   * pushed instead of waiting for the next metadata trigger (#886).
   */
  hasPendingClaims?: () => Promise<boolean>;
  /**
   * The active user and the database's write count, or null when unreadable
   * (#886). While it equals the mark taken before an automatic check that
   * cleanly found nothing queued, no row has been written since, so the
   * queue is still empty.
   */
  getQueueWriteMark?: () => Promise<object | null>;
  sameQueueWriteMark?: (a: object, b: object) => boolean;
};

export type UploadOrchestratorSnapshot = {
  phase: UploadPhase;
  completedChapters: number;
  totalChapters: number;
  pausedUntilMs: number | null;
  /** Take progress for the chapter uploading right now, else null (#886). */
  currentChapter: UploadTakeProgress | null;
  /** Why automatic uploads are not starting, when they are held (#886). */
  holdReason: 'drafting' | null;
};

export type UploadOrchestrator = {
  start: () => void;
  stop: () => void;
  pause: () => Promise<void>;
  cancel: () => Promise<void>;
  syncNow: () => Promise<void>;
  /** A take was saved (or other pending work appeared) while the app is open. */
  notifyPendingWork: () => void;
  /**
   * While held, automatic uploads do not start. An in-flight session is left
   * running. Explicit syncNow still runs.
   */
  setDraftingHold: (held: boolean) => Promise<void>;
  getSnapshot: () => UploadOrchestratorSnapshot;
};

/** Pure upload session orchestrator (injectable deps for unit tests). */
export function createUploadOrchestrator(
  deps: UploadOrchestratorDeps,
  options?: { initialDraftingHold?: boolean },
): UploadOrchestrator {
  let phase: UploadPhase = 'idle';
  let completedChapters = 0;
  let totalChapters = 0;
  let currentChapter: UploadTakeProgress | null = null;
  /** Chapters that belong to the current pause/resume session (`bookId:chapterNumber`). */
  let sessionKeys = new Set<string>();
  let isOnline = false;
  let isWifi = false;
  let connectionType = '';
  let started = false;
  // Invalidate preflight work across stop/start, before an AbortController exists.
  let lifecycleVersion = 0;
  let unsubConnectivity: (() => void) | null = null;
  let unsubPrefs: (() => void) | null = null;
  let sessionAbort: AbortController | null = null;
  let sessionPromise: Promise<void> | null = null;
  /** After cancel, suppress auto-start until the next reachability→online edge. */
  let suppressAutoUntilOnlineEdge = false;
  /**
   * Drafting screen is focused and the app is in the foreground. Automatic
   * uploads wait until the hold lifts.
   */
  let draftingHold = Boolean(options?.initialDraftingHold);
  let holdChain: Promise<void> = Promise.resolve();
  let wasOnline = false;
  /**
   * Reachability was just published online. Only the next automatic session
   * may reuse that result; retries, interrupt rechecks and Sync Now probe.
   */
  let onlineJustConfirmed = false;
  let evaluateChain: Promise<void> = Promise.resolve();
  const schedule = deps.schedule ?? defaultSchedule;
  let pauseTimerCancel: (() => void) | null = null;
  let retryTimerCancel: (() => void) | null = null;
  /** Failed sessions in a row, per account whose work failed (#854). */
  const retryFailures = new Map<RetryOwner, number>();
  /**
   * Work landed that no `complete` or `idle` event has told Home about yet.
   * Outlives a session cut off by a network drop, pause or cancel: the next
   * session that ends reports it (#854).
   */
  let landedUnreported = false;
  /** True from the moment a session begins until it fully unwinds. */
  let sessionOpen = false;
  /** Take saved (or similar) while a session was in flight. */
  let rerunAfterSession = false;
  /**
   * Write mark from before the last automatic check that cleanly found
   * nothing queued. Dropped by new work, a nonempty or failed read, and stop.
   */
  let confirmedEmpty: { mark: object; version: number } | null = null;
  let pendingWorkNotices = 0;

  const clearPauseTimer = (): void => {
    pauseTimerCancel?.();
    pauseTimerCancel = null;
  };

  const clearRetryTimer = (): void => {
    retryTimerCancel?.();
    retryTimerCancel = null;
  };

  /** Terminal event for a session that did not `complete`. */
  const emitIdle = (): void => {
    deps.emit(
      landedUnreported
        ? { type: 'idle', contentChanged: true }
        : { type: 'idle' },
    );
    landedUnreported = false;
  };

  const snapshot = (): UploadOrchestratorSnapshot => ({
    phase,
    completedChapters,
    totalChapters,
    pausedUntilMs: deps.getPausedUntilMs(),
    currentChapter,
    holdReason: draftingHold ? 'drafting' : null,
  });

  const isUserPaused = (): boolean => {
    const until = deps.getPausedUntilMs();
    return until !== null && deps.now() < until;
  };

  const chapterKey = (chapter: PendingUploadChapter): string =>
    `${chapter.bookId}:${chapter.chapterNumber}`;

  const clearSessionCounts = (): void => {
    completedChapters = 0;
    totalChapters = 0;
    currentChapter = null;
    sessionKeys = new Set();
  };

  /**
   * Fold the latest pending set into the frozen session. Completed is how many
   * session keys are no longer pending, and it never drops below the last
   * value. New pending keys join the session so Y can grow without resetting
   * X to 0 (#600).
   */
  const applyPendingChapters = (pending: PendingUploadChapter[]): void => {
    const pendingKeys = new Set(pending.map(chapterKey));
    for (const key of pendingKeys) {
      sessionKeys.add(key);
    }
    let finished = 0;
    for (const key of sessionKeys) {
      if (!pendingKeys.has(key)) {
        finished += 1;
      }
    }
    completedChapters = Math.max(completedChapters, finished);
    totalChapters = sessionKeys.size;
  };

  const abortActiveSession = async (): Promise<void> => {
    const abort = sessionAbort;
    const promise = sessionPromise;
    abort?.abort();
    if (promise) {
      try {
        await promise;
      } catch {
        // aborted / failed sessions are expected
      }
    }
    // A stopped lifecycle may already have been replaced while this unwinds.
    if (sessionAbort === abort) sessionAbort = null;
    if (sessionPromise === promise) sessionPromise = null;
  };

  const applyFreshTransportSnapshot = async (
    allowRecent = false,
  ): Promise<void> => {
    if (!deps.getSessionTransportSnapshot) {
      return;
    }

    const version = lifecycleVersion;
    const snapshot = await deps.getSessionTransportSnapshot({ allowRecent });
    if (!started || version !== lifecycleVersion) return;
    isOnline = snapshot.isOnline;
    isWifi = snapshot.isWifi;
    connectionType = snapshot.connectionType;

    if (snapshot.isOnline) {
      wasOnline = true;
    }
  };

  function armPauseTimer(): void {
    clearPauseTimer();
    const until = deps.getPausedUntilMs();
    if (until === null) {
      return;
    }
    const delay = until - deps.now();
    if (delay <= 0) {
      deps.setPausedUntilMs(null);
      evaluateAuto();
      return;
    }
    pauseTimerCancel = schedule(() => {
      pauseTimerCancel = null;
      deps.setPausedUntilMs(null);
      evaluateAuto();
    }, delay);
  }

  /** Count one more failed session for each account whose work failed. */
  function chargeRetryBudgets(owners: Iterable<RetryOwner>): void {
    for (const owner of owners) {
      retryFailures.set(owner, (retryFailures.get(owner) ?? 0) + 1);
    }
  }

  /**
   * A session that gave every account its turn restores the budget of each
   * one with nothing left to retry.
   */
  function restoreRetryBudgetsExcept(failed: ReadonlySet<RetryOwner>): void {
    for (const owner of [...retryFailures.keys()]) {
      if (!failed.has(owner)) retryFailures.delete(owner);
    }
  }

  /**
   * One timer serves every account that failed: it follows the soonest due
   * among those with attempts left, so an account that spent its budget
   * neither blocks nor extends another's (#854).
   */
  function scheduleSessionRetry(owners: readonly RetryOwner[]): boolean {
    clearRetryTimer();
    const attempts = owners
      .map(owner => retryFailures.get(owner) ?? 0)
      .filter(count => count < SESSION_RETRY_MAX_ATTEMPTS);
    if (attempts.length === 0) {
      log.info('Upload session retry budget exhausted', { owners });
      return false;
    }
    const attempt = Math.min(...attempts);
    const delayMs = sessionRetryDelayMs(attempt);
    log.info('Scheduling upload session retry', { owners, attempt, delayMs });
    retryTimerCancel = schedule(() => {
      retryTimerCancel = null;
      evaluateAuto();
    }, delayMs);
    return true;
  }

  /**
   * After a thrown transport interrupt there may be no NetInfo edge. Match
   * connectivity pause cleanup, then re-probe via session transport snapshot
   * after a nonzero delay (never 0ms) before evaluateAuto (#600).
   */
  function scheduleTransportRecheckAfterInterrupt(): void {
    clearRetryTimer();
    const delayMs = sessionRetryDelayMs(1);
    log.info('Scheduling upload transport recheck after network interrupt', {
      delayMs,
    });
    retryTimerCancel = schedule(() => {
      retryTimerCancel = null;
      void (async () => {
        await applyFreshTransportSnapshot();
        evaluateAuto();
      })();
    }, delayMs);
  }

  const readPendingWork = (onError?: () => void) =>
    Promise.all([
      deps.getPendingUploadChapters(onError),
      deps.hasPendingStageAdvances
        ? deps.hasPendingStageAdvances()
        : Promise.resolve(false),
      deps.hasPendingClaims ? deps.hasPendingClaims() : Promise.resolve(false),
    ]);

  const runSession = async (reason: 'auto' | 'sync_now'): Promise<void> => {
    if (!started) return;
    const version = lifecycleVersion;
    if (sessionPromise || sessionOpen) {
      rerunAfterSession = true;
      return;
    }
    sessionOpen = true;
    // Object so the async work closure can publish the outcome. A bare `let`
    // is narrowed to its initializer at `finally`, which hides the assignment.
    // `retryOwners`: accounts whose work failed; empty asks for no retry.
    const sessionResult: { retryOwners: RetryOwner[] } = { retryOwners: [] };
    const markLanded = (): void => {
      if (version === lifecycleVersion) landedUnreported = true;
    };
    let heldRecordingsChecked = false;
    let membershipChecked = false;
    /**
     * The membership refresh or held reconcile failed this session. Only the
     * take uploads that need it are deferred; claims, deletes and stage
     * advances still run, and the session fails at the end so the bounded
     * retry checks membership again (#855).
     */
    let membershipError: unknown = null;
    const shouldAbortPreflight = (): boolean =>
      !started ||
      version !== lifecycleVersion ||
      isUserPaused() ||
      suppressAutoUntilOnlineEdge ||
      (reason === 'auto' && draftingHold);
    const checkMembershipTransportGate = (): boolean => {
      const membershipGate = transportAllowsTransfer({
        isOnline,
        isWifi,
        connectionType,
        uploadOverCellular: deps.getUploadOverCellular(),
      });
      if (membershipGate !== 'ok') {
        const enteredWaitingWifi =
          membershipGate === 'waiting_wifi' && phase !== 'waiting_wifi';
        phase = membershipGate;
        if (enteredWaitingWifi) deps.emit({ type: 'waiting_wifi' });
        return true;
      }
      return false;
    };
    const reconcileHeld = async (): Promise<boolean> => {
      // No take for membership to affect: no request, no reconcile.
      if (!heldRecordingsChecked && deps.hasRecordingsAffectedByMembership) {
        const affected = await deps
          .hasRecordingsAffectedByMembership()
          .catch(() => true);
        if (shouldAbortPreflight()) return true;
        if (!affected) return false;
      } else if (shouldAbortPreflight()) {
        return true;
      }
      // The database lookup yielded; connectivity or the cellular preference
      // may have changed before this session's first membership request.
      if (checkMembershipTransportGate()) return true;
      // Membership first, once per session: reconciliation can only compare
      // against cached `user_projects`, so a removal that happened offline is
      // invisible until the server answers (#848).
      if (!membershipChecked) {
        membershipChecked = true;
        if (deps.refreshMembershipBeforeUpload) {
          try {
            await deps.refreshMembershipBeforeUpload();
          } catch (error) {
            if (shouldAbortPreflight()) return true;
            if (checkMembershipTransportGate()) return true;
            log.warn('Project membership refresh failed; deferring takes', {
              error,
            });
            // Nothing is uploaded against a cache we could not verify, and
            // there is nothing fresh to reconcile against. Takes wait; claims,
            // deletes and stage advances still run.
            membershipError = error;
            heldRecordingsChecked = true;
            return false;
          }
          if (shouldAbortPreflight()) return true;
          if (checkMembershipTransportGate()) return true;
        }
      }
      if (!deps.reconcileHeldBeforeUpload) return false;
      heldRecordingsChecked = true;
      try {
        const outcome = await deps.reconcileHeldBeforeUpload();
        if (shouldAbortPreflight()) return true;
        if (checkMembershipTransportGate()) return true;
        if (outcome.held > 0) {
          // Takes newly held are excluded from the pending query, so pending
          // work in other projects/chapters can still run this session (#855).
          log.info('Held recordings present; continuing with pending work', {
            reconcileHeld: outcome.held,
          });
        }
      } catch (error) {
        if (shouldAbortPreflight()) return true;
        if (checkMembershipTransportGate()) return true;
        log.warn(
          'Held-recording membership reconcile failed; deferring takes',
          {
            error,
          },
        );
        membershipError = error;
      }
      return false;
    };
    /** An early exit with membership unconfirmed still asks for a retry. */
    const retryIfMembershipFailed = (): void => {
      if (membershipError === null) return;
      chargeRetryBudgets(['active']);
      sessionResult.retryOwners = ['active'];
    };

    try {
      if (!deps.worker) {
        log.info('No chapter upload worker registered; skipping session', {
          reason,
        });
        phase = isUserPaused() ? 'paused' : 'idle';
        emitIdle();
        return;
      }

      const allowRecent = reason === 'auto' && onlineJustConfirmed;
      onlineJustConfirmed = false;
      if (
        reason === 'auto' &&
        !isUserPaused() &&
        !suppressAutoUntilOnlineEdge &&
        !draftingHold
      ) {
        // Held takes are excluded from the pending query. Reconcile them
        // before the empty-queue shortcut so restored membership can requeue
        // them for this same automatic session. `evaluateAuto` has already
        // checked the transport gate, and `reconcileHeld` makes no request
        // when no take exists for membership to affect.
        if (await reconcileHeld()) return;
        // Nothing queued means nothing for `/health` to gate. A clean empty
        // answer holds while no row is written and no work is announced.
        // Work that is queued is re-read after the probe below, as before.
        const notices = pendingWorkNotices;
        const mark = deps.getQueueWriteMark
          ? await deps.getQueueWriteMark().catch(() => null)
          : null;
        if (!started || version !== lifecycleVersion) return;
        const known = confirmedEmpty;
        confirmedEmpty = null;
        let nothingQueued =
          mark !== null &&
          known !== null &&
          known.version === version &&
          notices === pendingWorkNotices &&
          deps.sameQueueWriteMark?.(known.mark, mark) === true;
        let cleanRead = nothingQueued;
        if (!nothingQueued) {
          let readFailed = false;
          const [queued, hasStageWork, hasClaimWork] = await readPendingWork(
            () => {
              readFailed = true;
            },
          );
          if (!started || version !== lifecycleVersion) return;
          nothingQueued = queued.length === 0 && !hasStageWork && !hasClaimWork;
          cleanRead = !readFailed;
        }
        if (
          nothingQueued &&
          !isUserPaused() &&
          !suppressAutoUntilOnlineEdge &&
          !draftingHold
        ) {
          if (mark && cleanRead && notices === pendingWorkNotices) {
            confirmedEmpty = { mark, version };
          }
          phase = 'idle';
          clearSessionCounts();
          emitIdle();
          retryIfMembershipFailed();
          return;
        }
      }
      await applyFreshTransportSnapshot(allowRecent);
      if (!started || version !== lifecycleVersion) return;

      const uploadOverCellular = deps.getUploadOverCellular();
      const gate = transportAllowsTransfer({
        isOnline,
        isWifi,
        connectionType,
        uploadOverCellular,
      });
      if (gate === 'offline') {
        phase = 'offline';
        return;
      }
      if (gate === 'waiting_wifi') {
        phase = 'waiting_wifi';
        deps.emit({ type: 'waiting_wifi' });
        return;
      }
      if (reason === 'auto' && isUserPaused()) {
        phase = 'paused';
        deps.emit({ type: 'paused', reason: 'user' });
        armPauseTimer();
        return;
      }
      if (reason === 'auto' && suppressAutoUntilOnlineEdge) {
        return;
      }
      if (reason === 'auto' && draftingHold) {
        return;
      }

      // #848 / #855: refresh membership from the server, then reconcile held
      // rows against it, before evaluating uploads. `reconcileHeld` runs the
      // refresh once per session and returns true when the session itself is
      // no longer wanted or the transport gate closed. A membership failure
      // defers takes only: claims, deletes and stage advances still run, and
      // the session fails at the end so the bounded retry checks again.
      if (!heldRecordingsChecked && (await reconcileHeld())) return;
      if (!started || version !== lifecycleVersion) return;

      const [chapters, hasStageWork, hasClaimWork] = await readPendingWork();
      if (!started || version !== lifecycleVersion) return;
      // Controls and connectivity may change while the queue read is pending,
      // before there is an AbortController for pause/cancel/offline to abort.
      if (isUserPaused()) {
        phase = 'paused';
        armPauseTimer();
        return;
      }
      if (suppressAutoUntilOnlineEdge) {
        return;
      }
      if (reason === 'auto' && draftingHold) {
        return;
      }
      const currentGate = transportAllowsTransfer({
        isOnline,
        isWifi,
        connectionType,
        uploadOverCellular: deps.getUploadOverCellular(),
      });
      if (currentGate !== 'ok') {
        const enteredWaitingWifi =
          currentGate === 'waiting_wifi' && phase !== 'waiting_wifi';
        phase = currentGate;
        if (enteredWaitingWifi) {
          deps.emit({ type: 'waiting_wifi' });
        }
        return;
      }
      const stageOnly = chapters.length === 0;
      if (stageOnly && !hasStageWork && !hasClaimWork) {
        phase = 'idle';
        clearSessionCounts();
        emitIdle();
        retryIfMembershipFailed();
        return;
      }

      const abort = new AbortController();
      sessionAbort = abort;
      // Pause/Resume continues the same chapter keys. Counting `pending.length`
      // treats a failed chapter that stayed queued, or a chapter recorded during
      // the pause, as a smaller X (#600). Connectivity abort sets phase to
      // `offline` while keeping sessionKeys — resume that too so progress is
      // not reset to zero (#600). Lock syncing before the claim push so Cancel
      // cannot start a second session (#611).
      if (stageOnly) {
        // No take progress to show; Home re-reads on `complete` after the
        // drain so finished work leaves the lists (#257).
        // Claim-only reconnects take the same path (#886).
        phase = 'syncing';
        log.info('Upload session draining queued claims / stage advances', {
          reason,
          hasStageWork,
          hasClaimWork,
        });
      } else {
        const resumePausedSession =
          (phase === 'paused' || phase === 'offline') && sessionKeys.size > 0;
        if (resumePausedSession) {
          applyPendingChapters(chapters);
          phase = 'syncing';
          deps.emit({
            type: 'progress',
            completedChapters,
            totalChapters,
          });
          log.info('Upload session resumed', {
            reason,
            completedChapters,
            totalChapters,
          });
        } else {
          sessionKeys = new Set();
          completedChapters = 0;
          applyPendingChapters(chapters);
          phase = 'syncing';
          deps.emit({ type: 'start', totalChapters });
          log.info('Upload session started', {
            reason,
            totalChapters,
          });
        }
      }

      const work = (async () => {
        const raceAbort = <T>(task: Promise<T>): Promise<T> =>
          Promise.race([
            task,
            new Promise<never>((_, reject) => {
              if (abort.signal.aborted) {
                reject(new Error('aborted'));
                return;
              }
              abort.signal.addEventListener(
                'abort',
                () => {
                  reject(new Error('aborted'));
                },
                { once: true },
              );
            }),
          ]);

        // Work is left that only another account can unblock. It keeps the
        // session from `complete` but never uses a retry budget (#854).
        let otherAccountBlocked = false;
        // Other accounts whose own work failed in the latest round. They keep
        // the session from `complete` and are retried on their own budgets.
        let otherRetryOwners = new Set<number>();
        // Every account had its turn, so one with nothing left to retry gets
        // its budget back.
        let everyAccountTried = false;
        try {
          // Claims must land before takes — reconnect auto-upload and Sync Now
          // otherwise race the full sync's claim step (~30s of master data) (#611).
          // Race abort so Cancel/pause do not hang on the claim round-trip.
          // A drain-only session must not `complete` over a claim that is
          // still queued; remember the soft failure, still drain the stage
          // rows below, and fail the session afterwards so the bounded retry
          // runs (#886, same shape as `deletionsFailed`).
          let claimPushError: unknown = null;
          // Other accounts whose claim failed. Kept beside takes too: the
          // server refuses a take on an unclaimed chapter, so only pushing the
          // claim again can move that account's work (#854).
          let claimRetryOwners: readonly number[] = [];
          if (deps.pushPendingClaimsBeforeUpload) {
            try {
              await raceAbort(
                deps.pushPendingClaimsBeforeUpload(abort.signal, markLanded),
              );
            } catch (error) {
              if (abort.signal.aborted) {
                return;
              }
              // Offline at claim time is deferred work for the whole session,
              // not something to upload past: take the connectivity-pause
              // path below instead of a silent "continuing" (#886).
              if (
                isUploadNetworkInterruptedError(error) ||
                isAuthError(error)
              ) {
                throw error;
              }
              claimRetryOwners = otherRetryOwnersOf(error);
              otherRetryOwners = new Set(claimRetryOwners);
              // Beside takes, the active account's own failed claim is only
              // logged (#886).
              if (stageOnly) {
                claimPushError = error;
              }
              log.warn('Pending claim push before upload failed; continuing', {
                reason,
                error,
              });
            }
          }
          if (abort.signal.aborted) {
            return;
          }
          // Deletes before takes, once per session (#886). A terminal
          // delete failure must not starve the chapters below: remember it
          // and fail the session only after they have had their turn.
          let deletionsFailed = 0;
          let deletionsDeferred = 0;
          let deletionRetryOwners: readonly number[] = [];
          // The active account's deferred chapters, for a later round or session.
          let deferredChapterError: unknown = null;
          // Chapters with takes behind another account's stage advance.
          let stageOrderError: unknown = null;
          // A chapter that failed (not just deferred) must not stop later
          // chapters, which may belong to another account (#854). Remember the
          // first failure and rethrow it after the round, so the retry budget
          // still applies.
          let failedChapterError: unknown = null;
          if (!stageOnly && deps.worker!.drainPendingDeletions) {
            const drained = await deps.worker!.drainPendingDeletions(
              abort.signal,
            );
            deletionsFailed = drained.failed;
            deletionsDeferred = drained.deferredForActiveUser ?? 0;
            deletionRetryOwners = drained.retryOtherOwners ?? [];
            if ((drained.deferred ?? 0) > deletionsDeferred) {
              otherAccountBlocked = true;
            }
          }
          if (abort.signal.aborted) {
            return;
          }
          // Rounds of takes → stage advances (#854). When two accounts worked
          // the same chapter, the second account's takes wait (deferred) while
          // the first account's stage advance is queued; once that advance
          // lands, the next round uploads them. A round runs only after an
          // advance landed, so this cannot spin.
          // Membership unconfirmed: defer every take this session; claims,
          // deletes and stage advances still run. Stage advances keep their
          // per-chapter guard (an account's advance waits for its own pending
          // takes), so none can overtake a deferred take (#855).
          let roundChapters = membershipError === null ? chapters : [];
          let stageOutcome: StagePushOutcome | null = null;
          for (let round = 1; ; round += 1) {
            deferredChapterError = null;
            stageOrderError = null;
            otherRetryOwners = new Set(claimRetryOwners);
            stageOutcome = null;
            for (const chapter of roundChapters) {
              if (abort.signal.aborted) {
                return;
              }
              // Per-take progress inside this chapter (#886). Chapter
              // counts stay the headline; the worker reports after each take.
              let sawTakeProgress = false;
              const onTakeProgress: TakeProgressListener = progress => {
                // Before the abort check: a take can land as the link drops.
                if (progress.completedTakes > 0) markLanded();
                if (abort.signal.aborted || version !== lifecycleVersion) {
                  return;
                }
                sawTakeProgress = true;
                currentChapter = {
                  bookId: chapter.bookId,
                  chapterNumber: chapter.chapterNumber,
                  ...progress,
                };
                deps.emit({
                  type: 'progress',
                  completedChapters,
                  totalChapters,
                  currentChapter,
                });
              };
              try {
                await deps.worker!.uploadChapter(
                  chapter,
                  abort.signal,
                  onTakeProgress,
                );
                markLanded();
              } catch (error) {
                for (const owner of otherRetryOwnersOf(error)) {
                  otherRetryOwners.add(owner);
                }
                // Takes held back (an account whose membership is unconfirmed)
                // must not starve other accounts' chapters. Remember it and
                // settle the session after every chapter has had its turn, as
                // for `deletionsFailed` (#855).
                if (isChapterUploadDeferredError(error)) {
                  if (error.reason === 'other_account') {
                    otherAccountBlocked = true;
                  } else if (error.reason === 'stage_order') {
                    stageOrderError ??= error;
                  } else {
                    deferredChapterError ??= error;
                  }
                } else if (
                  abort.signal.aborted ||
                  isUploadNetworkInterruptedError(error) ||
                  isAuthError(error)
                ) {
                  // Abort, a dropped link and the active account's 401 still
                  // end the session at once.
                  throw error;
                } else {
                  log.warn('Chapter upload failed; continuing with the rest', {
                    bookId: chapter.bookId,
                    chapterNumber: chapter.chapterNumber,
                    error,
                  });
                  failedChapterError ??= error;
                }
              } finally {
                currentChapter = null;
              }
              if (abort.signal.aborted) {
                return;
              }
              const pending = await deps.getPendingUploadChapters();
              if (abort.signal.aborted || version !== lifecycleVersion) {
                return;
              }
              const before = completedChapters;
              applyPendingChapters(pending);
              // Also emit when take progress was shown so listeners drop the
              // per-take detail at the chapter boundary (#886).
              if (completedChapters > before || sawTakeProgress) {
                deps.emit({
                  type: 'progress',
                  completedChapters,
                  totalChapters,
                });
              }
            }
            if (abort.signal.aborted) {
              return;
            }
            // Takes first, then Peer Check — PATCH-before-upload 404s (#257).
            if (deps.pushPendingStageAdvancesAfterUpload) {
              try {
                // Record what landed on the push itself: after an abort nobody
                // waits for it any more, but its advances may still land.
                const push = deps
                  .pushPendingStageAdvancesAfterUpload(markLanded)
                  .then(result => {
                    const outcome = result ?? null;
                    if (outcome?.progressed) markLanded();
                    return outcome;
                  });
                stageOutcome = await raceAbort(push);
                if (stageOutcome?.interrupted) {
                  throw new UploadNetworkInterruptedError(
                    'Stage-advance drain deferred row(s): offline',
                  );
                }
              } catch (error) {
                if (abort.signal.aborted) {
                  return;
                }
                // Takes are already uploaded; surface the failure so the session
                // does not emit `complete` and the bounded retry re-drains the
                // stage (#257). Retry sessions run stage-only. Takes uploaded
                // above still refresh Home through `contentChanged`.
                throw error;
              }
            }
            for (const owner of stageOutcome?.retryOwners ?? []) {
              if (owner !== 'active') otherRetryOwners.add(owner);
            }
            if (
              (deferredChapterError === null && stageOrderError === null) ||
              !stageOutcome?.progressed ||
              !deps.worker ||
              round >= MAX_SESSION_ROUNDS
            ) {
              break;
            }
            roundChapters = await deps.getPendingUploadChapters();
            if (abort.signal.aborted || version !== lifecycleVersion) {
              return;
            }
            if (roundChapters.length === 0) break;
            log.info('Uploading takes released by a stage advance', {
              round: round + 1,
              chapters: roundChapters.length,
            });
          }
          const stageBlocked = stageOutcome?.blocked ?? 0;
          if (stageOrderError !== null || stageBlocked > 0) {
            // Another account's failed delete can hold the advance everything
            // here waits for, so it has to be retried too.
            for (const owner of deletionRetryOwners) {
              otherRetryOwners.add(owner);
            }
          }
          // From here on the errors are the active account's. Takes were not
          // tried while membership is unconfirmed, so no budget is restored.
          everyAccountTried = membershipError === null;
          if (deletionsFailed > 0) {
            // Honest terminal summary: work remains, so no `complete` and no
            // cleared retry budget (#886).
            throw new Error(
              `Upload session left ${deletionsFailed} take delete(s) pending`,
            );
          }
          if (failedChapterError !== null) {
            throw failedChapterError;
          }
          if (deferredChapterError !== null) {
            throw deferredChapterError;
          }
          if (stageOutcome?.retryOwners?.includes('active')) {
            throw new Error('Stage-advance drain left row(s) pending');
          }
          // The push explained what it left behind (see `StagePushOutcome`).
          const stageExplained =
            stageOutcome?.waitsForAccountToAct === true ||
            (stageOutcome?.retryOwners?.length ?? 0) > 0;
          if (stageOrderError !== null) {
            // An advance that just landed may be the one these takes wait
            // for, so only a push that landed nothing leaves them stuck.
            if (!stageExplained || stageOutcome?.progressed) {
              throw stageOrderError;
            }
            otherAccountBlocked = true;
          }
          if (membershipError !== null) {
            throw membershipError;
          }
          if (deletionsDeferred > 0) {
            // The active account's delete waits for it to sign in again:
            // pending, not failed, but not `complete` either (#854).
            throw new Error(
              `Upload session left ${deletionsDeferred} take delete(s) waiting for sign-in`,
            );
          }
          if (stageBlocked > 0) {
            // Stage advances still waiting on an earlier one from this device
            // (another account that must act, or one not yet sent): pending,
            // not failed, but not `complete` either (#854).
            if (stageExplained) {
              otherAccountBlocked = true;
            } else {
              throw new StageAdvancesBlockedError(stageBlocked);
            }
          }
          if (
            claimPushError !== null &&
            !(
              claimPushError instanceof UploadWorkFailedError &&
              !claimPushError.activeAccountFailed
            )
          ) {
            throw claimPushError;
          }
          if (
            (otherAccountBlocked || otherRetryOwners.size > 0) &&
            !abort.signal.aborted
          ) {
            // The active account is done. The rest stays queued until its own
            // account acts or its own retry lands, so end without `complete`,
            // and give the active account's next failure its whole budget
            // (#854).
            phase = 'idle';
            log.info('Upload session done; other accounts have work left', {
              contentChanged: landedUnreported,
              retryOwners: [...otherRetryOwners],
            });
            clearSessionCounts();
            restoreRetryBudgetsExcept(otherRetryOwners);
            clearRetryTimer();
            emitIdle();
            chargeRetryBudgets(otherRetryOwners);
            sessionResult.retryOwners = [...otherRetryOwners];
            return;
          }
          if (!abort.signal.aborted) {
            phase = 'idle';
            log.info('Upload session complete', { totalChapters });
            // Clear before terminal emit so sync listeners (getSnapshot) never
            // observe stale completed/total after complete (#600).
            clearSessionCounts();
            deps.emit({ type: 'complete' });
            landedUnreported = false;
            retryFailures.clear();
            clearRetryTimer();
          }
        } catch (error) {
          if (abort.signal.aborted) {
            return;
          }
          if (isUploadNetworkInterruptedError(error)) {
            // Match onConnectivity drop: keep sessionKeys, clear retry budget,
            // and mark link offline so evaluateAuto cannot assume reachability
            // without a fresh snapshot / NetInfo edge (#600). Work that landed
            // stays in `landedUnreported` for the session that ends next.
            log.info('Upload session paused after network drop', { error });
            clearRetryTimer();
            retryFailures.clear();
            isOnline = false;
            wasOnline = false;
            onlineJustConfirmed = false;
            phase = 'offline';
            deps.emit({ type: 'paused', reason: 'connectivity' });
            scheduleTransportRecheckAfterInterrupt();
            return;
          }
          log.error('Upload session failed', { error });
          onlineJustConfirmed = false;
          phase = 'idle';
          clearSessionCounts();
          emitIdle();
          const failed = new Set<RetryOwner>(['active', ...otherRetryOwners]);
          if (everyAccountTried) restoreRetryBudgetsExcept(failed);
          chargeRetryBudgets(failed);
          sessionResult.retryOwners = [...failed];
        }
      })();

      sessionPromise = work.finally(() => {
        if (sessionAbort === abort) {
          sessionAbort = null;
          sessionPromise = null;
        }
      });

      await sessionPromise;
    } finally {
      // Late preflight results must not unlock or schedule a newer lifecycle.
      if (version === lifecycleVersion) {
        sessionOpen = false;
        const shouldRerun = rerunAfterSession;
        rerunAfterSession = false;
        const retryArmed =
          sessionResult.retryOwners.length > 0
            ? scheduleSessionRetry(sessionResult.retryOwners)
            : false;
        // A retry timer already covers work saved during the session. If the
        // budget is spent, that timer is not armed — still start the save.
        if (shouldRerun && !retryArmed) {
          evaluateAuto();
        }
      }
    }
  };

  const evaluateAuto = (): void => {
    evaluateChain = evaluateChain
      .then(async () => {
        if (!started) return;
        if (draftingHold) {
          return;
        }
        const gate = transportAllowsTransfer({
          isOnline,
          isWifi,
          connectionType,
          uploadOverCellular: deps.getUploadOverCellular(),
        });

        if (gate === 'offline') {
          // Offline transitions are handled immediately in onConnectivity.
          // An expired pause must not keep the Sync page on Paused.
          if (phase !== 'paused' || !isUserPaused()) {
            const leftPause = phase === 'paused';
            phase = 'offline';
            if (leftPause) {
              emitIdle();
            }
          }
          return;
        }

        if (sessionPromise && phase === 'syncing') {
          return;
        }

        if (isUserPaused()) {
          phase = 'paused';
          clearRetryTimer();
          armPauseTimer();
          return;
        }

        if (gate === 'waiting_wifi') {
          phase = 'waiting_wifi';
          deps.emit({ type: 'waiting_wifi' });
          return;
        }

        // Do not await — keeps the evaluate chain free for later triggers.
        void runSession('auto');
      })
      .catch(error => {
        log.error('Upload orchestrator evaluate failed', { error });
      });
  };

  const onConnectivity = (
    online: boolean,
    wifi: boolean,
    _isCellular?: boolean,
    type?: string,
  ) => {
    const becameOnline = online && !wasOnline;
    wasOnline = online;
    onlineJustConfirmed = online;
    isOnline = online;
    isWifi = wifi;
    connectionType = type ?? (wifi ? 'wifi' : '');

    if (!online) {
      clearRetryTimer();
      retryFailures.clear();
      // Interrupt mid-upload immediately — do not wait on the evaluate chain.
      void (async () => {
        if (sessionPromise) {
          await abortActiveSession();
          phase = 'offline';
          deps.emit({ type: 'paused', reason: 'connectivity' });
          log.info('Upload paused silently (server unreachable)');
        } else if (phase !== 'paused') {
          phase = 'offline';
        }
      })();
      return;
    }

    if (becameOnline) {
      suppressAutoUntilOnlineEdge = false;
    }

    evaluateAuto();
  };

  const applyDraftingHold = async (held: boolean): Promise<void> => {
    const changed = draftingHold !== held;
    if (held) {
      // Do not abort an in-flight session. The hold only blocks the next
      // automatic start.
      draftingHold = true;
      if (changed && started) {
        // Make the hold visible: the Sync page re-reads the snapshot on any
        // session event and shows "waiting" instead of "pending" (#886).
        deps.emit({ type: 'hold', held: true, reason: 'drafting' });
      }
      return;
    }

    draftingHold = false;
    if (!started) {
      return;
    }
    if (changed) {
      deps.emit({ type: 'hold', held: false, reason: 'drafting' });
    }
    evaluateAuto();
  };

  return {
    start() {
      if (started) {
        return;
      }
      started = true;
      lifecycleVersion += 1;
      unsubConnectivity = deps.subscribeToConnectivity(onConnectivity);
      unsubPrefs = deps.subscribeToUploadOverCellular(() => {
        evaluateAuto();
      });
      armPauseTimer();
      log.info('Upload orchestrator started');
    },

    stop() {
      if (!started) {
        return;
      }
      started = false;
      lifecycleVersion += 1;
      unsubConnectivity?.();
      unsubPrefs?.();
      unsubConnectivity = null;
      unsubPrefs = null;
      clearPauseTimer();
      clearRetryTimer();
      retryFailures.clear();
      rerunAfterSession = false;
      onlineJustConfirmed = false;
      confirmedEmpty = null;
      // An account switch remounts Home, which reads the lists afresh.
      landedUnreported = false;
      void abortActiveSession();
      // Detach the old lifecycle immediately, including unresolved preflight.
      sessionAbort = null;
      sessionPromise = null;
      sessionOpen = false;
      phase = 'idle';
      log.info('Upload orchestrator stopped');
    },

    async pause() {
      const until = deps.now() + deps.pauseWindowMs;
      deps.setPausedUntilMs(until);
      clearRetryTimer();
      retryFailures.clear();
      rerunAfterSession = false;
      await abortActiveSession();
      phase = 'paused';
      deps.emit({ type: 'paused', reason: 'user' });
      armPauseTimer();
      log.info('Upload paused by user', {
        until: new Date(until).toISOString(),
      });
    },

    async cancel() {
      deps.setPausedUntilMs(null);
      suppressAutoUntilOnlineEdge = true;
      clearPauseTimer();
      clearRetryTimer();
      retryFailures.clear();
      rerunAfterSession = false;
      await abortActiveSession();
      phase = 'idle';
      clearSessionCounts();
      deps.emit({ type: 'cancelled' });
      log.info('Upload cancelled by user');
    },

    async syncNow() {
      deps.setPausedUntilMs(null);
      suppressAutoUntilOnlineEdge = false;
      clearPauseTimer();
      clearRetryTimer();
      retryFailures.clear();
      rerunAfterSession = false;
      const inFlight = sessionPromise;
      if (inFlight) {
        // A session is actively uploading. Since #886 the session abort
        // reaches the in-flight PUT, so restarting here would discard a
        // transfer in progress and replay it from byte zero. Join the running
        // session, then run an explicit sync_now pass so the user's request
        // keeps its contract (ignores the drafting hold, not deferred behind
        // a session retry timer). Preflight-only sessions (sessionOpen
        // without a promise) have nothing in flight and are still restarted
        // below.
        try {
          await inFlight;
        } catch {
          // aborted / failed sessions are expected
        }
        if (!started) return;
        clearRetryTimer();
        retryFailures.clear();
        await runSession('sync_now');
        return;
      }
      await abortActiveSession();
      await runSession('sync_now');
    },

    notifyPendingWork() {
      confirmedEmpty = null;
      pendingWorkNotices += 1;
      if (!started) {
        return;
      }
      if (sessionPromise || sessionOpen) {
        rerunAfterSession = true;
        return;
      }
      evaluateAuto();
    },

    setDraftingHold(held: boolean): Promise<void> {
      const task = holdChain.then(() => applyDraftingHold(held));
      holdChain = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    },

    getSnapshot: snapshot,
  };
}
