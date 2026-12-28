import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import {
  hashKey,
  isCancelledError,
  partialMatchKey,
  useQuery,
  useQueryClient,
  type QueryClient,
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

export type { PassageTake, PassageVerse } from './loadPassageQuery';

const log = logger.create('usePassage');

export type Passage =
  | { status: 'loading' }
  /** A read failed and there is no ready passage to keep on screen. */
  | { status: 'error' }
  | PassageMissing
  | PassageReady;

export type PassageDownload = 'idle' | 'downloading' | 'failed';

const LOADING: Passage = { status: 'loading' };
const ERROR: Passage = { status: 'error' };

type DownloadEntry = {
  state: PassageDownload;
  listeners: Set<() => void>;
};

// A text transfer outlives its screen. Use the query client and full Passage
// key so reopening can join it, without coupling accounts or drafting units.
const downloadsByClient = new WeakMap<
  QueryClient,
  Map<string, DownloadEntry>
>();

function downloadsForClient(client: QueryClient) {
  let downloads = downloadsByClient.get(client);
  if (!downloads) {
    downloads = new Map();
    downloadsByClient.set(client, downloads);
  }
  return downloads;
}

function getDownloadEntry(downloads: Map<string, DownloadEntry>, key: string) {
  let entry = downloads.get(key);
  if (!entry) {
    entry = { state: 'idle', listeners: new Set() };
    downloads.set(key, entry);
  }
  return entry;
}

function releaseDownloadEntry(
  downloads: Map<string, DownloadEntry>,
  key: string,
  entry: DownloadEntry,
) {
  if (!entry.listeners.size && entry.state !== 'downloading') {
    downloads.delete(key);
  }
}

function usePassageDownload(client: QueryClient, key: string) {
  const downloads = useMemo(() => downloadsForClient(client), [client]);
  const getState = useCallback(
    () => downloads.get(key)?.state ?? 'idle',
    [downloads, key],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      const entry = getDownloadEntry(downloads, key);
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
        releaseDownloadEntry(downloads, key, entry);
      };
    },
    [downloads, key],
  );
  const setState = useCallback(
    (state: PassageDownload) => {
      const entry = getDownloadEntry(downloads, key);
      entry.state = state;
      entry.listeners.forEach(listener => listener());
      releaseDownloadEntry(downloads, key, entry);
    },
    [downloads, key],
  );

  return [
    useSyncExternalStore(subscribe, getState),
    getState,
    setState,
  ] as const;
}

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
  /** `passage` is the last pericope, held while the requested one loads. */
  turning: boolean;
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
    // Turning to another pericope keeps the last ready passage while the new
    // one loads, so the open player stays mounted (#884). Only the anchor may
    // differ: another account, chapter, project unit or drafting unit loads
    // from nothing. Keep this inline: react-query reuses the last placeholder
    // without asking again while the function's identity is stable, which
    // would carry it into another chapter.
    placeholderData: (previous, previousQuery) =>
      previous?.status === 'ready' &&
      previousQuery !== undefined &&
      partialMatchKey(previousQuery.queryKey, queryKey.slice(0, -1))
        ? previous
        : undefined,
  });
  const { data, isPlaceholderData } = query;
  // A refetch that fails keeps the passage it had, so a recording in progress
  // isn't unmounted by a transient read error.
  let passage: Passage = LOADING;
  if (data?.status === 'ready') {
    passage = data;
  } else if (query.isError) {
    passage = ERROR;
  } else if (data?.status === 'missing') {
    passage = data;
  }
  const assignment = data?.status === 'ready' ? data.assignment : null;
  const downloadKey = hashKey(queryKey);
  const [downloadState, getDownloadState, publishDownloadState] =
    usePassageDownload(queryClient, downloadKey);
  const sawFocus = useRef(false);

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
    // A held passage's verses aren't the ones this key would download.
    if (isPlaceholderData) return;
    if (!assignment || getDownloadState() === 'downloading') return;
    // Check the current cache, not the render snapshot: another observer's
    // transfer may have just completed while this button is still visible.
    const capturedKey = queryKey;
    const current = queryClient.getQueryState<PassageLoaded>(capturedKey);
    if (current?.data?.status === 'ready' && current.data.downloaded) return;
    // A failed SQLite read may hide text that the transfer already committed.
    // Retry that read without requiring a network connection.
    if (current?.status === 'error') {
      void queryClient.invalidateQueries({
        queryKey: capturedKey,
        exact: true,
      });
      return;
    }
    const { bibleId, bookId, chapterNumber } = assignment;
    const requested =
      passage.status === 'ready'
        ? Array.from(new Set(passage.verses.map(verse => verse.chapterNumber)))
        : [chapterNumber];
    const chapters = requested.length > 0 ? requested : [chapterNumber];
    publishDownloadState('downloading');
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
            publishDownloadState('idle');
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
            publishDownloadState('idle');
            return;
          }
          if (settled?.data) next = settled.data;
        }
        publishDownloadState(
          next.status === 'ready' && next.downloaded ? 'idle' : 'failed',
        );
      })
      .catch(error => {
        log.warn('Passage download failed', { error });
        publishDownloadState('failed');
      });
  }, [
    assignment,
    isPlaceholderData,
    passage,
    queryKey,
    queryClient,
    chapterAssignmentId,
    anchorVerse,
    projectUnitId,
    draftingUnit,
    accountId,
    getDownloadState,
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

  return {
    passage,
    turning: isPlaceholderData,
    download,
    downloadState,
    reload,
  };
}
