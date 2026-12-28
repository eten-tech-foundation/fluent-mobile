import { createPlaybackEngine } from './createPlaybackEngine';
import type { EnginePlayer } from './createPlaybackEngine';

function makeFakePlayer(options?: {
  /** Polls of `isLoaded` that return false after replace. */
  unloadPolls?: number;
  /** Duration in seconds once loaded. */
  durationSec?: number;
}): EnginePlayer & {
  calls: string[];
  /** Source last handed to `replace` — the player's real loaded take. */
  loadedSource: string | null;
  /** `replace` calls made while a previous source was still preparing. */
  overlappedReplaces: number;
} {
  const unloadPolls = options?.unloadPolls ?? 0;
  const durationSec = options?.durationSec ?? 2.5;
  const state = {
    uri: null as string | null,
    time: 0,
    duration: 0,
    playing: false,
    remainingUnloadPolls: 0,
    overlappedReplaces: 0,
    calls: [] as string[],
  };

  const player: EnginePlayer & {
    calls: string[];
    loadedSource: string | null;
    overlappedReplaces: number;
  } = {
    get calls() {
      return state.calls;
    },
    get loadedSource() {
      return state.uri;
    },
    get overlappedReplaces() {
      return state.overlappedReplaces;
    },
    get playing() {
      return state.playing;
    },
    get currentTime() {
      return state.time;
    },
    get duration() {
      return state.duration;
    },
    get isLoaded() {
      if (!state.uri) return false;
      if (state.remainingUnloadPolls > 0) {
        state.remainingUnloadPolls -= 1;
        if (state.remainingUnloadPolls === 0) {
          state.duration = durationSec;
        }
        return false;
      }
      return true;
    },
    replace(source: string | { uri: string } | null) {
      state.calls.push('replace');
      // One native player: swapping the source mid-prepare means the previous
      // load is now polling `isLoaded` for someone else's file.
      if (state.remainingUnloadPolls > 0) {
        state.overlappedReplaces += 1;
      }
      const uri =
        typeof source === 'string'
          ? source
          : source && typeof source === 'object'
          ? source.uri
          : null;
      state.uri = uri;
      state.time = 0;
      state.playing = false;
      if (!uri) {
        state.duration = 0;
        state.remainingUnloadPolls = 0;
        return;
      }
      state.remainingUnloadPolls = unloadPolls;
      state.duration = unloadPolls === 0 ? durationSec : 0;
    },
    play() {
      state.calls.push('play');
      state.playing = true;
    },
    pause() {
      state.calls.push('pause');
      state.playing = false;
    },
    async seekTo(seconds: number) {
      state.calls.push(`seek:${seconds}`);
      state.time = seconds;
    },
    remove() {
      state.calls.push('remove');
      state.uri = null;
      state.playing = false;
    },
  };

  return player;
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>(resolve => {
    release = resolve;
  });
  return { promise, release };
}

function gateFirstCorrection() {
  const reached = deferred();
  const gate = deferred();
  let waiting = true;
  return {
    reached: reached.promise,
    release: gate.release,
    delayMs: async (ms: number) => {
      if (ms === 80 && waiting) {
        waiting = false;
        reached.release();
        await gate.promise;
      }
    },
  };
}

