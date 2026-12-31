import { deleteFile } from '../utils/audioStorage';
import { logger } from '../utils/logger';
import { kvStorage } from './storage';

const log = logger.create('pausedTakes');

export const PAUSED_TAKES_KV_KEY = 'paused_take_markers_v1';

export type PausedTakeCapture = {
  bibleTextId: number;
  granularity: 'verse' | 'pericope';
  startChapter: number;
  startVerse: number;
  endChapter: number;
  endVerse: number;
  /**
   * Chapter status when the capture started (#887). Absent on markers paused
   * before the upgrade. Accepted limit: such a take saves with no status, so
   * past Draft it is read-only at once, even if its chapter never moved. It
   * happens once per upgrade and never lets an earlier take be deleted.
   */
  recordedStatus?: string | null;
  /** Each covered chapter's status then, by number, for a take across chapters. */
  recordedChapterStatuses?: Record<string, string>;
};

export type PausedTakeMarker = {
  /** Session key — typically bibleTextId or chapterAssignmentId:verse */
  sessionKey: string;
  segments: string[];
  elapsedMs: number;
  startedAt: string;
  /** Optional navigation hints; if unresolvable, marker is orphaned. */
  chapterAssignmentId?: number;
  verseNumber?: number;
  /** Capture span frozen at start, so recovery persists the same unit. */
  capture?: PausedTakeCapture;
  /** The account that paused it. Markers from before this field are anyone's. */
  userId?: number;
  /**
   * Stable `recordings.id` for the save this marker covers. Allocated when Stop
   * begins and reused by every retry, so a save interrupted around the DB commit
   * resolves to one take (#1047). Markers from before this field have none.
   */
  takeId?: string;
  /**
   * `saving` while Stop is persisting (the save intent); `paused` once the save
   * failed or for an ordinary pause. Absent means `paused`.
   */
  phase?: PausedTakePhase;
};

export type PausedTakePhase = 'paused' | 'saving';

export function isValidMarker(value: unknown): value is PausedTakeMarker {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as Record<string, unknown>;
  return (
    typeof m.sessionKey === 'string' &&
    typeof m.elapsedMs === 'number' &&
    typeof m.startedAt === 'string' &&
    Array.isArray(m.segments) &&
    m.segments.every(s => typeof s === 'string') &&
    (m.takeId === undefined || typeof m.takeId === 'string') &&
    (m.phase === undefined || m.phase === 'paused' || m.phase === 'saving')
  );
}

function readAll(): PausedTakeMarker[] {
  const raw = kvStorage.getItemSync(PAUSED_TAKES_KV_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter(isValidMarker) : [];
  } catch {
    return [];
  }
}

function writeAll(markers: PausedTakeMarker[]): void {
  kvStorage.setItemSync(PAUSED_TAKES_KV_KEY, JSON.stringify(markers));
}

export function listPausedTakes(): PausedTakeMarker[] {
  return readAll();
}

export function upsertPausedTake(marker: PausedTakeMarker): void {
  const rest = readAll().filter(m => m.sessionKey !== marker.sessionKey);
  writeAll([...rest, marker]);
}

export function clearPausedTake(sessionKey: string): void {
  writeAll(readAll().filter(m => m.sessionKey !== sessionKey));
}

export function isPausedTakeOrphaned(marker: PausedTakeMarker): boolean {
  return (
    marker.verseNumber === undefined ||
    marker.verseNumber === null ||
    marker.chapterAssignmentId === undefined ||
    marker.chapterAssignmentId === null
  );
}

/**
 * Remove paused-take markers that cannot be recovered to a verse, and
 * best-effort delete their segment files (#170). Save intents (`phase:
 * 'saving'` with a `takeId`) are left to launch recovery.
 */
export async function clearOrphanedPausedTakes(
  resolveNavigable: (marker: PausedTakeMarker) => boolean = marker =>
    !isPausedTakeOrphaned(marker),
): Promise<number> {
  const markers = readAll();
  const removedVersions = new Set<string>();
  let removed = 0;

  for (const marker of markers) {
    if (resolveNavigable(marker)) {
      continue;
    }
    // A save intent may already be committed; only launch recovery can tell
    // (it checks the take id against the database) and it settles the marker,
    // so this wipe must not delete its audio first (#1047).
    if (marker.phase === 'saving' && marker.takeId !== undefined) {
      continue;
    }
    removed += 1;
    removedVersions.add(JSON.stringify(marker));
    for (const uri of marker.segments) {
      try {
        await deleteFile(uri);
      } catch (error) {
        log.warn('Failed to delete orphaned paused segment', { uri, error });
      }
    }
    log.info('Cleared orphaned paused take', {
      sessionKey: marker.sessionKey,
    });
  }

  // File deletion yields to ongoing captures. Remove only the versions scanned
  // above; a new or updated marker must not be overwritten by this snapshot.
  writeAll(
    readAll().filter(marker => !removedVersions.has(JSON.stringify(marker))),
  );
  return removed;
}

/** Clear all paused-take markers + segment files (Settings → Clear cache). */
export async function clearAllPausedTakes(): Promise<number> {
  const markers = readAll();
  for (const marker of markers) {
    for (const uri of marker.segments) {
      try {
        await deleteFile(uri);
      } catch (error) {
        log.warn('Failed to delete paused segment during clear cache', {
          uri,
          error,
        });
      }
    }
  }
  writeAll([]);
  return markers.length;
}
