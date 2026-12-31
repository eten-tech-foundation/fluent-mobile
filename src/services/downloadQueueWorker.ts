import * as FileSystem from 'expo-file-system/legacy';
import { logger } from '../utils/logger';
import { downloadResourcePath, ensureDownloadsDir } from './downloadStorage';
import {
  clearDownloadItemResumeState,
  markDownloadItemCancelled,
  markDownloadItemCompleted,
  markDownloadItemFailed,
  markDownloadItemPaused,
  updateDownloadItemProgress,
} from '../db/downloadQueueRepository';
import type { DownloadQueueItem } from '../types/download/types';
import { markDownloadItemDownloading } from '../db/downloadQueueRepository';
import {
  validateDownloadResult,
  type DownloadValidationOutcome,
} from './downloadResultValidation';
import { isSha256Hex, sha256File } from './fileSha256';
import { DRAFT_DOWNLOAD_RESOURCE_NAME } from './draftDownloadIds';
import { filterDownloadItemsForActiveAccount } from './downloadQueueAccount';

const log = logger.create('DownloadQueueWorker');

/** Expo FS pauseAsync when the native resumable is already gone (benign on cancel). */
export function isMissingNativeDownloadObjectError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
      ? error
      : '';
  return /No download object available/i.test(message);
}

export type WorkerSessionState =
  | 'idle'
  | 'downloading'
  | 'paused'
  | 'cancelled';

/** Distinguishes intentional UI pause from transport-loss pause (#619). */
export type DownloadPauseReason = 'user' | 'transport';

export type ResourceResolver = (
  item: DownloadQueueItem,
  /** Aborted by worker pause/cancel/drop while the resolver is in flight (#886). */
  options?: { signal?: AbortSignal; forceRefresh?: boolean },
) => Promise<{ url: string; ext: string }>;

/** Returns true when Wi-Fi / cellular policy allows a transfer (#546 / #619). */
export type TransportAllowsFn = () => Promise<boolean>;

type ActiveDownload = {
  itemId: string;
  /** Worker `sessionGeneration` when this transfer was claimed (#1048). */
  generation: number;
  /** Per-item attempt sequence number so late completions never clear a newer attempt. */
  attempt: number;
  /** Queue row as shifted — re-queued verbatim (minus resume state) on a clean restart. */
  item: DownloadQueueItem;
  destPath: string;
  resumable: FileSystem.DownloadResumable;
  /** Set when pauseAsync succeeds — reused on cancel to avoid double-pause. */
  savedPauseState?: string;
  replacedWhilePausing?: boolean;
  /**
   * Bumped synchronously by each native pause attempt, so an older attempt
   * that rejects late cannot undo the pause that took over from it.
   */
  pauseToken: number;
  /**
   * `pauseToken` of the pause whose native resume data is in
   * `savedPauseState`. Only a newer pause that really stored resume data
   * outranks an older one: a newer pause that failed must not discard it.
   */
  savedPauseToken?: number;
  /** Native pauses still in flight; `pendingNativePauses` keeps the entry until 0. */
  pausesInFlight: number;
  /**
   * Set synchronously before `markDownloadItemCompleted` so a racing
   * `suspendForAccountSwitch()` awaits the completion write instead of
   * pausing an already-completing transfer.
   */
  completing?: boolean;
  completingWrite?: Promise<void>;
  /**
   * Set synchronously by restartOrFail() before deleting partial bytes so
   * concurrent cancel()/suspendForAccountSwitch() cannot persist a snapshot
   * from a rejected transfer.
   */
  rejected?: boolean;
  /**
   * Set synchronously when handleItemComplete() takes over a finished
   * transfer, so resume() cannot restart it while its bytes are verified.
   */
  settling: boolean;
  /**
   * Set synchronously by cancel() before any await. `cancel()` also flips
   * `this.state` back to 'idle' once it's done, so a pending
   * downloadAsync()/resumeAsync() continuation racing with cancel() cannot
   * rely on `this.state === 'cancelled'` — that check can lose the race and
   * let a cancelled item get marked 'completed'. This flag lives on the
   * captured ActiveDownload object itself, so it's immune to that race.
   */
  cancelled?: boolean;
};

type SavedDownloadState = {
  url?: string;
  fileUri?: string;
  options?: FileSystem.DownloadOptions;
  resumeData?: string;
};

type DownloadPauseState = Awaited<
  ReturnType<FileSystem.DownloadResumable['pauseAsync']>
>;

function serializeDownloadState(
  state: DownloadPauseState | undefined,
): string | undefined {
  return state ? JSON.stringify(state) : undefined;
}

function parseDownloadState(
  value: string | undefined,
): SavedDownloadState | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value) as SavedDownloadState;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const alwaysAllowTransport: TransportAllowsFn = async () => true;

type ResolvingDownload = {
  itemId: string;
  /** Worker `sessionGeneration` when this item was claimed (#1048). */
  generation: number;
  /** Per-item attempt sequence number so late completions never clear a newer attempt. */
  attempt: number;
  /**
   * Set synchronously by dropItems()/cancel() while processNext has shifted
   * an item but not yet assigned `this.active` (awaiting transport/resolver).
   */
  cancelled: boolean;
  /**
   * Set synchronously before `markDownloadItemCompleted` so a racing
   * `suspendForAccountSwitch()` awaits the completion write instead of
   * pausing an already-completing inline write.
   */
  completing?: boolean;
  completingWrite?: Promise<void>;
  /**
   * Aborts the resolver's HTTP work (URL refresh) on pause/cancel/drop so the
   * worker does not wait for the 30 s transport timeout to acknowledge
   * (#886). `cancelled` says *why*; a pause leaves it false and re-queues.
   */
  abort: AbortController;
  markingInlineDownloading?: Promise<void>;
  /**
   * True when this claim retries a rejected transfer. Its clean reset moves the
   * row to `queued`, so cancel() must persist `cancelled` for this item even
   * though there is no active transfer yet.
   */
  isCleanRetry: boolean;
  /** Settles (never rejects) once the clean-retry reset write has finished. */
  cleanReset?: Promise<void>;
};

/**
 * How many clean restarts (delete partial bytes, re-resolve URL, download
 * from scratch) one item gets per worker session before it is marked failed.
 * One covers the common cases — expired signed URL, Range ignored once — and
 * bounds the loop a persistently wrong object would otherwise cause.
 */
export const MAX_DOWNLOAD_RESTARTS_PER_ITEM = 1;

type TransferEvidence = {
  resumed: boolean;
  resumeOffset?: number;
  result: FileSystem.FileSystemDownloadResult;
};

/**
 * `bytesTotal` is only an exact byte count for draft takes (server computes
 * `sizeBytes` from the uploaded body). Source Bible / Aquifer sizes come from
 * upstream catalogue metadata (advisory, `0` when unknown) and must not be
 * enforced against the CDN response.
 */
function exactExpectedBytes(item: DownloadQueueItem): number | undefined {
  if (item.resourceName !== DRAFT_DOWNLOAD_RESOURCE_NAME) return undefined;
  return typeof item.bytesTotal === 'number' && item.bytesTotal > 0
    ? item.bytesTotal
    : undefined;
}

