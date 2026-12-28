import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { FluentAPI } from '../services/api';
import { authToken } from '../services/authToken';
import {
  passageResourceEpoch,
  reusePassageResource,
  subscribePassageResourceClears,
} from '../services/passageResourceReuse';
import {
  persistSourceAudioChapterMeta,
  resolveLocalChapterSourceAudio,
} from '../services/offlineSourceAudio';
import { getActiveUserId } from '../services/storage';
import { isApiError } from '../types/api/errors';
import type { ApiSourceAudioResponse } from '../types/api/sourceAudio';
import { logger } from '../utils/logger';
import type { SourceAudioLoadState } from '../types/sourceAudio';
import { usePlaybackEngine } from './usePlaybackEngine';
import {
  chapterSourceAudioCacheKey,
  hasVerseStart,
  isCachedSourceAudioResponseValid,
  resolveSourceAudioUri,
  sourceAudioItemDurationMs,
  verseAtPositionMs,
  verseStartMs,
} from './sourceAudioHelpers';

const log = logger.create('useSourceAudio');

export type UseSourceAudioArgs = {
  projectId: number | null;
  bookCode: string | undefined;
  chapter: number;
  bibleId: number;
  languageCode: string | undefined;
  verse: number;
  enabled?: boolean;
  /**
   * Not wanted yet: no local lookup or API call, and it reads as loading
   * rather than missing.
   */
  deferred?: boolean;
  /**
   * When false, never call the API — local download or empty (#579).
   * Pass `hasResolved && isOnline` from the shell (false until /health
   * resolves), matching the Resources tab.
   */
  isOnline?: boolean;
  /** Active user for download_queue lookup; pass from the shell (null skips local resolve). */
  userId?: number | null;
  onPlayingVerseChange?: (verse: number | null) => void;
  fetchChapterSourceAudio?: typeof FluentAPI.getChapterSourceAudio;
  resolveLocalSourceAudio?: typeof resolveLocalChapterSourceAudio;
  persistSourceAudioMeta?: typeof persistSourceAudioChapterMeta;
};

/**
 * Chapter-level source/reference audio for the drafting dock (#235).
 * Own playback engine — distinct from draft takes in useVerseAudio.
 * Local Prepare-for-Offline files win over the network (#579).
 */
