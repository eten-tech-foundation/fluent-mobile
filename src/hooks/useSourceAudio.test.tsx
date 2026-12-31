import { act, renderHook, waitFor } from '@testing-library/react-native';
import { useSourceAudio } from './useSourceAudio';
import { createPlaybackEngine } from '../audio/createPlaybackEngine';
import { ApiError } from '../types/api/errors';
import { clearPassageResourceReuse } from '../services/passageResourceReuse';
import type { UseSourceAudioArgs } from './useSourceAudio';
import { authToken } from '../services/authToken';
import { logger } from '../utils/logger';

let mockActiveUserId = '';
jest.mock('../services/storage', () => ({
  getActiveUserId: () => mockActiveUserId,
}));

/** As accountSession does on a switch: the account is active, its bearer live. */
function switchAccount(userId: string, token: string | null): void {
  mockActiveUserId = userId;
  authToken.set(token);
}

jest.mock('../services/offlineSourceAudio', () => ({
  resolveLocalChapterSourceAudio: jest.fn(async () => null),
  persistSourceAudioChapterMeta: jest.fn(async () => undefined),
}));

const mockPlaybackPlay = jest.fn();
const mockPlaybackResume = jest.fn();
const mockPlaybackStop = jest.fn();
const mockPlaybackPause = jest.fn();
const mockPlaybackLoad = jest.fn();
const mockPlaybackSeek = jest.fn();

const playbackState = {
  status: 'idle' as 'idle' | 'playing' | 'paused',
  positionMs: 0,
  durationMs: 0,
};

jest.mock('./usePlaybackEngine', () => {
  const React = require('react');

  return {
    usePlaybackEngine: () => {
      const [status, setStatus] = React.useState(
        'idle' as 'idle' | 'playing' | 'paused',
      );

      React.useEffect(() => {
        playbackState.status = status;
      }, [status]);

      return {
        play: async (...args: unknown[]) => {
          setStatus('playing');
          return mockPlaybackPlay(...args);
        },
        resume: async (...args: unknown[]) => {
          await mockPlaybackResume(...args);
          setStatus('playing');
        },
        stop: async (...args: unknown[]) => {
          setStatus('idle');
          return mockPlaybackStop(...args);
        },
        pause: async (...args: unknown[]) => {
          setStatus('paused');
          return mockPlaybackPause(...args);
        },
        load: mockPlaybackLoad,
        seek: mockPlaybackSeek,
        get status() {
          return status;
        },
        get positionMs() {
          return playbackState.positionMs;
        },
        get durationMs() {
          return playbackState.durationMs;
        },
      };
    },
  };
});