export class DownloadQueueWorker {
  private state: WorkerSessionState = 'idle';
  /**
   * Clean restarts already spent per item id in this session. The
   * worker is an app-lifetime singleton, so the budget is reset whenever a
   * new session starts and cleared for an item once it completes.
   */
  private restarts = new Map<string, number>();
  private pauseReason: DownloadPauseReason | null = null;
  private pendingNativePauses = new Map<string, ActiveDownload>();
  private interruptedPauses = new Map<string, string | undefined>();
  private pendingCleanRestarts = new Set<string>();
  /**
   * Items whose rejected transfer requires a fresh URL / bypassed listing
   * snapshot (`forceRefresh: true`) on the next resolve, even if SQLite
   * clean-restart reset already completed or an account switch / pause
   * interrupted the resolver before it succeeded.
   */
  private pendingForceRefreshes = new Set<string>();
  /** Monotonic per-item attempt counter so stale completions never clean up a newer attempt. */
  private itemAttempts = new Map<string, number>();
  /**
   * Bumped synchronously by `suspendForAccountSwitch()` (#1048). Every
   * continuation carries the generation it started under; a stale one may not
   * advance the queue of a newer session.
   */
  private sessionGeneration = 0;
  /** In-flight account-switch suspension; `start`/`enqueueAdditional` wait for it. */
  private suspending: Promise<void> | null = null;
  /**
   * In-flight cancel(), which owns the worker until its `cancelled` writes
   * finish (#1048). `start`/`enqueueAdditional` wait for `released`: it never
   * rejects, and an account switch releases it early so a hung native pause
   * cannot block the next account.
   */
  private cancelling: {
    result: Promise<boolean>;
    released: Promise<void>;
    release: () => void;
    /** Callers' own cancel writes, run before waiting starts are released. */
    beforeRelease: (() => Promise<void>)[];
  } | null = null;
  /** Bumped by every accepted cancel(), so it also revokes starts still waiting. */
  private cancelRequests = 0;
  /** Batches waiting for `suspending`/`cancelling`, so dropItems() can reach them. */
  private deferredBatches = new Set<{ items: DownloadQueueItem[] }>();
  /** In-flight deletions of rejected files; the `suspending` barrier waits for them. */
  private pendingRejectedDeletions = new Set<Promise<void>>();
  /**
   * Items the user paused before an account switch (#1048). The row is just
   * `paused` in the DB, so this is what keeps auto-resume from restarting
   * them; a manual `start()` that includes them clears the mark.
   */
  private userPausedItemIds = new Set<string>();
  private active: ActiveDownload | null = null;
  /** Item shifted from the queue before `active` exists (resolver/transport gap). */
  private resolving: ResolvingDownload | null = null;
  private queue: DownloadQueueItem[] = [];
  private resolver: ResourceResolver;
  private transportAllows: TransportAllowsFn;

  constructor(
    resolver: ResourceResolver,
    transportAllows: TransportAllowsFn = alwaysAllowTransport,
  ) {
    this.resolver = resolver;
    this.transportAllows = transportAllows;
  }

  getState(): WorkerSessionState {
    return this.state;
  }

  /** Why the worker is paused, or null when not paused. */
  getPauseReason(): DownloadPauseReason | null {
    return this.state === 'paused' ? this.pauseReason : null;
  }

  /** True when the user paused this item and an account switch has not been followed by a manual start. */
  isUserPausedItem(itemId: string): boolean {
    return this.userPausedItemIds.has(itemId);
  }

  async start(
    items: DownloadQueueItem[],
    onAdmitted?: (items: readonly DownloadQueueItem[]) => void,
    canAdmit?: () => boolean,
  ): Promise<void> {
    const cancelRequests = this.cancelRequests;
    // Never start mid-suspend (the previous account is still being paused) or
    // mid-cancel (its `cancelled` writes would lose to this session).
    const batch = { items };
    this.deferredBatches.add(batch);
    while (this.suspending || this.cancelling) {
      await (this.suspending ?? this.cancelling?.released);
    }
    this.deferredBatches.delete(batch);
    if (cancelRequests !== this.cancelRequests) {
      log.info('start() dropped — cancelled while waiting');
      return;
    }
    if (canAdmit && !canAdmit()) return;
    // Revalidate after the barrier: a later switch can reuse the same
    // suspension generation, so generation fencing alone is not enough.
    const admitted = filterDownloadItemsForActiveAccount(batch.items);
    if (admitted.length === 0) {
      log.info('start() rejected — no items for the active account', {
        requested: batch.items.length,
      });
      return;
    }
    if (this.state === 'downloading' || this.state === 'paused') {
      log.info('start() called while already downloading or paused; ignoring');
      return;
    }
    this.queue = [...admitted];
    for (const item of admitted) {
      this.userPausedItemIds.delete(item.id);
    }
    this.pauseReason = null;
    this.restarts.clear();
    this.state = 'downloading';
    onAdmitted?.(admitted);
    await this.processNext();
  }

  /**
   * Append items to the in-memory queue while a session is already running.
   * De-dupes against the active transfer, resolving slot, and pending queue.
   * Does **not** resume a user-paused session (avoids restarting unrelated PFO work).
   */
  enqueueAdditional(items: DownloadQueueItem[]): void {
    if (items.length === 0) return;

    const barrier = this.suspending ?? this.cancelling?.released;
    if (barrier) {
      // Same barrier as start(): apply once the switch or cancel has settled,
      // then recheck ownership so a deferred previous-account batch cannot
      // join B. A later cancel() revokes the batch.
      const cancelRequests = this.cancelRequests;
      const batch = { items };
      this.deferredBatches.add(batch);
      void barrier.then(() => {
        this.deferredBatches.delete(batch);
        if (cancelRequests === this.cancelRequests) {
          this.enqueueAdditional(batch.items);
        }
      });
      return;
    }

    // Leave mismatched rows queued in SQLite for their owner; only the
    // active account's batch may enter the in-memory worker.
    const admitted = filterDownloadItemsForActiveAccount(items);
    if (admitted.length === 0) {
      log.info(
        'enqueueAdditional() skipped — no items for the active account',
        { requested: items.length },
      );
      return;
    }

    if (this.state === 'idle' || this.state === 'cancelled') {
      void this.start(admitted);
      return;
    }

    const known = new Set<string>(this.queue.map(item => item.id));
    if (this.active) {
      known.add(this.active.itemId);
    }
    // Cancelled resolving slots must not block re-enqueue of the same id
    // (draft text re-download after removeStaleDraftRows).
    if (this.resolving && !this.resolving.cancelled) {
      known.add(this.resolving.itemId);
    }
    const fresh = admitted.filter(item => !known.has(item.id));
    if (fresh.length === 0) return;
    this.queue.push(...fresh);
    log.info('Appended items to active download queue', {
      appended: fresh.length,
      state: this.state,
    });
  }

  /**
   * Drop pending queue rows and cancel the active/resolving transfer when it
   * matches. Leaves other queued work (e.g. PFO) intact. Used by draft
   * stage-exit purge.
   */
  async dropItems(itemIds: string[]): Promise<void> {
    if (itemIds.length === 0) return;
    const generation = this.sessionGeneration;
    const drop = new Set(itemIds);
    for (const id of drop) {
      this.interruptedPauses.delete(id);
      this.pendingCleanRestarts.delete(id);
      this.pendingForceRefreshes.delete(id);
      const pending = this.pendingNativePauses.get(id);
      if (pending) pending.replacedWhilePausing = true;
    }
    this.queue = this.queue.filter(item => !drop.has(item.id));
    // A batch still waiting for a cancel or switch must not run purged items.
    for (const batch of this.deferredBatches) {
      batch.items = batch.items.filter(item => !drop.has(item.id));
    }

    if (this.resolving && drop.has(this.resolving.itemId)) {
      // Synchronous — processNext continuations observe this across awaits.
      this.resolving.cancelled = true;
      this.resolving.abort.abort();
    }

    const active = this.active;
    if (!active || !drop.has(active.itemId)) {
      return;
    }

    active.cancelled = true;
    active.replacedWhilePausing = true;
    const wasPaused = this.state === 'paused';
    const { itemId, resumable, savedPauseState, rejected } = active;
    const stillOwnsDrop = () =>
      generation === this.sessionGeneration && this.active === active;
    try {
      if (wasPaused || rejected) {
        await markDownloadItemCancelled(
          itemId,
          rejected ? undefined : savedPauseState,
        );
      } else {
        try {
          const pauseState = await resumable.pauseAsync();
          if (stillOwnsDrop()) {
            await markDownloadItemCancelled(
              itemId,
              serializeDownloadState(pauseState),
            );
          }
        } catch (error) {
          if (stillOwnsDrop()) {
            log.error('Failed to pause on dropItems', { error, itemId });
            await markDownloadItemCancelled(itemId, savedPauseState);
          }
        }
      }
    } finally {
      // A switch/replacement can claim the singleton while the old pause or
      // SQLite write is pending. Do not clear or drive the newer transfer.
      // While 'cancelled', an in-flight cancel() owns `active` and the state.
      if (stillOwnsDrop() && this.state !== 'cancelled') {
        this.active = null;
        this.idleIfPausedWhenQueueEmpty(generation);
        if (this.state === 'downloading') {
          // Do not block unrelated PFO work while the draft row winds down.
          void this.processNext(generation);
        }
        // If paused with items left, stay paused and leave the queue untouched.
      }
    }
  }

