import React from 'react';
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
import type { MyWorkChapter } from '../../../../types/db/types';
import { getStageAdvanceDestination } from '../../../../utils/stageAdvancement';
import { ReadyToSend } from './ReadyToSend';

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

const gate = (from = 'draft', over: object = {}) => ({
  visibility: {
    visible: true,
    disabled: false,
    destination: getStageAdvanceDestination(from),
    ...over,
  },
  hasConflict: false,
  hasUnuploadableTakes: false,
});

const card = () => screen.queryByTestId('home-ready-to-send-14');

describe('ReadyToSend', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockRead.mockImplementation(async () => gate());
    mockPending.mockResolvedValue(false);
    mockCoverages.mockResolvedValue([covers(14, 6), covers(15, 4)]);
  });

  async function shown(chapters = [mark(14), mark(15)], onSent = jest.fn()) {
    await render(<ReadyToSend chapters={chapters} onSent={onSent} />);
    await waitFor(() => expect(card()).not.toBeNull());
    return onSent;
  }

  it('shows my recorded draft, and not the unfinished one beside it', async () => {
    await shown();
    expect(
      screen.getByRole('button', {
        name: 'Ready to send. Mark 14 is recorded. Send to Peer Check.',
      }),
    ).toBeTruthy();
    expect(screen.queryByTestId('home-ready-to-send-15')).toBeNull();
    expect(mockRead).toHaveBeenCalledTimes(1);
  });

  it('names the next stage for a peer check', async () => {
    mockRead.mockImplementation(async () => gate('peer_check'));
    await shown([
      mark(14, {
        assignmentStatus: 'peer_check',
        assignedUserId: 5,
        peerCheckerId: 4,
      }),
    ]);
    expect(
      screen.getByRole('button', {
        name: 'Ready to send. Mark 14 is ready for Community Review. Send to Community Review.',
      }),
    ).toBeTruthy();
  });

  it.each([
    ['the gate refuses it', () => mockRead.mockResolvedValue(null)],
    [
      'its takes cannot upload',
      () => mockRead.mockResolvedValue(gate('draft', { disabled: true })),
    ],
    ['a send is queued', () => mockPending.mockResolvedValue(true)],
  ])('stays off Home when %s', async (_name, arrange) => {
    arrange();
    await render(<ReadyToSend chapters={[mark(14)]} onSent={jest.fn()} />);
    await waitFor(() => expect(mockRead).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('home-ready-to-send')).toBeNull();
  });

  it('drops the card as soon as the row has a queued send', async () => {
    const onSent = jest.fn();
    await shown([mark(14), mark(15)], onSent);
    // Holds the next read open, so only the row itself can hide the card.
    mockCoverages.mockReturnValue(new Promise(() => {}));
    await screen.rerender(
      <ReadyToSend chapters={[mark(14), mark(15)]} onSent={onSent} />,
    );
    expect(card()).not.toBeNull();

    await screen.rerender(
      <ReadyToSend
        chapters={[mark(14, { hasPendingStageAdvance: true }), mark(15)]}
        onSent={onSent}
      />,
    );
    expect(card()).toBeNull();
  });

  it('asks first; Cancel sends nothing', async () => {
    await shown();
    await fireEvent.press(screen.getByTestId('home-ready-to-send-14'));
    expect(
      screen.getByText('This marks Mark 14 as ready for Peer Check.'),
    ).toBeTruthy();
    await fireEvent.press(screen.getByTestId('home-send-confirm-cancel'));
    expect(mockSend).not.toHaveBeenCalled();
    expect(card()).not.toBeNull();
  });

  it.each(['confirmed', 'queued'])(
    'sends once, re-reads Home and drops the card when %s',
    async outcome => {
      mockSend.mockImplementation(async () => {
        mockRead.mockResolvedValue(null);
        return outcome;
      });
      const onSent = await shown();
      await fireEvent.press(screen.getByTestId('home-ready-to-send-14'));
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
    await fireEvent.press(screen.getByTestId('home-ready-to-send-14'));
    await fireEvent.press(screen.getByTestId('home-send-confirm-confirm'));
    expect(await screen.findByText(stageSendKept('Mark 14'))).toBeTruthy();
  });

  it('keeps the card and the question on a failure, then retries', async () => {
    mockSend.mockRejectedValueOnce(new Error('disk'));
    const onSent = await shown();
    await fireEvent.press(screen.getByTestId('home-ready-to-send-14'));
    await fireEvent.press(screen.getByTestId('home-send-confirm-confirm'));
    expect(await screen.findByText(STAGE_SEND_FAILED)).toBeTruthy();
    expect(onSent).not.toHaveBeenCalled();
    expect(
      screen.queryByTestId('home-ready-to-send-14', {
        includeHiddenElements: true,
      }),
    ).not.toBeNull();

    mockSend.mockResolvedValueOnce('queued');
    await fireEvent.press(screen.getByTestId('home-send-confirm-confirm'));
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    expect(mockSend).toHaveBeenCalledTimes(2);
  });
});
