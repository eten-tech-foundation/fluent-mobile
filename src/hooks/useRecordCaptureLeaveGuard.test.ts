import { Alert, type AlertButton } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';
import { resetRecordCaptureGateForTests } from '../navigation/recordCaptureGate';
import type { CaptureControls } from '../types/captureControls';
import { useRecordCaptureLeaveGuard } from './useRecordCaptureLeaveGuard';

let mockOnPrevented: ((options: { repeat: () => void }) => void) | undefined;

jest.mock('expo-router', () => ({
  useNavigation: () => ({ addListener: () => () => undefined }),
  usePreventRemove: (
    _enabled: boolean,
    onPrevented: typeof mockOnPrevented,
  ) => {
    mockOnPrevented = onPrevented;
    return () => undefined;
  },
}));

const alert = jest.spyOn(Alert, 'alert');

/** A take whose recorder follows the same ownership rules as useVerseAudio. */
function fakeTake(live: boolean) {
  const take = {
    token: {} as object | null,
    live,
    resumePending: false,
  };
  const controls = {
    resume: jest.fn(async () => undefined),
    discardCapture: jest.fn(async () => {
      take.token = null;
      take.live = false;
    }),
    getCaptureToken: jest.fn(() => take.token),
    isLive: jest.fn(() => take.live || take.resumePending),
    pauseForLeave: jest.fn(async (_token: object): Promise<boolean> => {
      take.live = false;
      take.resumePending = false;
      return true;
    }),
    resumeForLeave: jest.fn(async (token: object) => {
      if (take.token === token) take.live = true;
    }),
  } satisfies CaptureControls;
  return { take, controls };
}

async function renderGuard(controls: CaptureControls | null) {
  const view = await renderHook(() => useRecordCaptureLeaveGuard());
  await act(async () => {
    view.result.current.onRegisterCaptureControls(controls);
    view.result.current.onCaptureActiveChange(true);
  });
  return view;
}

async function press(label: string, call = -1) {
  const buttons = alert.mock.calls.at(call)?.[2] as AlertButton[];
  const button = buttons.find(b => b.text === label);
  expect(button).toBeDefined();
  await act(async () => button?.onPress?.());
}

/** Holds `pauseForLeave` until the returned function settles it. */
function deferPause(controls: ReturnType<typeof fakeTake>['controls']) {
  let finish!: (paused: boolean) => void;
  controls.pauseForLeave.mockImplementationOnce(
    () =>
      new Promise<boolean>(resolve => {
        finish = resolve;
      }),
  );
  return (paused: boolean) => act(async () => finish(paused));
}

