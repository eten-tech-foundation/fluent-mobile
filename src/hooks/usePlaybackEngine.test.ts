import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { NativePlaybackSample } from './playbackStatusGuards';
import { usePlaybackEngine } from './usePlaybackEngine';

let mockEmit: (sample: NativePlaybackSample) => void = () => undefined;
jest.mock('expo', () => ({
  useEventListener: (
    _player: unknown,
    _event: string,
    listener: (sample: NativePlaybackSample) => void,
  ) => {
    mockEmit = listener;
  },
}));

const mockPlayer = {
  isLoaded: true,
  playing: false,
  currentTime: 0,
  duration: 1,
  replace: jest.fn(),
  play: jest.fn(),
  pause: jest.fn(),
  seekTo: jest.fn(async () => undefined),
  remove: jest.fn(),
};
jest.mock('expo-audio', () => ({
  createAudioPlayer: () => mockPlayer,
  setAudioModeAsync: async () => undefined,
}));

describe('usePlaybackEngine', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('stays idle when the track finishes during the startup checks', async () => {
    const { result } = await renderHook(() => usePlaybackEngine());
    await act(async () => {
      await result.current.load('file:///short.m4a');
    });

    let resuming!: Promise<void>;
    await act(async () => {
      resuming = result.current.resume(900, 'file:///short.m4a');
    });
    await waitFor(() => expect(mockPlayer.play).toHaveBeenCalledTimes(1));
    await act(async () => {
      mockEmit({ currentTime: 0.95, duration: 1, playing: true });
      mockEmit({
        currentTime: 1,
        duration: 1,
        playing: false,
        didJustFinish: true,
      });
    });
    expect(result.current.status).toBe('idle');

    await act(async () => {
      await resuming;
    });
    expect(result.current.status).toBe('idle');
  });
});
