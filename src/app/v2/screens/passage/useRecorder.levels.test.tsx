import { act, renderHook } from '@testing-library/react-native';
import { LIVE_LEVEL_BARS } from '../../../../hooks/useLiveLevels';
import { UNDO_MS } from '../../../../hooks/usePendingDelete';
import type { Ready } from './ready';
import { useRecorder } from './useRecorder';

type Take = {
  id: string;
  takeNumber: number;
  granularity: string;
  isSelected: boolean;
  isCanonical?: boolean;
  recordedByUserId?: number;
  startChapter?: number;
  startVerse?: number;
  endChapter?: number;
  endVerse?: number;
  durationMs: number;
  syncStatus: string;
  createdAt: string;
};

const mockSelectTake = jest.fn(async (_id: string) => true);
const mockSetCanonical = jest.fn(
  async (_id: string, _options?: unknown) => undefined,
);
const mockBlockReplacement = jest.fn(async (_id: string) => false);

const mockSession = {
  state: 'idle',
  captureActive: false,
  takes: [] as Take[],
  allTakes: null as Take[] | null,
  stageLocked: false,
  deleteTake: jest.fn(async (_id: string) => undefined),
  db: 0,
  meter: null as null | (() => number),
};

jest.mock('../../../../hooks/useRecordSession', () => ({
  useRecordSession: () => ({
    verseAudio: {
      get state() {
        return mockSession.state;
      },
      get takes() {
        return mockSession.takes;
      },
      deleteTake: (id: string) => mockSession.deleteTake(id),
      getMetering: () =>
        mockSession.meter ? mockSession.meter() : mockSession.db,
      playingTakeId: null,
      positionMs: 0,
      durationMs: 0,
      stitchPositionMs: 0,
      selectedTake: mockSession.takes.find(t => t.isSelected) ?? null,
      get allTakes() {
        return mockSession.allTakes ?? mockSession.takes;
      },
      canRecordNewTake: true,
      takesLoaded: true,
      pausePlayback: jest.fn(async () => undefined),
      discardCapture: jest.fn(async () => undefined),
      playTake: jest.fn(async () => undefined),
      playStitched: jest.fn(async () => undefined),
      seek: jest.fn(async () => undefined),
      seekStitched: jest.fn(async () => undefined),
      selectTake: (id: string) => mockSelectTake(id),
      setCanonical: (id: string, options?: { overlapChecked?: boolean }) =>
        mockSetCanonical(id, options),
      blockUnsupportedReplacement: (id: string) => mockBlockReplacement(id),
      pause: jest.fn(async () => undefined),
      resume: jest.fn(async () => undefined),
      stop: jest.fn(async () => undefined),
      start: jest.fn(async () => undefined),
    },
    effectiveUnit: 'pericope',
    elapsedMs: 1000,
    setElapsedMs: jest.fn(),
    get captureActive() {
      return mockSession.captureActive;
    },
    syncingMessage: null,
    isTaken: false,
    get stageLocked() {
      return mockSession.stageLocked;
    },
    drafterCaptureBlocked: false,
    captureDisabled: false,
    pericopeUnavailable: false,
    activeRecordingUnit: null,
    ensureMic: jest.fn(async () => true),
    resetCapture: jest.fn(),
    captureBibleTextId: 1,
  }),
}));

jest.mock('../../../../db/queries', () => ({
  chapterHasUnuploadableSelectedTakes: jest.fn(async () => false),
}));

jest.mock('../../../../services/userOrgGrants', () => ({
  hasProjectObserverGrant: () => false,
}));

jest.mock('../../../../utils/myWorkDraftDownload', () => ({
  hasProjectTranslatorGrant: () => false,
}));

const passage = {
  status: 'ready',
  title: null,
  wholeChapter: true,
  reference: 'Jonah 2',
  verses: [
    { chapterNumber: 2, verseNumber: 1, text: 'From inside', recorded: null },
  ],
  downloaded: true,
  recordedStatus: 'none',
  takes: [],
  assignment: {
    id: 1,
    projectId: 1,
    bibleId: 1,
    bookId: 1,
    bookCode: 'JON',
    chapterNumber: 2,
    sourceLanguageCode: 'eng',
    assignedUserId: 7,
    peerCheckerId: null,
    hasConflict: false,
  },
  chapterVerseCount: 1,
  waitingToSend: false,
} as unknown as Ready;

function take(id: string, n: number): Take {
  return {
    id,
    takeNumber: n,
    granularity: 'pericope',
    isSelected: true,
    durationMs: 1000,
    syncStatus: 'pending',
    createdAt: '2026-11-13T00:00:00Z',
  };
}