  /** Cancelled flag on this claim object — not the current `this.resolving` slot. */
  private isResolvingCancelled(claim: ResolvingDownload): boolean {
    return claim.cancelled;
  }

  /** Clear the shared slot only when it still references this claim. */
  private clearResolving(claim: ResolvingDownload): void {
    if (this.resolving === claim) {
      this.resolving = null;
    }
  }

  /** True only for a row we know was interrupted by this worker or still needs its SQLite clean-restart reset. */
  hasInterruptedPause(itemId: string): boolean {
    return (
      this.interruptedPauses.has(itemId) ||
      this.pendingCleanRestarts.has(itemId)
    );
  }

  /** Registers a native pause attempt and returns its token. */
  private beginNativePause(active: ActiveDownload): number {
    this.pendingNativePauses.set(active.itemId, active);
    active.pausesInFlight += 1;
    active.pauseToken += 1;
    return active.pauseToken;
  }

  /**
   * Drops the pending entry only once every pause of this transfer settled: an
   * older pause can still store its snapshot after a newer one failed, so a
   * restart of the item must be able to find and fence it.
   */
  private endNativePause(active: ActiveDownload): void {
    active.pausesInFlight -= 1;
    if (
      active.pausesInFlight === 0 &&
      this.pendingNativePauses.get(active.itemId) === active
    ) {
      this.pendingNativePauses.delete(active.itemId);
    }
  }

  /** True when a newer pause of the same transfer already stored resume data. */
  private hasNewerSnapshot(
    active: ActiveDownload,
    pauseToken: number,
  ): boolean {
    return (active.savedPauseToken ?? 0) > pauseToken;
  }

  /**
   * Stores a successful pause result and returns the resume state to persist.
   * A result without resume data keeps the snapshot we already have and does
   * not claim `savedPauseToken`, so an older pause can still supply one.
   */
  private recordPauseSnapshot(
    active: ActiveDownload,
    pauseToken: number,
    pauseState: DownloadPauseState | undefined,
  ): string | undefined {
    const serialized = serializeDownloadState(pauseState);
    if (pauseState?.resumeData) {
      active.savedPauseToken = pauseToken;
      active.savedPauseState = serialized;
      return serialized;
    }
    const retained =
      active.savedPauseState ??
      this.interruptedPauses.get(active.itemId) ??
      serialized;
    if (retained !== undefined) {
      active.savedPauseState = retained;
    }
    return retained;
  }

  /**
   * `stillOwnsPause` is re-checked before the retry. First writes land in call
   * order (op-sqlite runs one FIFO thread per connection), but a retry could
   * otherwise land after a newer pause persisted its snapshot.
   */
  private async persistSuspendedPause(
    itemId: string,
    resumeData?: string,
    stillOwnsPause: () => boolean = () => true,
  ) {
    if (!stillOwnsPause()) return;
    const applyPersistedState = (updated: boolean) => {
      if (!stillOwnsPause() || !updated) return;
      if (
        resumeData !== undefined ||
        this.interruptedPauses.get(itemId) === undefined
      ) {
        this.interruptedPauses.delete(itemId);
      }
      if (resumeData !== undefined) {
        this.pendingCleanRestarts.delete(itemId);
      }
    };
    try {
      const updated = await markDownloadItemPaused(itemId, resumeData);
      applyPersistedState(updated);
    } catch {
      if (!stillOwnsPause()) return;
      try {
        // Preserve the new native token on retry, not a pre-pause snapshot.
        const updated = await markDownloadItemPaused(itemId, resumeData);
        applyPersistedState(updated);
      } catch (retryError) {
        log.error('Failed to persist suspended download pause', {
          itemId,
          error: retryError,
        });
        if (stillOwnsPause()) {
          const retained = resumeData ?? this.interruptedPauses.get(itemId);
          this.interruptedPauses.set(itemId, retained);
          if (resumeData !== undefined) {
            this.pendingCleanRestarts.delete(itemId);
          }
        }
      }
    }
  }

  async pause(reason: DownloadPauseReason = 'user'): Promise<void> {
    // Promote a transport pause to a user pause so auto-resume will not undo it.
    if (this.state === 'paused' && reason === 'user') {
      this.pauseReason = 'user';
      return;
    }
    if (this.state !== 'downloading') {
      return;
    }
    if (!this.active) {
      // Waiting between items, or still resolving (transport/resolver await).
      this.pauseReason = reason;
      this.state = 'paused';
      // Stop an in-flight URL refresh now; processNext re-queues the item.
      this.resolving?.abort.abort();
      return;
    }
    const previousState = this.state;
    // Captured before the await: cancel()/suspendForAccountSwitch() null out
    // `this.active` and reset `state` while pauseAsync is in flight (#1048).
    const active = this.active;
    const generation = this.sessionGeneration;
    const superseded = (): boolean =>
      active.cancelled === true || generation !== this.sessionGeneration;
    this.pauseReason = reason;
    this.state = 'paused';
    const pauseToken = this.beginNativePause(active);
    try {
      const pauseState = await active.resumable.pauseAsync();
      if (
        active.replacedWhilePausing ||
        this.hasNewerSnapshot(active, pauseToken)
      ) {
        return;
      }
      const effectiveResumeData = this.recordPauseSnapshot(
        active,
        pauseToken,
        pauseState,
      );
      // Preserve late resume data across a switch only while the same
      // attempt still owns the row. An explicit cancel is not a suspension.
      if (generation !== this.sessionGeneration) {
        await this.persistSuspendedPause(
          active.itemId,
          effectiveResumeData,
          () =>
            !active.replacedWhilePausing &&
            !this.hasNewerSnapshot(active, pauseToken),
        );
      } else if (!active.cancelled && this.active === active) {
        const updated = await markDownloadItemPaused(
          active.itemId,
          effectiveResumeData,
        );
        if (
          updated &&
          !active.replacedWhilePausing &&
          !superseded() &&
          this.active === active
        ) {
          if (
            effectiveResumeData !== undefined ||
            this.interruptedPauses.get(active.itemId) === undefined
          ) {
            this.interruptedPauses.delete(active.itemId);
          }
          if (effectiveResumeData !== undefined) {
            this.pendingCleanRestarts.delete(active.itemId);
          }
        }
      }
    } catch (error) {
      log.error('Failed to pause active download', { error });
      if (
        active.pauseToken !== pauseToken ||
        active.replacedWhilePausing ||
        superseded() ||
        this.active !== active
      ) {
        return;
      }
      // The native transfer may still be running — don't report a paused
      // state that doesn't reflect reality.
      this.pauseReason = null;
      this.state = previousState;
    } finally {
      this.endNativePause(active);
    }
  }

