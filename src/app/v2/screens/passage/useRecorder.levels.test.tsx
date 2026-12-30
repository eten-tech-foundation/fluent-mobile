import { AccessibilityInfo, Alert } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';
import {
  RECORD_MAX_IN_PASSAGE_TAKES,
  RECORD_MAX_IN_PASSAGE_TAKES_READ_ONLY,
  RECORD_MAX_IN_PASSAGE_TAKES_SOME_READ_ONLY,
  RECORD_MAX_TAKES,
  RECORD_MAX_TAKES_READ_ONLY,
  RECORD_MAX_TAKES_SOME_READ_ONLY,
  RECORD_MAX_VERSE_TAKES,
  RECORD_MAX_VERSE_TAKES_READ_ONLY,
  RECORD_MAX_VERSE_TAKES_SOME_READ_ONLY,
  RECORD_MAX_VERSE_TAKES_VERSES_READ_ONLY,
  RECORD_MAX_WITH_PASSAGE_TAKES,
  RECORD_MAX_WITH_PASSAGE_TAKES_OWN_READ_ONLY,
  RECORD_MAX_WITH_PASSAGE_TAKES_READ_ONLY,
  RECORD_MAX_WITH_PASSAGE_TAKES_SOME_READ_ONLY,
  TAKE_DELETE_REFUSED_MESSAGE,
  TAKE_DELETE_REFUSED_TITLE,
} from '../../../../constants/messages';
import { LIVE_LEVEL_BARS } from '../../../../hooks/useLiveLevels';
import { UNDO_MS } from '../../../../hooks/usePendingDelete';
import type { DeleteTakeResult } from '../../../../db/repository';
import type { RecordingUnitCapture } from '../../../../utils/recordingRange';
import type { Ready } from './ready';
import { useRecorder } from './useRecorder';

