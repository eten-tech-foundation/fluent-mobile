import React from 'react';
import { Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme, useThemedStyles } from '../../theme/useTheme';
import { ArrowsHorizontal, LockSimpleFill } from './icons';

/** 36 tall with an 18pt icon and type/body; Figma draws 28 and 14 with type/meta. */
export const RANGE_CHIP_HEIGHT = 36;
const ICON = 18;

export type RangeChipKind = 'time' | 'limit' | 'locked';

export interface RangeChipProps {
  /**
   * Time: the playhead's time while playing. Limit: the length, when the
   * range hits its shortest or longest. Locked: start to end while a
   * comment records, in an accent/comment outline.
   */
  kind: RangeChipKind;
  /** "0:41", "30s" or "0:36 – 0:46". */
  text: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Figma Range chip (2764:924): the readout pinned under the range. bg/default
 * with a stroke/2 outline, type/meta.
 */
export function RangeChip({ kind, text, style, testID }: RangeChipProps) {
  const theme = useTheme();
  const styles = useThemedStyles(t => ({
    chip: {
      height: RANGE_CHIP_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: t.spacing.xs,
      paddingHorizontal: t.spacing.sm,
      borderRadius: t.radius.full,
      borderWidth: t.stroke[2],
      borderColor: t.roles.fgPrimary,
      backgroundColor: t.roles.bgDefault,
    },
    locked: { borderColor: t.roles.accentComment },
    text: { ...t.type.body, color: t.roles.fgPrimary },
  }));
  return (
    <View
      accessible
      accessibilityLiveRegion={kind === 'time' ? 'none' : 'polite'}
      style={[styles.chip, kind === 'locked' && styles.locked, style]}
      testID={testID}
    >
      {kind === 'limit' ? (
        <ArrowsHorizontal color={theme.roles.fgPrimary} size={ICON} />
      ) : null}
      {kind === 'locked' ? (
        <LockSimpleFill color={theme.roles.accentComment} size={ICON} />
      ) : null}
      <Text style={styles.text} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
}
