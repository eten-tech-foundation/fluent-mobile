import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import * as FileSystem from 'expo-file-system/legacy';
import {
  addRecordingTake,
  findOfficialAtOtherAnchor,
  getAllTakesForVerse,
  getRecordingById,
  getTakesForVerse,
  selectRecordingTake,
  setCanonicalTake,
  verseHasMultipleRecorders,
} from '../db/repository';
import type { Recording, RecordingWithOwner } from '../types/db/types';
import {
  deleteFile,
  ensureRecordingsDir,
  fileExists,
  fileSize,
  recordingPath,
  recordingsScratchPath,
} from '../utils/audioStorage';
import { getRemuxNativeModule } from '../audio/aacRemux';
import { concatAdtsSegments } from '../audio/concatAdtsSegments';
import { ensureSeekableTakeUri } from '../audio/ensureSeekableTakeUri';
import type { PlaybackPauseOptions } from '../audio/playbackTypes';
import { logger } from '../utils/logger';
import { allocateTakeId } from '../utils/takeId';
import { claimChapterOffline } from '../db/repository';
import { syncChapterClaim } from '../services/chapterClaimSync';
import { usePlaybackEngine } from './usePlaybackEngine';
import { useRecordingEngine } from './useRecordingEngine';
import { getConnectivitySnapshot } from '../services/connectivity';
import { notifyPendingUploads } from '../services/uploadOrchestrator';
import { deleteRecordingTakeWithUploadState } from '../services/recordingTakeDeletion';
import { onRecordingDataChanged } from '../services/recordingDataEvents';
import {
  dropStitchedDraftSpot,
  forgetStitchedDraftSpot,
  readStitchedDraftSpot,
  rememberStitchedDraftSpot,
  type StitchedDraftSpot,
} from '../services/stitchedDraftSpots';
import { onUploadSessionEvent } from '../services/syncEvents';
import { shouldEndPlaybackOnIdle } from './playbackStatusGuards';
import { verseAudioReducer, type VerseAudioState } from './verseAudioReducer';
import { MAX_RECORDING_TAKES } from '../constants/recordingTakes';
import type { DraftingUnit } from '../services/draftingUnitPreference';
import type { RecordingGranularity } from '../types/db/types';
import {
  formatCoveredViewsKey,
  type RecordingUnitCapture,
  type VerseViewRef,
} from '../utils/recordingRange';
import {
  uniqueTakesById,
  type StitchedTakeRow,
  type StitchSegment,
} from '../utils/crossGranularityRows';
import {
  advanceStitchQueue,
  createStitchQueue,
  currentStitchUri,
  type StitchQueue,
} from '../utils/stitchQueue';
import {
  clearPausedTake,
  listPausedTakes,
  upsertPausedTake,
  type PausedTakeCapture,
  type PausedTakeMarker,
  type PausedTakePhase,
} from '../services/pausedTakes';
import { isPausedTakeForeign } from '../services/pausedTakeOwner';
import { decideRecovery } from '../services/pausedTakeRecovery';
import { RECORD_FOREIGN_PAUSED_TAKE } from '../constants/messages';

export type { RecordingUnitCapture };

const log = logger.create('useVerseAudio');

/**
 * Take ids whose Stop save is running in this process. The saving marker is
 * durable, so verse-open hydration can't tell a live save from an interrupted
 * one by the marker alone; a live one must not be recovered into paused (#1047).
 * Process-local on purpose: after process death the set is empty and the
 * marker is a genuine interruption.
 */
const inFlightSaveTakeIds = new Set<string>();

/** Frozen at successful `start()` — `stop()` must not read live recording props. */
export type CapturePersistSnapshot = {
  bibleTextId: number;
  /** Active verse view — mixed take_number cap/list scope (#410). */
  viewBibleTextId: number;
  /** Project unit at capture (#613). */
  projectUnitId: number | null;
  granularity: RecordingGranularity;
  startChapter: number;
  startVerse: number;
  endChapter: number;
  endVerse: number;
};

export type PersistTakeArgs = CapturePersistSnapshot & {
  /**
   * Stable `recordings.id`, allocated before the save starts and reused by any
   * retry, so a save interrupted around the DB commit resolves to one take (#1047).
   */
  id: string;
  tempUri: string;
  tempUris?: string[];
  durationMs: number;
};

export type VerseAudioPersistDeps = {
  persistTake?: (
    args: PersistTakeArgs,
  ) => Promise<{ id: string; localFilePath: string }>;
  loadTakes?: (bibleTextId: number) => Promise<Recording[]>;
  /** Look up a take by id — tells verse-open whether a save intent already committed (#1047). */
  findTakeById?: (id: string) => Promise<Recording | null>;
  loadAllTakes?: (bibleTextId: number) => Promise<RecordingWithOwner[]>;
  checkMultipleRecorders?: (bibleTextId: number) => Promise<boolean>;
  countTakesAtView?: (view: VerseViewRef) => Promise<number>;
  deleteTake?: (id: string) => Promise<void>;
  selectTake?: (id: string) => Promise<void>;
  /** Re-choosing a selected take whose upload failed (#886). */
  reassertTake?: (id: string) => Promise<boolean>;
  designateCanonical?: (id: string) => Promise<void>;
  findOfficialAtOtherAnchor?: (id: string) => Promise<Recording | null>;
};

export type ChapterClaimContext = {
  bibleId: number;
  bookId: number;
  chapterNumber: number;
  assignedUserId: number | null | undefined;
};

export type UseVerseAudioArgs = {
  bibleTextId: number | null;
  chapterAssignmentId?: number | null;
  /** Project unit for this chapter assignment — persisted on each take (#613). */
  projectUnitId?: number | null;
  userId?: number | null;
  /** When set, first recording on an unassigned chapter triggers claim (#268/#270). */
  chapterClaim?: ChapterClaimContext | null;
  onChapterClaimed?: () => void;
  chapterNumber?: number;
  verseNumber?: number;
  draftingUnit?: DraftingUnit;
  recordingUnit?: RecordingUnitCapture | null;
  /** A choice was refused because it would replace an official take at another anchor (#896). */
  onReplacementBlocked?: () => void;
} & VerseAudioPersistDeps;

/** Append a segment URI unless it is already the last one (pause/resume reuses the same file). */
function appendSegment(list: readonly string[], uri: string): string[] {
  return list[list.length - 1] === uri ? [...list] : [...list, uri];
}

/** A stitched row's id is its span, so a refreshed row can hold other takes. */
function sameSegments(
  a: readonly StitchSegment[],
  b: readonly StitchSegment[],
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (segment, i) =>
        segment.takeId === b[i].takeId &&
        segment.localFilePath === b[i].localFilePath &&
        segment.durationMs === b[i].durationMs,
    )
  );
}

/**
 * Best-effort removal of the intermediates a commit leaves behind: the capture
 * segments plus the scratch concat/remux outputs. A URI equal to the committed
 * take is never deleted.
 */
async function deleteTakeIntermediates(
  tempUris: readonly string[],
  committedUri: string,
  scratchUris: readonly string[],
): Promise<void> {
  const doomed = new Set<string>(scratchUris);
  for (const uri of tempUris) {
    doomed.add(uri);
    // ensureSeekableTakeUri remuxes `<capture>.aac` to `<capture>.m4a`.
    doomed.add(uri.replace(/\.aac$/i, '.m4a'));
  }
  doomed.delete(committedUri);
  await Promise.all(
    [...doomed].map(uri =>
      deleteFile(uri).catch(error => {
        log.warn('Failed to delete take intermediate file', { uri, error });
      }),
    ),
  );
}

export async function defaultPersistTake(
  args: PersistTakeArgs,
): Promise<{ id: string; localFilePath: string }> {
  const { id } = args;
  const tempUris = args.tempUris?.length ? args.tempUris : [args.tempUri];
  const scratchAac = recordingsScratchPath(id, '.aac');
  const scratchM4a = recordingsScratchPath(id, '.m4a');
  // A retry after the commit already landed: the take exists, so only finish
  // the cleanup. Never insert a second take or bump take numbers (#1047).
  const committed = await getRecordingById(id);
  if (committed) {
    await deleteTakeIntermediates(tempUris, committed.localFilePath, [
      scratchAac,
      scratchM4a,
    ]);
    return { id, localFilePath: committed.localFilePath };
  }
  await ensureRecordingsDir();
  const dest = recordingPath(id);
  // Concatenate the kill-safe ADTS segments into scratch space — never into the
  // final path, so the copy below is never a self-copy (#567).
  const captureUri = await concatAdtsSegments(tempUris, scratchAac);
  // Inject native MediaMuxer remux when linked (#233); ADTS stays playable if missing.
  const seekableUri = await ensureSeekableTakeUri(
    captureUri,
    getRemuxNativeModule(),
  );
  const finalDest = seekableUri.toLowerCase().endsWith('.aac')
    ? dest.replace(/\.m4a$/i, '.aac')
    : dest;
  if (seekableUri !== finalDest) {
    await FileSystem.copyAsync({ from: seekableUri, to: finalDest });
  }
  const fileSizeBytes = await fileSize(finalDest);
  // The take must not become visible / selected on an empty or missing file.
  // The capture segments are untouched, so the save can be retried (#1047).
  if (fileSizeBytes === undefined || fileSizeBytes <= 0) {
    await deleteFile(finalDest).catch(() => undefined);
    throw new Error('Staged take audio is missing or empty.');
  }
  await addRecordingTake({
    id,
    bibleTextId: args.bibleTextId,
    viewBibleTextId: args.viewBibleTextId,
    projectUnitId: args.projectUnitId,
    localFilePath: finalDest,
    durationMs: args.durationMs,
    fileSizeBytes,
    granularity: args.granularity,
    startChapter: args.startChapter,
    startVerse: args.startVerse,
    endChapter: args.endChapter,
    endVerse: args.endVerse,
  });
  await deleteTakeIntermediates(tempUris, finalDest, [scratchAac, scratchM4a]);
  return { id, localFilePath: finalDest };
}

