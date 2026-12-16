/** Thin recorder surface for #95 — no storage, DB, or UI side effects. */
export type RecorderStatus = 'idle' | 'recording' | 'paused';

export type MicPermissionResult = 'granted' | 'denied' | 'undetermined';

export type StopResult = {
  uri: string;
  durationMs: number;
};

/** A successful native pause, with a recovery file when available. */
export type PauseResult = StopResult | { uri: null };

export type RecorderApi = {
  status: RecorderStatus;
  start(): Promise<void>;
  /** Null means this call did not pause the recorder. */
  pause(): Promise<PauseResult | null>;
  resume(): Promise<void>;
  /** Resolves null when the recorder finished without writing a file (#979). */
  stop(): Promise<StopResult | null>;
};
