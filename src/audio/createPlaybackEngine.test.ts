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

  it('pause during play load prevents player.play and late playing status without seeking to 0', async () => {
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

    await engine.pause({ cancelPending: true });
    while (delayReleases.length > 0) {
      const release = delayReleases.shift()!;
      release();
      await new Promise<void>(r => setImmediate(r));
    }
    await playing;

    expect(player.calls).not.toContain('play');
    expect(player.calls).not.toContain('seek:0');
    expect(statuses).not.toContain('playing');
    expect(engine.getStatus()).toBe('idle');

    // Explicit Play on return starts normally.
    const replay = engine.play('file:///take.m4a');
    await new Promise<void>(r => setImmediate(r));
    while (delayReleases.length > 0) {
      const release = delayReleases.shift()!;
      release();
      await new Promise<void>(r => setImmediate(r));
    }
    await replay;
    expect(engine.getStatus()).toBe('playing');
  });

  it('pause during post-play settle silences audio and keeps position', async () => {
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

    await engine.pause({ cancelPending: true });
    while (delayReleases.length > 0) {
      const release = delayReleases.shift()!;
      release();
      await new Promise<void>(r => setImmediate(r));
    }
    await playing;

    expect(player.calls).toContain('pause');
    expect(player.calls).not.toContain('seek:0');
    expect(statuses).not.toContain('playing');
    expect(engine.getStatus()).toBe('paused');
  });

  it('pause cancels an in-flight resume before late playing status and preserves position', async () => {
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

    await engine.pause({ cancelPending: true });
    while (delayReleases.length > 0) {
      const release = delayReleases.shift()!;
      release();
      await new Promise<void>(r => setImmediate(r));
    }
    await resuming;

    expect(player.calls).not.toContain('seek:0');
    expect(statuses).not.toContain('playing');
    expect(engine.getStatus()).toBe('paused');
    expect(engine.positionMs).toBe(500);
  });

  it('pause cancels a resume from paused that is still awaiting its pre-play seek', async () => {
    const player = makeFakePlayer({ durationSec: 3 });
    const engine = createPlaybackEngine({
      player,
      delayMs: async () => undefined,
    });

    await engine.play('file:///take.m4a');
    await engine.pause();
    player.calls.length = 0;

    let releaseSeek!: () => void;
    const seekStarted = new Promise<void>(started => {
      player.seekTo = () =>
        new Promise<void>(resolve => {
          releaseSeek = resolve;
          started();
        });
    });
    const resuming = engine.resume(500);
    await seekStarted;

    // Only the in-flight resume tells pause there is anything to cancel.
    expect(engine.getStatus()).toBe('paused');
    expect(player.playing).toBe(false);

    await engine.pause({ cancelPending: true });
    releaseSeek();
    await resuming;

    expect(player.calls).not.toContain('play');
    expect(engine.getStatus()).toBe('paused');
  });

  it('ordinary pause does not cancel an in-flight play load', async () => {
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

    await engine.pause();
    while (delayReleases.length > 0) {
      const release = delayReleases.shift()!;
      release();
      await new Promise<void>(r => setImmediate(r));
    }
    await playing;

    expect(statuses).toContain('playing');
    expect(engine.getStatus()).toBe('playing');
  });

  it('pause is a no-op when already idle or paused with nothing in flight', async () => {
    const player = makeFakePlayer({ durationSec: 3 });
    const statuses: string[] = [];
    const engine = createPlaybackEngine({
      player,
      onStatusChange: s => statuses.push(s),
      delayMs: async () => undefined,
    });

    await engine.pause();
    expect(player.calls).toEqual([]);
    expect(statuses).toEqual([]);

    await engine.play('file:///take.m4a');
    await player.seekTo(1.2);
    await engine.pause();
    player.calls.length = 0;
    statuses.length = 0;

    await engine.pause();
    expect(player.calls).toEqual([]);
    expect(statuses).toEqual([]);
    expect(engine.getStatus()).toBe('paused');
    expect(engine.positionMs).toBe(1200);
  });
});
