import { useEffect, useMemo, useState } from 'react';
import { getPericopesForChapter } from '../db/queries';
import { getProjectPericopeSetId } from '../db/repository';
import { buildBibleUnits, type BibleUnit } from '../utils/bibleTabUnits';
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
        // Book tiles only list units whose anchor sits in this chapter.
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
  const step = useVerseStep({
    verses: stepVerses,
    selectedVerse: activeAnchor,
    onChange,
    audioState,
    discardCapture,
    isStopPending,
    resetCapture,
  });

  if (!enabled || units.length < 2) return null;

  return {
    units,
    index: Math.max(0, step.index),
    previous: step.previous,
    next: step.next,
    current: activeAnchor,
    go: (anchor: number) => step.request(anchor),
    locked,
  };
}

export type ChapterPericopeSteps = {
  units: BibleUnit[];
  index: number;
  previous: number | null;
  next: number | null;
  current: number;
  go: (anchorVerse: number) => void;
  locked: boolean;
};
