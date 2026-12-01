import React, { memo, useLayoutEffect, useRef, useState } from 'react';
import {
  type AccessibilityActionEvent,
  type LayoutChangeEvent,
  type StyleProp,
  StyleSheet,
  View,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useHaptics } from '../../hooks/useHaptics';
import { useTheme, useThemedStyles } from '../../theme/useTheme';
import { PauseFill, PlayFill } from './icons';
import { OPEN_MS, useOpenEase } from './motion';
import { PLAYHEAD_HEAD, Playhead } from './Playhead';
import { PROGRESS_RING_SIZE, ProgressRing } from './ProgressRing';
import { RangeBand } from './RangeBand';
import { RANGE_CHIP_HEIGHT, RangeChip } from './RangeChip';
import { MARKER_HEIGHT, MARKER_LANE, RangeMarker } from './RangeMarker';
import { RANGE_HEIGHT, RangeWindow } from './RangeWindow';
import { BUTTON_SIZE, RoundButton } from './RoundButton';

/** Figma Range window: 12pt of waveform per second of the take, at 1×. */
export const PX_PER_SECOND = 12;
/** A Wave bar (2 wide) every space/4, so two bars per second. */
const BAR_WIDTH = 2;
const BAR_SLOT = 6;
export const BARS_PER_SECOND = PX_PER_SECOND / BAR_SLOT;
/** Figma Range window: a range is 3 to 30 seconds. */
export const MIN_RANGE = 3;
export const MAX_RANGE = 30;
/** Wave bar heights 4 to 52 in the 68pt row. */
const BAR_MIN = 4;
const BAR_MAX = 52;
/** Figma's zone keeps two lanes above the waveform. */
const FIGMA_LANES = 2;
/** Figma Range zone: the top lane sits 12pt down; lane 0 ends 2pt above the wave. */
const TOP_ROOM = 12;
const MARKER_TO_WAVE = 2;
/**
 * The part of Figma's zone that grows with `scale`: the marker row, a second
 * lane and the waveform row. At scale 1.5 the zone is half this taller.
 */
export const SCALED_ZONE_HEIGHT =
  MARKER_HEIGHT + (FIGMA_LANES - 1) * MARKER_LANE + RANGE_HEIGHT;
/** A horizontal drag starts after 6pt; 12pt of vertical travel first lets the page scroll. */
const PAN_SLOP = 6;
const VERTICAL_FAIL = 12;
/** A finger this close to the window's edge resizes instead of scrolling. */
const EDGE_GRAB = 20;
/** Bars this far outside the frame still mount, so a drag never shows a gap. */
const WINDOW_MARGIN = 160;
/** Before the frame is measured. */
const UNMEASURED_WIDTH = 480;
/** One TalkBack swipe moves or resizes the range by a second. */
const A11Y_STEP = 1;
/** The bg/default ring that sets the play knob off the window (Figma: 3pt). */
const KNOB_RING = 3;
/** Playing the range, the playhead reaches this far past the window's edges, at 1×. */
const PLAYHEAD_OVERHANG = 8;
/** Zoomed in, the window stops this far inside the frame's edges. */
const FIT_MARGIN = 24;

export interface ReviewRange {
  /** Seconds into the take. */
  start: number;
  end: number;
}

export interface RangeComment extends ReviewRange {
  id: string;
  /** Who left it; their face sits on its marker. */
  author: string;
}

export type RangeWaveformMode =
  | 'idle'
  | 'playingRange'
  | 'playing'
  | 'recording';

export interface RangeWaveformProps {
  /** The take's levels, 0–1, two per second (`BARS_PER_SECOND`). */
  levels: readonly number[];
  /** The take's length in seconds. */
  duration: number;
  range: ReviewRange;
  onRangeChange: (range: ReviewRange) => void;
  /**
   * Idle: scroll to move the range, pinch or drag an edge to resize it.
   * Playing range: the window stays, a playhead runs through it, and the
   * knob pauses, ringed with how far it has played.
   * Playing: the take plays on from the range. A playhead takes the window's
   * place at the center and the waveform scrolls under it. The time is the
   * caller's to show (RR 05 puts it in the caption), so there's no chip.
   * Recording: the window locks in accent/comment with a Locked chip, and
   * the waveform outside it dims.
   */
  mode?: RangeWaveformMode;
  /** Seconds into the take, while playing. */
  playhead?: number;
  /** Saved comments: a band behind the waveform and a marker above it. */
  comments?: readonly RangeComment[];
  selectedId?: string | null;
  onSelectComment?: (id: string) => void;
  /**
   * The play knob under the window; it pauses while the range plays. Hidden
   * while the take plays or a comment records.
   */
  onPlay?: () => void;
  /**
   * Zooms the zone in from Figma's (1). Heights grow by it: the waveform
   * row and its bars, the markers and their lanes, the playhead. Time
   * widens by it too, but only while the range still fits the frame, and a
   * zoomed-in range can't grow past the frame. The chip and play knob keep
   * their size.
   */
  scale?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** "0:41" from seconds. */
export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v));

