import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import {
  STAGE_SEND_FAILED,
  stageSendKept,
} from '../../../../constants/messages';
import { theme } from '../../../../theme';
import type { MyWorkChapter } from '../../../../types/db/types';
import { getStageAdvanceDestination } from '../../../../utils/stageAdvancement';
import { NeedsYou } from './NeedsYou';

const mockRead = jest.fn();
const mockSend = jest.fn();
const mockPending = jest.fn();
const mockCoverages = jest.fn();

jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void | (() => void)) =>
    require('react').useEffect(effect, [effect]),
}));

jest.mock('../../../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
  getActiveUserGeneration: () => 0,
  getUserIdSync: () => '4',
}));

jest.mock('../../../../services/stageSend', () => ({
  StageSendBlockedError: class extends Error {},
  readStageSend: (...args: unknown[]) => mockRead(...args),
  sendChapterToStage: (...args: unknown[]) => mockSend(...args),
}));

jest.mock('../../../../db/queries', () => ({
  getChapterAssignmentById: async () => null,
  hasPendingStageAdvance: (...args: unknown[]) => mockPending(...args),
  getSelectedTakeCoverages: (...args: unknown[]) => mockCoverages(...args),
}));

jest.mock('../../../../hooks/useDraftingUnit', () => ({
  useDraftingUnit: () => ({ draftingUnit: 'verse' }),
}));

const mark = (n: number, over: Partial<MyWorkChapter> = {}): MyWorkChapter =>
  ({
    id: n,
    displayLabel: `Mark ${n}`,
    chapterNumber: n,
    assignmentStatus: 'draft',
    workflowStage: 'draft',
    downloadedVerses: 6,
    hasConflict: false,
    projectUnitId: 3,
    projectId: 9,
    bibleId: 1,
    bookId: 41,
    assignedUserId: 4,
    peerCheckerId: null,
    listAccess: 'assigned',
    ...over,
  } as MyWorkChapter);

const covers = (chapter: number, to: number) => ({
  startChapter: chapter,
  startVerse: 1,
  endChapter: chapter,
  endVerse: to,
});

const gate = (over: object = {}) => ({
  visibility: {
    visible: true,
    disabled: false,
    destination: getStageAdvanceDestination('draft'),
    ...over,
  },
  hasConflict: false,
  hasUnuploadableTakes: false,
});

const card = (n = 14) => screen.queryByTestId(`home-needs-you-send-${n}`);
const cardOrder = () =>
  screen
    .getAllByTestId(/^home-needs-you-send-/)
    .map(c => Number(String(c.props.testID).split('-').pop()));

