import React from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';
import { useHaptics } from '../../hooks/useHaptics';
import { useThemedStyles } from '../../theme/useTheme';
import { ReviewerAvatar } from './ReviewerAvatar';

/** Figma Range marker: a 28pt avatar on a 28pt row. */
export const MARKER_HEIGHT = 28;
/** Overlapping ranges stack in lanes 32pt apart. */
export const MARKER_LANE = 32;
/** The 48pt touch target. */
const TOUCH_TARGET = 48;
/** The end tick's height, against the 28pt row. */
const END_TICK = 12;

export interface RangeMarkerProps {
  /** Who left the comment; their face sits at the range's start. */
  author: string;
  /** The range's width on the waveform. */
  width: number;
  /** The row and face; Figma's 28 unless the zone is sized up. */
  size?: number;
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
  size = MARKER_HEIGHT,
  selected = false,
  onPress,
  accessibilityLabel,
  style,
  testID,
}: RangeMarkerProps) {
  const haptics = useHaptics();
  const styles = useThemedStyles(t => ({
    marker: { flexDirection: 'row', alignItems: 'center' },
    avatar: { zIndex: 1 },
    span: { flex: 1, alignSelf: 'stretch', justifyContent: 'center' },
    line: {
      height: t.stroke[2],
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgSecondary,
    },
    end: {
      position: 'absolute',
      right: 0,
      width: t.stroke[2],
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgSecondary,
    },
    selectedInk: { backgroundColor: t.roles.fgPrimary },
  }));
  const tick = Math.round((END_TICK * size) / MARKER_HEIGHT);
  const body = (
    <>
      <ReviewerAvatar
        name={author}
        size={size}
        ring={selected ? 'selected' : 'gap'}
        // The face overlaps the span by half its width, as in Figma.
        style={[styles.avatar, { marginRight: -size / 2 }]}
      />
      <View style={styles.span}>
        <View style={[styles.line, selected && styles.selectedInk]} />
        <View
          style={[
            styles.end,
            { top: (size - tick) / 2, height: tick },
            selected && styles.selectedInk,
          ]}
        />
      </View>
    </>
  );
  // At least the row's height wide; tiny ranges still have a face to tap.
  const box = { width: Math.max(width, size), height: size };
  // A short range's marker reaches 48pt wide too.
  const sideSlop = Math.max(0, (TOUCH_TARGET - box.width) / 2);
  const touchSlop = Math.max(0, (TOUCH_TARGET - size) / 2);
  if (!onPress) {
    return (
      <View
        accessible
        accessibilityLabel={accessibilityLabel}
        style={[styles.marker, box, style]}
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
        top: touchSlop,
        bottom: touchSlop,
        left: sideSlop,
        right: sideSlop,
      }}
      onPressIn={() => haptics.press()}
      android_disableSound
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected }}
      style={[styles.marker, box, style]}
      testID={testID}
    >
      {body}
    </Pressable>
  );
}
