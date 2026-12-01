import React from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { useThemedStyles } from '../../theme/useTheme';
import { RANGE_HEIGHT } from './RangeWindow';

export interface RangeBandProps {
  width: number;
  /** The waveform row's height; Figma's 68 unless the zone is sized up. */
  height?: number;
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
  height = RANGE_HEIGHT,
  selected = false,
  style,
  testID,
}: RangeBandProps) {
  const styles = useThemedStyles(t => ({
    band: {
      borderRadius: t.radius.md,
      backgroundColor: t.roles.fgPrimary,
      opacity: t.opacity[8],
    },
    selected: { opacity: t.opacity[16] },
  }));
  return (
    <View
      pointerEvents="none"
      style={[
        styles.band,
        selected && styles.selected,
        { width, height },
        style,
      ]}
      testID={testID}
    />
  );
}
