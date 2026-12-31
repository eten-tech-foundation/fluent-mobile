/**
 * Capture controls surfaced while a take is in progress (recording/paused)
 * so the passage screen can implement the #49 leave
 * prompt: Resume the capture, or Discard it (stop the recorder, delete the
 * temp file, create no take row) and let the requested navigation proceed.
 */
export interface CaptureControls {
  /** Continue the in-progress capture (paused → recording). */
  resume: () => Promise<void>;
  /**
   * Abandon the capture: stop the recorder, delete the temp file, persist
   * no take. Resolves once the capture is fully torn down; safe to navigate
   * after it settles.
   */
  discardCapture: () => Promise<void>;
  /** The take in progress; its identity changes when it ends or is replaced. */
  getCaptureToken: () => object | null;
  /** The mic is live, or a Resume is about to make it so. */
  isLive: () => boolean;
  /** Pause this take for the leave prompt. False when it couldn't be. */
  pauseForLeave: (token: object) => Promise<boolean>;
  /** Resume this take, only if `pauseForLeave` paused it and it's unchanged. */
  resumeForLeave: (token: object) => Promise<void>;
}
