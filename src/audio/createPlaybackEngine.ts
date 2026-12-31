import type {
  PlaybackPauseOptions,
  PlayerApi,
  PlayerStatus,
} from './playbackTypes';

/** Minimal player surface matching expo-audio AudioPlayer methods we use. */
export type EnginePlayer = {
  replace: (source: string | { uri: string } | null) => void;
  play: () => void;
  pause: () => void;
  seekTo: (seconds: number) => Promise<void>;
  remove?: () => void;
  readonly playing: boolean;
  readonly currentTime: number;
  readonly duration: number;
  readonly isLoaded: boolean;
};

export type PlaybackEngineDeps = {
  player: EnginePlayer;
  onStatusChange?: (status: PlayerStatus) => void;
  onPositionChange?: (positionMs: number, durationMs: number) => void;
  /** Optional audio-mode setup before first play. */
  prepareAudioMode?: () => Promise<void>;
  /** Injectable delay for tests (load polling). */
  delayMs?: (ms: number) => Promise<void>;
  /** Max wait for `isLoaded` after `replace`. */
  loadTimeoutMs?: number;
};

export type PlaybackEngine = PlayerApi & {
  getStatus(): PlayerStatus;
};

const DEFAULT_LOAD_TIMEOUT_MS = 8000;

function defaultDelay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * UI-agnostic playback engine around an expo-audio player instance.
 * Waveform visualization is separate (`PlaybackProgressBar`).
 */
