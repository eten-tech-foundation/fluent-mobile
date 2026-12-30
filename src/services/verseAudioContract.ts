import { isApiError } from '../types/api/errors';
import {
  verseAudioBlobKey,
  type VerseAudioConflictStatus,
  type VerseAudioListResponse,
  type VerseAudioResponse,
  type VerseAudioTakeResponse,
} from '../types/api/verseAudio';
import { createApiError } from './apiError';

/**
 * How #100's upload worker should treat a finished verse-audio upload attempt.
 * Aligns with `ApiError.isRetryable` / `isTerminal`, with `503` treated as
 * terminal (storage unconfigured — retrying will not help).
 */
export type VerseAudioUploadClientOutcome =
  | { kind: 'uploaded'; blobKey: string; recordingId: number }
  | {
      kind: 'failed';
      message: string;
      /** Terminal client/config error — do not retry. */
      retryable: false;
    }
  | {
      kind: 'retryable';
      message: string;
      /** Network (status 0), 409 CAS race, or other 5xx — backoff and retry. */
      retryable: true;
      /** Current server version token from 409 response (for retry with updated token). */
      currentVersionToken?: number;
    };

/** Persist into local `recordings.blob_key` (matches server `audioBlobName`). */
export function blobKeyFromVerseAudioResponse(
  response: VerseAudioResponse,
): string {
  return verseAudioBlobKey(response.projectUnitId, response.bibleTextId);
}

/**
 * Server take id from a PUT response (fluent-api#465 / #716). Prefers
 * `takeId`. Without it (API not yet deployed), `activeTakeId` is this take
 * only when the upload activated it; otherwise the id is unknown.
 */
export function takeIdFromVerseAudioResponse(
  response: VerseAudioResponse,
  activated: boolean,
): number | null {
  if (isFiniteNumber(response.takeId)) {
    return response.takeId;
  }
  if (activated && isFiniteNumber(response.activeTakeId)) {
    return response.activeTakeId;
  }
  return null;
}

/**
 * What an activating PUT's 200 says about the requested activation.
 * - `activated`: the returned take is the unit's active take.
 * - `conflicted`: the unit is in conflict (existing conflict handling).
 * - `stored_not_active`: the bytes are stored as `takeId`, but another take
 *   stayed active and the unit is not in conflict. The server kept the take as
 *   an alternate: stored, not a selection. The upload worker treats it as
 *   uploaded (#1094).
 * - `unverified`: no `takeId` (pre-#465 API) or no active take, so activation
 *   cannot be distinguished from storage; callers keep the legacy treatment.
 */
export type ActivationResponseState =
  | 'activated'
  | 'conflicted'
  | 'stored_not_active'
  | 'unverified';

export function activationStateFromResponse(
  response: VerseAudioResponse,
): ActivationResponseState {
  if (response.conflictStatus === 'conflict') return 'conflicted';
  // No active take to compare with: the response cannot show an alternate.
  if (
    !isFiniteNumber(response.takeId) ||
    !isFiniteNumber(response.activeTakeId)
  ) {
    return 'unverified';
  }
  return response.activeTakeId === response.takeId
    ? 'activated'
    : 'stored_not_active';
}

/**
 * Unit version token from a take delete response (#716). Only `versionToken`
 * is used. A missing or non-numeric token is null, so a partial body does not
 * fail the delete. A null unit `downloadUrl` is valid on the strict parser
 * (#864); this reader stays loose because the worker does not need the rest
 * of the unit.
 */
export function versionTokenFromVerseAudioBody(data: unknown): {
  versionToken: number | null;
} {
  const token =
    data && typeof data === 'object'
      ? (data as { versionToken?: unknown }).versionToken
      : undefined;
  return { versionToken: isFiniteNumber(token) ? token : null };
}

export function outcomeFromVerseAudioSuccess(
  response: VerseAudioResponse,
): VerseAudioUploadClientOutcome {
  return {
    kind: 'uploaded',
    blobKey: blobKeyFromVerseAudioResponse(response),
    recordingId: response.id,
  };
}

