import React, { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { ReviewerAvatar } from '../../../components/ui/ReviewerAvatar';
import { ColorModeScope, useThemedStyles } from '../../../theme/useTheme';

/** Playback progress ticks like the player's. */
const TICK_MS = 200;
/** Figma Avatar sizes: markers and the text gutter, pass, caption, handover. */
const SIZES = [28, 32, 44, 132];

/**
 * Faces for reviewers, made from their names, at the sizes Range Review
 * uses them. Tap to step through the rings: Gap for overlap, Selected,
 * Recording and Playback.
 */
export function ReviewerAvatarEntry() {
  return (
    <ColorModeScope value="accent">
      <Faces />
    </ColorModeScope>
  );
}

const PEOPLE = ['Naomi', 'Joseph', 'Grace', 'Amani', 'Tendai', 'Peter'];
const RINGS = ['none', 'gap', 'selected', 'recording', 'playback'] as const;

function Faces() {
  const [ring, setRing] = useState(0);
  const [progress, setProgress] = useState(0.35);
  const styles = useThemedStyles(t => ({
    stage: {
      backgroundColor: t.roles.bgDefault,
      borderRadius: t.radius.sm,
      padding: t.spacing.xl,
      gap: t.spacing.xl,
    },
    row: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: t.spacing.xl,
    },
    caption: { ...t.type.meta, color: t.roles.fgSecondary },
    link: { ...t.type.label, color: t.roles.fgPrimary },
  }));
  const kind = RINGS[ring];
  useEffect(() => {
    if (kind !== 'playback') return;
    const timer = setInterval(
      () => setProgress(p => (p >= 1 ? 0 : p + 0.05)),
      TICK_MS,
    );
    return () => clearInterval(timer);
  }, [kind]);
  return (
    <View style={styles.stage}>
      <View style={styles.row}>
        {PEOPLE.map(name => (
          <ReviewerAvatar
            key={name}
            name={name}
            size={48}
            ring={kind}
            playbackProgress={progress}
            accessibilityLabel={name}
          />
        ))}
      </View>
      <View style={styles.row}>
        {SIZES.map(size => (
          <ReviewerAvatar
            key={size}
            name="Naomi"
            size={size}
            ring={size === SIZES[SIZES.length - 1] ? 'none' : kind}
            playbackProgress={progress}
          />
        ))}
      </View>
      <Pressable
        onPress={() => setRing(r => (r + 1) % RINGS.length)}
        accessibilityRole="button"
        testID="gallery-faces-ring"
      >
        <Text style={styles.link}>{`Ring: ${kind} · tap to change`}</Text>
      </Pressable>
      <Text style={styles.caption}>
        Same name, same face, on every phone. Nothing is uploaded.
      </Text>
    </View>
  );
}
