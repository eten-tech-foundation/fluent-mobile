import React from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { useThemedStyles } from '../../theme/useTheme';

/** Figma Range window and Range band: 68 tall, like the waveform row. */
export const RANGE_HEIGHT = 68;
/**
 * Adjusting and Recording draw a 3pt stroke. Foundations stops at
 * stroke/2, so it's local geometry (Figma Range window, 2764:828).
 */
const HEAVY_STROKE = 3;

export type RangeWindowState = 'idle' | 'adjusting' | 'recording';

export interface RangeWindowProps {
  /** The range's length on the waveform. Omitted, it fills what holds it. */
  width?: number;
  /** The waveform row's height; Figma's 68 unless the zone is sized up. */
  height?: number;
  /**
   * Idle: stroke/2 fg/primary. Adjusting: 3pt fg/primary, while resizing or
   * at a limit. Recording: 3pt accent/comment, locked until the comment saves.
   */
  state?: RangeWindowState;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Figma Range window (2764:828): the fixed selection over the scrolling
 * waveform. What's inside is the range a comment is about. No fill.
 */
export function RangeWindow({
  width,
  height = RANGE_HEIGHT,
  state = 'idle',
  style,
  testID,
}: RangeWindowProps) {
  const styles = useThemedStyles(t => ({
    window: {
      borderRadius: t.radius.md,
      borderWidth: t.stroke[2],
      borderColor: t.roles.fgPrimary,
    },
    adjusting: { borderWidth: HEAVY_STROKE },
    recording: {
      borderWidth: HEAVY_STROKE,
      borderColor: t.roles.accentComment,
    },
  }));
  return (
    <View
      pointerEvents="none"
      style={[
        styles.window,
        state === 'adjusting' && styles.adjusting,
        state === 'recording' && styles.recording,
        { width: width ?? '100%', height },
        style,
      ]}
      testID={testID}
    />
  );
}
