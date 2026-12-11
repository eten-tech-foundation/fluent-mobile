import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  hashKey,
  isCancelledError,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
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
import { retainPassageSyncInvalidation } from './passageQuerySync';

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
  useLayoutEffect(() => {
    queryKeyRef.current = queryKey;
  }, [queryKey]);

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
  const downloadKey = hashKey(queryKey);
  const [downloadStates, setDownloadStates] = useState<
    ReadonlyMap<string, Exclude<PassageDownload, 'idle'>>
  >(() => new Map());
  const activeDownloads = useRef(new Set<string>());
  const downloadState = downloadStates.get(downloadKey) ?? 'idle';
  const publishDownloadState = useCallback(
    (key: string, state: PassageDownload) => {
      setDownloadStates(previous => {
        const next = new Map(previous);
        if (state === 'idle') next.delete(key);
        else next.set(key, state);
        return next;
      });
    },
    [],
  );
  const sawFocus = useRef(false);

  // One sync-completion invalidation per QueryClient, not per mounted Passage.
  useEffect(() => retainPassageSyncInvalidation(queryClient), [queryClient]);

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
    if (!assignment || activeDownloads.current.has(downloadKey)) return;
    // A switch while it downloads must not write into the new passage.
    const capturedKey = queryKey;
    const { bibleId, bookId, chapterNumber } = assignment;
    const requested =
      passage.status === 'ready'
        ? Array.from(new Set(passage.verses.map(verse => verse.chapterNumber)))
        : [chapterNumber];
    const chapters = requested.length > 0 ? requested : [chapterNumber];
    activeDownloads.current.add(downloadKey);
    publishDownloadState(downloadKey, 'downloading');
    syncBibleTexts(undefined, {
      chapterGroups: new Map([
        [
          bibleId,
          chapters.map(chapter => ({ bookId, chapterNumber: chapter })),
        ],
      ]),
    })
      .then(async () => {
        // Drop pre-transfer reads, then load through the query cache so a
        // later sync invalidation can still supersede this one (retry on
        // CancelledError; wait for fetchStatus idle before publishing).
        await queryClient.cancelQueries({
          queryKey: capturedKey,
          exact: true,
        });
        const readAfterTransfer = () =>
          queryClient.fetchQuery({
            queryKey: capturedKey,
            networkMode: 'always',
            retry: false,
            queryFn: () =>
              loadPassageQuery({
                chapterAssignmentId,
                anchorVerse,
                projectUnitId,
                draftingUnit,
                ownerUserId: accountId,
              }),
          });
        let next: PassageLoaded;
        for (;;) {
          try {
            next = await readAfterTransfer();
            break;
          } catch (error) {
            if (isCancelledError(error)) continue;
            log.warn('Passage post-download read failed', { error });
            publishDownloadState(downloadKey, 'idle');
            return;
          }
        }
        if (
          queryClient.getQueryState(capturedKey)?.fetchStatus === 'fetching'
        ) {
          await queryClient.refetchQueries({
            queryKey: capturedKey,
            exact: true,
          });
          const settled = queryClient.getQueryState<PassageLoaded>(capturedKey);
          if (settled?.status === 'error') {
            publishDownloadState(downloadKey, 'idle');
            return;
          }
          if (settled?.data) next = settled.data;
        }
        publishDownloadState(
          downloadKey,
          next.status === 'ready' && next.downloaded ? 'idle' : 'failed',
        );
      })
      .catch(error => {
        log.warn('Passage download failed', { error });
        publishDownloadState(downloadKey, 'failed');
      })
      .finally(() => activeDownloads.current.delete(downloadKey));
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
    downloadKey,
    publishDownloadState,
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
  const autoDownloadedFor = useRef(new Set<string>());
  const needsText =
    passage.status === 'ready' &&
    !passage.downloaded &&
    query.isFetchedAfterMount &&
    !query.isFetching &&
    !query.isError;
  useEffect(() => {
    if (!needsText || !online || downloadState !== 'idle') return;
    if (autoDownloadedFor.current.has(downloadKey)) return;
    autoDownloadedFor.current.add(downloadKey);
    download();
  }, [needsText, online, downloadState, downloadKey, download]);

  return { passage, download, downloadState, reload };
}
