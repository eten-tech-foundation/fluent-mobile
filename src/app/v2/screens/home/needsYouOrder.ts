import type { MyWorkChapter } from '../../../../types/db/types';

/** The rest wait until one of these is done. */
export const MAX_NEEDS_YOU = 4;

export type NeedsYouItem = {
  chapter: Pick<MyWorkChapter, 'id' | 'lastActivityAt'>;
  /** Someone else can't go on until I act; false for my own chapter to send. */
  othersWaiting: boolean;
};

/** No readable date sorts after every dated chapter. */
function activityTime({ chapter }: NeedsYouItem): number {
  const time = chapter.lastActivityAt
    ? Date.parse(chapter.lastActivityAt)
    : NaN;
  return Number.isNaN(time) ? Number.MAX_SAFE_INTEGER : time;
}

/**
 * The cards to show: chapters other people wait on, then my own, each oldest
 * first (by last activity, then id so ties don't move).
 */
export function pickNeedsYou<T extends NeedsYouItem>(items: readonly T[]): T[] {
  return [...items]
    .sort(
      (a, b) =>
        Number(b.othersWaiting) - Number(a.othersWaiting) ||
        activityTime(a) - activityTime(b) ||
        a.chapter.id - b.chapter.id,
    )
    .slice(0, MAX_NEEDS_YOU);
}
