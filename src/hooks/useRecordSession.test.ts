import { act, renderHook, waitFor } from '@testing-library/react-native';
import { getPericopeForVerse } from '../db/queries';
import { getProjectPericopeSetId } from '../db/repository';
import type { DraftingUnit } from '../services/draftingUnitPreference';
import type { CaptureControls } from '../types/captureControls';
import type { ChapterAssignmentData } from '../types/db/types';
import { useRecordSession } from './useRecordSession';
import type { VerseAudioState } from './verseAudioReducer';

let mockAudioState: VerseAudioState = 'idle';
let mockResumePending = false;

jest.mock('./useVerseAudio', () => ({
  useVerseAudio: () => ({
    state: mockAudioState,
    takes: [],
    recoveredElapsedMs: 0,
    takesLoaded: true,
    errorMessage: null,
    resume: jest.fn(),
    discardCapture: jest.fn(),
    isResumePending: () => mockResumePending,
  }),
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

describe('useRecordSession capture controls', () => {
  beforeEach(() => {
    mockAudioState = 'idle';
    mockResumePending = false;
  });
  afterAll(() => {
    mockAudioState = 'idle';
    mockResumePending = false;
  });

  async function renderControls(state: VerseAudioState) {
    mockAudioState = state;
    const onRegister = jest.fn<void, [CaptureControls | null]>();
    const { rerender } = await renderHook(() =>
      useRecordSession({
        chapterData: chapter,
        userId: 7,
        selectedVerse: 22,
        versesLength: 72,
        draftingUnit: 'verse',
        onRegisterCaptureControls: onRegister,
      }),
    );
    return {
      latest: () => onRegister.mock.calls.at(-1)?.[0] ?? null,
      moveTo: async (next: VerseAudioState) => {
        mockAudioState = next;
        await rerender(undefined);
      },
    };
  }

  function required(controls: CaptureControls | null) {
    if (!controls) throw new Error('capture controls were not registered');
    return controls;
  }

  async function registeredControls(state: VerseAudioState) {
    return required((await renderControls(state)).latest());
  }

  it('reads live while recording', async () => {
    const controls = await registeredControls('recording');

    expect(controls.isLive()).toBe(true);
  });

  it('reads live on a paused take only while its Resume is pending (#884)', async () => {
    const controls = await registeredControls('paused');
    expect(controls.isLive()).toBe(false);

    // The state still reads paused until native resume settles, and nothing
    // re-renders in between.
    mockResumePending = true;
    expect(controls.isLive()).toBe(true);

    mockResumePending = false;
    expect(controls.isLive()).toBe(false);
  });

  it('reads live once a session that mounted idle starts recording', async () => {
    const session = await renderControls('idle');
    expect(session.latest()).toBeNull();

    await session.moveTo('recording');

    expect(required(session.latest()).isLive()).toBe(true);
  });

  it('follows a recording into a paused take and its pending Resume (#884)', async () => {
    const session = await renderControls('recording');
    const controls = required(session.latest());
    expect(controls.isLive()).toBe(true);

    // The parent keeps the controls it was handed when recording started.
    await session.moveTo('paused');
    expect(session.latest()).toBe(controls);
    expect(controls.isLive()).toBe(false);

    mockResumePending = true;
    expect(controls.isLive()).toBe(true);
  });
});
