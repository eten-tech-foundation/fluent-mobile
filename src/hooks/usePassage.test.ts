import React from 'react';
import { onlineManager } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { usePassage } from './usePassage';
import { subscribePassageSyncInvalidation } from './passageQuerySync';
import {
  createTestQueryClient,
  QueryClientTestWrapper,
} from '../test/queryClientWrapper';
import {
  getBibleTextId,
  getBibleTexts,
  getChapterAssignmentById,
  getPericopeForVerse,
  getSelectedTakeCoverages,
  hasPendingStageAdvance,
} from '../db/queries';
import { getTakesForVerse } from '../db/recordingsRepository';
import { getProjectPericopeSetId } from '../db/repository';
import { ensureSourceLanguageIso, syncBibleTexts } from '../services/sync';
import { emitSyncComplete } from '../services/syncEvents';
import { holdNextCall } from '../test/holdNextCall';

jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void) => {
    focusEffect = effect;
    require('react').useEffect(effect, [effect]);
  },
}));

jest.mock('../db/queries', () => ({
  getBibleTextId: jest.fn(),
  getBibleTexts: jest.fn(),
  getChapterAssignmentById: jest.fn(),
  getPericopeForVerse: jest.fn(),
  getSelectedTakeCoverages: jest.fn(),
  hasPendingStageAdvance: jest.fn(),
}));

jest.mock('../db/recordingsRepository', () => ({
  getTakesForVerse: jest.fn(),
}));

jest.mock('../db/repository', () => ({
  getProjectPericopeSetId: jest.fn(),
}));

jest.mock('../services/sync', () => ({
  syncBibleTexts: jest.fn(),
  ensureSourceLanguageIso: jest.fn(),
  releaseSourceLanguageIsoEnsure: jest.fn(),
}));

let mockEpoch = 0;
jest.mock('../navigation/AuthSessionProvider', () => ({
  useAuthSession: () => ({ userSwitchEpoch: mockEpoch }),
}));

let mockOwner: number | null = 42;
jest.mock('../utils/parseUserId', () => ({
  parseUserId: () => mockOwner,
}));

let mockOnline = false;
let mockUnit: 'verse' | 'pericope' = 'pericope';
jest.mock('./useDraftingUnit', () => ({
  useDraftingUnit: () => ({ draftingUnit: mockUnit }),
}));

jest.mock('./useConnectivity', () => ({
  useConnectivity: () => ({ isOnline: mockOnline, hasResolved: true }),
}));

let focusEffect: (() => void) | null = null;

const mockAssignment = getChapterAssignmentById as jest.Mock;
const mockSetId = getProjectPericopeSetId as jest.Mock;
const mockPericope = getPericopeForVerse as jest.Mock;
const mockTexts = getBibleTexts as jest.Mock;
const mockCoverages = getSelectedTakeCoverages as jest.Mock;
const mockTextId = getBibleTextId as jest.Mock;
const mockTakes = getTakesForVerse as jest.Mock;
const mockSync = syncBibleTexts as jest.Mock;
const mockPending = hasPendingStageAdvance as jest.Mock;
const mockEnsureIso = ensureSourceLanguageIso as jest.Mock;

const verseTexts = [22, 23, 24, 25].map(n => ({
  bibleId: 1,
  bookId: 41,
  chapterNumber: 14,
  verseNumber: n,
  text: `Verse ${n}`,
}));

function take(overrides: Record<string, unknown>) {
  return {
    id: 'a',
    takeNumber: 1,
    isSelected: false,
    granularity: 'pericope',
    createdAt: '2026-10-20T10:00:00Z',
    startChapter: 14,
    startVerse: 22,
    endChapter: 14,
    endVerse: 25,
    ...overrides,
  };
}

const baseAssignment = {
  id: 5,
  projectId: 9,
  bibleId: 1,
  bookId: 41,
  chapterNumber: 14,
  bookName: 'Mark',
  sourceLanguageCode: 'eng',
  totalVerses: 0,
};

/** A fresh query client per test, shared by the renders inside it. */
let testClient = createTestQueryClient();
function wrapper({ children }: { children: React.ReactNode }) {
  return React.createElement(QueryClientTestWrapper, {
    client: testClient,
    children,
  });
}