function pausedTakeSessionKey(
  chapterAssignmentId: number | null | undefined,
  verseNumber: number | undefined,
  bibleTextId: number,
): string {
  return chapterAssignmentId !== null &&
    chapterAssignmentId !== undefined &&
    verseNumber !== undefined
    ? `${chapterAssignmentId}:${verseNumber}`
    : `bibleText:${bibleTextId}`;
}

/** The stored marker for this session, unless another account owns it. */
function findOwnPausedTake(
  sessionKey: string,
  userId: number | null,
): PausedTakeMarker | undefined {
  return listPausedTakes().find(
    m => m.sessionKey === sessionKey && !isPausedTakeForeign(m, userId),
  );
}

/** Capture span stored in the paused-take marker (drops the view-only id). */
function toMarkerCapture(snapshot: CapturePersistSnapshot): PausedTakeCapture {
  return {
    bibleTextId: snapshot.bibleTextId,
    granularity: snapshot.granularity,
    startChapter: snapshot.startChapter,
    startVerse: snapshot.startVerse,
    endChapter: snapshot.endChapter,
    endVerse: snapshot.endVerse,
  };
}

function defaultReassertTake(id: string): Promise<boolean> {
  // Lazy require keeps KV storage out of hook tests that inject their own.
  const { chooseLocalTakeAfterUnresolvedActivation } =
    require('../services/uploadOperationState') as typeof import('../services/uploadOperationState');
  return chooseLocalTakeAfterUnresolvedActivation(id);
}

/**
 * Composes recorder (#95) + player (#96) + storage (#94) + multi-take (#98)
 * behind the pure {@link verseAudioReducer}. Permission/Alert UX stays in the screen.
 */
