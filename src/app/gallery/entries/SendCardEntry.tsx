import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { SendCard } from '../../v2/screens/home/SendCard';
import { useThemedStyles } from '../../../theme/useTheme';

/** Home's card for my recorded chapter, ready to send to its next stage. */
const FIXTURES = [
  {
    id: 'normal',
    label: 'Normal',
    chapterName: 'Mark 14',
    nextStatusName: 'Peer Check',
  },
  {
    id: 'long-name',
    label: 'Long name',
    chapterName: '2 Thessalonians 3',
    nextStatusName: 'Peer Check',
  },
  {
    id: 'telugu',
    label: 'Telugu',
    chapterName: 'మార్కు 14',
    nextStatusName: 'Peer Check',
  },
] as const;

export function SendCardEntry() {
  const [index, setIndex] = useState(0);
  const [opened, setOpened] = useState<string | null>(null);
  const styles = useThemedStyles(t => ({
    demo: { gap: t.spacing.md },
    row: { flexDirection: 'row', gap: t.spacing.lg },
    link: { ...t.type.label, color: t.roles.accentPrimary },
    status: { ...t.type.meta, color: t.roles.fgSecondary },
  }));
  const fixture = FIXTURES[index];

  return (
    <View style={styles.demo}>
      <SendCard
        chapterName={fixture.chapterName}
        nextStatusName={fixture.nextStatusName}
        onPress={() => setOpened(fixture.chapterName)}
      />
      <Text style={styles.status}>
        {opened ? `Tapped: ${opened}` : 'Tap the card'}
      </Text>
      <View style={styles.row}>
        {FIXTURES.map((f, i) => (
          <Pressable
            key={f.id}
            accessibilityRole="button"
            onPress={() => {
              setIndex(i);
              setOpened(null);
            }}
          >
            <Text style={styles.link}>{f.label}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}