  async resume(): Promise<void> {
    if (this.state !== 'paused') {
      return;
    }
    // Claim the resume synchronously, before any await, so overlapping
    // NetInfo evaluations cannot both pass the `paused` guard and call
    // resumeAsync() twice on the same in-flight item.
    const reason = this.pauseReason;
    const generation = this.sessionGeneration;
    const activeBeforeTransport = this.active;
    this.pauseReason = null;
    this.state = 'downloading';

    const canResume = await this.transportAllows();
    if (
      generation !== this.sessionGeneration ||
      (activeBeforeTransport && this.active !== activeBeforeTransport)
    )
      return;
    if (!canResume) {
      // Roll back only if nothing else (cancel()/pause()) changed state while
      // the transport check was in flight.
      if (this.state === 'downloading') {
        this.pauseReason = reason;
        this.state = 'paused';
      }
      log.info('resume() skipped until transport allows transfer');
      return;
    }

    // cancel() or pause() ran while the transport check was in flight.
    if (this.state !== 'downloading') {
      return;
    }

    // Paused with no in-flight resumable (blocked before the next queued item).
    if (!this.active) {
      // A URL refresh aborted by pause() may still be unwinding. Its catch
      // re-queues the item and drives processNext once it sees state is
      // 'downloading' again; starting a second pass here would race it and
      // could leave the re-queued item behind in an idle worker (#886).
      // Resolvers must settle (honour the signal or stay bounded — the draft
      // listing has the 30 s HTTP timeout, sourceUrl items resolve inline).
      if (this.resolving) {
        return;
      }
      await this.processNext();
      return;
    }

    const activeAtStart = this.active;
    // handleItemComplete()/restartOrFail() still own a finished transfer and
    // will drive the queue themselves now that state is 'downloading' again.
    // `settling` covers `rejected`: it is set first and never cleared after.
    if (activeAtStart.settling) {
      return;
    }
    const { itemId, resumable } = activeAtStart;
    let settlingFromResume = false;
    // The original transfer finished while we were awaiting, so its own
    // handleItemComplete() owns the outcome, not this resume attempt.
    const settledByOriginal = (): boolean =>
      !settlingFromResume && activeAtStart.settling;
    try {
      await markDownloadItemDownloading(itemId);
      const resumeOffset = await this.localFileSize(activeAtStart.destPath);
      if (
        activeAtStart.cancelled ||
        activeAtStart.settling ||
        this.active !== activeAtStart ||
        this.state !== 'downloading'
      ) {
        return;
      }
      const result = await resumable.resumeAsync();

      // A concurrent cancel() may have run while resumeAsync() was in
      // flight. cancel() flips `this.state` to 'idle' once it finishes, so
      // that check alone can lose the race — check the flag cancel() set
      // synchronously on this specific download instead.
      if (activeAtStart.cancelled) {
        return;
      }

      if (result) {
        settlingFromResume = true;
        await this.handleItemComplete(itemId, result.uri, undefined, {
          resumed: true,
          resumeOffset,
          result,
        });
      }
    } catch (error) {
      log.error('Failed to resume download', { error, itemId });
      if (activeAtStart.cancelled || settledByOriginal()) {
        return;
      }
      const canTransfer = await this.transportAllows();
      if (this.isSuperseded(activeAtStart) || settledByOriginal()) return;
      if (!canTransfer) {
        await this.pauseAfterTransportLoss(activeAtStart, itemId);
        return;
      }
      try {
        await markDownloadItemFailed(itemId);
      } catch (innerError) {
        log.error('Failed to mark item failed after resume error', {
          error: innerError,
          itemId,
        });
      }
      if (!this.isSuperseded(activeAtStart) && !settledByOriginal()) {
        this.active = null;
        this.idleIfPausedWhenQueueEmpty(activeAtStart.generation);
        await this.processNext(activeAtStart.generation);
      }
    }
  }

  /**
   * `beforeRelease` runs while cancel() still owns the worker, so a broader
   * cancel write (e.g. project-wide) cannot hit a transfer that was waiting to
   * start. Skipped when an account switch takes over. It must not await
   * `start()`, which waits for this cancel.
   */
  async cancel(beforeRelease?: () => Promise<void>): Promise<boolean> {
    if (this.suspending) return false;
    this.cancelRequests += 1;
    // Join the owner: a second pass would see an empty queue and could go
    // idle before the first one has persisted every row. Once the owner has
    // left 'cancelled' its callbacks have already run, so start a new pass.
    if (this.cancelling && this.state === 'cancelled') {
      if (beforeRelease) this.cancelling.beforeRelease.push(beforeRelease);
      return this.cancelling.result;
    }

    let release!: () => void;
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    const callbacks = beforeRelease ? [beforeRelease] : [];
    const cancellation = {
      result: this.runCancel(callbacks),
      released,
      release,
      beforeRelease: callbacks,
    };
    this.cancelling = cancellation;
    try {
      return await cancellation.result;
    } finally {
      if (this.cancelling === cancellation) this.cancelling = null;
      release();
    }
  }

  private async runCancel(
    beforeRelease: (() => Promise<void>)[],
  ): Promise<boolean> {
    const generation = this.sessionGeneration;
    const wasPaused = this.state === 'paused';
    const active = this.active;
    const resolvingClaim = this.resolving;

    // Set synchronously, before any await, so a racing
    // processNext()/resume() continuation always observes it regardless of
    // ordering — see ActiveDownload.cancelled / ResolvingDownload.cancelled.
    if (active) {
      active.cancelled = true;
      active.replacedWhilePausing = true;
      const pending = this.pendingNativePauses.get(active.itemId);
      if (pending) pending.replacedWhilePausing = true;
    }
    if (resolvingClaim) {
      resolvingClaim.cancelled = true;
      resolvingClaim.abort.abort();
    }

    this.state = 'cancelled';
    this.pauseReason = null;
    // A paused clean retry waits in the queue with its row already reset to
    // `queued`, which project cancellation skips, so it is persisted below.
    const queuedCleanRetryIds = new Set(
      this.queue
        .map(item => item.id)
        .filter(
          id =>
            (this.pendingForceRefreshes.has(id) ||
              this.pendingCleanRestarts.has(id)) &&
            id !== active?.itemId &&
            id !== resolvingClaim?.itemId,
        ),
    );
    this.queue = [];
    const stillOwnsCancel = () =>
      generation === this.sessionGeneration &&
      this.active === active &&
      this.state === 'cancelled';

    try {
      if (active) {
        const { itemId, resumable, savedPauseState, rejected } = active;
        const fallbackResumeData = rejected
          ? undefined
          : savedPauseState ?? this.interruptedPauses.get(itemId);
        let persistedResumeData = fallbackResumeData;

        if (wasPaused || rejected) {
          // Already paused or rejected: do not call pauseAsync (native throws
          // "No download object available" when paused, and rejected transfers
          // must not persist their invalid snapshot).
          await markDownloadItemCancelled(itemId, persistedResumeData);
        } else {
          try {
            const pauseState = await resumable.pauseAsync();
            if (!stillOwnsCancel()) return false;
            persistedResumeData =
              serializeDownloadState(pauseState) ?? fallbackResumeData;
            await markDownloadItemCancelled(itemId, persistedResumeData);
          } catch (error) {
            if (!stillOwnsCancel()) return false;
            if (isMissingNativeDownloadObjectError(error)) {
              // Native object already released: cancel still succeeds; retain
              // any previously saved pause state for resume. Do not elevate.
              log.info(
                'Pause skipped on cancel; native download object already gone',
                {
                  itemId,
                  error,
                },
              );
            } else {
              log.error('Failed to pause on cancel', { error, itemId });
            }
            await markDownloadItemCancelled(itemId, persistedResumeData);
          }
        }
        if (stillOwnsCancel()) {
          if (
            persistedResumeData !== undefined ||
            this.interruptedPauses.get(itemId) === undefined
          ) {
            this.interruptedPauses.delete(itemId);
          }
          if (persistedResumeData !== undefined) {
            this.pendingCleanRestarts.delete(itemId);
          }
        }
      } else if (resolvingClaim?.isCleanRetry) {
        // Write after the in-flight reset, or its `queued` would win. The
        // restart markers stay set so a later Resume retries cleanly.
        await resolvingClaim.cleanReset;
        if (!stillOwnsCancel()) return false;
        await markDownloadItemCancelled(resolvingClaim.itemId);
      }
      // Restart markers stay set here too, so a later Resume retries cleanly.
      for (const id of queuedCleanRetryIds) {
        if (!stillOwnsCancel()) return false;
        await markDownloadItemCancelled(id);
      }
      // Still 'cancelled' here, so auto-resume keeps skipping. An overlapping
      // cancel() may append while an earlier callback is awaited.
      for (const callback of beforeRelease) {
        if (!stillOwnsCancel()) return false;
        await callback();
      }
      return stillOwnsCancel();
    } finally {
      // A previous account's native pause or SQLite write may complete after
      // the suspension barrier and a new account has installed its transfer.
      if (stillOwnsCancel()) {
        this.active = null;
        if (resolvingClaim) this.clearResolving(resolvingClaim);
        this.state = 'idle';
      }
    }
  }

