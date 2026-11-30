import React from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { useThemedStyles } from '../../theme/useTheme';
import { RANGE_HEIGHT } from './RangeWindow';

/** The playhead's head: 14, sized up with the range zone (Figma: 10). */
export const PLAYHEAD_HEAD = 14;

export interface PlayheadProps {
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Figma Playhead (2764:942): where playback is, in place of the Range window
 * while the take plays. A stroke/2 fg/primary line with a 14pt head.
 */
export function Playhead({ style, testID }: PlayheadProps) {
  const styles = useThemedStyles(t => ({
    root: { width: PLAYHEAD_HEAD, alignItems: 'center' },
    head: {
      width: PLAYHEAD_HEAD,
      height: PLAYHEAD_HEAD,
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgPrimary,
      marginBottom: -PLAYHEAD_HEAD / 2,
    },
    line: { width: t.stroke[2], backgroundColor: t.roles.fgPrimary },
  }));
  return (
    <View
      pointerEvents="none"
      style={[styles.root, { height: RANGE_HEIGHT + PLAYHEAD_HEAD / 2 }, style]}
      testID={testID}
    >
      <View style={styles.head} />
      <View style={[styles.line, { height: RANGE_HEIGHT }]} />
    </View>
  );
}
