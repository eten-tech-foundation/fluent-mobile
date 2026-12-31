import React, { useEffect, useState } from 'react';
import { View } from 'react-native';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import type { NativePlaybackSample } from '../../../hooks/playbackStatusGuards';
import { clearStitchedDraftSpots } from '../../../services/stitchedDraftSpots';
import { AudioPlayer, resetAudioMock } from '../../../test/mocks/expo-audio';
import type { Recording } from '../../../types/db/types';
import PassageScreen from './PassageScreen';

/**
 * #1080: a stitched draft left for Book resumes from the same segment and
 * position. Book pops Passage when it was opened from there, which unmounts
 * it, so these run the real recorder, session, take audio and playback engine
 * under a small stack navigator. Only the native player, SQLite and unrelated
 * parts of the page are faked.
 */

// The playback engine waits on real timers around every start.
jest.setTimeout(20000);

interface MockRoute {
  key: string;
  screen: 'book' | 'passage';
  params: Record<string, string>;
}

const MockRouteContext = React.createContext<{
  params: Record<string, string>;
  focused: boolean;
}>({ params: {}, focused: true });

const mockRouter = {
  push: (_href: unknown) => {},
  back: () => {},
};
const mockNavigation = {
  addListener: () => () => {},
  isFocused: () => true,
};

jest.mock('expo-router', () => {
  const { useContext, useEffect: mockUseEffect } = require('react');
  return {
    useRouter: () => mockRouter,
    useNavigation: () => mockNavigation,
    useIsFocused: () => useContext(MockRouteContext).focused,
    useLocalSearchParams: () => useContext(MockRouteContext).params,
    useFocusEffect: (effect: () => void) => mockUseEffect(effect, [effect]),
    usePreventRemove: () => () => {},
  };
});

/** Status listeners by native player, in the order the players were made. */
const mockListeners = new Map<
  AudioPlayer,
  (sample: NativePlaybackSample) => void
>();
jest.mock('expo', () => ({
  ...jest.requireActual('expo'),
  useEventListener: (
    player: AudioPlayer,
    _event: string,
    listener: (sample: NativePlaybackSample) => void,
  ) => {
    mockListeners.set(player, listener);
  },
}));

let mockUserId = 0;
let mockTakes: Recording[] = [];
const mockFileExists = jest.fn(async (_path: string) => true);

jest.mock('../../../utils/parseUserId', () => ({
  parseUserId: () => mockUserId,
}));
jest.mock('../../../utils/audioStorage', () => ({
  ...jest.requireActual('../../../utils/audioStorage'),
  fileExists: (path: string) => mockFileExists(path),
  fileSize: async () => 1000,
}));

const mockVerses = [22, 23, 24];
jest.mock('../../../db/repository', () => ({
  getProjectPericopeSetId: async () => 3,
  getTakesForVerse: async (
    _bibleTextId: number,
    _userId: number | undefined,
    view: { verseNumber: number },
  ) => mockTakes.filter(t => t.startVerse === view.verseNumber),
  getAllTakesForVerse: async () => [],
  verseHasMultipleRecorders: async () => false,
}));
jest.mock('../../../db/queries', () => ({
  chapterHasUnuploadableSelectedTakes: async () => false,
  getBibleTextId: async (
    _bibleId: number,
    _bookId: number,
    _chapter: number,
    verse: number,
  ) => 1000 + verse,
  getPericopeForVerse: async () => ({
    pericopeTitle: 'The Last Supper',
    verses: mockVerses.map(verseNumber => ({ chapterNumber: 14, verseNumber })),
  }),
  hasPendingStageAdvance: async () => false,
}));

const mockNoop = () => {};
jest.mock('../../../hooks/usePassage', () => ({
  usePassage: (chapterId: number, _anchor: number, projectUnitId: number) => {
    const userId = mockUserId;
    const passage = require('react').useMemo(
      () => ({
        status: 'ready',
        title: 'The Last Supper',
        wholeChapter: false,
        reference: 'Mark 14:22–24',
        verses: mockVerses.map(verseNumber => ({
          chapterNumber: 14,
          verseNumber,
          text: 'While they were eating',
          recorded: 'verse',
        })),
        downloaded: true,
        recordedStatus: 'recorded',
        takes: [],
        assignment: {
          id: chapterId,
          projectId: 9,
          projectUnitId,
          bibleId: 4,
          bookId: 41,
          bookCode: 'MRK',
          chapterNumber: 14,
          assignedUserId: userId,
          status: 'draft',
          hasConflict: false,
          totalVerses: 72,
          sourceLanguageCode: 'tel',
        },
        chapterVerseCount: 72,
        waitingToSend: false,
      }),
      [chapterId, projectUnitId, userId],
    );
    return {
      passage,
      download: mockNoop,
      downloadState: 'idle',
      reload: mockNoop,
    };
  },
}));