describe('NeedsYou', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockRead.mockImplementation(async () => gate());
    mockPending.mockResolvedValue(false);
    mockCoverages.mockResolvedValue([covers(14, 6), covers(15, 4)]);
  });

  async function shown(chapters = [mark(14), mark(15)], onSent = jest.fn()) {
    await render(<NeedsYou chapters={chapters} onSent={onSent} />);
    await waitFor(() =>
      expect(screen.queryByTestId('home-needs-you')).not.toBeNull(),
    );
    return onSent;
  }

  it('shows one full-width card for my recorded draft, not the unfinished one', async () => {
    await shown();

    expect(screen.getByText('Mark 14 is recorded')).toBeTruthy();
    expect(screen.getByText('Send Mark 14 to Peer Check')).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: 'Mark 14 is recorded. Send Mark 14 to Peer Check.',
      }),
    ).toBeTruthy();
    expect(card(15)).toBeNull();
    // Nothing to swipe: no narrowed slot, no dots.
    expect(screen.queryByTestId('home-needs-you-scroll')).toBeNull();
    expect(screen.queryByTestId('home-needs-you-slot')).toBeNull();
    expect(screen.queryByTestId('home-needs-you-dots')).toBeNull();
  });

  it('labels the row, keeps the title to one line and uses the Peer Check color', async () => {
    await shown();

    expect(screen.getByLabelText('Needs you').props.testID).toBe(
      'home-needs-you',
    );
    expect(
      screen.getByText('Send Mark 14 to Peer Check').props.numberOfLines,
    ).toBe(1);
    expect(StyleSheet.flatten(card()?.props.style).backgroundColor).toBe(
      theme.workflowStages.peer_check.phaseTint,
    );
  });

  it('shows nothing while a passage is still missing', async () => {
    await render(<NeedsYou chapters={[mark(15)]} onSent={jest.fn()} />);
    await waitFor(() => expect(mockCoverages).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('home-needs-you')).toBeNull();
    expect(mockRead).not.toHaveBeenCalled();
  });

  it('has no Send card for chapters past Draft', async () => {
    // All fully recorded, so only the stage can rule a chapter out.
    mockCoverages.mockResolvedValue([
      covers(14, 6),
      covers(16, 6),
      covers(17, 6),
    ]);
    await shown([
      mark(14),
      mark(16, {
        assignmentStatus: 'peer_check',
        workflowStage: 'peer_check',
        assignedUserId: 5,
        peerCheckerId: 4,
      }),
      mark(17, {
        assignmentStatus: 'community_review',
        workflowStage: 'community_review',
        listAccess: 'community_review',
      }),
    ]);
    expect(cardOrder()).toEqual([14]);
  });

  it.each([
    ['the gate refuses it', () => mockRead.mockResolvedValue(null)],
    [
      'its takes cannot upload',
      () => mockRead.mockResolvedValue(gate({ disabled: true })),
    ],
    ['a send is queued', () => mockPending.mockResolvedValue(true)],
  ])('stays off Home when %s', async (_name, arrange) => {
    arrange();
    await render(<NeedsYou chapters={[mark(14)]} onSent={jest.fn()} />);
    await waitFor(() => expect(mockRead).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('home-needs-you')).toBeNull();
  });

  it('drops the card as soon as the row has a queued send', async () => {
    const onSent = await shown();
    // Holds the next read open, so only the row itself can hide the card.
    mockCoverages.mockReturnValue(new Promise(() => {}));
    await screen.rerender(
      <NeedsYou chapters={[mark(14), mark(15)]} onSent={onSent} />,
    );
    expect(card()).not.toBeNull();

    await screen.rerender(
      <NeedsYou
        chapters={[mark(14, { hasPendingStageAdvance: true }), mark(15)]}
        onSent={onSent}
      />,
    );
    expect(card()).toBeNull();
  });

  describe('with five chapters ready', () => {
    // Book order is the reverse of oldest first.
    const five = [11, 12, 13, 14, 15].map(n =>
      mark(n, { lastActivityAt: `2026-10-${26 - n}T10:00:00Z` }),
    );
    const dotWidth = (i: number) =>
      StyleSheet.flatten(
        screen.getByTestId(`home-needs-you-dots-dot-${i}`).props.style,
      ).width;

    beforeEach(() => {
      mockCoverages.mockResolvedValue(five.map(c => covers(c.id, 6)));
    });

    it('shows the four oldest, narrow enough for the next to peek', async () => {
      await shown(five);

      expect(cardOrder()).toEqual([15, 14, 13, 12]);
      const { width } = Dimensions.get('window');
      const { xl, md } = theme.spacing;
      const slots = screen.getAllByTestId('home-needs-you-slot');
      expect(slots).toHaveLength(4);
      for (const slot of slots) {
        const slotWidth = Number(StyleSheet.flatten(slot.props.style).width);
        expect(slotWidth).toBeLessThan(width - 2 * xl);
        // The next card starts before the edge of the screen.
        expect(xl + slotWidth + md).toBeLessThan(width);
      }
      expect(screen.getByTestId('home-needs-you-scroll').props.horizontal).toBe(
        true,
      );
    });

    it('has a dot per card and fills the one in view', async () => {
      await shown(five);

      expect(screen.getByTestId('home-needs-you-dots-dot-3')).toBeTruthy();
      expect(screen.queryByTestId('home-needs-you-dots-dot-4')).toBeNull();
      expect(screen.getByLabelText('Card 1 of 4')).toBeTruthy();
      expect(dotWidth(0)).toBeGreaterThan(dotWidth(1));

      const scroll = screen.getByTestId('home-needs-you-scroll');
      await fireEvent.scroll(scroll, {
        nativeEvent: {
          contentOffset: { x: 2 * scroll.props.snapToInterval, y: 0 },
        },
      });
      expect(screen.getByLabelText('Card 3 of 4')).toBeTruthy();
    });

    it('brings in the fifth once one is sent', async () => {
      mockSend.mockImplementation(async () => {
        mockRead.mockImplementation(async ({ chapterAssignmentId }) =>
          chapterAssignmentId === 15 ? null : gate(),
        );
        return 'confirmed';
      });
      await shown(five);
      expect(card(11)).toBeNull();

      await fireEvent.press(screen.getByTestId('home-needs-you-send-15'));
      await fireEvent.press(screen.getByTestId('home-send-confirm-confirm'));

      await waitFor(() => expect(card(11)).not.toBeNull());
      expect(cardOrder()).toEqual([14, 13, 12, 11]);
    });
  });

  it('moves the dots to the new last card once the last one is sent', async () => {
    mockCoverages.mockResolvedValue([14, 15, 16].map(n => covers(n, 6)));
    mockSend.mockImplementation(async () => {
      mockRead.mockImplementation(async ({ chapterAssignmentId }) =>
        chapterAssignmentId === 16 ? null : gate(),
      );
      return 'confirmed';
    });
    await shown([mark(14), mark(15), mark(16)]);
    expect(cardOrder()).toEqual([14, 15, 16]);

    const scroll = screen.getByTestId('home-needs-you-scroll');
    await fireEvent.scroll(scroll, {
      nativeEvent: {
        contentOffset: { x: 2 * scroll.props.snapToInterval, y: 0 },
      },
    });
    expect(screen.getByLabelText('Card 3 of 3')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('home-needs-you-send-16'));
    await fireEvent.press(screen.getByTestId('home-send-confirm-confirm'));

    await waitFor(() => expect(card(16)).toBeNull());
    expect(cardOrder()).toEqual([14, 15]);
    expect(screen.getByLabelText('Card 2 of 2')).toBeTruthy();
  });

  it('asks first; Cancel sends nothing', async () => {
    await shown();
    await fireEvent.press(screen.getByTestId('home-needs-you-send-14'));
    expect(screen.getByText('Send to Peer Check?')).toBeTruthy();
    expect(
      screen.getByText('This marks Mark 14 as ready for Peer Check.'),
    ).toBeTruthy();
    await fireEvent.press(screen.getByTestId('home-send-confirm-cancel'));
    expect(mockSend).not.toHaveBeenCalled();
    expect(card()).not.toBeNull();
  });

  it.each([
    ['online', 'confirmed'],
    ['offline, leaving it waiting to send', 'queued'],
  ])(
    'sends once, re-reads Home and drops the card when %s',
    async (_name, outcome) => {
      mockSend.mockImplementation(async () => {
        mockRead.mockResolvedValue(null);
        return outcome;
      });
      const onSent = await shown();
      await fireEvent.press(screen.getByTestId('home-needs-you-send-14'));
      await act(async () => {
        const confirm = screen.getByTestId('home-send-confirm-confirm');
        void fireEvent.press(confirm);
        void fireEvent.press(confirm);
      });

      await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend).toHaveBeenCalledWith(
        expect.objectContaining({ chapterAssignmentId: 14, to: 'peer_check' }),
      );
      expect(card()).toBeNull();
    },
  );

  it('says so when the server kept the chapter', async () => {
    mockSend.mockResolvedValue('kept');
    await shown();
    await fireEvent.press(screen.getByTestId('home-needs-you-send-14'));
    await fireEvent.press(screen.getByTestId('home-send-confirm-confirm'));
    expect(await screen.findByText(stageSendKept('Mark 14'))).toBeTruthy();
  });

  it('keeps the card and the question on a failure, then retries', async () => {
    mockSend.mockRejectedValueOnce(new Error('disk'));
    const onSent = await shown();
    await fireEvent.press(screen.getByTestId('home-needs-you-send-14'));
    await fireEvent.press(screen.getByTestId('home-send-confirm-confirm'));
    expect(await screen.findByText(STAGE_SEND_FAILED)).toBeTruthy();
    expect(onSent).not.toHaveBeenCalled();
    expect(
      screen.queryByTestId('home-needs-you-send-14', {
        includeHiddenElements: true,
      }),
    ).not.toBeNull();

    mockSend.mockResolvedValueOnce('queued');
    await fireEvent.press(screen.getByTestId('home-send-confirm-confirm'));
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    expect(mockSend).toHaveBeenCalledTimes(2);
  });
});
