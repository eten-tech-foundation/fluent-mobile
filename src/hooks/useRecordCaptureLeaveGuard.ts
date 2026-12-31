import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import {
  useNavigation,
  usePreventRemove,
  type NativeStackNavigationProp,
} from 'expo-router';
import {
  CAPTURE_LEAVE_DISCARD,
  CAPTURE_LEAVE_MESSAGE,
  CAPTURE_LEAVE_RESUME,
  CAPTURE_LEAVE_TITLE,
  CAPTURE_SAVING_MESSAGE,
  CAPTURE_SAVING_TITLE,
} from '../constants/messages';
import { setRecordCaptureGate } from '../navigation/recordCaptureGate';
import type { CaptureControls } from '../types/captureControls';

type LeaveAttempt = {
  /** The take the prompt is about. */
  token: object;
  /** Waiting for the recorder to pause; the prompt isn't up yet. */
  pausing: boolean;
  /** The prompt paused it, so Resume may restart it. */
  pausedByPrompt: boolean;
};

/**
 * Capture gate and leave prompt for the passage screen. While a take is
 * recording, paused, recovered or saving, drawer and
 * account exits see the shared gate, and removing this route prompts first.
 * A live take pauses while the prompt is up, and Resume picks it back up; one
 * the user had already paused stays paused (#884).
 *
 * `onLeaveAttempt` runs when the route starts disappearing (a pop, or another
 * screen opening over it) and again when a removal is blocked by the prompt,
 * so callers can stop playback before the user answers.
 */
export function useRecordCaptureLeaveGuard(onLeaveAttempt?: () => void) {
  const navigation =
    useNavigation<NativeStackNavigationProp<Record<string, undefined>>>();
  const [recordCaptureActive, setRecordCaptureActive] = useState(false);
  // True once a discard has succeeded for the current capture, so the pop that
  // follows (and any later removal) passes the guard without a second prompt.
  const [leaveAllowed, setLeaveAllowed] = useState(false);
  const [captureControls, setCaptureControls] =
    useState<CaptureControls | null>(null);
  const controlsRef = useRef<CaptureControls | null>(null);
  const onRegisterCaptureControls = useCallback(
    (controls: CaptureControls | null) => {
      controlsRef.current = controls;
      setCaptureControls(controls);
    },
    [],
  );
  // A fresh capture re-arms the guard even if a previous discard never
  // consumed its allowance (e.g. discard via tab change, so no pop follows).
  const onCaptureActiveChange = useCallback((active: boolean) => {
    setRecordCaptureActive(active);
    if (active) setLeaveAllowed(false);
  }, []);
  const discardPendingRemoval = useRef(false);
  const disablePreventionRef = useRef<() => void>(() => {});
  /** The prompt pausing its take or on screen. Only the latest one answers. */
  const leaveAttempt = useRef<LeaveAttempt | null>(null);
  useEffect(
    () => () => {
      leaveAttempt.current = null;
    },
    [],
  );

  const showLeavePrompt = useCallback(
    (
      controls: CaptureControls,
      attempt: LeaveAttempt,
      continueAfterDiscard?: () => void,
    ) => {
      attempt.pausing = false;
      Alert.alert(CAPTURE_LEAVE_TITLE, CAPTURE_LEAVE_MESSAGE, [
        {
          text: CAPTURE_LEAVE_RESUME,
          style: 'cancel',
          onPress: () => {
            if (leaveAttempt.current !== attempt) return;
            leaveAttempt.current = null;
            // Does nothing if the take ended or was replaced meanwhile.
            if (attempt.pausedByPrompt) {
              void controls.resumeForLeave(attempt.token);
            }
          },
        },
        {
          text: CAPTURE_LEAVE_DISCARD,
          style: 'destructive',
          onPress: () => {
            if (leaveAttempt.current !== attempt) return;
            leaveAttempt.current = null;
            // Never discard a take the prompt wasn't about.
            if (controls.getCaptureToken() !== attempt.token) return;
            // A second removal while the discard is in flight stays blocked
            // without a new prompt. Reset the flag before continuing, since
            // the continuation can itself remove this route.
            discardPendingRemoval.current = true;
            void controls
              .discardCapture()
              .then(
                () => {
                  // Keep the prop and the hook in sync: state says leave is
                  // allowed, and the hook is disabled now so the continuation
                  // does not wait for the next render.
                  setLeaveAllowed(true);
                  disablePreventionRef.current();
                  return true;
                },
                () => false,
              )
              .finally(() => {
                discardPendingRemoval.current = false;
              })
              .then(succeeded => {
                if (succeeded) continueAfterDiscard?.();
              });
          },
        },
      ]);
    },
    [],
  );

  const alertRecordingInProgress = useCallback(
    (continueAfterDiscard?: () => void) => {
      const controls = controlsRef.current;
      // A Stop takes the token before the state reads saving.
      const token = controls?.getCaptureToken() ?? null;
      if (!controls || token === null) {
        Alert.alert(CAPTURE_SAVING_TITLE, CAPTURE_SAVING_MESSAGE, [
          { text: 'OK', style: 'cancel' },
        ]);
        return;
      }
      const previous = leaveAttempt.current;
      const sameTake = previous?.token === token;
      if (sameTake && previous.pausing) return;
      const needsPause = controls.isLive();
      const attempt: LeaveAttempt = {
        token,
        pausing: needsPause,
        // A prompt replacing one still up keeps its claim on the pause.
        pausedByPrompt: sameTake && previous.pausedByPrompt,
      };
      leaveAttempt.current = attempt;
      if (!needsPause) {
        showLeavePrompt(controls, attempt, continueAfterDiscard);
        return;
      }
      void (async () => {
        const paused = await controls.pauseForLeave(token);
        if (leaveAttempt.current !== attempt) return;
        // The take ended, was replaced or wouldn't pause, so there is nothing
        // to ask about. Leaving again checks afresh.
        if (!paused || controls.getCaptureToken() !== token) {
          leaveAttempt.current = null;
          return;
        }
        attempt.pausedByPrompt = true;
        showLeavePrompt(controls, attempt, continueAfterDiscard);
      })();
    },
    [showLeavePrompt],
  );

  const disablePrevention = usePreventRemove(
    recordCaptureActive && !leaveAllowed,
    ({ repeat }) => {
      onLeaveAttempt?.();
      if (discardPendingRemoval.current) return;
      alertRecordingInProgress(repeat);
    },
  );
  useEffect(() => {
    disablePreventionRef.current = disablePrevention;
  }, [disablePrevention]);

  // Playback should stop as soon as the screen starts disappearing (a pop, or
  // a push over it), not after the transition finishes.
  useEffect(() => {
    return navigation.addListener('transitionStart', event => {
      if (event.data.closing) onLeaveAttempt?.();
    });
  }, [navigation, onLeaveAttempt]);

  useEffect(() => {
    setRecordCaptureGate(recordCaptureActive);
    return () => {
      setRecordCaptureGate(false);
    };
  }, [recordCaptureActive]);

  const guardAction = useCallback(
    (action: () => void) => {
      if (recordCaptureActive) {
        alertRecordingInProgress(action);
        return;
      }
      action();
    },
    [alertRecordingInProgress, recordCaptureActive],
  );

  return {
    recordCaptureActive,
    captureControls,
    onCaptureActiveChange,
    onRegisterCaptureControls,
    alertRecordingInProgress,
    guardAction,
  };
}
