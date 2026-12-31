import { act, renderHook, waitFor } from '@testing-library/react-native';
import { getPericopeForVerse } from '../db/queries';
import { getProjectPericopeSetId } from '../db/repository';
import type { DraftingUnit } from '../services/draftingUnitPreference';
import type { ChapterAssignmentData } from '../types/db/types';
import { useRecordSession } from './useRecordSession';

const mockVerseAudioArgs = jest.fn();
jest.mock('./useVerseAudio', () => ({
  useVerseAudio: (args: unknown) => {
    mockVerseAudioArgs(args);
    return {
      state: 'idle',
      takes: [],
      recoveredElapsedMs: 0,
      takesLoaded: true,
      errorMessage: null,
      resume: jest.fn(),
      discardCapture: jest.fn(),
    };
  },
}));

jest.mock('./useGlobalSyncStatus', () => ({
  useGlobalSyncStatus: () => false,
}));

jest.mock('./resolveRecordingUnit', () => ({
  resolveRecordingUnit: jest.fn(async () => null),
}));

jest.mock('../db/queries', () => ({
  getBibleTextId: jest.fn(async () => 43),
  getPericopeForVerse: jest.fn(),
}));

jest.mock('../db/repository', () => ({
  getProjectPericopeSetId: jest.fn(),
}));

const mockSetId = getProjectPericopeSetId as jest.Mock;
const mockPericope = getPericopeForVerse as jest.Mock;

const chapter = {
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
} as ChapterAssignmentData;

const pericope = {
  pericopeTitle: 'The Last Supper',
  verses: [22, 23, 24, 25].map(verseNumber => ({
    chapterNumber: 14,
    verseNumber,
  })),
};

async function renderSession(unit: DraftingUnit = 'pericope', verse = 22) {
  return renderHook(
    (props: { unit: DraftingUnit; verse: number }) =>
      useRecordSession({
        chapterData: chapter,
        userId: 7,
        selectedVerse: props.verse,
        versesLength: 72,
        draftingUnit: props.unit,
      }),
    { initialProps: { unit, verse } },
  );
}

describe('useRecordSession pericope resolution', () => {
  beforeEach(() => {
    mockSetId.mockReset();
    mockPericope.mockReset();
    mockSetId.mockResolvedValue(4);
    mockPericope.mockResolvedValue(pericope);
  });

  it("records takes under the chapter's current status (#887)", async () => {
    mockVerseAudioArgs.mockClear();
    const { result } = await renderSession('verse');

    await waitFor(() => expect(result.current.captureBibleTextId).toBe(43));
    expect(mockVerseAudioArgs).toHaveBeenLastCalledWith(
      expect.objectContaining({ bibleTextId: 43, chapterStatus: 'draft' }),
    );
  });

  it('does not read pericopes while drafting verse by verse', async () => {
    const { result } = await renderSession('verse');

    await waitFor(() => expect(result.current.pericopeSetResolved).toBe(true));
    expect(mockSetId).not.toHaveBeenCalled();
    expect(mockPericope).not.toHaveBeenCalled();
    expect(result.current.pericopeUnavailable).toBe(false);
    expect(result.current.effectiveUnit).toBe('verse');
  });

  it('records verse by verse when the project has no pericope set (#588)', async () => {
    mockSetId.mockResolvedValue(null);
    const { result } = await renderSession();

    await waitFor(() => expect(result.current.pericopeUnavailable).toBe(true));
    expect(mockPericope).not.toHaveBeenCalled();
    expect(result.current.effectiveUnit).toBe('verse');
  });

  it('records verse by verse when the set has no row for this verse (#588)', async () => {
    mockPericope.mockResolvedValue(null);
    const { result } = await renderSession();

    await waitFor(() => expect(result.current.pericopeUnavailable).toBe(true));
    expect(mockPericope).toHaveBeenCalledWith(41, 14, 22, 4);
    expect(result.current.effectiveUnit).toBe('verse');
  });

  it('keeps pericope capture when the verse has a pericope', async () => {
    const { result } = await renderSession();

    await waitFor(() => expect(result.current.pericopeUnavailable).toBe(false));
    await waitFor(() =>
      expect(result.current.activePericope).toEqual(pericope),
    );
    expect(result.current.effectiveUnit).toBe('pericope');
  });

  it('ignores a pericope lookup that resolves after leaving pericope mode', async () => {
    let finish: (result: typeof pericope | null) => void = () => undefined;
    mockPericope.mockReturnValue(
      new Promise<typeof pericope | null>(resolve => {
        finish = result => resolve(result);
      }),
    );
    const { result, rerender } = await renderSession();

    await waitFor(() => expect(mockPericope).toHaveBeenCalled());
    await rerender({ unit: 'verse', verse: 22 });
    await act(async () => {
      finish(pericope);
    });

    expect(result.current.activePericope).toBeNull();
    expect(result.current.pericopeUnavailable).toBe(false);
    expect(result.current.effectiveUnit).toBe('verse');
  });

  it('keeps the latest pericope when an older lookup resolves afterwards', async () => {
    const resolvers: Array<(result: typeof pericope | null) => void> = [];
    mockPericope.mockImplementation(
      () =>
        new Promise(resolve => {
          resolvers.push(resolve);
        }),
    );
    const { result, rerender } = await renderSession('pericope', 22);

    await waitFor(() => expect(resolvers).toHaveLength(1));
    await rerender({ unit: 'pericope', verse: 23 });
    await waitFor(() => expect(resolvers).toHaveLength(2));

    const later = {
      ...pericope,
      verses: [{ chapterNumber: 14, verseNumber: 23 }],
    };
    await act(async () => {
      resolvers[1](later);
    });
    await act(async () => {
      resolvers[0](pericope);
    });

    expect(result.current.activePericope).toEqual(later);
    expect(result.current.pericopeUnavailable).toBe(false);
    expect(result.current.effectiveUnit).toBe('pericope');
  });
});