/** Keep a range 3–30s long, or up to `longest`, and inside the take. */
export function clampRange(
  start: number,
  end: number,
  duration: number,
  longest = MAX_RANGE,
): ReviewRange {
  const length = clamp(end - start, Math.min(MIN_RANGE, duration), longest);
  const s = clamp(start, 0, Math.max(0, duration - length));
  return { start: s, end: s + length };
}

/**
 * Overlapping ranges stack in lanes, lane 0 nearest the waveform. The
 * selected one rises to lane 1 or above, as in Figma's Range marker.
 */
export function markerLanes(
  comments: readonly RangeComment[],
  selectedId?: string | null,
): Map<string, number> {
  const lanes = new Map<string, number>();
  const ends: number[] = [];
  const sorted = [...comments].sort((a, b) => a.start - b.start);
  for (const c of sorted) {
    let lane = c.id === selectedId ? 1 : 0;
    while (lane < ends.length && ends[lane] > c.start) lane++;
    while (ends.length <= lane) ends.push(-1);
    ends[lane] = c.end;
    lanes.set(c.id, lane);
  }
  return lanes;
}

/**
 * How many lanes the zone shows: one with no markers, Figma's two once there
 * are any (a selected marker rises to lane 1, and the waveform shouldn't
 * jump when it does), and more as ranges overlap.
 */
export function laneCount(lanes: ReadonlyMap<string, number>): number {
  return Math.max(
    lanes.size > 0 ? FIGMA_LANES : 1,
    ...[...lanes.values()].map(l => l + 1),
  );
}

/**
 * The range as drawn. A change the zone didn't report itself, like opening a
 * comment, eases there; the finger's and TalkBack's land at once.
 */