jest.mock('../../../hooks/useRecordingEngine', () => ({
  useRecordingEngine: () => ({
    status: 'idle',
    start: jest.fn(),
    stop: jest.fn(),
    pause: jest.fn(),
    resume: jest.fn(),
    getMetering: () => null,
  }),
}));

const mockKv = new Map<string, string>();
jest.mock('../../../services/storage', () => ({
  kvStorage: {
    getItemSync: (key: string) => mockKv.get(key) ?? null,
    setItemSync: (key: string, value: string) => {
      mockKv.set(key, value);
    },
    removeItemSync: (key: string) => {
      mockKv.delete(key);
    },
  },
}));
jest.mock('../../../services/connectivity', () => ({
  getConnectivitySnapshot: jest.fn(),
}));
jest.mock('../../../services/recordingTakeDeletion', () => ({
  deleteRecordingTakeWithUploadState: jest.fn(),
}));
jest.mock('../../../services/uploadOrchestrator', () => ({
  notifyPendingUploads: jest.fn(),
}));
jest.mock('../../../services/chapterClaimSync', () => ({
  syncChapterClaim: jest.fn(),
}));

jest.mock('../../../hooks/useDraftingUploadHold', () => ({
  useDraftingUploadHold: () => {},
}));
jest.mock('../../../hooks/useHeaderSync', () => ({
  useHeaderSync: () => ({
    status: 'online_synced',
    failedErrorText: null,
    openSync: mockNoop,
    refresh: mockNoop,
  }),
}));
jest.mock('../../../hooks/useDraftingUnit', () => ({
  useDraftingUnit: () => ({ draftingUnit: 'pericope' }),
}));
jest.mock('../../../hooks/useConnectivity', () => ({
  useConnectivity: () => ({ isOnline: true, hasResolved: true }),
}));
jest.mock('../../../hooks/useHaptics', () => ({
  useHaptics: () => ({
    press: mockNoop,
    toggle: mockNoop,
    dragStart: mockNoop,
    dragEnd: mockNoop,
  }),
}));
jest.mock('../../../hooks/useSourceAudio', () => ({
  useSourceAudio: () => ({
    loadState: 'ready',
    status: 'idle',
    positionMs: 0,
    durationMs: 0,
    isPlaying: false,
    isLoadingAudio: false,
    play: async () => {},
    pause: async () => {},
    seek: async () => {},
    stop: async () => {},
    retry: mockNoop,
    verseTimestamps: undefined,
  }),
}));
const mockNotesState = {
  status: 'ready',
  notes: [],
  failedRefs: [],
  unavailableOfflineRefs: [],
};
jest.mock('../../../hooks/useTranslationNotesForUnit', () => ({
  useTranslationNotesForUnit: () => ({
    state: mockNotesState,
    retry: mockNoop,
  }),
}));
jest.mock('../../../services/translationQuestions', () => ({
  loadTranslationQuestionsForUnit: async () => [],
}));
jest.mock('../../../services/imagesMaps', () => ({
  loadImagesMapsForUnit: () => new Promise(() => {}),
}));
jest.mock('../../../hooks/useResourcesInventory', () => ({
  useResourcesInventory: () => ({
    inventoryVersion: 0,
    downloadedSections: [],
    getResourceStatus: () => 'available',
  }),
}));
jest.mock('../../../navigation/AuthSessionProvider', () => ({
  useAuthSession: () => ({ userSwitchEpoch: 0 }),
}));
jest.mock('../../../services/stageSend', () => ({
  StageSendBlockedError: class extends Error {},
  readStageSend: async () => null,
  sendChapterToStage: jest.fn(),
}));
jest.mock('../../../services/userOrgGrants', () => ({
  hasProjectObserverGrant: () => false,
}));
jest.mock('../../../utils/myWorkDraftDownload', () => ({
  hasProjectTranslatorGrant: () => true,
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  ...jest.requireActual('react-native-reanimated'),
  useReducedMotion: () => false,
}));
jest.mock('react-native-gesture-handler', () => {
  const mockGesture = () => {
    const gesture: Record<string, () => unknown> = {};
    for (const name of [
      'withTestId',
      'enabled',
      'activeOffsetX',
      'activeOffsetY',
      'failOffsetY',
      'activateAfterLongPress',
      'onStart',
      'onUpdate',
      'onEnd',
    ]) {
      gesture[name] = () => gesture;
    }
    return gesture;
  };
  const Pass = ({ children }: { children: React.ReactNode }) => children;
  return {
    Gesture: { Pan: mockGesture, Tap: mockGesture, Race: mockGesture },
    GestureDetector: Pass,
    GestureHandlerRootView: Pass,
  };
});
jest.mock('../../../assets/icons/trash-open.svg', () => {
  const MockReact = require('react');
  const { View: MockView } = require('react-native');
  return () => MockReact.createElement(MockView);
});

