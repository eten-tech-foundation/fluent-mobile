import React, { useRef } from 'react';
import {
  Pressable,
  View,
  type AccessibilityActionEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedProps,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle } from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';
import { useHaptics } from '../../hooks/useHaptics';
import { useTheme, useThemedStyles } from '../../theme/useTheme';
import { ArrowRight } from './icons';
import { ReviewerAvatar } from './ReviewerAvatar';

/** Figma Pass button: 56 tall, the next reviewer's face at 32. */
const HEIGHT = 56;
const AVATAR = 32;
/** Holding: a stroke/2 ring 40 across, around the face. */
const RING = 40;
/**
 * How long to hold before the review passes. Figma doesn't set one; long
 * enough that a stray tap on a shared phone can't hand it over.
 */
export const HOLD_TO_PASS_MS = 800;

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

export interface PassButtonProps {
  /** Who the review passes to; their face is on the button. */
  nextReviewer: string;
  /** Nudge: surface/highlight, after a comment is saved. */
  nudge?: boolean;
  /** Fires once the hold completes. */
  onPass: () => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Figma Pass button (2621:726, Identity Avatar): hands the review to the
 * next reviewer. Press and hold while a ring fills around their face;
 * letting go early cancels, so a shared phone never passes by accident.
 * TalkBack's double tap passes straight away.
 */
export function PassButton({
  nextReviewer,
  nudge = false,
  onPass,
  style,
  testID,
}: PassButtonProps) {
  const theme = useTheme();
  const haptics = useHaptics();
  const styles = useThemedStyles(t => ({
    button: {
      height: HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: t.spacing.sm,
      paddingLeft: t.spacing.md,
      paddingRight: t.spacing.lg,
      borderRadius: t.radius.full,
      backgroundColor: t.roles.surfaceDefault,
      boxShadow: t.elevation.floating,
    },
    nudge: { backgroundColor: t.roles.surfaceHighlight },
    face: { width: AVATAR, height: AVATAR },
    ring: {
      position: 'absolute',
      top: (AVATAR - RING) / 2,
      left: (AVATAR - RING) / 2,
    },
  }));

  const progress = useSharedValue(0);
  const passed = useRef(false);
  const radius = (RING - theme.stroke[2]) / 2;
  const circumference = 2 * Math.PI * radius;
  const ringProps = useAnimatedProps(() => ({
    strokeDashoffset: circumference * (1 - progress.value),
  }));

  const pass = () => {
    passed.current = true;
    haptics.confirm();
    onPass();
  };
  const hold = () => {
    passed.current = false;
    haptics.press();
    progress.value = withTiming(
      1,
      { duration: HOLD_TO_PASS_MS, easing: Easing.linear },
      finished => {
        if (finished) scheduleOnRN(pass);
      },
    );
  };
  const release = () => {
    cancelAnimation(progress);
    progress.value = passed.current
      ? 0
      : withTiming(0, { duration: theme.motion.releaseMs });
  };
  const onAccessibilityAction = (e: AccessibilityActionEvent) => {
    if (e.nativeEvent.actionName === 'activate') pass();
  };

  return (
    <Pressable
      onPressIn={hold}
      onPressOut={release}
      android_disableSound
      accessibilityRole="button"
      accessibilityLabel={`Pass to ${nextReviewer}`}
      accessibilityHint="Hold to pass the review"
      accessibilityActions={[{ name: 'activate' }]}
      onAccessibilityAction={onAccessibilityAction}
      style={[styles.button, nudge && styles.nudge, style]}
      testID={testID}
    >
      <View style={styles.face}>
        <ReviewerAvatar name={nextReviewer} size={AVATAR} />
        <Svg width={RING} height={RING} style={styles.ring}>
          <AnimatedCircle
            cx={RING / 2}
            cy={RING / 2}
            r={radius}
            stroke={theme.roles.fgPrimary}
            strokeWidth={theme.stroke[2]}
            strokeLinecap="round"
            strokeDasharray={`${circumference} ${circumference}`}
            animatedProps={ringProps}
            fill="none"
            transform={`rotate(-90 ${RING / 2} ${RING / 2})`}
          />
        </Svg>
      </View>
      <ArrowRight
        color={theme.roles.fgPrimary}
        size={theme.controlSizes.icon20}
      />
    </Pressable>
  );
}