  /**
   * Account switch (#1048): stop the in-flight transfer without discarding
   * it. The active row is persisted as `paused` with its resume data (so the
   * previous account can pick it back up), the in-memory queue is dropped and
   * the worker returns to `idle` so the next account can `start()`. Unlike
   * `cancel()` no row is marked `cancelled` and no progress is cleared.
   *
   * The `cancelled` flags are set synchronously, before any await, so a late
   * downloadAsync()/resumeAsync() completion or progress callback for the
   * previous account's item cannot mark it completed or advance the queue.
   */
  suspendForAccountSwitch(): Promise<void> {
    if (this.suspending) {
      return this.suspending;
    }
    // Bumped synchronously so every continuation already in flight is stale
    // before the first await below, and `start()` waits on `suspending`.
    this.sessionGeneration += 1;
    const run = this.runSuspendForAccountSwitch()
      .catch(error => {
        // Never reject: start()/enqueueAdditional() wait on this promise.
        log.error('Account-switch suspension failed', { error });
      })
      // A retry reuses the destination path, so a late deletion of the
      // rejected file must not outlive the barrier.
      .then(() => this.waitForRejectedDeletions())
      .finally(() => {
        if (this.suspending === run) {
          this.suspending = null;
        }
      });
    this.suspending = run;
    // The switch now owns the worker; waiting starts move on to its barrier.
    this.cancelling?.release();
    this.cancelling = null;
    return run;
  }

  private async runSuspendForAccountSwitch(): Promise<void> {
    if (this.state === 'idle' && !this.active && !this.resolving) {
      this.queue = [];
      return;
    }
    const wasPaused = this.state === 'paused';
    const wasUserPaused = wasPaused && this.pauseReason === 'user';
    if (wasUserPaused) {
      for (const item of this.queue) this.userPausedItemIds.add(item.id);
      if (this.active && !this.active.completing)
        this.userPausedItemIds.add(this.active.itemId);
      if (this.resolving && !this.resolving.completing)
        this.userPausedItemIds.add(this.resolving.itemId);
    }
    const active = this.active;
    const resolvingClaim = this.resolving;

    if (active) {
      active.cancelled = true;
    }
    if (resolvingClaim) {
      resolvingClaim.cancelled = true;
      resolvingClaim.abort.abort();
    }

    this.state = 'cancelled';
    this.pauseReason = null;
    this.queue = [];

    try {
      if (active) {
        if (active.completing && active.completingWrite) {
          let completed = false;
          try {
            await active.completingWrite;
            completed = true;
          } catch (error) {
            log.error(
              'Failed to persist completed download during account switch',
              { error, itemId: active.itemId },
            );
          }
          if (!completed) {
            if (wasUserPaused) {
              this.userPausedItemIds.add(active.itemId);
            }
            const { itemId, rejected } = active;
            const resumeData = rejected
              ? undefined
              : active.savedPauseState ?? this.interruptedPauses.get(itemId);
            await this.persistSuspendedPause(itemId, resumeData);
          }
        } else {
          const { itemId, resumable, rejected } = active;
          let resumeData = rejected
            ? undefined
            : active.savedPauseState ?? this.interruptedPauses.get(itemId);
          if (!wasPaused && !rejected) {
            // Takes a token like any other pause, so an older pause that
            // resolves late cannot overwrite the snapshot persisted here.
            const pauseToken = this.beginNativePause(active);
            try {
              const pauseState = await resumable.pauseAsync();
              resumeData = this.recordPauseSnapshot(
                active,
                pauseToken,
                pauseState,
              );
            } catch (error) {
              // An older pause may have stored its snapshot meanwhile.
              resumeData = active.savedPauseState ?? resumeData;
              if (!isMissingNativeDownloadObjectError(error)) {
                log.error('Failed to pause on account switch', {
                  error,
                  itemId,
                });
              }
            } finally {
              this.endNativePause(active);
            }
          }
          // An older pause that stores its snapshot during this write persists
          // it itself; do not retry the outdated one over it.
          const persistedToken = active.savedPauseToken;
          await this.persistSuspendedPause(
            itemId,
            resumeData,
            () => active.savedPauseToken === persistedToken,
          );
        }
      } else if (resolvingClaim?.completing && resolvingClaim.completingWrite) {
        let completed = false;
        try {
          await resolvingClaim.completingWrite;
          completed = true;
        } catch (error) {
          log.error(
            'Failed to persist completed inline download during account switch',
            { error, itemId: resolvingClaim.itemId },
          );
        }
        if (!completed) {
          if (wasUserPaused) {
            this.userPausedItemIds.add(resolvingClaim.itemId);
          }
          await this.persistSuspendedPause(resolvingClaim.itemId);
        }
      } else if (resolvingClaim?.markingInlineDownloading) {
        // The inline write has no native resumable, but its SQLite row must
        // be returned to a state the old account can pick up.
        await resolvingClaim.markingInlineDownloading;
        await this.persistSuspendedPause(resolvingClaim.itemId);
      }
    } finally {
      this.active = null;
      if (resolvingClaim) {
        this.clearResolving(resolvingClaim);
      }
      this.restarts.clear();
      this.state = 'idle';
    }
  }

  /**
   * True when a text item carries its content inline as `serializedContent`
   * (Translation Notes/Words shipped in the manifest). Text items WITHOUT
   * inline content (e.g. commentary `.json` / `.pdf` members that only have a
   * `sourceUrl`) must go through the resolver/resumable-download path instead.
   * `typeof === 'string'` also rejects `null`, which SQLite-rehydrated queue
   * rows may carry for a missing column.
   */
  private hasInlineContent(item: DownloadQueueItem): boolean {
    return item.kind === 'text' && typeof item.serializedContent === 'string';
  }

  /**
   * After an await during resolve/setup: abort without recreating cache when
   * dropItems/cancel marked the shifted item cancelled; otherwise re-queue if
   * the session left `downloading`.
   */
  private async abandonResolvingItem(
    next: DownloadQueueItem,
    claim: ResolvingDownload,
  ): Promise<'aborted' | 'requeued' | 'continue'> {
    if (this.isResolvingCancelled(claim)) {
      this.clearResolving(claim);
      if (this.state === 'downloading') {
        await this.processNext(claim.generation);
      }
      return 'aborted';
    }
    if (this.state !== 'downloading') {
      this.queue.unshift(next);
      this.clearResolving(claim);
      return 'requeued';
    }
    return 'continue';
  }

  /**
   * Text items with inline `serializedContent` in the manifest have no
   * sourceUrl to fetch. Write the content straight to disk and mark complete,
   * bypassing the resolver/resumable-download path (#51 / download-queue text
   * item bug). Text items with only a `sourceUrl` are NOT handled here — see
   * hasInlineContent() and processNext().
   */
  private async processTextItem(
    next: DownloadQueueItem,
    claim: ResolvingDownload,
  ): Promise<void> {
    try {
      if (next.serializedContent === undefined) {
        throw new Error(
          `No serializedContent configured for text item ${next.id}.`,
        );
      }
      await ensureDownloadsDir(next.projectId ?? 0);
      if ((await this.abandonResolvingItem(next, claim)) !== 'continue') {
        return;
      }
      const destPath =
        next.localFilePath ??
        downloadResourcePath(
          next.projectId ?? 0,
          next.id,
          next.fileExt ?? 'json',
        );
      claim.markingInlineDownloading = markDownloadItemDownloading(next.id);
      await claim.markingInlineDownloading;
      if ((await this.abandonResolvingItem(next, claim)) !== 'continue') {
        return;
      }
      await FileSystem.writeAsStringAsync(destPath, next.serializedContent);
      if ((await this.abandonResolvingItem(next, claim)) !== 'continue') {
        return;
      }
      await this.handleItemComplete(next.id, destPath, claim);
    } catch (error) {
      log.error('Failed to write text item', { error, itemId: next.id });
      if (this.isResolvingCancelled(claim)) {
        this.clearResolving(claim);
        if (this.state === 'downloading') {
          await this.processNext(claim.generation);
        }
        return;
      }
      try {
        await markDownloadItemFailed(next.id);
      } catch (innerError) {
        log.error('Failed to mark item failed after text write error', {
          error: innerError,
          itemId: next.id,
        });
      }
      this.clearResolving(claim);
      this.idleIfPausedWhenQueueEmpty(claim.generation);
      await this.processNext(claim.generation);
    }
  }

