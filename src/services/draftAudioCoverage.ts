import type { VerseAudioTakeResponse } from '../types/api/verseAudio';
import type {
  DraftAudioCoverage,
  DraftAudioGranularity,
} from '../types/draftDownload/types';

function isGranularity(value: unknown): value is DraftAudioGranularity {
  return value === 'verse' || value === 'pericope';
}

function isNullablePositiveInt(value: unknown): value is number | null {
  if (value === null) return true;
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value > 0
  );
}

/**
 * Extract coverage from an exact matched take.
 * Returns null when any coverage key is absent (older or partial payload).
 * Never invents null bounds for missing keys.
 */
export function coverageFromTake(
  take: Pick<
    VerseAudioTakeResponse,
    'granularity' | 'startChapter' | 'startVerse' | 'endChapter' | 'endVerse'
  >,
): DraftAudioCoverage | null {
  if (
    take.granularity === undefined ||
    take.startChapter === undefined ||
    take.startVerse === undefined ||
    take.endChapter === undefined ||
    take.endVerse === undefined
  ) {
    return null;
  }
  if (!isGranularity(take.granularity)) {
    return null;
  }
  return {
    granularity: take.granularity,
    startChapter: take.startChapter,
    startVerse: take.startVerse,
    endChapter: take.endChapter,
    endVerse: take.endVerse,
  };
}

/**
 * Inclusive coverage ordering when all four bounds are finite positive ints.
 * All-null bounds are allowed (unhydrated / passthrough) and skip geometric checks.
 */
export function isValidInclusiveCoverage(
  coverage: DraftAudioCoverage,
): boolean {
  if (!isGranularity(coverage.granularity)) {
    return false;
  }
  const bounds = [
    coverage.startChapter,
    coverage.startVerse,
    coverage.endChapter,
    coverage.endVerse,
  ];
  if (bounds.every(value => value === null)) {
    return true;
  }
  if (!bounds.every(isNullablePositiveInt)) {
    return false;
  }
  if (bounds.some(value => value === null)) {
    // Partial nulls are not a valid hydrated range; refuse rather than invent.
    return false;
  }
  const startChapter = coverage.startChapter as number;
  const startVerse = coverage.startVerse as number;
  const endChapter = coverage.endChapter as number;
  const endVerse = coverage.endVerse as number;
  if (startChapter > endChapter) {
    return false;
  }
  if (startChapter === endChapter && startVerse > endVerse) {
    return false;
  }
  return true;
}

/**
 * Normalize coverage read from a persisted manifest on disk.
 * Missing, partial, malformed, or reversed coverage becomes null (unavailable).
 */
export function normalizePersistedCoverage(
  value: unknown,
): DraftAudioCoverage | null {
  if (value === null || value === undefined || typeof value !== 'object') {
    return null;
  }
  const raw = value as Record<string, unknown>;
  if (
    !isGranularity(raw.granularity) ||
    !isNullablePositiveInt(raw.startChapter) ||
    !isNullablePositiveInt(raw.startVerse) ||
    !isNullablePositiveInt(raw.endChapter) ||
    !isNullablePositiveInt(raw.endVerse)
  ) {
    return null;
  }
  const candidate: DraftAudioCoverage = {
    granularity: raw.granularity,
    startChapter: raw.startChapter,
    startVerse: raw.startVerse,
    endChapter: raw.endChapter,
    endVerse: raw.endVerse,
  };
  return isValidInclusiveCoverage(candidate) ? candidate : null;
}

export function sameDraftAudioCoverage(
  left: DraftAudioCoverage | null,
  right: DraftAudioCoverage | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    left.granularity === right.granularity &&
    left.startChapter === right.startChapter &&
    left.startVerse === right.startVerse &&
    left.endChapter === right.endChapter &&
    left.endVerse === right.endVerse
  );
}
