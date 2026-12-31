import React from 'react';
import { StyleSheet } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { useSharedValue } from 'react-native-reanimated';
import { mockPreferenceStore } from '../../../../test/mocks/preferenceStore';
import {
  BAR_MAX,
  BAR_MIN,
  barsInTakeWave,
  TakeCard,
  type FrontTake,
} from './TakeCard';

jest.mock('../../../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

let mockReduceMotion = false;
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  ...jest.requireActual('react-native-reanimated'),
  useReducedMotion: () => mockReduceMotion,
}));

const hidden = { includeHiddenElements: true };
const SLOT = 300;
const SPACING = { md: 12, xs: 4 };
/** Verse 1 at 300pt. A three-digit chip leaves room for one bar fewer. */
const SLOT_BARS = barsInTakeWave(SLOT, 1, SPACING);

function levelHeight(level: number) {
  return BAR_MIN + level * (BAR_MAX - BAR_MIN);
}

function recordingTake(over: Partial<FrontTake> = {}): FrontTake {
  return {
    takeNumber: 1,
    durationMs: 1200,
    levels: [0.2, 0.8],
    progress: 1,
    recording: true,
    official: false,
    ...over,
  };
}

function Card({
  take,
  firstVerse = 1,
  blockedReason = null,
}: {
  take: FrontTake;
  firstVerse?: number;
  blockedReason?: string | null;
}) {
  const mode = useSharedValue(1);
  return (
    <TakeCard
      take={take}
      blockedReason={blockedReason}
      firstVerse={firstVerse}
      mode={mode}
      shown
    />
  );
}

async function renderTake(
  take: FrontTake,
  firstVerse = 1,
  blockedReason: string | null = null,
) {
  const result = await render(
    <Card take={take} firstVerse={firstVerse} blockedReason={blockedReason} />,
  );
  await fireEvent(screen.getByTestId('passage-take-wave-slot'), 'layout', {
    nativeEvent: { layout: { width: SLOT, height: 52 } },
  });
  return result;
}

function barCount() {
  let n = 0;
  while (screen.queryByTestId(`passage-take-wave-bar-${n}`, hidden)) n += 1;
  return n;
}

function barHeight(i: number) {
  return StyleSheet.flatten(
    screen.getByTestId(`passage-take-wave-bar-${i}`, hidden).props.style,
  ).height;
}

describe('TakeCard live waveform', () => {
  beforeEach(() => {
    mockReduceMotion = false;
    mockPreferenceStore();
  });

  it('spreads a short recording across the measured card width, newest last', async () => {
    await renderTake(recordingTake());

    expect(barCount()).toBe(SLOT_BARS);
    expect(barHeight(0)).toBe(levelHeight(0.2));
    expect(barHeight(SLOT_BARS - 1)).toBe(levelHeight(0.8));
    expect(
      screen.getByLabelText('Take 1, recording, 0:01').props.accessibilityRole,
    ).toBe('progressbar');
  });

  it('keeps that wave on pause and continues it on resume', async () => {
    const { rerender } = await renderTake(recordingTake());
    expect(barCount()).toBe(SLOT_BARS);
    expect(barHeight(SLOT_BARS - 1)).toBe(levelHeight(0.8));

    await rerender(
      <Card
        take={recordingTake({
          recording: false,
          paused: true,
          durationMs: 2400,
        })}
      />,
    );
    await fireEvent(screen.getByTestId('passage-take-wave-slot'), 'layout', {
      nativeEvent: { layout: { width: SLOT, height: 52 } },
    });
    expect(barCount()).toBe(SLOT_BARS);
    expect(barHeight(SLOT_BARS - 1)).toBe(levelHeight(0.8));
    expect(screen.getByLabelText('Take 1, paused, 0:02')).toBeTruthy();

    await rerender(
      <Card
        take={recordingTake({
          levels: [0.2, 0.8, 0.5],
          durationMs: 3600,
        })}
      />,
    );
    await fireEvent(screen.getByTestId('passage-take-wave-slot'), 'layout', {
      nativeEvent: { layout: { width: SLOT, height: 52 } },
    });
    expect(barCount()).toBe(SLOT_BARS);
    expect(barHeight(SLOT_BARS - 1)).toBe(levelHeight(0.5));
  });

  it('shows the saved take across the same width after stop', async () => {
    const { rerender } = await renderTake(recordingTake());
    await rerender(
      <Card
        take={recordingTake({
          recording: false,
          progress: 0,
        })}
      />,
    );
    await fireEvent(screen.getByTestId('passage-take-wave-slot'), 'layout', {
      nativeEvent: { layout: { width: SLOT, height: 52 } },
    });

    expect(barCount()).toBe(SLOT_BARS);
    expect(barHeight(0)).toBe(levelHeight(0.2));
    expect(barHeight(SLOT_BARS - 1)).toBe(levelHeight(0.8));
    expect(screen.getByLabelText('Take 1 playback')).toBeTruthy();
  });

  it('starts a new wave for the next take', async () => {
    const { rerender } = await renderTake(recordingTake());
    await rerender(
      <Card
        take={recordingTake({
          takeNumber: 2,
          levels: [0.1],
        })}
      />,
    );
    await fireEvent(screen.getByTestId('passage-take-wave-slot'), 'layout', {
      nativeEvent: { layout: { width: SLOT, height: 52 } },
    });

    expect(barCount()).toBe(SLOT_BARS);
    expect(barHeight(0)).toBe(levelHeight(0.1));
    expect(barHeight(SLOT_BARS - 1)).toBe(levelHeight(0.1));
    expect(screen.getByLabelText('Take 2, recording, 0:01')).toBeTruthy();
  });

  it('drops a bar when the verse chip is three digits wide', async () => {
    await renderTake(recordingTake(), 176);

    expect(barCount()).toBe(barsInTakeWave(SLOT, 176, SPACING));
    expect(barCount()).toBe(SLOT_BARS - 1);
  });

  it('still fills the width when motion is reduced', async () => {
    mockReduceMotion = true;
    await renderTake(recordingTake());

    expect(barCount()).toBe(SLOT_BARS);
  });

  it('shows the full five-take cap message without clipping to one line', async () => {
    const reason =
      'A verse here has 5 takes. Switch to verse by verse in Settings and delete one to record.';
    await renderTake(
      recordingTake({
        recording: false,
        durationMs: 1200,
        onToggleOfficial: () => {},
      }),
      1,
      reason,
    );

    const label = screen.getByText(reason);
    expect(label).toBeTruthy();
    expect(label.props.numberOfLines).toBeUndefined();
    expect(
      StyleSheet.flatten(screen.getByTestId('passage-take-layout').props.style)
        .position,
    ).not.toBe('absolute');
    expect(screen.getByText('0:01')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Make Take 1 official' }),
    ).toBeTruthy();
  });

  it('centers the controls beside a short blocked reason', async () => {
    const reason = 'Paused. Eject finishes the take.';
    await renderTake(
      recordingTake({ paused: true, recording: false }),
      1,
      reason,
    );

    expect(screen.getByText(reason)).toBeTruthy();
    expect(
      StyleSheet.flatten(screen.getByTestId('passage-take-row').props.style)
        .alignItems,
    ).toBe('center');
  });

  it('leaves unblocked take names on one line', async () => {
    await renderTake(recordingTake());

    expect(screen.getByText('Take 1').props.numberOfLines).toBe(1);
  });
});
