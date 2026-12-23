import {
  getDatabaseWriteMark,
  getDevicePendingUploadChapters,
  getPendingChapterClaims,
  sameDatabaseWrites,
  type DatabaseWriteMark,
} from '../db/queries';
import {
  getRecordingOwnerIds,
  hasHeldRecordingsForUser,
  hasRecordingsAffectedByMembership,
  reconcileHeldRecordings,
} from '../db/repositories/heldRecordingsRepository';
import {
  beginMembershipCheck,
  getVerifiedMembershipOwners,
  invalidateVerifiedMembershipOwners,
  refreshMembershipForOwners,
} from './projectMembership';
import { getPendingStageAdvances } from '../db/stageAdvanceQueueRepository';
import {
  getConnectivitySnapshot,
  getRecentOnlineReachability,
  subscribeToConnectivity,
} from './connectivity';
import {
  emitAuthReauthRequired,
  emitHeldRecordingsChanged,
  emitUploadSessionEvent,
  onSyncComplete,
} from './syncEvents';
import { AuthError, isAuthError } from './authError';
import { getCredentials } from './keychain';
import {
  getActiveUserId,
  getSyncPausedUntilMs,
  isReauthRequired,
  setSyncPausedUntilMs,
  setReauthRequired,
} from './storage';
import {
  syncPendingChapterClaimsForUser,
  syncPendingStageAdvancesForAccounts,
} from './sync';
import {
  syncPendingChapterClaims,
  type ChapterClaimProgressListener,
} from './chapterClaimSync';
import {
  getUploadOverCellular,
  subscribeToPreference,
} from './userPreferences';
import { logger } from '../utils/logger';
import { UploadWorkFailedError } from '../utils/chapterDeferredError';
import {
  isNetworkTransportError,
  isUploadNetworkInterruptedError,
  UploadNetworkInterruptedError,
} from '../utils/networkError';
import {
  createUploadOrchestrator,
  PAUSE_WINDOW_MS,
  type ChapterUploadWorker,
  type RetryOwner,
  type StagePushOutcome,
  type UploadOrchestrator,
  type UploadOrchestratorDeps,
  type UploadOrchestratorSnapshot,
} from './uploadOrchestratorCore';

const log = logger.create('UploadOrchestrator');

/**
 * Stored session token for a queued row's account, or null when that account
 * has none (signed out on this device, or never stored) or another account's
 * stored token was already rejected. Never falls back to
 * the active account's token: queued work uploads only as the account that
 * made it (#854).
 */
async function storedOwnerToken(userId: number): Promise<string | null> {
  const ownerId = String(userId);
  // Another account whose stored token was already rejected: do not send it
  // again; its work waits for it to sign in (#854).
  if (ownerId !== getActiveUserId() && isReauthRequired(ownerId)) {
    return null;
  }
  try {
    return (await getCredentials(String(userId)))?.token ?? null;
  } catch {
    log.warn('Could not read queued owner credentials', { userId });
    return null;
  }
}

/**
 * An account with queued work but no usable session: keep its work pending
 * and flag it so the Sync page asks it to sign in (#854). The active account
 * keeps the old behavior (fail the session into the reauth path), since its
 * own session is what the user is looking at.
 */
function ownerNeedsSignIn(userId: number): void {
  const ownerId = String(userId);
  const changed = setReauthRequired(ownerId);
  if (getActiveUserId() === ownerId) {
    // Emit only when the flag actually changed, so a repeated drain does not
    // re-prompt the active account.
    if (changed !== false) {
      emitAuthReauthRequired(ownerId);
    }
    throw new AuthError(
      'Queued owner credentials are missing',
      'OWNER_CREDENTIALS_MISSING',
    );
  }
  log.info('Account with queued work must sign in again; leaving it pending', {
    userId,
  });
}

function distinctOwners(rows: ReadonlyArray<{ userId: number }>): number[] {
  return [
    ...new Set(
      rows.map(row => row.userId).filter(id => Number.isFinite(id) && id > 0),
    ),
  ];
}

