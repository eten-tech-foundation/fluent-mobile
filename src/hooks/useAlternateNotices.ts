import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import {
  dismissAlternateNotices,
  getAlternateNotices,
  type AlternateNotice,
} from '../db/repositories/alternateNoticesRepository';
import { getActiveUserId } from '../services/storage';
import { onUploadSessionEvent } from '../services/syncEvents';
import { logger } from '../utils/logger';

const log = logger.create('useAlternateNotices');

const NO_NOTICES: AlternateNotice[] = [];

/**
 * Home notices for takes the server saved as alternates (S6). Reloads
 * on focus, when `refreshKey` changes, and when an upload session ends, which
 * is when a take is marked. `dismiss` stores the chapter as told, so a notice
 * shows once per upload and not on every sync.
 */
export function useAlternateNotices(refreshKey: number): {
  notices: AlternateNotice[];
  dismiss: (notice: AlternateNotice) => Promise<void>;
} {
  // Rows carry the account they were read for, so a render after an account
  // switch never shows another account's notices.
  const [loaded, setLoaded] = useState<{
    owner: number;
    rows: AlternateNotice[];
  } | null>(null);
  const generationRef = useRef(0);

  const load = useCallback(async () => {
    const generation = ++generationRef.current;
    const userId = Number(getActiveUserId());
    if (!Number.isFinite(userId) || userId <= 0) {
      setLoaded(null);
      return;
    }
    let rows: AlternateNotice[];
    try {
      rows = await getAlternateNotices(userId);
    } catch (error) {
      log.error('Could not read alternate notices', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (
      generation !== generationRef.current ||
      Number(getActiveUserId()) !== userId
    ) {
      return;
    }
    setLoaded({ owner: userId, rows });
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(
    () =>
      onUploadSessionEvent(event => {
        if (event.type === 'complete' || event.type === 'idle') {
          void load();
        }
      }),
    [load],
  );

  const dismiss = useCallback(
    async (notice: AlternateNotice) => {
      const userId = Number(getActiveUserId());
      if (!Number.isFinite(userId) || userId <= 0) return;
      // Hide it at once; the write follows.
      setLoaded(prev =>
        prev && prev.owner === userId
          ? {
              owner: userId,
              rows: prev.rows.filter(
                row => row.chapterAssignmentId !== notice.chapterAssignmentId,
              ),
            }
          : prev,
      );
      try {
        await dismissAlternateNotices(userId, notice.takeIds);
      } catch (error) {
        log.error('Could not dismiss alternate notice', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // Re-read either way: a failed write brings the notice back.
      await load();
    },
    [load],
  );

  const activeUserId = Number(getActiveUserId());
  const notices =
    loaded && loaded.owner === activeUserId ? loaded.rows : NO_NOTICES;
  return { notices, dismiss };
}
