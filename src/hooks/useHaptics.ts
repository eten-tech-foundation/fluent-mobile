import { useMemo } from 'react';
import { Platform } from 'react-native';
import * as Haptics from 'expo-haptics';
import { isMicActive } from '../audio/micActivity';
import { useUiVersion } from '../theme/useTheme';
import { logger } from '../utils/logger';

const log = logger.create('haptics');

function perform(type: Haptics.AndroidHaptics): void {
  // The motor is audible in recordings, so stay silent for the whole take.
  if (isMicActive()) {
    return;
  }
  Haptics.performAndroidHapticsAsync(type).catch((error: unknown) => {
    log.warn('Haptic feedback failed', { error });
  });
}

const noop = () => undefined;

/** Ticks closer together than this blur into a buzz (guide: ≥ 50 ms). */
export const TICK_THROTTLE_MS = 50;
let lastTick = 0;

function tick(): void {
  const now = Date.now();
  if (now - lastTick < TICK_THROTTLE_MS) return;
  lastTick = now;
  perform(Haptics.AndroidHaptics.Segment_Tick);
}

/** Drag_Start needs API 34 and Gesture_End API 30; older phones get the nearest one. */
const atLeast = (api: number) =>
  typeof Platform.Version === 'number' && Platform.Version >= api;

/**
 * Semantic haptics for Next UI components; no-ops in Legacy. Add a method
 * when a component needs one, using the mapping in
 * docs/guides/figma-to-component.md. Uses the system haptics engine, so the
 * user's touch-feedback setting applies.
 */
export function useHaptics() {
  const isNext = useUiVersion() === 'next';
  return useMemo(
    () => ({
      press: isNext ? () => perform(Haptics.AndroidHaptics.Virtual_Key) : noop,
      toggle: isNext
        ? (on: boolean) =>
            perform(
              on
                ? Haptics.AndroidHaptics.Toggle_On
                : Haptics.AndroidHaptics.Toggle_Off,
            )
        : noop,
      /** A step or a limit, like a range reaching its shortest or longest. */
      tick: isNext ? tick : noop,
      /** A commit, like passing the review to the next reviewer. */
      confirm: isNext ? () => perform(Haptics.AndroidHaptics.Confirm) : noop,
      dragStart: isNext
        ? () =>
            perform(
              atLeast(34)
                ? Haptics.AndroidHaptics.Drag_Start
                : Haptics.AndroidHaptics.Long_Press,
            )
        : noop,
      dragEnd: isNext
        ? () =>
            perform(
              atLeast(30)
                ? Haptics.AndroidHaptics.Gesture_End
                : Haptics.AndroidHaptics.Virtual_Key,
            )
        : noop,
    }),
    [isNext],
  );
}
