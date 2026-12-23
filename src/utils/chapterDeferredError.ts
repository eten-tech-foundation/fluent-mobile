/**
 * Thrown by a chapter upload pass that left takes deferred without failing
 * any, for example an account whose project membership could not be confirmed
 * (#855). The orchestrator keeps uploading the remaining chapters and decides
 * after the loop: no `complete` is emitted while takes are deferred, and
 * `reason` says whether the active account's bounded retry can help.
 */
export const CHAPTER_UPLOAD_DEFERRED_ERROR_NAME = 'ChapterUploadDeferredError';

/**
 * - `retry`: a later session may upload the active account's takes; uses the
 *   active account's retry budget.
 * - `stage_order`: the remaining takes wait for another account's earlier
 *   stage advance on the chapter (#854).
 * - `other_account`: only another account's work is left. It never uses the
 *   active account's retry budget; `otherRetryOwners` lists the accounts a
 *   retry may still help, each on its own budget.
 */
export type ChapterDeferralReason = 'retry' | 'stage_order' | 'other_account';

export class ChapterUploadDeferredError extends Error {
  constructor(
    message: string,
    readonly reason: ChapterDeferralReason = 'retry',
    /** Other accounts whose work here failed in a way a retry may fix. */
    readonly otherRetryOwners: readonly number[] = [],
  ) {
    super(message);
    this.name = CHAPTER_UPLOAD_DEFERRED_ERROR_NAME;
  }
}

export function isChapterUploadDeferredError(
  error: unknown,
): error is ChapterUploadDeferredError {
  return (
    error instanceof Error && error.name === CHAPTER_UPLOAD_DEFERRED_ERROR_NAME
  );
}

/** Queued work failed, with the accounts it belongs to (#854). */
export class UploadWorkFailedError extends Error {
  constructor(
    message: string,
    /** Other accounts whose work failed in a way a retry may fix. */
    readonly otherRetryOwners: readonly number[],
    /** False when only other accounts' work failed. */
    readonly activeAccountFailed: boolean,
  ) {
    super(message);
    this.name = 'UploadWorkFailedError';
  }
}

/** Other accounts to retry for `error`; none when it names no account. */
export function otherRetryOwnersOf(error: unknown): readonly number[] {
  return error instanceof UploadWorkFailedError ||
    isChapterUploadDeferredError(error)
    ? error.otherRetryOwners
    : [];
}
