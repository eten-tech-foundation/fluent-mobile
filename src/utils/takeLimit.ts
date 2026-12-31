import { MAX_RECORDING_TAKES } from '../constants/recordingTakes';
import type { Recording } from '../types/db/types';
import { rangeCoversVerse, type VerseViewRef } from './recordingRange';

type LimitTake = Pick<
  Recording,
  | 'id'
  | 'bibleTextId'
  | 'granularity'
  | 'startChapter'
  | 'startVerse'
  | 'endChapter'
  | 'endVerse'
>;

/**
 * The takes on each verse that is at the limit: its own, plus passage takes
 * over it, as `getTakesForVerse` counts them.
 */
export function takesAtFullVerses<T extends LimitTake>(
  takes: readonly T[],
  views: readonly VerseViewRef[],
): T[][] {
  return views
    .map(view =>
      takes.filter(
        t =>
          t.bibleTextId === view.bibleTextId ||
          (t.granularity === 'pericope' &&
            rangeCoversVerse(t, view.chapterNumber, view.verseNumber)),
      ),
    )
    .filter(group => group.length >= MAX_RECORDING_TAKES);
}

/**
 * How far read-only takes (#887) hold the limit. Each group is one full verse,
 * and every one of them needs a take that can be deleted before there is room.
 */
export function readOnlyShare(
  groups: readonly (readonly { id: string }[])[],
  isReadOnly: (id: string) => boolean,
): 'none' | 'some' | 'blocked' {
  if (!groups.some(group => group.some(t => isReadOnly(t.id)))) return 'none';
  return groups.some(
    group => group.length > 0 && group.every(t => isReadOnly(t.id)),
  )
    ? 'blocked'
    : 'some';
}