describe('useRecorder take envelopes', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockSession.state = 'idle';
    mockSession.captureActive = false;
    mockSession.takes = [];
    mockSession.allTakes = null;
    mockSession.stageLocked = false;
    mockSelectTake.mockClear();
    mockSetCanonical.mockClear();
    mockBlockReplacement.mockClear();
    mockSession.db = 0;
    mockSession.meter = null;
    mockSession.deleteTake.mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function renderRecorder() {
    return renderHook(
      (props: { passage: Ready }) =>
        useRecorder({
          passage: props.passage,
          userId: 7,
          unit: 'pericope',
          expanded: true,
          showing: true,
          focused: true,
          downloading: false,
          onReload: jest.fn(),
        }),
      { initialProps: { passage } },
    );
  }

  async function recordAndSave(id: string, n: number) {
    mockSession.state = 'recording';
    mockSession.captureActive = true;
    const { result, rerender } = await renderRecorder();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(() => jest.advanceTimersByTime(300));
    mockSession.state = 'saving';
    mockSession.captureActive = false;
    await rerender({ passage });
    mockSession.state = 'idle';
    mockSession.takes = [take(id, n)];
    await rerender({ passage });
    return { result, rerender };
  }

  it('stores the envelope on the take that was just saved (#904)', async () => {
    const { result } = await recordAndSave('a', 1);
    expect(result.current.footer.take.label).toBe('Passage take 1');
    expect(result.current.footer.take.levels.length).toBeGreaterThan(0);
    expect(result.current.footer.take.levels.every(level => level === 1)).toBe(
      true,
    );
  });

  it('does not give a failed save its wave to a later take (#904)', async () => {
    mockSession.state = 'recording';
    mockSession.captureActive = true;
    const { result, rerender } = await renderRecorder();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(() => jest.advanceTimersByTime(300));
    mockSession.state = 'saving';
    mockSession.captureActive = false;
    await rerender({ passage });
    mockSession.state = 'paused';
    await rerender({ passage });
    mockSession.state = 'idle';
    mockSession.takes = [take('other', 1)];
    await rerender({ passage });

    expect(result.current.footer.take.levels).toEqual([]);
  });

  it('keeps the wave through Undo and drops it when the delete commits (#904)', async () => {
    const { result, rerender } = await recordAndSave('a', 1);
    const saved = result.current.footer.take.levels.slice();

    await act(() => result.current.fan.onDelete?.('a'));
    expect(result.current.footer.take.levels).toEqual(saved);

    await act(() => result.current.footer.take.onUndo?.());
    expect(result.current.footer.take.levels).toEqual(saved);
    expect(mockSession.deleteTake).not.toHaveBeenCalled();

    await act(() => result.current.fan.onDelete?.('a'));
    await act(async () => {
      jest.advanceTimersByTime(UNDO_MS);
    });
    await rerender({ passage });

    expect(mockSession.deleteTake).toHaveBeenCalledWith('a');
    expect(result.current.footer.take.levels).toEqual([]);
  });

  it('keeps the wave when the delete fails (#904)', async () => {
    const { result } = await recordAndSave('a', 1);
    const saved = result.current.footer.take.levels.slice();
    mockSession.deleteTake.mockRejectedValueOnce(new Error('db'));

    await act(() => result.current.fan.onDelete?.('a'));
    await act(async () => {
      jest.advanceTimersByTime(UNDO_MS);
    });

    expect(mockSession.deleteTake).toHaveBeenCalledWith('a');
    expect(result.current.footer.take.levels).toEqual(saved);
  });

  it("keeps a pending delete's wave when its take leaves the list (#904)", async () => {
    const { result, rerender } = await recordAndSave('a', 1);
    const saved = result.current.footer.take.levels.slice();

    await act(() => result.current.fan.onDelete?.('a'));
    mockSession.takes = [take('b', 1)];
    await rerender({ passage });
    mockSession.takes = [take('a', 1)];
    await rerender({ passage });

    expect(result.current.footer.take.levels).toEqual(saved);
    expect(mockSession.deleteTake).not.toHaveBeenCalled();
  });

  it('keeps a wave across a verse take-list change and drops it for a new chapter (#904)', async () => {
    const { result, rerender } = await recordAndSave('a', 1);
    const saved = result.current.footer.take.levels.slice();

    mockSession.takes = [take('b', 1)];
    await rerender({ passage });
    mockSession.takes = [take('a', 1)];
    await rerender({ passage });
    expect(result.current.footer.take.levels).toEqual(saved);

    await rerender({
      passage: {
        ...passage,
        assignment: { ...passage.assignment, id: 99 },
      },
    });
    expect(result.current.footer.take.levels).toEqual([]);
  });

  it('shows the newest samples live and saves the whole take (#904)', async () => {
    let sample = 0;
    mockSession.meter = () => (sample++ === 0 ? 0 : -32);
    mockSession.state = 'recording';
    mockSession.captureActive = true;
    const { result, rerender } = await renderRecorder();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(() => jest.advanceTimersByTime((LIVE_LEVEL_BARS + 10) * 100));

    expect(result.current.footer.take.levels).toHaveLength(LIVE_LEVEL_BARS);
    expect(result.current.footer.take.levels.includes(1)).toBe(false);

    mockSession.state = 'saving';
    mockSession.captureActive = false;
    await rerender({ passage });
    mockSession.state = 'idle';
    mockSession.takes = [take('a', 1)];
    await rerender({ passage });

    expect(Math.max(...result.current.footer.take.levels)).toBe(1);
  });

  it("makes this account's take official from review when someone else's is", async () => {
    const own: Take = {
      ...take('mine', 1),
      isSelected: false,
      isCanonical: false,
      recordedByUserId: 7,
      startChapter: 2,
      startVerse: 1,
      endChapter: 2,
      endVerse: 1,
    };
    const theirs: Take = {
      ...take('theirs', 1),
      isCanonical: true,
      recordedByUserId: 9,
      startChapter: 2,
      startVerse: 1,
      endChapter: 2,
      endVerse: 1,
    };
    mockSession.takes = [own];
    mockSession.allTakes = [own, theirs];
    const { result } = await renderRecorder();
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.footer.take.onToggleOfficial).toBeUndefined();
    await act(async () => {
      await result.current.makeOfficial?.('theirs');
    });
    expect(mockSetCanonical).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.makeOfficial?.('mine');
    });
    expect(mockSelectTake).toHaveBeenCalledWith('mine');
    expect(mockSetCanonical).toHaveBeenCalledWith('mine', {
      overlapChecked: true,
    });
  });

  it('keeps the blue mark on the canonical take after a newer take is selected (#990)', async () => {
    mockSession.takes = [
      {
        ...take('canon', 2),
        isSelected: false,
        isCanonical: true,
        syncStatus: 'uploaded',
      },
      {
        ...take('newest', 7),
        isSelected: true,
        isCanonical: false,
        syncStatus: 'pending',
      },
    ];
    const { result } = await renderRecorder();
    await act(async () => {
      await Promise.resolve();
    });

    const tiles = result.current.fan.takes;
    expect(tiles.find(t => t.id === 'canon')).toEqual(
      expect.objectContaining({ official: true }),
    );
    expect(tiles.find(t => t.id === 'newest')).toEqual(
      expect.objectContaining({ official: false }),
    );
    expect(mockSelectTake).toHaveBeenCalledWith('canon');
    expect(mockSetCanonical).not.toHaveBeenCalled();
  });

  it('selects the latest take on open when the verse has no canonical take (#990)', async () => {
    mockSession.takes = [
      { ...take('older', 1), isSelected: true, isCanonical: false },
      { ...take('latest', 2), isSelected: false, isCanonical: false },
    ];
    await renderRecorder();
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockSelectTake).toHaveBeenCalledWith('latest');
    expect(mockSetCanonical).not.toHaveBeenCalled();
  });

  it('does not select across verse and passage takes on open (#990)', async () => {
    mockSession.takes = [
      {
        ...take('passage', 3),
        isSelected: false,
        isCanonical: false,
        granularity: 'pericope',
      },
      {
        ...take('verse', 1),
        isSelected: true,
        isCanonical: false,
        granularity: 'verse',
      },
    ];
    await renderRecorder();
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockSelectTake).not.toHaveBeenCalled();
  });

  it('keeps a take recorded in this visit selected until the passage opens again (#990)', async () => {
    mockSession.takes = [
      {
        ...take('canon', 1),
        isSelected: false,
        isCanonical: true,
        syncStatus: 'uploaded',
      },
      {
        ...take('newest', 2),
        isSelected: true,
        isCanonical: false,
        syncStatus: 'pending',
      },
    ];
    const { rerender } = await renderRecorder();
    await act(async () => {
      await Promise.resolve();
    });
    mockSelectTake.mockClear();

    mockSession.state = 'recording';
    mockSession.captureActive = true;
    await rerender({ passage });
    mockSession.state = 'idle';
    mockSession.captureActive = false;
    mockSession.takes = [
      {
        ...take('canon', 1),
        isSelected: false,
        isCanonical: true,
        syncStatus: 'uploaded',
      },
      {
        ...take('newer', 3),
        isSelected: true,
        isCanonical: false,
        syncStatus: 'pending',
      },
    ];
    await rerender({ passage });

    expect(mockSelectTake).not.toHaveBeenCalled();
  });

  it('keeps the card check when no other account has the official take', async () => {
    mockSession.takes = [take('mine', 1)];
    const { result } = await renderRecorder();
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.makeOfficial).toBeUndefined();
    expect(result.current.footer.take.onToggleOfficial).toEqual(
      expect.any(Function),
    );
  });

  it('does not offer make official while the stage is locked', async () => {
    mockSession.stageLocked = true;
    mockSession.takes = [
      {
        ...take('mine', 1),
        recordedByUserId: 7,
        startChapter: 2,
        startVerse: 1,
        endChapter: 2,
        endVerse: 1,
      },
    ];
    mockSession.allTakes = [
      {
        ...take('theirs', 1),
        isCanonical: true,
        recordedByUserId: 9,
        startChapter: 2,
        startVerse: 1,
        endChapter: 2,
        endVerse: 1,
      },
    ];
    const { result } = await renderRecorder();
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.makeOfficial).toBeUndefined();
  });
});