type Take = {
  id: string;
  bibleTextId?: number;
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
  deleteTake: jest.fn(
    async (_id: string): Promise<DeleteTakeResult | undefined> => 'deleted',
  ),
  canRecordNewTake: true,
  activeRecordingUnit: null as RecordingUnitCapture | null,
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
      get canRecordNewTake() {
        return mockSession.canRecordNewTake;
      },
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
    get activeRecordingUnit() {
      return mockSession.activeRecordingUnit;
    },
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
  readOnlyTakeIds: [],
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
    mockSession.canRecordNewTake = true;
    mockSession.activeRecordingUnit = null;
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

  function renderRecorder(
    unit: 'verse' | 'pericope' = 'pericope',
    initial: Ready = passage,
  ) {
    return renderHook(
      (props: { passage: Ready }) =>
        useRecorder({
          passage: props.passage,
          userId: 7,
          unit,
          expanded: true,
          showing: true,
          focused: true,
          downloading: false,
          onReload: jest.fn(),
        }),
      { initialProps: { passage: initial } },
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

  it.each([
    // useVerseAudio reports a delete that threw itself, and resolves undefined.
    ['fails', undefined, true],
    ["is another account's", 'not-owned', true],
    ['finds the take already gone', 'missing', false],
  ] as const)(
    'raises no alert when the delete %s, and keeps the wave only with the take',
    async (_case, outcome, kept) => {
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      const { result } = await recordAndSave('a', 1);
      const saved = result.current.footer.take.levels.slice();
      expect(saved.length).toBeGreaterThan(0);
      mockSession.deleteTake.mockResolvedValueOnce(outcome);

      await act(() => result.current.fan.onDelete?.('a'));
      await act(async () => {
        jest.advanceTimersByTime(UNDO_MS);
      });

      expect(mockSession.deleteTake).toHaveBeenCalledWith('a');
      expect(alert).not.toHaveBeenCalled();
      expect(result.current.footer.take.levels).toEqual(kept ? saved : []);
      alert.mockRestore();
    },
  );

  it('keeps the wave and says so once when the delete is refused (#887)', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const { result } = await recordAndSave('a', 1);
    const saved = result.current.footer.take.levels.slice();
    mockSession.deleteTake.mockResolvedValueOnce('read-only');

    await act(() => result.current.fan.onDelete?.('a'));
    expect(alert).not.toHaveBeenCalled();
    announce.mockClear();
    await act(async () => {
      jest.advanceTimersByTime(UNDO_MS);
    });

    expect(mockSession.deleteTake).toHaveBeenCalledWith('a');
    expect(alert).toHaveBeenCalledWith(
      TAKE_DELETE_REFUSED_TITLE,
      TAKE_DELETE_REFUSED_MESSAGE,
    );
    // TalkBack reads the alert itself.
    expect(announce).not.toHaveBeenCalled();
    expect(saved.length).toBeGreaterThan(0);
    expect(result.current.footer.take.levels).toEqual(saved);
    alert.mockRestore();
    announce.mockRestore();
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

  describe('read-only takes (#887)', () => {
    async function renderWith(readOnlyTakeIds: string[]) {
      mockSession.takes = [take('a', 1)];
      const rendered = await renderRecorder();
      await rendered.rerender({ passage: { ...passage, readOnlyTakeIds } });
      return rendered;
    }

    it('keeps an earlier-status take but still lets it be made official', async () => {
      const { result } = await renderWith(['a']);
      expect(result.current.fan.takes[0]).toMatchObject({
        id: 'a',
        readOnly: true,
      });

      await act(() => result.current.fan.onDelete?.('a'));
      await act(async () => {
        jest.advanceTimersByTime(UNDO_MS);
      });

      expect(result.current.fan.takes[0]?.deleted).toBe(false);
      expect(mockSession.deleteTake).not.toHaveBeenCalled();
      expect(result.current.footer.take.onToggleOfficial).toEqual(
        expect.any(Function),
      );
    });

    it('deletes and undoes a take that is not read-only', async () => {
      const { result } = await renderWith(['another']);
      expect(result.current.fan.takes[0]?.readOnly).toBe(false);

      await act(() => result.current.fan.onDelete?.('a'));
      expect(result.current.fan.takes[0]?.deleted).toBe(true);
      await act(() => result.current.footer.take.onUndo?.());
      expect(result.current.fan.takes[0]?.deleted).toBe(false);
      expect(mockSession.deleteTake).not.toHaveBeenCalled();

      await act(() => result.current.fan.onDelete?.('a'));
      await act(async () => {
        jest.advanceTimersByTime(UNDO_MS);
      });
      expect(mockSession.deleteTake).toHaveBeenCalledWith('a');
    });
  });

  describe('why Record is off at the take limit (#887)', () => {
    const own = (n: number): Take => ({
      ...take(`own${n}`, n),
      bibleTextId: 1,
      granularity: 'verse',
      startChapter: 2,
      startVerse: 1,
      endChapter: 2,
      endVerse: 1,
    });
    const over = (n: number): Take => ({
      ...own(n),
      id: `over${n}`,
      granularity: 'pericope',
    });
    const five = [1, 2, 3, 4, 5];
    const allOwn = five.map(n => `own${n}`);
    const allOver = five.map(n => `over${n}`);

    async function reason(
      unit: 'verse' | 'pericope',
      takes: Take[],
      readOnlyTakeIds: string[],
    ) {
      mockSession.takes = takes;
      mockSession.canRecordNewTake = false;
      mockSession.activeRecordingUnit =
        unit === 'verse'
          ? null
          : {
              granularity: 'pericope',
              startChapter: 2,
              startVerse: 1,
              endChapter: 2,
              endVerse: 2,
              anchorBibleTextId: 1,
              coveredViews: [
                { bibleTextId: 1, chapterNumber: 2, verseNumber: 1 },
                { bibleTextId: 2, chapterNumber: 2, verseNumber: 2 },
              ],
            };
      const { result } = await renderRecorder(unit, {
        ...passage,
        readOnlyTakeIds,
      });
      await act(async () => {
        await Promise.resolve();
      });
      return result.current.footer.blockedReason;
    }

    it.each([
      ['another verse has', ['elsewhere'], RECORD_MAX_TAKES],
      ['some are', ['over1'], RECORD_MAX_TAKES_SOME_READ_ONLY],
      ['all are', allOver, RECORD_MAX_TAKES_READ_ONLY],
    ])('5 passage takes, when %s read-only', async (_c, readOnly, message) => {
      await expect(reason('pericope', five.map(over), readOnly)).resolves.toBe(
        message,
      );
    });

    it.each([
      ['none are', [], RECORD_MAX_TAKES],
      ['some are', ['own1'], RECORD_MAX_TAKES_SOME_READ_ONLY],
      ['all are', allOwn, RECORD_MAX_TAKES_READ_ONLY],
    ])("5 takes of a verse's own, when %s", async (_c, readOnly, message) => {
      await expect(reason('verse', five.map(own), readOnly)).resolves.toBe(
        message,
      );
    });

    it.each([
      ['none are', [], RECORD_MAX_IN_PASSAGE_TAKES],
      ['some are', ['over1'], RECORD_MAX_IN_PASSAGE_TAKES_SOME_READ_ONLY],
      ['all are', allOver, RECORD_MAX_IN_PASSAGE_TAKES_READ_ONLY],
    ])('a verse in 5 passage takes, when %s', async (_c, readOnly, message) => {
      await expect(reason('verse', five.map(over), readOnly)).resolves.toBe(
        message,
      );
    });

    it.each([
      ['none are', [], RECORD_MAX_WITH_PASSAGE_TAKES],
      ['one own is', ['own1'], RECORD_MAX_WITH_PASSAGE_TAKES_SOME_READ_ONLY],
      [
        'only passage takes can go',
        ['own1', 'own2'],
        RECORD_MAX_WITH_PASSAGE_TAKES_OWN_READ_ONLY,
      ],
      [
        'all are',
        ['own1', 'own2', 'over3', 'over4', 'over5'],
        RECORD_MAX_WITH_PASSAGE_TAKES_READ_ONLY,
      ],
    ])('2 own and 3 passage takes, when %s', async (_c, readOnly, message) => {
      await expect(
        reason('verse', [own(1), own(2), over(3), over(4), over(5)], readOnly),
      ).resolves.toBe(message);
    });

    it.each([
      ['none are', [], RECORD_MAX_VERSE_TAKES],
      ['one on a verse with room is', ['room'], RECORD_MAX_VERSE_TAKES],
      ['some are', ['own1'], RECORD_MAX_VERSE_TAKES_SOME_READ_ONLY],
      [
        'only a passage take can go',
        ['own1', 'own2', 'own3', 'own4'],
        RECORD_MAX_VERSE_TAKES_VERSES_READ_ONLY,
      ],
      [
        'all are',
        ['own1', 'own2', 'own3', 'own4', 'over5'],
        RECORD_MAX_VERSE_TAKES_READ_ONLY,
      ],
    ])('a full verse in a passage, when %s', async (_c, readOnly, message) => {
      const room = { ...own(1), id: 'room', bibleTextId: 2 };
      await expect(
        reason(
          'pericope',
          [own(1), own(2), own(3), own(4), over(5), room],
          readOnly,
        ),
      ).resolves.toBe(message);
    });

    it.each([
      ['only the first is', allOwn],
      ['only the second is', five.map(n => `next${n}`)],
    ])('two full verses in a passage, when %s read-only', async (_c, ids) => {
      const next = five.map(n => ({
        ...own(n),
        id: `next${n}`,
        bibleTextId: 2,
        startVerse: 2,
        endVerse: 2,
      }));
      // Room on one verse isn't enough: the other still has none.
      await expect(
        reason('pericope', [...five.map(own), ...next], ids),
      ).resolves.toBe(RECORD_MAX_VERSE_TAKES_READ_ONLY);
    });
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
