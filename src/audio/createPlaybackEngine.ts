import type { PlayerApi, PlayerStatus } from './playbackTypes';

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
  /**
   * The owner accepted a natural finish and already shows idle. Cancels the
   * startup checks of the playback that finished, so they can't report it as
   * playing again. A newer command still waiting to start is left alone.
   */
  finish(): void;
};

const DEFAULT_LOAD_TIMEOUT_MS = 8000;
const PLAY_SETTLE_DELAY_MS = 100;
const CORRECTION_DELAY_MS = 80;
const OFFSET_BACKWARD_TOLERANCE_SEC = 0.05;
const OFFSET_FORWARD_TOLERANCE_SEC = 0.25;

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
  /** Play intent can change without changing the loaded URI (e.g. Pause). */
  let playbackCommand = 0;
  /** Native play was requested but has not finished settling yet. */
  let startingPlayback: number | null = null;
  /** Stop has paused native but its reset is still queued. */
  let pendingStop: number | null = null;
  /** Position changes supersede corrective seeks without cancelling play. */
  let positionIntent = 0;
  let seekQueue: Promise<void> | null = null;

  function ownsPlayback(command: number, generation: number): boolean {
    return command === playbackCommand && generation === loadGeneration;
  }

  function queueSeek(seconds: number, isCurrent: () => boolean): Promise<void> {
    // An already-issued native seek cannot be cancelled. Serialize it with
    // newer scrubs and resets so the latest eligible position is applied last.
    const seeking = (seekQueue ?? Promise.resolve()).then(async () => {
      if (isCurrent()) await player.seekTo(seconds);
    });
    const tail = seeking.catch(() => undefined);
    seekQueue = tail;
    void tail.then(() => {
      if (seekQueue === tail) seekQueue = null;
    });
    return seeking;
  }

  async function startAfterSeeks(
    command: number,
    generation: number,
  ): Promise<boolean> {
    // A scrub queued during source preparation must reach native before play,
    // including when resume intentionally has no explicit offset of its own.
    while (seekQueue) {
      await seekQueue;
      if (!ownsPlayback(command, generation)) return false;
    }
    if (!ownsPlayback(command, generation)) return false;
    startingPlayback = command;
    player.play();
    return true;
  }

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

  function isPlayable(): boolean {
    const durationMs = Number.isFinite(player.duration)
      ? Math.max(0, Math.round(player.duration * 1000))
      : 0;
    return player.playing || durationMs > 0;
  }

  function assertPlayable(): void {
    if (!isPlayable()) {
      throw new Error(
        'Take has no playable audio (duration 0:00). Re-record this verse.',
      );
    }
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
      const command = ++playbackCommand;
      // Do not let the same-URI load claim invalidate a seek already queued.
      const initialGeneration = loadGeneration;
      while (seekQueue) {
        await seekQueue;
        if (!ownsPlayback(command, initialGeneration)) return;
      }
      // Leave prior status until load succeeds so UI does not show "playing" at 0:00.
      const expectedGeneration = loadGeneration + 1;
      try {
        await load(uri);
        if (!(await startAfterSeeks(command, expectedGeneration))) return;
        // Some containers (e.g. raw ADTS) report duration 0 until playback starts.
        await delayMs(PLAY_SETTLE_DELAY_MS);
        if (!ownsPlayback(command, expectedGeneration)) return;
        assertPlayable();
        setStatus('playing');
        emitPosition();
      } finally {
        if (startingPlayback === command) startingPlayback = null;
      }
    },
    async resume(positionMs?: number, uri?: string) {
      const command = ++playbackCommand;
      const intent =
        positionMs === undefined ? positionIntent : ++positionIntent;
      let generation = loadGeneration;
      await ensureMode();
      await loadQueue;
      if (!ownsPlayback(command, generation)) return;
      if (uri !== undefined && (loadedUri !== uri || !player.isLoaded)) {
        generation = loadGeneration + 1;
        await load(uri);
        if (!ownsPlayback(command, generation)) return;
      }
      if (!player.isLoaded) {
        throw new Error('Nothing is loaded to resume. Re-select the take.');
      }
      const target = positionMs === undefined ? undefined : positionMs / 1000;
      const ownsOffset = () =>
        intent === positionIntent && ownsPlayback(command, generation);
      try {
        if (target !== undefined) {
          await queueSeek(target, ownsOffset);
        }
        if (!(await startAfterSeeks(command, generation))) return;
        let waitedMs = 0;
        if (target !== undefined) {
          // The native player can drop the pre-play seek; check twice and restore it.
          // Compare against an elapsed-time window from target (actual wall clock
          // floored by nominal delay) so legitimately advancing playback is not
          // rewound when a JS timer callback runs late.
          let nominalElapsedSec = 0;
          let elapsedAnchorMs = Date.now();
          for (let i = 0; i < 2; i++) {
            await delayMs(CORRECTION_DELAY_MS);
            if (!ownsPlayback(command, generation)) return;
            waitedMs += CORRECTION_DELAY_MS;
            if (!ownsOffset()) break;
            nominalElapsedSec += CORRECTION_DELAY_MS / 1000;
            const actualElapsedSec = Math.max(
              0,
              (Date.now() - elapsedAnchorMs) / 1000,
            );
            const elapsedSec = Math.max(nominalElapsedSec, actualElapsedSec);
            const currentTime = player.currentTime;
            if (
              !Number.isFinite(currentTime) ||
              currentTime < target - OFFSET_BACKWARD_TOLERANCE_SEC ||
              currentTime > target + elapsedSec + OFFSET_FORWARD_TOLERANCE_SEC
            ) {
              await queueSeek(target, ownsOffset);
              if (!ownsPlayback(command, generation)) return;
              nominalElapsedSec = 0;
              elapsedAnchorMs = Date.now();
            }
          }
        }
        if (!ownsPlayback(command, generation)) return;
        if (!isPlayable() && waitedMs < PLAY_SETTLE_DELAY_MS) {
          await delayMs(PLAY_SETTLE_DELAY_MS - waitedMs);
          if (!ownsPlayback(command, generation)) return;
        }
        assertPlayable();
        setStatus('playing');
        emitPosition();
      } finally {
        if (startingPlayback === command) startingPlayback = null;
      }
    },
    finish() {
      if (startingPlayback !== null && startingPlayback === playbackCommand) {
        ++playbackCommand;
        startingPlayback = null;
      }
      status = 'idle';
    },
    async pause() {
      // Stop already paused native; taking its command would skip the reset.
      if (pendingStop !== null && pendingStop === playbackCommand) return;
      ++playbackCommand;
      // Native play can already have been issued while the public status is
      // still idle/paused (waiting for a corrective seek or duration probe).
      if (
        status !== 'playing' &&
        !player.playing &&
        startingPlayback === null
      ) {
        return;
      }
      startingPlayback = null;
      player.pause();
      setStatus('paused');
      emitPosition();
    },
    async seek(ms: number) {
      const intent = ++positionIntent;
      const generation = loadGeneration;
      const isCurrent = () =>
        intent === positionIntent && generation === loadGeneration;
      await queueSeek(Math.max(0, ms) / 1000, isCurrent);
      if (isCurrent()) emitPosition();
    },
    async stop() {
      const command = ++playbackCommand;
      ++loadGeneration;
      const intent = ++positionIntent;
      startingPlayback = null;
      // Do not call player.remove() here — usePlaybackEngine owns a singleton
      // player for the passage lifetime. remove() is only for unmount cleanup.
      player.pause();
      pendingStop = command;
      try {
        await queueSeek(
          0,
          () => intent === positionIntent && command === playbackCommand,
        );
      } finally {
        if (pendingStop === command) pendingStop = null;
      }
      // Preparing another URI does not start playback or supersede Stop.
      if (command !== playbackCommand) return;
      setStatus('idle');
      emitPosition();
    },
  };
}
