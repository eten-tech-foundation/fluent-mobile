import {
  deleteFile,
  fileExists,
  recordingsScratchPath,
} from '../utils/audioStorage';
import { getRecordingById } from '../db/repository';
import { logger } from '../utils/logger';
import {
  clearPausedTake,
  listPausedTakes,
  type PausedTakeMarker,
} from './pausedTakes';
import { isPausedTakeForeign } from './pausedTakeOwner';
import { decideRecovery } from './pausedTakeRecovery';

const log = logger.create('pausedTakeLaunchRecovery');

/** Local path of a committed take, or null when no such take exists. */
export type CommittedTakeLookup = (takeId: string) => Promise<string | null>;

const defaultLookupCommittedTake: CommittedTakeLookup = async takeId =>
  (await getRecordingById(takeId))?.localFilePath ?? null;

/**
 * Scan every paused-take marker on app launch (#567).
 *
 * Returns the markers worth prompting for (carrying only surviving segments).
 * Orphaned markers and markers with no surviving segment files are removed along
 * with their files, keeping the #170 cleanup behavior. Another account's takes
 * are skipped before anything is read or removed: that account answers them,
 * or cleans them up, when it launches.
 *
 * A marker carrying a `takeId` whose take is already in the database was
 * interrupted after the commit (#1047): it is cleared without a prompt, and
 * leftover capture / scratch files are removed. One whose take is not
 * committed keeps its segments and `takeId` and is prompted, so the original
 * owner finishes the save under the same id.
 */
export async function collectLaunchRecoveries(
  userId: number | null,
  lookupCommittedTake: CommittedTakeLookup = defaultLookupCommittedTake,
): Promise<PausedTakeMarker[]> {
  const prompts: PausedTakeMarker[] = [];

  for (const marker of listPausedTakes()) {
    if (isPausedTakeForeign(marker, userId)) continue;
    const existing = new Set<string>();
    await Promise.all(
      marker.segments.map(async uri => {
        if (await fileExists(uri)) {
          existing.add(uri);
        }
      }),
    );

    let committedPath: string | null = null;
    if (marker.takeId !== undefined) {
      try {
        committedPath = await lookupCommittedTake(marker.takeId);
      } catch (error) {
        // Unknown is not committed: keep the audio and let the retry (same id,
        // idempotent) settle it.
        log.warn('Failed to check whether paused take was committed', {
          takeId: marker.takeId,
          error,
        });
      }
    }

    const decision = decideRecovery(marker, existing, committedPath !== null);
    if (decision.kind === 'prompt') {
      prompts.push(decision.marker);
      continue;
    }

    clearPausedTake(marker.sessionKey);
    const doomed = marker.segments.filter(uri => uri !== committedPath);
    if (decision.reason === 'committed' && marker.takeId !== undefined) {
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
    log.info('Cleared unrecoverable paused take at launch', {
      sessionKey: marker.sessionKey,
      reason: decision.reason,
    });
  }

  return prompts;
}
