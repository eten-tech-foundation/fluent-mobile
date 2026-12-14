import { useEffect, useMemo, useState } from 'react';
import { getPericopesForChapter } from '../db/queries';
import { getProjectPericopeSetId } from '../db/repository';
import {
  buildBibleUnits,
  unitContainsVerse,
  type BibleUnit,
} from '../utils/bibleTabUnits';
import { logger } from '../utils/logger';
import type { VerseAudioState } from './verseAudioReducer';
import { useVerseStep } from './useVerseStep';

const log = logger.create('useChapterPericopeSteps');

/**
 * Ordered pericopes in this chapter for in-player swipe / Previous–Next (#884).
 * Changing unit calls `onChange(anchorVerse)`; the screen reloads that passage.
 */
export function useChapterPericopeSteps({
  enabled,
  bookId,
  chapterNumber,
  projectId,
  chapterName,
  bookName,
  activeAnchor,
  onChange,
  audioState,
  discardCapture,
  isStopPending,
  resetCapture,
  stepAfterDelete,
  locked,
}: {
  enabled: boolean;
  bookId: number;
  chapterNumber: number;
  projectId: number | null;
  chapterName: string;
  bookName: string;
  activeAnchor: number;
  onChange: (anchorVerse: number) => void;
  audioState: VerseAudioState;
  discardCapture: () => Promise<void>;
  isStopPending: () => boolean;
  resetCapture: () => void;
  stepAfterDelete: (request: () => void) => boolean;
  /** Capture in progress or saving — same lock as verse pages. */
  locked: boolean;
}): ChapterPericopeSteps | null {
  const [units, setUnits] = useState<BibleUnit[]>([]);

  useEffect(() => {
    if (!enabled || projectId === null || bookId <= 0) {
      setUnits(prev => (prev.length === 0 ? prev : []));
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const setId = await getProjectPericopeSetId(projectId);
        if (setId === null) {
          if (!cancelled) setUnits(prev => (prev.length === 0 ? prev : []));
          return;
        }
        const groups = await getPericopesForChapter(
          bookId,
          chapterNumber,
          setId,
        );
        const built = buildBibleUnits({
          draftingUnit: 'pericope',
          verses: [],
          pericopes: groups,
          chapterNumber,
          chapterName,
          bookName,
        });
        // Each unit must have a verse in the chapter we are paging.
        const inChapter = built.filter(u =>
          u.verses.some(v => v.chapterNumber === chapterNumber),
        );
        if (!cancelled) setUnits(inChapter);
      } catch (error) {
        log.error('Failed to load chapter pericopes', {
          error,
          bookId,
          chapterNumber,
          projectId,
        });
        if (!cancelled) setUnits(prev => (prev.length === 0 ? prev : []));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, bookId, chapterNumber, projectId, chapterName, bookName]);

  const stepVerses = useMemo(
    () => units.map(u => ({ verseNumber: u.anchorVerse })),
    [units],
  );
  // Other entry points can open any verse in the pericope, not just the
  // anchor used by the book tiles. Keep the displayed page and stepping aligned.
  const selected =
    units.find(u => u.anchorVerse === activeAnchor) ??
    units.find(u => unitContainsVerse(u, chapterNumber, activeAnchor));
  const step = useVerseStep({
    verses: stepVerses,
    selectedVerse: selected?.anchorVerse ?? activeAnchor,
    onChange,
    audioState,
    discardCapture,
    isStopPending,
    resetCapture,
  });

  if (!enabled || units.length < 2 || !selected) return null;

  return {
    units,
    index: Math.max(0, step.index),
    previous: step.previous,
    next: step.next,
    current: selected.anchorVerse,
    go: (anchor: number) =>
      !locked &&
      anchor !== selected.anchorVerse &&
      stepAfterDelete(() => step.request(anchor)),
    locked,
  };
}

export type ChapterPericopeSteps = {
  units: BibleUnit[];
  index: number;
  previous: number | null;
  next: number | null;
  current: number;
  /** Whether the requested page turn was accepted. */
  go: (anchorVerse: number) => boolean;
  locked: boolean;
};
