import { act, renderHook } from '@testing-library/react-native';
import { usePressProgress } from './usePressProgress';
import { mockPreferenceStore } from '../test/mocks/preferenceStore';

jest.mock('../services/storage', () => ({
  kvStorage: {
    getItemSync: jest.fn(),
    setItemSync: jest.fn(),
  },
}));

describe('usePressProgress', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPreferenceStore();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('stays down after pressOut when active latches it (Android press order)', async () => {
    // Key and other tactile controls drive this hook with `active` while
    // latched. toHaveAnimatedStyle on Key cannot catch a regression that
    // drops `active` from `down` under the Reanimated Jest mock (#1025).
    jest.useFakeTimers();
    const { result, rerender } = await renderHook(
      ({ active }: { active: boolean }) => usePressProgress(active),
      { initialProps: { active: false } },
    );

    await act(() => {
      result.current.onPressIn();
    });
    // Latch on (e.g. Play toggled on) before press-out lands.
    await rerender({ active: true });
    await act(() => {
      result.current.onPressOut();
      // Release animation is motion.releaseMs (180); overshoot past settle.
      jest.advanceTimersByTime(500);
    });

    expect(result.current.down).toBe(true);
    expect(result.current.progress.value).toBe(1);
  });
});
