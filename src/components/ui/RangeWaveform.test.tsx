import 'react-native-gesture-handler/jestSetup';
import React, { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { State } from 'react-native-gesture-handler';
import {
  fireGestureHandler,
  getByGestureTestId,
} from 'react-native-gesture-handler/jest-utils';
import { getAnimatedStyle } from 'react-native-reanimated';
import {
  MAX_RANGE,
  MIN_RANGE,
  RangeWaveform,
  clampRange,
  formatTime,
  laneCount,
  markerLanes,
  type RangeComment,
  type RangeWaveformMode,
  type ReviewRange,
} from './RangeWaveform';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';

jest.mock('../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

let mockReduceMotion = false;
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  ...jest.requireActual('react-native-reanimated'),
  useReducedMotion: () => mockReduceMotion,
}));

const mockHaptics = { press: jest.fn(), tick: jest.fn() };
jest.mock('../../hooks/useHaptics', () => ({
  useHaptics: () => mockHaptics,
}));

const DURATION = 120;
const LEVELS = Array.from({ length: DURATION * 2 }, (_, i) => (i % 7) / 7);
const COMMENTS: RangeComment[] = [
  { id: 'a', author: 'Naomi', start: 10, end: 20 },
  { id: 'b', author: 'Joseph', start: 15, end: 25 },
];

function Controlled({
  mode = 'idle',
  playhead,
  comments = [],
  onPlay,
  onRange,
  initial = { start: 30, end: 40 },
  scale,
  duration = DURATION,
}: {
  mode?: RangeWaveformMode;
  playhead?: number;
  comments?: RangeComment[];
  onPlay?: () => void;
  onRange?: (r: ReviewRange) => void;
  initial?: ReviewRange;
  scale?: number;
  duration?: number;
}) {
  const [range, setRange] = useState(initial);
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <RangeWaveform
      levels={LEVELS.slice(0, duration * 2)}
      duration={duration}
      range={range}
      onRangeChange={r => {
        onRange?.(r);
        setRange(r);
      }}
      mode={mode}
      playhead={playhead}
      comments={comments}
      selectedId={selected}
      onSelectComment={setSelected}
      onPlay={onPlay}
      scale={scale}
      testID="range"
    />
  );
}

type Shift = Record<string, number>;
/** A layer's static style, with what the UI thread last drew over it. */
const look = (id: string) => {
  const node = screen.getByTestId(id);
  return { ...StyleSheet.flatten(node.props.style), ...getAnimatedStyle(node) };
};
/** How far a layer's transform moves it. */
const shift = (id: string, axis = 'translateX') =>
  (getAnimatedStyle(screen.getByTestId(id)).transform as Shift[]).find(
    t => axis in t,
  )?.[axis] as number;
/** Lets the UI thread draw a frame. */
const frame = () => act(() => jest.advanceTimersByTime(16));

async function renderMeasured(node: React.ReactElement) {
  await render(node);
  await fireEvent(screen.getByTestId('range'), 'layout', {
    nativeEvent: { layout: { width: 412, height: 166, x: 0, y: 0 } },
  });
}

describe('range helpers', () => {
  it('formats seconds as m:ss', () => {
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(41.9)).toBe('0:41');
    expect(formatTime(339)).toBe('5:39');
  });

  it('keeps a range 3 to 30 seconds long and inside the take', () => {
    expect(clampRange(10, 11, 120)).toEqual({ start: 10, end: 10 + MIN_RANGE });
    expect(clampRange(10, 60, 120)).toEqual({ start: 10, end: 10 + MAX_RANGE });
    expect(clampRange(-5, 5, 120)).toEqual({ start: 0, end: 10 });
    expect(clampRange(115, 125, 120)).toEqual({ start: 110, end: 120 });
  });

  it('keeps a range no longer than a take shorter than 30 seconds', () => {
    expect(clampRange(0, 40, 20)).toEqual({ start: 0, end: 20 });
    // TalkBack's "longer" on a range that already fills the take.
    expect(clampRange(0, 21, 20)).toEqual({ start: 0, end: 20 });
    // A pinch out from 5–15s, past the take at both ends.
    expect(clampRange(-5, 25, 20, MAX_RANGE)).toEqual({ start: 0, end: 20 });
    // A take shorter than the 3s minimum is the whole range.
    expect(clampRange(0, 5, 2)).toEqual({ start: 0, end: 2 });
  });

  it('stacks overlapping markers in lanes and raises the selected one', () => {
    expect([...markerLanes(COMMENTS)]).toEqual([
      ['a', 0],
      ['b', 1],
    ]);
    // Selected rises to lane 1, so the other drops to lane 0.
    expect(markerLanes(COMMENTS, 'a').get('a')).toBe(1);
    expect(markerLanes(COMMENTS, 'a').get('b')).toBe(0);
    // A lone selected marker still rises.
    expect(markerLanes([COMMENTS[0]], 'a').get('a')).toBe(1);
  });

  it('shows one lane until there is a marker, then two, then as many as stack', () => {
    expect(laneCount(markerLanes([]))).toBe(1);
    // Two, so selecting it can rise without the waveform moving.
    expect(laneCount(markerLanes([COMMENTS[0]]))).toBe(2);
    expect(laneCount(markerLanes([COMMENTS[0]], 'a'))).toBe(2);
    const third = { id: 'c', author: 'Grace', start: 18, end: 22 };
    expect(laneCount(markerLanes([...COMMENTS, third]))).toBe(3);
  });
});

