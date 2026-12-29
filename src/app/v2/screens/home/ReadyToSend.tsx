import React, { useCallback } from 'react';
import { View } from 'react-native';
import { homeSendCandidates } from '../../../../hooks/chapterSendCandidates';
import { useChapterSends } from '../../../../hooks/useChapterSends';
import { useThemedStyles } from '../../../../theme/useTheme';
import type { MyWorkChapter } from '../../../../types/db/types';
import { StageSendDialog } from '../StageSendDialog';
import { AttentionCard } from './AttentionCard';

/**
 * A card for each chapter this account can send on now: my recorded drafts,
 * and the peer checks I can pass on. It asks first, then the card leaves.
 */
export function ReadyToSend({
  chapters,
  onSent,
}: {
  chapters: MyWorkChapter[];
  /** Re-reads Home once a send is written. */
  onSent: () => void;
}) {
  const styles = useThemedStyles(t => ({
    section: {
      paddingHorizontal: t.spacing.xl,
      paddingTop: t.spacing.xl,
      gap: t.spacing.md,
    },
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
  const ready = chapters.flatMap(chapter => {
    const send = sends.get(chapter.id);
    return send && send.blocked === null && !chapter.hasPendingStageAdvance
      ? [{ chapter, destination: send.destination }]
      : [];
  });

  return (
    <>
      {ready.length > 0 ? (
        <View style={styles.section} testID="home-ready-to-send">
          {ready.map(({ chapter, destination }) => (
            <AttentionCard
              key={chapter.id}
              eyebrow="Ready to send"
              title={
                destination.nextStatus === 'peer_check'
                  ? `${chapter.displayLabel} is recorded`
                  : `${chapter.displayLabel} is ready for ${destination.destinationLabel}`
              }
              actionLabel={destination.buttonLabel}
              onPress={() => open(chapter)}
              testID={`home-ready-to-send-${chapter.id}`}
            />
          ))}
        </View>
      ) : null}
      <StageSendDialog dialog={dialog} testID="home-send-confirm" />
    </>
  );
}