export function useSourceAudio({
  projectId,
  bookCode,
  chapter,
  bibleId,
  languageCode,
  verse,
  enabled = true,
  deferred = false,
  isOnline = true,
  userId,
  onPlayingVerseChange,
  fetchChapterSourceAudio = FluentAPI.getChapterSourceAudio,
  resolveLocalSourceAudio = resolveLocalChapterSourceAudio,
  persistSourceAudioMeta = persistSourceAudioChapterMeta,
}: UseSourceAudioArgs) {
  const playback = usePlaybackEngine();
  const playbackRef = useRef(playback);
  playbackRef.current = playback;

  const [loadState, setLoadState] = useState<SourceAudioLoadState>('empty');
  const [uri, setUri] = useState<string | null>(null);
  const [catalogDurationMs, setCatalogDurationMs] = useState(0);
  const [verseTimestamps, setVerseTimestamps] =
    useState<ApiSourceAudioResponse['verseTimestamps']>(undefined);
  const [dblAudioBibleId, setDblAudioBibleId] = useState<string | undefined>();
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const refreshNextRef = useRef(false);
  const owner = accountKey(userId);
  const epoch = useSyncExternalStore(subscribePassageResourceClears, () =>
    passageResourceEpoch(owner),
  );
  // Whose audio this is: the account, its last clear (sign-out, grants
  // changed) and the chapter. Anything loaded under another identity is
  // neither shown nor playable, even for the render before the load effect.
  const identity = `${owner}@${epoch}|${projectId}|${bookCode}|${chapter}|${bibleId}|${languageCode}`;
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const current = loadedFor === identity;

  const requestIdRef = useRef(0);
  const playGenerationRef = useRef(0);
  const positionIntentRef = useRef(0);
  const loadingPlayGenerationRef = useRef<number | null>(null);
  const targetedPreparationRef = useRef<{
    uri: string;
    ready: Promise<void>;
  } | null>(null);
  /** A scrub that hasn't reached native yet; ordinary Play starts from it. */
  const pendingScrubRef = useRef<{ uri: string; ms: number } | null>(null);
  /** Same for an explicit `play(atMs)` that ordinary Play supersedes. */
  const pendingExplicitStartRef = useRef<{ uri: string; ms: number } | null>(
    null,
  );
  /** Keyed by `identity`, so another account or a clear misses. */
  const responseCacheRef = useRef<Map<string, ApiSourceAudioResponse>>(
    new Map(),
  );
  const uriRef = useRef<string | null>(null);
  const verseRef = useRef(verse);
  const timestampsRef = useRef(verseTimestamps);
  const dblIdRef = useRef(dblAudioBibleId);
  const onPlayingVerseChangeRef = useRef(onPlayingVerseChange);
  const prevStatusRef = useRef(playback.status);
  const chapterKeyRef = useRef<string | null>(null);
  /** Avoid double-seek when play() already sought before status becomes playing. */
  const playingVerseRef = useRef<number | null>(null);
  /**
   * Pause → play should resume the current position. Only seek to verse start
   * on a fresh play, after stop/clear, or when the selected verse changes.
   * User scrub (`seek`) clears this so play does not jump back to verse start.
   */
  const seekToVerseOnNextPlayRef = useRef(true);
  /** The verse the seek effect last saw while playing or paused. */
  const navigatedVerseRef = useRef(verse);

  uriRef.current = current ? uri : null;
  verseRef.current = verse;
  timestampsRef.current = current ? verseTimestamps : undefined;
  dblIdRef.current = current ? dblAudioBibleId : undefined;
  onPlayingVerseChangeRef.current = onPlayingVerseChange;

  const applyResponse = useCallback((data: ApiSourceAudioResponse) => {
    const resolved = resolveSourceAudioUri(data);
    setVerseTimestamps(data.verseTimestamps);
    setDblAudioBibleId(resolved?.item.dblAudioBibleId);
    setUri(resolved?.uri ?? null);
    setCatalogDurationMs(sourceAudioItemDurationMs(resolved?.item));
    setLoadState(resolved ? 'ready' : 'empty');
  }, []);

  const stopAndClearPlaying = useCallback(async () => {
    const generation = ++playGenerationRef.current;
    const intent = ++positionIntentRef.current;
    targetedPreparationRef.current = null;
    pendingExplicitStartRef.current = null;
    loadingPlayGenerationRef.current = null;
    setIsLoadingAudio(false);
    playingVerseRef.current = null;
    seekToVerseOnNextPlayRef.current = true;
    await playbackRef.current.stop();
    if (
      generation === playGenerationRef.current &&
      intent === positionIntentRef.current
    ) {
      onPlayingVerseChangeRef.current?.(null);
    }
  }, []);

  const handlePlayStartFailure = useCallback(
    async (
      playGeneration: number,
      currentUri: string,
      mode: 'ordinary' | 'paused' | 'explicit',
    ) => {
      if (
        playGeneration !== playGenerationRef.current ||
        uriRef.current !== currentUri
      ) {
        return;
      }
      log.error('Failed to start source audio playback', { mode });
      const cleanupGeneration = ++playGenerationRef.current;
      const cleanupIntent = ++positionIntentRef.current;
      playingVerseRef.current = null;
      seekToVerseOnNextPlayRef.current = true;
      setLoadState('error');
      try {
        await playbackRef.current.stop();
      } catch {
        // Best-effort native stop after a source playback start failure.
      }
      if (
        cleanupGeneration === playGenerationRef.current &&
        cleanupIntent === positionIntentRef.current &&
        uriRef.current === currentUri
      ) {
        onPlayingVerseChangeRef.current?.(null);
      }
    },
    [],
  );

  const resetLoadChrome = useCallback((next: SourceAudioLoadState) => {
    chapterKeyRef.current = null;
    setLoadState(next);
    setUri(null);
    setVerseTimestamps(undefined);
    setDblAudioBibleId(undefined);
    setCatalogDurationMs(0);
  }, []);

  useEffect(() => {
    // Invalidate any in-flight fetch before early returns clear/replace state.
    const invalidatePendingFetch = () => {
      requestIdRef.current += 1;
    };
    setLoadedFor(identity);

    if (!enabled) {
      invalidatePendingFetch();
      resetLoadChrome('empty');
      void stopAndClearPlaying();
      return;
    }

    if (deferred) {
      invalidatePendingFetch();
      resetLoadChrome('loading');
      return;
    }

    if (projectId === null || projectId <= 0 || !bookCode?.trim()) {
      invalidatePendingFetch();
      resetLoadChrome('empty');
      void stopAndClearPlaying();
      return;
    }

    // Language ISO may still be backfilling — don't claim "No source audio".
    if (!languageCode?.trim()) {
      invalidatePendingFetch();
      resetLoadChrome('loading');
      void stopAndClearPlaying();
      return;
    }

    const chapterKey = chapterSourceAudioCacheKey({
      projectId,
      bookCode,
      chapter,
      bibleId,
      languageCode,
    });
    // A new identity (chapter, account or a clear) stops what was playing.
    if (chapterKeyRef.current !== identity) {
      chapterKeyRef.current = identity;
      void stopAndClearPlaying();
    }

    const cached = responseCacheRef.current.get(identity);
    if (cached) {
      if (isCachedSourceAudioResponseValid(cached)) {
        invalidatePendingFetch();
        applyResponse(cached);
        return;
      }
      responseCacheRef.current.delete(identity);
    }

    const fresh = refreshNextRef.current;
    refreshNextRef.current = false;
    const requestId = ++requestIdRef.current;
    // The account this lookup is for: a switch during the local check must
    // not send (and keep, under this account) the request as the new one.
    const bearer = authToken.get() ?? undefined;
    // A known account's audio comes only from its own session: not from
    // another account that is active by now, nor a token set later.
    const remoteAllowed =
      owner === '' || (bearer !== undefined && getActiveUserId() === owner);
    setLoadState('loading');
    setUri(null);
    setVerseTimestamps(undefined);
    setDblAudioBibleId(undefined);
    setCatalogDurationMs(0);

    (async () => {
      try {
        const local = await resolveLocalSourceAudio({
          projectId,
          userId: userId ?? null,
          bookCode,
          chapter,
        });
        if (requestId !== requestIdRef.current) return;
        if (local) {
          responseCacheRef.current.set(identity, local);
          applyResponse(local);
          return;
        }

        // Offline with nothing downloaded: unavailable, not Retry (#579 G.27).
        if (isOnline === false) {
          setLoadState('empty');
          return;
        }

        if (!remoteAllowed) {
          throw new Error('Source audio account is not the active session');
        }

        const fetchFromApi = async () =>
          fetchChapterSourceAudio(
            { projectId, bookCode, chapter, languageCode, bibleId },
            undefined,
            bearer,
          );
        const data =
          owner === ''
            ? await fetchFromApi()
            : await reusePassageResource(
                owner,
                `source-audio:${chapterKey}`,
                fetchFromApi,
                { fresh, isValid: isCachedSourceAudioResponseValid },
              );
        if (requestId !== requestIdRef.current) return;
        void persistSourceAudioMeta(projectId, data);
        responseCacheRef.current.set(identity, data);
        applyResponse(data);
      } catch (error) {
        if (requestId !== requestIdRef.current) return;
        log.error('Failed to load source audio', {
          error: isApiError(error) ? error.message : error,
        });
        setUri(null);
        setVerseTimestamps(undefined);
        setDblAudioBibleId(undefined);
        setCatalogDurationMs(0);
        // Treat confirmed offline failures as unavailable rather than Retry.
        setLoadState(isOnline === false ? 'empty' : 'error');
      }
    })();
  }, [
    applyResponse,
    bibleId,
    bookCode,
    chapter,
    deferred,
    enabled,
    fetchChapterSourceAudio,
    identity,
    isOnline,
    languageCode,
    owner,
    persistSourceAudioMeta,
    projectId,
    resetLoadChrome,
    resolveLocalSourceAudio,
    retryToken,
    stopAndClearPlaying,
    userId,
  ]);

  useEffect(() => {
    return () => {
      requestIdRef.current += 1;
      playGenerationRef.current += 1;
      positionIntentRef.current += 1;
      playingVerseRef.current = null;
      void playbackRef.current.stop();
      onPlayingVerseChangeRef.current?.(null);
    };
  }, []);

  // Playing or paused: verse navigation seeks to that verse's start when the
  // API provided timestamps. Without timestamps, `verseStartMs` is always 0
  // and seeking would restart the chapter (#595) — keep position instead.
  useEffect(() => {
    if (!uri) {
      return;
    }
    if (playback.status !== 'playing' && playback.status !== 'paused') {
      playingVerseRef.current = null;
      return;
    }
    // A pause landing in another verse isn't navigation: keep its position.
    const moved = navigatedVerseRef.current !== verse;
    navigatedVerseRef.current = verse;
    if (playingVerseRef.current === verse || !moved) return;
    const timed = hasVerseStart(verse, verseTimestamps, dblAudioBibleId);
    // The poll knows what's playing; a verse without a timing can't claim it.
    if (verseTimestamps?.length && !timed) return;
    playingVerseRef.current = verse;
    if (timed) {
      positionIntentRef.current += 1;
      if (playback.status === 'paused') {
        seekToVerseOnNextPlayRef.current = true;
      }
      const startMs = verseStartMs(verse, verseTimestamps, dblAudioBibleId);
      void playbackRef.current.seek(startMs);
    }
    onPlayingVerseChangeRef.current?.(verse);
  }, [verse, playback.status, uri, verseTimestamps, dblAudioBibleId]);

  // While playing, poll position so verse highlight + footer advance (#412).
  useEffect(() => {
    if (!uri || playback.status !== 'playing') {
      return;
    }
    if (!verseTimestamps?.length) {
      return;
    }

    const syncPlayingVerse = () => {
      const activeVerse = verseAtPositionMs(
        playbackRef.current.positionMs,
        timestampsRef.current,
        dblIdRef.current,
      );
      if (activeVerse === playingVerseRef.current) {
        return;
      }
      playingVerseRef.current = activeVerse;
      onPlayingVerseChangeRef.current?.(activeVerse);
    };

    syncPlayingVerse();
    const intervalId = setInterval(syncPlayingVerse, 250);
    return () => clearInterval(intervalId);
  }, [uri, playback.status, verseTimestamps, dblAudioBibleId]);

  // Verse change while paused/idle: next play should open at that verse.
  // Depend on verse only so a plain pause does not force a rewind on resume,
  // nor a verse the playback itself reached.
  useEffect(() => {
    if (playingVerseRef.current !== verse) {
      seekToVerseOnNextPlayRef.current = true;
    }
  }, [verse]);

  // Natural end clears Bible-tab highlight.
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = playback.status;
    if (prev === 'playing' && playback.status === 'idle') {
      playingVerseRef.current = null;
      seekToVerseOnNextPlayRef.current = true;
      onPlayingVerseChangeRef.current?.(null);
    }
  }, [playback.status]);

  const play = useCallback(
    async (atMs?: number) => {
      const currentUri = uriRef.current;
      if (!currentUri) return;
      const playGeneration = ++playGenerationRef.current;
      let positionIntent = ++positionIntentRef.current;
      const ownsVerse = () =>
        playGeneration === playGenerationRef.current &&
        positionIntent === positionIntentRef.current;
      playingVerseRef.current = verseRef.current;

      // An explicit Listen row target belongs to this play operation. The
      // native player may drop a seek issued separately before play.
      if (atMs !== undefined) {
        seekToVerseOnNextPlayRef.current = false;
        pendingScrubRef.current = null;
        const explicitStart = { uri: currentUri, ms: atMs };
        pendingExplicitStartRef.current = explicitStart;
        // Already playing: keep Pause available while the row seek lands.
        if (playbackRef.current.status !== 'playing') {
          loadingPlayGenerationRef.current = playGeneration;
          setIsLoadingAudio(true);
        }
        // Share the initial load with scrubs while native is starting but the
        // public status is still idle. A redundant load would supersede play.
        const pending = targetedPreparationRef.current;
        const preparation = {
          uri: currentUri,
          ready:
            pending?.uri === currentUri
              ? pending.ready
              : playbackRef.current.status === 'idle'
              ? playbackRef.current.load(currentUri)
              : Promise.resolve(),
        };
        targetedPreparationRef.current = preparation;
        const settle = () => {
          if (targetedPreparationRef.current === preparation) {
            targetedPreparationRef.current = null;
          }
          if (pendingExplicitStartRef.current === explicitStart) {
            pendingExplicitStartRef.current = null;
          }
          if (loadingPlayGenerationRef.current === playGeneration) {
            loadingPlayGenerationRef.current = null;
            setIsLoadingAudio(false);
          }
        };
        try {
          await preparation.ready;
          if (playGeneration !== playGenerationRef.current) return;
          // A scrub during load already owns positioning; still start playback.
          await playbackRef.current.resume(
            ownsVerse() ? atMs : undefined,
            currentUri,
          );
          if (!ownsVerse()) return;
          const activeVerse = verseAtPositionMs(
            atMs,
            timestampsRef.current,
            dblIdRef.current,
          );
          playingVerseRef.current = activeVerse;
          onPlayingVerseChangeRef.current?.(activeVerse);
        } catch {
          settle();
          await handlePlayStartFailure(playGeneration, currentUri, 'explicit');
        } finally {
          settle();
        }
        return;
      }

      // Pause → play usually resumes. If the selected verse changed while
      // paused, resume at that verse offset so a dropped pre-play seek retries.
      if (playbackRef.current.status === 'paused') {
        const shouldSeekToVerse = seekToVerseOnNextPlayRef.current;
        seekToVerseOnNextPlayRef.current = false;
        // As below: a superseded explicit start still applies, unless the verse
        // changed since.
        if (shouldSeekToVerse) pendingExplicitStartRef.current = null;
        const pendingStart = pendingExplicitStartRef.current;
        const pendingStartMs =
          pendingStart?.uri === currentUri ? pendingStart.ms : null;
        const startMs =
          shouldSeekToVerse &&
          hasVerseStart(
            verseRef.current,
            timestampsRef.current,
            dblIdRef.current,
          )
            ? verseStartMs(
                verseRef.current,
                timestampsRef.current,
                dblIdRef.current,
              )
            : pendingStartMs;
        try {
          if (startMs !== null) {
            await playbackRef.current.resume(
              ownsVerse() ? startMs : undefined,
              currentUri,
            );
          } else {
            await playbackRef.current.play(currentUri);
          }
          if (ownsVerse()) {
            if (pendingStartMs !== null && timestampsRef.current?.length) {
              playingVerseRef.current = verseAtPositionMs(
                pendingStartMs,
                timestampsRef.current,
                dblIdRef.current,
              );
              onPlayingVerseChangeRef.current?.(playingVerseRef.current);
            } else {
              onPlayingVerseChangeRef.current?.(verseRef.current);
            }
          }
        } catch {
          await handlePlayStartFailure(playGeneration, currentUri, 'paused');
        }
        return;
      }

      const shouldSeekToVerse = seekToVerseOnNextPlayRef.current;
      seekToVerseOnNextPlayRef.current = false;
      const selectedVerseStart = () =>
        hasVerseStart(verseRef.current, timestampsRef.current, dblIdRef.current)
          ? verseStartMs(
              verseRef.current,
              timestampsRef.current,
              dblIdRef.current,
            )
          : null;
      // A scrub or explicit start still loading was superseded by this play, so
      // start from its position here. Changing verse since then takes over. The
      // explicit entry stays until its own play settles, so another Play during
      // the same load keeps it too.
      if (shouldSeekToVerse) pendingExplicitStartRef.current = null;
      const pendingStart =
        pendingScrubRef.current ?? pendingExplicitStartRef.current;
      let pendingStartMs =
        !shouldSeekToVerse && pendingStart?.uri === currentUri
          ? pendingStart.ms
          : null;
      let startMs = shouldSeekToVerse ? selectedVerseStart() : pendingStartMs;
      // False when a verse picked mid-load has no timing, so play() can't report it.
      let reportsVerse = true;
      // Load + optional verse offset via resume so a dropped pre-play seek retries.
      // Keep even 0ms timed starts attached to resume (verse 1 timed at top) (#884).
      loadingPlayGenerationRef.current = playGeneration;
      setIsLoadingAudio(true);
      const pending = targetedPreparationRef.current;
      const preparation = {
        uri: currentUri,
        ready:
          pending?.uri === currentUri
            ? pending.ready
            : playbackRef.current.status === 'idle'
            ? playbackRef.current.load(currentUri)
            : Promise.resolve(),
      };
      targetedPreparationRef.current = preparation;
      try {
        await preparation.ready;
        if (playGeneration !== playGenerationRef.current) return;
        // Set again only by a verse change since this play or its last scrub,
        // so the new verse takes over from both. Claiming the position drops a
        // scrub still waiting on the load.
        if (seekToVerseOnNextPlayRef.current) {
          seekToVerseOnNextPlayRef.current = false;
          positionIntent = ++positionIntentRef.current;
          pendingExplicitStartRef.current = null;
          pendingStartMs = null;
          startMs = selectedVerseStart();
          // In a timed chapter, a verse without a timing can't claim playback;
          // the poll reports what's playing.
          reportsVerse = startMs !== null || !timestampsRef.current?.length;
          playingVerseRef.current = reportsVerse ? verseRef.current : null;
        }
        if (startMs !== null) {
          await playbackRef.current.resume(
            ownsVerse() ? startMs : undefined,
            currentUri,
          );
        } else {
          await playbackRef.current.play(currentUri);
        }
        if (ownsVerse() && reportsVerse) {
          if (pendingStartMs !== null && timestampsRef.current?.length) {
            playingVerseRef.current = verseAtPositionMs(
              pendingStartMs,
              timestampsRef.current,
              dblIdRef.current,
            );
            onPlayingVerseChangeRef.current?.(playingVerseRef.current);
          } else {
            onPlayingVerseChangeRef.current?.(verseRef.current);
          }
        }
      } catch {
        if (targetedPreparationRef.current === preparation) {
          targetedPreparationRef.current = null;
        }
        if (loadingPlayGenerationRef.current === playGeneration) {
          loadingPlayGenerationRef.current = null;
          setIsLoadingAudio(false);
        }
        await handlePlayStartFailure(playGeneration, currentUri, 'ordinary');
      } finally {
        if (targetedPreparationRef.current === preparation) {
          targetedPreparationRef.current = null;
        }
        if (loadingPlayGenerationRef.current === playGeneration) {
          loadingPlayGenerationRef.current = null;
          setIsLoadingAudio(false);
        }
      }
    },
    [handlePlayStartFailure],
  );

  const pause = useCallback(async () => {
    const generation = ++playGenerationRef.current;
    const intent = ++positionIntentRef.current;
    pendingExplicitStartRef.current = null;
    await playbackRef.current.pause();
    if (
      generation !== playGenerationRef.current ||
      intent !== positionIntentRef.current
    )
      return;
    const activeVerse = timestampsRef.current?.length
      ? verseAtPositionMs(
          playbackRef.current.positionMs,
          timestampsRef.current,
          dblIdRef.current,
        )
      : verseRef.current;
    playingVerseRef.current = activeVerse;
    onPlayingVerseChangeRef.current?.(activeVerse);
  }, []);

  const seek = useCallback(async (ms: number) => {
    const currentUri = uriRef.current;
    if (!currentUri) return;
    const intent = ++positionIntentRef.current;
    const generation = playGenerationRef.current;
    const isCurrent = () =>
      intent === positionIntentRef.current &&
      generation === playGenerationRef.current &&
      uriRef.current === currentUri;
    // Scrub owns the resume position; do not snap back to verse start on play.
    seekToVerseOnNextPlayRef.current = false;
    const scrub = { uri: currentUri, ms };
    pendingScrubRef.current = scrub;
    pendingExplicitStartRef.current = null;
    try {
      const pending = targetedPreparationRef.current;
      if (pending?.uri === currentUri) {
        try {
          await pending.ready;
        } catch {
          return;
        }
      } else if (playbackRef.current.status === 'idle') {
        await playbackRef.current.load(currentUri);
      }
      if (!isCurrent()) return;
      await playbackRef.current.seek(ms);
    } finally {
      if (pendingScrubRef.current === scrub) pendingScrubRef.current = null;
    }
    if (!isCurrent()) return;
    const activeVerse = timestampsRef.current?.length
      ? verseAtPositionMs(ms, timestampsRef.current, dblIdRef.current)
      : verseRef.current;
    playingVerseRef.current = activeVerse;
    onPlayingVerseChangeRef.current?.(activeVerse);
  }, []);

  const stop = useCallback(async () => {
    await stopAndClearPlaying();
  }, [stopAndClearPlaying]);

  const retry = useCallback(() => {
    responseCacheRef.current.delete(identity);
    refreshNextRef.current = true;
    setRetryToken(t => t + 1);
  }, [identity]);

  if (!current) {
    return {
      loadState: 'loading' as SourceAudioLoadState,
      status: 'idle' as const,
      positionMs: 0,
      durationMs: 0,
      isPlaying: false,
      isLoadingAudio: false,
      play,
      pause,
      seek,
      stop,
      retry,
      verseTimestamps: undefined,
      dblAudioBibleId: undefined,
    };
  }

  return {
    loadState,
    status: playback.status,
    positionMs: playback.positionMs,
    durationMs:
      playback.durationMs > 0 ? playback.durationMs : catalogDurationMs,
    isPlaying: playback.status === 'playing',
    isLoadingAudio,
    play,
    pause,
    seek,
    stop,
    retry,
    verseTimestamps,
    dblAudioBibleId,
  };
}

/** '' when there's no account: nothing is shared then. */
function accountKey(userId: number | null | undefined): string {
  return userId === null || userId === undefined ? '' : String(userId);
}