function useEasedRange(
  target: ReviewRange,
  reported: React.RefObject<ReviewRange | null>,
  duration: number,
  curve: { x1: number; y1: number; x2: number; y2: number },
): ReviewRange {
  const [drawn, setDrawn] = useState(target);
  const drawnRef = useRef(target);
  const { start, end } = target;
  const { x1, y1, x2, y2 } = curve;
  // A layout effect, so a gesture's next report can't land between the
  // render and this check, and a drag's range is drawn before paint.
  useLayoutEffect(() => {
    const own = reported.current;
    reported.current = null;
    const from = drawnRef.current;
    const land = (r: ReviewRange) => {
      drawnRef.current = r;
      setDrawn(r);
    };
    if (from.start === start && from.end === end) return;
    if (duration === 0 || (own && own.start === start && own.end === end)) {
      land({ start, end });
      return;
    }
    const ease = Easing.bezierFn(x1, y1, x2, y2);
    const t0 = Date.now();
    let frame = 0;
    const step = () => {
      const p = Math.min(1, (Date.now() - t0) / duration);
      const e = ease(p);
      land({
        start: from.start + (start - from.start) * e,
        end: from.end + (end - from.end) * e,
      });
      if (p < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [start, end, duration, reported, x1, y1, x2, y2]);
  return drawn;
}

/**
 * A marker's layer. When selecting a comment changes its lane, it rises or
 * drops there with the opening comment; along the strip it moves at once.
 */
function MarkerLane({
  lane,
  step,
  children,
  testID,
}: {
  lane: number;
  step: number;
  children: React.ReactNode;
  testID?: string;
}) {
  const eased = useOpenEase(lane);
  // The lane lives only in this transform, never in layout, so a re-render
  // can't paint the marker in its new lane before the ease starts. Touches
  // follow the transform.
  const lift = useAnimatedStyle(() => ({
    transform: [{ translateY: -eased.value * step }],
  }));
  return (
    <Animated.View
      pointerEvents="box-none"
      style={[StyleSheet.absoluteFill, lift]}
      testID={testID}
    >
      {children}
    </Animated.View>
  );
}

/** Stable, so the memoized bars don't redraw for a fresh empty list. */
const NO_COMMENTS: readonly RangeComment[] = [];

const barHeight = (level: number, max: number) =>
  Math.round(BAR_MIN + clamp(level, 0, 1) * (max - BAR_MIN));

/**
 * Review's range zone (Figma Range Review, RR 01–21): the official take's
 * waveform scrolling under a fixed Range window, with saved comments as
 * bands and markers, the play knob and the range chip.
 */
export function RangeWaveform({
  levels,
  duration,
  range: target,
  onRangeChange,
  mode = 'idle',
  playhead,
  comments = NO_COMMENTS,
  selectedId = null,
  onSelectComment,
  onPlay,
  scale = 1,
  style,
  testID,
}: RangeWaveformProps) {
  const haptics = useHaptics();
  const theme = useTheme();
  const reduceMotion = useReducedMotion();
  const reported = useRef<ReviewRange | null>(null);
  const range = useEasedRange(
    target,
    reported,
    reduceMotion ? 0 : OPEN_MS,
    theme.motion.easeStandard,
  );
  const styles = useThemedStyles(t => ({
    root: { overflow: 'hidden' },
    layer: { position: 'absolute', top: 0, left: 0 },
    clip: { position: 'absolute', overflow: 'hidden' },
    // Figma dims the waveform outside a recording range to 30%; the nearest
    // Foundations stop is opacity/32.
    dim: { opacity: t.opacity[32] },
    knob: {
      position: 'absolute',
      borderRadius: t.radius.full,
      borderWidth: KNOB_RING,
      borderColor: t.roles.bgDefault,
    },
    // The ring's gap shows bg/default, not the window's stroke under it.
    ringKnob: {
      position: 'absolute',
      borderRadius: t.radius.full,
      backgroundColor: t.roles.bgDefault,
    },
    chipRow: { position: 'absolute', left: 0, right: 0 },
    chip: { alignSelf: 'center' },
  }));

  const [frameWidth, setFrameWidth] = useState(0);
  const onLayout = (e: LayoutChangeEvent) => {
    const next = Math.round(e.nativeEvent.layout.width);
    setFrameWidth(prev => (prev === next ? prev : next));
  };

  // While resizing, or held at 3s or 30s, the window draws heavier.
  const [adjusting, setAdjusting] = useState(false);
  const [atLimit, setAtLimit] = useState(false);
  // Gesture updates can arrive faster than React re-renders, so the tick
  // reads a ref; the state only draws the chip and the heavier window.
  const atLimitRef = useRef(false);
  const length = range.end - range.start;

  // Held through a drag or pinch, so the edge under the finger keeps its
  // scale; a range that no longer fits zooms back out when it ends.
  const [heldZoom, setHeldZoom] = useState<number | null>(null);
  const fitSeconds =
    frameWidth > 0 ? (frameWidth - 2 * FIT_MARGIN) / PX_PER_SECOND : Infinity;
  const zoom = heldZoom ?? Math.min(scale, Math.max(1, fitSeconds / length));
  const pxPerSecond = PX_PER_SECOND * zoom;
  const longest =
    zoom > 1 ? clamp(fitSeconds / zoom, MIN_RANGE, MAX_RANGE) : MAX_RANGE;

  const center = frameWidth / 2;
  const windowWidth = length * pxPerSecond;
  const windowLeft = center - windowWidth / 2;
  const playingRange = mode === 'playingRange' && playhead !== undefined;
  const playing = mode === 'playing' && playhead !== undefined;
  // Playing the take, the waveform scrolls under a playhead held at center.
  const stripX = playing
    ? center - playhead * pxPerSecond
    : windowLeft - range.start * pxPerSecond;
  const at = (seconds: number) => stripX + seconds * pxPerSecond;

  const rowHeight = Math.round(RANGE_HEIGHT * scale);
  const barMax = Math.round(BAR_MAX * scale);
  const markerSize = Math.round(MARKER_HEIGHT * scale);
  const markerLane = Math.round(MARKER_LANE * scale);
  const playheadHead = Math.round(PLAYHEAD_HEAD * scale);
  const overhang = Math.round(PLAYHEAD_OVERHANG * scale);
  const lanes = markerLanes(comments, selectedId);
  const waveTop =
    TOP_ROOM +
    markerSize +
    MARKER_TO_WAVE +
    (laneCount(lanes) - 1) * markerLane;
  const knobSize = BUTTON_SIZE + KNOB_RING * 2;
  const height =
    waveTop + rowHeight + Math.max(knobSize, PROGRESS_RING_SIZE) / 2;

  // Gestures report to JS, like Waveform's scrub: the range is the parent's.
  const drag = useRef<{
    kind: 'scroll' | 'start' | 'end';
    from: ReviewRange;
  } | null>(null);
  const pinchFrom = useRef<ReviewRange | null>(null);
  const editable = mode === 'idle';

  const report = (next: ReviewRange, resizing: boolean) => {
    const nextLength = next.end - next.start;
    const limited =
      resizing &&
      (nextLength <= MIN_RANGE + 1e-6 || nextLength >= longest - 1e-6);
    if (limited && !atLimitRef.current) haptics.tick();
    atLimitRef.current = limited;
    setAtLimit(limited);
    reported.current = next;
    onRangeChange(next);
  };
  /** `x` is where the finger came down, not where the drag activated. */
  const panStart = (x: number) => {
    const toStart = Math.abs(x - windowLeft);
    const toEnd = Math.abs(x - (windowLeft + windowWidth));
    // A short window has both edges in reach; take the nearer one.
    const kind =
      Math.min(toStart, toEnd) > EDGE_GRAB
        ? 'scroll'
        : toEnd < toStart
        ? 'end'
        : 'start';
    drag.current = { kind, from: range };
    setHeldZoom(zoom);
    if (kind !== 'scroll') setAdjusting(true);
  };
  const panUpdate = (dx: number) => {
    const d = drag.current;
    if (!d || pinchFrom.current) return;
    // Scrolling drags the waveform, so the range moves the other way.
    const dt = dx / pxPerSecond;
    // The window stays centered, so an edge moves half as far as its length
    // changes; doubling keeps the edge, and the time under it, on the finger.
    const edge = (2 * dx) / pxPerSecond;
    if (d.kind === 'scroll') {
      report(clampRange(d.from.start - dt, d.from.end - dt, duration), false);
    } else if (d.kind === 'start') {
      const start = clamp(
        d.from.start + edge,
        Math.max(0, d.from.end - longest),
        d.from.end - MIN_RANGE,
      );
      report({ start, end: d.from.end }, true);
    } else {
      const end = clamp(
        d.from.end + edge,
        d.from.start + MIN_RANGE,
        Math.min(duration, d.from.start + longest),
      );
      report({ start: d.from.start, end }, true);
    }
  };
  const gestureEnd = () => {
    drag.current = null;
    pinchFrom.current = null;
    atLimitRef.current = false;
    setHeldZoom(null);
    setAdjusting(false);
    setAtLimit(false);
  };
  const pinchStart = () => {
    pinchFrom.current = range;
    setHeldZoom(zoom);
    setAdjusting(true);
  };
  const pinchUpdate = (factor: number) => {
    const from = pinchFrom.current;
    if (!from) return;
    const mid = (from.start + from.end) / 2;
    const half =
      clamp((from.end - from.start) * factor, MIN_RANGE, longest) / 2;
    report(clampRange(mid - half, mid + half, duration, longest), true);
  };

  const pan = Gesture.Pan()
    .withTestId(`${testID ?? 'range-waveform'}-pan`)
    .enabled(editable)
    .maxPointers(1)
    .activeOffsetX([-PAN_SLOP, PAN_SLOP])
    .failOffsetY([-VERTICAL_FAIL, VERTICAL_FAIL])
    .onStart(e => {
      scheduleOnRN(panStart, e.x - e.translationX);
    })
    .onUpdate(e => {
      scheduleOnRN(panUpdate, e.translationX);
    })
    .onFinalize(() => {
      scheduleOnRN(gestureEnd);
    });
  const pinch = Gesture.Pinch()
    .withTestId(`${testID ?? 'range-waveform'}-pinch`)
    .enabled(editable)
    .onStart(() => {
      scheduleOnRN(pinchStart);
    })
    .onUpdate(e => {
      scheduleOnRN(pinchUpdate, e.scale);
    })
    .onFinalize(() => {
      scheduleOnRN(gestureEnd);
    });

  const onAccessibilityAction = (e: AccessibilityActionEvent) => {
    const { start, end } = target;
    const step = {
      increment: [A11Y_STEP, A11Y_STEP],
      decrement: [-A11Y_STEP, -A11Y_STEP],
      longer: [0, A11Y_STEP],
      shorter: [0, -A11Y_STEP],
    }[e.nativeEvent.actionName];
    if (step) {
      const next = clampRange(
        start + step[0],
        end + step[1],
        duration,
        longest,
      );
      reported.current = next;
      onRangeChange(next);
    }
  };

  // Mount only bars near the frame; a five-minute take has 600 of them.
  const viewWidth = frameWidth || UNMEASURED_WIDTH;
  const first = Math.max(
    0,
    Math.floor(((-stripX - WINDOW_MARGIN) / pxPerSecond) * BARS_PER_SECOND),
  );
  const last = Math.min(
    levels.length,
    Math.ceil(
      ((viewWidth - stripX + WINDOW_MARGIN) / pxPerSecond) * BARS_PER_SECOND,
    ),
  );

  const recording = mode === 'recording';
  // While playing, the bars light up from the range to the playhead.
  const litTo = playingRange
    ? clamp(playhead, range.start, range.end)
    : playing
    ? Math.max(range.start, playhead)
    : range.end;
  const litWidth = (litTo - range.start) * pxPerSecond;
  const played = playingRange ? (playhead - range.start) / length : 0;
  const chip = recording
    ? {
        kind: 'locked' as const,
        text: `${formatTime(range.start)} – ${formatTime(range.end)}`,
      }
    : atLimit
    ? { kind: 'limit' as const, text: `${Math.round(length)}s` }
    : null;
  const id = (part: string) => (testID ? `${testID}-${part}` : undefined);

  return (
    <GestureDetector gesture={Gesture.Simultaneous(pan, pinch)}>
      <View
        onLayout={onLayout}
        style={[styles.root, { height }, style]}
        testID={testID}
      >
        <View
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={`Range ${formatTime(
            target.start,
          )} to ${formatTime(target.end)} of ${formatTime(duration)}`}
          accessibilityHint={
            editable ? 'Swipe up or down to move the range' : undefined
          }
          accessibilityActions={
            editable
              ? [
                  { name: 'increment' },
                  { name: 'decrement' },
                  { name: 'longer', label: 'Make the range longer' },
                  { name: 'shorter', label: 'Make the range shorter' },
                ]
              : []
          }
          onAccessibilityAction={onAccessibilityAction}
          style={[
            styles.layer,
            { top: waveTop, width: viewWidth, height: rowHeight },
          ]}
          testID={id('range')}
        />
        {frameWidth > 0 ? (
          <>
            {comments.map(c => (
              <RangeBand
                key={`band-${c.id}`}
                width={(c.end - c.start) * pxPerSecond}
                height={rowHeight}
                selected={c.id === selectedId}
                style={[styles.layer, { top: waveTop, left: at(c.start) }]}
              />
            ))}
            <Bars
              levels={levels}
              first={first}
              last={last}
              left={stripX}
              top={waveTop}
              zoom={zoom}
              rowHeight={rowHeight}
              barMax={barMax}
              comments={comments}
              style={recording ? styles.dim : undefined}
            />
            {litWidth > 0 ? (
              <View
                pointerEvents="none"
                style={[
                  styles.clip,
                  {
                    top: waveTop,
                    left: at(range.start),
                    width: litWidth,
                    height: rowHeight,
                  },
                ]}
                testID={id('lit')}
              >
                <Bars
                  levels={levels}
                  first={first}
                  last={last}
                  left={stripX - at(range.start)}
                  top={0}
                  zoom={zoom}
                  rowHeight={rowHeight}
                  barMax={barMax}
                  played
                />
              </View>
            ) : null}
            {comments.map(c => (
              <MarkerLane
                key={`marker-${c.id}`}
                lane={lanes.get(c.id) ?? 0}
                step={markerLane}
                testID={id(`lane-${c.id}`)}
              >
                <RangeMarker
                  author={c.author}
                  width={(c.end - c.start) * pxPerSecond}
                  size={markerSize}
                  selected={c.id === selectedId}
                  onPress={
                    onSelectComment && editable
                      ? () => onSelectComment(c.id)
                      : undefined
                  }
                  accessibilityLabel={`${c.author}'s comment, ${formatTime(
                    c.start,
                  )} to ${formatTime(c.end)}`}
                  style={[
                    styles.layer,
                    {
                      left: at(c.start),
                      top: waveTop - MARKER_TO_WAVE - markerSize,
                    },
                  ]}
                  testID={id(`marker-${c.id}`)}
                />
              </MarkerLane>
            ))}
            {playing ? null : (
              <RangeWindow
                width={windowWidth}
                height={rowHeight}
                state={
                  recording
                    ? 'recording'
                    : adjusting || atLimit
                    ? 'adjusting'
                    : 'idle'
                }
                style={[styles.layer, { top: waveTop, left: windowLeft }]}
                testID={id('window')}
              />
            )}
            {playing || playingRange ? (
              <Playhead
                height={rowHeight + (playingRange ? 2 * overhang : 0)}
                head={playheadHead}
                style={[
                  styles.layer,
                  {
                    top:
                      waveTop -
                      playheadHead / 2 -
                      (playingRange ? overhang : 0),
                    left: at(playhead) - playheadHead / 2,
                  },
                ]}
                testID={id('playhead')}
              />
            ) : null}
            {chip ? (
              <View
                pointerEvents="none"
                style={[
                  styles.chipRow,
                  { top: waveTop + rowHeight - RANGE_CHIP_HEIGHT / 2 },
                ]}
              >
                <RangeChip
                  kind={chip.kind}
                  text={chip.text}
                  style={styles.chip}
                  testID={id('chip')}
                />
              </View>
            ) : playingRange && onPlay ? (
              <View
                style={[
                  styles.ringKnob,
                  {
                    top: waveTop + rowHeight - PROGRESS_RING_SIZE / 2,
                    left: center - PROGRESS_RING_SIZE / 2,
                  },
                ]}
              >
                <ProgressRing
                  value={played}
                  accessibilityLabel="Range played"
                  testID={id('progress')}
                >
                  <RoundButton
                    variant="flat"
                    selected
                    announceSelected={false}
                    icon={PauseFill}
                    accessibilityLabel="Pause"
                    onPress={onPlay}
                    testID={id('play')}
                  />
                </ProgressRing>
              </View>
            ) : editable && onPlay ? (
              <View
                style={[
                  styles.knob,
                  {
                    top: waveTop + rowHeight - knobSize / 2,
                    left: center - knobSize / 2,
                  },
                ]}
              >
                <RoundButton
                  variant="flat"
                  selected
                  announceSelected={false}
                  icon={PlayFill}
                  accessibilityLabel="Play the range"
                  onPress={onPlay}
                  testID={id('play')}
                />
              </View>
            ) : null}
          </>
        ) : null}
      </View>
    </GestureDetector>
  );
}

interface BarsProps {
  levels: readonly number[];
  first: number;
  last: number;
  /** Where bar 0 would sit. */
  left: number;
  top: number;
  /** Bars and the gaps between them widen with it. */
  zoom: number;
  rowHeight: number;
  /** The tallest bar, at level 1. */
  barMax: number;
  /**
   * Off: Wave bar Unplayed (fg/inactive), or Marked (fg/secondary) inside a
   * saved comment. On: Played (fg/primary), for the bars inside the window.
   */
  played?: boolean;
  comments?: readonly RangeComment[];
  style?: StyleProp<ViewStyle>;
}

/** Figma Wave bar (2409:505), one per half second of the take. */
const Bars = memo(function Bars({
  levels,
  first,
  last,
  left,
  top,
  zoom,
  rowHeight,
  barMax,
  played = false,
  comments = NO_COMMENTS,
  style,
}: BarsProps) {
  const styles = useThemedStyles(t => ({
    fill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
    bar: {
      position: 'absolute',
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgInactive,
    },
    marked: { backgroundColor: t.roles.fgSecondary },
    played: { backgroundColor: t.roles.fgPrimary },
  }));
  const bars = [];
  for (let i = first; i < last; i++) {
    const h = barHeight(levels[i] ?? 0, barMax);
    const t = i / BARS_PER_SECOND;
    const marked = !played && comments.some(c => t >= c.start && t < c.end);
    bars.push(
      <View
        key={i}
        style={[
          styles.bar,
          played ? styles.played : marked ? styles.marked : null,
          {
            left: left + i * BAR_SLOT * zoom,
            top: top + (rowHeight - h) / 2,
            width: BAR_WIDTH * zoom,
            height: h,
          },
        ]}
      />,
    );
  }
  return (
    <View pointerEvents="none" style={[styles.fill, style]}>
      {bars}
    </View>
  );
});