  private async processNext(
    generation: number = this.sessionGeneration,
  ): Promise<void> {
    // A continuation from before an account switch must not drive the
    // queue of the session that replaced it (#1048).
    if (generation !== this.sessionGeneration) {
      return;
    }
    if (this.state !== 'downloading') {
      return;
    }
    let next = this.queue.shift();
    if (!next) {
      this.state = 'idle';
      return;
    }

    const oldPause = this.pendingNativePauses.get(next.id);
    if (oldPause) oldPause.replacedWhilePausing = true;
    const needsCleanRestart = this.pendingCleanRestarts.has(next.id);
    if (needsCleanRestart) {
      next = { ...next, resumeData: undefined, progress: 0 };
    } else if (this.interruptedPauses.has(next.id)) {
      const resumeData = this.interruptedPauses.get(next.id);
      next = { ...next, resumeData: resumeData ?? next.resumeData };
    }

    // Claim immediately so dropItems/enqueueAdditional see this id before
    // transport/resolver awaits assign `this.active`. Track by object identity
    // so a cancelled claim cannot clear/cancel a newer claim for the same id.
    const attempt = (this.itemAttempts.get(next.id) ?? 0) + 1;
    this.itemAttempts.set(next.id, attempt);
    const claim: ResolvingDownload = {
      itemId: next.id,
      generation,
      attempt,
      cancelled: false,
      abort: new AbortController(),
      isCleanRetry:
        needsCleanRestart || this.pendingForceRefreshes.has(next.id),
    };
    this.resolving = claim;

    if (!(await this.transportAllows())) {
      if (this.isResolvingCancelled(claim)) {
        this.clearResolving(claim);
        if (this.state === 'downloading') {
          await this.processNext(generation);
        }
        return;
      }
      log.info('Transport blocked before next download item; pausing queue', {
        itemId: next.id,
      });
      this.queue.unshift(next);
      this.clearResolving(claim);
      // Do not overwrite a concurrent user pause reason.
      if (this.state === 'downloading') {
        this.pauseReason = 'transport';
        this.state = 'paused';
      }
      return;
    }

    const afterTransport = await this.abandonResolvingItem(next, claim);
    if (afterTransport !== 'continue') {
      return;
    }

    if (needsCleanRestart) {
      let cleared = false;
      try {
        const reset = clearDownloadItemResumeState(next.id, {
          includeCancelled: true,
        });
        claim.cleanReset = reset.then(
          () => undefined,
          () => undefined,
        );
        cleared = await reset;
      } catch (error) {
        log.error('Failed to clear resume state before restart', {
          error,
          itemId: next.id,
        });
      }
      const afterReset = await this.abandonResolvingItem(next, claim);
      if (afterReset !== 'continue') {
        return;
      }
      if (cleared && generation === this.sessionGeneration) {
        this.pendingCleanRestarts.delete(next.id);
        this.interruptedPauses.delete(next.id);
      }
    }

    // Only inline-content text items are written directly. Text items that
    // only have a sourceUrl fall through to the resolver/resumable path below.
    if (this.hasInlineContent(next)) {
      await this.processTextItem(next, claim);
      return;
    }

    // A pause() + resume() while transportAllows() or clearDownloadItemResumeState()
    // was in flight can abort claim.abort.signal while leaving state === 'downloading'.
    // Retry immediately with a fresh AbortController instead of invoking resolver
    // with an already-aborted signal. A dropped/cancelled claim aborts the same
    // signal but must not come back: skip it and advance the remaining work.
    if (claim.abort.signal.aborted) {
      if (!this.isResolvingCancelled(claim)) {
        this.queue.unshift(next);
      }
      this.clearResolving(claim);
      if (this.state === 'downloading') {
        await this.processNext(generation);
      }
      return;
    }

    let activeAtStart: ActiveDownload | undefined;
    try {
      const saved = parseDownloadState(next.resumeData);
      const needsForceRefresh =
        this.restarts.has(next.id) ||
        needsCleanRestart ||
        this.pendingForceRefreshes.has(next.id);
      const { url, ext } = await this.resolver(next, {
        signal: claim.abort.signal,
        ...(needsForceRefresh ? { forceRefresh: true } : {}),
      });

      const afterResolve = await this.abandonResolvingItem(next, claim);
      if (afterResolve !== 'continue') {
        return;
      }

      await ensureDownloadsDir(next.projectId ?? 0);
      const afterDir = await this.abandonResolvingItem(next, claim);
      if (afterDir !== 'continue') {
        return;
      }

      const destPath =
        saved?.fileUri ??
        next.localFilePath ??
        downloadResourcePath(next.projectId ?? 0, next.id, ext);

      // Prefer a freshly resolved URL so short-lived SAS links (#508 draft
      // audio, 15 min) can refresh on transfer/retry while resumeData + dest
      // path keep completed/partial bytes.
      const resumable = FileSystem.createDownloadResumable(
        url,
        destPath,
        // md5 of the final file lets us check an S3 single-part ETag /
        // Content-MD5 when the server exposes one.
        saved?.options ?? { md5: true },
        progress => {
          if (!activeAtStart || this.isSuperseded(activeAtStart, claim)) return;
          const { totalBytesWritten, totalBytesExpectedToWrite } = progress;
          if (totalBytesExpectedToWrite > 0) {
            updateDownloadItemProgress(
              next.id,
              totalBytesWritten / totalBytesExpectedToWrite,
            ).catch(error => {
              log.error('Failed to persist download progress', {
                error,
                itemId: next.id,
              });
            });
          }
        },
        saved?.resumeData,
      );

      const afterCreate = await this.abandonResolvingItem(next, claim);
      if (afterCreate !== 'continue') {
        return;
      }

      activeAtStart = {
        itemId: next.id,
        generation,
        attempt: claim.attempt,
        item: next,
        destPath,
        resumable,
        pauseToken: 0,
        pausesInFlight: 0,
        settling: false,
        cancelled: this.isResolvingCancelled(claim),
      };
      this.active = activeAtStart;
      this.clearResolving(claim);
      if (activeAtStart.cancelled) {
        this.active = null;
        if (this.state === 'downloading') {
          await this.processNext(generation);
        }
        return;
      }
      // Only now: until `active` exists a pause() re-queues the item, and
      // cancel() / the next retry still need the marker to recognise it.
      this.pendingForceRefreshes.delete(next.id);
      await markDownloadItemDownloading(next.id);
      if (activeAtStart.cancelled) {
        return;
      }
      const shouldResume = Boolean(saved?.resumeData);
      // Offset Expo will request (`Range: bytes=<file length>-`); validated
      // against the 206 Content-Range so a server that ignored Range, or an
      // object that changed size, cannot publish a corrupt file.
      const resumeOffset = shouldResume
        ? await this.localFileSize(destPath)
        : undefined;
      if (
        activeAtStart.cancelled ||
        this.active !== activeAtStart ||
        this.state !== 'downloading'
      ) {
        return;
      }
      const result = shouldResume
        ? await resumable.resumeAsync()
        : await resumable.downloadAsync();
      // A concurrent cancel() may have run while the transfer was in
      // flight. cancel() flips `this.state` to 'idle' once it finishes, so
      // that check alone can lose the race — check the flag cancel() set
      // synchronously on this specific download instead.
      if (activeAtStart.cancelled) {
        return;
      }
      // A finished transfer should complete even if pause() raced — otherwise
      // pauseAsync failure can leave a stuck downloading+active state.
      if (result) {
        await this.handleItemComplete(next.id, result.uri, claim, {
          resumed: shouldResume,
          resumeOffset,
          result,
        });
      }
    } catch (error) {
      const wasCancelled =
        activeAtStart?.cancelled === true || this.isResolvingCancelled(claim);
      const pausedDuringResolve =
        !wasCancelled && !activeAtStart && claim.abort.signal.aborted;
      if (pausedDuringResolve) {
        log.info('Download URL refresh aborted by pause; item re-queued', {
          itemId: next.id,
        });
      } else {
        log.error('Failed to download item', { error, itemId: next.id });
      }
      if (wasCancelled) {
        this.clearResolving(claim);
        // dropItems on active already advances; resolving-only cancel must.
        if (!activeAtStart && this.state === 'downloading') {
          await this.processNext(generation);
        }
        return;
      }
      // pause() aborted the resolver (not a cancel): the item is still wanted,
      // re-queue it instead of marking it failed (#886).
      if (pausedDuringResolve) {
        this.queue.unshift(next);
        this.clearResolving(claim);
        // resume() may already have run and deferred to this claim; keep the
        // queue moving if nothing else owns it.
        if (this.state === 'downloading' && !this.active && !this.resolving) {
          await this.processNext(generation);
        }
        return;
      }
      const canTransfer = await this.transportAllows();
      if (
        generation !== this.sessionGeneration ||
        this.isResolvingCancelled(claim) ||
        (activeAtStart && this.isSuperseded(activeAtStart, claim))
      ) {
        this.clearResolving(claim);
        return;
      }
      if (!canTransfer) {
        if (!activeAtStart) {
          this.queue.unshift(next);
          this.clearResolving(claim);
          if (this.state === 'downloading') {
            this.pauseReason = 'transport';
            this.state = 'paused';
          }
          return;
        }
        await this.pauseAfterTransportLoss(activeAtStart, next.id);
        return;
      }
      try {
        await markDownloadItemFailed(next.id);
      } catch (innerError) {
        log.error('Failed to mark item failed after download error', {
          error: innerError,
          itemId: next.id,
        });
      }
      // cancel()/dropItems() took over during the write and will clear `active`
      // and settle the state; clearing it here would strand cancel() (#1048).
      if (activeAtStart && this.isSuperseded(activeAtStart)) {
        this.clearResolving(claim);
        return;
      }
      if (activeAtStart) this.active = null;
      this.clearResolving(claim);
      this.idleIfPausedWhenQueueEmpty(generation);
      await this.processNext(generation);
    }
  }

