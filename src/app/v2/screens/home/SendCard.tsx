import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { CaretRight, ChatsCircle } from '../../../../components/ui/icons';
import { useTheme, useThemedStyles } from '../../../../theme/useTheme';

const PRESSED_OPACITY = 0.7;

/** My recorded chapter, ready for its next stage. The whole card is one button. */
export function SendCard({
  chapterName,
  nextStatusName,
  onPress,
  testID,
}: {
  /** e.g. "Mark 14". */
  chapterName: string;
  /** e.g. "Peer Check". */
  nextStatusName: string;
  onPress: () => void;
  testID?: string;
}) {
  const { controlSizes, roles, workflowStages } = useTheme();
  const styles = useThemedStyles(t => ({
    card: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.spacing.md,
      padding: t.spacing.lg,
      borderRadius: t.radius.md,
      backgroundColor: t.workflowStages.peer_check.phaseTint,
    },
    pressed: { opacity: PRESSED_OPACITY },
    text: { flex: 1, gap: t.spacing.xs },
    eyebrowRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.spacing.sm,
    },
    eyebrow: { ...t.type.meta, color: t.roles.fgSecondary, flex: 1 },
    title: { ...t.type.title, color: t.roles.fgPrimary },
    chevron: {
      width: t.controlSizes.icon32,
      height: t.controlSizes.icon32,
      borderRadius: t.radius.full,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: t.workflowStages.peer_check.phaseColor,
    },
  }));
  const eyebrow = `${chapterName} is recorded`;
  const title = `Send ${chapterName} to ${nextStatusName}`;

  return (
    <Pressable
      onPress={onPress}
      android_disableSound
      accessibilityRole="button"
      accessibilityLabel={`${eyebrow}. ${title}.`}
      style={({ pressed }) => [styles.card, pressed && styles.pressed]}
      testID={testID}
    >
      <View style={styles.text}>
        <View style={styles.eyebrowRow}>
          <ChatsCircle
            color={workflowStages.peer_check.phaseColor}
            size={controlSizes.icon20}
          />
          <Text style={styles.eyebrow} numberOfLines={1}>
            {eyebrow}
          </Text>
        </View>
        <Text style={styles.title} numberOfLines={1}>
          {title}
        </Text>
      </View>
      <View style={styles.chevron}>
        <CaretRight color={roles.fgOnAccent} size={controlSizes.icon20} />
      </View>
    </Pressable>
  );
}