describe('useRecordCaptureLeaveGuard', () => {
  beforeEach(() => {
    alert.mockReset();
    mockOnPrevented = undefined;
    resetRecordCaptureGateForTests();
  });
  afterAll(() => alert.mockRestore());

  it.each(['guarded action', 'route removal'])(
    'pauses a live take before asking, and Resume continues it (%s)',
    async kind => {
      const { take, controls } = fakeTake(true);
      const token = take.token;
      const finishPause = deferPause(controls);
      const { result } = await renderGuard(controls);
      const leave = jest.fn();

      await act(async () => {
        if (kind === 'route removal') mockOnPrevented?.({ repeat: leave });
        else result.current.guardAction(leave);
      });
      expect(controls.pauseForLeave).toHaveBeenCalledWith(token);
      expect(alert).not.toHaveBeenCalled();

      await finishPause(true);
      expect(alert).toHaveBeenCalledTimes(1);

      await press('Resume');
      expect(controls.resumeForLeave).toHaveBeenCalledTimes(1);
      expect(controls.resumeForLeave).toHaveBeenCalledWith(token);
      expect(controls.discardCapture).not.toHaveBeenCalled();
      expect(leave).not.toHaveBeenCalled();
    },
  );

  it('leaves a take the user had paused as it was', async () => {
    const { controls } = fakeTake(false);
    const { result } = await renderGuard(controls);

    await act(async () => result.current.guardAction(jest.fn()));
    expect(alert).toHaveBeenCalledTimes(1);
    await press('Resume');

    expect(controls.pauseForLeave).not.toHaveBeenCalled();
    expect(controls.resumeForLeave).not.toHaveBeenCalled();
    expect(controls.resume).not.toHaveBeenCalled();
  });

  it('pauses a take whose Resume is still starting', async () => {
    const { take, controls } = fakeTake(false);
    take.resumePending = true;
    const { result } = await renderGuard(controls);

    await act(async () => result.current.guardAction(jest.fn()));

    expect(controls.pauseForLeave).toHaveBeenCalledWith(take.token);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('discards the paused take, then leaves', async () => {
    const { controls } = fakeTake(true);
    const { result } = await renderGuard(controls);
    const leave = jest.fn();

    await act(async () => result.current.guardAction(leave));
    await press('Discard');

    expect(controls.discardCapture).toHaveBeenCalledTimes(1);
    expect(controls.resumeForLeave).not.toHaveBeenCalled();
    expect(leave).toHaveBeenCalledTimes(1);
  });

  it('asks once while the pause is pending', async () => {
    const { controls } = fakeTake(true);
    const finishPause = deferPause(controls);
    const { result } = await renderGuard(controls);

    await act(async () => {
      result.current.guardAction(jest.fn());
      mockOnPrevented?.({ repeat: jest.fn() });
    });
    await finishPause(true);

    expect(controls.pauseForLeave).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('lets a second prompt resume the take the first one paused', async () => {
    const { controls } = fakeTake(true);
    const { result } = await renderGuard(controls);

    await act(async () => result.current.guardAction(jest.fn()));
    await act(async () => result.current.guardAction(jest.fn()));
    expect(alert).toHaveBeenCalledTimes(2);

    await press('Resume', 0);
    expect(controls.resumeForLeave).not.toHaveBeenCalled();
    await press('Resume', 1);
    expect(controls.resumeForLeave).toHaveBeenCalledTimes(1);
  });

  it.each(['ended', 'replaced', 'not paused'])(
    'does not ask when the take is %s during the pause',
    async kind => {
      const { take, controls } = fakeTake(true);
      const finishPause = deferPause(controls);
      const { result } = await renderGuard(controls);

      await act(async () => result.current.guardAction(jest.fn()));
      if (kind === 'ended') take.token = null;
      if (kind === 'replaced') take.token = {};
      await finishPause(kind !== 'not paused');
      expect(alert).not.toHaveBeenCalled();
      expect(controls.resumeForLeave).not.toHaveBeenCalled();

      // The next attempt isn't stuck behind the dropped one.
      await act(async () => result.current.guardAction(jest.fn()));
      expect(alert).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['ended', 'replaced'])(
    'neither starts the mic nor discards when the take %s under the prompt',
    async kind => {
      const { take, controls } = fakeTake(true);
      const token = take.token;
      const { result } = await renderGuard(controls);
      const leave = jest.fn();

      await act(async () => result.current.guardAction(leave));
      take.token = kind === 'ended' ? null : {};
      await press('Resume');
      // By identity: toHaveBeenCalledWith would accept the replacement's `{}`.
      expect(controls.resumeForLeave).toHaveBeenCalledTimes(1);
      expect(controls.resumeForLeave.mock.calls[0]?.[0]).toBe(token);
      expect(take.live).toBe(false);
      expect(controls.resume).not.toHaveBeenCalled();

      take.token = {};
      await act(async () => result.current.guardAction(leave));
      take.token = kind === 'ended' ? null : {};
      await press('Discard');
      expect(controls.discardCapture).not.toHaveBeenCalled();
      expect(leave).not.toHaveBeenCalled();
    },
  );

  it('does not ask once the screen is gone', async () => {
    const { controls } = fakeTake(true);
    const finishPause = deferPause(controls);
    const { result, unmount } = await renderGuard(controls);

    await act(async () => result.current.guardAction(jest.fn()));
    await unmount();
    await finishPause(true);

    expect(alert).not.toHaveBeenCalled();
  });

  it.each(['saving', 'stopping'])(
    'says the take is saving while it is %s',
    async kind => {
      const { take, controls } = fakeTake(true);
      take.token = null;
      const { result } = await renderGuard(kind === 'saving' ? null : controls);

      await act(async () => result.current.guardAction(jest.fn()));

      expect(alert.mock.calls[0]?.[0]).toBe('Saving take');
      expect(controls.pauseForLeave).not.toHaveBeenCalled();
    },
  );
});
