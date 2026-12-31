import type { StitchSegment } from '../utils/crossGranularityRows';
import type { StitchQueue } from '../utils/stitchQueue';

/**
 * Where each stitched draft was last left, so Play resumes there after Book
 * unmounts Passage (#1080). In memory only: a cold start plays from the top.
 *
 * The Passage that last played a draft holds its spot object and updates it in
 * place. Once that spot is replaced or cleared, the holder's later updates
 * reach nobody, so an older Passage can't overwrite a newer one or bring a
 * spot back after sign-out.
 */
export interface StitchedDraftSpot {
  readonly key: string;
  readonly userId: number;
  readonly rowId: string;
  /** The takes it was playing; a draft made of others starts over. */
  readonly segments: readonly StitchSegment[];
  queue: StitchQueue;
  /** Position within the queue's current segment. */
  offsetMs: number;
}

const spots = new Map<string, StitchedDraftSpot>();

export function rememberStitchedDraftSpot(spot: StitchedDraftSpot): void {
  spots.set(spot.key, spot);
}

export function readStitchedDraftSpot(key: string): StitchedDraftSpot | null {
  return spots.get(key) ?? null;
}

/** Drops this spot, unless another has replaced it. */
export function dropStitchedDraftSpot(spot: StitchedDraftSpot): void {
  if (spots.get(spot.key) === spot) spots.delete(spot.key);
}

/** Drops the draft's spot, whoever holds it. */
export function forgetStitchedDraftSpot(key: string): void {
  spots.delete(key);
}

/** On sign-out: every spot, or only one account's. */
export function clearStitchedDraftSpots(userId?: string): void {
  if (userId === undefined) {
    spots.clear();
    return;
  }
  for (const [key, spot] of spots) {
    if (String(spot.userId) === userId) spots.delete(key);
  }
}
