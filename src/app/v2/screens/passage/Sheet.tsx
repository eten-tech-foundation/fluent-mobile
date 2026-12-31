import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  BackHandler,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
} from 'react-native';
import { useIsFocused } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Gesture } from 'react-native-gesture-handler';
import {
  cancelAnimation,
  interpolate,
  LayoutAnimationConfig,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { NEXT_SPRING } from '../../../../components/ui/motion';
import {
  CAPTURE_LEAVE_DISCARD,
  CAPTURE_LEAVE_MESSAGE,
  CAPTURE_LEAVE_RESUME,
  CAPTURE_LEAVE_TITLE,
} from '../../../../constants/messages';
import { useChapterPericopeSteps } from '../../../../hooks/useChapterPericopeSteps';
import { useConnectivity } from '../../../../hooks/useConnectivity';
import { useDraftingUnit } from '../../../../hooks/useDraftingUnit';
import { useHaptics } from '../../../../hooks/useHaptics';
import type { HeaderSync } from '../../../../hooks/useHeaderSync';
import type { usePassage } from '../../../../hooks/usePassage';
import type { PassageRecovery } from '../../../../navigation/passageRecovery';
import {
  hasVerseStart,
  verseStartMs,
} from '../../../../hooks/sourceAudioHelpers';
import { useSourceAudio } from '../../../../hooks/useSourceAudio';
import type { CaptureControls } from '../../../../types/captureControls';
import type { SourceAudioLoadState } from '../../../../types/sourceAudio';
import { ColorModeScope, useTheme } from '../../../../theme/useTheme';
import { Dialog, type DialogProps } from '../../../../components/ui/Dialog';
import { Footer } from './Footer';
import { NoteScreen } from './NoteScreen';
import { hasNotesStatus, NotesStatus } from './NotesStatus';
import { PassageHero } from './PassageHero';
import { PassageQuestions } from './PassageQuestions';
import { PlayerChrome } from './PlayerChrome';
import { PlayerKeys, type KeyAction, type ListenKeys } from './PlayerKeys';
import { type Ready } from './ready';
import { ResourcesCard } from './ResourcesCard';
import { useScriptMetrics } from './scriptMetrics';
import { sourceWindow, windowProgress, windowSeekMs } from './sourceWindow';
import { TakeFan } from './TakeFan';
import { TakeReview } from './TakeReview';
import { TitleSheet } from './TitleSheet';
import { usePassageImages } from './usePassageImages';
import { usePassageNotes } from './usePassageNotes';
import { usePassageQuestions } from './usePassageQuestions';
import { useRecorder } from './useRecorder';
import { useStageSend } from './useStageSend';
import { useTakeReview } from './useTakeReview';
import { VerseList } from './VerseList';

/** Previews on the docked Resources card, and how many verses they search. */
const PREVIEW_COUNT = 3;
/** Lets the page's arrival paint before the previews ask for anything. */
const PREVIEW_DELAY_MS = 600;

/** How far the hero drags before a release opens or closes it. */
const SNAP_AT = 0.35;
const FLING = 500;
type AnimationTarget = { id: number; open: boolean };

/** One page now the FIA steps are hidden (Q11), so these stay off. */
const NO_TURN = (label: string): KeyAction => ({
  label,
  disabled: true,
  onPress: () => {},
});

/** Verse mode's Previous and Next step verses in Listen (Q17). */
function verseTurn(
  steps: ReturnType<typeof useRecorder>['verse'],
  side: 'previous' | 'next',
  /** The verse playing, which they step from until the place catches up. */
  heard: number | null,
  /** Plays a verse from its start, for one that's already the place. */
  replay: (verse: number) => (() => void) | null,
): KeyAction {
  const label = side === 'previous' ? 'Previous' : 'Next';
  if (!steps) return NO_TURN(label);
  const at =
    heard === null ? -1 : steps.verses.findIndex(v => v.verseNumber === heard);
  const target =
    at < 0
      ? steps[side]
      : steps.verses[side === 'previous' ? at - 1 : at + 1]?.verseNumber ??
        null;
  const replaying = heard !== null && target === steps.current;
  const replayTarget = replaying && target !== null ? replay(target) : null;
  return {
    label: target === null ? label : `${label}: verse ${target}`,
    disabled: target === null || steps.locked || (replaying && !replayTarget),
    onPress: () => {
      if (target === null) return;
      if (replaying) replayTarget?.();
      else steps.go(target);
    },
  };
}

/** Pericope mode's Previous and Next step units in the chapter (#884). */
function pericopeTurn(
  steps: ReturnType<typeof useChapterPericopeSteps>,
  side: 'previous' | 'next',
): KeyAction {
  const label = side === 'previous' ? 'Previous' : 'Next';
  if (!steps) return NO_TURN(label);
  const target = steps[side];
  const unit =
    target === null
      ? null
      : steps.units.find(u => u.anchorVerse === target) ?? null;
  return {
    label: unit === null ? label : `${label}: ${unit.title}`,
    disabled: target === null || steps.locked,
    onPress: () => {
      if (target === null) return;
      steps.go(target);
    },
  };
}

function listenKeys(
  source: {
    loadState: SourceAudioLoadState;
    isPlaying: boolean;
    isLoadingAudio: boolean;
    play: () => Promise<void>;
    pause: () => Promise<void>;
    retry: () => void;
  },
  pauseTake: () => Promise<void>,
  /** Play from the passage's start when it last stopped at its end. */
  rewind: () => Promise<void>,
): ListenKeys {
  const loading = source.loadState === 'loading' || source.isLoadingAudio;
  const failed = source.loadState === 'error';
  const playLabel = failed
    ? 'Retry loading source audio'
    : loading
    ? 'Loading source audio'
    : source.loadState === 'empty'
    ? 'No source audio'
    : source.isPlaying
    ? 'Pause source audio'
    : 'Play source audio';
  return {
    playing: source.isPlaying,
    playDisabled: loading || source.loadState === 'empty',
    playLabel,
    onPlay: () => {
      void (async () => {
        if (failed) {
          source.retry();
          return;
        }
        if (source.isPlaying) {
          await source.pause();
          return;
        }
        // A take still winding down must finish pausing before the chapter starts.
        await pauseTake();
        await rewind();
        await source.play();
      })();
    },
  };
}

/**
 * The hero and the player are one sheet. Opening it keeps the script where
 * it is and grows it to reading size, slides the title over to the player
 * header, then raises the keys from below the screen.
 *
 * This file owns the open: the gesture, `progress` and the layout it drives.
 * It also picks each surface's mode, once: the hero is Canvas, the title's
 * sheet Hardware, and the player chrome sets its own two.
 */
export function Sheet({
  passage,
  turning,
  userId,
  onReload,
  anchorVerse,
  openVerse,
  recovery,
  chapterName,
  milestoneName,
  onBack,
  onOpenBook,
  sync,
  onDownload,
  downloadState,
  onCaptureActiveChange,
  onRegisterCaptureControls,
  onPericopeAnchorChange,
}: {
  passage: Ready;
  /** `passage` is the last pericope, held while `anchorVerse`'s loads. */
  turning: boolean;
  userId: number | null;
  /** Re-reads the passage, e.g. after recording claims its chapter. */
  onReload: () => void;
  /** Verse this passage was opened on; source audio seeks here. */
  anchorVerse: number;
  /** Pericope swipe / Previous–Next updates the active unit (#884). */
  onPericopeAnchorChange?: (anchorVerse: number) => void;
  /** In verse mode, the verse Record opens on, e.g. a recovered take's. */
  openVerse?: number;
  /** A paused take this page was opened to pick back up, as it was saved. */
  recovery?: PassageRecovery | null;
  /** e.g. "Mark 14"; the title's sheet links it up to the book page. */
  chapterName: string;
  milestoneName: string;
  onBack: () => void;
  onOpenBook: () => void;
  sync: HeaderSync;
  onDownload: () => void;
  downloadState: ReturnType<typeof usePassage>['downloadState'];
  onCaptureActiveChange?: (active: boolean) => void;
  onRegisterCaptureControls?: (controls: CaptureControls | null) => void;
}) {
  const { spacing } = useTheme();
  const haptics = useHaptics();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReducedMotion();
  const focused = useIsFocused();
  const { preview } = useScriptMetrics();
  const [expanded, setExpanded] = useState(false);
  /** The player is open and still; phrases are only drawn then. */
  const [atRest, setAtRest] = useState(false);
  /**
   * The player has been opened. Notes and source audio only show in it, so
   * neither loads before then; once opened they stay, so closing keeps
   * playback and the notes.
   */
  const [playerOpened, setPlayerOpened] = useState(false);
  const [recordMode, setRecordMode] = useState(false);
  const [titleSheetOpen, setTitleSheetOpen] = useState(false);
  const [container, setContainer] = useState(0);
  const [header, setHeader] = useState(0);
  const [actions, setActions] = useState(0);
  const [panel, setPanel] = useState(0);
  const [keys, setKeys] = useState(0);
  const progress = useSharedValue(0);
  const scriptRef = useRef<ScrollViewInstance>(null);

  const headerBottom = insets.top + header;
  const scriptTop = headerBottom + spacing.sm;
  const actionsTop = scriptTop + preview + spacing.lg;
  const collapsed = actionsTop + actions + spacing.xl;
  const range = Math.max(1, container - collapsed);
  const fullScript = Math.max(preview, container - headerBottom - panel);
  // Settings picks the unit, or a recovered take's own; a chapter without
  // pericopes is verse by verse.
  const { draftingUnit } = useDraftingUnit();
  const unit = passage.wholeChapter ? 'verse' : recovery?.unit ?? draftingUnit;
  const recorder = useRecorder({
    passage,
    turning,
    userId,
    unit,
    openVerse,
    sessionVerse: recovery?.verse,
    expanded,
    showing: expanded && recordMode,
    focused,
    downloading: downloadState === 'downloading',
    onReload,
    onCaptureActiveChange,
    onRegisterCaptureControls,
  });
  // A failed load says so in Listen and waits for Retry there.
  const notes = usePassageNotes(passage, userId, playerOpened);
  /** Everyone's takes, over Record so a take playing keeps playing. */
  const [reviewOpen, setReviewOpen] = useState(false);
  const review = useTakeReview({
    audio: recorder.review,
    userId,
    open: reviewOpen,
    onMakeOfficial: recorder.makeOfficial,
  });
  // A sheet left up would sit over a screen pushed on top.
  useEffect(() => {
    if (!focused) setReviewOpen(false);
  }, [focused]);
  /** A take is lifted to delete it: everything but the fan dims. */
  const [lifted, setLifted] = useState(false);
  const { capturing } = recorder;
  // A recovered or live take can arrive after Listen opened, or after a drag
  // that never went through open(). Record stays up for the whole take so
  // Eject is reachable; Discard is not the only way out.
  const showRecord = recordMode || capturing;
  /** The translation note on the blue screen, by id so a reload keeps it. */
  const [noteId, setNoteId] = useState<string | null>(null);
  /** Where its phrase was tapped; the blue grows from there. */
  const [noteFrom, setNoteFrom] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [noteClosing, setNoteClosing] = useState(false);
  /** The note last read; its phrase stays marked in the script. */
  const [lastNoteId, setLastNoteId] = useState<string | null>(null);
  useEffect(() => {
    if (noteId !== null) setLastNoteId(noteId);
  }, [noteId]);
  const noteIndex = useMemo(
    () => indexOfNote(notes.notes, noteId),
    [notes.notes, noteId],
  );
  const lastNote = useMemo(
    () => indexOfNote(notes.notes, lastNoteId),
    [notes.notes, lastNoteId],
  );
  // A note belongs to the open player's Listen side.
  const openNote = useCallback(
    (index: number, from?: { x: number; y: number }) => {
      const target = notes.notes[index];
      if (!expanded || recordMode || !target) return;
      if (noteId === null) setNoteFrom(from ?? null);
      setNoteClosing(false);
      setNoteId(target.id);
    },
    [expanded, recordMode, notes.notes, noteId],
  );
  const noteOpen = noteIndex !== null && expanded && !recordMode;
  useEffect(() => {
    if (!expanded || recordMode) setNoteId(null);
  }, [expanded, recordMode]);
  // The notes can reload without it; don't hold on to a note that's gone.
  useEffect(() => {
    if (noteId !== null && noteIndex === null) setNoteId(null);
  }, [noteId, noteIndex]);
  const noteKey = (to: number, direction: 'Previous' | 'Next'): KeyAction => {
    const target = notes.notes[to];
    return {
      label: target ? `${direction} note: ${target.quote}` : direction,
      disabled: !target,
      onPress: () => {
        setNoteClosing(false);
        if (target) setNoteId(target.id);
      },
    };
  };
  const scriptNotes = useMemo(
    () =>
      atRest
        ? {
            chips: notes.chips,
            quotes: notes.notes.map(n => n.quote),
            unplaced: notes.notes.filter(n => n.span === null).length,
            unplacedAt: unplacedByVerse(notes.notes),
            current: lastNote,
            // Notes are Listen's; the chips stay, quiet, but don't open in Record.
            onOpen: showRecord ? undefined : openNote,
            dimmed: showRecord,
          }
        : undefined,
    [atRest, notes, lastNote, showRecord, openNote],
  );
  const { isOnline, hasResolved } = useConnectivity();
  const [playingVerse, setPlayingVerse] = useState<number | null>(null);
  const steps = recorder.verse;
  const scopeLabel = steps ? `Verse ${steps.current}` : passage.reference;
  const [questionsOpen, setQuestionsOpen] = useState(false);
  // Like the notes, they load the first time they're asked for, then stay.
  const [questionsAsked, setQuestionsAsked] = useState(false);
  const questions = usePassageQuestions({
    passage,
    userId,
    verse: steps?.current ?? null,
    enabled: questionsAsked,
  });
  useEffect(() => {
    if (!focused) setQuestionsOpen(false);
  }, [focused]);
  const [resourcesOpen, setResourcesOpen] = useState(false);
  // The full list loads the first time the card opens, or in the background
  // once the previews settle, then stays.
  const [resourcesAsked, setResourcesAsked] = useState(false);
  const [prefetchAsked, setPrefetchAsked] = useState(false);
  const [peekHeight, setPeekHeight] = useState(0);
  const images = usePassageImages({
    passage,
    userId,
    enabled: resourcesAsked || prefetchAsked,
  });
  // A background load that failed tries again when the card opens, as the
  // card's first open used to.
  const imagesRef = useRef(images);
  useEffect(() => {
    imagesRef.current = images;
  });
  useEffect(() => {
    if (resourcesOpen && imagesRef.current.state.status === 'failed') {
      void imagesRef.current.retry();
    }
  }, [resourcesOpen]);
  // A few previews for the docked card, from the first verses only, once
  // the page has arrived. The full list follows in the background once the
  // previews settle, so it's usually in by the time the card opens, without
  // holding up the page or the previews.
  const [previewsAsked, setPreviewsAsked] = useState(false);
  useEffect(() => {
    const wait = setTimeout(() => setPreviewsAsked(true), PREVIEW_DELAY_MS);
    return () => clearTimeout(wait);
  }, []);
  const firstImages = usePassageImages({
    passage,
    userId,
    enabled: previewsAsked,
    firstVerses: PREVIEW_COUNT,
  });
  const previewsSettled =
    previewsAsked && firstImages.state.status !== 'loading';
  useEffect(() => {
    if (previewsSettled) setPrefetchAsked(true);
  }, [previewsSettled]);
  // The full list once it's in, else the first verses'. All of them, so
  // the card can skip a thumbnail that won't load.
  const previewSource = images.state.status === 'ready' ? images : firstImages;
  const previews =
    previewSource.state.status === 'ready' ? previewSource.state.items : [];
  const previewsScope = `${previewSource === images ? 'all' : 'first'}:${
    previewSource.scope
  }:${previewSource.state.status}`;
  useEffect(() => {
    if (!focused || expanded) setResourcesOpen(false);
  }, [focused, expanded]);
  useEffect(() => {
    if (!resourcesOpen || !focused) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setResourcesOpen(false);
      return true;
    });
    return () => sub.remove();
  }, [resourcesOpen, focused]);
  // Until the text is in, the script shows why instead.
  const versePages =
    steps !== null && expanded && passage.downloaded && steps.verses.length > 0;
  const pericopeNav = useChapterPericopeSteps({
    enabled:
      unit === 'pericope' &&
      !passage.wholeChapter &&
      onPericopeAnchorChange !== undefined,
    bookId: passage.assignment.bookId ?? 0,
    chapterNumber: passage.assignment.chapterNumber,
    projectId: passage.assignment.projectId,
    chapterName,
    bookName: passage.assignment.bookName ?? '',
    activeAnchor: anchorVerse,
    onChange: onPericopeAnchorChange ?? (() => undefined),
    audioState: recorder.stepGuard.audioState,
    discardCapture: recorder.stepGuard.discardCapture,
    isStopPending: recorder.stepGuard.isStopPending,
    resetCapture: recorder.stepGuard.resetCapture,
    stepAfterDelete: recorder.stepGuard.stepAfterDelete,
    locked: recorder.stepGuard.locked,
  });
  const pericopePages = pericopeNav !== null && expanded && passage.downloaded;
  // Same gate as Legacy's source bar: no API until /health resolves.
  const source = useSourceAudio({
    projectId: passage.assignment.projectId,
    bookCode: passage.assignment.bookCode,
    chapter: passage.assignment.chapterNumber,
    bibleId: passage.assignment.bibleId,
    languageCode: passage.assignment.sourceLanguageCode,
    verse: steps?.current ?? anchorVerse,
    enabled: !showRecord,
    deferred: !playerOpened,
    isOnline: hasResolved && isOnline,
    userId,
    onPlayingVerseChange: setPlayingVerse,
  });
  // The waveform and scrubbing cover the passage, not the whole chapter.
  const span = sourceWindow(
    passage.verses,
    passage.assignment.chapterNumber,
    source.verseTimestamps,
    source.dblAudioBibleId,
    source.durationMs,
  );
  const sourceProgress = windowProgress(
    source.positionMs,
    source.durationMs,
    span,
  );
  // The source is already on the next pericope while the last one is held, so
  // the held one's span must not scrub, stop or rewind it.
  const seekSource =
    source.durationMs > 0 && !turning
      ? (ratio: number) => {
          void source.seek(windowSeekMs(ratio, source.durationMs, span));
        }
      : undefined;
  // Listen ends with the passage, and plays it again from the top.
  const spanEnd = turning ? null : span?.endMs ?? null;
  const { isPlaying, positionMs, pause: pauseSource } = source;
  // Only crossing the end stops it: right after a replay's rewind the
  // position can still read the old end for a tick.
  const lastPositionRef = useRef(positionMs);
  useEffect(() => {
    const last = lastPositionRef.current;
    if (spanEnd === null) {
      // The new end isn't known mid-turn, so don't advance: a crossing now
      // still counts once it is. A turn back does move the start down.
      lastPositionRef.current = Math.min(last, positionMs);
      return;
    }
    lastPositionRef.current = positionMs;
    if (!isPlaying) return;
    if (last < spanEnd && positionMs >= spanEnd) void pauseSource();
  }, [spanEnd, isPlaying, positionMs, pauseSource]);
  // Play is off on a note, so the chapter can't keep playing under it.
  useEffect(() => {
    if (noteOpen && isPlaying) void pauseSource();
  }, [noteOpen, isPlaying, pauseSource]);
  const rewind = async () => {
    if (span && !turning && source.positionMs >= span.endMs) {
      await source.seek(span.startMs);
    }
  };
  // Verse mode marks its own place once the source stops. Without verse
  // timings the source can't say which verse is playing, so neither mode
  // claims one (#884).
  const timed = (source.verseTimestamps?.length ?? 0) > 0;
  const heardVerse = !timed || (steps && !isPlaying) ? null : playingVerse;
  // Verse mode takes up the last verse heard once the source stops, so Record
  // opens there. Moving it mid-play would seek against the playback.
  const goVerse = steps?.go;
  const stepCurrent = steps?.current;
  const lastHeard = useRef<number | null>(null);
  useEffect(() => {
    if (heardVerse !== null) {
      lastHeard.current = heardVerse;
      return;
    }
    const heard = lastHeard.current;
    lastHeard.current = null;
    if (!goVerse || heard === null || heard === stepCurrent) return;
    if (!steps?.verses.some(v => v.verseNumber === heard)) return;
    goVerse(heard);
    // Only the verse playing moves the place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heardVerse]);

  // A tapped verse row plays once it's the place and the source has loaded.
  const [playAt, setPlayAt] = useState<number | null>(null);
  // Once the place reaches it, moving away again drops the play.
  const reachedPlayAt = useRef(false);
  const { loadState, verseTimestamps, dblAudioBibleId } = source;
  const { pauseTakePlayback } = recorder;
  const replayVerse = (verse: number) =>
    hasVerseStart(verse, verseTimestamps, dblAudioBibleId)
      ? () => {
          void source.seek(
            verseStartMs(verse, verseTimestamps, dblAudioBibleId),
          );
        }
      : null;
  useEffect(() => {
    if (playAt === null) return;
    if (showRecord || !expanded || loadState === 'error') {
      setPlayAt(null);
      return;
    }
    if (playAt !== stepCurrent) {
      if (reachedPlayAt.current) setPlayAt(null);
      return;
    }
    reachedPlayAt.current = true;
    if (loadState !== 'ready') return;
    setPlayAt(null);
    // Without its timing it would play from the top of the chapter.
    if (!hasVerseStart(playAt, verseTimestamps, dblAudioBibleId)) {
      return;
    }
    void (async () => {
      await pauseTakePlayback();
      // Keep the target attached to playback, including when Listen is already playing.
      await source.play(verseStartMs(playAt, verseTimestamps, dblAudioBibleId));
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playAt, stepCurrent, loadState, showRecord, expanded]);

  // A new open transition earns a tick; springing back to an already-open
  // player only restores its resting layout. Ignore callbacks it supersedes.
  const animation = useRef({ id: 0, open: false, tick: false });
  const targetOnUI = useSharedValue<AnimationTarget>({ id: 0, open: false });
  const heroDragStart = useSharedValue<AnimationTarget>({ id: 0, open: false });
  const headerDragStart = useSharedValue<AnimationTarget>({
    id: 0,
    open: false,
  });
  const settled = useCallback(
    (id: number) => {
      const current = animation.current;
      if (current.id !== id || !current.open) return;
      if (current.tick) {
        current.tick = false;
        haptics.press();
      }
      setAtRest(true);
    },
    [haptics],
  );
  const animateTo = useCallback(
    (open: boolean, velocity = 0) => {
      const previous = animation.current;
      const id = previous.id + 1;
      animation.current = {
        id,
        open,
        tick: open && (!previous.open || previous.tick),
      };
      targetOnUI.value = { id, open };
      setExpanded(open);
      if (open) setPlayerOpened(true);
      // Hundreds of phrases resizing with the script every frame is the
      // lag; they wait out the motion as plain text.
      setAtRest(false);
      // The hero previews the first verses, wherever the player was scrolled.
      if (!open) scriptRef.current?.scrollTo({ y: 0, animated: true });
      const target = open ? 1 : 0;
      cancelAnimation(progress);
      // A drag can reach 1 before the spring runs, skipping its callback.
      if (open && Math.abs(progress.value - 1) < 0.01) {
        progress.value = 1;
        settled(id);
        return;
      }
      const done = (finished?: boolean) => {
        'worklet';
        if (finished && open) scheduleOnRN(settled, id);
      };
      progress.value = reduceMotion
        ? withTiming(target, { duration: 0 }, done)
        : withSpring(target, { ...NEXT_SPRING, velocity }, done);
    },
    [progress, reduceMotion, settled, targetOnUI],
  );
  const open = useCallback(
    (record: boolean) => {
      // A take in progress (or recovered) always opens on the recorder.
      setRecordMode(record || capturing);
      animateTo(true);
    },
    [animateTo, capturing],
  );

  // A take in progress asks first, the same leave prompt as backing out.
  const {
    discardCapture,
    getCaptureToken,
    pauseForLeave,
    resumeForLeave,
    isResumePending,
    captureState,
  } = recorder;
  type LeavePrompt = { token: object; pausedByPrompt: boolean };
  const [leaving, setLeaving] = useState<LeavePrompt | null>(null);
  // Reserve the operation synchronously, before pause can yield or re-render.
  const leaveAttempt = useRef<LeavePrompt | null>(null);
  const currentCaptureToken = capturing ? getCaptureToken() : null;
  useEffect(() => {
    if (
      leaveAttempt.current &&
      leaveAttempt.current.token !== currentCaptureToken
    ) {
      leaveAttempt.current = null;
      setLeaving(null);
    }
  }, [currentCaptureToken]);
  useEffect(
    () => () => {
      leaveAttempt.current = null;
    },
    [],
  );
  const close = useCallback(() => {
    if (!capturing) {
      animateTo(false);
      return;
    }
    const token = getCaptureToken();
    if (
      !token ||
      leaveAttempt.current ||
      (captureState !== 'recording' && captureState !== 'paused')
    )
      return;
    const attempt: LeavePrompt = { token, pausedByPrompt: false };
    leaveAttempt.current = attempt;
    // A Resume still starting reads paused, but the mic is about to go live
    // and would record under the prompt.
    const needsPause = captureState === 'recording' || isResumePending();
    void (async () => {
      if (needsPause) {
        attempt.pausedByPrompt = await pauseForLeave(token);
      }
      if (leaveAttempt.current !== attempt) return;
      if (
        getCaptureToken() !== token ||
        (needsPause && !attempt.pausedByPrompt)
      ) {
        leaveAttempt.current = null;
        return;
      }
      setLeaving(attempt);
    })();
  }, [
    capturing,
    captureState,
    animateTo,
    getCaptureToken,
    pauseForLeave,
    isResumePending,
  ]);
  const leaveDialog: Omit<DialogProps, 'visible'> | null = leaving
    ? {
        title: CAPTURE_LEAVE_TITLE,
        message: CAPTURE_LEAVE_MESSAGE,
        confirmLabel: CAPTURE_LEAVE_DISCARD,
        cancelLabel: CAPTURE_LEAVE_RESUME,
        onConfirm: () => {
          if (leaveAttempt.current !== leaving) return;
          leaveAttempt.current = null;
          setLeaving(null);
          if (getCaptureToken() !== leaving.token) return;
          void discardCapture().then(() => animateTo(false));
        },
        onCancel: () => {
          if (leaveAttempt.current !== leaving) return;
          leaveAttempt.current = null;
          setLeaving(null);
          if (leaving.pausedByPrompt) void resumeForLeave(leaving.token);
        },
      }
    : null;
  const send = useStageSend({
    passage,
    userId,
    capturing,
    onSent: onReload,
  });
  // One question at a time, drawn as the Next dialog. The last one stays
  // while it fades out.
  const asked = leaveDialog ?? recorder.confirm ?? send.dialog;
  const lastAsked = useRef(asked);
  if (asked) lastAsked.current = asked;

  // A screen pushed over the open player gets back presses first.
  useEffect(() => {
    if (!expanded || !focused) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (noteOpen) setNoteClosing(true);
      else close();
      return true;
    });
    return () => sub.remove();
  }, [expanded, focused, close, noteOpen]);

  const beginDrag = (id: number) => {
    if (animation.current.id === id) setAtRest(false);
  };
  const finishDrag = (id: number, open: boolean | null, velocity: number) => {
    const current = animation.current;
    // A newer command (such as Android Back) wins over a queued drag end.
    if (current.id !== id) return;
    animateTo(open ?? current.open, velocity);
  };

  // The collapsed hero drags open; once open, only the header drags it
  // closed, so the script keeps its own scrolling.
  const drag = (enabled: boolean, began: SharedValue<AnimationTarget>) =>
    Gesture.Pan()
      .enabled(enabled)
      .activeOffsetY([-12, 12])
      .onStart(() => {
        const target = targetOnUI.value;
        began.value = target;
        scheduleOnRN(beginDrag, target.id);
      })
      .onUpdate(e => {
        const start = began.value;
        if (start.id !== targetOnUI.value.id) return;
        progress.value = Math.min(
          1,
          Math.max(0, Number(start.open) - e.translationY / range),
        );
      })
      .onEnd((e, success) => {
        const start = began.value;
        if (start.id !== targetOnUI.value.id) return;
        if (!success) {
          scheduleOnRN(finishDrag, start.id, null, 0);
          return;
        }
        const shouldOpen = start.open
          ? progress.value > 1 - SNAP_AT && e.velocityY < FLING
          : progress.value > SNAP_AT || e.velocityY < -FLING;
        scheduleOnRN(finishDrag, start.id, shouldOpen, -e.velocityY / range);
      });

  // Overlaps the materials fading out on the same cream, so the keys come
  // up out of the page instead of arriving after it.
  const chromeStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0.45, 0.8], [0, 1], 'clamp'),
    transform: [
      {
        translateY: interpolate(
          progress.value,
          [0.4, 1],
          [(panel || container) * 0.4, 0],
          'clamp',
        ),
      },
    ],
  }));

  const measure = (set: (h: number) => void) => (e: LayoutChangeEvent) =>
    set(Math.round(e.nativeEvent.layout.height));
  const title = passage.title ?? passage.reference;

  return (
    <View style={styles.sheet} onLayout={measure(setContainer)}>
      <ColorModeScope value="canvas">
        <PassageHero
          passage={passage}
          takes={recorder.takes}
          title={title}
          downloadState={downloadState}
          progress={progress}
          expanded={expanded}
          playingVerse={heardVerse}
          verseSteps={steps}
          versesAreDraft={recorder.versesAreDraft}
          versePages={versePages}
          pericopeSteps={pericopeNav}
          pericopePages={pericopePages}
          recordBlocked={recorder.cannotRecord}
          notices={recorder.notices}
          layout={{
            measured: header > 0 && actions > 0 && container > 0,
            collapsed,
            range,
            statusBar: insets.top,
            scriptTop: [scriptTop, headerBottom],
            scriptHeight: [preview, fullScript],
            actionsTop,
          }}
          openGesture={drag(!expanded, heroDragStart)}
          closeGesture={drag(expanded && !capturing, headerDragStart)}
          scriptRef={scriptRef}
          onHeaderLayout={setHeader}
          onActionsLayout={setActions}
          notes={scriptNotes}
          onOpen={record => open(record)}
          onBack={() => {
            recorder.releaseReview();
            onBack();
          }}
          onClose={close}
          sync={sync}
          onDownload={onDownload}
          // Its book link would leave without asking, unlike Close.
          onTitlePress={capturing ? undefined : () => setTitleSheetOpen(true)}
          covered={noteOpen}
        />
      </ColorModeScope>
      {steps ? (
        <VerseList
          verses={steps.verses}
          onOpen={verseNumber => {
            steps.go(verseNumber);
            open(false);
            reachedPlayAt.current = false;
            setPlayAt(verseNumber);
          }}
          bottomInset={peekHeight}
        />
      ) : null}
      {/* The page's own mode, like the Verses list it floats over. */}
      <ResourcesCard
        shown={!expanded}
        open={resourcesOpen}
        onOpenChange={to => {
          if (to) setResourcesAsked(true);
          setResourcesOpen(to);
        }}
        maxHeight={container - headerBottom - spacing.sm}
        player={progress}
        onPeekHeight={setPeekHeight}
        images={images}
        previews={previews}
        previewsScope={previewsScope}
        onRetryImages={() => void images.retry()}
      />
      <ColorModeScope value="hardware">
        <TitleSheet
          visible={titleSheetOpen}
          title={title}
          chapterName={chapterName}
          milestoneName={milestoneName}
          send={send.row}
          onSend={send.open}
          onClose={() => setTitleSheetOpen(false)}
          onOpenBook={() => {
            recorder.releaseReview();
            onOpenBook();
          }}
          onOpenQuestions={() => {
            setQuestionsAsked(true);
            setQuestionsOpen(true);
          }}
          onOpenReview={
            review.available && !capturing
              ? () => {
                  open(true);
                  setReviewOpen(true);
                }
              : undefined
          }
        />
        <TakeReview
          visible={reviewOpen}
          scopeLabel={scopeLabel}
          owners={review.owners}
          onClose={() => setReviewOpen(false)}
        />
        <PassageQuestions
          visible={questionsOpen}
          scopeLabel={scopeLabel}
          scope={questions.scope}
          state={questions.state}
          onRetry={() => void questions.retry()}
          onClose={() => setQuestionsOpen(false)}
        />
      </ColorModeScope>
      <PlayerChrome
        shown={expanded}
        style={chromeStyle}
        onLayout={measure(setPanel)}
        onKeysLayout={measure(setKeys)}
        fanShown={showRecord}
        footerCovered={noteOpen}
        fan={
          <LayoutAnimationConfig skipEntering>
            <TakeFan
              {...recorder.fan}
              visible={showRecord}
              onLiftChange={setLifted}
            />
          </LayoutAnimationConfig>
        }
        footer={
          <Footer
            passage={passage}
            recordMode={showRecord}
            record={recorder.footer}
            listen={{
              progress: sourceProgress,
              onSeek: seekSource,
              verseChips: timed,
            }}
            notices={recorder.notices}
            notesStatus={
              hasNotesStatus(notes.status) ? (
                <NotesStatus status={notes.status} onRetry={notes.retry} />
              ) : null
            }
            dimmed={lifted}
          />
        }
        keys={
          <PlayerKeys
            recordMode={showRecord}
            onRecordModeChange={setRecordMode}
            modeLocked={capturing}
            record={recorder.keys}
            listen={
              noteOpen
                ? // Notes have no audio yet (tap-to-hear, DES-2989).
                  {
                    playing: false,
                    playDisabled: true,
                    playLabel: "This note's audio isn't available yet",
                    onPlay: () => undefined,
                  }
                : listenKeys(source, recorder.pauseTakePlayback, rewind)
            }
            previous={
              noteOpen
                ? noteKey(noteIndex - 1, 'Previous')
                : steps
                ? verseTurn(steps, 'previous', heardVerse, replayVerse)
                : pericopeTurn(pericopeNav, 'previous')
            }
            next={
              noteOpen
                ? noteKey(noteIndex + 1, 'Next')
                : steps
                ? verseTurn(steps, 'next', heardVerse, replayVerse)
                : pericopeTurn(pericopeNav, 'next')
            }
          />
        }
      />
      {lastAsked.current ? (
        <Dialog
          {...lastAsked.current}
          visible={asked !== null}
          testID="passage-confirm"
        />
      ) : null}
      {noteOpen ? (
        <ColorModeScope value="accent">
          <NoteScreen
            notes={notes.notes}
            index={noteIndex}
            bottom={keys}
            from={noteFrom}
            closing={noteClosing}
            onIndexChange={i => setNoteId(notes.notes[i]?.id ?? null)}
            onClose={() => setNoteClosing(true)}
            onClosed={() => {
              setNoteId(null);
              setNoteClosing(false);
            }}
          />
        </ColorModeScope>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({ sheet: { flex: 1 } });

function unplacedByVerse(notes: { span: unknown; verse: string | null }[]) {
  const at = new Map<string, number[]>();
  notes.forEach((n, i) => {
    if (n.span !== null) return;
    const key = n.verse ?? '';
    at.set(key, [...(at.get(key) ?? []), i]);
  });
  return at;
}

function indexOfNote(notes: { id: string }[], id: string | null) {
  const index = id === null ? -1 : notes.findIndex(n => n.id === id);
  return index < 0 ? null : index;
}
