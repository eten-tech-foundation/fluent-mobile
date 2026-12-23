import {
  isVerseAudioGranularity,
  type VerseAudioTakeResponse,
} from '../types/api/verseAudio';
import type { DraftAudioCoverage } from '../types/draftDownload/types';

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
 * True when all five API455+ coverage keys are present on a take.
 * Distinguishes older/partial payloads (missing keys) from invalid coverage.
 */
export function hasCompleteCoverageFields(
  take: Pick<
    VerseAudioTakeResponse,
    'granularity' | 'startChapter' | 'startVerse' | 'endChapter' | 'endVerse'
  >,
): boolean {
  return (
    take.granularity !== undefined &&
    take.startChapter !== undefined &&
    take.startVerse !== undefined &&
    take.endChapter !== undefined &&
    take.endVerse !== undefined
  );
}

/**
 * Extract and validate coverage from an exact matched take.
 * Returns null when any coverage key is absent (older or partial payload)
 * or when coverage geometry is invalid. Never invents null bounds.
 */
export function coverageFromTake(
  take: Pick<
    VerseAudioTakeResponse,
    'granularity' | 'startChapter' | 'startVerse' | 'endChapter' | 'endVerse'
  >,
): DraftAudioCoverage | null {
  if (!hasCompleteCoverageFields(take)) {
    return null;
  }
  if (!isVerseAudioGranularity(take.granularity)) {
    return null;
  }
  const candidate: DraftAudioCoverage = {
    granularity: take.granularity,
    startChapter: take.startChapter as number | null,
    startVerse: take.startVerse as number | null,
    endChapter: take.endChapter as number | null,
    endVerse: take.endVerse as number | null,
  };
  return isValidInclusiveCoverage(candidate) ? candidate : null;
}

/**
 * Inclusive coverage ordering when all four bounds are finite positive ints.
 * Verse granularity requires single-verse geometry (start === end); pericope
 * allows same-chapter or cross-chapter inclusive ranges.
 * All-null bounds are allowed (unhydrated / passthrough) and skip geometric checks.
 */
export function isValidInclusiveCoverage(
  coverage: DraftAudioCoverage,
): boolean {
  if (!isVerseAudioGranularity(coverage.granularity)) {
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
  if (
    coverage.granularity === 'verse' &&
    (startChapter !== endChapter || startVerse !== endVerse)
  ) {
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
    !isVerseAudioGranularity(raw.granularity) ||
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

/**
 * True when validated coverage carries all-null unhydrated bounds
 * (e.g. pre-#455 API verse takes before anchor hydration).
 */
function isAllNullDraftAudioCoverage(
  coverage: DraftAudioCoverage | null,
): boolean {
  if (coverage === null || !isValidInclusiveCoverage(coverage)) {
    return false;
  }
  return (
    coverage.startChapter === null &&
    coverage.startVerse === null &&
    coverage.endChapter === null &&
    coverage.endVerse === null
  );
}

/**
 * True when validated coverage carries concrete numeric inclusive bounds
 * rather than literal null or all-null unhydrated bounds.
 */
function hasConcreteDraftAudioCoverage(
  coverage: DraftAudioCoverage | null,
): boolean {
  if (coverage === null || !isValidInclusiveCoverage(coverage)) {
    return false;
  }
  return (
    coverage.startChapter !== null &&
    coverage.startVerse !== null &&
    coverage.endChapter !== null &&
    coverage.endVerse !== null
  );
}

/**
 * True when a unit lacks concrete coverage geometry (literal null or
 * all-null unhydrated bounds) and is eligible for bounded enrichment.
 */
export function needsDraftAudioCoverageEnrichment(
  coverage: DraftAudioCoverage | null,
): boolean {
  return coverage === null || isAllNullDraftAudioCoverage(coverage);
}

/**
 * True when `incoming` may additively enrich `current`:
 * - literal null -> any valid non-null coverage
 * - all-null -> concrete coverage with identical granularity
 * Never overwrites concrete bounds or interchanges granularity.
 */
export function canEnrichDraftAudioCoverage(
  current: DraftAudioCoverage | null,
  incoming: DraftAudioCoverage | null,
): boolean {
  if (incoming === null || !isValidInclusiveCoverage(incoming)) {
    return false;
  }
  if (current === null) {
    return true;
  }
  return (
    isAllNullDraftAudioCoverage(current) &&
    hasConcreteDraftAudioCoverage(incoming) &&
    current.granularity === incoming.granularity
  );
}

/**
 * True when `incoming` matches `current` for freshness validation:
 * either exact equality or a valid bounded additive enrichment.
 */
export function isCompatibleDraftAudioCoverage(
  current: DraftAudioCoverage | null,
  incoming: DraftAudioCoverage | null,
): boolean {
  return (
    sameDraftAudioCoverage(current, incoming) ||
    canEnrichDraftAudioCoverage(current, incoming)
  );
}