describe('createPlaybackEngine', () => {
  it('play → pause → seek → stop', async () => {
    const player = makeFakePlayer();
    const statuses: string[] = [];
    const engine = createPlaybackEngine({
      player,
      onStatusChange: s => statuses.push(s),
      delayMs: async () => undefined,
    });

    await engine.play('file:///take.m4a');
    expect(engine.getStatus()).toBe('playing');
    expect(engine.durationMs).toBe(2500);

    await engine.pause();
    expect(engine.getStatus()).toBe('paused');

    await engine.seek(1000);
    expect(engine.positionMs).toBe(1000);

    await engine.stop();
    expect(engine.getStatus()).toBe('idle');
    expect(statuses).toEqual(['playing', 'paused', 'idle']);
    expect(player.calls).toContain('replace');
    expect(player.calls).toContain('play');
    expect(player.calls).toContain('pause');
    expect(player.calls.some(c => c.startsWith('seek:'))).toBe(true);
    // stop must keep the player alive for later play()/delete→re-record cycles
    expect(player.calls).not.toContain('remove');
  });

  it('waits for isLoaded before play and emits non-zero duration', async () => {
    const player = makeFakePlayer({ unloadPolls: 3, durationSec: 4 });
    const positions: Array<[number, number]> = [];
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
      onPositionChange: (pos, dur) => positions.push([pos, dur]),
    });

    await engine.play('file:///take.m4a');
    expect(engine.getStatus()).toBe('playing');
    expect(engine.durationMs).toBe(4000);
    expect(player.calls.filter(c => c === 'play')).toHaveLength(1);
    expect(positions.some(([, dur]) => dur === 4000)).toBe(true);
  });

  it('rejects when play does not start and duration stays 0', async () => {
    const player = makeFakePlayer({ durationSec: 0 });
    // play() is a no-op for "corrupt" — stays not playing with 0 duration.
    player.play = () => {
      player.calls.push('play');
    };
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await expect(engine.play('file:///empty.m4a')).rejects.toThrow(
      /duration 0:00/,
    );
    expect(engine.getStatus()).toBe('idle');
  });

  it('allows play when duration is 0 but player starts (ADTS-style)', async () => {
    const player = makeFakePlayer({ durationSec: 0 });
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await engine.play('file:///adts.aac');
    expect(engine.getStatus()).toBe('playing');
    expect(player.calls).toContain('play');
  });

  it('rejects when load never completes', async () => {
    const player = makeFakePlayer();
    Object.defineProperty(player, 'isLoaded', {
      get: () => false,
      configurable: true,
    });
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
      loadTimeoutMs: 5,
    });

    await expect(engine.play('file:///missing.m4a')).rejects.toThrow(
      /failed to load/,
    );
    expect(player.calls).not.toContain('play');
  });

  it('stop then play reuses the same player', async () => {
    const player = makeFakePlayer();
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });
    await engine.play('file:///take.m4a');
    await engine.stop();
    await engine.play('file:///take2.m4a');
    expect(engine.getStatus()).toBe('playing');
    expect(player.calls.filter(c => c === 'remove')).toHaveLength(0);
  });

  it('pause then play same URI resumes without replace', async () => {
    const player = makeFakePlayer();
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await engine.play('file:///take.m4a');
    await engine.pause();
    // Simulate progress during play before pause.
    await player.seekTo(1.25);
    player.calls.length = 0;

    await engine.play('file:///take.m4a');
    expect(engine.getStatus()).toBe('playing');
    expect(player.calls).not.toContain('replace');
    expect(player.calls).toContain('play');
    expect(engine.positionMs).toBe(1250);
  });

  it('play different URI replaces after a prior take', async () => {
    const player = makeFakePlayer();
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await engine.play('file:///take-a.m4a');
    await engine.pause();
    player.calls.length = 0;

    await engine.play('file:///take-b.m4a');
    expect(player.calls[0]).toBe('replace');
    expect(engine.getStatus()).toBe('playing');
  });

  it('calls prepareAudioMode once', async () => {
    const player = makeFakePlayer();
    const prepareAudioMode = jest.fn(async () => undefined);
    const engine = createPlaybackEngine({
      player,
      prepareAudioMode,
      delayMs: async () => undefined,
    });
    await engine.play('file:///a.m4a');
    await engine.pause();
    await engine.play('file:///b.m4a');
    expect(prepareAudioMode).toHaveBeenCalledTimes(1);
  });

  it('load prepares URI without starting playback (Review scrub)', async () => {
    const player = makeFakePlayer({ durationSec: 3 });
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await engine.load('file:///take.m4a');
    expect(engine.getStatus()).toBe('idle');
    expect(engine.durationMs).toBe(3000);
    expect(player.calls).toContain('replace');
    expect(player.calls).not.toContain('play');

    await engine.seek(1500);
    expect(engine.positionMs).toBe(1500);

    player.calls.length = 0;
    await engine.play('file:///take.m4a');
    expect(player.calls).not.toContain('replace');
    expect(player.calls).toContain('play');
    expect(engine.positionMs).toBe(1500);
  });

  it('shares one replace across concurrent loads of the same URI', async () => {
    const player = makeFakePlayer({ unloadPolls: 3, durationSec: 3 });
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    // Scrubbing fires load() again while the first is still preparing.
    await Promise.all([
      engine.load('file:///take.m4a'),
      engine.load('file:///take.m4a'),
    ]);
    expect(player.calls.filter(c => c === 'replace')).toHaveLength(1);

    // A duplicate load after the seek must not replace (and reset) the take.
    await engine.seek(1500);
    await engine.load('file:///take.m4a');
    expect(player.calls.filter(c => c === 'replace')).toHaveLength(1);
    expect(engine.positionMs).toBe(1500);
  });

  it('queues concurrent loads of different URIs and settles on the last', async () => {
    const player = makeFakePlayer({ unloadPolls: 3, durationSec: 3 });
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await Promise.all([
      engine.load('file:///take-a.m4a'),
      engine.load('file:///take-b.m4a'),
    ]);

    // B must wait for A to finish preparing, or A's poll loop would resolve
    // against B's file and record A as the loaded URI.
    expect(player.overlappedReplaces).toBe(0);
    expect(player.calls.filter(c => c === 'replace')).toHaveLength(2);
    expect(player.loadedSource).toBe('file:///take-b.m4a');

    // The engine must agree with the player: B is loaded, so playing B does
    // not replace, and playing A does.
    player.calls.length = 0;
    await engine.play('file:///take-b.m4a');
    expect(player.calls).not.toContain('replace');

    player.calls.length = 0;
    await engine.play('file:///take-a.m4a');
    expect(player.calls).toContain('replace');
    expect(player.loadedSource).toBe('file:///take-a.m4a');
  });
  it('resume plays the loaded source without replace and keeps the seek offset', async () => {
    const player = makeFakePlayer({ durationSec: 3 });
    const statuses: string[] = [];
    const engine = createPlaybackEngine({
      player,
      onStatusChange: s => statuses.push(s),
      delayMs: async () => undefined,
    });

    await engine.load('file:///take.m4a');
    await engine.seek(1500);
    player.calls.length = 0;

    await engine.resume();

    expect(player.calls).not.toContain('replace');
    expect(player.calls).toContain('play');
    expect(engine.positionMs).toBe(1500);
    expect(engine.getStatus()).toBe('playing');
    expect(statuses).toEqual(['playing']);
  });

  it('resume with a target offset restores a seek dropped by native play', async () => {
    const player = makeFakePlayer({ durationSec: 3 });
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await engine.load('file:///take.m4a');
    await engine.seek(1500);
    player.play = () => {
      player.calls.push('play');
      void player.seekTo(0);
    };
    player.calls.length = 0;

    await engine.resume(500);

    expect(player.calls).not.toContain('replace');
    expect(player.calls).toContain('play');
    expect(player.calls).toContain('seek:0.5');
    expect(engine.positionMs).toBe(500);
    expect(engine.getStatus()).toBe('playing');
  });

  it.each([
    { targetMs: 4000, targetSec: 4 },
    { targetMs: 0, targetSec: 0 },
  ])(
    'resume with target $targetMs ms does not rewind normally advancing playback',
    async ({ targetMs, targetSec }) => {
      const player = makeFakePlayer({ durationSec: 20 });
      let position = 0;
      Object.defineProperty(player, 'currentTime', {
        get: () => position,
        configurable: true,
      });
      player.seekTo = async (seconds: number) => {
        player.calls.push(`seek:${seconds}`);
        position = seconds;
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: async ms => {
          if (player.playing) {
            position += ms / 1000;
          }
        },
      });

      await engine.load('file:///chapter.mp3');
      player.calls.length = 0;

      await engine.resume(targetMs, 'file:///chapter.mp3');

      expect(player.calls.filter(c => c.startsWith('seek:'))).toEqual([
        `seek:${targetSec}`,
      ]);
      expect(player.currentTime).toBeCloseTo(targetSec + 0.16, 5);
      expect(engine.getStatus()).toBe('playing');
    },
  );

  it.each([
    { targetMs: 4000, targetSec: 4, droppedTo: 0 },
    { targetMs: 0, targetSec: 0, droppedTo: 1 },
  ])(
    'resume corrects a dropped seek at $targetMs ms once without rewinding subsequent progress',
    async ({ targetMs, targetSec, droppedTo }) => {
      const player = makeFakePlayer({ durationSec: 20 });
      let position = 0;
      Object.defineProperty(player, 'currentTime', {
        get: () => position,
        configurable: true,
      });
      player.seekTo = async (seconds: number) => {
        player.calls.push(`seek:${seconds}`);
        position = seconds;
      };
      const nativePlay = player.play.bind(player);
      player.play = () => {
        nativePlay();
        position = droppedTo;
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: async ms => {
          if (player.playing) {
            position += ms / 1000;
          }
        },
      });

      await engine.load('file:///chapter.mp3');
      player.calls.length = 0;

      await engine.resume(targetMs, 'file:///chapter.mp3');

      expect(player.calls.filter(c => c.startsWith('seek:'))).toEqual([
        `seek:${targetSec}`,
        `seek:${targetSec}`,
      ]);
      expect(player.currentTime).toBeCloseTo(targetSec + 0.08, 5);
      expect(engine.getStatus()).toBe('playing');
    },
  );

  it('resume restores a target offset dropped on the second check (late drop)', async () => {
    const player = makeFakePlayer({ durationSec: 20 });
    let position = 0;
    let delayCount = 0;
    Object.defineProperty(player, 'currentTime', {
      get: () => position,
      configurable: true,
    });
    player.seekTo = async (seconds: number) => {
      player.calls.push(`seek:${seconds}`);
      position = seconds;
    };
    const engine = createPlaybackEngine({
      player,
      delayMs: async ms => {
        if (!player.playing) return;
        delayCount += 1;
        if (delayCount === 1) {
          position += ms / 1000;
        } else if (delayCount === 2) {
          position = 0;
        }
      },
    });

    await engine.load('file:///chapter.mp3');
    player.calls.length = 0;

    await engine.resume(4000, 'file:///chapter.mp3');

    expect(player.calls.filter(c => c.startsWith('seek:'))).toEqual([
      'seek:4',
      'seek:4',
    ]);
    expect(engine.positionMs).toBe(4000);
    expect(engine.getStatus()).toBe('playing');
  });

  it('resume does not rewind legitimately advancing playback when correction callback runs late', async () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const player = makeFakePlayer({ durationSec: 20 });
      let position = 0;
      Object.defineProperty(player, 'currentTime', {
        get: () => position,
        configurable: true,
      });
      player.seekTo = async (seconds: number) => {
        player.calls.push(`seek:${seconds}`);
        position = seconds;
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: async () => {
          if (player.playing) {
            const actualMs = 480;
            now += actualMs;
            position += actualMs / 1000;
          }
        },
      });

      await engine.load('file:///chapter.mp3');
      player.calls.length = 0;

      await engine.resume(4000, 'file:///chapter.mp3');

      expect(player.calls.filter(c => c.startsWith('seek:'))).toEqual([
        'seek:4',
      ]);
      expect(player.currentTime).toBeCloseTo(4.96, 5);
      expect(engine.getStatus()).toBe('playing');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('resume resets elapsed-time window after a corrective seek', async () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const player = makeFakePlayer({ durationSec: 20 });
      let position = 0;
      let delayCount = 0;
      Object.defineProperty(player, 'currentTime', {
        get: () => position,
        configurable: true,
      });
      player.seekTo = async (seconds: number) => {
        player.calls.push(`seek:${seconds}`);
        position = seconds;
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: async ms => {
          if (!player.playing) return;
          delayCount += 1;
          if (delayCount === 1) {
            // Late first check where native dropped back to 0 -> triggers correction.
            now += 480;
            position = 0;
          } else if (delayCount === 2) {
            // Normal second check with an abnormal jump -> must still correct
            // because the elapsed anchor reset after the first correction.
            now += ms;
            position = 4.5;
          }
        },
      });

      await engine.load('file:///chapter.mp3');
      player.calls.length = 0;

      await engine.resume(4000, 'file:///chapter.mp3');

      expect(player.calls.filter(c => c.startsWith('seek:'))).toEqual([
        'seek:4',
        'seek:4',
        'seek:4',
      ]);
      expect(engine.positionMs).toBe(4000);
      expect(engine.getStatus()).toBe('playing');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it.each([
    { label: 'with target offset', positionMs: 4000 },
    { label: 'without target offset', positionMs: undefined },
  ])(
    'resume $label rejects when loaded player does not start and duration stays 0',
    async ({ positionMs }) => {
      const player = makeFakePlayer({ durationSec: 0 });
      player.play = () => {
        player.calls.push('play');
      };
      const onStatusChange = jest.fn();
      const engine = createPlaybackEngine({
        player,
        onStatusChange,
        delayMs: async () => undefined,
      });

      await engine.load('file:///empty.m4a');
      await expect(
        engine.resume(positionMs, 'file:///empty.m4a'),
      ).rejects.toThrow(/duration 0:00/);
      expect(engine.getStatus()).toBe('idle');
      expect(onStatusChange).not.toHaveBeenCalledWith('playing');
    },
  );

  it.each([
    { label: 'with target offset', positionMs: 4000 },
    { label: 'without target offset', positionMs: undefined },
  ])(
    'resume $label allows playback when duration is 0 but player starts (ADTS-style)',
    async ({ positionMs }) => {
      const player = makeFakePlayer({ durationSec: 0 });
      const engine = createPlaybackEngine({
        player,
        delayMs: async () => undefined,
      });

      await engine.load('file:///adts.aac');
      await engine.resume(positionMs, 'file:///adts.aac');
      expect(engine.getStatus()).toBe('playing');
      expect(player.calls).toContain('play');
    },
  );

  it('only the latest same-URI resume may correct the offset or report playing', async () => {
    const uri = 'file:///take.m4a';
    const player = makeFakePlayer();
    const first = gateFirstCorrection();
    const onStatusChange = jest.fn();
    const onPositionChange = jest.fn();
    const engine = createPlaybackEngine({
      player,
      delayMs: first.delayMs,
      onStatusChange,
      onPositionChange,
    });

    await engine.load(uri);
    const previous = engine.resume(500, uri);
    await first.reached;
    await engine.resume(1500, uri);
    const calls = [...player.calls];
    const positionUpdates = onPositionChange.mock.calls.length;

    first.release();
    await previous;

    expect(player.calls).toEqual(calls);
    expect(player.calls.filter(call => call === 'replace')).toHaveLength(1);
    expect(engine.positionMs).toBe(1500);
    expect(onStatusChange.mock.calls).toEqual([['playing']]);
    expect(onPositionChange).toHaveBeenCalledTimes(positionUpdates);
  });

  it('Pause stops native playback during a resume correction delay', async () => {
    const uri = 'file:///take.m4a';
    const player = makeFakePlayer();
    const first = gateFirstCorrection();
    const onStatusChange = jest.fn();
    const engine = createPlaybackEngine({
      player,
      delayMs: first.delayMs,
      onStatusChange,
    });

    await engine.load(uri);
    const resuming = engine.resume(500, uri);
    await first.reached;
    expect(player.playing).toBe(true);
    expect(engine.getStatus()).toBe('idle');
    await engine.pause();
    // A changed native offset must not prompt a late correction after Pause.
    await player.seekTo(1);
    const calls = [...player.calls];

    first.release();
    await resuming;

    expect(player.playing).toBe(false);
    expect(player.calls).toContain('pause');
    expect(player.calls).toEqual(calls);
    expect(engine.positionMs).toBe(1000);
    expect(engine.getStatus()).toBe('paused');
    expect(onStatusChange.mock.calls).toEqual([['paused']]);
  });

  it('Pause invalidates resume before the pre-play seek completes', async () => {
    const uri = 'file:///take.m4a';
    const player = makeFakePlayer();
    const seekReached = deferred();
    const seekGate = deferred();
    const nativeSeek = player.seekTo.bind(player);
    player.seekTo = async seconds => {
      seekReached.release();
      await seekGate.promise;
      await nativeSeek(seconds);
    };
    const onStatusChange = jest.fn();
    const engine = createPlaybackEngine({ player, onStatusChange });

    await engine.load(uri);
    const resuming = engine.resume(500, uri);
    await seekReached.promise;
    await engine.pause();
    seekGate.release();
    await resuming;

    expect(player.calls).not.toContain('play');
    expect(player.playing).toBe(false);
    expect(engine.getStatus()).toBe('idle');
    expect(onStatusChange).not.toHaveBeenCalled();
  });

  it('keeps the latest offset when an older corrective seek already reached native', async () => {
    const uri = 'file:///take.m4a';
    const player = makeFakePlayer();
    const nativeSeek = player.seekTo.bind(player);
    const correctiveStarted = deferred();
    const correctiveGate = deferred();
    const onStatusChange = jest.fn();
    let firstOffsetSeeks = 0;
    player.seekTo = async seconds => {
      if (seconds === 0.5 && ++firstOffsetSeeks === 2) {
        correctiveStarted.release();
        await correctiveGate.promise;
      }
      await nativeSeek(seconds);
    };
    const nativePlay = player.play.bind(player);
    player.play = () => {
      nativePlay();
      // Simulate the native player dropping only the first pre-play seek.
      if (firstOffsetSeeks === 1) void nativeSeek(0);
    };
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
      onStatusChange,
    });

    await engine.load(uri);
    const previous = engine.resume(500, uri);
    await correctiveStarted.promise;
    const latest = engine.resume(1500, uri);
    // Let the latest command run through its awaits and reach the seek queue.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(player.calls).not.toContain('seek:1.5');
    correctiveGate.release();
    await Promise.all([previous, latest]);

    expect(player.calls.at(-2)).toBe('seek:1.5');
    expect(player.calls.at(-1)).toBe('play');
    expect(engine.positionMs).toBe(1500);
    expect(onStatusChange.mock.calls).toEqual([['playing']]);
  });

  it('rapid waveform scrubs supersede an old offset without cancelling initial play', async () => {
    const uri = 'file:///take.m4a';
    const player = makeFakePlayer();
    const first = gateFirstCorrection();
    const onStatusChange = jest.fn();
    const onPositionChange = jest.fn();
    const engine = createPlaybackEngine({
      player,
      delayMs: first.delayMs,
      onStatusChange,
      onPositionChange,
    });

    await engine.load(uri);
    const starting = engine.resume(500, uri);
    await first.reached;
    onPositionChange.mockClear();
    await Promise.all([engine.seek(1000), engine.seek(1500)]);
    expect(player.calls).not.toContain('seek:1');
    expect(onPositionChange.mock.calls).toEqual([[1500, 2500]]);
    const calls = [...player.calls];
    first.release();
    await starting;

    expect(player.calls).toEqual(calls);
    expect(engine.positionMs).toBe(1500);
    expect(engine.getStatus()).toBe('playing');
    expect(onStatusChange.mock.calls).toEqual([['playing']]);
  });

  it.each(['scrub', 'Stop'] as const)(
    'applies %s after an already-issued corrective seek',
    async action => {
      const uri = 'file:///take.m4a';
      const player = makeFakePlayer();
      const nativeSeek = player.seekTo.bind(player);
      const correctiveStarted = deferred();
      const correctiveGate = deferred();
      let firstOffsetSeeks = 0;
      player.seekTo = async seconds => {
        if (seconds === 0.5 && ++firstOffsetSeeks === 2) {
          correctiveStarted.release();
          await correctiveGate.promise;
        }
        await nativeSeek(seconds);
      };
      const nativePlay = player.play.bind(player);
      player.play = () => {
        nativePlay();
        void nativeSeek(0);
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: async () => undefined,
      });

      await engine.load(uri);
      const starting = engine.resume(500, uri);
      await correctiveStarted.promise;
      const calls = [...player.calls];
      const latest = action === 'Stop' ? engine.stop() : engine.seek(1500);
      // Stop pauses immediately, but its reset (like a scrub) waits its turn.
      if (action === 'Stop') expect(player.playing).toBe(false);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(player.calls).toEqual(
        action === 'Stop' ? [...calls, 'pause'] : calls,
      );
      correctiveGate.release();
      await Promise.all([starting, latest]);

      expect(player.calls.at(-1)).toBe(
        action === 'Stop' ? 'seek:0' : 'seek:1.5',
      );
      expect(engine.positionMs).toBe(action === 'Stop' ? 0 : 1500);
      expect(engine.getStatus()).toBe(action === 'Stop' ? 'idle' : 'playing');
    },
  );

  it.each(['play', 'resume'] as const)(
    '%s waits to start at the latest queued seek position',
    async method => {
      const uri = 'file:///take.m4a';
      const player = makeFakePlayer();
      const nativeSeek = player.seekTo.bind(player);
      const reached = deferred();
      const gate = deferred();
      player.seekTo = async seconds => {
        if (seconds === 1) {
          reached.release();
          await gate.promise;
        }
        await nativeSeek(seconds);
      };
      const nativePlay = player.play.bind(player);
      const startPositions: number[] = [];
      player.play = () => {
        startPositions.push(player.currentTime);
        nativePlay();
      };
      const engine = createPlaybackEngine({
        player,
        delayMs: async () => undefined,
      });
      await engine.load(uri);

      const first = engine.seek(1000);
      await reached.promise;
      const latest = engine.seek(1500);
      const playing =
        method === 'play' ? engine.play(uri) : engine.resume(undefined, uri);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(startPositions).toEqual([]);
      gate.release();
      await Promise.all([first, latest, playing]);

      expect(startPositions).toEqual([1.5]);
      expect(player.calls.filter(call => call === 'replace')).toHaveLength(1);
      expect(engine.getStatus()).toBe('playing');
    },
  );

  it('resume with an expected URI reloads and seeks when native is unloaded', async () => {
    const player = makeFakePlayer({ durationSec: 3 });
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await engine.load('file:///take.m4a');
    player.replace(null);
    player.calls.length = 0;

    await engine.resume(500, 'file:///take.m4a');

    expect(player.calls[0]).toBe('replace');
    expect(player.calls).toContain('seek:0.5');
    expect(player.calls).toContain('play');
    expect(engine.positionMs).toBe(500);
    expect(engine.getStatus()).toBe('playing');
  });

  it('resume after pause returns to playing and keeps position', async () => {
    const player = makeFakePlayer();
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await engine.play('file:///take.m4a');
    await engine.pause();
    await player.seekTo(1.25);
    player.calls.length = 0;

    await engine.resume();

    expect(engine.getStatus()).toBe('playing');
    expect(player.calls).not.toContain('replace');
    expect(engine.positionMs).toBe(1250);
  });

  it('resume waits for a queued load to finish before playing', async () => {
    const player = makeFakePlayer({ unloadPolls: 3, durationSec: 3 });
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    const loading = engine.load('file:///take-a.m4a');
    const resuming = engine.resume();
    await Promise.all([loading, resuming]);

    // play must come after the replace has finished preparing, never mid-swap.
    expect(player.calls).toEqual(['replace', 'play']);
    expect(player.loadedSource).toBe('file:///take-a.m4a');
    expect(engine.getStatus()).toBe('playing');
  });

  it('resume rejects when nothing is loaded', async () => {
    const player = makeFakePlayer();
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await expect(engine.resume()).rejects.toThrow(/Nothing is loaded/);
    expect(player.calls).not.toContain('play');
    expect(engine.getStatus()).toBe('idle');
  });

  it('cancels a stale resume when a newer load starts mid-resume', async () => {
    const player = makeFakePlayer({ durationSec: 3 });
    const statuses: string[] = [];
    const delayReleases: Array<() => void> = [];
    const engine = createPlaybackEngine({
      player,
      onStatusChange: s => statuses.push(s),
      delayMs: () =>
        new Promise<void>(resolve => {
          delayReleases.push(resolve);
        }),
    });

    await engine.load('file:///take-a.m4a');
    const resuming = engine.resume(500);

    // Wait until resume has played and parked on the first post-play delay.
    await new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (delayReleases.length > 0 && player.calls.includes('play')) {
          resolve();
          return;
        }
        if (Date.now() - started > 2000) {
          reject(new Error('resume never reached post-play delay'));
          return;
        }
        setImmediate(tick);
      };
      tick();
    });

    await engine.load('file:///take-b.m4a');
    expect(player.loadedSource).toBe('file:///take-b.m4a');

    const playCallsBeforeRelease = player.calls.filter(
      c => c === 'play',
    ).length;
    // Drain every delayed tick the stale resume may still be waiting on.
    while (delayReleases.length > 0) {
      const release = delayReleases.shift()!;
      release();
      await new Promise<void>(r => setImmediate(r));
    }
    await resuming;

    expect(player.calls.filter(c => c === 'play').length).toBe(
      playCallsBeforeRelease,
    );
    expect(player.loadedSource).toBe('file:///take-b.m4a');
    // Stale resume must not promote status to playing after B replaced A.
    expect(statuses).not.toContain('playing');
    expect(engine.getStatus()).toBe('idle');
  });

  it('Stop still reports idle when the next URI is only being prepared', async () => {
    const player = makeFakePlayer();
    const seekGate = deferred();
    const nativeSeek = player.seekTo.bind(player);
    player.seekTo = async seconds => {
      await seekGate.promise;
      await nativeSeek(seconds);
    };
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await engine.play('file:///take-a.m4a');
    const stopping = engine.stop();
    await engine.load('file:///take-b.m4a');
    seekGate.release();
    await stopping;

    expect(player.loadedSource).toBe('file:///take-b.m4a');
    expect(player.playing).toBe(false);
    expect(engine.getStatus()).toBe('idle');
  });

  it('stop during play load prevents player.play and late playing status', async () => {
    const player = makeFakePlayer({ unloadPolls: 3, durationSec: 3 });
    const statuses: string[] = [];
    const delayReleases: Array<() => void> = [];
    const engine = createPlaybackEngine({
      player,
      onStatusChange: s => statuses.push(s),
      delayMs: () =>
        new Promise<void>(resolve => {
          delayReleases.push(resolve);
        }),
    });

    const playing = engine.play('file:///take.m4a');

    await new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (player.calls.includes('replace') && delayReleases.length > 0) {
          resolve();
          return;
        }
        if (Date.now() - started > 2000) {
          reject(new Error('play load never entered waitUntilLoaded'));
          return;
        }
        setImmediate(tick);
      };
      tick();
    });

    await engine.stop();
    while (delayReleases.length > 0) {
      const release = delayReleases.shift()!;
      release();
      await new Promise<void>(r => setImmediate(r));
    }
    await playing;

    expect(player.calls).not.toContain('play');
    expect(statuses).not.toContain('playing');
    expect(engine.getStatus()).toBe('idle');
  });

  it('stop during post-play settle prevents late playing status', async () => {
    const player = makeFakePlayer({ durationSec: 3 });
    const statuses: string[] = [];
    const delayReleases: Array<() => void> = [];
    const engine = createPlaybackEngine({
      player,
      onStatusChange: s => statuses.push(s),
      delayMs: () =>
        new Promise<void>(resolve => {
          delayReleases.push(resolve);
        }),
    });

    const playing = engine.play('file:///take.m4a');

    await new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (delayReleases.length > 0 && player.calls.includes('play')) {
          resolve();
          return;
        }
        if (Date.now() - started > 2000) {
          reject(new Error('play never reached post-play delay'));
          return;
        }
        setImmediate(tick);
      };
      tick();
    });

    await engine.stop();
    while (delayReleases.length > 0) {
      const release = delayReleases.shift()!;
      release();
      await new Promise<void>(r => setImmediate(r));
    }
    await playing;

    expect(statuses).not.toContain('playing');
    expect(engine.getStatus()).toBe('idle');
  });

  it('stop cancels an in-flight resume before late playing status', async () => {
    const player = makeFakePlayer({ durationSec: 3 });
    const statuses: string[] = [];
    const delayReleases: Array<() => void> = [];
    const engine = createPlaybackEngine({
      player,
      onStatusChange: s => statuses.push(s),
      delayMs: () =>
        new Promise<void>(resolve => {
          delayReleases.push(resolve);
        }),
    });

    await engine.load('file:///take.m4a');
    // Instant delay for the load path above; gate resume's post-play delays.
    const resuming = engine.resume(500);

    await new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (delayReleases.length > 0 && player.calls.includes('play')) {
          resolve();
          return;
        }
        if (Date.now() - started > 2000) {
          reject(new Error('resume never reached post-play delay'));
          return;
        }
        setImmediate(tick);
      };
      tick();
    });

    await engine.stop();
    while (delayReleases.length > 0) {
      const release = delayReleases.shift()!;
      release();
      await new Promise<void>(r => setImmediate(r));
    }
    await resuming;

    expect(statuses).not.toContain('playing');
    expect(engine.getStatus()).toBe('idle');
  });

  it('pause racing after resume correction does not lose to a late playing status', async () => {
    const uri = 'file:///take.m4a';
    const player = makeFakePlayer({ durationSec: 3 });
    const statuses: string[] = [];
    const secondReached = deferred();
    const secondGate = deferred();
    let correctionDelays = 0;
    const engine = createPlaybackEngine({
      player,
      onStatusChange: s => statuses.push(s),
      delayMs: ms => {
        if (ms === 80 && ++correctionDelays === 2) {
          secondReached.release();
          return secondGate.promise;
        }
        return Promise.resolve();
      },
    });

    await engine.load(uri);
    const resuming = engine.resume(500, uri);
    await secondReached.promise;

    secondGate.release();
    const pausing = Promise.resolve().then(() => engine.pause());
    await Promise.all([resuming, pausing]);

    expect(engine.getStatus()).toBe('paused');
    expect(statuses.at(-1)).toBe('paused');
  });

  it.each([
    { label: 'with target offset', positionMs: 500 },
    { label: 'without target offset', positionMs: undefined },
  ])(
    'does not report playing again when the track finishes during resume $label startup',
    async ({ positionMs }) => {
      const uri = 'file:///short.m4a';
      // Zero duration makes the no-offset resume wait on its startup probe.
      const player = makeFakePlayer({ durationSec: 0 });
      const nativePlay = player.play.bind(player);
      player.play = () => {
        nativePlay();
        player.pause();
      };
      const reached = deferred();
      const gate = deferred();
      const onStatusChange = jest.fn();
      const engine = createPlaybackEngine({
        player,
        delayMs: async () => {
          reached.release();
          await gate.promise;
        },
        onStatusChange,
      });
      await engine.load(uri);
      const resuming = engine.resume(positionMs, uri);
      await reached.promise;

      engine.finish();
      const calls = [...player.calls];
      gate.release();
      await resuming;

      expect(onStatusChange).not.toHaveBeenCalled();
      expect(player.calls).toEqual(calls);
      expect(engine.getStatus()).toBe('idle');
    },
  );

  it("an earlier playback's finish does not cancel a newer one still loading", async () => {
    const player = makeFakePlayer();
    const reached = deferred();
    const gate = deferred();
    let gated = false;
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => {
        if (!gated) return;
        reached.release();
        await gate.promise;
      },
    });
    await engine.play('file:///take-a.m4a');
    let loaded = false;
    Object.defineProperty(player, 'isLoaded', { get: () => loaded });
    gated = true;
    const next = engine.play('file:///take-b.m4a');
    await reached.promise;

    engine.finish();
    loaded = true;
    gate.release();
    await next;

    expect(player.loadedSource).toBe('file:///take-b.m4a');
    expect(player.playing).toBe(true);
    expect(engine.getStatus()).toBe('playing');
  });

  describe('while Stop waits behind an issued seek', () => {
    async function stopBehindSeek() {
      const uri = 'file:///take.m4a';
      const player = makeFakePlayer();
      const nativeSeek = player.seekTo.bind(player);
      const reached = deferred();
      const gate = deferred();
      player.seekTo = async seconds => {
        if (seconds === 1) {
          reached.release();
          await gate.promise;
        }
        await nativeSeek(seconds);
      };
      const statuses: string[] = [];
      const engine = createPlaybackEngine({
        player,
        delayMs: async () => undefined,
        onStatusChange: s => statuses.push(s),
      });
      await engine.play(uri);
      const seeking = engine.seek(1000);
      await reached.promise;
      const stopping = engine.stop();
      const settle = async () => {
        gate.release();
        await Promise.all([seeking, stopping]);
      };
      return { uri, player, engine, statuses, settle };
    }

    it('a redundant Pause does not cancel it', async () => {
      const { player, engine, statuses, settle } = await stopBehindSeek();
      const pausing = engine.pause();
      await settle();
      await pausing;

      expect(player.calls.at(-1)).toBe('seek:0');
      expect(engine.positionMs).toBe(0);
      expect(engine.getStatus()).toBe('idle');
      expect(statuses).toEqual(['playing', 'idle']);
    });

    it('a later Play takes over, and can be paused', async () => {
      const { uri, player, engine, statuses, settle } = await stopBehindSeek();
      const playing = engine.play(uri);
      await settle();
      await playing;

      expect(player.playing).toBe(true);
      expect(statuses).not.toContain('idle');
      expect(engine.getStatus()).toBe('playing');
      await engine.pause();
      expect(engine.getStatus()).toBe('paused');
    });

    it('a later scrub owns the position', async () => {
      const { player, engine, settle } = await stopBehindSeek();
      const scrubbing = engine.seek(1500);
      const pausing = engine.pause();
      await settle();
      await Promise.all([scrubbing, pausing]);

      expect(player.calls).not.toContain('seek:0');
      expect(engine.positionMs).toBe(1500);
      expect(engine.getStatus()).toBe('idle');
    });
  });

  it('timed resume exited early by a scrub still gives unsupported-duration media startup grace', async () => {
    const uri = 'file:///adts.aac';
    const player = makeFakePlayer({ durationSec: 0 });
    let playing = false;
    let postPlayDelayMs = 0;
    Object.defineProperty(player, 'playing', {
      get: () => playing,
      configurable: true,
    });
    player.play = () => {
      player.calls.push('play');
    };
    const firstReached = deferred();
    const firstGate = deferred();
    let gated = false;
    const engine = createPlaybackEngine({
      player,
      delayMs: async ms => {
        if (ms === 80 && !gated) {
          gated = true;
          firstReached.release();
          await firstGate.promise;
        }
        postPlayDelayMs += ms;
        if (postPlayDelayMs >= 100) {
          playing = true;
        }
      },
    });

    await engine.load(uri);
    const resuming = engine.resume(4000, uri);
    await firstReached.promise;
    await engine.seek(6000);
    firstGate.release();
    await resuming;

    expect(postPlayDelayMs).toBeGreaterThanOrEqual(100);
    expect(engine.positionMs).toBe(6000);
    expect(engine.getStatus()).toBe('playing');
  });
});
