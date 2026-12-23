/** Thin playback surface for #96 - no storage, DB, or waveform library deps. */
export type PlayerStatus = 'idle' | 'playing' | 'paused';

/** Optional pause behavior. Default matches prior pause (playing only). */
export type PlaybackPauseOptions = {
  /**
   * Fence in-flight play/resume so they cannot start or emit playing after
   * this pause. Used by Passage route release (#1080); ordinary pause omits it.
   */
  cancelPending?: boolean;
};

export type PlayerApi = {
  status: PlayerStatus;
  positionMs: number;
  durationMs: number;
  /** Prepare URI for seek/play without starting playback (Review scrub). */
  load(uri: string): Promise<void>;
  play(uri: string): Promise<void>;
  /** Start the expected loaded source from its current position. */
  resume(positionMs?: number, uri?: string): Promise<void>;
  pause(options?: PlaybackPauseOptions): Promise<void>;
  seek(ms: number): Promise<void>;
  stop(): Promise<void>;
};
