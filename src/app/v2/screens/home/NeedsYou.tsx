import React, { useCallback, useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { PageDots } from '../../../../components/ui/PageDots';
import { homeSendCandidates } from '../../../../hooks/chapterSendCandidates';
import { useChapterSends } from '../../../../hooks/useChapterSends';
import { useTheme, useThemedStyles } from '../../../../theme/useTheme';
import type { MyWorkChapter } from '../../../../types/db/types';
import { StageSendDialog } from '../StageSendDialog';
import { pickNeedsYou } from './needsYouOrder';
import { SendCard } from './SendCard';

/** How much narrower than the row a card is, so the next one shows. */
const PEEK = 32;

/**
 * The top of Home: a card for each chapter that needs me, a few at a time.
 * For now those are my recorded drafts to send. Sending asks first, then the
 * card leaves and the next one waiting takes its place.
 */
export function NeedsYou({
  chapters,
  onSent,
}: {
  chapters: MyWorkChapter[];
  /** Re-reads Home once a send is written. */
  onSent: () => void;
}) {
  const styles = useThemedStyles(t => ({
    section: { paddingTop: t.spacing.xl },
    single: { paddingHorizontal: t.spacing.xl },
  }));
  const findCandidates = useCallback(
    (userId: number) => homeSendCandidates(chapters, userId),
    [chapters],
  );
  const { sends, open, dialog } = useChapterSends({
    chapters,
    findCandidates,
    onSent,
  });
  const items = pickNeedsYou(
    chapters.flatMap(chapter => {
      const send = sends.get(chapter.id);
      return send && send.blocked === null && !chapter.hasPendingStageAdvance
        ? [{ chapter, destination: send.destination, othersWaiting: false }]
        : [];
    }),
  );
  const cards = items.map(({ chapter, destination }) => (
    <SendCard
      key={chapter.id}
      chapterName={chapter.displayLabel}
      nextStatusName={destination.destinationLabel}
      onPress={() => open(chapter)}
      testID={`home-needs-you-send-${chapter.id}`}
    />
  ));

  return (
    <>
      {cards.length > 0 ? (
        <View
          style={styles.section}
          accessibilityLabel="Needs you"
          testID="home-needs-you"
        >
          {cards.length === 1 ? (
            <View style={styles.single}>{cards}</View>
          ) : (
            <Carousel cards={cards} />
          )}
        </View>
      ) : null}
      <StageSendDialog dialog={dialog} testID="home-send-confirm" />
    </>
  );
}

/** Mounted only while there are cards to swipe between, so it starts at the first. */
function Carousel({ cards }: { cards: React.ReactElement[] }) {
  const { spacing } = useTheme();
  const { width } = useWindowDimensions();
  const [page, setPage] = useState(0);
  const styles = useThemedStyles(t => ({
    row: { paddingHorizontal: t.spacing.xl, gap: t.spacing.md },
    dots: { alignSelf: 'center', marginTop: t.spacing.md },
  }));
  const cardWidth = width - 2 * spacing.xl - PEEK;
  const step = cardWidth + spacing.md;
  const count = cards.length;
  // A card sent from the end leaves the page past the last one.
  const index = Math.min(Math.max(page, 0), count - 1);

  return (
    <>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.row}
        snapToInterval={step}
        decelerationRate="fast"
        scrollEventThrottle={16}
        onScroll={e =>
          setPage(Math.round(e.nativeEvent.contentOffset.x / step))
        }
        testID="home-needs-you-scroll"
      >
        {cards.map(card => (
          <View
            key={card.key}
            style={{ width: cardWidth }}
            testID="home-needs-you-slot"
          >
            {card}
          </View>
        ))}
      </ScrollView>
      <PageDots
        count={count}
        index={index}
        accessibilityLabel={`Card ${index + 1} of ${count}`}
        style={styles.dots}
        testID="home-needs-you-dots"
      />
    </>
  );
}