const hidden = { includeHiddenElements: true };
const SEGMENT_MS = 4000;
const DRAFT = 'Recorded verse by verse';
const uriOf = (verse: number) => `/recordings/v${verse}.m4a`;

function verseTake(verse: number, id = `v${verse}`): Recording {
  return {
    id,
    bibleTextId: 1000 + verse,
    localFilePath: `/recordings/${id}.m4a`,
    durationMs: SEGMENT_MS,
    fileSizeBytes: 1000,
    takeNumber: 1,
    isSelected: true,
    isCanonical: false,
    syncStatus: 'pending',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    granularity: 'verse',
    startChapter: 14,
    startVerse: verse,
    endChapter: 14,
    endVerse: verse,
  };
}

const passageParams = {
  chapterId: '5',
  anchorVerse: '22',
  projectId: '9',
  projectUnitId: '3',
  chapterName: 'Mark 14',
  projectName: 'Mark Telugu',
  milestoneName: 'Gospels Phase 1',
  language: 'Telugu',
};
/** As the book page opens it: Book is underneath, so its title pops back. */
const fromBook = { ...passageParams, from: 'book' };

let nextKey = 0;
const route = (
  kind: MockRoute['screen'],
  params: Record<string, string> = {},
): MockRoute => ({ key: `route-${nextKey++}`, screen: kind, params });

let pushRoute: (next: MockRoute) => void = () => {};

/** Pushed screens stay mounted underneath; popped ones unmount. */
function Navigator() {
  const [routes, setRoutes] = useState(() => [route('book')]);
  useEffect(() => {
    pushRoute = next => setRoutes(prev => [...prev, next]);
    // Passage only ever pushes the book page here.
    mockRouter.push = () => pushRoute(route('book'));
    mockRouter.back = () => setRoutes(prev => prev.slice(0, -1));
  }, []);
  return (
    <>
      {routes.map((r, i) => (
        <MockRouteContext.Provider
          key={r.key}
          value={{ params: r.params, focused: i === routes.length - 1 }}
        >
          <View testID={r.key}>
            {r.screen === 'passage' ? <PassageScreen /> : null}
          </View>
        </MockRouteContext.Provider>
      ))}
    </>
  );
}