export function createPlaybackEngine(deps: PlaybackEngineDeps): PlaybackEngine {
  const {
    player,
    onStatusChange,
    onPositionChange,
    prepareAudioMode,
    delayMs = defaultDelay,
    loadTimeoutMs = DEFAULT_LOAD_TIMEOUT_MS,
  } = deps;
  let status: PlayerStatus = 'idle';
  let modeReady = false;
  /** URI last successfully loaded via `replace` — skip replace on same-URI resume. */
  let loadedUri: string | null = null;
  /** Most recently queued `replace` + load wait, shared by same-URI callers. */
  let pendingLoad: { uri: string; promise: Promise<void> } | null = null;
  /** Tail of the load queue — one player, so `replace` calls must not overlap. */
  let loadQueue: Promise<void> = Promise.resolve();
  /**
   * Bumped at the start of every `load`. Stale `resume` calls that awaited
   * across a newer load must not seek/play/setStatus after the replacement.
   */
  let loadGeneration = 0;
  /** Number of in-flight `play` / `resume` calls that could still start audio. */
  let inFlightPlays = 0;

  function setStatus(next: PlayerStatus): void {
    status = next;
    onStatusChange?.(next);
  }

  function emitPosition(): void {
    onPositionChange?.(
      Math.max(0, Math.round(player.currentTime * 1000)),
      Math.max(0, Math.round(player.duration * 1000)),
    );
  }

  async function ensureMode(): Promise<void> {
    if (modeReady || !prepareAudioMode) {
      return;
    }
    await prepareAudioMode();
    modeReady = true;
  }

  /**
   * `replace` prepares asynchronously on the native queue. Calling `play`
   * before `isLoaded` leaves duration/position at 0 and looks like a stuck
   * 0:00 take. Poll until ready (or fail visibly).
   */
  async function waitUntilLoaded(): Promise<void> {
    const deadline = Date.now() + loadTimeoutMs;
    while (!player.isLoaded) {
      if (Date.now() >= deadline) {
        throw new Error(
          'Take failed to load for playback. The file may be missing or corrupt.',
        );
      }
      await delayMs(50);
    }
  }

  /**
   * Prepare `uri` in the player, at most one `replace` at a time.
   *
   * A scrub can fire load() again while the first is still preparing. Sharing
   * the in-flight load for the same URI avoids a second `replace` resetting
   * currentTime and dropping the seek the caller just made. A *different* URI
   * still has to queue: overlapping loads poll one shared `isLoaded`, so the
   * loser would otherwise record its own URI as loaded while the player holds
   * the other one.
   */
  async function load(uri: string): Promise<void> {
    ++loadGeneration;
    await ensureMode();
    if (pendingLoad?.uri === uri) {
      await pendingLoad.promise;
      emitPosition();
      return;
    }
    const promise = loadQueue.then(async () => {
      // `replace` resets currentTime to 0 — only load a new take, not pause→play.
      // Re-checked here: an earlier queued load may have prepared this URI.
      if (loadedUri === uri && player.isLoaded) {
        return;
      }
      player.replace({ uri });
      await waitUntilLoaded();
      loadedUri = uri;
    });
    // A failed load must not wedge the queue for the next take.
    loadQueue = promise.catch(() => undefined);
    pendingLoad = { uri, promise };
    try {
      await promise;
    } finally {
      if (pendingLoad?.promise === promise) {
        pendingLoad = null;
      }
    }
    emitPosition();
  }

  return {
    get status() {
      return status;
    },
    get positionMs() {
      return Math.max(0, Math.round(player.currentTime * 1000));
    },
    get durationMs() {
      return Math.max(0, Math.round(player.duration * 1000));
    },
    getStatus() {
      return status;
    },
    load,
    async play(uri: string) {
      // Leave prior status until load succeeds so UI does not show "playing" at 0:00.
      // Capture the generation `load` will claim; `stop` / `pause` (or a newer load)
      // bumps `loadGeneration` and must abort before late play / status emissions.
      const expectedGeneration = loadGeneration + 1;
      inFlightPlays += 1;
      try {
        await load(uri);
        if (loadGeneration !== expectedGeneration) return;
        player.play();
        // Some containers (e.g. raw ADTS) report duration 0 until playback starts.
        await delayMs(100);
        if (loadGeneration !== expectedGeneration) return;
        const durationMs = Math.max(0, Math.round(player.duration * 1000));
        if (!player.playing && durationMs <= 0) {
          throw new Error(
            'Take has no playable audio (duration 0:00). Re-record this verse.',
          );
        }
        if (loadGeneration !== expectedGeneration) return;
        setStatus('playing');
        emitPosition();
      } finally {
        inFlightPlays -= 1;
      }
    },
    async resume(positionMs?: number, uri?: string) {
      const resumeGeneration = loadGeneration;
      inFlightPlays += 1;
      try {
        await ensureMode();
        await loadQueue;
        if (loadGeneration !== resumeGeneration) return;
        let operationGeneration = resumeGeneration;
        if (uri !== undefined && loadedUri !== uri) {
          const expectedGeneration = loadGeneration + 1;
          await load(uri);
          if (loadGeneration !== expectedGeneration) return;
          operationGeneration = expectedGeneration;
        }
        if (!player.isLoaded) {
          if (uri === undefined) {
            throw new Error('Nothing is loaded to resume. Re-select the take.');
          }
          const expectedGeneration = loadGeneration + 1;
          await load(uri);
          if (loadGeneration !== expectedGeneration) return;
          operationGeneration = expectedGeneration;
        }
        if (loadGeneration !== operationGeneration) return;
        if (positionMs !== undefined) {
          await player.seekTo(positionMs / 1000);
          if (loadGeneration !== operationGeneration) return;
        }
        player.play();
        if (positionMs !== undefined) {
          const target = positionMs / 1000;
          // The native player can drop the pre-play seek; check twice and restore it.
          for (let i = 0; i < 2; i++) {
            await delayMs(80);
            if (loadGeneration !== operationGeneration) return;
            if (Math.abs(player.currentTime - target) > 0.05) {
              await player.seekTo(target);
              if (loadGeneration !== operationGeneration) return;
            }
          }
        }
        if (loadGeneration !== operationGeneration) return;
        setStatus('playing');
        emitPosition();
      } finally {
        inFlightPlays -= 1;
      }
    },
    async pause(options?: PlaybackPauseOptions) {
      const cancelPending = options?.cancelPending === true;
      // Ordinary pause: only when already playing (prior contract).
      // cancelPending: also fence in-flight play/resume for Passage route release.
      if (
        status !== 'playing' &&
        !(cancelPending && (inFlightPlays > 0 || player.playing))
      ) {
        return;
      }
      if (cancelPending) {
        ++loadGeneration;
      }
      const wasPlaying = status === 'playing' || player.playing;
      player.pause();
      if (wasPlaying) {
        setStatus('paused');
        emitPosition();
      }
    },
    async seek(ms: number) {
      const seconds = Math.max(0, ms) / 1000;
      await player.seekTo(seconds);
      emitPosition();
    },
    async stop() {
      // Invalidate in-flight play/resume so a prior load cannot emit 'playing'
      // after the caller asked to stop (same generation counter as load/resume).
      ++loadGeneration;
      // Do not call player.remove() here — usePlaybackEngine owns a singleton
      // player for the passage lifetime. remove() is only for unmount cleanup.
      player.pause();
      await player.seekTo(0);
      setStatus('idle');
      emitPosition();
    },
  };
}
