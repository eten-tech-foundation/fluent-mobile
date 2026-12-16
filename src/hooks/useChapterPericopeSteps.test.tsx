import { act, renderHook, waitFor } from '@testing-library/react-native';
import { getPericopesForChapter } from '../db/queries';
import { getProjectPericopeSetId } from '../db/repository';
import { useChapterPericopeSteps } from './useChapterPericopeSteps';

jest.mock('../db/queries', () => ({
  getPericopesForChapter: jest.fn(),
}));
jest.mock('../db/repository', () => ({
  getProjectPericopeSetId: jest.fn(),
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
