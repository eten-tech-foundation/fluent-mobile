import { getSelectedTakeCoverages } from '../db/queries';
import type { MyWorkChapter, ProjectChapter } from '../types/db/types';
import { rangeCoversVerse } from '../utils/recordingRange';
import { getStageAdvanceVisibility } from '../utils/stageAdvancement';
import { getWorkflowStage, isPastDraft } from '../utils/workflowStage';
import type { BookPassage } from './useBookPassages';

// Cheap filters ahead of the stage gate (`readStageSend`), which costs several
// reads a chapter. They only rule out chapters the gate would refuse, or that
// open read-only for an observer; anything uncertain goes on to the gate.

/** Longer than any chapter (Psalm 119 has 176 verses). */
const MAX_VERSE = 200;

const WHOLE_CHAPTER_KEY = 'chapter:';

export function wholeChapterKey(chapterId: number): string {
  return `${WHOLE_CHAPTER_KEY}${chapterId}`;
}

export function isWholeChapter(passage: Pick<BookPassage, 'key'>): boolean {
  return passage.key.startsWith(WHOLE_CHAPTER_KEY);
}

function isMyDraft(chapter: ProjectChapter): boolean {
  return (
    chapter.ownershipState === 'mine' && !isPastDraft(chapter.workflowStage)
  );
}

/** The loaded counts don't rule out a fully recorded chapter. */
function mayBeRecorded(passages: BookPassage[]): boolean {
  return (
    passages.length > 0 &&
    passages.every(p =>
      // A bible can leave verse numbers out, so a whole chapter's count can
      // stop short of its total with every verse recorded.
      isWholeChapter(p)
        ? p.recordedVerses > 0
        : p.recordedStatus === 'recorded',
    )
  );
}

/** Chapters on the book page worth asking the stage gate about. */
export function bookSendCandidates({
  chapters,
  byChapter,
  projectId,
  observerProjectIds,
  translatorProjectIds,
}: {
  chapters: ProjectChapter[];
  byChapter: ReadonlyMap<number, BookPassage[]>;
  projectId: number;
  /** Null while this account's grants are unknown: no later stage is offered. */
  observerProjectIds: readonly number[] | null;
  translatorProjectIds: readonly number[];
}): number[] {
  return chapters
    .filter(chapter => {
      const passages = byChapter.get(chapter.id) ?? [];
      if (passages.some(p => p.waitingToSend)) return false;
      if (chapter.workflowStage === 'complete') return false;
      if (!isPastDraft(chapter.workflowStage)) {
        return isMyDraft(chapter) && mayBeRecorded(passages);
      }
      if (chapter.workflowStage === 'peer_check') {
        return (
          chapter.ownershipState === 'mine' ||
          (chapter.ownershipState === 'unassigned' &&
            translatorProjectIds.includes(projectId))
        );
      }
      // Later stages are any translator's, but an observer only reads them
      // (`resolveChapterOpen`), and the gate doesn't know grants there.
      return (
        observerProjectIds !== null && !observerProjectIds.includes(projectId)
      );
    })
    .map(chapter => chapter.id);
}

/**
 * My Work chapters worth asking the stage gate about. Home only shows a
 * chapter that can go now, so a conflict rules one out here. Drafts are
 * checked against this phone's takes, read once per book.
 */
export async function homeSendCandidates(
  chapters: MyWorkChapter[],
  userId: number,
): Promise<number[]> {
  const coverages = new Map<
    string,
    ReturnType<typeof getSelectedTakeCoverages>
  >();
  const coverageOf = ({ bibleId, bookId, projectUnitId }: MyWorkChapter) => {
    const key = `${projectUnitId}:${bibleId}:${bookId}`;
    const found =
      coverages.get(key) ??
      getSelectedTakeCoverages(bibleId, bookId, projectUnitId);
    coverages.set(key, found);
    return found;
  };

  const kept = await Promise.all(
    chapters.map(async chapter => {
      if (chapter.hasPendingStageAdvance || chapter.hasConflict) return false;
      if (chapter.listAccess === 'observer') return false;
      const { visible } = getStageAdvanceVisibility({
        chapterData: {
          status: chapter.assignmentStatus,
          assignedUserId: chapter.assignedUserId ?? undefined,
          peerCheckerId: chapter.peerCheckerId ?? undefined,
        },
        currentUserId: userId,
        hasChapterRecording: true,
        hasConflict: false,
        isOnLastUnit: true,
      });
      if (!visible) return false;
      if (isPastDraft(getWorkflowStage(chapter.assignmentStatus))) return true;
      if (chapter.downloadedVerses <= 0) return false;
      return (
        coveredVerses(await coverageOf(chapter), chapter.chapterNumber) >=
        chapter.downloadedVerses
      );
    }),
  );
  return chapters.filter((_, i) => kept[i]).map(chapter => chapter.id);
}

function coveredVerses(
  coverages: Awaited<ReturnType<typeof getSelectedTakeCoverages>>,
  chapterNumber: number,
): number {
  const here = coverages.filter(
    r => r.startChapter <= chapterNumber && r.endChapter >= chapterNumber,
  );
  if (here.length === 0) return 0;
  let count = 0;
  for (let verse = 1; verse <= MAX_VERSE; verse += 1) {
    if (here.some(r => rangeCoversVerse(r, chapterNumber, verse))) count += 1;
  }
  return count;
}

/**
 * What's left before my draft can be sent, e.g. "4 of 6 passages recorded",
 * or verses when the chapter is recorded whole. Null once the counts are full,
 * which the gate can still refuse, and for chapters that aren't mine to draft.
 */
export function chapterProgress(
  chapter: ProjectChapter,
  passages: BookPassage[],
): string | null {
  if (!isMyDraft(chapter)) return null;
  const [first] = passages;
  if (!first) return null;
  const whole = isWholeChapter(first);
  const total = whole ? first.totalVerses : passages.length;
  const recorded = whole
    ? first.recordedVerses
    : passages.filter(p => p.recordedStatus === 'recorded').length;
  if (recorded >= total) return null;
  const unit = whole ? 'verse' : 'passage';
  return `${recorded} of ${total} ${unit}${total === 1 ? '' : 's'} recorded`;
}