/**
 * Run one account's claim drain, reporting each saved outcome to `onLanded`.
 *
 * Held takes on a chapter claimed back stay held until the claim lands, and
 * this session already reconciled. Ask for a follow-up session so they release
 * and upload with no user step (#855), also when a later claim failed. A claim
 * that lands after an account switch leaves the new session alone.
 */
async function drainClaims<T>(
  userId: number,
  drain: (onProgress: ChapterClaimProgressListener) => Promise<T>,
  onLanded?: () => void,
): Promise<T> {
  const startedBy = singleton;
  let claimed = false;
  try {
    return await drain(progress => {
      onLanded?.();
      if (progress === 'claimed') claimed = true;
    });
  } finally {
    if (
      claimed &&
      singleton === startedBy &&
      (await hasHeldRecordingsForUser(userId)) &&
      singleton === startedBy
    ) {
      notifyPendingUploads();
    }
  }
}

/**
 * Push every account's queued offline claims before any take, each with that
 * account's own token: the claim endpoint assigns to the bearer (#886, #854).
 * Once `signal` aborts (cancel / pause), no further account's drain starts; a
 * request already sent may still settle.
 */
async function pushPendingClaimsBeforeUpload(
  signal?: AbortSignal,
  onLanded?: () => void,
): Promise<void> {
  let owners: number[];
  try {
    owners = distinctOwners(await getPendingChapterClaims());
  } catch (error) {
    // Unreadable queue: still push the active account's claims, as before
    // (#886). Other accounts' claims wait for a readable queue.
    log.warn('Could not read queued claims; pushing the active account only', {
      error,
    });
    const activeUserId = Number(getActiveUserId());
    owners =
      Number.isFinite(activeUserId) && activeUserId > 0 ? [activeUserId] : [];
  }
  let deferred = 0;
  let failed = 0;
  let activeAccountFailed = false;
  const otherRetryOwners: number[] = [];
  for (const userId of owners) {
    if (signal?.aborted) return;
    const token = await storedOwnerToken(userId);
    if (signal?.aborted) return;
    if (!token) {
      ownerNeedsSignIn(userId);
      continue;
    }
    if (getActiveUserId() === String(userId)) {
      const result = await drainClaims(
        userId,
        onProgress =>
          syncPendingChapterClaimsForUser(userId, token, onProgress),
        onLanded,
      );
      deferred += result.deferred ?? 0;
      failed += result.failed;
      if (result.failed > 0) activeAccountFailed = true;
      continue;
    }
    // Another account: drain its rows directly, so its outcome never lands in
    // the active account's claim sync-error state (#854). An expired session
    // keeps its claims queued and flags it for sign-in; this account's upload
    // goes on.
    try {
      const result = await drainClaims(
        userId,
        onProgress => syncPendingChapterClaims(userId, token, onProgress),
        onLanded,
      );
      failed += result.failed;
      if (result.failed > 0) otherRetryOwners.push(userId);
    } catch (error) {
      if (isAuthError(error)) {
        setReauthRequired(String(userId));
        log.info('Account with queued claims must sign in again', { userId });
        continue;
      }
      // A cancel, pause or dropped link stops the whole push, not one account.
      // Only the signal means cancel or pause. A raw transport error is typed
      // so the session pauses for connectivity instead of uploading past it.
      if (signal?.aborted || isUploadNetworkInterruptedError(error)) {
        throw error;
      }
      if (isNetworkTransportError(error)) {
        throw new UploadNetworkInterruptedError(
          error instanceof Error ? error.message : String(error),
        );
      }
      // Anything else is local to this account (e.g. its queue row could not
      // be written, or an abort nobody signaled). Its claims stay queued for
      // its own retry, and the accounts already collected keep theirs.
      log.warn('Claim push failed for another account; will retry', {
        userId,
        error,
      });
      failed += 1;
      otherRetryOwners.push(userId);
    }
  }
  // Offline at claim time is deferred work: the orchestrator takes its
  // connectivity-pause path (resume on reconnect) rather than uploading past
  // a claim that has not landed (#886).
  if (deferred > 0) {
    throw new UploadNetworkInterruptedError(
      `Chapter claim push deferred ${deferred} claim(s): offline`,
    );
  }
  // Rows left failed resolve rather than throw. Throw so the session skips
  // `complete` and schedules the bounded retry of each account whose claim
  // failed. Beside takes it uploads anyway, and the active account's own
  // failed claim is only logged, as before (#886).
  if (failed > 0) {
    throw new UploadWorkFailedError(
      `Chapter claim push left ${failed} claim(s) pending`,
      otherRetryOwners,
      activeAccountFailed,
    );
  }
}