  /**
   * Persist a pause (with resume data when possible) instead of marking the
   * item failed when the link no longer allows transfer (#619).
   */
  private async pauseAfterTransportLoss(
    active: ActiveDownload | undefined,
    itemId: string,
  ): Promise<void> {
    // Preserve an intentional UI pause if it won the race.
    if (this.state === 'paused' && this.pauseReason === 'user') {
      if (!active) {
        return;
      }
    } else {
      this.pauseReason = 'transport';
      this.state = 'paused';
    }
    if (!active) {
      return;
    }
    // A failed completion write lands here with nothing left settling; a
    // later resume() must be able to pick this transfer up again, and pauses
    // must persist its token. A rejected transfer stays with restartOrFail().
    if (!active.rejected) {
      active.settling = false;
      active.replacedWhilePausing = false;
      // Otherwise an account switch after resume() would await the old failed
      // write instead of pausing the running native transfer.
      active.completing = false;
      active.completingWrite = undefined;
    }
    const pauseToken = this.beginNativePause(active);
    try {
      const pauseState = await active.resumable.pauseAsync();
      if (
        active.replacedWhilePausing ||
        this.hasNewerSnapshot(active, pauseToken)
      ) {
        return;
      }
      const effectiveResumeData = this.recordPauseSnapshot(
        active,
        pauseToken,
        pauseState,
      );
      if (active.generation !== this.sessionGeneration) {
        await this.persistSuspendedPause(
          itemId,
          effectiveResumeData,
          () =>
            !active.replacedWhilePausing &&
            !this.hasNewerSnapshot(active, pauseToken),
        );
      } else if (!this.isSuperseded(active)) {
        const updated = await markDownloadItemPaused(
          itemId,
          effectiveResumeData,
        );
        if (
          updated &&
          !active.replacedWhilePausing &&
          active.generation === this.sessionGeneration &&
          !this.isSuperseded(active)
        ) {
          if (
            effectiveResumeData !== undefined ||
            this.interruptedPauses.get(itemId) === undefined
          ) {
            this.interruptedPauses.delete(itemId);
          }
          if (effectiveResumeData !== undefined) {
            this.pendingCleanRestarts.delete(itemId);
          }
        }
      }
    } catch (pauseError) {
      if (active.replacedWhilePausing || this.isSuperseded(active)) return;
      log.warn(
        'pauseAsync failed after transport loss; marking paused anyway',
        {
          error: pauseError,
          itemId,
        },
      );
      try {
        const fallbackResumeData =
          active.savedPauseState ?? this.interruptedPauses.get(itemId);
        if (fallbackResumeData !== undefined) {
          active.savedPauseState = fallbackResumeData;
        }
        const updated = await markDownloadItemPaused(
          itemId,
          fallbackResumeData,
        );
        if (
          updated &&
          !active.replacedWhilePausing &&
          active.generation === this.sessionGeneration &&
          !this.isSuperseded(active)
        ) {
          if (
            fallbackResumeData !== undefined ||
            this.interruptedPauses.get(itemId) === undefined
          ) {
            this.interruptedPauses.delete(itemId);
          }
          if (fallbackResumeData !== undefined) {
            this.pendingCleanRestarts.delete(itemId);
          }
        }
      } catch (innerError) {
        log.error('Failed to mark item paused after transport loss', {
          error: innerError,
          itemId,
        });
      }
    } finally {
      this.endNativePause(active);
    }
  }

  private async localFileSize(uri: string): Promise<number | undefined> {
    try {
      const info = await FileSystem.getInfoAsync(uri);
      return info.exists ? info.size : undefined;
    } catch (error) {
      log.warn('Could not stat download destination', { error, uri });
      return undefined;
    }
  }

  /** Never rejects. Registered synchronously so an account switch can wait for it. */
  private deleteRejectedFile(uri: string, itemId: string): Promise<void> {
    const remove = async (): Promise<void> => {
      try {
        await FileSystem.deleteAsync(uri, { idempotent: true });
      } catch (error) {
        log.warn('Failed to delete rejected download bytes', { error, itemId });
      }
    };
    const deletion = remove().finally(() => {
      this.pendingRejectedDeletions.delete(deletion);
    });
    this.pendingRejectedDeletions.add(deletion);
    return deletion;
  }

  /** Loops so a deletion that starts while waiting is covered too. */
  private async waitForRejectedDeletions(): Promise<void> {
    while (this.pendingRejectedDeletions.size > 0) {
      await Promise.all(this.pendingRejectedDeletions);
    }
  }

