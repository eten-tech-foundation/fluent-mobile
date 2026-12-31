import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { getPericopeForVerse } from '../db/queries';
import {
  createTestQueryClient,
  QueryClientTestWrapper,
} from '../test/queryClientWrapper';
import type { ChapterAssignmentData } from '../types/db/types';
import { usePassage } from './usePassage';
import { useRecordSession } from './useRecordSession';

/**
 * #884: the real passage query and the real record session across a pericope
 * turn, wired as the player wires them. Only SQLite and the audio are mocked.
 */

jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void) =>
    require('react').useEffect(effect, [effect]),
}));

jest.mock('./useVerseAudio', () => ({
  useVerseAudio: () => ({
    state: 'idle',
    takes: [],
    recoveredElapsedMs: 0,
    takesLoaded: true,
    errorMessage: null,
    resume: jest.fn(),
    discardCapture: jest.fn(),
  }),
}));

let mockSyncComplete: () => void = () => undefined;
jest.mock('./useGlobalSyncStatus', () => ({
  useGlobalSyncStatus: (onComplete: () => void) => {
    mockSyncComplete = onComplete;
    return false;
  },
}));

jest.mock('./resolveRecordingUnit', () => ({
  resolveRecordingUnit: jest.fn(async () => null),
}));

const mockChapter = {
  id: 5,
  projectId: 9,
  projectUnitId: 3,
  bibleId: 4,
  bookId: 41,
  bookName: 'Mark',
  chapterNumber: 14,
  assignedUserId: 7,
  status: 'draft',
  hasConflict: false,
  totalVerses: 72,
  sourceLanguageCode: 'eng',
} as ChapterAssignmentData;

jest.mock('../db/queries', () => ({
  // Verse v of Mark 14 is text 1000 + v.
  getBibleTextId: jest.fn(
    async (_bible: number, _book: number, _chapter: number, verse: number) =>
      1000 + verse,
  ),
  getBibleTexts: jest.fn(async () =>
    [22, 32].map(verseNumber => ({
      chapterNumber: 14,
      verseNumber,
      text: `Verse ${verseNumber}`,
    })),
  ),
  getChapterAssignmentById: jest.fn(async () => mockChapter),
  getPericopeForVerse: jest.fn(),
  getSelectedTakeCoverages: jest.fn(async () => []),
  hasPendingStageAdvance: jest.fn(async () => false),
}));

jest.mock('../db/recordingsRepository', () => ({
  getTakesForVerse: jest.fn(async () => []),
}));

jest.mock('../db/repository', () => ({
  getProjectPericopeSetId: jest.fn(async () => 7),
}));

jest.mock('../services/sync', () => ({
  syncBibleTexts: jest.fn(),
  ensureSourceLanguageIso: jest.fn(async () => false),
  releaseSourceLanguageIsoEnsure: jest.fn(),
}));

jest.mock('../navigation/AuthSessionProvider', () => ({
  useAuthSession: () => ({ userSwitchEpoch: 0 }),
}));

jest.mock('../utils/parseUserId', () => ({ parseUserId: () => 7 }));

jest.mock('./useDraftingUnit', () => ({
  useDraftingUnit: () => ({ draftingUnit: 'pericope' }),
}));

jest.mock('./useConnectivity', () => ({
  useConnectivity: () => ({ isOnline: false, hasResolved: true }),
}));

const mockPericope = getPericopeForVerse as jest.Mock;

const pericope = (verseNumber: number) => ({
  pericopeNumber: String(verseNumber),
  pericopeTitle: `Pericope ${verseNumber}`,
  section: null,
  verses: [{ chapterNumber: 14, verseNumber }],
});

function usePlayer(anchor: number) {
  const { passage, turning } = usePassage(5, anchor, 3, 'pericope');
  const shown = passage.status === 'ready' ? passage : null;
  const session = useRecordSession({
    chapterData: mockChapter,
    userId: 7,
    selectedVerse: shown?.verses[0]?.verseNumber ?? anchor,
    versesLength: shown?.chapterVerseCount ?? 0,
    draftingUnit: 'pericope',
    turning,
  });
  return { title: shown?.title, turning, session };
}

describe('turning between pericopes', () => {
  let finishNext: () => void;

  async function renderOnFirst() {
    const nextLoaded = new Promise<void>(resolve => {
      finishNext = resolve;
    });
    mockPericope.mockImplementation(async (_book, _chapter, verse: number) => {
      if (verse === 32) await nextLoaded;
      return pericope(verse);
    });
    const client = createTestQueryClient();
    const view = await renderHook(
      ({ anchor }: { anchor: number }) => usePlayer(anchor),
      {
        initialProps: { anchor: 22 },
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <QueryClientTestWrapper client={client}>
            {children}
          </QueryClientTestWrapper>
        ),
      },
    );
    await waitFor(() =>
      expect(view.result.current.session.captureBibleTextId).toBe(1022),
    );
    expect(view.result.current.title).toBe('Pericope 22');
    return view;
  }

  it('can record again after turning back before the next one loads', async () => {
    const { result, rerender } = await renderOnFirst();

    await act(() => result.current.session.resetCapture());
    await rerender({ anchor: 32 });
    expect(result.current.title).toBe('Pericope 22');
    expect(result.current.turning).toBe(true);
    expect(result.current.session.recordDisabled).toBe(true);

    await act(() => result.current.session.resetCapture());
    await rerender({ anchor: 22 });
    await waitFor(() =>
      expect(result.current.session.captureBibleTextId).toBe(1022),
    );
    expect(result.current.turning).toBe(false);
    expect(result.current.session.recordDisabled).toBe(false);
    await act(async () => finishNext());
  });

  it("won't record on the held one, even after a sync, then records on the next", async () => {
    const { result, rerender } = await renderOnFirst();

    await rerender({ anchor: 32 });
    expect(result.current.title).toBe('Pericope 22');
    expect(result.current.session.captureBibleTextId).toBeNull();
    await act(async () => mockSyncComplete());
    expect(result.current.session.captureBibleTextId).toBeNull();
    expect(result.current.session.recordDisabled).toBe(true);

    await act(async () => finishNext());
    await waitFor(() =>
      expect(result.current.session.captureBibleTextId).toBe(1032),
    );
    expect(result.current.title).toBe('Pericope 32');
    expect(result.current.session.recordDisabled).toBe(false);
  });
});
