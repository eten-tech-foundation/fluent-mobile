import { act, renderHook, waitFor } from '@testing-library/react-native';
import {
  RECORD_AUDIO_CONFLICT_WARNING,
  RECORD_STAGE_ADVANCE_UNUPLOADABLE_WARNING,
  STAGE_SEND_FAILED,
  STAGE_SEND_OK,
  STAGE_SEND_RETRY,
  STAGE_SEND_SENDING,
  stageSendBlocked,
  stageSendKept,
} from '../constants/messages';
import {
  getStageAdvanceDestination,
  stageAdvanceConfirmBody,
} from '../utils/stageAdvancement';
import {
  SEND_READ_BATCH,
  useChapterSends,
  type SendableChapter,
} from './useChapterSends';

const mockRead = jest.fn();
const mockSend = jest.fn();
const mockPending = jest.fn();
const mockChapter = jest.fn();
let mockUserId = 4;
let mockGeneration = 0;
const mockFocusSetters = new Set<(focused: boolean) => void>();

jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void | (() => void)) => {
    const React = require('react');
    const [focused, setFocused] = React.useState(true);
    React.useEffect(() => {
      mockFocusSetters.add(setFocused);
      return () => {
        mockFocusSetters.delete(setFocused);
      };
    }, []);
    React.useEffect(() => (focused ? effect() : undefined), [effect, focused]);
  },
}));

jest.mock('../services/stageSend', () => {
  class StageSendBlockedError extends Error {}
  return {
    StageSendBlockedError,
    readStageSend: (...args: unknown[]) => mockRead(...args),
    sendChapterToStage: (...args: unknown[]) => mockSend(...args),
  };
});

jest.mock('../db/queries', () => ({
  getChapterAssignmentById: (...args: unknown[]) => mockChapter(...args),
  hasPendingStageAdvance: (...args: unknown[]) => mockPending(...args),
}));

jest.mock('../services/storage', () => ({
  getActiveUserGeneration: () => mockGeneration,
  getUserIdSync: () => String(mockUserId),
}));

jest.mock('./useDraftingUnit', () => ({
  useDraftingUnit: () => ({ draftingUnit: 'verse' }),
}));

const mark = (id: number, assignmentStatus = 'draft'): SendableChapter => ({
  id,
  displayLabel: `Mark ${id}`,
  assignmentStatus,
});