describe('PassageScreen stitched draft after leaving for Book (#1080)', () => {
  /** Every time audio became audible: the file and where in it. */
  let audible: { uri: string | null; positionMs: number }[] = [];
  let playSpy: jest.SpyInstance;

  beforeEach(() => {
    resetAudioMock();
    // A new account each time, so no test sees another's remembered spot.
    mockUserId += 10;
    mockTakes = mockVerses.map(v => verseTake(v));
    mockKv.clear();
    mockListeners.clear();
    mockFileExists.mockReset();
    mockFileExists.mockResolvedValue(true);
    audible = [];
    playSpy = jest
      .spyOn(AudioPlayer.prototype, 'play')
      .mockImplementation(function (this: AudioPlayer) {
        this.playing = true;
        this.paused = false;
        audible.push({
          uri: this.uri,
          positionMs: Math.round(this.currentTime * 1000),
        });
      });
  });

  afterEach(() => {
    playSpy.mockRestore();
  });

  const top = () => within(screen.getAllByTestId(/^route-\d+$/).at(-1)!);
  /** Longer than the engine's checks after a start. */
  const settle = () =>
    act(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 250));
    });
  const press = (testID: string) =>
    act(async () => {
      await fireEvent.press(top().getByTestId(testID, hidden));
    });
  const player = () => [...mockListeners.keys()].at(-1)!;

  /** A native status event from the player on screen. */
  async function emit(positionMs: number, didJustFinish = false) {
    // A finish only counts after a sample from the same file still playing.
    if (didJustFinish) await emit(positionMs - 100);
    const native = player();
    await act(async () => {
      native.currentTime = positionMs / 1000;
      if (didJustFinish) native.playing = false;
      mockListeners.get(native)!({
        currentTime: native.currentTime,
        duration: SEGMENT_MS / 1000,
        playing: native.playing,
        didJustFinish,
      });
    });
  }

  /** Opens Passage from Book, ready on Record, without pressing Play. */
  async function openPassage(params: Record<string, string> = fromBook) {
    await act(async () => pushRoute(route('passage', params)));
    await settle();
    await press('passage-record');
    // The card names the draft once every verse's take has loaded.
    await waitFor(() =>
      expect(top().getByLabelText(`${DRAFT} playback`, hidden)).toBeTruthy(),
    );
    await settle();
  }

  async function pressPlay() {
    const before = audible.length;
    await press('passage-key-play');
    await waitFor(() => expect(audible).toHaveLength(before + 1));
    await settle();
    return audible.at(-1);
  }

  /** Plays from the top to `positionMs` in the given verse. */
  async function playInto(verse: number, positionMs: number) {
    expect(await pressPlay()).toEqual({ uri: uriOf(22), positionMs: 0 });
    for (let v = 23; v <= verse; v++) {
      await emit(SEGMENT_MS, true);
      await waitFor(() =>
        expect(audible.at(-1)).toEqual({ uri: uriOf(v), positionMs: 0 }),
      );
      await settle();
    }
    await emit(positionMs);
  }

  /** The title's sheet, then its book link. */
  async function goToBook() {
    const native = player();
    await press('passage-title');
    await waitFor(() =>
      expect(top().getByTestId('passage-book', hidden)).toBeTruthy(),
    );
    await press('passage-book');
    await settle();
    expect(native.playing).toBe(false);
  }

  async function start(params?: Record<string, string>) {
    await render(<Navigator />);
    await openPassage(params);
  }

  it('resumes the later verse where it stopped, silent until Play', async () => {
    await start();
    await playInto(23, 1300);
    const left = player();
    const playedBefore = audible.length;

    await goToBook();
    // Going back to Book unmounted Passage.
    expect(screen.queryByTestId('passage-title', hidden)).toBeNull();

    await openPassage();
    expect(player()).not.toBe(left);
    expect(audible).toHaveLength(playedBefore);

    expect(await pressPlay()).toEqual({ uri: uriOf(23), positionMs: 1300 });

    // The rest of the draft follows.
    await emit(SEGMENT_MS, true);
    await waitFor(() =>
      expect(audible.at(-1)).toEqual({ uri: uriOf(24), positionMs: 0 }),
    );
    await settle();
  });

  it('resumes at the next verse when Book cut off the move to it', async () => {
    await start();
    await playInto(23, 3900);
    let release!: (exists: boolean) => void;
    const lastVerseCheck = new Promise<boolean>(resolve => {
      release = resolve;
    });
    mockFileExists.mockClear();
    mockFileExists.mockImplementation(async path =>
      path === uriOf(24) ? lastVerseCheck : true,
    );
    await emit(SEGMENT_MS, true);
    await waitFor(() => expect(mockFileExists).toHaveBeenCalledWith(uriOf(24)));
    const playedBefore = audible.length;

    await goToBook();
    await openPassage();
    // The old load lands only now, with Passage back on screen.
    await act(async () => release(true));
    await settle();
    expect(audible).toHaveLength(playedBefore);

    expect(await pressPlay()).toEqual({ uri: uriOf(24), positionMs: 0 });
  });

  it('resumes at the scrub target when Book cut off its seek', async () => {
    await start();
    await playInto(23, 3700);
    let release!: () => void;
    const seek = jest
      .spyOn(AudioPlayer.prototype, 'seekTo')
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            release = resolve;
          }),
      );
    try {
      // 5% of the 12 s draft on from 7.7 s is 300 ms into the last verse.
      await act(async () => {
        await fireEvent(
          top().getByLabelText(`${DRAFT} playback`, hidden),
          'accessibilityAction',
          { nativeEvent: { actionName: 'increment' } },
        );
      });
      await waitFor(() => expect(seek).toHaveBeenCalledWith(0.3));
      const playedBefore = audible.length;

      await goToBook();
      await openPassage();
      await act(async () => release());
      await settle();
      expect(audible).toHaveLength(playedBefore);

      expect(await pressPlay()).toEqual({ uri: uriOf(24), positionMs: 300 });
    } finally {
      seek.mockRestore();
    }
  });

  it('resumes after Close paused it before leaving', async () => {
    await start();
    await playInto(23, 1300);
    await press('passage-close');
    await settle();
    expect(player().playing).toBe(false);

    await press('passage-back');
    await settle();
    expect(screen.queryByTestId('passage-title', hidden)).toBeNull();

    await openPassage();
    expect(await pressPlay()).toEqual({ uri: uriOf(23), positionMs: 1300 });
  });

  it('resumes in the Passage opened from a Book stacked over the first', async () => {
    // Opened from Home, so the title pushes Book and this one stays mounted.
    await start(passageParams);
    await playInto(23, 1300);
    const playedBefore = audible.length;

    await goToBook();
    expect(screen.getAllByTestId('passage-title', hidden)).toHaveLength(1);
    await openPassage();
    expect(screen.getAllByTestId('passage-title', hidden)).toHaveLength(2);
    expect(audible).toHaveLength(playedBefore);

    expect(await pressPlay()).toEqual({ uri: uriOf(23), positionMs: 1300 });
  });

  it('starts over once the resumed draft has played to its end', async () => {
    await start();
    await playInto(24, 1300);
    await goToBook();
    await openPassage();
    expect(await pressPlay()).toEqual({ uri: uriOf(24), positionMs: 1300 });

    await emit(SEGMENT_MS, true);
    await settle();
    await goToBook();
    await openPassage();

    expect(await pressPlay()).toEqual({ uri: uriOf(22), positionMs: 0 });
  });

  it('keeps the newer spot when the older Passage unmounts after it', async () => {
    await start(passageParams);
    await playInto(23, 1300);
    await goToBook();
    await openPassage();
    expect(await pressPlay()).toEqual({ uri: uriOf(23), positionMs: 1300 });
    await emit(2500);
    await goToBook();

    // Back past the Book in between, then out of the first Passage.
    await act(async () => mockRouter.back());
    await act(async () => mockRouter.back());
    await settle();
    expect(screen.queryByTestId('passage-title', hidden)).toBeNull();

    await openPassage();
    expect(await pressPlay()).toEqual({ uri: uriOf(23), positionMs: 2500 });
  });

  it('starts over after signing out, even if Passage unmounts later', async () => {
    await start();
    await playInto(23, 1300);
    clearStitchedDraftSpots();
    await goToBook();
    await openPassage();

    expect(await pressPlay()).toEqual({ uri: uriOf(22), positionMs: 0 });
  });

  // What a remembered spot must not carry over to.
  it('starts over when a verse was recorded again meanwhile', async () => {
    await start();
    await playInto(23, 1300);
    await goToBook();
    mockTakes = [verseTake(22), verseTake(23, 'v23-again'), verseTake(24)];
    await openPassage();

    expect(await pressPlay()).toEqual({ uri: uriOf(22), positionMs: 0 });
    await emit(SEGMENT_MS, true);
    await waitFor(() =>
      expect(audible.at(-1)).toEqual({
        uri: '/recordings/v23-again.m4a',
        positionMs: 0,
      }),
    );
    await settle();
  });

  it('does not carry the spot over to another account', async () => {
    await start();
    await playInto(23, 1300);
    await goToBook();
    mockUserId += 1;
    await openPassage();

    expect(await pressPlay()).toEqual({ uri: uriOf(22), positionMs: 0 });
  });

  // One at a time, so each has to keep the spots apart on its own.
  it.each(['chapterId', 'projectUnitId'])(
    'does not carry the spot over to another %s',
    async param => {
      await start();
      await playInto(23, 1300);
      await goToBook();
      await openPassage({ ...fromBook, [param]: '6' });

      expect(await pressPlay()).toEqual({ uri: uriOf(22), positionMs: 0 });
    },
  );
});