export function outcomeFromVerseAudioFailure(
  error: unknown,
): Exclude<VerseAudioUploadClientOutcome, { kind: 'uploaded' }> {
  if (isApiError(error)) {
    // Storage not configured — permanent for this environment.
    if (error.status === 503) {
      return { kind: 'failed', message: error.message, retryable: false };
    }
    // Compare-and-swap race — extract currentVersionToken for retry.
    if (error.status === 409) {
      const currentVersionToken =
        typeof error.body?.currentVersionToken === 'number'
          ? error.body.currentVersionToken
          : undefined;

      return {
        kind: 'retryable',
        message: error.message,
        retryable: true,
        currentVersionToken,
      };
    }
    if (error.isRetryable) {
      return { kind: 'retryable', message: error.message, retryable: true };
    }
    return { kind: 'failed', message: error.message, retryable: false };
  }

  const message =
    error instanceof Error ? error.message : 'Verse audio upload failed';
  return { kind: 'retryable', message, retryable: true };
}

/**
 * True when a failed PUT may still have been applied by the server, so the
 * worker must reconcile (GET + content hash) before sending it again:
 * transport loss, timeouts, any 5xx, 409, and non-HTTP errors (including a
 * malformed 200). Other 4xx and 429 are rejected before any write.
 */
export function isPossiblyAppliedUploadFailure(error: unknown): boolean {
  if (!isApiError(error)) return true;
  if (error.status === 0 || error.status === 408 || error.status === 409) {
    return true;
  }
  return error.status >= 500;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isConflictStatus(value: unknown): value is VerseAudioConflictStatus {
  return value === 'clean' || value === 'conflict' || value === 'resolved';
}

function parseVerseAudioTake(data: unknown): VerseAudioTakeResponse {
  if (data === null || typeof data !== 'object') {
    throw createApiError(500, 'Malformed verse audio response: invalid take');
  }

  const body = data as Record<string, unknown>;
  const requiredNumbers = ['id', 'uploadedBy', 'sizeBytes'] as const;

  for (const key of requiredNumbers) {
    if (!isFiniteNumber(body[key])) {
      throw createApiError(
        500,
        `Malformed verse audio response: take missing ${key}`,
      );
    }
  }

  if (typeof body.contentType !== 'string' || body.contentType.length === 0) {
    throw createApiError(
      500,
      'Malformed verse audio response: take missing contentType',
    );
  }
  if (typeof body.contentHash !== 'string' || body.contentHash.length === 0) {
    throw createApiError(
      500,
      'Malformed verse audio response: take missing contentHash',
    );
  }
  if (typeof body.downloadUrl !== 'string' || body.downloadUrl.length === 0) {
    throw createApiError(
      500,
      'Malformed verse audio response: take missing downloadUrl',
    );
  }
  if (
    typeof body.createdAt !== 'string' ||
    typeof body.updatedAt !== 'string'
  ) {
    throw createApiError(
      500,
      'Malformed verse audio response: take missing timestamps',
    );
  }

  const durationSeconds =
    body.durationSeconds === null
      ? null
      : isFiniteNumber(body.durationSeconds)
      ? body.durationSeconds
      : null;

  return {
    id: body.id as number,
    uploadedBy: body.uploadedBy as number,
    contentType: body.contentType,
    sizeBytes: body.sizeBytes as number,
    durationSeconds,
    contentHash: body.contentHash,
    downloadUrl: body.downloadUrl,
    createdAt: body.createdAt,
    updatedAt: body.updatedAt,
  };
}

/**
 * Narrows JSON from `PUT/GET /verse-audio/...` to `VerseAudioResponse`.
 * Throws `ApiError` (status 500) when the body is missing required fields.
 */
export function parseVerseAudioResponse(data: unknown): VerseAudioResponse {
  if (data === null || typeof data !== 'object') {
    throw createApiError(500, 'Malformed verse audio response');
  }

  const body = data as Record<string, unknown>;
  const requiredNumbers = [
    'id',
    'projectUnitId',
    'bibleTextId',
    'uploadedBy',
    'sizeBytes',
    'verseNumber',
    'versionToken',
  ] as const;

  for (const key of requiredNumbers) {
    if (!isFiniteNumber(body[key])) {
      throw createApiError(
        500,
        `Malformed verse audio response: missing ${key}`,
      );
    }
  }

  if (!isConflictStatus(body.conflictStatus)) {
    throw createApiError(
      500,
      'Malformed verse audio response: missing conflictStatus',
    );
  }

  if (
    body.activeTakeId !== null &&
    body.activeTakeId !== undefined &&
    !isFiniteNumber(body.activeTakeId)
  ) {
    throw createApiError(
      500,
      'Malformed verse audio response: invalid activeTakeId',
    );
  }

  if (
    body.takeId !== null &&
    body.takeId !== undefined &&
    !isFiniteNumber(body.takeId)
  ) {
    throw createApiError(500, 'Malformed verse audio response: invalid takeId');
  }

  if (typeof body.contentType !== 'string' || body.contentType.length === 0) {
    throw createApiError(
      500,
      'Malformed verse audio response: missing contentType',
    );
  }
  // A stored-only PUT on a unit with no active take is a 200 with
  // downloadUrl: null (#864). Empty string is still malformed.
  if (
    body.downloadUrl !== null &&
    (typeof body.downloadUrl !== 'string' || body.downloadUrl.length === 0)
  ) {
    throw createApiError(
      500,
      'Malformed verse audio response: missing downloadUrl',
    );
  }
  if (
    typeof body.createdAt !== 'string' ||
    typeof body.updatedAt !== 'string'
  ) {
    throw createApiError(
      500,
      'Malformed verse audio response: missing timestamps',
    );
  }

  if (!Array.isArray(body.takes)) {
    throw createApiError(500, 'Malformed verse audio response: missing takes');
  }

  const durationSeconds =
    body.durationSeconds === null
      ? null
      : isFiniteNumber(body.durationSeconds)
      ? body.durationSeconds
      : null;

  return {
    id: body.id as number,
    projectUnitId: body.projectUnitId as number,
    bibleTextId: body.bibleTextId as number,
    uploadedBy: body.uploadedBy as number,
    contentType: body.contentType,
    sizeBytes: body.sizeBytes as number,
    durationSeconds,
    versionToken: body.versionToken as number,
    conflictStatus: body.conflictStatus,
    activeTakeId:
      body.activeTakeId === null || body.activeTakeId === undefined
        ? null
        : (body.activeTakeId as number),
    ...(isFiniteNumber(body.takeId) ? { takeId: body.takeId } : {}),
    verseNumber: body.verseNumber as number,
    downloadUrl: body.downloadUrl === null ? null : body.downloadUrl,
    takes: body.takes.map(parseVerseAudioTake),
    createdAt: body.createdAt,
    updatedAt: body.updatedAt,
  };
}

/**
 * Narrows JSON from `GET /verse-audio?projectUnitId&bibleId&bookId&chapterNumber`.
 */
export function parseVerseAudioListResponse(
  data: unknown,
): VerseAudioListResponse {
  if (data === null || typeof data !== 'object') {
    throw createApiError(500, 'Malformed verse audio list response');
  }
  const body = data as Record<string, unknown>;
  if (!Array.isArray(body.items)) {
    throw createApiError(
      500,
      'Malformed verse audio list response: missing items',
    );
  }
  if (typeof body.hasConflict !== 'boolean') {
    throw createApiError(
      500,
      'Malformed verse audio list response: missing hasConflict',
    );
  }
  return {
    items: body.items.map(parseVerseAudioResponse),
    hasConflict: body.hasConflict,
  };
}