/**
 * Push every account's queued stage advances in queue order, each with its own
 * token (#854). An account without a session keeps its rows pending (the Sync
 * page asks it to sign in); rows from other accounts on the same chapter wait
 * behind them and are reported as `blocked`. A signed-out account's own rows
 * do not keep the active account's session from completing.
 *
 * Failed rows resolve as `retryOwners` rather than throwing, so the session
 * still learns what landed and charges only the accounts whose rows failed.
 */
async function pushPendingStageAdvancesAfterUpload(
  onLanded?: () => void,
): Promise<StagePushOutcome> {
  const owners = distinctOwners(await getPendingStageAdvances());
  const tokens = new Map<number, string>();
  for (const userId of owners) {
    const token = await storedOwnerToken(userId);
    if (token) {
      tokens.set(userId, token);
    } else {
      ownerNeedsSignIn(userId);
    }
  }
  // Every owner without a token here is another account: the active one threw.
  if (tokens.size === 0) {
    return {
      progressed: false,
      blocked: 0,
      ...(owners.length > 0 ? { waitsForAccountToAct: true as const } : {}),
    };
  }
  const result = await syncPendingStageAdvancesForAccounts(tokens, onLanded);
  // Offline at drain time is deferred work, not a failure: take the
  // connectivity-pause path (resume on reconnect, retry budget untouched)
  // instead of emitting `complete` over queued rows (#886). Reported rather
  // than thrown, so rows that landed before the drop still count (#854).
  const progressed = result.synced + result.dropped > 0;
  if (result.deferred > 0) {
    log.info('Stage-advance drain deferred row(s): offline', {
      deferred: result.deferred,
    });
    return { progressed, blocked: result.blocked, interrupted: true };
  }
  const isActive = (userId: number): boolean =>
    String(userId) === getActiveUserId();
  // Checked after the drain, which flags an account whose token it rejected.
  const mustSignIn = (userId: number): boolean =>
    !isActive(userId) &&
    ((owners.includes(userId) && !tokens.has(userId)) ||
      isReauthRequired(String(userId)));
  // The accounts whose rows the drain did not try. Only one that must sign in
  // explains rows held behind it; any other (its row was queued after the
  // tokens were read) can go on a retry.
  const unsent = result.unsentOwners ?? owners.filter(mustSignIn);
  const ownTakes = result.ownTakesOwners ?? [];
  const verified = getVerifiedMembershipOwners();
  const retryUserIds = [
    ...(result.failedOwners ?? []),
    ...unsent.filter(userId => !mustSignIn(userId)),
    // Held behind its own takes, and nobody could confirm its membership: the
    // takes may only be waiting for that check, which a retry repeats.
    ...ownTakes.filter(
      userId =>
        !isActive(userId) && !mustSignIn(userId) && !verified.has(userId),
    ),
  ];
  const retryOwners = new Set<RetryOwner>(
    retryUserIds.map(userId => (isActive(userId) ? 'active' : userId)),
  );
  // The drain itself failed, so no account is to blame.
  if (result.failed > 0 && !result.failedOwners) retryOwners.add('active');
  return {
    progressed,
    blocked: result.blocked,
    ...(retryOwners.size > 0 ? { retryOwners: [...retryOwners] } : {}),
    ...(unsent.some(mustSignIn) || ownTakes.length > 0
      ? { waitsForAccountToAct: true as const }
      : {}),
  };
}

