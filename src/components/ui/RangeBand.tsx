import React from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { useThemedStyles } from '../../theme/useTheme';
import { RANGE_HEIGHT } from './RangeWindow';

export interface RangeBandProps {
  width: number;
  /** Default fg/primary at opacity/8; Selected at opacity/16. */
  selected?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Figma Range band (2764:970): the faint wash behind the waveform where a
 * saved comment sits, the window it left behind.
 */
export function RangeBand({
  width,
  selected = false,
  style,
  testID,
}: RangeBandProps) {
  const styles = useThemedStyles(t => ({
    band: {
      height: RANGE_HEIGHT,
      borderRadius: t.radius.md,
      backgroundColor: t.roles.fgPrimary,
      opacity: t.opacity[8],
    },
    selected: { opacity: t.opacity[16] },
  }));
  return (
    <View
      pointerEvents="none"
      style={[styles.band, selected && styles.selected, { width }, style]}
      testID={testID}
    />
  );
}