export function useVerseAudio({
  bibleTextId,
  chapterAssignmentId = null,
  projectUnitId = null,
  userId = null,
  chapterClaim = null,
  onChapterClaimed,
  chapterNumber,
  verseNumber,
  draftingUnit = 'verse',
  recordingUnit = null,
  onReplacementBlocked,
  persistTake = defaultPersistTake,
  loadTakes,
  findTakeById = getRecordingById,
  loadAllTakes,
  checkMultipleRecorders,
  countTakesAtView: countTakesAtViewArg,
  deleteTake: deleteTakeFn = deleteRecordingTakeWithUploadState,
  selectTake: selectTakeFn = selectRecordingTake,
  reassertTake: reassertTakeFn = defaultReassertTake,
  designateCanonical: designateCanonicalFn = setCanonicalTake,
  findOfficialAtOtherAnchor:
    findOfficialAtOtherAnchorFn = findOfficialAtOtherAnchor,
}: UseVerseAudioArgs) {
  const countTakesAtView = useCallback(
    async (view: VerseViewRef): Promise<number> => {
      if (countTakesAtViewArg) {
        return countTakesAtViewArg(view);
      }
      const rows = await getTakesForVerse(
        view.bibleTextId,
        undefined,
        {
          chapterNumber: view.chapterNumber,
          verseNumber: view.verseNumber,
        },
        projectUnitId,
      );
      return rows.length;
    },
    [countTakesAtViewArg, projectUnitId],
  );
  const coveredViews = recordingUnit?.coveredViews;
  /**
   * Stable dep for the take load: the capture unit is re-resolved (new array
   * identity, same content) on playback transitions, and `loadTakesFn` gates
   * the reload effect that stops playback. Keying on identity killed audio
   * mid-take (#411).
   */
  const coveredViewsKey = formatCoveredViewsKey(coveredViews);

  const loadTakesFn = useCallback(
    async (id: number) => {
      if (loadTakes) {
        return loadTakes(id);
      }
      // Pericope view lists takes for the whole unit, not just the current
      // verse, so verse takes recorded elsewhere in the pericope can stitch
      // (#411). One query per covered verse: a pericope take spanning them all
      // comes back from each, hence the dedupe. `coveredViewsKey` re-keys the
      // callback when span content changes; read `coveredViews` from closure.
      if (draftingUnit === 'pericope' && coveredViewsKey !== '') {
        const groups = await Promise.all(
          (coveredViews ?? []).map(covered =>
            getTakesForVerse(
              covered.bibleTextId,
              undefined,
              {
                chapterNumber: covered.chapterNumber,
                verseNumber: covered.verseNumber,
              },
              projectUnitId,
            ),
          ),
        );
        return uniqueTakesById(groups);
      }
      const view =
        typeof chapterNumber === 'number' && typeof verseNumber === 'number'
          ? { chapterNumber, verseNumber }
          : undefined;
      return getTakesForVerse(id, undefined, view, projectUnitId);
    },
    // coveredViewsKey tracks span content; omit coveredViews to avoid identity-only array churn (#411).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      loadTakes,
      chapterNumber,
      verseNumber,
      draftingUnit,
      coveredViewsKey,
      projectUnitId,
    ],
  );
  const loadAllTakesFn = useCallback(
    (id: number) => {
      const view =
        typeof chapterNumber === 'number' && typeof verseNumber === 'number'
          ? { chapterNumber, verseNumber }
          : undefined;
      return loadAllTakes
        ? loadAllTakes(id)
        : getAllTakesForVerse(id, view, projectUnitId);
    },
    [loadAllTakes, chapterNumber, verseNumber, projectUnitId],
  );
  const checkMultipleRecordersFn = useCallback(
    (id: number) => {
      const view =
        typeof chapterNumber === 'number' && typeof verseNumber === 'number'
          ? { chapterNumber, verseNumber }
          : undefined;
      return checkMultipleRecorders
        ? checkMultipleRecorders(id)
        : verseHasMultipleRecorders(id, undefined, view, projectUnitId);
    },
    [checkMultipleRecorders, chapterNumber, verseNumber, projectUnitId],
  );

  /**
   * Auto-pause on background (#567). The engine calls `onAutoPause`; the ref
   * indirection lets it reach `pause` (defined below) without a circular
   * dependency. `autoPauseRef.current` is assigned right after `pause`.
   */
  const autoPauseRef = useRef<() => void>(() => {});
  const onAutoPause = useCallback(() => {
    autoPauseRef.current();
  }, []);
  const recording = useRecordingEngine({ onAutoPause });
  const playback = usePlaybackEngine();
  // Latest native position, readable inside callbacks without rebuilding them
  // every 100 ms.
  const positionMsRef = useRef(0);
  positionMsRef.current = playback.positionMs;
  const [state, dispatch] = useReducer(
    verseAudioReducer,
    'idle' as VerseAudioState,
  );
  const [takes, setTakes] = useState<Recording[]>([]);
  // Latest rows, for async callbacks that must not act on the list as it
  // was when they started.
  const takesRef = useRef<typeof takes>([]);
  const [allTakes, setAllTakes] = useState<RecordingWithOwner[]>([]);
  const [hasMultipleRecorders, setHasMultipleRecorders] = useState(false);
  const [takesLoadAttempt, setTakesLoadAttempt] = useState(0);
  // Key hydration to the exact take query. Pericope capture can resolve after
  // the verse query has loaded, which must immediately make the wider list
  // unready until that query completes (#979).
  const takesLoadKey = JSON.stringify([
    bibleTextId,
    chapterAssignmentId,
    chapterNumber,
    verseNumber,
    draftingUnit,
    projectUnitId,
    coveredViewsKey,
    takesLoadAttempt,
  ]);
  const [loadedTakesKey, setLoadedTakesKey] = useState<string | null>(null);
  const takesLoaded = bibleTextId === null || loadedTakesKey === takesLoadKey;
  const takesLoadedRef = useRef(takesLoaded);
  takesLoadedRef.current = takesLoaded;
  const takesLoadKeyRef = useRef(takesLoadKey);
  takesLoadKeyRef.current = takesLoadKey;
  takesRef.current = takes;
  const [playingTakeId, setPlayingTakeId] = useState<string | null>(null);
  /**
   * Take currently prepared in the player. Outlives `playingTakeId` (which
   * clears at the natural end of playback) so a finished take stays scrubbable
   * until it is stopped, deleted, or the verse changes (#176).
   */
  const [loadedTakeId, setLoadedTakeId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const capturePersistRef = useRef<CapturePersistSnapshot | null>(null);
  // The Stop in flight, from the press until it has saved or dropped the take.
  // Set synchronously, because Stop clears `capturePersistRef` at once while the
  // reducer still reads `recording`, so a verse step in that gap would offer a
  // Discard that does nothing and then publish the old verse's rows (#979).
  const stopInFlightRef = useRef<Promise<void> | null>(null);
  const isStopPending = useCallback(() => stopInFlightRef.current !== null, []);
  const [recoveredElapsedMs, setRecoveredElapsedMs] = useState(0);
  const recoveredSegmentsRef = useRef<string[]>([]);
  const recoveredElapsedMsRef = useRef(0);
  const allTakesRequestIdRef = useRef(0);
  const chapterAssignedRef = useRef(false);
  const activeBibleTextIdRef = useRef<number | null>(null);
  // Counts every activation of the take-load effect, even one that repeats an
  // earlier key (A -> B -> A). A delete started under one activation must not
  // publish rows or readiness under a later one (#979).
  const activationRef = useRef(0);
  // The key whose own load, paused-take check included, finished successfully.
  // A delete reload may mark a key ready only after that, so it cannot open
  // Record while recovery is still restoring its refs (#979).
  const loadSettledKeyRef = useRef<string | null>(null);
  // The key whose load failed, in the rows or in the paused-take check. Recovery
  // did not complete for it, so a delete reload retries the load instead of
  // marking it ready.
  const loadFailedKeyRef = useRef<string | null>(null);
  /**
   * `playback.play` / `load` briefly leave the engine `idle` while `replace`
   * runs. If verse state is already `playing` (Take 1 → Take 2), the natural-end
   * effect must not treat that gap as PLAYBACK_END (#298).
   */
  const playbackLoadInFlightRef = useRef(false);
  /** Bumped when an in-flight load ends so the natural-end effect re-checks. */
  const [playbackLoadGate, setPlaybackLoadGate] = useState(0);
  /** Remaining segments of a stitched row, or null when not stitching (#411). */
  const stitchQueueRef = useRef<StitchQueue | null>(null);
  const stitchRowIdRef = useRef<string | null>(null);
  /** The segments the queue was built from, to spot a refreshed row (#1080). */
  const stitchSegmentsRef = useRef<readonly StitchSegment[]>([]);
  /** Bumped when the stitch queue is cleared so in-flight segment loads abort. */
  const stitchPlaybackGenerationRef = useRef(0);
  /** Per-segment durations of the active stitched row, in queue order (#544). */
  const stitchDurationsRef = useRef<number[]>([]);
  /** Start offset (ms) of the current segment within the whole stitched row (#544). */
  const [stitchBaseMs, setStitchBaseMs] = useState(0);
  /** Where the bar sits while a segment load is in flight (the scrub target offset). */
  const [stitchHoldMs, setStitchHoldMs] = useState(0);
  /**
   * Keep the scrubbed offset visible until the native position stream catches
   * up. Android can report 0 briefly after play/seek around segment swaps.
   */
  const [stitchSeekHoldMs, setStitchSeekHoldMs] = useState<number | null>(null);
  /**
   * Pending stitched scrub target while `seekStitched` is loading/seeking or
   * paused before `playback.seek` settled. Consumed by `playStitched` so
   * explicit Play after a mid-scrub blur starts at the scrubbed offset (#1080).
   */
  const stitchPendingSeekRef = useRef<{
    rowId: string;
    index: number;
    offset: number;
  } | null>(null);

  /**
   * Account, chapter, project unit and covered verses of the draft whose spot
   * outlives this screen. Null until the pericope is resolved, when the takes
   * listed may still be one verse's (#1080).
   */
  const draftSpotOwner =
    draftingUnit === 'pericope' &&
    coveredViewsKey !== '' &&
    chapterAssignmentId !== null &&
    userId !== null
      ? {
          key: JSON.stringify([
            userId,
            chapterAssignmentId,
            projectUnitId,
            coveredViewsKey,
          ]),
          userId,
        }
      : null;
  const draftSpotOwnerRef = useRef(draftSpotOwner);
  draftSpotOwnerRef.current = draftSpotOwner;
  /** The spot this screen last played from; another screen's may replace it. */
  const draftSpotRef = useRef<StitchedDraftSpot | null>(null);

  /**
   * Clears this screen's queue and the spot it saved. A spot saved by another
   * Passage stays, so loading takes on open or a late stop can't lose it.
   */
  const clearStitchQueue = useCallback(() => {
    stitchPlaybackGenerationRef.current += 1;
    stitchQueueRef.current = null;
    stitchRowIdRef.current = null;
    stitchSegmentsRef.current = [];
    stitchDurationsRef.current = [];
    stitchPendingSeekRef.current = null;
    setStitchBaseMs(0);
    setStitchHoldMs(0);
    setStitchSeekHoldMs(null);
    if (draftSpotRef.current !== null) {
      dropStitchedDraftSpot(draftSpotRef.current);
      draftSpotRef.current = null;
    }
  }, []);

  /** The user moved on to another take or a capture: no spot survives it. */
  const abandonStitchedDraft = useCallback(() => {
    clearStitchQueue();
    if (draftSpotOwnerRef.current !== null) {
      forgetStitchedDraftSpot(draftSpotOwnerRef.current.key);
    }
  }, [clearStitchQueue]);

  /** Makes this screen's queue the draft's remembered spot. */
  const claimDraftSpot = useCallback((offsetMs: number) => {
    const owner = draftSpotOwnerRef.current;
    const queue = stitchQueueRef.current;
    const rowId = stitchRowIdRef.current;
    if (owner === null || queue === null || rowId === null) return;
    const spot: StitchedDraftSpot = {
      ...owner,
      rowId,
      segments: stitchSegmentsRef.current,
      queue,
      offsetMs,
    };
    draftSpotRef.current = spot;
    rememberStitchedDraftSpot(spot);
  }, []);

  // Every render, since the queue and pending seek are refs. Keeps the spot
  // current through segment changes, scrubs and the final pause on leaving.
  useEffect(() => {
    const spot = draftSpotRef.current;
    const queue = stitchQueueRef.current;
    if (spot === null || queue === null) return;
    const pendingSeek = stitchPendingSeekRef.current;
    spot.queue = queue;
    spot.offsetMs =
      pendingSeek !== null && pendingSeek.index === queue.index
        ? pendingSeek.offset
        : stitchSeekHoldMs ?? playback.positionMs;
  });

  /** Recompute the current segment's start offset for queue position `index`. */
  const syncStitchBase = useCallback((index: number) => {
    setStitchBaseMs(
      stitchDurationsRef.current.slice(0, index).reduce((a, d) => a + d, 0),
    );
  }, []);

  /**
   * Counts in-flight stitched-segment loads. While > 0 the row's position is
   * held at the segment's start, so the bar doesn't show the previous segment's
   * stale end position (or its reset to 0) during the file swap (#544).
   */
  const stitchLoadsRef = useRef(0);
  const [stitchSegmentLoading, setStitchSegmentLoading] = useState(false);

  const beginStitchLoad = useCallback(() => {
    stitchLoadsRef.current += 1;
    setStitchSegmentLoading(true);
  }, []);

  const endStitchLoad = useCallback(() => {
    stitchLoadsRef.current = Math.max(0, stitchLoadsRef.current - 1);
    if (stitchLoadsRef.current === 0) {
      setStitchSegmentLoading(false);
    }
  }, []);

  useEffect(() => {
    if (stitchSeekHoldMs === null) {
      return;
    }
    if (Math.abs(playback.positionMs - stitchSeekHoldMs) <= 50) {
      setStitchSeekHoldMs(null);
    }
  }, [playback.positionMs, stitchSeekHoldMs]);

  useEffect(() => {
    chapterAssignedRef.current = false;
  }, [chapterAssignmentId]);

  /**
   * Pericope view loads takes for the whole unit (#411), so "the selected
   * draft here" must still mean the active verse view — otherwise a verse-4
   * take answers for verse 3 and feeds the seek fallback.
   */
  const isTakeInActiveView = useCallback(
    (take: Recording) =>
      draftingUnit !== 'pericope' ||
      take.granularity === 'pericope' ||
      (take.startChapter === chapterNumber && take.startVerse === verseNumber),
    [chapterNumber, draftingUnit, verseNumber],
  );
  const selectedTake =
    takes.find(t => t.isSelected && isTakeInActiveView(t)) ?? null;
  const [rangeCapBlocked, setRangeCapBlocked] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const views = recordingUnit?.coveredViews;
    if (draftingUnit !== 'pericope' || !views?.length) {
      setRangeCapBlocked(false);
      return;
    }
    void Promise.all(views.map(view => countTakesAtView(view))).then(counts => {
      if (!cancelled) {
        setRangeCapBlocked(counts.some(c => c >= MAX_RECORDING_TAKES));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [countTakesAtView, draftingUnit, recordingUnit, takes]);

  const canRecordNewTake =
    draftingUnit === 'pericope'
      ? recordingUnit !== null && !rangeCapBlocked
      : takes.length < MAX_RECORDING_TAKES;
  const ownCanonicalTakeId =
    takes.find(t => t.isCanonical && isTakeInActiveView(t))?.id ?? null;

  const sessionKey =
    bibleTextId !== null
      ? pausedTakeSessionKey(chapterAssignmentId, verseNumber, bibleTextId)
      : null;

  const refreshAllTakes = useCallback(
    async (id: number) => {
      const requestId = ++allTakesRequestIdRef.current;
      try {
        const [rows, multi] = await Promise.all([
          loadAllTakesFn(id),
          checkMultipleRecordersFn(id),
        ]);
        if (requestId !== allTakesRequestIdRef.current) {
          return;
        }
        setAllTakes(rows);
        setHasMultipleRecorders(multi);
      } catch (error) {
        log.error('Failed to load all takes', { error });
      }
    },
    [loadAllTakesFn, checkMultipleRecordersFn],
  );

  // Recovered audio belongs to the account that paused it. If the account
  // changes under a mounted hook, let go of it so resume, discard, pause and
  // save can't act on it. Its marker and files stay for their owner. Declared
  // before the take load so that run hydrates the new account's own marker.
  const heldForUserIdRef = useRef(userId);
  const recordingIdleRef = useRef(false);
  recordingIdleRef.current = recording.status === 'idle';
  useEffect(() => {
    if (heldForUserIdRef.current === userId) return;
    heldForUserIdRef.current = userId;
    // A live native recorder is not recovered audio; the app blocks account
    // switches while one runs.
    if (!recordingIdleRef.current) return;
    if (recoveredSegmentsRef.current.length === 0) return;
    recoveredSegmentsRef.current = [];
    recoveredElapsedMsRef.current = 0;
    setRecoveredElapsedMs(0);
    capturePersistRef.current = null;
    setErrorMessage(null);
    dispatch({ type: 'DISCARD' });
  }, [userId]);

  useEffect(() => {
    let cancelled = false;
    // `activeBibleTextIdRef` is assigned synchronously below, so a newer run
    // overwrites it before this run's awaits resume. `cancelled` additionally
    // covers re-runs that keep the same bibleTextId (verseNumber /
    // chapterAssignmentId changes).
    const isStale = () =>
      cancelled || activeBibleTextIdRef.current !== bibleTextId;
    // Ready means the rows AND the paused-take check are settled. Marking it
    // earlier lets start() run before recovery has restored its refs, and the
    // late recovery would then overwrite the new capture's snapshot.
    const markLoaded = () => {
      if (isStale()) return;
      loadSettledKeyRef.current = takesLoadKey;
      setLoadedTakesKey(takesLoadKey);
    };
    setLoadedTakeId(null);
    setPlayingTakeId(null);
    clearStitchQueue();
    activeBibleTextIdRef.current = bibleTextId;
    activationRef.current += 1;
    loadSettledKeyRef.current = null;
    loadFailedKeyRef.current = null;
    // An All Takes refresh still in flight belongs to the previous activation;
    // invalidate it so it cannot publish old rows over this query's.
    allTakesRequestIdRef.current += 1;
    // Activating a different query un-readies whatever was loaded before it.
    // Without this, returning to an earlier key before the newer load finishes
    // would match the old `loadedTakesKey` and mark stale rows ready. A re-run
    // for the same key keeps its rows ready, so there is no flicker.
    setLoadedTakesKey(prev => (prev === takesLoadKey ? prev : null));
    // Stop any in-flight draft playback when the active verse unit changes (#235).
    void playback.stop();
    (async () => {
      if (bibleTextId === null) {
        allTakesRequestIdRef.current += 1;
        setTakes([]);
        setAllTakes([]);
        setHasMultipleRecorders(false);
        dispatch({ type: 'REHYDRATE', hasTake: false });
        loadSettledKeyRef.current = takesLoadKey;
        setLoadedTakesKey(takesLoadKey);
        return;
      }
      try {
        const rows = await loadTakesFn(bibleTextId);
        if (isStale()) return;
        setTakes(rows);
        dispatch({ type: 'REHYDRATE', hasTake: rows.length > 0 });
        await refreshAllTakes(bibleTextId);
        if (isStale()) return;
        const key = pausedTakeSessionKey(
          chapterAssignmentId,
          verseNumber,
          bibleTextId,
        );
        // Another account's paused take is neither recovered nor cleaned up here.
        const marker = findOwnPausedTake(key, userId);
        if (!marker) {
          markLoaded();
          return;
        }
        const existingFiles = new Set<string>();
        await Promise.all(
          marker.segments.map(async uri => {
            if (await fileExists(uri)) {
              existingFiles.add(uri);
            }
          }),
        );
        // A save intent whose take already committed (the process died before the
        // marker was cleared) must not RECOVER into paused over the live take.
        let committedPath: string | null = null;
        if (marker.takeId !== undefined) {
          try {
            committedPath =
              (await findTakeById(marker.takeId))?.localFilePath ?? null;
          } catch (error) {
            // Unknown is not committed: keep the audio; a retry is idempotent.
            log.warn('Failed to check whether paused take was committed', {
              takeId: marker.takeId,
              error,
            });
          }
        }
        // Critical: nothing below may write refs, dispatch RECOVER, or clear a
        // marker for a run that is no longer the active verse. No await sits
        // between this check and the ref writes (decideRecovery is sync).
        if (isStale()) return;

        // A Stop in this process is still saving under this id: the marker is
        // its live intent, not an interruption. Leave it for that save to settle.
        if (
          marker.takeId !== undefined &&
          inFlightSaveTakeIds.has(marker.takeId)
        ) {
          markLoaded();
          return;
        }

        const decision = decideRecovery(
          marker,
          existingFiles,
          committedPath !== null,
        );
        if (decision.kind === 'prompt') {
          // Already hydrated for this marker (effect can re-run) — don't redo.
          if (recoveredSegmentsRef.current.length === 0) {
            const m = decision.marker;
            capturePersistRef.current = m.capture
              ? { ...m.capture, viewBibleTextId: bibleTextId, projectUnitId }
              : {
                  bibleTextId: recordingUnit?.anchorBibleTextId ?? bibleTextId,
                  viewBibleTextId: bibleTextId,
                  projectUnitId,
                  granularity: recordingUnit?.granularity ?? 'verse',
                  startChapter:
                    recordingUnit?.startChapter ?? chapterNumber ?? 0,
                  startVerse: recordingUnit?.startVerse ?? verseNumber ?? 0,
                  endChapter: recordingUnit?.endChapter ?? chapterNumber ?? 0,
                  endVerse: recordingUnit?.endVerse ?? verseNumber ?? 0,
                };
            recoveredSegmentsRef.current = [...m.segments];
            recoveredElapsedMsRef.current = m.elapsedMs;
            setRecoveredElapsedMs(m.elapsedMs);
            dispatch({ type: 'RECOVER' }); // idle/recorded -> paused
          }
          markLoaded();
          return;
        }
        clearPausedTake(marker.sessionKey);
        const doomed = marker.segments.filter(uri => uri !== committedPath);
        if (committedPath !== null && marker.takeId !== undefined) {
          doomed.push(
            recordingsScratchPath(marker.takeId, '.aac'),
            recordingsScratchPath(marker.takeId, '.m4a'),
          );
        }
        await Promise.all(
          doomed.map(uri =>
            deleteFile(uri).catch(error => {
              log.warn('Failed to delete unrecoverable paused segment', {
                uri,
                error,
              });
            }),
          ),
        );
        markLoaded();
      } catch (error) {
        log.error('Failed to load takes', { error });
        if (!isStale()) {
          loadFailedKeyRef.current = takesLoadKey;
          dispatch({
            type: 'ERROR',
            message: error instanceof Error ? error.message : 'load failed',
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // playback identity changes every render; stop() is bound to the stable engine.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- bibleTextId-driven reload
  }, [
    bibleTextId,
    chapterAssignmentId,
    verseNumber,
    userId,
    loadTakesFn,
    refreshAllTakes,
    clearStitchQueue,
    takesLoadAttempt,
    takesLoadKey,
  ]);

  const retryTakesLoad = useCallback(() => {
    if (bibleTextId !== null) setTakesLoadAttempt(attempt => attempt + 1);
  }, [bibleTextId]);

  // The take list stays across navigation. Upload
  // events update SQLite without changing the verse ID; refresh only row data
  // here so a status badge update never stops playback or resets capture state.
  useEffect(() => {
    if (bibleTextId === null) return;
    let cancelled = false;
    let requestId = 0;
    const refresh = async () => {
      const currentRequest = ++requestId;
      try {
        const rows = await loadTakesFn(bibleTextId);
        if (cancelled || currentRequest !== requestId) return;
        setTakes(rows);
        await refreshAllTakes(bibleTextId);
      } catch (error) {
        log.warn('Failed to refresh recording status', { error });
      }
    };
    const unsubscribeData = onRecordingDataChanged(() => {
      void refresh();
    });
    const unsubscribeUpload = onUploadSessionEvent(() => {
      void refresh();
    });
    return () => {
      cancelled = true;
      unsubscribeData();
      unsubscribeUpload();
    };
  }, [bibleTextId, loadTakesFn, refreshAllTakes]);

  const start = useCallback(async () => {
    if (bibleTextId === null) return;
    const startTakesLoadKey = takesLoadKey;
    if (!takesLoadedRef.current) return;
    // The last take is still saving; the reducer would drop this START and
    // leave the mic running with nothing on screen.
    if (state === 'saving') return;
    // Wait until capture metadata resolves so pericope mode cannot persist as verse.
    if (draftingUnit === 'pericope' && recordingUnit === null) return;

    // Unsaved recovered audio (hydrated from a paused-take marker, or kept
    // after a failed persist in stop()) must be saved or explicitly discarded.
    // start() never deletes a marker or its segments (#567).
    if (recoveredSegmentsRef.current.length > 0) {
      setErrorMessage('Save or discard the paused recording first.');
      return;
    }
    // Pausing writes the marker under this key, which would replace theirs.
    if (
      sessionKey !== null &&
      listPausedTakes().some(
        m => m.sessionKey === sessionKey && isPausedTakeForeign(m, userId),
      )
    ) {
      setErrorMessage(RECORD_FOREIGN_PAUSED_TAKE);
      return;
    }

    if (draftingUnit === 'pericope' && recordingUnit?.coveredViews.length) {
      const counts = await Promise.all(
        recordingUnit.coveredViews.map(view => countTakesAtView(view)),
      );
      if (
        !takesLoadedRef.current ||
        takesLoadKeyRef.current !== startTakesLoadKey
      ) {
        return;
      }
      if (counts.some(c => c >= MAX_RECORDING_TAKES)) {
        setErrorMessage(
          'Maximum of 5 takes reached. Delete a take before recording another.',
        );
        return;
      }
    } else if (!canRecordNewTake) {
      setErrorMessage(
        'Maximum of 5 takes reached. Delete a take before recording another.',
      );
      return;
    }
    try {
      if (
        !takesLoadedRef.current ||
        takesLoadKeyRef.current !== startTakesLoadKey
      ) {
        return;
      }
      // Stop review playback first so re-record from `playing` can transition
      // and so audio mode is free for the mic (see createRecordingEngine).
      try {
        await playback.stop();
      } catch {
        // Ignore — recorder start below is what matters.
      }
      if (
        !takesLoadedRef.current ||
        takesLoadKeyRef.current !== startTakesLoadKey
      ) {
        return;
      }
      setPlayingTakeId(null);
      setLoadedTakeId(null);
      abandonStitchedDraft();
      const anchorBibleTextId = recordingUnit?.anchorBibleTextId ?? bibleTextId;
      capturePersistRef.current = {
        bibleTextId: anchorBibleTextId,
        viewBibleTextId: bibleTextId,
        projectUnitId,
        granularity: recordingUnit?.granularity ?? 'verse',
        startChapter: recordingUnit?.startChapter ?? chapterNumber ?? 0,
        startVerse: recordingUnit?.startVerse ?? verseNumber ?? 0,
        endChapter: recordingUnit?.endChapter ?? chapterNumber ?? 0,
        endVerse: recordingUnit?.endVerse ?? verseNumber ?? 0,
      };
      log.debug('starting capture', {
        draftingUnit,
        bibleTextId,
        anchorBibleTextId: capturePersistRef.current.bibleTextId,
        granularity: capturePersistRef.current.granularity,
        span: `${capturePersistRef.current.startChapter}:${capturePersistRef.current.startVerse}-${capturePersistRef.current.endChapter}:${capturePersistRef.current.endVerse}`,
        coveredViewCount: recordingUnit?.coveredViews.length ?? 1,
      });
      await recording.start();
      dispatch({ type: 'START' });
      setErrorMessage(null);
    } catch (error) {
      capturePersistRef.current = null;
      const message = error instanceof Error ? error.message : 'start failed';
      setErrorMessage(message);
      dispatch({ type: 'ERROR', message });
    }
  }, [
    abandonStitchedDraft,
    bibleTextId,
    canRecordNewTake,
    chapterNumber,
    countTakesAtView,
    draftingUnit,
    playback,
    projectUnitId,
    recording,
    recordingUnit,
    sessionKey,
    state,
    takesLoadKey,
    userId,
    verseNumber,
  ]);

  const pause = useCallback(async () => {
    try {
      const paused = await recording.pause();
      if (paused && sessionKey !== null) {
        const segments = appendSegment(
          recoveredSegmentsRef.current,
          paused.uri,
        );
        recoveredSegmentsRef.current = segments;
        const snapshot = capturePersistRef.current;
        // A failed Stop left a take id on the marker; keep it so the eventual
        // save still commits under that id (#1047).
        const priorMarker = findOwnPausedTake(sessionKey, userId);
        upsertPausedTake({
          sessionKey,
          segments,
          elapsedMs: recoveredElapsedMsRef.current + paused.durationMs,
          startedAt: new Date().toISOString(),
          chapterAssignmentId: chapterAssignmentId ?? undefined,
          verseNumber,
          // Freeze the capture span so recovery persists the same unit even if
          // the drafting mode changed before the take is resumed (#567).
          capture: snapshot ? toMarkerCapture(snapshot) : undefined,
          userId: userId ?? undefined,
          ...(priorMarker?.takeId !== undefined
            ? { takeId: priorMarker.takeId, phase: 'paused' as const }
            : {}),
        });
      }
      dispatch({ type: 'PAUSE' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'pause failed';
      setErrorMessage(message);
      dispatch({ type: 'ERROR', message });
    }
  }, [chapterAssignmentId, recording, sessionKey, userId, verseNumber]);

  // Background auto-pause runs the exact same path as the Pause button (#567).
  autoPauseRef.current = () => {
    void pause();
  };

  const resume = useCallback(async () => {
    const recovering = recording.status === 'idle';
    setErrorMessage(null);
    try {
      if (recovering) {
        // Recovered-paused: no native recorder yet, so start a new segment.
        await recording.start();
      } else {
        await recording.resume();
      }
      dispatch({ type: 'RESUME' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'resume failed';
      setErrorMessage(message);
      // A failed recovered-resume must stay paused so the user can retry or Stop
      // and save the recovered segments; ERROR would strand them (#567).
      if (!recovering) {
        dispatch({ type: 'ERROR', message });
      }
    }
  }, [recording]);

  /**
   * Abandon the in-progress capture (#49): stop the recorder, delete the temp
   * file, persist nothing, and return the unit to its prior state (Idle when
   * no takes remain, Review otherwise — same display rule as the capture
   * views). Uses the recorder's native stop so the temp URI exists to delete;
   * the alternative (`uri` is null) means the engine already dropped it.
   *
   * Discard is also the one explicit place that throws away recovered /
   * paused segments and their marker (#567): `start()` no longer does.
   */
  const discardCapture = useCallback(async () => {
    // A Stop already took the capture. Let it finish (the take is saved, not
    // discarded) so a caller that navigates after this resolves does so only once
    // Stop has settled, never while it can still publish into the next view (#979).
    const stopping = stopInFlightRef.current;
    if (stopping !== null) {
      await stopping;
      return;
    }
    if (state === 'saving') return;
    if (capturePersistRef.current === null) return;
    try {
      const stopped = await recording.stop();
      // No file means nothing was written, so there is nothing to delete.
      if (stopped) {
        await deleteFile(stopped.uri).catch(deleteError => {
          // Best-effort: the take was never persisted, so a stray temp file
          // must not block the discard or surface as an error state. Log it so
          // leaked temp files are visible.
          log.warn('discardCapture temp file delete failed', {
            message:
              deleteError instanceof Error
                ? deleteError.message
                : String(deleteError),
          });
        });
      }
    } catch (error) {
      log.warn('discardCapture recorder stop failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      const pending = recoveredSegmentsRef.current;
      recoveredSegmentsRef.current = [];
      recoveredElapsedMsRef.current = 0;
      setRecoveredElapsedMs(0);
      if (sessionKey !== null) {
        clearPausedTake(sessionKey);
      }
      await Promise.all(
        pending.map(segmentUri =>
          deleteFile(segmentUri).catch(deleteError => {
            log.warn('discardCapture paused segment delete failed', {
              message:
                deleteError instanceof Error
                  ? deleteError.message
                  : String(deleteError),
            });
          }),
        ),
      );
      capturePersistRef.current = null;
      setErrorMessage(null);
      dispatch({ type: 'DISCARD' });
      // DISCARD only reaches idle. Nothing was persisted, so `takes` is still the
      // prior state: REHYDRATE restores Review when takes remain (same as
      // deleteTake), otherwise it stays idle. Without it, Play is ignored — PLAY
      // only fires from `recorded`.
      dispatch({ type: 'REHYDRATE', hasTake: takesRef.current.length > 0 });
    }
  }, [recording, sessionKey, state]);

  const runStop = useCallback(async () => {
    const snapshot = capturePersistRef.current;
    if (snapshot === null) return;
    capturePersistRef.current = null;
    // The take query this Stop began on. The persisted take always belongs to
    // `snapshot`, but the hook's refs, rows and reducer belong to whichever query
    // is active now: once it differs, finishing must not publish into it (#979).
    const stopKey = takesLoadKeyRef.current;
    const isCurrent = () => takesLoadKeyRef.current === stopKey;
    // The reducer outlives a verse change and ignores REHYDRATE while recording
    // or saving. Leave those states the same way a finished capture would, so a
    // stale Stop cannot strand the new view in `saving`. Nothing else is
    // touched: the refs belong to the new query now (#979).
    const settleAbandoned = () => {
      dispatch({ type: 'DISCARD' }); // recording / paused -> idle
      dispatch({ type: 'SAVED' }); // saving -> recorded
      dispatch({ type: 'REHYDRATE', hasTake: takesRef.current.length > 0 });
    };
    try {
      const recoveredOnly =
        recording.status === 'idle' && recoveredSegmentsRef.current.length > 0;
      let tempUris: string[];
      let uri: string;
      let durationMs: number;
      if (recoveredOnly) {
        tempUris = [...recoveredSegmentsRef.current];
        uri = tempUris[tempUris.length - 1]!;
        durationMs = 0;
      } else {
        const stopped = await recording.stop();
        if (stopped === null && recoveredSegmentsRef.current.length === 0) {
          // The recorder wrote no file and nothing was saved before it: there
          // is no take. Drop it like a discard, with no error or alert (#979).
          if (!isCurrent()) {
            settleAbandoned();
            return;
          }
          recoveredElapsedMsRef.current = 0;
          setRecoveredElapsedMs(0);
          if (sessionKey !== null) {
            clearPausedTake(sessionKey);
          }
          setErrorMessage(null);
          dispatch({ type: 'DISCARD' });
          // A refresh may have added a take while the recorder was stopping.
          dispatch({ type: 'REHYDRATE', hasTake: takesRef.current.length > 0 });
          return;
        }
        if (stopped === null) {
          // Earlier segments are on disk: save those, as a recovered stop does.
          tempUris = [...recoveredSegmentsRef.current];
          uri = tempUris[tempUris.length - 1]!;
          durationMs = 0;
        } else {
          ({ uri, durationMs } = stopped);
          tempUris = appendSegment(recoveredSegmentsRef.current, uri);
        }
      }
      // Persisting still happens for the old verse; only the saving state is
      // skipped when another query owns the reducer now (#979).
      if (isCurrent()) dispatch({ type: 'STOP' });
      const totalDurationMs = recoveredElapsedMsRef.current + durationMs;
      // Durable save intent, written before the commit: the take id, the full
      // segment list and the captured account / assignment / verse. If the
      // process dies from here on, relaunch either finishes the save under this
      // id (not committed) or finds the committed row and clears the marker (#1047).
      const priorMarker =
        sessionKey === null ? undefined : findOwnPausedTake(sessionKey, userId);
      const takeId = priorMarker?.takeId ?? allocateTakeId();
      const writeSaveMarker = (phase: PausedTakePhase) => {
        if (sessionKey === null) return;
        // The marker is recovery insurance: a KV failure must not abort a save
        // whose audio is still on disk.
        try {
          upsertPausedTake({
            sessionKey,
            segments: tempUris,
            elapsedMs: totalDurationMs,
            startedAt: new Date().toISOString(),
            chapterAssignmentId: chapterAssignmentId ?? undefined,
            verseNumber,
            capture: toMarkerCapture(snapshot),
            userId: userId ?? undefined,
            takeId,
            phase,
          });
        } catch (markerError) {
          log.warn('Failed to write save-intent marker', {
            takeId,
            phase,
            error: markerError,
          });
        }
      };
      inFlightSaveTakeIds.add(takeId);
      writeSaveMarker('saving');
      const persistMeta = {
        ...snapshot,
        id: takeId,
        tempUri: uri,
        tempUris,
        durationMs: totalDurationMs,
      };
      log.debug('persisting take', {
        span: `${persistMeta.startChapter}:${persistMeta.startVerse}-${persistMeta.endChapter}:${persistMeta.endVerse}`,
        granularity: persistMeta.granularity,
        anchorBibleTextId: persistMeta.bibleTextId,
        viewBibleTextId: persistMeta.viewBibleTextId,
        durationMs: persistMeta.durationMs,
      });
      try {
        await persistTake(persistMeta);
      } catch (persistError) {
        // Not committed: the segments are still on disk (intermediates are only
        // deleted after the DB insert). The marker only knows the segments up to
        // the last pause, so record the full list and duration — otherwise the
        // audio since that pause cannot be recovered on the next launch (#567).
        // The take id stays on the marker so the retry commits under the same id.
        writeSaveMarker('paused');
        // The marker above is keyed to the old verse, so recovery finds this take
        // when the user returns. The refs and reducer now belong to another
        // query; writing the old snapshot into them would plant it there (#979).
        if (!isCurrent()) {
          settleAbandoned();
          return;
        }
        // Keep everything needed to retry Stop (or Resume) and stay paused,
        // like a failed recovered-resume. Do NOT dispatch ERROR: it drops the
        // UI to idle/review, where Record -> start() would orphan this audio.
        // `recording.status` is idle after recording.stop(), so a retried
        // stop() takes the recoveredOnly branch with the full segment list.
        capturePersistRef.current = snapshot;
        recoveredSegmentsRef.current = tempUris;
        recoveredElapsedMsRef.current = persistMeta.durationMs;
        setRecoveredElapsedMs(persistMeta.durationMs);
        setErrorMessage(
          persistError instanceof Error ? persistError.message : 'save failed',
        );
        // STOP already moved the reducer to `saving`; RECOVER is ignored there.
        dispatch({ type: 'SAVE_FAILED' }); // saving -> paused
        // Return from inside the outer try so its catch (which clears all
        // recovery state and dispatches ERROR) is skipped.
        return;
      } finally {
        inFlightSaveTakeIds.delete(takeId);
      }
      // The take is committed and its segments are gone — clear the marker now,
      // before claim sync / reload can throw and strand a dangling marker.
      if (sessionKey !== null) {
        clearPausedTake(sessionKey);
      }

      try {
        if (
          userId !== null &&
          chapterAssignmentId !== null &&
          chapterClaim !== null &&
          // eslint-disable-next-line eqeqeq -- nullish check covers undefined + null
          chapterClaim.assignedUserId == null &&
          !chapterAssignedRef.current
        ) {
          const { isOnline } = await getConnectivitySnapshot();
          if (!isOnline) {
            const claimed = await claimChapterOffline(
              chapterAssignmentId,
              userId,
            );
            if (claimed) {
              chapterAssignedRef.current = true;
              onChapterClaimed?.();
            }
          } else {
            const response = await syncChapterClaim(
              chapterAssignmentId,
              userId,
            );
            if (
              !response.hasClaimConflict &&
              response.assignedUserId === userId
            ) {
              chapterAssignedRef.current = true;
              onChapterClaimed?.();
            }
          }
        }
      } catch (claimError) {
        log.error('Chapter claim failed', {
          message:
            claimError instanceof Error
              ? claimError.message
              : String(claimError),
          stack: claimError instanceof Error ? claimError.stack : undefined,
        });
      }

      notifyPendingUploads();

      const rows = await loadTakesFn(snapshot.viewBibleTextId);
      // The take is saved either way. If the view changed meanwhile, `rows` are
      // the old verse's: leave the new query's rows, refs and state to its own
      // load (#979).
      if (!isCurrent()) {
        settleAbandoned();
        return;
      }
      setTakes(rows);
      await refreshAllTakes(snapshot.viewBibleTextId);
      if (!isCurrent()) {
        settleAbandoned();
        return;
      }
      recoveredSegmentsRef.current = [];
      recoveredElapsedMsRef.current = 0;
      setRecoveredElapsedMs(0);
      capturePersistRef.current = null;
      dispatch({ type: 'SAVED' });
    } catch (error) {
      if (!isCurrent()) {
        log.warn('stop failed after the view changed', {
          message: error instanceof Error ? error.message : String(error),
        });
        settleAbandoned();
        return;
      }
      capturePersistRef.current = null;
      recoveredSegmentsRef.current = [];
      recoveredElapsedMsRef.current = 0;
      setRecoveredElapsedMs(0);
      const message = error instanceof Error ? error.message : 'stop failed';
      setErrorMessage(message);
      dispatch({ type: 'ERROR', message });
    }
  }, [
    chapterAssignmentId,
    chapterClaim,
    loadTakesFn,
    onChapterClaimed,
    persistTake,
    recording,
    sessionKey,
    userId,
    verseNumber,
    refreshAllTakes,
  ]);

  // Marks Stop pending in the same tick as the press, before the first await, so
  // a verse step right after it sees the flag. A second Stop joins the first (#979).
  const stop = useCallback((): Promise<void> => {
    const inFlight = stopInFlightRef.current;
    if (inFlight !== null) return inFlight;
    if (capturePersistRef.current === null) return Promise.resolve();
    const run: Promise<void> = runStop().finally(() => {
      if (stopInFlightRef.current === run) stopInFlightRef.current = null;
    });
    stopInFlightRef.current = run;
    return run;
  }, [runStop]);

  /** File checks + engine play, shared by single takes and stitched segments. */
  const playUri = useCallback(
    async (path: string, isStale?: () => boolean, fromMs?: number) => {
      const exists = await fileExists(path);
      if (!exists) {
        throw new Error('Take file is missing on disk. Re-record this verse.');
      }
      const size = await fileSize(path);
      if (size === undefined || size <= 0) {
        throw new Error('Take file is empty (0 bytes). Re-record this verse.');
      }
      if (isStale?.()) return;
      // Omitted resumes a loaded file in place. An explicit 0 starts over.
      if (fromMs !== undefined) {
        await playback.resume(Math.max(0, fromMs), path);
      } else {
        await playback.play(path);
      }
    },
    [playback],
  );

  const playTake = useCallback(
    /** `fromMs` starts partway in, e.g. where the take was scrubbed to. */
    async (take: Recording, fromMs?: number) => {
      playbackLoadInFlightRef.current = true;
      abandonStitchedDraft();
      // Same generation `stopPlayback` bumps via `clearStitchQueue`, so a
      // leave/Sync during file checks cannot restore playing/loaded ids (#866).
      const generation = stitchPlaybackGenerationRef.current;
      const isStale = () => generation !== stitchPlaybackGenerationRef.current;
      try {
        setErrorMessage(null);
        await playUri(take.localFilePath, isStale, fromMs);
        if (isStale()) {
          return;
        }
        setPlayingTakeId(take.id);
        setLoadedTakeId(take.id);
        dispatch({ type: 'PLAY' });
      } catch (error) {
        if (isStale()) {
          return;
        }
        setPlayingTakeId(null);
        setLoadedTakeId(null);
        const message = error instanceof Error ? error.message : 'play failed';
        setErrorMessage(message);
        dispatch({ type: 'ERROR', message });
      } finally {
        if (!isStale()) {
          playbackLoadInFlightRef.current = false;
          setPlaybackLoadGate(n => n + 1);
        }
      }
    },
    [abandonStitchedDraft, playUri],
  );

  /**
   * Play one segment of a stitched row. `playbackLoadInFlightRef` is set
   * **before** `replace` so the natural-end effect cannot read the unload gap
   * as end-of-playback and drop the rest of the queue (#298).
   *
   * `keepHold` is true when resuming the same row mid-segment (pause → Play):
   * the bar must stay at the current in-segment position instead of flashing to
   * the segment start while the load is in flight.
   */
  const playStitchedSegment = useCallback(
    async (uri: string, rowId: string, keepHold = false, fromMs?: number) => {
      const generation = stitchPlaybackGenerationRef.current;
      const isStale = () => generation !== stitchPlaybackGenerationRef.current;
      playbackLoadInFlightRef.current = true;
      beginStitchLoad();
      try {
        // Stale completions must not write: a later scrub's hold would be clobbered.
        if (isStale()) {
          return;
        }
        if (!keepHold) {
          // Fresh segment transition: hold at segment start while this generation
          // owns the bar. Pause preserves it; success clears only that 0 hold.
          setStitchHoldMs(0);
          setStitchSeekHoldMs(0);
        }
        setErrorMessage(null);
        await playUri(uri, isStale, fromMs);
        if (isStale()) {
          return;
        }
        stitchPendingSeekRef.current = null;
        if (!keepHold) {
          // Clear only the 0 hold we established; never overwrite a later scrub.
          setStitchSeekHoldMs(prev => (prev === 0 ? null : prev));
        }
        setPlayingTakeId(rowId);
        // Stitched rows are not seekable via a single file — scrubbing goes
        // through seekStitched.
        setLoadedTakeId(null);
        dispatch({ type: 'PLAY' });
      } catch (error) {
        if (isStale()) {
          return;
        }
        clearStitchQueue();
        setPlayingTakeId(null);
        setLoadedTakeId(null);
        const message = error instanceof Error ? error.message : 'play failed';
        setErrorMessage(message);
        dispatch({ type: 'ERROR', message });
      } finally {
        endStitchLoad();
        if (!isStale()) {
          playbackLoadInFlightRef.current = false;
          setPlaybackLoadGate(n => n + 1);
        }
      }
    },
    [beginStitchLoad, clearStitchQueue, endStitchLoad, playUri],
  );

  /** Play a synthetic stitched row's verse takes back to back (#411). */
  const playStitched = useCallback(
    async (row: StitchedTakeRow) => {
      // Another Passage played this draft last, usually one that Book has since
      // unmounted: take over its spot. The checks below still start over when
      // the takes changed (#1080).
      const owner = draftSpotOwnerRef.current;
      const spot = owner === null ? null : readStitchedDraftSpot(owner.key);
      if (spot !== null && spot !== draftSpotRef.current) {
        const { index } = spot.queue;
        stitchQueueRef.current = spot.queue;
        stitchRowIdRef.current = spot.rowId;
        stitchSegmentsRef.current = spot.segments;
        stitchDurationsRef.current = spot.segments.map(
          segment => segment.durationMs ?? 0,
        );
        stitchPendingSeekRef.current = {
          rowId: spot.rowId,
          index,
          offset: spot.offsetMs,
        };
        setStitchSeekHoldMs(null);
        syncStitchBase(index);
      }
      // Resume mid-row after a pause or a scrub — keep queue position and
      // segment. play(uri) skips `replace` when that file is already loaded,
      // so playback continues from the current position (#544).
      const retainedQueue = stitchQueueRef.current;
      if (
        retainedQueue !== null &&
        stitchRowIdRef.current === row.id &&
        sameSegments(stitchSegmentsRef.current, row.segments)
      ) {
        const resumeUri = currentStitchUri(retainedQueue);
        if (resumeUri !== null) {
          // Explicit Play owns playback now: an older pause or seek that is
          // still settling must not publish over it (#1080).
          stitchPlaybackGenerationRef.current += 1;
          const pendingSeek = stitchPendingSeekRef.current;
          const fromMs =
            pendingSeek &&
            pendingSeek.rowId === row.id &&
            pendingSeek.index === retainedQueue.index
              ? pendingSeek.offset
              : undefined;
          // Hold the bar at the current in-segment position during the load.
          // An existing hold wins over the native position, which is still the
          // previous segment's end if a blur cut off this segment's load.
          const holdMs = fromMs ?? stitchSeekHoldMs ?? positionMsRef.current;
          setStitchHoldMs(holdMs);
          claimDraftSpot(holdMs);
          await playStitchedSegment(resumeUri, row.id, true, fromMs);
          return;
        }
      }
      const queue = createStitchQueue(
        row.segments.map(segment => segment.localFilePath),
      );
      const uri = currentStitchUri(queue);
      if (!queue || uri === null) {
        const message = 'No recordings to play for this pericope.';
        setErrorMessage(message);
        dispatch({ type: 'ERROR', message });
        return;
      }
      // Same claim as the resume path above. Natural segment advance calls
      // playStitchedSegment directly and keeps its generation.
      stitchPlaybackGenerationRef.current += 1;
      // Replacing a retained queue starts over, even under a new row id: the id
      // is the span, so adding or removing a verse changes it. The restart
      // outlives a blur during the file check, so the next Play still starts
      // over. A segment that plays consumes it (#1080).
      const replacesQueue = retainedQueue !== null;
      stitchPendingSeekRef.current = replacesQueue
        ? { rowId: row.id, index: 0, offset: 0 }
        : null;
      stitchQueueRef.current = queue;
      stitchRowIdRef.current = row.id;
      stitchSegmentsRef.current = row.segments;
      stitchDurationsRef.current = row.segments.map(
        segment => segment.durationMs ?? 0,
      );
      syncStitchBase(0);
      claimDraftSpot(0);
      // An explicit 0, since the first file may still be loaded partway in.
      await playStitchedSegment(
        uri,
        row.id,
        false,
        replacesQueue ? 0 : undefined,
      );
    },
    [claimDraftSpot, playStitchedSegment, stitchSeekHoldMs, syncStitchBase],
  );

  /**
   * Scrub a stitched row as one timeline (#544). Maps `ms` (position within the
   * whole row) to a segment + offset using cumulative segment durations, then
   * loads that segment and seeks inside it. Playing stays playing and the
   * remaining queue follows; paused/idle stays put.
   */
  const seekStitched = useCallback(
    async (row: StitchedTakeRow, ms: number) => {
      // Unknown segment durations: the timeline can't be mapped.
      if (row.durationMs === null) return;
      const durations = row.segments.map(segment => segment.durationMs ?? 0);
      const uris = row.segments.map(segment => segment.localFilePath);
      const target = Math.min(Math.max(0, ms), row.durationMs);

      let index = 0;
      let base = 0;
      while (
        index < durations.length - 1 &&
        target >= base + durations[index]
      ) {
        base += durations[index];
        index += 1;
      }
      const offset = Math.min(target - base, durations[index]);
      const wasPlaying = state === 'playing' || playback.status === 'playing';

      // Abort any in-flight segment load, and mark the load gap so the
      // natural-end effect doesn't read it as end-of-playback (#298).
      stitchPlaybackGenerationRef.current += 1;
      const generation = stitchPlaybackGenerationRef.current;
      const isStale = () => generation !== stitchPlaybackGenerationRef.current;
      playbackLoadInFlightRef.current = true;
      beginStitchLoad();
      try {
        setErrorMessage(null);
        stitchDurationsRef.current = durations;
        stitchRowIdRef.current = row.id;
        stitchSegmentsRef.current = row.segments;
        stitchQueueRef.current = { uris, index };
        stitchPendingSeekRef.current = { rowId: row.id, index, offset };
        claimDraftSpot(offset);
        setStitchBaseMs(base);
        setStitchHoldMs(offset);
        setStitchSeekHoldMs(offset);
        setPlayingTakeId(row.id);
        setLoadedTakeId(null);
        await playback.load(uris[index]); // no-op when already loaded
        if (isStale()) return;
        await playback.seek(offset);
        if (isStale()) return;
        if (wasPlaying) {
          await playback.resume(offset, uris[index]);
          if (isStale()) return;
          stitchPendingSeekRef.current = null;
          dispatch({ type: 'PLAY' });
        } else {
          stitchPendingSeekRef.current = null;
        }
      } catch (error) {
        if (isStale()) return;
        // Rejected target must not be reused on explicit Play, nor stay on the
        // bar: fall back to the native position.
        stitchPendingSeekRef.current = null;
        setStitchHoldMs(positionMsRef.current);
        setStitchSeekHoldMs(null);
        const message = error instanceof Error ? error.message : 'seek failed';
        setErrorMessage(message);
        dispatch({ type: 'ERROR', message });
      } finally {
        endStitchLoad();
        if (!isStale()) {
          playbackLoadInFlightRef.current = false;
          setPlaybackLoadGate(n => n + 1);
        }
      }
    },
    [beginStitchLoad, claimDraftSpot, endStitchLoad, playback, state],
  );

  /**
   * Review scrub (#176): seek the loaded take (loads without playing if needed).
   * Prefer the take currently in the player (`loadedTakeId`), else the selected
   * draft. Accurate absolute seek needs a seekable container (`.m4a`); ADTS
   * takes are remuxed via {@link getRemuxNativeModule} on commit (#233).
   */
  const seek = useCallback(
    /** A recording picks the row; otherwise the loaded take, then the selected. */
    async (ms: number, target?: Recording) => {
      const take =
        target ??
        (loadedTakeId !== null
          ? takes.find(take => take.id === loadedTakeId) ??
            allTakes.find(take => take.id === loadedTakeId)
          : null) ??
        selectedTake;
      if (!take?.localFilePath) return;
      playbackLoadInFlightRef.current = true;
      // A stop while the file loads (leave, account switch) wins over the scrub.
      let generation = stitchPlaybackGenerationRef.current;
      const isStale = () => generation !== stitchPlaybackGenerationRef.current;
      try {
        const path = take.localFilePath;
        const exists = await fileExists(path);
        if (isStale()) return;
        if (!exists) {
          throw new Error(
            'Take file is missing on disk. Re-record this verse.',
          );
        }
        // Scrubbing a real row abandons a stitched row's remaining segments.
        abandonStitchedDraft();
        generation = stitchPlaybackGenerationRef.current;
        setErrorMessage(null);
        await playback.load(path);
        if (isStale()) return;
        setPlayingTakeId(take.id);
        setLoadedTakeId(take.id);
        const capped =
          typeof take.durationMs === 'number' && take.durationMs > 0
            ? Math.min(Math.max(0, ms), take.durationMs)
            : Math.max(0, ms);
        await playback.seek(capped);
      } catch (error) {
        if (isStale()) return;
        const message = error instanceof Error ? error.message : 'seek failed';
        setErrorMessage(message);
        dispatch({ type: 'ERROR', message });
      } finally {
        if (!isStale()) {
          playbackLoadInFlightRef.current = false;
          setPlaybackLoadGate(n => n + 1);
        }
      }
    },
    [
      abandonStitchedDraft,
      allTakes,
      loadedTakeId,
      playback,
      selectedTake,
      takes,
    ],
  );

  /**
   * Halt draft review playback (#866): stop the engine, drop loaded/playing
   * ids, and return the reducer to `recorded` so the take row shows Play.
   * Verse changes already stop via the load effect; this is for Back / leave
   * while Record stays mounted, and for unmount of a frozen screen.
   */
  const stopPlayback = useCallback(async () => {
    clearStitchQueue();
    setPlayingTakeId(null);
    setLoadedTakeId(null);
    try {
      await playback.stop();
    } catch {
      // Leave / Back must proceed even if native stop rejects.
    }
    dispatch({ type: 'PLAYBACK_END' });
  }, [clearStitchQueue, playback.stop]);

  const playbackStopRef = useRef(playback.stop);
  playbackStopRef.current = playback.stop;
  useEffect(() => {
    return () => {
      // A load or seek still in flight must not start audio after this (#1080).
      stitchPlaybackGenerationRef.current += 1;
      // Engine-only: do not setState after unmount. Drafting also calls
      // stopPlayback while still mounted (Back / Sync).
      void playbackStopRef.current().catch(() => {
        // Native stop can reject if the player was already released.
      });
    };
  }, []);

  /**
   * Pause draft review playback (design review control shows Pause while playing).
   * Pass `{ cancelPending: true }` from Passage route release so in-flight
   * play/load/seek cannot start audio after blur; ordinary pause omits it.
   */
  const pausePlayback = useCallback(
    async (options?: PlaybackPauseOptions) => {
      const cancelPending = options?.cancelPending === true;
      // Ordinary pause: no-op when not playing (prior hide/collapse contract).
      // cancelPending: also treat in-flight play/load/seek as active (#1080).
      if (
        state !== 'playing' &&
        playback.status !== 'playing' &&
        !(cancelPending && playbackLoadInFlightRef.current)
      ) {
        return;
      }
      const isStitched = stitchRowIdRef.current !== null;
      // Invalidate in-flight play/load/seek so a pending operation cannot
      // start or resume playback after this pause.
      let pauseGeneration: number;
      if (isStitched) {
        pauseGeneration = ++stitchPlaybackGenerationRef.current;
      } else {
        clearStitchQueue();
        pauseGeneration = stitchPlaybackGenerationRef.current;
      }
      try {
        // Stitched rows keep queue + playingTakeId so Play resumes in-segment.
        if (!isStitched) {
          setPlayingTakeId(null);
        }
        await playback.pause(
          cancelPending ? { cancelPending: true } : undefined,
        );
        if (stitchPlaybackGenerationRef.current !== pauseGeneration) {
          return;
        }
        dispatch({ type: 'PLAYBACK_END' });
      } catch (error) {
        if (stitchPlaybackGenerationRef.current !== pauseGeneration) {
          return;
        }
        const message =
          error instanceof Error ? error.message : 'pause playback failed';
        if (cancelPending) {
          // Leaving must proceed even if native pause rejects.
          log.warn('pause on route release failed', { message });
          dispatch({ type: 'PLAYBACK_END' });
          return;
        }
        setErrorMessage(message);
        dispatch({ type: 'ERROR', message });
      } finally {
        if (stitchPlaybackGenerationRef.current === pauseGeneration) {
          playbackLoadInFlightRef.current = false;
          setPlaybackLoadGate(n => n + 1);
        }
      }
    },
    [clearStitchQueue, playback, state],
  );

  // Natural end (`didJustFinish` → idle). Explicit pause already dispatches
  // PLAYBACK_END. Do not treat brief idle during in-flight play/load (replace)
  // as end — that raced Take 2 play and could bounce the reducer (#298).
  useEffect(() => {
    if (
      !shouldEndPlaybackOnIdle(
        state,
        playback.status,
        playbackLoadInFlightRef.current,
      )
    ) {
      return;
    }
    // A stitched row is not finished until its last segment ends (#411).
    const nextQueue = advanceStitchQueue(stitchQueueRef.current);
    const nextUri = currentStitchUri(nextQueue);
    const rowId = stitchRowIdRef.current;
    if (nextQueue && nextUri !== null && rowId !== null) {
      stitchQueueRef.current = nextQueue;
      syncStitchBase(nextQueue.index);
      void playStitchedSegment(nextUri, rowId);
      return;
    }
    clearStitchQueue();
    dispatch({ type: 'PLAYBACK_END' });
    setPlayingTakeId(null);
  }, [
    state,
    playback.status,
    playbackLoadGate,
    clearStitchQueue,
    playStitchedSegment,
    syncStitchBase,
  ]);

  const deleteTake = useCallback(
    async (id: string) => {
      // Bound to the query this callback was built for, not the current one: a
      // retained callback (a confirmation can outlive the verse) would
      // otherwise read the new key while still using the old verse's loader.
      const queryKey = takesLoadKey;
      const activation = activationRef.current;
      const isCurrent = () =>
        takesLoadKeyRef.current === queryKey &&
        activationRef.current === activation;
      try {
        const target = takes.find(t => t.id === id);
        // A deleted take may be a stitched segment — drop the queue either way.
        abandonStitchedDraft();
        // The player still holds this file even after playback ended.
        if (loadedTakeId === id) {
          try {
            await playback.stop();
          } catch {
            // The player may already be released (screen unmounting).
          }
          setPlayingTakeId(null);
          setLoadedTakeId(null);
        }
        await deleteTakeFn(id);
        notifyPendingUploads();
        if (target?.localFilePath) {
          await deleteFile(target.localFilePath).catch(() => {
            // best-effort — DB row is already gone, don't block the UI on a stray file
          });
        }
        const rows = bibleTextId !== null ? await loadTakesFn(bibleTextId) : [];
        // The query changed or was re-activated while this ran: the active
        // query loads its own rows, so these must not replace them or mark that
        // list loaded. The delete itself is already done.
        if (!isCurrent()) return;
        setTakes(rows);
        // Ready only once this key's own load, paused-take check included, has
        // settled; while that is still running it marks the list ready itself.
        // After a failed load the delete reload is not enough (recovery never
        // completed), so retry the whole load once the delete is published.
        if (loadSettledKeyRef.current === queryKey) {
          setLoadedTakesKey(queryKey);
        }
        if (bibleTextId !== null) {
          await refreshAllTakes(bibleTextId);
        }
        if (!isCurrent()) return;
        // Another take still playing keeps playing; REHYDRATE would drop
        // the state to recorded under it.
        if (!(state === 'playing' && loadedTakeId !== id)) {
          dispatch(
            rows.length > 0
              ? { type: 'REHYDRATE', hasTake: true }
              : { type: 'DELETE' },
          );
        }
        // Last, because it changes the query key. Leaving `error` above must
        // not leave Record off with nothing to retry. Read here, not earlier:
        // the paused-take check can fail while the awaits above are pending.
        if (
          loadFailedKeyRef.current === queryKey &&
          loadSettledKeyRef.current !== queryKey
        ) {
          setTakesLoadAttempt(attempt => attempt + 1);
        }
      } catch (error) {
        if (!isCurrent()) {
          log.warn('deleteTake failed for a verse that is no longer active', {
            message: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        const message =
          error instanceof Error ? error.message : 'delete failed';
        setErrorMessage(message);
        dispatch({ type: 'ERROR', message });
      }
    },
    [
      abandonStitchedDraft,
      bibleTextId,
      loadTakesFn,
      loadedTakeId,
      playback,
      state,
      takes,
      takesLoadKey,
      deleteTakeFn,
      refreshAllTakes,
    ],
  );

  /**
   * True (and explains why) when making `id` official would replace an
   * official take at another anchor — nothing reconciles that on the server
   * yet (#896, until #898). Callers must not write anything after a true.
   * A failed check also blocks, reported as an audio error.
   */
  const blockUnsupportedReplacement = useCallback(
    async (id: string): Promise<boolean> => {
      let official: Recording | null;
      try {
        official = await findOfficialAtOtherAnchorFn(id);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'official check failed';
        setErrorMessage(message);
        dispatch({ type: 'ERROR', message });
        return true;
      }
      if (!official) return false;
      log.info('Blocked cross-anchor official replacement', {
        takeId: id,
        officialTakeId: official.id,
      });
      onReplacementBlocked?.();
      return true;
    },
    [findOfficialAtOtherAnchorFn, onReplacementBlocked],
  );

  /**
   * Resolves true when the selection was written. Pass `overlapChecked` only
   * right after {@link blockUnsupportedReplacement} cleared the same take.
   */
  const selectTake = useCallback(
    async (id: string, { overlapChecked = false } = {}): Promise<boolean> => {
      try {
        if (!overlapChecked && (await blockUnsupportedReplacement(id))) {
          return false;
        }
        abandonStitchedDraft();
        setPlayingTakeId(null);
        const current = takes.find(take => take.id === id);
        // Selecting is a no-op on an already-selected take; when its upload
        // failed (e.g. another take became active on the server) the tap is
        // the user's explicit choice to make this take active again.
        if (current?.isSelected && current.syncStatus === 'failed') {
          await reassertTakeFn(id);
        } else {
          await selectTakeFn(id);
        }
        // Selection changes are syncable work now (#701) — queue an upload
        // pass when transport allows instead of waiting for the next sync.
        notifyPendingUploads();
        if (bibleTextId !== null) {
          setTakes(await loadTakesFn(bibleTextId));
        }
        return true;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'select failed';
        setErrorMessage(message);
        dispatch({ type: 'ERROR', message });
        return false;
      }
    },
    [
      abandonStitchedDraft,
      bibleTextId,
      blockUnsupportedReplacement,
      loadTakesFn,
      reassertTakeFn,
      selectTakeFn,
      takes,
    ],
  );

  /** Designate canonical from All Takes (#279) — any account may call this. */
  const setCanonical = useCallback(
    async (id: string, { overlapChecked = false } = {}): Promise<boolean> => {
      try {
        if (!overlapChecked && (await blockUnsupportedReplacement(id))) {
          return false;
        }
        await designateCanonicalFn(id);
        // A designation can create a pending upload on its own (#701).
        notifyPendingUploads();
        if (
          bibleTextId !== null &&
          activeBibleTextIdRef.current === bibleTextId
        ) {
          await refreshAllTakes(bibleTextId);
          if (activeBibleTextIdRef.current === bibleTextId) {
            // Own take list also carries `isCanonical` for the My Takes
            // read-only indicator — refresh it too.
            setTakes(await loadTakesFn(bibleTextId));
          }
        }
        return true;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'canonical select failed';
        setErrorMessage(message);
        dispatch({ type: 'ERROR', message });
        return false;
      }
    },
    [
      bibleTextId,
      blockUnsupportedReplacement,
      designateCanonicalFn,
      loadTakesFn,
      refreshAllTakes,
    ],
  );

  return {
    state,
    takes,
    allTakes,
    hasMultipleRecorders,
    ownCanonicalTakeId,
    selectedTake,
    canRecordNewTake,
    playingTakeId,
    loadedTakeId,
    playbackStatus: playback.status,
    errorMessage,
    takesLoaded,
    retryTakesLoad,
    recoveredElapsedMs,
    /** Live input level in dBFS while recording, for the Level wave. */
    getMetering: recording.getMetering,
    positionMs: playback.positionMs,
    durationMs: playback.durationMs,
    start,
    pause,
    resume,
    stop,
    isStopPending,
    discardCapture,
    playTake,
    playStitched,
    stitchPositionMs:
      stitchBaseMs +
      (stitchSeekHoldMs ??
        (stitchSegmentLoading ? stitchHoldMs : playback.positionMs)),
    seekStitched,
    seek,
    pausePlayback,
    stopPlayback,
    selectTake,
    deleteTake,
    setCanonical,
    blockUnsupportedReplacement,
  };
}