  /**
   * Handle a rejected transfer result. `restart`: delete the
   * untrustworthy bytes, clear persisted resume state and put the item back
   * at the head of the queue so the next pass re-resolves a fresh URL and
   * downloads from scratch — bounded by MAX_DOWNLOAD_RESTARTS_PER_ITEM, beyond
   * which the item is marked failed. `fail`: delete the bytes and mark failed
   * without spending a restart.
   *
   * Re-checks cancellation after every await: cancel()/dropItems() may have
   * marked the row cancelled or purged it meanwhile, in which case nothing
   * may be written, re-queued or advanced here (those paths already advance
   * the queue).
   */
  private async restartOrFail(
    active: ActiveDownload,
    outcome: Extract<DownloadValidationOutcome, { ok: false }>,
    claim?: ResolvingDownload,
  ): Promise<void> {
    active.replacedWhilePausing = true;
    active.rejected = true;
    active.savedPauseState = undefined;
    const { itemId, destPath: uri, item } = active;
    this.interruptedPauses.delete(itemId);
    const spent = this.restarts.get(itemId) ?? 0;
    const canRestart =
      outcome.action === 'restart' && spent < MAX_DOWNLOAD_RESTARTS_PER_ITEM;
    if (canRestart) {
      this.pendingCleanRestarts.add(itemId);
      this.pendingForceRefreshes.add(itemId);
    }
    log.warn('Download result rejected', {
      itemId,
      reason: `${outcome.action}: ${outcome.reason}`,
      restartsSpent: spent,
      willRestart: canRestart,
    });
    await this.deleteRejectedFile(uri, itemId);
    if (this.isSuperseded(active, claim)) return;

    if (canRestart) {
      this.restarts.set(itemId, spent + 1);
      let resumeStateCleared = false;
      try {
        resumeStateCleared = await clearDownloadItemResumeState(itemId);
      } catch (error) {
        log.error('Failed to clear resume state before restart', {
          error,
          itemId,
        });
      }
      if (this.isSuperseded(active, claim)) return;
      this.interruptedPauses.delete(itemId);
      if (resumeStateCleared) {
        this.pendingCleanRestarts.delete(itemId);
      } else {
        this.pendingCleanRestarts.add(itemId);
      }
      this.queue.unshift({
        ...item,
        resumeData: undefined,
        progress: 0,
        status: 'queued',
      });
    } else {
      try {
        await markDownloadItemFailed(itemId);
        if (!this.isSuperseded(active, claim)) {
          this.interruptedPauses.delete(itemId);
          this.pendingForceRefreshes.delete(itemId);
        }
      } catch (error) {
        log.error('Failed to mark rejected download as failed', {
          error,
          itemId,
        });
      }
      if (this.isSuperseded(active, claim)) return;
    }
    this.active = null;
    if (claim) {
      this.clearResolving(claim);
    }
    this.idleIfPausedWhenQueueEmpty(active.generation);
    await this.processNext(active.generation);
  }

  /**
   * If `pause()` raced the final item's completion or terminal failure, clear
   * the empty paused state so the singleton returns to `'idle'` instead of
   * wedging future downloads. Remaining queued items stay paused.
   */
  private idleIfPausedWhenQueueEmpty(generation: number): void {
    if (
      generation === this.sessionGeneration &&
      this.state === 'paused' &&
      !this.active &&
      !this.resolving &&
      this.queue.length === 0
    ) {
      this.state = 'idle';
      this.pauseReason = null;
    }
  }

  /**
   * True when cancel()/dropItems() took over this transfer while we were
   * awaiting: the active slot was cancelled or replaced, or the resolving
   * claim was cancelled. Callers must then return without touching queue,
   * DB or `processNext`.
   */
  private isSuperseded(
    active: ActiveDownload,
    claim?: ResolvingDownload,
  ): boolean {
    if (active.cancelled || this.active !== active) return true;
    if (claim && this.isResolvingCancelled(claim)) {
      this.clearResolving(claim);
      return true;
    }
    return false;
  }

  private async handleItemComplete(
    itemId: string,
    uri: string,
    claim?: ResolvingDownload,
    evidence?: TransferEvidence,
  ): Promise<void> {
    // Captured before any await: cancel()/suspendForAccountSwitch() null out
    // `this.active`, so later checks must also look at this object (#1048).
    const startedActive =
      this.active?.itemId === itemId ? this.active : undefined;
    if (startedActive) {
      startedActive.settling = true;
    }
    const generation =
      claim?.generation ?? startedActive?.generation ?? this.sessionGeneration;
    // Cancelled flag or a newer session (account switch) fences this result.
    const startedActiveCancelled = (): boolean =>
      startedActive?.cancelled === true ||
      generation !== this.sessionGeneration;
    if (this.active?.itemId === itemId && this.active.cancelled === true) {
      return;
    }
    if (claim && this.isResolvingCancelled(claim)) {
      this.clearResolving(claim);
      if (this.state === 'downloading') {
        await this.processNext(generation);
      }
      return;
    }
    if (startedActive) {
      startedActive.replacedWhilePausing = true;
    }
    const fileSize = await this.localFileSize(uri);
    if (startedActiveCancelled()) {
      return;
    }
    if (this.active?.itemId === itemId && this.active.cancelled === true) {
      // dropItems/cancel on active already advances the queue.
      return;
    }
    if (claim && this.isResolvingCancelled(claim)) {
      this.clearResolving(claim);
      if (this.state === 'downloading') {
        await this.processNext(generation);
      }
      return;
    }

    const active = this.active?.itemId === itemId ? this.active : undefined;
    let finalBytes = fileSize;
    if (evidence && active) {
      const outcome = validateDownloadResult({
        status: evidence.result.status,
        headers: evidence.result.headers,
        resumed: evidence.resumed,
        resumeOffset: evidence.resumeOffset,
        expectedTotalBytes: exactExpectedBytes(active.item),
        fileSize,
        fileMd5: evidence.result.md5,
        kind: active.item.kind,
      });
      if (!outcome.ok) {
        await this.restartOrFail(active, outcome, claim);
        return;
      }
      finalBytes = outcome.finalBytes;
    } else if (fileSize === undefined || fileSize === 0) {
      // Inline text write produced nothing — never publish an empty file.
      // There is no network transfer to restart; mark failed so the user can
      // retry instead of consuming the empty file.
      log.warn('Download result rejected', {
        itemId,
        reason: 'fail: empty local write',
      });
      if (startedActiveCancelled()) return;
      if (claim && this.isResolvingCancelled(claim)) {
        this.clearResolving(claim);
        return;
      }
      try {
        await markDownloadItemFailed(itemId);
      } catch (error) {
        log.error('Failed to mark empty download as failed', { error, itemId });
      }
      if (!claim || this.resolving !== claim) {
        return;
      }
      this.clearResolving(claim);
      this.idleIfPausedWhenQueueEmpty(generation);
      if (this.state === 'downloading') {
        await this.processNext(generation);
      }
      return;
    }

    if (active) {
      let expectedHash: unknown;
      try {
        const metadata = JSON.parse(
          active.item.serializedContent ?? '{}',
        ) as Record<string, unknown>;
        expectedHash = metadata.expectedContentHash;
      } catch {
        // Non-draft/legacy queue entries need not carry a digest.
      }
      if (isSha256Hex(expectedHash)) {
        try {
          const actualHash = await sha256File(uri, {
            size: finalBytes,
            shouldAbort: () => this.isSuperseded(active, claim),
          });
          if (this.isSuperseded(active, claim)) return;
          if (actualHash !== expectedHash.toLowerCase()) {
            await this.restartOrFail(
              active,
              {
                ok: false,
                action: 'restart',
                reason: 'audio content hash mismatch',
              },
              claim,
            );
            return;
          }
        } catch {
          if (this.isSuperseded(active, claim)) return;
          await this.restartOrFail(
            active,
            {
              ok: false,
              action: 'fail',
              reason: 'audio content hash could not be verified',
            },
            claim,
          );
          return;
        }
      }
    }
    if (active && this.isSuperseded(active, claim)) return;
    if (startedActiveCancelled()) return;
    if (claim && this.isResolvingCancelled(claim)) {
      this.clearResolving(claim);
      return;
    }
    const attempt = startedActive?.attempt ?? claim?.attempt;
    const completingWrite = markDownloadItemCompleted(
      itemId,
      uri,
      finalBytes,
    ).then(() => {
      const isLatestAttempt =
        attempt !== undefined && this.itemAttempts.get(itemId) === attempt;
      if (isLatestAttempt) {
        this.restarts.delete(itemId);
        this.interruptedPauses.delete(itemId);
        this.pendingCleanRestarts.delete(itemId);
        this.pendingForceRefreshes.delete(itemId);
      }
    });
    if (startedActive) {
      startedActive.completing = true;
      startedActive.completingWrite = completingWrite;
    }
    if (claim) {
      claim.completing = true;
      claim.completingWrite = completingWrite;
    }
    await completingWrite;
    const stillOwnsSlot =
      startedActive !== undefined
        ? this.active === startedActive && !startedActive.cancelled
        : claim !== undefined && this.resolving === claim;
    if (!stillOwnsSlot) {
      return;
    }
    if (startedActive) {
      this.active = null;
    }
    if (claim) {
      this.clearResolving(claim);
    }
    this.idleIfPausedWhenQueueEmpty(generation);
    await this.processNext(generation);
  }
}