describe('usePassage', () => {
  let unsubscribeSync: () => void;

  beforeEach(() => {
    jest.clearAllMocks();
    testClient = createTestQueryClient();
    // The app layout owns this subscription outside the individual screens.
    unsubscribeSync = subscribePassageSyncInvalidation(testClient);
    mockEpoch = 0;
    mockOwner = 42;
    mockUnit = 'pericope';
    mockOnline = false;
    mockEnsureIso.mockResolvedValue(false);
    mockAssignment.mockResolvedValue(baseAssignment);
    mockSetId.mockResolvedValue(7);
    mockPericope.mockResolvedValue({
      pericopeNumber: '2',
      pericopeTitle: 'The Last Supper',
      section: null,
      verses: [22, 23, 24, 25].map(n => ({
        chapterNumber: 14,
        verseNumber: n,
      })),
    });
    mockTexts.mockResolvedValue(verseTexts);
    mockCoverages.mockResolvedValue([
      {
        granularity: 'pericope',
        startChapter: 14,
        startVerse: 22,
        endChapter: 14,
        endVerse: 23,
      },
    ]);
    mockTextId.mockResolvedValue(1022);
    mockPending.mockResolvedValue(false);
    mockTakes.mockResolvedValue([
      take({ id: 'a', takeNumber: 1 }),
      take({ id: 'b', takeNumber: 2, isSelected: true }),
      take({ id: 'v', takeNumber: 3, granularity: 'verse', endVerse: 22 }),
      take({ id: 'x', takeNumber: 4, endVerse: 24 }),
    ]);
  });

  afterEach(() => unsubscribeSync());

  it('loads the passage text, status and its whole-passage takes', async () => {
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.passage).toEqual({
      status: 'ready',
      title: 'The Last Supper',
      wholeChapter: false,
      reference: 'Mark 14:22–25',
      verses: verseTexts.map(v => ({
        chapterNumber: 14,
        verseNumber: v.verseNumber,
        text: v.text,
        recorded: v.verseNumber <= 23 ? 'passage' : null,
      })),
      downloaded: true,
      recordedStatus: 'partial',
      assignment: expect.objectContaining({ id: 5, chapterNumber: 14 }),
      chapterVerseCount: 4,
      waitingToSend: false,
      takes: [
        {
          id: 'a',
          takeNumber: 1,
          selected: false,
          recordedAt: '2026-10-20T10:00:00Z',
        },
        {
          id: 'b',
          takeNumber: 2,
          selected: true,
          recordedAt: '2026-10-20T10:00:00Z',
        },
      ],
    });
    expect(mockPericope).toHaveBeenCalledWith(
      41,
      14,
      22,
      7,
      expect.any(Function),
    );
    expect(mockTakes).toHaveBeenCalledWith(
      1022,
      42,
      { chapterNumber: 14, verseNumber: 22 },
      3,
    );
    expect(mockCoverages).toHaveBeenCalledWith(
      1,
      41,
      3,
      expect.any(Function),
      42,
    );
  });

  it('reads takes and coverage as the signed-out owner when there is none', async () => {
    mockOwner = null;

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(mockTakes).toHaveBeenCalledWith(
      1022,
      null,
      { chapterNumber: 14, verseNumber: 22 },
      3,
    );
    expect(mockCoverages).toHaveBeenCalledWith(
      1,
      41,
      3,
      expect.any(Function),
      null,
    );
  });

  it('is an error, not an empty passage, when getBibleTexts reports failure', async () => {
    mockTexts.mockImplementation(
      async (
        _bibleId: number,
        _bookId: number,
        _chapter: number,
        onError?: () => void,
      ) => {
        onError?.();
        return [];
      },
    );

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('error'));
  });

  it('is an error, not an unscoped passage, when getPericopeForVerse reports failure', async () => {
    mockPericope.mockImplementation(
      async (
        _bookId: number,
        _chapter: number,
        _verse: number,
        _setId: number,
        onError?: () => void,
      ) => {
        onError?.();
        return null;
      },
    );

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('error'));
  });

  it('is an error, not unrecorded, when getSelectedTakeCoverages reports failure', async () => {
    mockCoverages.mockImplementation(
      async (
        _bibleId: number,
        _bookId: number,
        _unit: number,
        onError?: () => void,
      ) => {
        onError?.();
        return [];
      },
    );

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('error'));
  });

  it('is an error, not takeless, when getBibleTextId reports failure', async () => {
    mockTextId.mockImplementation(
      async (
        _bibleId: number,
        _bookId: number,
        _chapter: number,
        _verse: number,
        onError?: () => void,
      ) => {
        onError?.();
        return null;
      },
    );

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('error'));
  });

  it('loads once per sync completion', async () => {
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    const readsBeforeSync = mockAssignment.mock.calls.length;

    await act(() => emitSyncComplete());

    await waitFor(() =>
      expect(mockAssignment).toHaveBeenCalledTimes(readsBeforeSync + 1),
    );
    // A duplicate listener would land a second read just after the first.
    await act(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 20));
    });
    // AC6: one sync completion → one loader call (was also 1 before via
    // React batching of two setEpoch listeners; pilot drops the duplicate
    // listener, measured count stays 1).
    expect(mockAssignment).toHaveBeenCalledTimes(readsBeforeSync + 1);
  });

  it('restarts a pre-sync initial read that saw no text', async () => {
    mockOnline = true;
    mockTexts.mockResolvedValueOnce([]);
    const releaseInitialRead = holdNextCall(mockPending);
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(mockPending).toHaveBeenCalledTimes(1));
    expect(result.current.passage.status).toBe('loading');

    await act(() => emitSyncComplete());
    try {
      await waitFor(() =>
        expect(result.current.passage).toMatchObject({ downloaded: true }),
      );
    } finally {
      await act(() => releaseInitialRead());
    }
    expect(result.current.passage).toMatchObject({ downloaded: true });
    expect(mockSync).not.toHaveBeenCalled();
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'discards an inactive pre-sync read on reopen (cached: %s, other Passage: %s)',
    async (cached, otherPassageMounted) => {
      if (otherPassageMounted) {
        const mounted = await renderHook(() => usePassage(6, 1, 3), {
          wrapper,
        });
        await waitFor(() =>
          expect(mounted.result.current.passage.status).toBe('ready'),
        );
      }
      const renderWatched = () =>
        renderHook(() => usePassage(5, 22, 3), { wrapper });
      const cachedMount = cached ? await renderWatched() : null;
      if (cachedMount) {
        await waitFor(() =>
          expect(cachedMount.result.current.passage.status).toBe('ready'),
        );
      }

      let finishOldRead!: () => void;
      mockTexts.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishOldRead = () => resolve([]);
          }),
      );
      if (cachedMount) await act(() => cachedMount.result.current.reload());
      const mountedBeforeSync = cachedMount ?? (await renderWatched());
      await waitFor(() => expect(finishOldRead).toBeDefined());
      await mountedBeforeSync.unmount();

      mockTexts.mockResolvedValue(
        verseTexts.map(verse => ({ ...verse, text: 'Post-sync text' })),
      );
      await act(() => emitSyncComplete());
      const reopened = await renderHook(() => usePassage(5, 22, 3), {
        wrapper,
      });
      try {
        await waitFor(() =>
          expect(reopened.result.current.passage).toMatchObject({
            downloaded: true,
            verses: expect.arrayContaining([
              expect.objectContaining({ text: 'Post-sync text' }),
            ]),
          }),
        );
      } finally {
        await act(() => finishOldRead());
      }
      expect(reopened.result.current.passage).toMatchObject({
        downloaded: true,
      });
    },
  );

  it('invalidates the passage root once when two Passages share a client', async () => {
    const first = await renderHook(() => usePassage(5, 22, 3), { wrapper });
    const second = await renderHook(() => usePassage(6, 1, 3), { wrapper });
    await waitFor(() =>
      expect(first.result.current.passage.status).toBe('ready'),
    );
    await waitFor(() =>
      expect(second.result.current.passage.status).toBe('ready'),
    );
    const readsBeforeSync = mockAssignment.mock.calls.length;

    await act(() => emitSyncComplete());

    await waitFor(() =>
      expect(mockAssignment.mock.calls.length).toBeGreaterThan(readsBeforeSync),
    );
    await act(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 20));
    });
    // One root invalidation refreshes each active key once — not twice.
    expect(mockAssignment).toHaveBeenCalledTimes(readsBeforeSync + 2);
    await second.unmount();
    await first.unmount();
  });

  it('does not show the previous account as a placeholder after a switch', async () => {
    const { result, rerender } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));

    const releaseAssignment = holdNextCall(mockAssignment);
    mockEpoch = 1;
    await rerender({});

    expect(result.current.passage.status).toBe('loading');
    await act(async () => releaseAssignment());
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
  });

  it('does not show the previous account as a placeholder when the owner changes', async () => {
    const { result, rerender } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));

    const releaseAssignment = holdNextCall(mockAssignment);
    mockOwner = 43;
    await rerender({});

    expect(result.current.passage.status).toBe('loading');
    await act(async () => releaseAssignment());
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(mockTakes).toHaveBeenLastCalledWith(1022, 43, expect.anything(), 3);
  });

  it('retries a failed first read when reload is called', async () => {
    mockAssignment.mockRejectedValueOnce(new Error('db'));
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('error'));

    await act(async () => result.current.reload());

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
  });

  it('is the whole chapter without a pericope set', async () => {
    mockSetId.mockResolvedValue(null);

    const { result } = await renderHook(() => usePassage(5, 1, 3), { wrapper });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.passage).toMatchObject({
      title: null,
      wholeChapter: true,
      reference: 'Mark 14',
      takes: [],
    });
    expect(mockTakes).not.toHaveBeenCalled();
  });

  it('is the whole chapter when recording verse by verse', async () => {
    mockUnit = 'verse';

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(mockSetId).not.toHaveBeenCalled();
    expect(mockPericope).not.toHaveBeenCalled();
    expect(result.current.passage).toMatchObject({
      title: null,
      wholeChapter: true,
      reference: 'Mark 14',
    });
  });

  it("loads in a recovered take's unit rather than the setting's", async () => {
    mockUnit = 'verse';

    const { result } = await renderHook(
      () => usePassage(5, 23, 3, 'pericope'),
      { wrapper },
    );

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(mockPericope).toHaveBeenCalledWith(
      41,
      14,
      23,
      7,
      expect.any(Function),
    );
    expect(result.current.passage).toMatchObject({ wholeChapter: false });
  });

  it('shows loading, not the old passage, while the other unit loads', async () => {
    const { result, rerender } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));

    // The other unit's coverage read stays in flight until released.
    const releaseCoverage = holdNextCall(mockCoverages);
    mockUnit = 'verse';
    await rerender({});

    expect(result.current.passage.status).toBe('loading');
    await act(async () => releaseCoverage());
    await waitFor(() =>
      expect(result.current.passage).toMatchObject({ wholeChapter: true }),
    );
  });

  it('is an error, not missing, when the other unit fails to load', async () => {
    const { result, rerender } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));

    mockAssignment.mockRejectedValueOnce(new Error('db'));
    mockUnit = 'verse';
    await rerender({});

    await waitFor(() => expect(result.current.passage.status).toBe('error'));
  });

  it('counts a one-verse pericope take as a passage take', async () => {
    mockCoverages.mockResolvedValue([
      {
        granularity: 'pericope',
        startChapter: 14,
        startVerse: 24,
        endChapter: 14,
        endVerse: 24,
      },
    ]);

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    const passage = result.current.passage;
    expect(
      passage.status === 'ready' && passage.verses.map(v => v.recorded),
    ).toEqual([null, null, 'passage', null]);
  });

  it('marks a verse recorded on its own apart from one in a passage take', async () => {
    mockCoverages.mockResolvedValue([
      {
        granularity: 'pericope',
        startChapter: 14,
        startVerse: 22,
        endChapter: 14,
        endVerse: 23,
      },
      {
        granularity: 'verse',
        startChapter: 14,
        startVerse: 25,
        endChapter: 14,
        endVerse: 25,
      },
    ]);

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    const passage = result.current.passage;
    expect(
      passage.status === 'ready' && passage.verses.map(v => v.recorded),
    ).toEqual(['passage', 'passage', null, 'verse']);
  });

  it('is missing when the chapter is gone', async () => {
    mockAssignment.mockResolvedValue(null);

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('missing'));
  });

  it('shows Retry when a fresh read fails over cached missing data', async () => {
    mockAssignment.mockResolvedValue(null);
    const first = await renderHook(() => usePassage(5, 22, 3), { wrapper });
    await waitFor(() =>
      expect(first.result.current.passage.status).toBe('missing'),
    );
    await first.unmount();

    mockAssignment.mockRejectedValueOnce(new Error('SQLite read failed'));
    const reopened = await renderHook(() => usePassage(5, 22, 3), { wrapper });
    await waitFor(() =>
      expect(reopened.result.current.passage.status).toBe('error'),
    );

    await act(() => reopened.result.current.reload());
    await waitFor(() =>
      expect(reopened.result.current.passage.status).toBe('missing'),
    );
    expect(mockSync).not.toHaveBeenCalled();
  });

  it("downloads the chapter's text when it isn't on the phone", async () => {
    mockTexts.mockResolvedValueOnce([]);
    mockSync.mockResolvedValue(undefined);

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.passage).toMatchObject({ downloaded: false });

    await act(() => result.current.download());

    await waitFor(() =>
      expect(result.current.passage).toMatchObject({ downloaded: true }),
    );
    expect(mockSync).toHaveBeenCalledWith(undefined, {
      chapterGroups: new Map([[1, [{ bookId: 41, chapterNumber: 14 }]]]),
    });
    expect(result.current.downloadState).toBe('idle');
  });

  it('keeps committed text when an older refetch finishes last', async () => {
    mockTexts.mockResolvedValueOnce([]);
    mockSync.mockResolvedValue(undefined);
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.passage).toMatchObject({ downloaded: false }),
    );

    let release!: () => void;
    mockTexts.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve([]);
        }),
    );
    await act(() => emitSyncComplete());
    await waitFor(() => expect(release).toBeDefined());
    await act(() => result.current.download());
    await waitFor(() =>
      expect(result.current.passage).toMatchObject({ downloaded: true }),
    );

    await act(() => release());
    await waitFor(() => expect(testClient.isFetching()).toBe(0));
    expect(testClient.getQueryCache().getAll()[0]?.state.data).toMatchObject({
      downloaded: true,
    });
    expect(result.current.passage).toMatchObject({ downloaded: true });
    expect(result.current.downloadState).toBe('idle');
  });

  it('does not mark download failed when sync supersedes the post-download read', async () => {
    mockTexts.mockResolvedValueOnce([]);
    let finishTransfer!: () => void;
    mockSync.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishTransfer = resolve;
        }),
    );
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.passage).toMatchObject({ downloaded: false }),
    );

    await act(() => result.current.download());
    expect(result.current.downloadState).toBe('downloading');

    let releasePostDownload!: () => void;
    mockTexts.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releasePostDownload = () => resolve([]);
        }),
    );
    await act(() => finishTransfer());
    await waitFor(() => expect(releasePostDownload).toBeDefined());

    await act(() => emitSyncComplete());
    await act(() => releasePostDownload());
    await waitFor(() => expect(result.current.downloadState).toBe('idle'));
    expect(result.current.passage).toMatchObject({ downloaded: true });
  });

  it('retries an inactive post-download read cancelled by sync without marking download failed', async () => {
    mockTexts.mockResolvedValueOnce([]);
    let finishTransfer!: () => void;
    mockSync.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishTransfer = resolve;
        }),
    );
    const first = await renderHook(() => usePassage(5, 22, 3), { wrapper });
    await waitFor(() =>
      expect(first.result.current.passage).toMatchObject({ downloaded: false }),
    );

    await act(() => first.result.current.download());
    expect(first.result.current.downloadState).toBe('downloading');

    let releaseStaleRead!: () => void;
    mockTexts.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseStaleRead = () => resolve([]);
        }),
    );
    await act(() => finishTransfer());
    await waitFor(() => expect(releaseStaleRead).toBeDefined());

    // Leave Passage while the post-download read is in flight, with prior
    // cached data (downloaded: false) still in the query cache.
    await first.unmount();

    try {
      await act(() => emitSyncComplete());
      await waitFor(() => {
        expect(testClient.isFetching()).toBe(0);
        expect(
          testClient.getQueryCache().getAll()[0]?.state.data,
        ).toMatchObject({
          downloaded: true,
        });
      });
    } finally {
      await act(() => releaseStaleRead());
    }

    // Flush the cancelled read's remaining mocked DB awaits so any late
    // completion would have a chance to overwrite the cache.
    await act(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(testClient.isFetching()).toBe(0));
    expect(testClient.getQueryCache().getAll()[0]?.state.data).toMatchObject({
      downloaded: true,
    });

    const reopened = await renderHook(() => usePassage(5, 22, 3), { wrapper });
    expect(reopened.result.current.downloadState).toBe('idle');
    await waitFor(() =>
      expect(reopened.result.current.passage).toMatchObject({
        downloaded: true,
      }),
    );
    expect(reopened.result.current.downloadState).toBe('idle');
  });

  it('marks download failed when the text transfer rejects', async () => {
    mockTexts.mockResolvedValue([]);
    mockSync.mockRejectedValueOnce(new Error('network'));
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    await act(() => result.current.download());
    await waitFor(() => expect(result.current.downloadState).toBe('failed'));
  });

  it('keeps a pending download status separate when the drafting unit changes', async () => {
    mockTexts.mockResolvedValue([]);
    let rejectOld!: (error: Error) => void;
    let finishNew!: () => void;
    mockSync
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectOld = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finishNew = resolve;
          }),
      );
    const { result, rerender } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    await act(() => result.current.download());
    expect(result.current.downloadState).toBe('downloading');

    mockUnit = 'verse';
    await rerender({});
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.downloadState).toBe('idle');
    await act(() => result.current.download());
    expect(finishNew).toBeDefined();

    await act(() => rejectOld(new Error('older download failed')));
    expect(result.current.downloadState).toBe('downloading');
    mockTexts.mockResolvedValue(verseTexts);
    await act(() => finishNew());
    await waitFor(() => expect(result.current.downloadState).toBe('idle'));
  });

  it('does not inherit a prior download status after an account switch', async () => {
    mockTexts.mockResolvedValue([]);
    let rejectOld!: (error: Error) => void;
    mockSync.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectOld = reject;
        }),
    );
    const { result, rerender } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    await act(() => result.current.download());
    expect(result.current.downloadState).toBe('downloading');

    mockOwner = 99;
    mockEpoch = 1;
    mockTexts.mockResolvedValue(verseTexts);
    await rerender({});
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.downloadState).toBe('idle');

    await act(() => rejectOld(new Error('prior account download failed')));
    expect(result.current.downloadState).toBe('idle');
  });

  it('retries a post-sync SQLite read via the download button while offline', async () => {
    mockTexts.mockResolvedValueOnce([]);
    mockSync.mockResolvedValue(undefined);
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.passage).toMatchObject({ downloaded: false }),
    );

    mockAssignment.mockRejectedValueOnce(new Error('SQLite read failed'));
    await act(() => result.current.download());
    await waitFor(() => expect(result.current.downloadState).toBe('idle'));
    expect(mockSync).toHaveBeenCalledTimes(1);

    mockAssignment.mockResolvedValue(baseAssignment);
    mockTexts.mockResolvedValue(verseTexts);
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    try {
      await act(() => result.current.download());
      await waitFor(() =>
        expect(result.current.passage).toMatchObject({ downloaded: true }),
      );
    } finally {
      onlineManager.setOnline(wasOnline);
    }
    expect(mockSync).toHaveBeenCalledTimes(1);
  });

  it('shows cached content but checks SQLite before auto-downloading on reopen', async () => {
    mockTexts.mockResolvedValueOnce([]);
    const first = await renderHook(() => usePassage(5, 22, 3), { wrapper });
    await waitFor(() =>
      expect(first.result.current.passage).toMatchObject({ downloaded: false }),
    );
    await first.unmount();

    const releaseRead = holdNextCall(mockAssignment);
    mockOnline = true;
    const reopened = await renderHook(() => usePassage(5, 22, 3), { wrapper });
    expect(reopened.result.current.passage).toMatchObject({
      downloaded: false,
    });
    expect(mockSync).not.toHaveBeenCalled();
    await act(() => releaseRead());
    await waitFor(() =>
      expect(reopened.result.current.passage).toMatchObject({
        downloaded: true,
      }),
    );
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('shares a pending text download across overlapping Passage mounts', async () => {
    mockOnline = true;
    mockTexts.mockResolvedValue([]);
    mockSync.mockResolvedValue(undefined);
    const finishTransfer = holdNextCall(mockSync);
    const first = await renderHook(() => usePassage(5, 22, 3), { wrapper });
    await waitFor(() =>
      expect(first.result.current.downloadState).toBe('downloading'),
    );

    const second = await renderHook(() => usePassage(5, 22, 3), { wrapper });
    expect(second.result.current.downloadState).toBe('downloading');
    await first.unmount();
    await second.unmount();

    const reopened = await renderHook(() => usePassage(5, 22, 3), { wrapper });
    expect(reopened.result.current.downloadState).toBe('downloading');
    await act(() => reopened.result.current.download());
    expect(mockSync).toHaveBeenCalledTimes(1);

    mockTexts.mockResolvedValue(verseTexts);
    await act(() => finishTransfer());
    await waitFor(() => {
      expect(reopened.result.current.downloadState).toBe('idle');
      expect(reopened.result.current.passage).toMatchObject({
        downloaded: true,
      });
    });
    expect(mockSync).toHaveBeenCalledTimes(1);
  });

  it('reads SQLite even when TanStack Query is offline', async () => {
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    try {
      const { result } = await renderHook(() => usePassage(5, 22, 3), {
        wrapper,
      });
      await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    } finally {
      onlineManager.setOnline(wasOnline);
    }
  });

  it('exposes the first failure without retrying even with a retrying client', async () => {
    const defaults = testClient.getDefaultOptions();
    testClient.setDefaultOptions({
      ...defaults,
      queries: { ...defaults.queries, retry: 1, retryDelay: 0 },
    });
    mockAssignment.mockRejectedValueOnce(new Error('SQLite read failed'));
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('error'));
    expect(mockAssignment).toHaveBeenCalledTimes(1);
  });

  it('downloads the missing text once on open when online, like Legacy drafting', async () => {
    mockOnline = true;
    mockTexts.mockResolvedValueOnce([]);
    mockSync.mockResolvedValue(undefined);

    const { result, rerender } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() =>
      expect(result.current.passage).toMatchObject({ downloaded: true }),
    );
    expect(mockSync).toHaveBeenCalledTimes(1);
    const readsBeforeFocus = mockAssignment.mock.calls.length;
    await rerender({});
    await act(() => focusEffect?.());
    await waitFor(() =>
      expect(mockAssignment).toHaveBeenCalledTimes(readsBeforeFocus + 1),
    );
    expect(mockSync).toHaveBeenCalledTimes(1);
  });

  it("doesn't download on open while offline", async () => {
    mockTexts.mockResolvedValue([]);

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() =>
      expect(result.current.passage).toMatchObject({ downloaded: false }),
    );
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('downloads only once when the text still is missing after', async () => {
    mockOnline = true;
    mockTexts.mockResolvedValue([]);
    mockSync.mockResolvedValue(undefined);

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.downloadState).toBe('failed'));
    expect(mockSync).toHaveBeenCalledTimes(1);
  });

  it('repairs a missing source-language code, then reloads', async () => {
    mockOnline = true;
    mockAssignment.mockResolvedValue({
      id: 5,
      projectId: 9,
      bibleId: 1,
      bookId: 41,
      chapterNumber: 14,
      bookName: 'Mark',
      sourceLanguageCode: '',
    });
    mockEnsureIso.mockResolvedValueOnce(true);

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    await waitFor(() =>
      expect(mockEnsureIso).toHaveBeenCalledWith(9, expect.any(Function)),
    );
    await waitFor(() => expect(mockAssignment).toHaveBeenCalledTimes(2));
  });

  it('waits to repair the code until online', async () => {
    mockAssignment.mockResolvedValue({
      id: 5,
      projectId: 9,
      bibleId: 1,
      bookId: 41,
      chapterNumber: 14,
      bookName: 'Mark',
      sourceLanguageCode: '',
    });

    const { result, rerender } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(mockEnsureIso).not.toHaveBeenCalled();

    mockOnline = true;
    await rerender({});
    await waitFor(() =>
      expect(mockEnsureIso).toHaveBeenCalledWith(9, expect.any(Function)),
    );
  });

  it("doesn't repair the code when it's there", async () => {
    mockOnline = true;
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(mockEnsureIso).not.toHaveBeenCalled();
  });

  it('is not downloaded while a pericope verse has no text', async () => {
    mockTexts.mockResolvedValue(
      verseTexts.map(v => (v.verseNumber === 25 ? { ...v, text: '' } : v)),
    );

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.passage).toMatchObject({ downloaded: false });
  });

  it("is downloaded on its text when the chapter's count is unknown", async () => {
    mockSetId.mockResolvedValue(null);
    mockAssignment.mockResolvedValue({
      ...baseAssignment,
      totalVerses: 0,
    });

    const { result } = await renderHook(() => usePassage(5, 1, 3), { wrapper });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.passage).toMatchObject({ downloaded: true });
  });

  it('is not downloaded without text when the count is unknown', async () => {
    mockSetId.mockResolvedValue(null);
    mockAssignment.mockResolvedValue({
      ...baseAssignment,
      totalVerses: 0,
    });
    mockTexts.mockResolvedValue([]);

    const { result } = await renderHook(() => usePassage(5, 1, 3), { wrapper });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.passage).toMatchObject({ downloaded: false });
  });

  it('is downloaded when every verse the chapter contains has text', async () => {
    mockSetId.mockResolvedValue(null);
    mockAssignment.mockResolvedValue({
      ...baseAssignment,
      totalVerses: verseTexts.length,
    });

    const { result } = await renderHook(() => usePassage(5, 1, 3), { wrapper });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.passage).toMatchObject({ downloaded: true });
  });

  it('is not downloaded while the chapter has more verses than text', async () => {
    mockSetId.mockResolvedValue(null);
    mockAssignment.mockResolvedValue({
      ...baseAssignment,
      totalVerses: verseTexts.length + 1,
    });

    const { result } = await renderHook(() => usePassage(5, 1, 3), { wrapper });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.passage).toMatchObject({ downloaded: false });
  });

  it("judges a pericope on its own verses, not the chapter's count", async () => {
    mockAssignment.mockResolvedValue({ ...baseAssignment, totalVerses: 99 });

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    expect(result.current.passage).toMatchObject({ downloaded: true });
  });

  it('downloads every chapter the passage spans', async () => {
    mockPericope.mockResolvedValue({
      pericopeNumber: '2',
      pericopeTitle: 'Across',
      section: null,
      verses: [
        { chapterNumber: 14, verseNumber: 25 },
        { chapterNumber: 15, verseNumber: 1 },
      ],
    });
    mockTexts.mockResolvedValue([]);
    mockSync.mockResolvedValue(undefined);

    const { result } = await renderHook(() => usePassage(5, 25, 3), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.passage).toMatchObject({ downloaded: false }),
    );

    await act(() => result.current.download());

    await waitFor(() => expect(mockSync).toHaveBeenCalled());
    expect(mockSync).toHaveBeenCalledWith(undefined, {
      chapterGroups: new Map([
        [
          1,
          [
            { bookId: 41, chapterNumber: 14 },
            { bookId: 41, chapterNumber: 15 },
          ],
        ],
      ]),
    });
  });

  it('shows waiting to send while a stage advance is queued', async () => {
    mockPending.mockResolvedValue(true);

    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });

    await waitFor(() =>
      expect(result.current.passage).toMatchObject({ waitingToSend: true }),
    );
  });

  it('reloads after a sync and keeps the passage when the reload fails', async () => {
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));

    mockAssignment.mockRejectedValueOnce(new Error('offline'));
    await act(() => emitSyncComplete());

    await waitFor(() => expect(mockAssignment).toHaveBeenCalledTimes(2));
    expect(result.current.passage.status).toBe('ready');
  });

  it('drops the previous passage to an error when a different chapter fails to load', async () => {
    const { result, rerender } = await renderHook(
      ({ id }: { id: number }) => usePassage(id, 22, 3),
      { initialProps: { id: 5 }, wrapper },
    );
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));

    mockAssignment.mockRejectedValueOnce(new Error('gone'));
    await rerender({ id: 6 });

    await waitFor(() => expect(result.current.passage.status).toBe('error'));
  });

  describe('turning to another pericope', () => {
    type Args = {
      id: number;
      anchor: number;
      projectUnit: number;
      unit: 'verse' | 'pericope';
    };
    const start: Args = { id: 5, anchor: 22, projectUnit: 3, unit: 'pericope' };

    async function renderReady() {
      const view = await renderHook(
        ({ id, anchor, projectUnit, unit }: Args) =>
          usePassage(id, anchor, projectUnit, unit),
        { initialProps: start, wrapper },
      );
      await waitFor(() =>
        expect(view.result.current.passage.status).toBe('ready'),
      );
      return view;
    }

    it('keeps the last ready passage until the new one loads', async () => {
      const { result, rerender } = await renderReady();
      const held = result.current.passage;

      const release = holdNextCall(mockAssignment);
      mockPericope.mockResolvedValue({
        pericopeNumber: '3',
        pericopeTitle: 'Gethsemane',
        section: null,
        verses: [{ chapterNumber: 14, verseNumber: 32 }],
      });
      await rerender({ ...start, anchor: 32 });
      expect(result.current.passage).toBe(held);

      await act(async () => release());
      await waitFor(() =>
        expect(result.current.passage).toMatchObject({ title: 'Gethsemane' }),
      );
    });

    // The second turn starts while a passage is already held, where
    // react-query would reuse it if the placeholder function were stable.
    it.each<[string, Partial<Args>, () => void]>([
      ['chapter', { id: 6 }, () => undefined],
      ['project unit', { projectUnit: 4 }, () => undefined],
      ['drafting unit', { unit: 'verse' }, () => undefined],
      ['account', {}, () => (mockOwner = 43)],
      ['account session', {}, () => (mockEpoch = 1)],
    ])('drops a held passage for another %s', async (_name, next, change) => {
      const { result, rerender } = await renderReady();
      const releaseAnchor = holdNextCall(mockAssignment);
      await rerender({ ...start, anchor: 32 });
      expect(result.current.passage.status).toBe('ready');

      const releaseNext = holdNextCall(mockAssignment);
      change();
      await rerender({ ...start, anchor: 32, ...next });
      expect(result.current.passage.status).toBe('loading');

      await act(async () => {
        releaseAnchor();
        releaseNext();
      });
      await waitFor(() => expect(result.current.passage.status).toBe('ready'));
    });

    it('shows an error when the new passage fails to load', async () => {
      const { result, rerender } = await renderReady();
      mockAssignment.mockRejectedValueOnce(new Error('db'));
      await rerender({ ...start, anchor: 32 });
      await waitFor(() => expect(result.current.passage.status).toBe('error'));
    });

    it('shows missing when the chapter is gone', async () => {
      const { result, rerender } = await renderReady();
      mockAssignment.mockResolvedValue(null);
      await rerender({ ...start, anchor: 32 });
      await waitFor(() =>
        expect(result.current.passage.status).toBe('missing'),
      );
    });

    it("doesn't download from a held passage's verses", async () => {
      mockTexts.mockResolvedValue([]);
      const { result, rerender } = await renderReady();
      const release = holdNextCall(mockAssignment);
      await rerender({ ...start, anchor: 32 });
      expect(result.current.passage).toMatchObject({ downloaded: false });

      await act(() => result.current.download());
      expect(mockSync).not.toHaveBeenCalled();
      await act(async () => release());
    });
  });

  it('reloads when the screen is focused again', async () => {
    const { result } = await renderHook(() => usePassage(5, 22, 3), {
      wrapper,
    });
    await waitFor(() => expect(result.current.passage.status).toBe('ready'));

    await act(() => focusEffect?.());

    await waitFor(() => expect(mockAssignment).toHaveBeenCalledTimes(2));
  });
});