const gate = (
  over: {
    from?: string;
    hasConflict?: boolean;
    hasUnuploadableTakes?: boolean;
  } = {},
) => ({
  chapter: {},
  visibility: {
    visible: true,
    disabled: Boolean(over.hasConflict || over.hasUnuploadableTakes),
    destination: getStageAdvanceDestination(over.from ?? 'draft'),
  },
  hasConflict: over.hasConflict ?? false,
  hasUnuploadableTakes: over.hasUnuploadableTakes ?? false,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Props = {
  chapters: SendableChapter[];
  findCandidates: (userId: number) => number[] | Promise<number[]>;
};

async function setup(
  chapters = [mark(14), mark(15)],
  candidates = chapters.map(c => c.id),
) {
  const onSent = jest.fn();
  const initialProps: Props = { chapters, findCandidates: () => candidates };
  const hook = await renderHook(
    (props: Props) => useChapterSends({ ...props, onSent }),
    { initialProps },
  );
  return { ...hook, onSent, initialProps };
}

async function setFocus(focused: boolean) {
  await act(async () => {
    for (const set of mockFocusSetters) set(focused);
  });
}

describe('useChapterSends', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockUserId = 4;
    mockGeneration = 0;
    mockFocusSetters.clear();
    mockRead.mockImplementation(async () => gate());
    mockPending.mockResolvedValue(false);
    mockChapter.mockResolvedValue({ status: 'draft', assignedUserId: 4 });
  });

  /** Renders with both chapters sendable and Mark 14's question open. */
  async function asked() {
    const hook = await setup();
    await waitFor(() => expect(hook.result.current.sends.size).toBe(2));
    await act(() => hook.result.current.open(mark(14)));
    return hook;
  }

  it('asks the gate only about candidates, once, not on every render', async () => {
    const { result, rerender, initialProps } = await setup(
      [mark(14), mark(15), mark(16)],
      [15],
    );
    await waitFor(() => expect(result.current.sends.has(15)).toBe(true));
    await rerender({ ...initialProps });
    await rerender({ ...initialProps });

    expect(mockRead).toHaveBeenCalledTimes(1);
    expect(mockRead).toHaveBeenCalledWith({
      chapterAssignmentId: 15,
      userId: 4,
      draftingUnit: 'verse',
    });
    expect([...result.current.sends.keys()]).toEqual([15]);
  });

  it('reads a long list a batch at a time', async () => {
    let inFlight = 0;
    let most = 0;
    mockRead.mockImplementation(async () => {
      most = Math.max(most, ++inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return gate({ from: 'community_review' });
    });
    const chapters = Array.from({ length: 12 }, (_, i) => mark(i + 1));
    const { result } = await setup(chapters);

    await waitFor(() => expect(result.current.sends.size).toBe(12));
    expect(most).toBe(SEND_READ_BATCH);
  });

  it('keeps the newer answer when an older read lands late', async () => {
    const older = deferred<ReturnType<typeof gate>>();
    mockRead.mockReturnValueOnce(older.promise);
    const { result, rerender, initialProps } = await setup(undefined, [14]);
    await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(1));

    await rerender({ ...initialProps, findCandidates: () => [15] });
    await waitFor(() => expect([...result.current.sends.keys()]).toEqual([15]));

    await act(async () => older.resolve(gate()));
    expect([...result.current.sends.keys()]).toEqual([15]);
  });

  it('offers nothing where the gate refuses, a send is queued, or a read fails, and says which', async () => {
    mockRead.mockImplementation(
      async ({ chapterAssignmentId: id }: { chapterAssignmentId: number }) => {
        if (id === 1) return null;
        if (id === 2) throw new Error('disk');
        return gate();
      },
    );
    mockPending.mockImplementation(async (id: number) => id === 3);
    const { result } = await setup([mark(1), mark(2), mark(3), mark(4)]);

    await waitFor(() => expect(result.current.sends.size).toBe(1));
    expect(result.current.sends.has(4)).toBe(true);
    expect([...result.current.noSends]).toEqual(
      expect.arrayContaining([
        [1, 'incomplete'],
        [2, 'failed'],
      ]),
    );
    expect(result.current.noSends.size).toBe(2);
  });

  it.each([
    ['has left Draft', { status: 'peer_check', assignedUserId: 4 }],
    ["is someone else's", { status: 'draft', assignedUserId: 5 }],
    ['is gone', null],
  ])(
    'does not call a refused chapter incomplete when it %s',
    async (_name, chapter) => {
      mockRead.mockImplementation(
        async ({ chapterAssignmentId: id }: { chapterAssignmentId: number }) =>
          id === 1 ? null : gate(),
      );
      mockChapter.mockResolvedValue(chapter);
      const { result } = await setup([mark(1), mark(2)]);
      await waitFor(() => expect(result.current.sends.has(2)).toBe(true));
      expect(mockChapter).toHaveBeenCalledWith(1);
      expect(result.current.noSends.size).toBe(0);
    },
  );

  it.each([
    [{ hasConflict: true }, RECORD_AUDIO_CONFLICT_WARNING],
    [{ hasUnuploadableTakes: true }, RECORD_STAGE_ADVANCE_UNUPLOADABLE_WARNING],
  ])('says why %j blocks a send, and will not open it', async (over, why) => {
    mockRead.mockResolvedValue(gate(over));
    const { result } = await setup([mark(14)]);
    await waitFor(() =>
      expect(result.current.sends.get(14)?.blocked).toBe(why),
    );
    await act(() => result.current.open(mark(14)));
    expect(result.current.dialog).toBeNull();
  });

  it('names the chapter and stage; Cancel sends nothing', async () => {
    const { result } = await asked();
    expect(result.current.dialog?.title).toBe('Send to Peer Check?');
    expect(result.current.dialog?.message).toBe(
      stageAdvanceConfirmBody('Mark 14', 'Peer Check'),
    );
    await act(() => result.current.dialog?.onCancel());
    expect(result.current.dialog).toBeNull();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('sends only that chapter, once, however often Confirm is pressed', async () => {
    const send = deferred<string>();
    mockSend.mockReturnValue(send.promise);
    const { result, onSent } = await asked();
    await act(() => {
      result.current.dialog?.onConfirm();
      result.current.dialog?.onConfirm();
    });
    expect(result.current.dialog?.confirmLabel).toBe(STAGE_SEND_SENDING);
    await act(() => result.current.dialog?.onConfirm());
    await act(() => result.current.dialog?.onCancel());
    expect(result.current.dialog).not.toBeNull();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith({
      chapterAssignmentId: 14,
      userId: 4,
      draftingUnit: 'verse',
      to: 'peer_check',
    });
    expect(onSent).not.toHaveBeenCalled();
    await act(async () => send.resolve('confirmed'));
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it.each(['confirmed', 'queued'])(
    'closes on %s and withdraws only the sent chapter',
    async outcome => {
      mockSend.mockImplementation(async () => {
        mockPending.mockImplementation(async (id: number) => id === 14);
        return outcome;
      });
      const { result, onSent } = await asked();
      await act(async () => result.current.dialog?.onConfirm());

      expect(result.current.dialog).toBeNull();
      expect([...result.current.sends.keys()]).toEqual([15]);
      expect(onSent).toHaveBeenCalledTimes(1);
    },
  );

  it('says the server kept the chapter, and offers it again after', async () => {
    mockSend.mockResolvedValue('kept');
    const { result, onSent } = await asked();
    await act(async () => result.current.dialog?.onConfirm());
    expect(result.current.dialog?.message).toBe(stageSendKept('Mark 14'));
    expect(result.current.dialog?.confirmLabel).toBe(STAGE_SEND_OK);
    expect(onSent).toHaveBeenCalledTimes(1);

    await act(() => result.current.dialog?.onConfirm());
    expect(result.current.dialog).toBeNull();
    expect(mockSend).toHaveBeenCalledTimes(1);
    // The list can come back unchanged, so the gate is asked again regardless.
    await waitFor(() => expect(result.current.sends.has(14)).toBe(true));
  });

  it('keeps a failure up and sends again on Try again', async () => {
    mockSend.mockRejectedValueOnce(new Error('disk'));
    const { result, onSent } = await asked();
    await act(async () => result.current.dialog?.onConfirm());
    expect(result.current.dialog?.message).toBe(STAGE_SEND_FAILED);
    expect(result.current.dialog?.confirmLabel).toBe(STAGE_SEND_RETRY);
    expect(onSent).not.toHaveBeenCalled();

    mockSend.mockResolvedValueOnce('confirmed');
    await act(async () => result.current.dialog?.onConfirm());
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(result.current.dialog).toBeNull();
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('says when the gate refused at the last moment', async () => {
    const { StageSendBlockedError } = jest.requireMock('../services/stageSend');
    mockSend.mockRejectedValue(new StageSendBlockedError());
    const { result } = await asked();
    await act(async () => result.current.dialog?.onConfirm());
    expect(result.current.dialog?.message).toBe(stageSendBlocked('Peer Check'));
  });

  it('closes a failure once the chapter reached that stage', async () => {
    mockSend.mockRejectedValue(new Error('disk'));
    const { result, rerender, initialProps } = await asked();
    await act(async () => result.current.dialog?.onConfirm());
    expect(result.current.dialog).not.toBeNull();

    await rerender({
      ...initialProps,
      chapters: [mark(14, 'peer_check'), mark(15)],
    });
    expect(result.current.dialog).toBeNull();
  });

  it('drops an unanswered question once the chapter can no longer go', async () => {
    const { result, rerender, initialProps } = await asked();
    expect(result.current.dialog).not.toBeNull();
    await rerender({ ...initialProps, findCandidates: () => [15] });
    await waitFor(() => expect(result.current.sends.has(14)).toBe(false));
    expect(result.current.dialog).toBeNull();

    await rerender({ ...initialProps, findCandidates: () => [14, 15] });
    await waitFor(() => expect(result.current.sends.has(14)).toBe(true));
    expect(result.current.dialog).toBeNull();
  });

  it.each(['resolve', 'reject'] as const)(
    'drops a late %s after the account changed, even back to the first',
    async how => {
      const send = deferred<string>();
      mockSend.mockReturnValue(send.promise);
      const { result, rerender, onSent, initialProps } = await asked();
      await act(() => result.current.dialog?.onConfirm());

      mockUserId = 5;
      mockGeneration = 1;
      await rerender({ ...initialProps });
      expect(result.current.dialog).toBeNull();
      mockUserId = 4;
      mockGeneration = 2;
      await rerender({ ...initialProps });

      await act(async () => {
        if (how === 'resolve') send.resolve('confirmed');
        else send.reject(new Error('late'));
      });
      expect(result.current.dialog).toBeNull();
      expect(onSent).not.toHaveBeenCalled();
    },
  );

  it('drops a result when the account changed without a render', async () => {
    const send = deferred<string>();
    mockSend.mockReturnValue(send.promise);
    const { result, onSent } = await asked();
    await act(() => result.current.dialog?.onConfirm());
    mockUserId = 5;
    mockGeneration = 1;
    await act(async () => send.resolve('kept'));
    expect(result.current.dialog).toBeNull();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('closes the dialog on leaving, and a late send still re-reads the list', async () => {
    const send = deferred<string>();
    mockSend.mockReturnValue(send.promise);
    const { result, onSent } = await asked();
    await act(() => result.current.dialog?.onConfirm());
    await setFocus(false);
    expect(result.current.dialog).toBeNull();

    // Back before it lands: the same chapter can't be sent twice.
    await setFocus(true);
    await act(() => result.current.open(mark(14)));
    expect(result.current.dialog).toBeNull();

    await act(async () => send.resolve('kept'));
    expect(result.current.dialog).toBeNull();
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('leaves a question asked since alone when an earlier send lands', async () => {
    const send = deferred<string>();
    mockSend.mockReturnValue(send.promise);
    const { result, onSent } = await asked();
    await act(() => result.current.dialog?.onConfirm());
    await setFocus(false);
    await setFocus(true);
    await act(() => result.current.open(mark(15)));

    await act(async () => send.resolve('confirmed'));
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(result.current.dialog?.message).toBe(
      stageAdvanceConfirmBody('Mark 15', 'Peer Check'),
    );
  });

  it('drops a late failure after leaving the screen', async () => {
    const send = deferred<string>();
    mockSend.mockReturnValue(send.promise);
    const { result, onSent } = await asked();
    await act(() => result.current.dialog?.onConfirm());
    await setFocus(false);
    await setFocus(true);

    await act(async () => send.reject(new Error('late')));
    expect(result.current.dialog).toBeNull();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('drops a result that lands after unmount', async () => {
    const send = deferred<string>();
    mockSend.mockReturnValue(send.promise);
    const { result, unmount, onSent } = await asked();
    await act(() => result.current.dialog?.onConfirm());
    await unmount();
    await act(async () => send.resolve('confirmed'));
    expect(onSent).not.toHaveBeenCalled();
  });
});
