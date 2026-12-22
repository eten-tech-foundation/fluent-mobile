import { useEffect } from 'react';
import {
  Easing,
  type SharedValue,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useTheme } from '../../theme/useTheme';

/**
 * The one spring for Next movement that isn't a press: the player sheet, the
 * take fan and the Track row button. Foundations motion has no spring yet
 * (Q25 in docs/features/next-ui-redesign/open-questions.md).
 */
export const NEXT_SPRING = { damping: 22, stiffness: 240, mass: 1 } as const;

/**
 * Opening a note or comment (Q25): the note screen grows out, and a comment's
 * range, pill and marker move to it together.
 */
export const OPEN_MS = 380;

/**
 * `target` eased over OPEN_MS on motion/easeStandard, on the UI thread. With
 * reduce motion on, it lands at once.
 */
export function useOpenEase(target: number): SharedValue<number> {
  const { motion } = useTheme();
  const reduceMotion = useReducedMotion();
  const value = useSharedValue(target);
  useEffect(() => {
    const { x1, y1, x2, y2 } = motion.easeStandard;
    value.value = withTiming(target, {
      duration: reduceMotion ? 0 : OPEN_MS,
      easing: Easing.bezier(x1, y1, x2, y2),
    });
  }, [target, motion, reduceMotion, value]);
  return value;
}
