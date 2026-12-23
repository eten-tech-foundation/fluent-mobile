type SyncListener = () => void;
type SyncStartListener = (isFull: boolean) => void;
type AuthReauthRequiredListener = (userId: string) => void;

const completeListeners: SyncListener[] = [];
const metadataStatusListeners: SyncListener[] = [];
const startListeners: SyncStartListener[] = [];
const authReauthRequiredListeners: AuthReauthRequiredListener[] = [];
const authReauthResolvedListeners: AuthReauthRequiredListener[] = [];

export function onSyncComplete(fn: SyncListener): () => void {
  completeListeners.push(fn);
  return () => {
    const idx = completeListeners.indexOf(fn);
    if (idx > -1) completeListeners.splice(idx, 1);
  };
}

/**
 * What a start/complete listener would currently hold, for a screen that
 * mounts mid-sync (first login mounts Home after the sync already started).
 */
let syncActive = false;

export function isSyncActive(): boolean {
  return syncActive;
}

export function emitSyncComplete(): void {
  syncActive = false;
  completeListeners.forEach(fn => fn());
}

/**
 * Persisted metadata `sync_error_*` may have changed without a sync
 * completing. Listeners reread local state only; no network or upload work.
 */
export function onMetadataSyncStatusChanged(fn: SyncListener): () => void {
  metadataStatusListeners.push(fn);
  return () => {
    const idx = metadataStatusListeners.indexOf(fn);
    if (idx > -1) metadataStatusListeners.splice(idx, 1);
  };
}

export function emitMetadataSyncStatusChanged(): void {
  metadataStatusListeners.forEach(fn => fn());
}

export function onSyncStart(fn: SyncStartListener): () => void {
  startListeners.push(fn);
  return () => {
    const idx = startListeners.indexOf(fn);
    if (idx > -1) startListeners.splice(idx, 1);
  };
}

export function emitSyncStart(isFull = false): void {
  syncActive = true;
  startListeners.forEach(fn => fn(isFull));
}

export function onAuthReauthRequired(
  fn: AuthReauthRequiredListener,
): () => void {
  authReauthRequiredListeners.push(fn);
  return () => {
    const idx = authReauthRequiredListeners.indexOf(fn);
    if (idx > -1) authReauthRequiredListeners.splice(idx, 1);
  };
}

export function emitAuthReauthRequired(userId: string): void {
  [...authReauthRequiredListeners].forEach(fn => fn(userId));
}

export function onAuthReauthResolved(
  fn: AuthReauthRequiredListener,
): () => void {
  authReauthResolvedListeners.push(fn);
  return () => {
    const idx = authReauthResolvedListeners.indexOf(fn);
    if (idx > -1) authReauthResolvedListeners.splice(idx, 1);
  };
}

export function emitAuthReauthResolved(userId: string): void {
  [...authReauthResolvedListeners].forEach(fn => fn(userId));
}

const heldChangedListeners: SyncListener[] = [];

/** Held-recording rows changed (taken or released) outside a session end. */
export function onHeldRecordingsChanged(fn: SyncListener): () => void {
  heldChangedListeners.push(fn);
  return () => {
    const idx = heldChangedListeners.indexOf(fn);
    if (idx > -1) heldChangedListeners.splice(idx, 1);
  };
}

export function emitHeldRecordingsChanged(): void {
  [...heldChangedListeners].forEach(fn => fn());
}

/** Recording-upload session events (distinct from metadata sync). */
/**
 * Take-level progress inside the chapter currently uploading (#886).
 * Chapter counts stay the headline (#600); this only refines the current
 * chapter so a long chapter shows movement before it completes.
 */
export type UploadTakeProgress = {
  bookId: number;
  chapterNumber: number;
  /** Takes the server accepted (uploaded or conflict-accepted) this pass. */
  completedTakes: number;
  /** Takes that failed this pass and stay pending. */
  failedTakes: number;
  totalTakes: number;
};

export type UploadSessionEvent =
  | { type: 'start'; totalChapters: number }
  | {
      type: 'progress';
      completedChapters: number;
      totalChapters: number;
      /** Present while a chapter is mid-upload; absent at chapter boundaries. */
      currentChapter?: UploadTakeProgress;
    }
  /**
   * Automatic uploads are held (drafting is open in the foreground). Pending
   * work waits for the hold to lift or an explicit Sync Now (#886).
   */
  | { type: 'hold'; held: boolean; reason: 'drafting' }
  | { type: 'paused'; reason: 'user' | 'connectivity' }
  | { type: 'cancelled' }
  | { type: 'complete' }
  | { type: 'waiting_wifi' }
  | { type: 'idle' };

type UploadSessionListener = (event: UploadSessionEvent) => void;

const uploadSessionListeners: UploadSessionListener[] = [];

export function onUploadSessionEvent(fn: UploadSessionListener): () => void {
  uploadSessionListeners.push(fn);
  return () => {
    const idx = uploadSessionListeners.indexOf(fn);
    if (idx > -1) uploadSessionListeners.splice(idx, 1);
  };
}

export function emitUploadSessionEvent(event: UploadSessionEvent): void {
  [...uploadSessionListeners].forEach(fn => fn(event));
}
