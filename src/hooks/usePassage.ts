import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useFocusEffect } from 'expo-router';
import { getChapterAssignmentById } from '../db/queries';
import { useAuthSession } from '../navigation/AuthSessionProvider';
import type { DraftingUnit } from '../services/draftingUnitPreference';
import { queryKeys } from '../services/queryKeys';
import {
  ensureSourceLanguageIso,
  releaseSourceLanguageIsoEnsure,
  syncBibleTexts,
} from '../services/sync';
import { onSyncComplete } from '../services/syncEvents';
import { logger } from '../utils/logger';
import { parseUserId } from '../utils/parseUserId';
import { useConnectivity } from './useConnectivity';
import { useDraftingUnit } from './useDraftingUnit';
import {
  loadPassageQuery,
  type PassageLoaded,
  type PassageMissing,
  type PassageReady,
} from './loadPassageQuery';

export type { PassageTake, PassageVerse } from './loadPassageQuery';

const log = logger.create('usePassage');

export type Passage =
  | { status: 'loading' }
  /** A read failed and nothing was ever loaded for this passage. */
  | { status: 'error' }
  | PassageMissing
  | PassageReady;

export type PassageDownload = 'idle' | 'downloading' | 'failed';

const LOADING: Passage = { status: 'loading' };
const ERROR: Passage = { status: 'error' };

/**
 * One passage for the Next passage page: its text, how much is recorded and
 * its takes, read from the local DB through react-query (the Passage read
 * pilot, #1049; SQLite stays authoritative), plus a download for its
 * chapter's text when it isn't on the device yet. Without a pericope set, or
 * verse by verse, it's the chapter. `unit` overrides the drafting setting,
 * e.g. for a recovered take saved in the other unit.
 */
export function usePassage(
  chapterAssignmentId: number,
  anchorVerse: number,
  projectUnitId: number,
  unit?: DraftingUnit,
): {
  passage: Passage;
  download: () => void;
  downloadState: PassageDownload;
  reload: () => void;
} {
  const setting = useDraftingUnit().draftingUnit;
  const draftingUnit = unit ?? setting;
  const { userSwitchEpoch } = useAuthSession();
  const queryClient = useQueryClient();
  const accountId = parseUserId();
  // The account and switch epoch are in the key, so another account never
  // sees this one's passage.
  const queryKey = useMemo(
    () =>
      queryKeys.passage.detail({
        accountId,
        userSwitchEpoch,
        chapterAssignmentId,
        projectUnitId,
        anchorVerse,
        draftingUnit,
      }),
    [
      accountId,
      userSwitchEpoch,
      chapterAssignmentId,
      projectUnitId,
      anchorVerse,
      draftingUnit,
    ],
  );
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;

  const query = useQuery<PassageLoaded>({
    queryKey,
    queryFn: () =>
      loadPassageQuery({
        chapterAssignmentId,
        anchorVerse,
        projectUnitId,
        draftingUnit,
        ownerUserId: accountId,
      }),
    networkMode: 'always',
    retry: false,
  });
  const { data } = query;
  // A refetch that fails keeps the passage it had, so a recording in progress
  // isn't unmounted by a transient read error.
  let passage: Passage = LOADING;
  if (data?.status === 'ready' || data?.status === 'missing') {
    passage = data;
  } else if (query.isError) {
    passage = ERROR;
  }
  const assignment = data?.status === 'ready' ? data.assignment : null;
  const [downloadState, setDownloadState] = useState<PassageDownload>('idle');
  const sawFocus = useRef(false);

  // The one sync-completion reload path for every Passage query.
  useEffect(() => {
    return onSyncComplete(() => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.passage.root });
    });
  }, [queryClient]);

  const reload = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeyRef.current });
  }, [queryClient]);

  useFocusEffect(
    useCallback(() => {
      if (!sawFocus.current) {
        sawFocus.current = true;
        return;
      }
      void queryClient.invalidateQueries({ queryKey: queryKeyRef.current });
    }, [queryClient]),
  );

  const download = useCallback(() => {
    if (!assignment || downloadState === 'downloading') return;
    // A switch while it downloads must not write into the new passage.
    const capturedKey = queryKey;
    const { bibleId, bookId, chapterNumber } = assignment;
    const requested =
      passage.status === 'ready'
        ? Array.from(new Set(passage.verses.map(verse => verse.chapterNumber)))
        : [chapterNumber];
    const chapters = requested.length > 0 ? requested : [chapterNumber];
    setDownloadState('downloading');
    syncBibleTexts(undefined, {
      chapterGroups: new Map([
        [
          bibleId,
          chapters.map(chapter => ({ bookId, chapterNumber: chapter })),
        ],
      ]),
    })
      .then(() =>
        loadPassageQuery({
          chapterAssignmentId,
          anchorVerse,
          projectUnitId,
          draftingUnit,
          ownerUserId: accountId,
        }),
      )
      .then(next => {
        queryClient.setQueryData(capturedKey, next);
        setDownloadState(
          next.status === 'ready' && next.downloaded ? 'idle' : 'failed',
        );
      })
      .catch(error => {
        log.warn('Passage download failed', { error });
        setDownloadState('failed');
      });
  }, [
    assignment,
    passage,
    queryKey,
    queryClient,
    chapterAssignmentId,
    anchorVerse,
    projectUnitId,
    draftingUnit,
    accountId,
    downloadState,
  ]);

  const { isOnline, hasResolved } = useConnectivity();
  const online = hasResolved && isOnline;

  // Repair a blank source-language code on open, so Listen can find source
  // audio.
  const projectId = assignment?.projectId ?? null;
  const missingIso =
    assignment !== null && !assignment.sourceLanguageCode?.trim();
  useEffect(() => {
    if (!missingIso || projectId === null || !online) return;
    let cancelled = false;
    void ensureSourceLanguageIso(projectId, async () => {
      try {
        return (await getChapterAssignmentById(chapterAssignmentId))
          ?.sourceLanguageCode;
      } catch (error) {
        log.error('Failed to reread source language', { error });
        return undefined;
      }
    }).then(pulled => {
      if (pulled && !cancelled) reload();
    });
    return () => {
      cancelled = true;
    };
  }, [missingIso, projectId, online, chapterAssignmentId, reload]);

  useEffect(() => {
    return () => {
      if (projectId !== null) releaseSourceLanguageIsoEnsure(projectId);
    };
  }, [projectId]);

  // And fetch the text once when it isn't here, rather than waiting on the
  // Download button, which stays as the retry.
  const autoDownloadedFor = useRef<number | null>(null);
  const needsText = passage.status === 'ready' && !passage.downloaded;
  useEffect(() => {
    if (!needsText || !online || downloadState !== 'idle') return;
    if (autoDownloadedFor.current === chapterAssignmentId) return;
    autoDownloadedFor.current = chapterAssignmentId;
    download();
  }, [needsText, online, downloadState, chapterAssignmentId, download]);

  return { passage, download, downloadState, reload };
}