describe('RangeWaveform', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPreferenceStore();
  });
  afterEach(() => {
    jest.useRealTimers();
    mockReduceMotion = false;
  });

  it('shows the window and play knob when idle, and plays on the knob', async () => {
    const onPlay = jest.fn();
    await renderMeasured(<Controlled onPlay={onPlay} />);

    expect(screen.getByTestId('range-window')).toBeTruthy();
    expect(screen.queryByTestId('range-chip')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Play the range'));
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it('zooms the zone in, wider and taller', async () => {
    await renderMeasured(<Controlled comments={COMMENTS} scale={1.5} />);

    // The 10s window: Figma's 120 × 68 becomes 180 × 102.
    expect(look('range-window')).toMatchObject({ width: 180, height: 102 });
    // Faces grow from 28 to 42; the marker spans its 10s at 180.
    expect(look('range-lane-a').width).toBe(180);
    expect(look('range-marker-a').height).toBe(42);
  });

  it('drops the second lane until there is a marker, at any zoom', async () => {
    const zone = () =>
      StyleSheet.flatten(screen.getByTestId('range').props.style).height;
    await renderMeasured(<Controlled scale={1.5} />);
    const empty = zone();
    await renderMeasured(<Controlled comments={[COMMENTS[0]]} scale={1.5} />);
    // A 32pt lane, at 1.5×.
    expect(zone() - empty).toBe(48);
  });

  it("zooms a long range only as far as the frame, and won't grow it past", async () => {
    const onRange = jest.fn();
    await renderMeasured(
      <Controlled
        scale={1.5}
        initial={{ start: 30, end: 55 }}
        onRange={onRange}
      />,
    );

    // 25s won't fit at 1.5×; it zooms to fill 412 less 24 a side.
    const window = look('range-window');
    expect(window.width).toBeCloseTo(364);
    expect(window.height).toBe(102);
    await fireEvent(
      screen.getByLabelText('Range 0:30 to 0:55 of 2:00'),
      'accessibilityAction',
      { nativeEvent: { actionName: 'longer' } },
    );
    const [grown] = onRange.mock.calls[onRange.mock.calls.length - 1];
    expect(grown.end - grown.start).toBeCloseTo(25);
  });

  describe('when a pinch shrinks a long range', () => {
    // 25s fits the 364pt frame at about 1.21×, and the pinch holds that zoom
    // while it shrinks the range to 10s; at rest, 10s zooms to the full 1.5×.
    const heldWidth = 10 * (364 / 25);
    const restWidth = 10 * 12 * 1.5;
    const pinchTo10s = async () => {
      jest.useFakeTimers();
      await renderMeasured(
        <Controlled scale={1.5} initial={{ start: 30, end: 55 }} />,
      );
      fireGestureHandler(getByGestureTestId('range-pinch'), [
        { state: State.BEGAN, scale: 1 },
        { state: State.ACTIVE, scale: 1 },
        { state: State.ACTIVE, scale: 0.4 },
        { state: State.END, scale: 0.4 },
      ]);
      await frame();
    };

    it('eases to the zoom it rests at when the fingers lift', async () => {
      await pinchTo10s();
      // About a quarter of the ease's 380ms: partway, the bars with it.
      await act(() => jest.advanceTimersByTime(100));
      const partway = look('range-window').width;
      expect(partway).toBeGreaterThan(heldWidth + 5);
      expect(partway).toBeLessThan(restWidth - 5);
      expect(shift('range-strip', 'scaleX')).toBeCloseTo(partway / 10 / 12);

      await act(() => jest.advanceTimersByTime(500));
      expect(look('range-window').width).toBeCloseTo(restWidth);
    });

    it('holds the zoom a new drag finds partway through the ease', async () => {
      await pinchTo10s();
      await act(() => jest.advanceTimersByTime(100));
      const partway = look('range-window').width;
      // Scrolling keeps the range's length; held, the zoom stays put too.
      fireGestureHandler(getByGestureTestId('range-pan'), [
        { state: State.BEGAN, x: 40, translationX: 0 },
        { state: State.ACTIVE, x: 30, translationX: -10 },
        { state: State.ACTIVE, x: 20, translationX: -20 },
      ]);
      await frame();
      // Within the frame the ease ran on before the drag took hold.
      expect(look('range-window').width).toBeCloseTo(partway, 0);
    });

    it('lands there at once with reduced motion', async () => {
      mockReduceMotion = true;
      await pinchTo10s();
      expect(look('range-window').width).toBeCloseTo(restWidth);
    });
  });

  it('stops a zoomed drag or pinch at the longest range that fits', async () => {
    // At 1.5× a second is 18pt, so 364pt of frame fits 20.2s, not 30.
    const longest = (412 - 48) / 12 / 1.5;
    const onRange = jest.fn();
    await renderMeasured(<Controlled scale={1.5} onRange={onRange} />);
    // The 10s window is 180pt wide, centered: its right edge is at x 296.
    fireGestureHandler(getByGestureTestId('range-pan'), [
      { state: State.BEGAN, x: 296, translationX: 0 },
      { state: State.ACTIVE, x: 302, translationX: 6 },
      { state: State.ACTIVE, x: 696, translationX: 400 },
      { state: State.END, x: 696, translationX: 400 },
    ]);
    await act(async () => {});
    const [dragged] = onRange.mock.calls[onRange.mock.calls.length - 1];
    expect(dragged.end - dragged.start).toBeCloseTo(longest);
    expect(mockHaptics.tick).toHaveBeenCalledTimes(1);

    await renderMeasured(<Controlled scale={1.5} onRange={onRange} />);
    fireGestureHandler(getByGestureTestId('range-pinch'), [
      { state: State.BEGAN, scale: 1 },
      { state: State.ACTIVE, scale: 1 },
      { state: State.ACTIVE, scale: 3 },
      { state: State.END, scale: 3 },
    ]);
    await act(async () => {});
    const [pinched] = onRange.mock.calls[onRange.mock.calls.length - 1];
    expect(pinched.end - pinched.start).toBeCloseTo(longest);
  });

  it('moves and resizes the range with TalkBack actions, within limits', async () => {
    const onRange = jest.fn();
    await renderMeasured(<Controlled onRange={onRange} />);
    const range = screen.getByLabelText('Range 0:30 to 0:40 of 2:00');
    expect(range.props.accessibilityRole).toBe('adjustable');

    await fireEvent(range, 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' },
    });
    expect(onRange).toHaveBeenLastCalledWith({ start: 31, end: 41 });

    await fireEvent(
      screen.getByLabelText('Range 0:31 to 0:41 of 2:00'),
      'accessibilityAction',
      {
        nativeEvent: { actionName: 'shorter' },
      },
    );
    expect(onRange).toHaveBeenLastCalledWith({ start: 31, end: 40 });
  });

  it('scrolls the range when the waveform is dragged', async () => {
    const onRange = jest.fn();
    await renderMeasured(<Controlled onRange={onRange} />);

    // Dragging the waveform 120pt left moves the range 10s later.
    fireGestureHandler(getByGestureTestId('range-pan'), [
      { state: State.BEGAN, x: 100, translationX: 0 },
      { state: State.ACTIVE, x: 40, translationX: -60 },
      { state: State.ACTIVE, x: -20, translationX: -120 },
      { state: State.END, x: -20, translationX: -120 },
    ]);
    await act(async () => {});

    expect(onRange).toHaveBeenLastCalledWith({ start: 40, end: 50 });
  });

  it("resizes from the window's edge and ticks once at the limit", async () => {
    const onRange = jest.fn();
    await renderMeasured(<Controlled onRange={onRange} />);

    // The 10s window is 120pt wide, centered: its right edge is at x 266.
    // The first ACTIVE event only starts the drag; each later one updates.
    fireGestureHandler(getByGestureTestId('range-pan'), [
      { state: State.BEGAN, x: 266, translationX: 0 },
      { state: State.ACTIVE, x: 272, translationX: 6 },
      { state: State.ACTIVE, x: 466, translationX: 200 },
      { state: State.ACTIVE, x: 566, translationX: 300 },
      { state: State.ACTIVE, x: 666, translationX: 400 },
      { state: State.END, x: 666, translationX: 400 },
    ]);
    await act(async () => {});

    expect(onRange).toHaveBeenCalledTimes(3);
    expect(onRange).toHaveBeenLastCalledWith({
      start: 30,
      end: 30 + MAX_RANGE,
    });
    // Three updates past 30s, one tick: it fires on reaching the limit.
    expect(mockHaptics.tick).toHaveBeenCalledTimes(1);
  });

  it('keeps the dragged edge under the finger', async () => {
    const onRange = jest.fn();
    await renderMeasured(<Controlled onRange={onRange} />);

    // The window stays centered, so 60pt of drag lengthens it 10s (120pt).
    fireGestureHandler(getByGestureTestId('range-pan'), [
      { state: State.BEGAN, x: 266, translationX: 0 },
      { state: State.ACTIVE, x: 272, translationX: 6 },
      { state: State.ACTIVE, x: 326, translationX: 60 },
      { state: State.END, x: 326, translationX: 60 },
    ]);
    await act(async () => {});

    expect(onRange).toHaveBeenLastCalledWith({ start: 30, end: 40 + 10 });
    expect(mockHaptics.tick).not.toHaveBeenCalled();
  });

  it('keeps a take under 3s as the whole range when its edge is dragged', async () => {
    const onRange = jest.fn();
    await renderMeasured(
      <Controlled
        duration={2}
        initial={{ start: 0, end: 2 }}
        onRange={onRange}
      />,
    );

    // The 2s window is 24pt wide, centered: its left edge is at x 194.
    fireGestureHandler(getByGestureTestId('range-pan'), [
      { state: State.BEGAN, x: 194, translationX: 0 },
      { state: State.ACTIVE, x: 188, translationX: -6 },
      { state: State.ACTIVE, x: 170, translationX: -24 },
      { state: State.END, x: 170, translationX: -24 },
    ]);
    await act(async () => {});

    expect(onRange).toHaveBeenCalled();
    for (const [range] of onRange.mock.calls) {
      expect(range).toEqual({ start: 0, end: 2 });
    }
  });

  it('judges the edge grab where the finger came down', async () => {
    const onRange = jest.fn();
    await renderMeasured(<Controlled onRange={onRange} />);

    // Down 16pt outside the right edge; the drag activates 30pt further out.
    fireGestureHandler(getByGestureTestId('range-pan'), [
      { state: State.BEGAN, x: 282, translationX: 0 },
      { state: State.ACTIVE, x: 312, translationX: 30 },
      { state: State.ACTIVE, x: 318, translationX: 36 },
      { state: State.END, x: 318, translationX: 36 },
    ]);
    await act(async () => {});

    // A resize keeps the start; a scroll would have moved it.
    expect(onRange).toHaveBeenLastCalledWith({ start: 30, end: 46 });
  });

  it('locks while recording: Locked chip, no knob, markers not tappable', async () => {
    await renderMeasured(
      <Controlled mode="recording" comments={COMMENTS} onPlay={jest.fn()} />,
    );

    expect(screen.getByText('0:30 – 0:40')).toBeTruthy();
    // Centered under the window, not pinned to the zone's left edge.
    expect(
      StyleSheet.flatten(screen.getByTestId('range-chip').props.style),
    ).toMatchObject({ alignSelf: 'center' });
    expect(screen.queryByLabelText('Play the range')).toBeNull();
    const marker = screen.getByLabelText("Naomi's comment, 0:10 to 0:20");
    expect(marker.props.accessibilityRole).toBeUndefined();
    const range = screen.getByLabelText('Range 0:30 to 0:40 of 2:00');
    expect(range.props.accessibilityActions).toEqual([]);
    // Not announced as a control TalkBack can swipe to adjust.
    expect(range.props.accessibilityRole).toBeUndefined();
    expect(range.props.accessibilityHint).toBeUndefined();
  });

  it('keeps the window while the range plays, the knob pausing in its ring', async () => {
    const onPlay = jest.fn();
    await renderMeasured(
      <Controlled mode="playingRange" playhead={37.5} onPlay={onPlay} />,
    );
    expect(screen.getByTestId('range-window')).toBeTruthy();
    expect(screen.queryByTestId('range-chip')).toBeNull();
    // 7.5s into the 10s window at 146: 90pt in. The line reaches 8pt past
    // the window's top (42) and bottom, under a 10pt head.
    expect(shift('range-playhead')).toBe(146 + 90 - 5);
    expect(look('range-playhead').top).toBe(42 - 5 - 8);
    const [line] = screen.getByTestId('range-playhead').children;
    const { style } = (line as Exclude<typeof line, string>).props;
    expect(StyleSheet.flatten(style).height).toBe(68 + 16 + 5);
    expect(
      screen.getByLabelText('Range played').props.accessibilityValue,
    ).toMatchObject({ now: 75 });
    await fireEvent.press(screen.getByLabelText('Pause'));
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it('plays on under a centered playhead, the window and chip gone', async () => {
    await renderMeasured(
      <Controlled mode="playing" playhead={33.4} comments={COMMENTS} />,
    );
    expect(screen.queryByTestId('range-window')).toBeNull();
    expect(screen.queryByLabelText('Play the range')).toBeNull();
    // RR 05 shows the time in the caption, not on the waveform.
    expect(screen.queryByTestId('range-chip')).toBeNull();
    // The playhead holds at the center (206) and the waveform scrolls under
    // it: Naomi's marker at 0:10 sits 23.4s left of it.
    expect(shift('range-playhead')).toBe(206 - 5);
    expect(shift('range-lane-a')).toBeCloseTo(206 - 23.4 * 12);
    // Bars light from the range's start, 3.4s back, up to the playhead.
    expect(shift('range-lit')).toBeCloseTo(206 - 3.4 * 12);
    expect(look('range-lit').width).toBeCloseTo(3.4 * 12);
  });

  describe('handed a range, like an opened comment', () => {
    const zone = (range: ReviewRange) => (
      <RangeWaveform
        levels={LEVELS}
        duration={DURATION}
        range={range}
        onRangeChange={jest.fn()}
        comments={[COMMENTS[0]]}
        testID="range"
      />
    );
    // The window stays centered at 146; the strip moves under it, so
    // Naomi's marker at 0:10 sits at 146 + (10 - start) * 12.
    const markerAt = (start: number) => 146 + (10 - start) * 12;
    const marker = () => shift('range-lane-a');
    const renderAt = async (range: ReviewRange) => {
      const view = await render(zone(range));
      await fireEvent(screen.getByTestId('range'), 'layout', {
        nativeEvent: { layout: { width: 412, height: 166, x: 0, y: 0 } },
      });
      return view;
    };

    it('eases there', async () => {
      jest.useFakeTimers();
      const { rerender } = await renderAt({ start: 30, end: 40 });
      expect(marker()).toBe(markerAt(30));

      await rerender(zone({ start: 60, end: 70 }));
      await act(() => jest.advanceTimersByTime(100));
      expect(marker()).toBeLessThan(markerAt(30));
      expect(marker()).toBeGreaterThan(markerAt(60));
      await act(() => jest.advanceTimersByTime(400));
      expect(marker()).toBe(markerAt(60));
    });

    it('turns to a new range from wherever the last ease got to', async () => {
      jest.useFakeTimers();
      const { rerender } = await renderAt({ start: 30, end: 40 });
      await rerender(zone({ start: 60, end: 70 }));
      await act(() => jest.advanceTimersByTime(100));
      const between = marker();

      await rerender(zone({ start: 90, end: 100 }));
      await act(() => jest.advanceTimersByTime(16));
      expect(marker()).toBeLessThanOrEqual(between);
      await act(() => jest.advanceTimersByTime(500));
      expect(marker()).toBe(markerAt(90));
    });

    it('lands at once with reduced motion', async () => {
      mockReduceMotion = true;
      jest.useFakeTimers();
      const { rerender } = await renderAt({ start: 30, end: 40 });
      await rerender(zone({ start: 60, end: 70 }));
      await frame();
      expect(marker()).toBe(markerAt(60));
    });

    it('reads the range it was handed to TalkBack', async () => {
      jest.useFakeTimers();
      const { rerender } = await renderAt({ start: 30, end: 40 });
      await rerender(zone({ start: 60, end: 70 }));
      expect(screen.getByLabelText('Range 1:00 to 1:10 of 2:00')).toBeTruthy();
    });
  });

  describe('on the UI thread', () => {
    const zone = (
      props: Partial<React.ComponentProps<typeof RangeWaveform>>,
    ) => (
      <RangeWaveform
        levels={LEVELS}
        duration={DURATION}
        range={{ start: 30, end: 40 }}
        onRangeChange={jest.fn()}
        comments={[COMMENTS[0]]}
        testID="range"
        {...props}
      />
    );
    const measure = () =>
      fireEvent(screen.getByTestId('range'), 'layout', {
        nativeEvent: { layout: { width: 412, height: 166, x: 0, y: 0 } },
      });
    // The window is centered at 146, so Naomi's marker at 0:10 sits at
    // 146 + (10 - start) * 12.
    const markerAt = (start: number) => 146 + (10 - start) * 12;

    it('draws a drag without waiting for the parent, and eases back to a range it kept', async () => {
      jest.useFakeTimers();
      const onRangeChange = jest.fn();
      await render(zone({ onRangeChange }));
      await measure();

      // Dragged 120pt left: 10s later. This parent keeps 0:30–0:40.
      fireGestureHandler(getByGestureTestId('range-pan'), [
        { state: State.BEGAN, x: 100, translationX: 0 },
        { state: State.ACTIVE, x: 40, translationX: -60 },
        { state: State.ACTIVE, x: -20, translationX: -120 },
        { state: State.END, x: -20, translationX: -120 },
      ]);
      await frame();
      expect(onRangeChange).toHaveBeenLastCalledWith({ start: 40, end: 50 });
      expect(shift('range-lane-a')).toBeLessThan(markerAt(40) + 20);

      await act(() => jest.advanceTimersByTime(500));
      expect(shift('range-lane-a')).toBe(markerAt(30));
    });

    it('runs the playhead on between reports, and lands a seek at once', async () => {
      jest.useFakeTimers();
      const playAt = (playhead: number) =>
        zone({ mode: 'playingRange', playhead });
      // 1s into the window at 146, under a 10pt head.
      const headAt = (seconds: number) => 146 + (seconds - 30) * 12 - 5;
      const { rerender } = await render(playAt(31));
      await measure();
      expect(shift('range-playhead')).toBe(headAt(31));

      await rerender(playAt(31.1));
      await act(() => jest.advanceTimersByTime(90));
      expect(shift('range-playhead')).toBeGreaterThan(headAt(31));
      expect(shift('range-playhead')).toBeLessThan(headAt(31.1));
      await act(() => jest.advanceTimersByTime(200));
      expect(shift('range-playhead')).toBeCloseTo(headAt(31.1));

      await rerender(playAt(38));
      await frame();
      expect(shift('range-playhead')).toBeCloseTo(headAt(38));
    });

    it('lands each report at once with reduced motion', async () => {
      mockReduceMotion = true;
      jest.useFakeTimers();
      const playAt = (playhead: number) =>
        zone({ mode: 'playingRange', playhead });
      const { rerender } = await render(playAt(31));
      await measure();
      await rerender(playAt(31.1));
      await frame();
      expect(shift('range-playhead')).toBeCloseTo(146 + 1.1 * 12 - 5);
    });

    it('draws the playhead where playback starts, not where it last stopped', async () => {
      jest.useFakeTimers();
      const { rerender } = await render(
        zone({ mode: 'playingRange', playhead: 31 }),
      );
      await measure();
      await rerender(zone({ mode: 'idle' }));
      await rerender(zone({ mode: 'playingRange', playhead: 38 }));
      expect(shift('range-playhead')).toBe(146 + 8 * 12 - 5);
    });

    // A parent that takes every drag, and can be handed a range.
    function Steered({ to }: { to: ReviewRange }) {
      const [range, setRange] = useState(to);
      const [handed, setHanded] = useState(to);
      if (handed !== to) {
        setHanded(to);
        setRange(to);
      }
      return zone({ range, onRangeChange: setRange });
    }
    const firstBar = () => {
      const [bar] = screen.getByTestId('range-strip').children;
      return StyleSheet.flatten(
        (bar as Exclude<typeof bar, string>).props.style,
      ).left;
    };

    it('keeps the bars along a long ease mounted, and lets them go after', async () => {
      jest.useFakeTimers();
      const { rerender } = await render(
        <Steered to={{ start: 30, end: 40 }} />,
      );
      await measure();
      expect(firstBar()).toBe(0);

      await rerender(<Steered to={{ start: 100, end: 110 }} />);
      await act(() => jest.advanceTimersByTime(100));
      expect(firstBar()).toBe(0);
      await act(() => jest.advanceTimersByTime(400));
      expect(firstBar()).toBeGreaterThan(0);
    });

    it('lets the bars go when a drag cuts an ease short', async () => {
      jest.useFakeTimers();
      const { rerender } = await render(
        <Steered to={{ start: 30, end: 40 }} />,
      );
      await measure();
      await rerender(<Steered to={{ start: 100, end: 110 }} />);
      await act(() => jest.advanceTimersByTime(150));

      fireGestureHandler(getByGestureTestId('range-pan'), [
        { state: State.BEGAN, x: 146, translationX: 0 },
        { state: State.ACTIVE, x: 140, translationX: -6 },
        { state: State.ACTIVE, x: 134, translationX: -12 },
        { state: State.END, x: 134, translationX: -12 },
      ]);
      await act(() => jest.advanceTimersByTime(500));
      // The drag took the range from partway along the ease.
      expect(screen.queryByLabelText('Range 1:40 to 1:50 of 2:00')).toBeNull();
      expect(firstBar()).toBeGreaterThan(0);
    });
  });

  describe('lanes', () => {
    const lift = (id: string) => shift(id, 'translateY');
    const selectNaomi = () =>
      fireEvent.press(screen.getByLabelText("Naomi's comment, 0:10 to 0:20"));

    it('eases markers to their new lanes as a comment opens', async () => {
      jest.useFakeTimers();
      await renderMeasured(<Controlled comments={COMMENTS} />);
      // Joseph's overlaps Naomi's, so it sits a 32pt lane above her. Both are
      // laid out in lane 0; only the lift moves them.
      expect(lift('range-lane-a')).toBeCloseTo(0);
      expect(lift('range-lane-b')).toBe(-32);
      const top = (id: string) =>
        StyleSheet.flatten(screen.getByTestId(id).props.style).top;
      expect(top('range-marker-a')).toBe(top('range-marker-b'));

      // Selected, Naomi's rises to lane 1 and Joseph's drops to lane 0.
      await selectNaomi();
      await act(() => jest.advanceTimersByTime(100));
      expect(lift('range-lane-a')).toBeLessThan(0);
      expect(lift('range-lane-a')).toBeGreaterThan(-32);
      expect(lift('range-lane-b')).toBeLessThan(0);
      expect(lift('range-lane-b')).toBeGreaterThan(-32);

      await act(() => jest.advanceTimersByTime(400));
      expect(lift('range-lane-a')).toBe(-32);
      expect(lift('range-lane-b')).toBeCloseTo(0);
    });

    it('moves markers to their lanes at once with reduce motion on', async () => {
      mockReduceMotion = true;
      jest.useFakeTimers();
      await renderMeasured(<Controlled comments={COMMENTS} />);
      await selectNaomi();
      await act(() => jest.advanceTimersByTime(16));
      expect(lift('range-lane-a')).toBe(-32);
      expect(lift('range-lane-b')).toBeCloseTo(0);
    });
  });

  it('selects a comment from its marker', async () => {
    await renderMeasured(<Controlled comments={COMMENTS} />);
    const marker = screen.getByLabelText("Joseph's comment, 0:15 to 0:25");
    expect(marker.props.accessibilityState).toMatchObject({ selected: false });

    await fireEvent.press(marker);

    expect(
      screen.getByLabelText("Joseph's comment, 0:15 to 0:25").props
        .accessibilityState,
    ).toMatchObject({ selected: true });
  });
});