describe('useSourceAudio', () => {
  const fetchChapterSourceAudio = jest.fn();
  const resolveLocalSourceAudio = jest.fn();
  const persistSourceAudioMeta = jest.fn();
  const onPlayingVerseChange = jest.fn();

  const baseArgs = () => ({
    projectId: 1,
    bookCode: 'MRK',
    chapter: 1,
    bibleId: 7,
    languageCode: 'eng',
    verse: 1,
    enabled: true,
    isOnline: true,
    onPlayingVerseChange,
    fetchChapterSourceAudio,
    resolveLocalSourceAudio,
    persistSourceAudioMeta,
  });

  beforeEach(() => {
    clearPassageResourceReuse();
    switchAccount('', null);
    logger.reset();
    jest.clearAllMocks();
    mockPlaybackPlay.mockResolvedValue(undefined);
    mockPlaybackResume.mockReset();
    mockPlaybackStop.mockResolvedValue(undefined);
    mockPlaybackPause.mockResolvedValue(undefined);
    mockPlaybackLoad.mockResolvedValue(undefined);
    mockPlaybackSeek.mockResolvedValue(undefined);
    playbackState.status = 'idle';
    playbackState.positionMs = 0;
    playbackState.durationMs = 0;
    resolveLocalSourceAudio.mockResolvedValue(null);
    persistSourceAudioMeta.mockResolvedValue(undefined);
  });

  it('sets empty when project id is missing', async () => {
    const { result } = await renderHook(() =>
      useSourceAudio({
        ...baseArgs(),
        projectId: null,
      }),
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('empty');
    });
    expect(fetchChapterSourceAudio).not.toHaveBeenCalled();
  });

  it('shows loading while language code is still missing', async () => {
    const { result } = await renderHook(() =>
      useSourceAudio({
        ...baseArgs(),
        languageCode: undefined,
      }),
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('loading');
    });
    expect(fetchChapterSourceAudio).not.toHaveBeenCalled();
  });

  it('loads ready state and seeks to verse on play', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await act(async () => {
      await result.current.play();
    });
    expect(mockPlaybackLoad).toHaveBeenCalledWith('https://cdn.example/ch.mp3');
    expect(mockPlaybackResume).toHaveBeenCalledWith(
      0,
      'https://cdn.example/ch.mp3',
    );
    expect(onPlayingVerseChange).toHaveBeenCalledWith(1);

    await rerender({ ...baseArgs(), verse: 2 });
    await waitFor(() => {
      expect(mockPlaybackSeek).toHaveBeenCalledWith(4000);
    });
  });

  it.each([
    { verse: 1, atMs: 0 },
    { verse: 2, atMs: 4000 },
  ])(
    'keeps an explicit Listen target of $atMs ms when native play resets the position',
    async ({ verse, atMs }) => {
      const uri = 'https://cdn.example/ch.mp3';
      fetchChapterSourceAudio.mockResolvedValue({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
        verseTimestamps: [
          { verse: 1, startSeconds: 0 },
          { verse: 2, startSeconds: 4 },
        ],
      });
      let position = 8;
      let playing = true;
      const player = {
        isLoaded: true,
        duration: 20,
        get currentTime() {
          return position;
        },
        get playing() {
          return playing;
        },
        replace: jest.fn(),
        pause: jest.fn(() => {
          playing = false;
        }),
        // Simulate the device losing the pre-play seek.
        play: jest.fn(() => {
          position = 1;
          playing = true;
        }),
        seekTo: jest.fn(async (seconds: number) => {
          position = seconds;
        }),
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: async () => undefined,
        onPositionChange: ms => {
          playbackState.positionMs = ms;
        },
      });
      await engine.load(uri);
      mockPlaybackResume.mockImplementation(engine.resume);
      const { result } = await renderHook(() =>
        useSourceAudio({ ...baseArgs(), verse }),
      );
      await waitFor(() => expect(result.current.loadState).toBe('ready'));
      await act(async () => {
        await result.current.play();
      });
      expect(result.current.status).toBe('playing');
      mockPlaybackLoad.mockClear();
      mockPlaybackPlay.mockClear();
      onPlayingVerseChange.mockClear();

      await act(async () => {
        await result.current.play(atMs);
      });

      expect(mockPlaybackResume).toHaveBeenCalledWith(atMs, uri);
      expect(mockPlaybackLoad).not.toHaveBeenCalled();
      expect(mockPlaybackPlay).not.toHaveBeenCalled();
      expect(mockPlaybackPause).not.toHaveBeenCalled();
      expect(player.currentTime).toBe(atMs / 1000);
      expect(player.playing).toBe(true);
      expect(onPlayingVerseChange).toHaveBeenLastCalledWith(verse);
    },
  );

  it.each([
    { verse: 2, expectedSeconds: 4, droppedTo: 0 },
    { verse: 1, expectedSeconds: 0, droppedTo: 1 },
  ])(
    'keeps the selected verse offset ($expectedSeconds s) on ordinary play() when native play drops a pre-play seek',
    async ({ verse, expectedSeconds, droppedTo }) => {
      const uri = 'https://cdn.example/ch.mp3';
      fetchChapterSourceAudio.mockResolvedValue({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
        verseTimestamps: [
          { verse: 1, startSeconds: 0 },
          { verse: 2, startSeconds: 4 },
        ],
      });
      let position = 0;
      let playing = false;
      let isLoaded = false;
      const player = {
        get isLoaded() {
          return isLoaded;
        },
        duration: 20,
        get currentTime() {
          return position;
        },
        get playing() {
          return playing;
        },
        replace: jest.fn(() => {
          isLoaded = true;
          position = 0;
        }),
        pause: jest.fn(() => {
          playing = false;
        }),
        // Simulate native play dropping a seek issued before play().
        play: jest.fn(() => {
          position = droppedTo;
          playing = true;
        }),
        seekTo: jest.fn(async (seconds: number) => {
          position = seconds;
        }),
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: async () => undefined,
        onPositionChange: ms => {
          playbackState.positionMs = ms;
        },
      });
      mockPlaybackLoad.mockImplementation(engine.load);
      mockPlaybackPlay.mockImplementation(engine.play);
      mockPlaybackResume.mockImplementation(engine.resume);
      mockPlaybackSeek.mockImplementation(engine.seek);
      mockPlaybackPause.mockImplementation(engine.pause);
      mockPlaybackStop.mockImplementation(engine.stop);

      const { result } = await renderHook(() =>
        useSourceAudio({ ...baseArgs(), verse }),
      );
      await waitFor(() => expect(result.current.loadState).toBe('ready'));

      await act(async () => {
        await result.current.play();
      });

      expect(player.currentTime).toBe(expectedSeconds);
      expect(result.current.positionMs).toBe(expectedSeconds * 1000);
      expect(player.playing).toBe(true);
      expect(result.current.status).toBe('playing');
      expect(result.current.isLoadingAudio).toBe(false);
      expect(onPlayingVerseChange).toHaveBeenLastCalledWith(verse);
    },
  );

  it.each([
    { verse: 2, expectedSeconds: 4 },
    { verse: 1, expectedSeconds: 0 },
  ])(
    'does not rewind normally advancing playback on ordinary timed play() at $expectedSeconds s',
    async ({ verse, expectedSeconds }) => {
      const uri = 'https://cdn.example/ch.mp3';
      fetchChapterSourceAudio.mockResolvedValue({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
        verseTimestamps: [
          { verse: 1, startSeconds: 0 },
          { verse: 2, startSeconds: 4 },
        ],
      });
      let position = 0;
      let playing = false;
      let isLoaded = false;
      const player = {
        get isLoaded() {
          return isLoaded;
        },
        duration: 20,
        get currentTime() {
          return position;
        },
        get playing() {
          return playing;
        },
        replace: jest.fn(() => {
          isLoaded = true;
          position = 0;
        }),
        pause: jest.fn(() => {
          playing = false;
        }),
        play: jest.fn(() => {
          playing = true;
        }),
        seekTo: jest.fn(async (seconds: number) => {
          position = seconds;
        }),
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: async ms => {
          if (playing) {
            position += ms / 1000;
          }
        },
        onPositionChange: ms => {
          playbackState.positionMs = ms;
        },
      });
      mockPlaybackLoad.mockImplementation(engine.load);
      mockPlaybackPlay.mockImplementation(engine.play);
      mockPlaybackResume.mockImplementation(engine.resume);
      mockPlaybackSeek.mockImplementation(engine.seek);
      mockPlaybackPause.mockImplementation(engine.pause);
      mockPlaybackStop.mockImplementation(engine.stop);

      const { result } = await renderHook(() =>
        useSourceAudio({ ...baseArgs(), verse }),
      );
      await waitFor(() => expect(result.current.loadState).toBe('ready'));
      player.seekTo.mockClear();

      await act(async () => {
        await result.current.play();
      });

      expect(player.seekTo).toHaveBeenCalledTimes(1);
      expect(player.seekTo).toHaveBeenCalledWith(expectedSeconds);
      expect(player.currentTime).toBeCloseTo(expectedSeconds + 0.16, 5);
      expect(result.current.status).toBe('playing');
      expect(result.current.isLoadingAudio).toBe(false);
      expect(onPlayingVerseChange).toHaveBeenLastCalledWith(verse);
    },
  );

  it.each([
    { label: 'ordinary timed play()', atMs: undefined },
    { label: 'explicit play(offset)', atMs: 4000 },
  ])(
    'contains $label start failure into Retry without raw take error or URI when loaded player is nonplaying with duration 0',
    async ({ atMs }) => {
      const uri = 'https://cdn.example/empty.mp3';
      const logs: {
        level: string;
        tag: string;
        message: string;
        context?: Record<string, unknown>;
      }[] = [];
      logger.setTransport((level, tag, message, context) => {
        logs.push({ level, tag, message, context });
      });
      fetchChapterSourceAudio.mockResolvedValue({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
        verseTimestamps: [
          { verse: 1, startSeconds: 0 },
          { verse: 2, startSeconds: 4 },
        ],
      });
      let position = 0;
      let isLoaded = false;
      const player = {
        get isLoaded() {
          return isLoaded;
        },
        duration: 0,
        get currentTime() {
          return position;
        },
        playing: false,
        replace: jest.fn(() => {
          isLoaded = true;
          position = 0;
        }),
        pause: jest.fn(),
        play: jest.fn(),
        seekTo: jest.fn(async (seconds: number) => {
          position = seconds;
        }),
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: async () => undefined,
        onPositionChange: ms => {
          playbackState.positionMs = ms;
        },
      });
      mockPlaybackLoad.mockImplementation(engine.load);
      mockPlaybackPlay.mockImplementation(engine.play);
      mockPlaybackResume.mockImplementation(engine.resume);
      mockPlaybackSeek.mockImplementation(engine.seek);
      mockPlaybackPause.mockImplementation(engine.pause);
      mockPlaybackStop.mockImplementation(engine.stop);

      const { result } = await renderHook(() =>
        useSourceAudio({ ...baseArgs(), verse: 2 }),
      );
      await waitFor(() => expect(result.current.loadState).toBe('ready'));

      await act(async () => {
        await expect(result.current.play(atMs)).resolves.toBeUndefined();
      });

      expect(result.current.loadState).toBe('error');
      expect(result.current.status).toBe('idle');
      expect(result.current.isPlaying).toBe(false);
      expect(result.current.isLoadingAudio).toBe(false);
      expect(onPlayingVerseChange).not.toHaveBeenCalledWith(2);
      expect(onPlayingVerseChange).toHaveBeenLastCalledWith(null);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        level: 'error',
        tag: 'useSourceAudio',
      });
      const serializedLog = JSON.stringify(logs[0]);
      expect(serializedLog).not.toContain('Re-record');
      expect(serializedLog).not.toContain('duration 0:00');
      expect(serializedLog).not.toContain(uri);

      if (atMs === undefined) {
        mockPlaybackResume.mockReset();
        mockPlaybackResume.mockImplementationOnce(async (ms?: number) => {
          playbackState.positionMs = ms ?? 0;
        });
        mockPlaybackPlay.mockReset();
        mockPlaybackLoad.mockResolvedValue(undefined);
        await act(async () => {
          result.current.retry();
        });
        await waitFor(() => expect(result.current.loadState).toBe('ready'));

        await act(async () => {
          await result.current.play();
        });
        expect(mockPlaybackResume).toHaveBeenCalledWith(4000, uri);
        expect(mockPlaybackPlay).not.toHaveBeenCalled();
        expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);
      }
    },
  );

  it('contains paused resume failure into Retry, survives native stop rejection, and restores selected verse after retry', async () => {
    const uri = 'https://cdn.example/ch.mp3';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });

    const { result } = await renderHook(() =>
      useSourceAudio({ ...baseArgs(), verse: 2 }),
    );
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    await act(async () => {
      await result.current.play();
    });
    await act(async () => {
      await result.current.pause();
    });
    expect(result.current.status).toBe('paused');

    mockPlaybackPlay.mockRejectedValueOnce(
      new Error(
        'Take has no playable audio (duration 0:00). Re-record this verse.',
      ),
    );
    mockPlaybackStop.mockRejectedValueOnce(new Error('native stop failed'));

    await act(async () => {
      await expect(result.current.play()).resolves.toBeUndefined();
    });

    expect(result.current.loadState).toBe('error');
    expect(result.current.status).toBe('idle');
    expect(result.current.isPlaying).toBe(false);
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(null);

    mockPlaybackResume.mockClear();
    mockPlaybackResume.mockImplementationOnce(async (ms?: number) => {
      playbackState.positionMs = ms ?? 0;
    });
    mockPlaybackPlay.mockClear();
    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    await act(async () => {
      await result.current.play();
    });
    expect(mockPlaybackResume).toHaveBeenCalledWith(4000, uri);
    expect(mockPlaybackPlay).not.toHaveBeenCalled();
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);
  });

  it('ignores a stale start failure after switching chapters and leaves replacement controls intact', async () => {
    const ch1Uri = 'https://cdn.example/ch1.mp3';
    const ch2Uri = 'https://cdn.example/ch2.mp3';
    fetchChapterSourceAudio
      .mockResolvedValueOnce({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [{ format: 'mp3', url: ch1Uri, scope: 'chapter' }],
        verseTimestamps: [{ verse: 1, startSeconds: 0 }],
      })
      .mockResolvedValueOnce({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 2,
        items: [{ format: 'mp3', url: ch2Uri, scope: 'chapter' }],
        verseTimestamps: [{ verse: 1, startSeconds: 0 }],
      });

    let rejectCh1!: (error: Error) => void;
    mockPlaybackResume.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCh1 = reject;
        }),
    );

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    let stalePlay!: Promise<void>;
    await act(async () => {
      stalePlay = result.current.play();
    });
    await waitFor(() =>
      expect(mockPlaybackResume).toHaveBeenCalledWith(0, ch1Uri),
    );

    await rerender({ ...baseArgs(), chapter: 2 });
    await waitFor(() => expect(result.current.loadState).toBe('ready'));
    mockPlaybackStop.mockClear();

    await act(async () => {
      rejectCh1(new Error('stale chapter 1 failure'));
      await stalePlay;
    });

    expect(result.current.loadState).toBe('ready');
    expect(mockPlaybackStop).not.toHaveBeenCalled();

    mockPlaybackResume.mockClear();
    await act(async () => {
      await result.current.play();
    });
    expect(mockPlaybackResume).toHaveBeenCalledWith(0, ch2Uri);
    expect(result.current.status).toBe('playing');
  });

  it('preserves a scrub issued while best-effort stop settles after a start failure', async () => {
    const uri = 'https://cdn.example/ch.mp3';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });

    let finishStop!: () => void;
    const { result } = await renderHook(() => useSourceAudio(baseArgs()));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    mockPlaybackStop.mockClear();
    mockPlaybackResume.mockRejectedValueOnce(new Error('start failed'));
    mockPlaybackStop.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishStop = resolve;
        }),
    );

    let failedPlay!: Promise<void>;
    await act(async () => {
      failedPlay = result.current.play();
    });
    await waitFor(() => expect(mockPlaybackStop).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.seek(4500);
    });
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);

    await act(async () => {
      finishStop();
      await failedPlay;
    });
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);
  });

  it('allows ordinary timed play() with duration 0 when native reports playing (ADTS-style)', async () => {
    const uri = 'https://cdn.example/adts.aac';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });
    let position = 0;
    let playing = false;
    let isLoaded = false;
    const player = {
      get isLoaded() {
        return isLoaded;
      },
      duration: 0,
      get currentTime() {
        return position;
      },
      get playing() {
        return playing;
      },
      replace: jest.fn(() => {
        isLoaded = true;
        position = 0;
      }),
      pause: jest.fn(() => {
        playing = false;
      }),
      play: jest.fn(() => {
        playing = true;
      }),
      seekTo: jest.fn(async (seconds: number) => {
        position = seconds;
      }),
    };
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
      onPositionChange: ms => {
        playbackState.positionMs = ms;
      },
    });
    mockPlaybackLoad.mockImplementation(engine.load);
    mockPlaybackPlay.mockImplementation(engine.play);
    mockPlaybackResume.mockImplementation(engine.resume);
    mockPlaybackSeek.mockImplementation(engine.seek);
    mockPlaybackPause.mockImplementation(engine.pause);
    mockPlaybackStop.mockImplementation(engine.stop);

    const { result } = await renderHook(() =>
      useSourceAudio({ ...baseArgs(), verse: 2 }),
    );
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    await act(async () => {
      await result.current.play();
    });

    expect(result.current.status).toBe('playing');
    expect(result.current.isPlaying).toBe(true);
    expect(result.current.isLoadingAudio).toBe(false);
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);
  });

  it('starts ordinary timed play() at the latest scrub after load and native seek finish', async () => {
    const uri = 'https://cdn.example/ch.mp3';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });
    let canLoad = false;
    let position = 0;
    let playing = false;
    let releaseLoad!: () => void;
    let releaseSeek!: () => void;
    const loadGate = new Promise<void>(resolve => {
      releaseLoad = resolve;
    });
    const seekGate = new Promise<void>(resolve => {
      releaseSeek = resolve;
    });
    const startPositions: number[] = [];
    const player = {
      get isLoaded() {
        return canLoad;
      },
      get currentTime() {
        return position;
      },
      get playing() {
        return playing;
      },
      duration: 20,
      replace: jest.fn(),
      pause: jest.fn(),
      play: jest.fn(() => {
        startPositions.push(position);
        playing = true;
      }),
      seekTo: jest.fn(async (seconds: number) => {
        await seekGate;
        position = seconds;
      }),
    };
    const engine = createPlaybackEngine({
      player,
      delayMs: ms => (ms === 50 ? loadGate : Promise.resolve()),
      onPositionChange: ms => {
        playbackState.positionMs = ms;
      },
    });
    mockPlaybackLoad.mockImplementation(engine.load);
    mockPlaybackResume.mockImplementation(engine.resume);
    mockPlaybackSeek.mockImplementation(engine.seek);
    const { result } = await renderHook(() => useSourceAudio(baseArgs()));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    const starting = result.current.play();
    await waitFor(() => expect(player.replace).toHaveBeenCalledTimes(1));
    const scrubbing = result.current.seek(4500);
    expect(player.seekTo).not.toHaveBeenCalled();
    expect(player.play).not.toHaveBeenCalled();

    canLoad = true;
    releaseLoad();
    await waitFor(() => expect(player.seekTo).toHaveBeenCalledWith(4.5));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(mockPlaybackResume).toHaveBeenCalledWith(undefined, uri);
    expect(player.play).not.toHaveBeenCalled();

    await act(async () => {
      releaseSeek();
      await Promise.all([starting, scrubbing]);
    });
    expect(player.replace).toHaveBeenCalledTimes(1);
    expect(startPositions).toEqual([4.5]);
    expect(result.current.status).toBe('playing');
    expect(result.current.isLoadingAudio).toBe(false);
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);
  });

  it.each([
    { label: 'ordinary Play', atMs: undefined, startSec: 4.5, verse: 2 },
    { label: 'an explicit verse', atMs: 9000, startSec: 9, verse: 3 },
  ])(
    'starts $label at $startSec s when a scrub is still loading',
    async ({ atMs, startSec, verse }) => {
      const uri = 'https://cdn.example/ch.mp3';
      fetchChapterSourceAudio.mockResolvedValue({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
        verseTimestamps: [
          { verse: 1, startSeconds: 0 },
          { verse: 2, startSeconds: 4 },
          { verse: 3, startSeconds: 9 },
        ],
      });
      let canLoad = false;
      let position = 0;
      let playing = false;
      let releaseLoad!: () => void;
      const loadGate = new Promise<void>(resolve => {
        releaseLoad = resolve;
      });
      const startPositions: number[] = [];
      const player = {
        get isLoaded() {
          return canLoad;
        },
        get currentTime() {
          return position;
        },
        get playing() {
          return playing;
        },
        duration: 20,
        replace: jest.fn(),
        pause: jest.fn(),
        play: jest.fn(() => {
          startPositions.push(position);
          playing = true;
        }),
        seekTo: jest.fn(async (seconds: number) => {
          position = seconds;
        }),
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: ms => (ms === 50 ? loadGate : Promise.resolve()),
        onPositionChange: ms => {
          playbackState.positionMs = ms;
        },
      });
      mockPlaybackLoad.mockImplementation(engine.load);
      mockPlaybackPlay.mockImplementation(engine.play);
      mockPlaybackResume.mockImplementation(engine.resume);
      mockPlaybackSeek.mockImplementation(engine.seek);
      const { result } = await renderHook(() => useSourceAudio(baseArgs()));
      await waitFor(() => expect(result.current.loadState).toBe('ready'));

      let scrubbing!: Promise<void>;
      let starting!: Promise<void>;
      await act(async () => {
        scrubbing = result.current.seek(4500);
        starting = result.current.play(atMs);
      });
      await waitFor(() => expect(player.replace).toHaveBeenCalledTimes(1));
      expect(player.play).not.toHaveBeenCalled();

      canLoad = true;
      await act(async () => {
        releaseLoad();
        await Promise.all([scrubbing, starting]);
      });

      expect(player.replace).toHaveBeenCalledTimes(1);
      expect(startPositions).toEqual([startSec]);
      expect(position).toBe(startSec);
      expect(result.current.status).toBe('playing');
      expect(onPlayingVerseChange).toHaveBeenLastCalledWith(verse);
    },
  );

  it('settles a concurrent scrub without throwing or seeking when ordinary play load rejects', async () => {
    const uri = 'https://cdn.example/ch.mp3';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: uri,
          scope: 'chapter',
          durationSeconds: 20,
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });
    let rejectLoad!: (error: Error) => void;
    mockPlaybackLoad.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectLoad = reject;
        }),
    );

    const { result } = await renderHook(() => useSourceAudio(baseArgs()));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));
    expect(result.current.durationMs).toBe(20_000);

    let starting!: Promise<void>;
    let scrubbing!: Promise<void>;
    await act(async () => {
      starting = result.current.play();
    });
    await waitFor(() => expect(mockPlaybackLoad).toHaveBeenCalledTimes(1));

    await act(async () => {
      scrubbing = result.current.seek(4500);
    });

    await act(async () => {
      rejectLoad(new Error('load failed'));
      await expect(starting).resolves.toBeUndefined();
      await expect(scrubbing).resolves.toBeUndefined();
    });

    expect(mockPlaybackLoad).toHaveBeenCalledTimes(1);
    expect(mockPlaybackSeek).not.toHaveBeenCalled();
    expect(result.current.loadState).toBe('error');
    expect(result.current.status).toBe('idle');
    expect(result.current.isLoadingAudio).toBe(false);
  });

  it('keeps the new verse offset after a verse change while paused when native play drops pre-play seek', async () => {
    const uri = 'https://cdn.example/ch.mp3';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });
    let position = 0;
    let playing = false;
    let isLoaded = false;
    const player = {
      get isLoaded() {
        return isLoaded;
      },
      duration: 20,
      get currentTime() {
        return position;
      },
      get playing() {
        return playing;
      },
      replace: jest.fn(() => {
        isLoaded = true;
        position = 0;
      }),
      pause: jest.fn(() => {
        playing = false;
      }),
      play: jest.fn(() => {
        position = 0;
        playing = true;
      }),
      seekTo: jest.fn(async (seconds: number) => {
        position = seconds;
      }),
    };
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
      onPositionChange: ms => {
        playbackState.positionMs = ms;
      },
    });
    mockPlaybackLoad.mockImplementation(engine.load);
    mockPlaybackPlay.mockImplementation(engine.play);
    mockPlaybackResume.mockImplementation(engine.resume);
    mockPlaybackSeek.mockImplementation(engine.seek);
    mockPlaybackPause.mockImplementation(engine.pause);
    mockPlaybackStop.mockImplementation(engine.stop);

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    await act(async () => {
      await result.current.play();
    });
    await act(async () => {
      await result.current.pause();
    });
    await rerender({ ...baseArgs(), verse: 2 });

    await act(async () => {
      await result.current.play();
    });

    expect(player.currentTime).toBe(4);
    expect(result.current.positionMs).toBe(4000);
    expect(player.playing).toBe(true);
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);
  });

  it('starts at the newly selected verse when it changes while play() is still loading', async () => {
    const uri = 'https://cdn.example/ch.mp3';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 5, startSeconds: 4 },
      ],
    });
    let resolveLoad!: () => void;
    mockPlaybackLoad.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveLoad = resolve;
        }),
    );
    mockPlaybackResume.mockImplementation(async (ms?: number) => {
      playbackState.positionMs = ms ?? 0;
    });

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    let starting!: Promise<void>;
    await act(async () => {
      starting = result.current.play();
    });
    await waitFor(() => expect(mockPlaybackLoad).toHaveBeenCalledTimes(1));
    expect(mockPlaybackResume).not.toHaveBeenCalled();

    await rerender({ ...baseArgs(), verse: 5 });
    await act(async () => {
      resolveLoad();
      await starting;
    });

    expect(mockPlaybackResume).toHaveBeenCalledTimes(1);
    expect(mockPlaybackResume).toHaveBeenCalledWith(4000, uri);
    expect(result.current.status).toBe('playing');
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(5);
  });

  it('keeps an explicit row start when ordinary play() supersedes it during load', async () => {
    const uri = 'https://cdn.example/ch.mp3';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });
    let resolveLoad!: () => void;
    mockPlaybackLoad.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveLoad = resolve;
        }),
    );
    mockPlaybackResume.mockImplementation(async (ms?: number) => {
      playbackState.positionMs = ms ?? 0;
    });

    const { result } = await renderHook(() => useSourceAudio(baseArgs()));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    let explicit!: Promise<void>;
    let ordinary!: Promise<void>;
    await act(async () => {
      explicit = result.current.play(4000);
    });
    await waitFor(() => expect(mockPlaybackLoad).toHaveBeenCalledTimes(1));
    expect(result.current.isLoadingAudio).toBe(true);
    await act(async () => {
      ordinary = result.current.play();
    });
    expect(mockPlaybackResume).not.toHaveBeenCalled();
    expect(result.current.isLoadingAudio).toBe(true);

    await act(async () => {
      resolveLoad();
      await Promise.all([explicit, ordinary]);
    });

    expect(mockPlaybackLoad).toHaveBeenCalledTimes(1);
    expect(mockPlaybackResume).toHaveBeenCalledTimes(1);
    expect(mockPlaybackResume).toHaveBeenCalledWith(4000, uri);
    expect(mockPlaybackPlay).not.toHaveBeenCalled();
    expect(result.current.status).toBe('playing');
    expect(result.current.isLoadingAudio).toBe(false);
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);
  });

  it('keeps an explicit row start when ordinary play() supersedes it while paused, and never reads as loading while playing', async () => {
    const uri = 'https://cdn.example/ch.mp3';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });
    mockPlaybackResume.mockImplementation(async (ms?: number) => {
      playbackState.positionMs = ms ?? 0;
    });

    const { result } = await renderHook(() => useSourceAudio(baseArgs()));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));
    await act(async () => {
      await result.current.play();
    });
    await act(async () => {
      await result.current.pause();
    });
    expect(result.current.status).toBe('paused');
    mockPlaybackResume.mockClear();
    onPlayingVerseChange.mockClear();

    await act(async () => {
      const explicit = result.current.play(4000);
      await Promise.all([explicit, result.current.play()]);
    });

    expect(mockPlaybackResume).toHaveBeenCalledTimes(1);
    expect(mockPlaybackResume).toHaveBeenCalledWith(4000, uri);
    expect(mockPlaybackPlay).not.toHaveBeenCalled();
    expect(result.current.status).toBe('playing');
    expect(result.current.isLoadingAudio).toBe(false);
    // The poll would correct a wrong verse, so check none was reported.
    expect(onPlayingVerseChange).not.toHaveBeenCalledWith(1);
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);

    // A row tap while playing must not disable Pause.
    let release!: () => void;
    mockPlaybackResume.mockReturnValueOnce(
      new Promise<void>(resolve => {
        release = resolve;
      }),
    );
    let tapped!: Promise<void>;
    await act(async () => {
      tapped = result.current.play(0);
    });
    expect(mockPlaybackResume).toHaveBeenLastCalledWith(0, uri);
    expect(result.current.isLoadingAudio).toBe(false);
    await act(async () => {
      release();
      await tapped;
    });
  });

  describe('changing verse while play() is still loading', () => {
    const uri = 'https://cdn.example/ch.mp3';

    async function playWhileLoading(verse: number) {
      fetchChapterSourceAudio.mockResolvedValue({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
        verseTimestamps: [
          { verse: 1, startSeconds: 0 },
          { verse: 5, startSeconds: 4 },
        ],
      });
      let resolveLoad!: () => void;
      mockPlaybackLoad.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveLoad = resolve;
          }),
      );
      mockPlaybackResume.mockImplementation(async (ms?: number) => {
        playbackState.positionMs = ms ?? 0;
      });
      const { result, rerender } = await renderHook(
        (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
        { initialProps: { ...baseArgs(), verse } },
      );
      await waitFor(() => expect(result.current.loadState).toBe('ready'));
      let starting!: Promise<void>;
      await act(async () => {
        starting = result.current.play();
      });
      await waitFor(() => expect(mockPlaybackLoad).toHaveBeenCalledTimes(1));
      return { result, rerender, starting, resolveLoad };
    }

    it('neither seeks to the old verse nor reports an untimed new one', async () => {
      const view = await playWhileLoading(5);
      const { result } = view;

      await view.rerender({ ...baseArgs(), verse: 3 });
      await act(async () => {
        view.resolveLoad();
        await view.starting;
      });

      expect(mockPlaybackPlay).toHaveBeenCalledWith(uri);
      expect(mockPlaybackResume).not.toHaveBeenCalled();
      expect(mockPlaybackSeek).not.toHaveBeenCalled();
      expect(result.current.status).toBe('playing');
      expect(onPlayingVerseChange).not.toHaveBeenCalledWith(3);
      // The poll reports the verse that is really playing.
      expect(onPlayingVerseChange).toHaveBeenLastCalledWith(1);
    });

    it('drops a scrub that was waiting on the load', async () => {
      const view = await playWhileLoading(1);
      let scrubbing!: Promise<void>;
      await act(async () => {
        scrubbing = view.result.current.seek(2000);
      });

      await view.rerender({ ...baseArgs(), verse: 5 });
      await act(async () => {
        view.resolveLoad();
        await Promise.all([view.starting, scrubbing]);
      });

      expect(mockPlaybackSeek).not.toHaveBeenCalled();
      expect(mockPlaybackResume).toHaveBeenCalledTimes(1);
      expect(mockPlaybackResume).toHaveBeenCalledWith(4000, uri);
      expect(onPlayingVerseChange).toHaveBeenLastCalledWith(5);
    });
  });

  it('does not finish timed play() after stop clears an in-flight load', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });
    let resolveLoad: (() => void) | undefined;
    mockPlaybackLoad.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveLoad = resolve;
        }),
    );

    const { result } = await renderHook(() =>
      useSourceAudio({ ...baseArgs(), verse: 2 }),
    );
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    let playPromise: Promise<void> | undefined;
    await act(async () => {
      playPromise = result.current.play();
    });
    await waitFor(() => expect(mockPlaybackLoad).toHaveBeenCalled());
    expect(result.current.isLoadingAudio).toBe(true);

    await act(async () => {
      await result.current.stop();
    });

    await act(async () => {
      resolveLoad?.();
      await playPromise;
    });

    expect(mockPlaybackResume).not.toHaveBeenCalled();
    expect(mockPlaybackPlay).not.toHaveBeenCalled();
    expect(result.current.isLoadingAudio).toBe(false);
    expect(onPlayingVerseChange).not.toHaveBeenCalledWith(2);
  });

  it('does not replace a newer scrub highlight when initial Listen playback settles', async () => {
    const uri = 'https://cdn.example/ch.mp3';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });
    let release!: () => void;
    mockPlaybackResume.mockReturnValue(
      new Promise<void>(resolve => {
        release = resolve;
      }),
    );
    mockPlaybackSeek.mockImplementation(async (ms: number) => {
      playbackState.positionMs = ms;
    });
    const { result } = await renderHook(() => useSourceAudio(baseArgs()));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    let starting!: Promise<void>;
    await act(async () => {
      starting = result.current.play(0);
    });
    await waitFor(() =>
      expect(mockPlaybackResume).toHaveBeenCalledWith(0, uri),
    );
    const loads = mockPlaybackLoad.mock.calls.length;
    await act(async () => {
      await result.current.seek(4500);
    });
    expect(mockPlaybackLoad).toHaveBeenCalledTimes(loads);
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);

    onPlayingVerseChange.mockClear();
    await act(async () => {
      release();
      await starting;
    });
    expect(result.current.status).toBe('playing');
    expect(onPlayingVerseChange).not.toHaveBeenCalledWith(1);
    expect(result.current.positionMs).toBe(4500);
  });

  it('starts Listen at the latest scrub after both initial load and native seek finish', async () => {
    const uri = 'https://cdn.example/ch.mp3';
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url: uri, scope: 'chapter' }],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });
    let canLoad = false;
    let position = 0;
    let playing = false;
    let releaseLoad!: () => void;
    let releaseSeek!: () => void;
    const loadGate = new Promise<void>(resolve => {
      releaseLoad = resolve;
    });
    const seekGate = new Promise<void>(resolve => {
      releaseSeek = resolve;
    });
    const startPositions: number[] = [];
    const player = {
      get isLoaded() {
        return canLoad;
      },
      get currentTime() {
        return position;
      },
      get playing() {
        return playing;
      },
      duration: 20,
      replace: jest.fn(),
      pause: jest.fn(),
      play: jest.fn(() => {
        startPositions.push(position);
        playing = true;
      }),
      seekTo: jest.fn(async (seconds: number) => {
        await seekGate;
        position = seconds;
      }),
    };
    const engine = createPlaybackEngine({
      player,
      delayMs: ms => (ms === 50 ? loadGate : Promise.resolve()),
      onPositionChange: ms => {
        playbackState.positionMs = ms;
      },
    });
    mockPlaybackLoad.mockImplementation(engine.load);
    mockPlaybackResume.mockImplementation(engine.resume);
    mockPlaybackSeek.mockImplementation(engine.seek);
    const { result } = await renderHook(() => useSourceAudio(baseArgs()));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    let starting!: Promise<void>;
    await act(async () => {
      starting = result.current.play(0);
    });
    await waitFor(() => expect(player.replace).toHaveBeenCalledTimes(1));
    const scrubbing = result.current.seek(4500);
    expect(player.seekTo).not.toHaveBeenCalled();
    expect(player.play).not.toHaveBeenCalled();

    canLoad = true;
    releaseLoad();
    await waitFor(() => expect(player.seekTo).toHaveBeenCalledWith(4.5));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(mockPlaybackResume).toHaveBeenCalledWith(undefined, uri);
    expect(player.play).not.toHaveBeenCalled();

    await act(async () => {
      releaseSeek();
      await Promise.all([starting, scrubbing]);
    });
    expect(startPositions).toEqual([4.5]);
    expect(result.current.status).toBe('playing');
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);
  });

  it('seeks to 0 when the selected verse is timed at the start of the chapter (#884)', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });
    const { result } = await renderHook(() =>
      useSourceAudio({ ...baseArgs(), verse: 1 }),
    );
    await waitFor(() => expect(result.current.loadState).toBe('ready'));

    await act(async () => {
      await result.current.play();
    });
    expect(mockPlaybackResume).toHaveBeenCalledWith(
      0,
      'https://cdn.example/ch.mp3',
    );
  });

  it('keeps one chapter load across a verse change and readies the verse on screen (#945)', async () => {
    let resolveFetch: (data: unknown) => void = () => {};
    fetchChapterSourceAudio.mockImplementation(
      () => new Promise(resolve => (resolveFetch = resolve)),
    );
    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );
    await waitFor(() => expect(fetchChapterSourceAudio).toHaveBeenCalled());
    expect(result.current.loadState).toBe('loading');

    await rerender({ ...baseArgs(), verse: 2 });
    expect(result.current.loadState).toBe('loading');

    await act(async () => {
      resolveFetch({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [
          {
            format: 'mp3',
            url: 'https://cdn.example/ch.mp3',
            scope: 'chapter',
          },
        ],
        verseTimestamps: [
          { verse: 1, startSeconds: 0 },
          { verse: 2, startSeconds: 4 },
        ],
      });
    });

    expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1);
    expect(result.current.loadState).toBe('ready');

    playbackState.positionMs = 4000;
    await act(async () => {
      await result.current.play();
    });
    expect(mockPlaybackResume).toHaveBeenCalledWith(
      4000,
      'https://cdn.example/ch.mp3',
    );
    expect(onPlayingVerseChange).toHaveBeenLastCalledWith(2);

    await rerender({ ...baseArgs(), verse: 3 });
    expect(result.current.loadState).toBe('ready');
    expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1);
  });

  it('sets empty when API returns no items', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [],
    });

    const { result } = await renderHook(() => useSourceAudio(baseArgs()));

    await waitFor(() => {
      expect(result.current.loadState).toBe('empty');
    });
  });

  it('plays a downloaded local file before calling the API (#579)', async () => {
    const localUri = 'file:///downloads/1/source-bible-audio-MRK-1.mp3';
    resolveLocalSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: localUri,
          scope: 'chapter',
          durationSeconds: 30,
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });
    expect(fetchChapterSourceAudio).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.play();
    });
    expect(mockPlaybackLoad).toHaveBeenCalledWith(localUri);

    await rerender({ ...baseArgs(), verse: 2 });
    await waitFor(() => {
      expect(mockPlaybackSeek).toHaveBeenCalledWith(4000);
    });
  });

  it('shows empty offline when nothing is downloaded (#579 G.27)', async () => {
    resolveLocalSourceAudio.mockResolvedValue(null);

    const { result } = await renderHook(() =>
      useSourceAudio({ ...baseArgs(), isOnline: false }),
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('empty');
    });
    expect(fetchChapterSourceAudio).not.toHaveBeenCalled();
  });

  it('persists chapter metadata after a successful online fetch (#579)', async () => {
    const data = {
      provider: 'aquifer' as const,
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3' as const,
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter' as const,
        },
      ],
    };
    fetchChapterSourceAudio.mockResolvedValue(data);

    const { result } = await renderHook(() => useSourceAudio(baseArgs()));

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });
    expect(persistSourceAudioMeta).toHaveBeenCalledWith(1, data);
  });

  it('does not persist chapter metadata for a response that lost the race', async () => {
    const stale = {
      provider: 'aquifer' as const,
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3' as const,
          url: 'https://cdn.example/stale.mp3',
          scope: 'chapter' as const,
        },
      ],
    };
    let releaseStale: (value: unknown) => void = () => undefined;
    fetchChapterSourceAudio.mockImplementation(
      () =>
        new Promise(resolve => {
          releaseStale = resolve;
        }),
    );
    switchAccount('5', 'token-5');
    const { rerender } = await renderHook(
      (props: UseSourceAudioArgs) => useSourceAudio(props),
      { initialProps: { ...baseArgs(), userId: 5 } },
    );
    await waitFor(() =>
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1),
    );
    const finishStale = releaseStale;

    switchAccount('6', 'token-6');
    fetchChapterSourceAudio.mockResolvedValue({
      ...stale,
      items: [
        {
          format: 'mp3' as const,
          url: 'https://cdn.example/current.mp3',
          scope: 'chapter' as const,
        },
      ],
    });
    await rerender({ ...baseArgs(), userId: 6 });
    await waitFor(() =>
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2),
    );

    await act(async () => {
      finishStale(stale);
    });

    expect(persistSourceAudioMeta).not.toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        items: [
          expect.objectContaining({ url: 'https://cdn.example/stale.mp3' }),
        ],
      }),
    );
  });

  it('sets error on API failure and retry refetches', async () => {
    fetchChapterSourceAudio
      .mockRejectedValueOnce(new ApiError(502, 'upstream'))
      .mockResolvedValueOnce({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [
          {
            format: 'mp3',
            url: 'https://cdn.example/ch.mp3',
            scope: 'chapter',
          },
        ],
      });

    const { result } = await renderHook(() => useSourceAudio(baseArgs()));

    await waitFor(() => {
      expect(result.current.loadState).toBe('error');
    });

    await act(async () => {
      result.current.retry();
    });

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });
    expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);
  });

  it('stops when disabled', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
    });

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await rerender({ ...baseArgs(), enabled: false });
    await waitFor(() => {
      expect(mockPlaybackStop).toHaveBeenCalled();
      expect(result.current.loadState).toBe('empty');
    });
  });

  it('ignores a delayed fetch after disable', async () => {
    let resolveFetch: (value: unknown) => void = () => {};
    fetchChapterSourceAudio.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveFetch = resolve;
        }),
    );

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );

    await waitFor(() => {
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1);
    });

    await rerender({ ...baseArgs(), enabled: false });
    await waitFor(() => {
      expect(result.current.loadState).toBe('empty');
    });

    await act(async () => {
      resolveFetch({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [
          {
            format: 'mp3',
            url: 'https://cdn.example/stale.mp3',
            scope: 'chapter',
          },
        ],
      });
    });

    await waitFor(() => {
      expect(result.current.loadState).toBe('empty');
    });
    expect(result.current.isPlaying).toBe(false);
  });

  it('ignores a delayed fetch after switching to a cached chapter', async () => {
    let resolveSecond: (value: unknown) => void = () => {};
    fetchChapterSourceAudio
      .mockResolvedValueOnce({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [
          {
            format: 'mp3',
            url: 'https://cdn.example/ch1.mp3',
            scope: 'chapter',
          },
        ],
      })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveSecond = resolve;
          }),
      );

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await rerender({ ...baseArgs(), chapter: 2 });
    await waitFor(() => {
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);
      expect(result.current.loadState).toBe('loading');
    });

    await rerender({ ...baseArgs(), chapter: 1 });
    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await act(async () => {
      resolveSecond({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 2,
        items: [
          {
            format: 'mp3',
            url: 'https://cdn.example/stale-ch2.mp3',
            scope: 'chapter',
          },
        ],
      });
    });

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await act(async () => {
      await result.current.play();
    });
    expect(mockPlaybackLoad).toHaveBeenCalledWith(
      'https://cdn.example/ch1.mp3',
    );
  });

  it('refetches when a cached item is expired', async () => {
    const expiredAt = Math.floor(Date.now() / 1000) - 60;
    fetchChapterSourceAudio
      .mockResolvedValueOnce({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [
          {
            format: 'mp3',
            url: 'https://cdn.example/expired.mp3',
            scope: 'chapter',
            expiresAt: expiredAt,
          },
        ],
      })
      .mockResolvedValueOnce({
        provider: 'aquifer',
        bible: { name: 'BSB', abbreviation: 'BSB' },
        bookCode: 'MRK',
        chapter: 1,
        items: [
          {
            format: 'mp3',
            url: 'https://cdn.example/fresh.mp3',
            scope: 'chapter',
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
          },
        ],
      });

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await rerender({ ...baseArgs(), enabled: false });
    await waitFor(() => {
      expect(result.current.loadState).toBe('empty');
    });

    await rerender({ ...baseArgs(), enabled: true });
    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });
    expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);

    await act(async () => {
      await result.current.play();
    });
    expect(mockPlaybackLoad).toHaveBeenCalledWith(
      'https://cdn.example/fresh.mp3',
    );
  });

  it('does not finish play after stop clears an in-flight load', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
    });

    let resolveLoad: (() => void) | undefined;
    mockPlaybackLoad.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveLoad = resolve;
        }),
    );

    const { result } = await renderHook(() => useSourceAudio(baseArgs()));

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    let playPromise: Promise<void> | undefined;
    await act(async () => {
      playPromise = result.current.play();
    });

    await waitFor(() => {
      expect(mockPlaybackLoad).toHaveBeenCalled();
    });

    await act(async () => {
      await result.current.stop();
    });

    await act(async () => {
      resolveLoad?.();
      await playPromise;
    });

    expect(mockPlaybackPlay).not.toHaveBeenCalled();
    expect(onPlayingVerseChange).not.toHaveBeenCalledWith(1);
  });

  it('resumes from pause without re-seeking to verse start', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });

    const { result } = await renderHook(() =>
      useSourceAudio({ ...baseArgs(), verse: 2 }),
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await act(async () => {
      await result.current.play();
    });
    expect(mockPlaybackResume).toHaveBeenCalledWith(
      4000,
      'https://cdn.example/ch.mp3',
    );

    mockPlaybackSeek.mockClear();
    mockPlaybackLoad.mockClear();
    mockPlaybackPlay.mockClear();
    mockPlaybackResume.mockClear();

    playbackState.positionMs = 4500;

    await act(async () => {
      await result.current.pause();
    });
    expect(playbackState.status).toBe('paused');

    await act(async () => {
      await result.current.play();
    });

    expect(mockPlaybackPlay).toHaveBeenCalledWith('https://cdn.example/ch.mp3');
    expect(mockPlaybackResume).not.toHaveBeenCalled();
    expect(mockPlaybackLoad).not.toHaveBeenCalled();
    expect(mockPlaybackSeek).not.toHaveBeenCalled();
  });

  it('seeks to the new verse when play resumes after a verse change while paused', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await act(async () => {
      await result.current.play();
    });
    await act(async () => {
      await result.current.pause();
    });

    mockPlaybackSeek.mockClear();
    mockPlaybackPlay.mockClear();
    mockPlaybackResume.mockClear();

    await rerender({ ...baseArgs(), verse: 2 });

    await act(async () => {
      await result.current.play();
    });

    expect(mockPlaybackSeek).toHaveBeenCalledWith(4000);
    expect(mockPlaybackResume).toHaveBeenCalledWith(
      4000,
      'https://cdn.example/ch.mp3',
    );
  });

  it('seeks immediately when verse changes while paused', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await act(async () => {
      await result.current.play();
    });
    await act(async () => {
      await result.current.pause();
    });

    mockPlaybackSeek.mockClear();
    mockPlaybackPlay.mockClear();

    await rerender({ ...baseArgs(), verse: 2 });

    await waitFor(() => {
      expect(mockPlaybackSeek).toHaveBeenCalledWith(4000);
    });
    expect(onPlayingVerseChange).toHaveBeenCalledWith(2);
    expect(mockPlaybackPlay).not.toHaveBeenCalled();
  });

  it('keeps position when verse changes without timestamps (#595)', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      // No verseTimestamps — API often returns none on DEV (#235 / #595).
    });

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await act(async () => {
      await result.current.play();
    });
    playbackState.positionMs = 12_500;
    await act(async () => {
      await result.current.pause();
    });

    mockPlaybackSeek.mockClear();
    onPlayingVerseChange.mockClear();

    await rerender({ ...baseArgs(), verse: 5 });

    await waitFor(() => {
      expect(onPlayingVerseChange).toHaveBeenCalledWith(5);
    });
    // Without timestamps, seeking to verseStartMs(0) would restart the chapter.
    expect(mockPlaybackSeek).not.toHaveBeenCalled();
  });

  it('updates playing verse as playback position advances', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });

    const { result } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await act(async () => {
      await result.current.play();
    });

    expect(result.current.status).toBe('playing');
    expect(onPlayingVerseChange).toHaveBeenCalledWith(1);

    onPlayingVerseChange.mockClear();
    playbackState.positionMs = 4500;

    await waitFor(
      () => {
        expect(onPlayingVerseChange).toHaveBeenCalledWith(2);
      },
      { timeout: 2000, interval: 50 },
    );
  });

  it('resumes in place when the caller follows the verse playback reached', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });

    const { result, rerender } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );
    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });
    await act(async () => {
      await result.current.play();
    });
    playbackState.positionMs = 4500;
    await waitFor(
      () => {
        expect(onPlayingVerseChange).toHaveBeenCalledWith(2);
      },
      { timeout: 2000, interval: 50 },
    );

    await act(async () => {
      await result.current.pause();
    });
    await rerender({ ...baseArgs(), verse: 2 });
    mockPlaybackSeek.mockClear();
    await act(async () => {
      await result.current.play();
    });

    expect(mockPlaybackSeek).not.toHaveBeenCalled();
  });

  it('keeps its place when a pause lands past the caller verse', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      verseTimestamps: [
        { verse: 1, startSeconds: 0 },
        { verse: 2, startSeconds: 4 },
      ],
    });

    const { result } = await renderHook(
      (props: ReturnType<typeof baseArgs>) => useSourceAudio(props),
      { initialProps: baseArgs() },
    );
    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });
    await act(async () => {
      await result.current.play();
    });
    playbackState.positionMs = 4500;
    await waitFor(
      () => {
        expect(onPlayingVerseChange).toHaveBeenCalledWith(2);
      },
      { timeout: 2000, interval: 50 },
    );
    mockPlaybackSeek.mockClear();

    await act(async () => {
      await result.current.pause();
    });

    expect(result.current.status).toBe('paused');
    expect(mockPlaybackSeek).not.toHaveBeenCalled();
  });

  it('does not snap to verse start after scrub then play', async () => {
    fetchChapterSourceAudio.mockResolvedValue({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url: 'https://cdn.example/ch.mp3',
          scope: 'chapter',
        },
      ],
      verseTimestamps: [{ verse: 1, startSeconds: 0 }],
    });

    const { result } = await renderHook(() => useSourceAudio(baseArgs()));

    await waitFor(() => {
      expect(result.current.loadState).toBe('ready');
    });

    await act(async () => {
      await result.current.seek(12_500);
    });
    mockPlaybackSeek.mockClear();
    mockPlaybackLoad.mockClear();

    await act(async () => {
      await result.current.play();
    });

    expect(mockPlaybackPlay).toHaveBeenCalledWith('https://cdn.example/ch.mp3');
    expect(mockPlaybackSeek).not.toHaveBeenCalled();
  });

  describe('reopening the chapter', () => {
    beforeEach(() => {
      switchAccount('5', 'token-5');
    });

    const response = (url: string, expiresAt?: number) => ({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [
        {
          format: 'mp3',
          url,
          scope: 'chapter',
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        },
      ],
    });

    async function openAndClose(
      args: ReturnType<typeof baseArgs> & {
        userId: number;
      },
    ) {
      const view = await renderHook(() => useSourceAudio(args));
      await waitFor(() => {
        expect(view.result.current.loadState).toBe('ready');
      });
      await view.unmount();
    }

    it("reuses this account's lookup, and asks again for another account", async () => {
      fetchChapterSourceAudio.mockResolvedValue(
        response('https://cdn.example/ch.mp3'),
      );
      await openAndClose({ ...baseArgs(), userId: 5 });
      await openAndClose({ ...baseArgs(), userId: 5 });
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1);
      // The second open reuses the lookup, and still writes the sidecar.
      // The write lives with the opener that kept the response, so a discarded
      // first request cannot be the only one that would have written it.
      expect(persistSourceAudioMeta).toHaveBeenCalledTimes(2);

      switchAccount('6', 'token-6');
      await openAndClose({ ...baseArgs(), userId: 6 });
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);
    });

    it("joins the first open's lookup when reopened before it answers", async () => {
      let answer!: (value: unknown) => void;
      fetchChapterSourceAudio.mockReturnValueOnce(
        new Promise(resolve => {
          answer = resolve;
        }),
      );
      const first = await renderHook(() =>
        useSourceAudio({ ...baseArgs(), userId: 5 }),
      );
      await waitFor(() => expect(fetchChapterSourceAudio).toHaveBeenCalled());
      await first.unmount();
      const second = await renderHook(() =>
        useSourceAudio({ ...baseArgs(), userId: 5 }),
      );
      await act(async () => {
        answer(response('https://cdn.example/ch.mp3'));
      });
      await waitFor(() => {
        expect(second.result.current.loadState).toBe('ready');
      });
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1);
    });

    it('asks again when the reused URL has expired, and on retry', async () => {
      fetchChapterSourceAudio
        .mockResolvedValueOnce(
          response('https://cdn.example/old.mp3', 946_684_800),
        )
        .mockResolvedValue(response('https://cdn.example/new.mp3'));
      await openAndClose({ ...baseArgs(), userId: 5 });
      await openAndClose({ ...baseArgs(), userId: 5 });
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);

      const view = await renderHook(() =>
        useSourceAudio({ ...baseArgs(), userId: 5 }),
      );
      await waitFor(() => {
        expect(view.result.current.loadState).toBe('ready');
      });
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);
      await act(async () => {
        view.result.current.retry();
      });
      await waitFor(() => {
        expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(3);
      });
    });
  });

  describe('one mounted hook across accounts', () => {
    beforeEach(() => {
      switchAccount('5', 'token-5');
    });

    const audio = (url: string) => ({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url, scope: 'chapter' }],
    });

    function mount(initial: Partial<UseSourceAudioArgs>) {
      return renderHook(
        (props: Partial<UseSourceAudioArgs>) =>
          useSourceAudio({ ...baseArgs(), ...props }),
        { initialProps: initial },
      );
    }

    async function playedUri(result: {
      current: ReturnType<typeof useSourceAudio>;
    }) {
      mockPlaybackLoad.mockClear();
      await act(async () => {
        await result.current.play();
      });
      return mockPlaybackLoad.mock.calls[0]?.[0];
    }

    it("never gives account B account A's audio, remote or downloaded, and stops A's playback", async () => {
      resolveLocalSourceAudio.mockImplementation(async ({ userId }) =>
        userId === 5 ? audio('file:///a-download.mp3') : null,
      );
      fetchChapterSourceAudio.mockResolvedValue(audio('https://cdn/b.mp3'));
      const view = await mount({ userId: 5 });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      expect(await playedUri(view.result)).toBe('file:///a-download.mp3');
      expect(view.result.current.status).toBe('playing');
      mockPlaybackStop.mockClear();

      switchAccount('6', 'token-6');
      await view.rerender({ userId: 6 });
      await waitFor(() => expect(mockPlaybackStop).toHaveBeenCalled());
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      expect(view.result.current.status).toBe('idle');
      expect(resolveLocalSourceAudio).toHaveBeenLastCalledWith(
        expect.objectContaining({ userId: 6 }),
      );
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1);
      expect(await playedUri(view.result)).toBe('https://cdn/b.mp3');
    });

    it("doesn't serve A's remote lookup to B from the hook's own copy", async () => {
      fetchChapterSourceAudio
        .mockResolvedValueOnce(audio('https://cdn/a.mp3'))
        .mockResolvedValueOnce(audio('https://cdn/b.mp3'));
      const view = await mount({ userId: 5 });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      switchAccount('6', 'token-6');
      await view.rerender({ userId: 6 });
      await waitFor(() =>
        expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2),
      );
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      expect(await playedUri(view.result)).toBe('https://cdn/b.mp3');
    });

    it("drops A's late answer once B is showing", async () => {
      let answerA!: (value: unknown) => void;
      fetchChapterSourceAudio
        .mockReturnValueOnce(
          new Promise(resolve => {
            answerA = resolve;
          }),
        )
        .mockResolvedValueOnce(audio('https://cdn/b.mp3'));
      const view = await mount({ userId: 5 });
      await waitFor(() =>
        expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1),
      );
      switchAccount('6', 'token-6');
      await view.rerender({ userId: 6 });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      await act(async () => {
        answerA(audio('https://cdn/a.mp3'));
      });
      expect(view.result.current.loadState).toBe('ready');
      expect(await playedUri(view.result)).toBe('https://cdn/b.mp3');
    });

    it("misses its own copy on a later chapter load after A's resources were cleared", async () => {
      fetchChapterSourceAudio.mockResolvedValue(audio('https://cdn/a.mp3'));
      const view = await mount({ userId: 5, chapter: 1 });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));

      // Away and back: the hook's own copy answers, no new request.
      await view.rerender({ userId: 5, chapter: 2 });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      await view.rerender({ userId: 5, chapter: 1 });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);

      clearPassageResourceReuse('5');
      await view.rerender({ userId: 5, chapter: 2 });
      await waitFor(() =>
        expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(3),
      );
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      await view.rerender({ userId: 5, chapter: 1 });
      await waitFor(() =>
        expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(4),
      );
    });

    it('keeps reusing a valid empty answer, and offline still never asks', async () => {
      fetchChapterSourceAudio.mockResolvedValue({ ...audio('x'), items: [] });
      const view = await mount({ userId: 5 });
      await waitFor(() => expect(view.result.current.loadState).toBe('empty'));
      await view.unmount();
      const again = await mount({ userId: 5 });
      await waitFor(() => expect(again.result.current.loadState).toBe('empty'));
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1);

      const offline = await mount({ userId: 6, isOnline: false });
      await waitFor(() =>
        expect(offline.result.current.loadState).toBe('empty'),
      );
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1);
    });

    it("stops playing and stops offering A's audio when A's resources are cleared, props unchanged", async () => {
      fetchChapterSourceAudio
        .mockResolvedValueOnce(audio('https://cdn/a.mp3'))
        .mockRejectedValueOnce(new ApiError(403, 'forbidden'));
      const view = await mount({ userId: 5 });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      expect(await playedUri(view.result)).toBe('https://cdn/a.mp3');
      expect(view.result.current.status).toBe('playing');
      mockPlaybackStop.mockClear();

      await act(() => {
        clearPassageResourceReuse('5');
      });
      expect(view.result.current.loadState).not.toBe('ready');
      expect(view.result.current.isPlaying).toBe(false);
      await waitFor(() => expect(mockPlaybackStop).toHaveBeenCalled());
      await waitFor(() => expect(view.result.current.loadState).toBe('error'));
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);
      // Nothing playable is left behind.
      expect(await playedUri(view.result)).toBeUndefined();
    });

    it("never applies or keeps a lookup that was in flight when A's resources were cleared", async () => {
      let answerOld!: (value: unknown) => void;
      fetchChapterSourceAudio
        .mockReturnValueOnce(
          new Promise(resolve => {
            answerOld = resolve;
          }),
        )
        .mockResolvedValueOnce(audio('https://cdn/after.mp3'))
        .mockResolvedValue(audio('https://cdn/later.mp3'));
      const view = await mount({ userId: 5 });
      await waitFor(() =>
        expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1),
      );

      await act(() => {
        clearPassageResourceReuse('5');
      });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      await act(async () => {
        answerOld(audio('https://cdn/before.mp3'));
      });
      expect(await playedUri(view.result)).toBe('https://cdn/after.mp3');

      // A remount (the shared reuse) doesn't hand back the obsolete answer either.
      await view.unmount();
      const again = await mount({ userId: 5 });
      await waitFor(() => expect(again.result.current.loadState).toBe('ready'));
      expect(await playedUri(again.result)).toBe('https://cdn/after.mp3');
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);
    });

    it("shows B nothing of A's audio, even for the first render after the switch", async () => {
      fetchChapterSourceAudio
        .mockResolvedValueOnce(audio('https://cdn/a.mp3'))
        .mockReturnValueOnce(new Promise(() => {}));
      const seenByB: ReturnType<typeof useSourceAudio>[] = [];
      const view = await renderHook(
        (props: Partial<UseSourceAudioArgs>) => {
          const out = useSourceAudio({ ...baseArgs(), ...props });
          if (props.userId === 6) seenByB.push(out);
          return out;
        },
        { initialProps: { userId: 5 } as Partial<UseSourceAudioArgs> },
      );
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      await playedUri(view.result);
      expect(view.result.current.isPlaying).toBe(true);

      switchAccount('6', 'token-6');
      await view.rerender({ userId: 6 });
      expect(seenByB.length).toBeGreaterThan(0);
      for (const out of seenByB) {
        expect(out.loadState).toBe('loading');
        expect(out.isPlaying).toBe(false);
        expect(out.durationMs).toBe(0);
      }
      expect(await playedUri(view.result)).toBeUndefined();
    });

    it("never looks up A's audio with B's bearer when the switch lands during A's local check", async () => {
      const bearers: (string | null)[] = [];
      // As httpClient.buildHeaders: an explicit token wins over the global one.
      fetchChapterSourceAudio.mockImplementation(
        async (_params, _request, token?: string) => {
          const bearer = token ?? authToken.get();
          bearers.push(bearer);
          return audio(`https://cdn/${bearer}.mp3`);
        },
      );
      switchAccount('5', 'token-a');
      let missLocally!: (value: null) => void;
      resolveLocalSourceAudio.mockReturnValueOnce(
        new Promise(resolve => {
          missLocally = resolve;
        }),
      );
      const first = await mount({ userId: 5 });
      await waitFor(() =>
        expect(resolveLocalSourceAudio).toHaveBeenCalledTimes(1),
      );

      // An account switch lands before React re-renders this hook for B.
      switchAccount('6', 'token-b');
      await act(async () => {
        missLocally(null);
      });
      expect(bearers).not.toContain('token-b');

      // Back on A: A's own lookup, under A's bearer.
      await first.unmount();
      switchAccount('5', 'token-a');
      const again = await mount({ userId: 5 });
      await waitFor(() => expect(again.result.current.loadState).toBe('ready'));
      expect(bearers).toEqual(['token-a']);
      expect(await playedUri(again.result)).toBe('https://cdn/token-a.mp3');
    });

    it("never asks as B, or keeps B's audio, for A's chapter still mounted after the switch", async () => {
      const bearers: (string | null)[] = [];
      fetchChapterSourceAudio.mockImplementation(
        async (_params, _request, token?: string) => {
          const bearer = token ?? authToken.get();
          bearers.push(bearer);
          return audio(`https://cdn/${bearer}.mp3`);
        },
      );
      // B is active before this hook's props have caught up.
      switchAccount('6', 'token-b');
      const stale = await mount({ userId: 5 });
      await waitFor(() => expect(stale.result.current.loadState).toBe('error'));
      expect(bearers).toEqual([]);
      expect(await playedUri(stale.result)).toBeUndefined();

      await stale.unmount();
      switchAccount('5', 'token-a');
      const again = await mount({ userId: 5 });
      await waitFor(() => expect(again.result.current.loadState).toBe('ready'));
      expect(bearers).toEqual(['token-a']);
      expect(await playedUri(again.result)).toBe('https://cdn/token-a.mp3');
    });

    it("never looks up with the next account's token when the load began without one", async () => {
      const bearers: (string | null)[] = [];
      fetchChapterSourceAudio.mockImplementation(
        async (_params, _request, token?: string) => {
          bearers.push(token ?? authToken.get());
          return audio('https://cdn/b.mp3');
        },
      );
      switchAccount('5', null);
      let missLocally!: (value: null) => void;
      resolveLocalSourceAudio.mockReturnValueOnce(
        new Promise(resolve => {
          missLocally = resolve;
        }),
      );
      const view = await mount({ userId: 5 });
      await waitFor(() =>
        expect(resolveLocalSourceAudio).toHaveBeenCalledTimes(1),
      );

      switchAccount('6', 'token-b');
      await act(async () => {
        missLocally(null);
      });
      await waitFor(() => expect(view.result.current.loadState).toBe('error'));
      expect(bearers).toEqual([]);
    });
  });

  describe('before the player wants it', () => {
    beforeEach(() => {
      switchAccount('5', 'token-5');
    });

    const audio = (url: string) => ({
      provider: 'aquifer',
      bible: { name: 'BSB', abbreviation: 'BSB' },
      bookCode: 'MRK',
      chapter: 1,
      items: [{ format: 'mp3', url, scope: 'chapter' }],
    });

    function mount(initial: Partial<UseSourceAudioArgs>) {
      return renderHook(
        (props: Partial<UseSourceAudioArgs>) =>
          useSourceAudio({ ...baseArgs(), userId: 5, ...props }),
        { initialProps: initial },
      );
    }

    it('looks nothing up and reads as loading, not missing', async () => {
      const view = await mount({ deferred: true });
      await act(async () => {});
      expect(view.result.current.loadState).toBe('loading');
      expect(resolveLocalSourceAudio).not.toHaveBeenCalled();
      expect(fetchChapterSourceAudio).not.toHaveBeenCalled();
    });

    it('asks once when wanted, and a reopen reuses the answer', async () => {
      fetchChapterSourceAudio.mockResolvedValue(audio('https://cdn/a.mp3'));
      const view = await mount({ deferred: true });
      await view.rerender({ deferred: false });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      await view.unmount();

      const reopened = await mount({ deferred: true });
      await reopened.rerender({ deferred: false });
      await waitFor(() =>
        expect(reopened.result.current.loadState).toBe('ready'),
      );
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(1);
    });

    it('keeps the downloaded file first once wanted', async () => {
      resolveLocalSourceAudio.mockResolvedValue(audio('file:///ch.mp3'));
      const view = await mount({ deferred: true });
      await view.rerender({ deferred: false });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      expect(fetchChapterSourceAudio).not.toHaveBeenCalled();
    });

    it("asks for the account that's active when it's wanted, not the one that opened", async () => {
      fetchChapterSourceAudio.mockResolvedValue(audio('https://cdn/b.mp3'));
      const view = await mount({ deferred: true });
      switchAccount('6', 'token-6');
      await view.rerender({ deferred: true, userId: 6 });
      await view.rerender({ deferred: false, userId: 6 });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      expect(resolveLocalSourceAudio).toHaveBeenCalledTimes(1);
      expect(resolveLocalSourceAudio).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 6 }),
      );
    });

    it('asks again after the account is cleared while it waited', async () => {
      fetchChapterSourceAudio.mockResolvedValue(audio('https://cdn/a.mp3'));
      const first = await mount({});
      await waitFor(() => expect(first.result.current.loadState).toBe('ready'));
      await first.unmount();
      await act(() => clearPassageResourceReuse('5'));

      const view = await mount({ deferred: true });
      await view.rerender({ deferred: false });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);
    });

    it('drops a late answer after leaving, and the next open still asks', async () => {
      let answer!: (value: unknown) => void;
      fetchChapterSourceAudio.mockReturnValueOnce(
        new Promise(resolve => {
          answer = resolve;
        }),
      );
      fetchChapterSourceAudio.mockRejectedValueOnce(
        new ApiError(502, 'Bad gateway'),
      );
      const view = await mount({ deferred: true, chapter: 2 });
      await view.rerender({ deferred: false, chapter: 2 });
      await waitFor(() => expect(fetchChapterSourceAudio).toHaveBeenCalled());
      await view.rerender({ deferred: false, chapter: 3 });
      await waitFor(() => expect(view.result.current.loadState).toBe('error'));
      await act(async () => {
        answer(audio('https://cdn/ch2.mp3'));
      });
      expect(view.result.current.loadState).toBe('error');
    });

    it('shows a failure as Retry, and retry asks again', async () => {
      fetchChapterSourceAudio
        .mockRejectedValueOnce(new ApiError(502, 'Bad gateway'))
        .mockResolvedValue(audio('https://cdn/a.mp3'));
      const view = await mount({ deferred: true });
      await view.rerender({ deferred: false });
      await waitFor(() => expect(view.result.current.loadState).toBe('error'));
      await act(async () => {
        view.result.current.retry();
      });
      await waitFor(() => expect(view.result.current.loadState).toBe('ready'));
      expect(fetchChapterSourceAudio).toHaveBeenCalledTimes(2);
    });
  });
});
