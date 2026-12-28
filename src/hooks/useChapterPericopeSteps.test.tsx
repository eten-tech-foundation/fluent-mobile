import { act, renderHook, waitFor } from '@testing-library/react-native';
import { getPericopesForChapter } from '../db/queries';
import { getProjectPericopeSetId } from '../db/repository';
import { emitSyncComplete } from '../services/syncEvents';
import { useChapterPericopeSteps } from './useChapterPericopeSteps';

let mockFocus: () => void = () => undefined;
jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void) => {
    mockFocus = effect;
    require('react').useEffect(effect, [effect]);
  },
}));
const mockExecute = jest.fn();
jest.mock('../db/db', () => ({
  getDatabase: () => ({ execute: mockExecute }),
}));
jest.mock('../db/queries', () => ({
  getPericopesForChapter: jest.fn(),
}));
jest.mock('../db/repository', () => ({
  getProjectPericopeSetId: jest.fn(),
}));
jest.mock('../services/storage', () => ({
  getUserIdSync: jest.fn(),
}));

const mockGroups = getPericopesForChapter as jest.MockedFunction<
  typeof getPericopesForChapter
>;
const mockSetId = getProjectPericopeSetId as jest.MockedFunction<
  typeof getProjectPericopeSetId
>;

const base = {
  enabled: true,
  bookId: 41,
  chapterNumber: 14,
  projectId: 9,
  chapterName: 'Mark 14',
  bookName: 'Mark',
  activeAnchor: 22,
  onChange: jest.fn(),
  audioState: 'idle' as const,
  discardCapture: jest.fn(async () => {}),
  isStopPending: () => false,
  resetCapture: jest.fn(),
  stepAfterDelete: (request: () => void) => {
    request();
    return true;
  },
  locked: false,
};

describe('useChapterPericopeSteps', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSetId.mockResolvedValue(3);
    mockGroups.mockResolvedValue([
      {
        pericopeNumber: '1',
        pericopeTitle: 'First',
        section: null,
        verses: [{ chapterNumber: 14, verseNumber: 22 }],
      },
      {
        pericopeNumber: '2',
        pericopeTitle: 'Second',
        section: null,
        verses: [{ chapterNumber: 14, verseNumber: 26 }],
      },
    ]);
  });

  it('exposes ordered units and steps to the next anchor', async () => {
    const onChange = jest.fn();
    const { result } = await renderHook(() =>
      useChapterPericopeSteps({ ...base, onChange }),
    );

    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current?.units).toHaveLength(2);
    expect(result.current?.next).toBe(26);

    await act(() => {
      result.current?.go(26);
    });
    expect(onChange).toHaveBeenCalledWith(26);
  });

  it.each([
    ['a sync', () => emitSyncComplete()],
    ['refocus', () => mockFocus()],
  ])('rebuilds the units after %s, keeping the anchor', async (_, refresh) => {
    const onChange = jest.fn();
    const args = { ...base, activeAnchor: 26, onChange };
    const { result } = await renderHook(() => useChapterPericopeSteps(args));
    await waitFor(() => expect(result.current?.current).toBe(26));
    expect(mockGroups).toHaveBeenCalledTimes(1);

    // The new set puts verse 26 inside a longer pericope.
    mockSetId.mockResolvedValue(4);
    mockGroups.mockResolvedValue([
      {
        pericopeNumber: '1',
        pericopeTitle: 'Longer',
        section: null,
        verses: [22, 26].map(verseNumber => ({
          chapterNumber: 14,
          verseNumber,
        })),
      },
      {
        pericopeNumber: '2',
        pericopeTitle: 'After',
        section: null,
        verses: [{ chapterNumber: 14, verseNumber: 27 }],
      },
    ]);
    await act(async () => refresh());

    await waitFor(() => expect(result.current?.next).toBe(27));
    expect(mockGroups).toHaveBeenLastCalledWith(
      41,
      14,
      4,
      expect.any(Function),
    );
    expect(result.current?.units[0]?.verses).toHaveLength(2);
    expect(result.current?.index).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps the units it has when a refresh fails', async () => {
    const { result } = await renderHook(() => useChapterPericopeSteps(base));
    await waitFor(() => expect(result.current).not.toBeNull());

    mockGroups.mockRejectedValueOnce(new Error('SQLite read failed'));
    await act(async () => emitSyncComplete());

    expect(mockGroups).toHaveBeenCalledTimes(2);
    expect(result.current?.units).toHaveLength(2);
  });

  describe('through the real query', () => {
    const rows = [22, 26].map((verse, i) => ({
      pericope_number: String(i + 1),
      pericope_title: null,
      section: null,
      chapter_number: 14,
      verse_number: verse,
    }));

    beforeEach(() => {
      mockExecute.mockReset();
      mockExecute.mockResolvedValue({ rows });
      const actual =
        jest.requireActual<typeof import('../db/queries')>('../db/queries');
      mockGroups.mockImplementation(actual.getPericopesForChapter);
    });

    it('keeps the units when the refresh read fails', async () => {
      const { result } = await renderHook(() => useChapterPericopeSteps(base));
      await waitFor(() => expect(result.current?.units).toHaveLength(2));

      mockExecute.mockRejectedValueOnce(new Error('SQLite read failed'));
      await act(async () => emitSyncComplete());

      expect(mockExecute).toHaveBeenCalledTimes(2);
      expect(result.current?.units).toHaveLength(2);
      expect(result.current?.next).toBe(26);
    });

    it('clears the units when the chapter really has none', async () => {
      const { result } = await renderHook(() => useChapterPericopeSteps(base));
      await waitFor(() => expect(result.current?.units).toHaveLength(2));

      mockExecute.mockResolvedValueOnce({ rows: [] });
      await act(async () => emitSyncComplete());

      expect(mockExecute).toHaveBeenCalledTimes(2);
      expect(result.current).toBeNull();
    });

    it('drops the old units when another chapter fails to load', async () => {
      const { result, rerender } = await renderHook(
        (props: typeof base) => useChapterPericopeSteps(props),
        { initialProps: base },
      );
      await waitFor(() => expect(result.current?.units).toHaveLength(2));

      mockExecute.mockRejectedValueOnce(new Error('SQLite read failed'));
      await rerender({ ...base, chapterNumber: 15 });

      await waitFor(() => expect(result.current).toBeNull());
      expect(mockExecute).toHaveBeenCalledTimes(2);
    });
  });

  it('stays null when there is only one pericope', async () => {
    mockGroups.mockResolvedValue([
      {
        pericopeNumber: '1',
        pericopeTitle: 'Only',
        section: null,
        verses: [{ chapterNumber: 14, verseNumber: 22 }],
      },
    ]);
    const { result } = await renderHook(() => useChapterPericopeSteps(base));
    await waitFor(() => expect(mockGroups).toHaveBeenCalled());
    expect(result.current).toBeNull();
  });
});
