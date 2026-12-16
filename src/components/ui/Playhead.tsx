import React from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { useThemedStyles } from '../../theme/useTheme';
import { RANGE_HEIGHT } from './RangeWindow';

/** Figma Playhead's head. */
export const PLAYHEAD_HEAD = 10;

export interface PlayheadProps {
  /** The waveform row's height; Figma's 68 unless the zone is sized up. */
  height?: number;
  /** The head's size; Figma's 10 unless the zone is sized up. */
  head?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Figma Playhead (2764:942): where playback is, through the Range window while
 * the range plays, or in its place while the take plays on. A stroke/2
 * fg/primary line with a 10pt head.
 */
export function Playhead({
  height = RANGE_HEIGHT,
  head = PLAYHEAD_HEAD,
  style,
  testID,
}: PlayheadProps) {
  const styles = useThemedStyles(t => ({
    root: { alignItems: 'center' },
    head: {
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgPrimary,
    },
    line: { width: t.stroke[2], backgroundColor: t.roles.fgPrimary },
  }));
  return (
    <View
      pointerEvents="none"
      style={[styles.root, { width: head, height: height + head / 2 }, style]}
      testID={testID}
    >
      <View
        style={[
          styles.head,
          { width: head, height: head, marginBottom: -head / 2 },
        ]}
      />
      <View style={[styles.line, { height }]} />
    </View>
  );
}
