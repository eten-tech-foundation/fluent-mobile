import React from 'react';
import { Platform } from 'react-native';
import { renderHook as renderHookBase } from '@testing-library/react-native';
import * as Haptics from 'expo-haptics';
import { TICK_THROTTLE_MS, useHaptics } from './useHaptics';
import { setMicActive } from '../audio/micActivity';
import { UiVersionOverride } from '../theme/useTheme';
import { UiVersionPreferenceProvider } from '../theme/UiVersionPreferenceProvider';
import { mockPreferenceStore } from '../test/mocks/preferenceStore';

jest.mock('expo-haptics', () => ({
  AndroidHaptics: {
    Virtual_Key: 'virtual-key',
    Toggle_On: 'toggle-on',
    Toggle_Off: 'toggle-off',
    Drag_Start: 'drag-start',
    Gesture_End: 'gesture-end',
    Long_Press: 'long-press',
    Segment_Tick: 'segment-tick',
    Confirm: 'confirm',
  },
  performAndroidHapticsAsync: jest.fn(() => Promise.resolve()),
}));

jest.mock('../services/storage', () => ({
  kvStorage: {
    getItemSync: jest.fn(),
    setItemSync: jest.fn(),
  },
}));

function renderHook<T>(
  callback: () => T,
  options?: { wrapper: React.ComponentType<{ children: React.ReactNode }> },
) {
  const Scope = options?.wrapper;
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <UiVersionPreferenceProvider>
      {Scope ? <Scope>{children}</Scope> : children}
    </UiVersionPreferenceProvider>
  );
  return renderHookBase(callback, { wrapper });
}

const perform = jest.mocked(Haptics.performAndroidHapticsAsync);

describe('useHaptics', () => {
  afterEach(() => jest.restoreAllMocks());

  beforeEach(() => {
    jest.clearAllMocks();
    mockPreferenceStore();
    setMicActive('test', false);
    setMicActive('other', false);
  });

  it('is a no-op in Legacy', async () => {
    const { result } = await renderHook(() => useHaptics(), {
      wrapper: ({ children }) => (
        <UiVersionOverride value="legacy">{children}</UiVersionOverride>
      ),
    });
    result.current.press();
    expect(perform).not.toHaveBeenCalled();
  });

  it('fires the virtual key haptic in Next', async () => {
    const { result } = await renderHook(() => useHaptics());
    result.current.press();
    expect(perform).toHaveBeenCalledWith('virtual-key');
  });

  it('maps toggle to the on and off haptics in Next', async () => {
    const { result } = await renderHook(() => useHaptics());
    result.current.toggle(true);
    result.current.toggle(false);
    expect(perform.mock.calls.map(call => call[0])).toEqual([
      'toggle-on',
      'toggle-off',
    ]);
  });

  it('maps a drag pick-up and drop to the drag haptics in Next', async () => {
    jest.spyOn(Platform, 'Version', 'get').mockReturnValue(34);
    const { result } = await renderHook(() => useHaptics());
    result.current.dragStart();
    result.current.dragEnd();
    expect(perform.mock.calls.map(call => call[0])).toEqual([
      'drag-start',
      'gesture-end',
    ]);
  });

  it('falls back to haptics older Android has for a drag', async () => {
    jest.spyOn(Platform, 'Version', 'get').mockReturnValue(29);
    const { result } = await renderHook(() => useHaptics());
    result.current.dragStart();
    result.current.dragEnd();
    expect(perform.mock.calls.map(call => call[0])).toEqual([
      'long-press',
      'virtual-key',
    ]);
  });

  it('follows a UiVersionOverride even when the preference is Legacy', async () => {
    const { result } = await renderHook(() => useHaptics(), {
      wrapper: ({ children }) => (
        <UiVersionOverride value="next">{children}</UiVersionOverride>
      ),
    });
    result.current.press();
    expect(perform).toHaveBeenCalledWith('virtual-key');
  });

  it('stays silent until every mic owner has closed', async () => {
    setMicActive('test', true);
    setMicActive('other', true);
    setMicActive('test', false);
    const { result } = await renderHook(() => useHaptics());
    result.current.press();
    expect(perform).not.toHaveBeenCalled();

    setMicActive('other', false);
    result.current.press();
    expect(perform).toHaveBeenCalledWith('virtual-key');
  });

  it('stays silent while the mic is active', async () => {
    setMicActive('test', true);
    const { result } = await renderHook(() => useHaptics());
    result.current.press();
    expect(perform).not.toHaveBeenCalled();
  });

  describe('tick and confirm', () => {
    // tick() remembers its last time at module level; each test starts a
    // throttle window past the one before.
    let now = 1_000_000;
    beforeEach(() => {
      now += TICK_THROTTLE_MS * 10;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
    });

    it('ticks, drops a tick inside the throttle window, then ticks again', async () => {
      const { result } = await renderHook(() => useHaptics());
      result.current.tick();
      now += TICK_THROTTLE_MS - 1;
      result.current.tick();
      now += 1;
      result.current.tick();
      expect(perform.mock.calls.map(call => call[0])).toEqual([
        'segment-tick',
        'segment-tick',
      ]);
    });

    it('confirms a commit in Next', async () => {
      const { result } = await renderHook(() => useHaptics());
      result.current.confirm();
      expect(perform).toHaveBeenCalledWith('confirm');
    });

    it('is a no-op in Legacy', async () => {
      const { result } = await renderHook(() => useHaptics(), {
        wrapper: ({ children }) => (
          <UiVersionOverride value="legacy">{children}</UiVersionOverride>
        ),
      });
      result.current.tick();
      result.current.confirm();
      expect(perform).not.toHaveBeenCalled();
    });
  });
});
