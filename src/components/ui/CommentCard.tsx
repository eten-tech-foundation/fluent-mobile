import React from 'react';
import { Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme, useThemedStyles } from '../../theme/useTheme';
import { CommentBars, ROW_TALL } from './CommentPill';
import { LockSimpleFill } from './icons';

/** Figma Comment card's lock icon. */
const LOCK = 14;

export interface CommentCardProps {
  /** The locked range, e.g. "0:36 – 0:46". */
  rangeLabel: string;
  /** The comment so far, oldest first; it grows as the reviewer speaks. */
  levels: readonly number[];
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Figma Comment card (2764:971): the comment being recorded, floating over
 * the source text where its range starts. Opaque surface/sunken so the text
 * underneath never competes, with a stroke/2 accent/comment outline and
 * elevation/floating. The author's face sits in the gutter beside it.
 */
export function CommentCard({
  rangeLabel,
  levels,
  style,
  testID,
}: CommentCardProps) {
  const theme = useTheme();
  const styles = useThemedStyles(t => ({
    card: {
      alignSelf: 'flex-start',
      gap: t.spacing.xs,
      paddingVertical: t.spacing.md,
      paddingHorizontal: t.spacing.lg,
      borderRadius: t.radius.md,
      borderWidth: t.stroke[2],
      borderColor: t.roles.accentComment,
      backgroundColor: t.roles.surfaceSunken,
      boxShadow: t.elevation.floating,
    },
    header: { flexDirection: 'row', alignItems: 'center', gap: t.spacing.xs },
    range: { ...t.type.meta, color: t.roles.fgPrimary },
  }));
  return (
    <View
      accessible
      accessibilityLabel={`Recording a comment on ${rangeLabel}`}
      style={[styles.card, style]}
      testID={testID}
    >
      <View style={styles.header}>
        <LockSimpleFill color={theme.roles.accentComment} size={LOCK} />
        <Text style={styles.range} numberOfLines={1}>
          {rangeLabel}
        </Text>
      </View>
      <CommentBars levels={levels} tone="played" rowHeight={ROW_TALL} />
    </View>
  );
}