/**
 * Fresh server truth for every account that owns work on the device (#848).
 * An owner that cannot be confirmed keeps its takes deferred (the passes and
 * the reconcile below only act on verified owners) without blocking the rest;
 * the session defers and retries only when no owner could be confirmed.
 * Signed-out sessions keep the existing cache-only behavior.
 */
async function refreshMembershipBeforeUpload(): Promise<void> {
  const activeUserId = Number(getActiveUserId());
  if (!Number.isFinite(activeUserId) || activeUserId <= 0) {
    return;
  }
  // One generation covers the owner lookup and the refresh, so a failure in
  // either only clears the set while no newer session has checked since.
  const generation = beginMembershipCheck();
  try {
    // Accounts whose only queued work is a stage advance are checked too
    // (#854): their membership decides whether that advance can still land,
    // and so whether another account's later takes on the chapter must wait
    // for it. They are not part of the take owners an upload pass gates on.
    const owners = new Set(await getRecordingOwnerIds(activeUserId));
    for (const owner of distinctOwners(await getPendingStageAdvances())) {
      owners.add(owner);
    }
    const verified = await refreshMembershipForOwners([...owners], generation);
    if (verified.size === 0) {
      throw new Error(
        'Project membership could not be confirmed for any account',
      );
    }
  } catch (error) {
    // The session goes on with claims and stage advances (#855). Chapter
    // passes read the confirmed-owner set, so clear it: an earlier session's
    // answer must not let a take upload this time. A newer session's answer
    // is left alone.
    invalidateVerifiedMembershipOwners(generation);
    throw error;
  }
}

async function reconcileHeldBeforeUpload(): Promise<{
  held: number;
  released: number;
}> {
  const activeUserId = Number(getActiveUserId());
  const outcome = await reconcileHeldRecordings(
    Number.isFinite(activeUserId) && activeUserId > 0 ? activeUserId : null,
    [...getVerifiedMembershipOwners()],
  );
  if (outcome.held > 0 || outcome.released > 0) {
    emitHeldRecordingsChanged();
  }
  return { held: outcome.held, released: outcome.released };
}

/** Any account's queued stage advance starts a session (#257, #854). */
async function hasPendingStageAdvances(): Promise<boolean> {
  try {
    return (await getPendingStageAdvances()).length > 0;
  } catch (error) {
    log.warn(
      'Could not check pending stage advances; attempting drain on reconnect',
      { error },
    );
    return true;
  }
}

/** Any account's queued claim starts a session (#886, #854). */
async function hasPendingClaims(): Promise<boolean> {
  try {
    return (await getPendingChapterClaims()).length > 0;
  } catch (error) {
    log.warn(
      'Could not check pending chapter claims; attempting push on reconnect',
      {
        error,
      },
    );
    return true;
  }
}

type QueueWriteMark = { userId: string | null; writes: DatabaseWriteMark };

async function getQueueWriteMark(): Promise<QueueWriteMark | null> {
  const userId = getActiveUserId();
  const writes = await getDatabaseWriteMark();
  return writes ? { userId, writes } : null;
}

function sameQueueWriteMark(a: object, b: object): boolean {
  const first = a as QueueWriteMark;
  const second = b as QueueWriteMark;
  return (
    first.userId === second.userId &&
    sameDatabaseWrites(first.writes, second.writes)
  );
}

export {
  createUploadOrchestrator,
  PAUSE_WINDOW_MS,
  SESSION_RETRY_MAX_ATTEMPTS,
  sessionRetryDelayMs,
  type ChapterUploadWorker,
  type TakeProgressListener,
  type UploadOrchestrator,
  type UploadOrchestratorDeps,
  type UploadOrchestratorSnapshot,
  type UploadPhase,
} from './uploadOrchestratorCore';

/** Production singleton — worker registered by #100 via setChapterUploadWorker. */
let chapterUploadWorker: ChapterUploadWorker | null = null;
let singleton: UploadOrchestrator | null = null;
/** #855: a metadata sync can restore project membership for held takes. Once
 * it completes, evaluate pending work so those takes upload with no extra
 * user action (the sync itself counts as "the next sync"). */
