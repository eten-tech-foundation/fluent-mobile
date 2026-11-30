import React from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';
import { useHaptics } from '../../hooks/useHaptics';
import { useThemedStyles } from '../../theme/useTheme';
import { ReviewerAvatar } from './ReviewerAvatar';

/**
 * A 36pt face on a 36pt row, with lanes 44pt apart for overlapping ranges.
 * Figma draws 28 and 32; sized up with the range zone.
 */
export const MARKER_HEIGHT = 36;
export const MARKER_LANE = 44;
/** The 48pt touch target. */
const TOUCH_TARGET = 48;
const TOUCH_SLOP = (TOUCH_TARGET - MARKER_HEIGHT) / 2;
/** The end tick's height. */
const END_TICK = 16;

export interface RangeMarkerProps {
  /** Who left the comment; their face sits at the range's start. */
  author: string;
  /** The range's width on the waveform. */
  width: number;
  /** fg/primary line and a Selected ring on the avatar. */
  selected?: boolean;
  onPress?: () => void;
  /** e.g. "Naomi's comment, 0:36 to 0:46". */
  accessibilityLabel: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Figma Range marker (2764:967): a saved comment's range above the
 * waveform. The author's face (Ring Gap) at the start, a span line to the
 * end and an end tick, fg/secondary, or fg/primary when selected.
 */
export function RangeMarker({
  author,
  width,
  selected = false,
  onPress,
  accessibilityLabel,
  style,
  testID,
}: RangeMarkerProps) {
  const haptics = useHaptics();
  const styles = useThemedStyles(t => ({
    marker: {
      height: MARKER_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
    },
    // The face overlaps the span by half its width, as in Figma.
    avatar: { marginRight: -MARKER_HEIGHT / 2, zIndex: 1 },
    span: { flex: 1, height: MARKER_HEIGHT, justifyContent: 'center' },
    line: {
      height: t.stroke[2],
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgSecondary,
    },
    end: {
      position: 'absolute',
      right: 0,
      top: (MARKER_HEIGHT - END_TICK) / 2,
      width: t.stroke[2],
      height: END_TICK,
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgSecondary,
    },
    selectedInk: { backgroundColor: t.roles.fgPrimary },
  }));
  const body = (
    <>
      <ReviewerAvatar
        name={author}
        size={MARKER_HEIGHT}
        ring={selected ? 'selected' : 'gap'}
        style={styles.avatar}
      />
      <View style={styles.span}>
        <View style={[styles.line, selected && styles.selectedInk]} />
        <View style={[styles.end, selected && styles.selectedInk]} />
      </View>
    </>
  );
  // At least the face's width; tiny ranges still have a face to tap.
  const size = { width: Math.max(width, MARKER_HEIGHT) };
  // A short range's marker reaches 48pt wide too.
  const sideSlop = Math.max(0, (TOUCH_TARGET - size.width) / 2);
  if (!onPress) {
    return (
      <View
        accessible
        accessibilityLabel={accessibilityLabel}
        style={[styles.marker, size, style]}
        testID={testID}
      >
        {body}
      </View>
    );
  }
  return (
    <Pressable
      onPress={onPress}
      hitSlop={{
        top: TOUCH_SLOP,
        bottom: TOUCH_SLOP,
        left: sideSlop,
        right: sideSlop,
      }}
      onPressIn={() => haptics.press()}
      android_disableSound
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected }}
      style={[styles.marker, size, style]}
      testID={testID}
    >
      {body}
    </Pressable>
  );
}
