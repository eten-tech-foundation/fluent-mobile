import {
  getBibleTextId,
  getBibleTexts,
  getChapterAssignmentById,
  getPericopeForVerse,
  getSelectedTakeCoverages,
  hasPendingStageAdvance,
} from '../db/queries';
import {
  getReadOnlyTakeIds,
  getTakesForVerse,
} from '../db/recordingsRepository';
import { getProjectPericopeSetId } from '../db/repository';
import type { DraftingUnit } from '../services/draftingUnitPreference';
import type { BibleUnitVerse } from '../utils/bibleTabUnits';
import {
  buildBibleUnits,
  unitRecordedStatus,
  type BibleUnitRecordedStatus,
} from '../utils/bibleTabUnits';
import { rangeCoversVerse } from '../utils/recordingRange';

export interface PassageVerse extends BibleUnitVerse {
  text: string;
  /** A selected take of mine covers it: its own take, or a passage take. */
  recorded: 'verse' | 'passage' | null;
}

export interface PassageTake {
  id: string;
  takeNumber: number;
  /** The take drafting plays and uploads for this passage. */
  selected: boolean;
  /** ISO time it was recorded. */
  recordedAt: string;
}

export type Assignment = NonNullable<
  Awaited<ReturnType<typeof getChapterAssignmentById>>
>;

export type PassageMissing = { status: 'missing' };

export type PassageReady = {
  status: 'ready';
  /** Pericope title; null when the set has none, or for a whole chapter. */
  title: string | null;
  /** No pericope here, so the passage is the whole chapter. */
  wholeChapter: boolean;
  /** e.g. "Mark 14:22–25". */
  reference: string;
  verses: PassageVerse[];
  /** The passage text is on the device. */
  downloaded: boolean;
  recordedStatus: BibleUnitRecordedStatus;
  /** Takes of the whole passage, oldest first. Verse takes aren't listed. */
  takes: PassageTake[];
  /** My takes in this book whose chapter moved on, so can't be deleted (#887). */
  readOnlyTakeIds: string[];
  /** The chapter it's recorded under, for the shared record session. */
  assignment: Assignment;
  /** Verses in that chapter, so recording knows when the text is in. */
  chapterVerseCount: number;
  /** The chapter was sent on here and the send hasn't reached the server. */
  waitingToSend: boolean;
};

/** A finished read. A failed one throws, so it is never taken for `missing`. */
export type PassageLoaded = PassageMissing | PassageReady;

export interface LoadPassageInput {
  chapterAssignmentId: number;
  anchorVerse: number;
  projectUnitId: number;
  draftingUnit: DraftingUnit;
  /** The account whose takes count; null when none is signed in. */
  ownerUserId: number | null;
}

/** Reads that swallow a SQLite error by default fail loud for this loader. */
function throwOnReadError(): never {
  throw new Error('Passage SQLite read failed');
}

async function loadFound(
  assignment: Assignment,
  anchorVerse: number,
  projectUnitId: number,
  unit: DraftingUnit,
  ownerUserId: number | null,
): Promise<PassageReady> {
  const { bibleId, bookId, chapterNumber, projectId } = assignment;
  const bookName = assignment.bookName ?? '';
  const chapterName = `${bookName} ${chapterNumber}`.trim();
  // Verse by verse works through the whole chapter, as Legacy does.
  const pericopeSetId =
    projectId === null || unit === 'verse'
      ? null
      : await getProjectPericopeSetId(projectId);
  const group =
    pericopeSetId === null
      ? null
      : await getPericopeForVerse(
          bookId,
          chapterNumber,
          anchorVerse,
          pericopeSetId,
          throwOnReadError,
        );

  const chapters = group
    ? Array.from(new Set(group.verses.map(v => v.chapterNumber)))
    : [chapterNumber];
  const texts = (
    await Promise.all(
      chapters.map(c => getBibleTexts(bibleId, bookId, c, throwOnReadError)),
    )
  ).flat();
  const textOf = new Map(
    texts.map(t => [`${t.chapterNumber}:${t.verseNumber}`, t.text]),
  );
  const unitVerses: BibleUnitVerse[] =
    group?.verses ??
    texts.map(t => ({
      chapterNumber: t.chapterNumber,
      verseNumber: t.verseNumber,
    }));
  const expectedVerses = group ? group.verses.length : assignment.totalVerses;
  // Others' chapters often store no count (0). Sync fetches a chapter's text
  // whole, so any text means it's in, as the sync chrome reads it.
  const downloaded =
    unitVerses.length > 0 &&
    unitVerses.length >= expectedVerses &&
    unitVerses.every(v => textOf.get(`${v.chapterNumber}:${v.verseNumber}`));

  const reference = group
    ? buildBibleUnits({
        draftingUnit: 'pericope',
        verses: [],
        pericopes: [group],
        chapterNumber,
        chapterName,
        bookName,
      })[0]?.title ?? chapterName
    : chapterName;

  const coverages = await getSelectedTakeCoverages(
    bibleId,
    bookId,
    projectUnitId,
    throwOnReadError,
    ownerUserId,
  );
  const verses: PassageVerse[] = unitVerses.map(v => {
    const cover = coverages.find(range =>
      rangeCoversVerse(range, v.chapterNumber, v.verseNumber),
    );
    return {
      ...v,
      text: textOf.get(`${v.chapterNumber}:${v.verseNumber}`) ?? '',
      recorded: !cover
        ? null
        : cover.granularity === 'pericope'
        ? 'passage'
        : 'verse',
    };
  });
  const first = unitVerses[0];
  const last = unitVerses[unitVerses.length - 1];
  const anchorId =
    group && first
      ? await getBibleTextId(
          bibleId,
          bookId,
          first.chapterNumber,
          first.verseNumber,
          throwOnReadError,
        )
      : null;
  const takes =
    anchorId === null || !first || !last
      ? []
      : (
          await getTakesForVerse(
            anchorId,
            ownerUserId,
            {
              chapterNumber: first.chapterNumber,
              verseNumber: first.verseNumber,
            },
            projectUnitId,
          )
        )
          .filter(
            r =>
              r.granularity === 'pericope' &&
              r.startChapter === first.chapterNumber &&
              r.startVerse === first.verseNumber &&
              r.endChapter === last.chapterNumber &&
              r.endVerse === last.verseNumber,
          )
          .map(r => ({
            id: r.id,
            takeNumber: r.takeNumber,
            selected: r.isSelected,
            recordedAt: r.createdAt,
          }));

  return {
    status: 'ready',
    title: group?.pericopeTitle?.trim() || null,
    wholeChapter: group === null,
    reference,
    verses,
    downloaded,
    recordedStatus: unitRecordedStatus(unitVerses, coverages),
    takes,
    readOnlyTakeIds: await getReadOnlyTakeIds(
      bibleId,
      bookId,
      projectUnitId,
      ownerUserId,
    ),
    assignment,
    chapterVerseCount: texts.filter(t => t.chapterNumber === chapterNumber)
      .length,
    waitingToSend: await hasPendingStageAdvance(assignment.id),
  };
}

/**
 * Reads one passage from SQLite for react-query. A chapter that isn't there is
 * `missing`; any read failure throws so the caller can tell it from that.
 */
export async function loadPassageQuery(
  input: LoadPassageInput,
): Promise<PassageLoaded> {
  const found = await getChapterAssignmentById(input.chapterAssignmentId);
  if (!found) return { status: 'missing' };
  return loadFound(
    found,
    input.anchorVerse,
    input.projectUnitId,
    input.draftingUnit,
    input.ownerUserId,
  );
}