let unsubSyncComplete: (() => void) | null = null;
/** Survives stop/start (account switch) while Drafting stays focused. */
let desiredDraftingHold = false;

export function setChapterUploadWorker(
  worker: ChapterUploadWorker | null,
): void {
  chapterUploadWorker = worker;
}

export function getChapterUploadWorker(): ChapterUploadWorker | null {
  return chapterUploadWorker;
}

export function getUploadOrchestrator(): UploadOrchestrator {
  if (!singleton) {
    throw new Error(
      'Upload orchestrator not started — call startUploadOrchestrator first',
    );
  }
  return singleton;
}

export function startUploadOrchestrator(
  overrides?: Partial<UploadOrchestratorDeps>,
): UploadOrchestrator {
  if (singleton) {
    singleton.stop();
  }

  const { worker: workerOverride, ...restOverrides } = overrides ?? {};

  const deps: UploadOrchestratorDeps = {
    subscribeToConnectivity,
    getUploadOverCellular,
    subscribeToUploadOverCellular: listener =>
      subscribeToPreference('uploadOverCellular', listener),
    // Every account's chapters, not only the active one's (#854).
    getPendingUploadChapters: getDevicePendingUploadChapters,
    getPausedUntilMs: getSyncPausedUntilMs,
    setPausedUntilMs: setSyncPausedUntilMs,
    now: () => Date.now(),
    pauseWindowMs: PAUSE_WINDOW_MS,
    emit: emitUploadSessionEvent,
    getSessionTransportSnapshot: async options => {
      const snapshot =
        (options?.allowRecent ? getRecentOnlineReachability() : null) ??
        (await getConnectivitySnapshot());
      return {
        isOnline: snapshot.isOnline,
        isWifi: snapshot.isWifi,
        connectionType: snapshot.connectionType,
      };
    },
    worker:
      overrides && 'worker' in overrides
        ? workerOverride ?? null
        : chapterUploadWorker,
    pushPendingClaimsBeforeUpload,
    pushPendingStageAdvancesAfterUpload,
    hasPendingStageAdvances,
    refreshMembershipBeforeUpload,
    reconcileHeldBeforeUpload,
    hasRecordingsAffectedByMembership,
    hasPendingClaims,
    getQueueWriteMark,
    sameQueueWriteMark,
    ...restOverrides,
  };

  singleton = createUploadOrchestrator(deps, {
    initialDraftingHold: desiredDraftingHold,
  });
  singleton.start();
  unsubSyncComplete?.();
  unsubSyncComplete = onSyncComplete(() => notifyPendingUploads());
  return singleton;
}

export function stopUploadOrchestrator(): void {
  unsubSyncComplete?.();
  unsubSyncComplete = null;
  singleton?.stop();
  singleton = null;
}

/** Imperative APIs for Sync page controls (#151). */
export async function pauseUploadSession(): Promise<void> {
  await getUploadOrchestrator().pause();
}

export async function cancelUploadSession(): Promise<void> {
  await getUploadOrchestrator().cancel();
}

export async function syncNowUploads(): Promise<void> {
  await getUploadOrchestrator().syncNow();
}

export function getUploadSessionSnapshot(): UploadOrchestratorSnapshot {
  return getUploadOrchestrator().getSnapshot();
}

/**
 * A take was saved while the app is open. Starts an upload when transport
 * allows it, or queues one behind the in-flight session. No-op before start.
 */
export function notifyPendingUploads(): void {
  if (!singleton) {
    return;
  }
  singleton.notifyPendingWork();
}

/**
 * Hold automatic uploads while the drafting screen is open and the app is
 * in the foreground. No-op before the orchestrator starts. syncNow still runs.
 */
export async function setDraftingUploadHold(held: boolean): Promise<void> {
  desiredDraftingHold = held;
  if (!singleton) {
    return;
  }
  await singleton.setDraftingHold(held);
}
