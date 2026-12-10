import React, { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  cancelAnimation,
  Easing,
  type SharedValue,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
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
/**
 * Bars mount a frame's width of time (at 1×) either side of the range, so
 * the strip can run ahead of a re-render without showing a gap. They mount
 * in chunks, so a drag doesn't redraw them every report.
 */
const BAR_CHUNK = 20;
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
/** A playhead move over a second is a seek, and lands at once. */
const SEEK_JUMP = 1;
/** What a pan is doing, decided where the finger came down. */
const NO_DRAG = 0;
const SCROLL = 1;
const START_EDGE = 2;
const END_EDGE = 3;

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
  'idle' | 'playingRange' | 'playing' | 'recording';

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

const clamp = (v: number, lo: number, hi: number) => {
  'worklet';
  return Math.min(hi, Math.max(lo, v));
};

/**
 * Keep a range 3–30s long, or up to `longest`, and inside the take: never
 * longer than the take itself.
 */
export function clampRange(
  start: number,
  end: number,
  duration: number,
  longest?: number,
): ReviewRange {
  'worklet';
  // In the body, not a default: a worklet doesn't capture defaults.
  const most = Math.min(longest ?? MAX_RANGE, duration);
  const length = clamp(end - start, Math.min(MIN_RANGE, duration), most);
  const s = clamp(start, 0, Math.max(0, duration - length));
  return { start: s, end: s + length };
}

/**
 * How far time widens at rest: `scale`, unless the range wouldn't fit the
 * frame.
 */
function zoomFor(length: number, scale: number, fitSeconds: number) {
  'worklet';
  return Math.min(scale, Math.max(1, fitSeconds / length));
}

/** Zoomed in, a range can only grow as long as the frame shows. */
function longestAt(zoom: number, fitSeconds: number) {
  'worklet';
  return zoom > 1 ? clamp(fitSeconds / zoom, MIN_RANGE, MAX_RANGE) : MAX_RANGE;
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

/** Where the strip is, for one frame of the drawn range and playhead. */
interface Strip {
  zoom: number;
  /** Points per second. */
  px: number;
  windowLeft: number;
  windowWidth: number;
  /** Where 0:00 sits. */
  stripX: number;
}

/** The range and playhead as drawn, on the UI thread. */
interface Drawn {
  start: SharedValue<number>;
  end: SharedValue<number>;
  held: SharedValue<number>;
  settle: SharedValue<number>;
  head: SharedValue<number>;
  place: (
    start: number,
    end: number,
    held: number,
    settle: number,
    head: number,
  ) => Strip;
}

/** Placed along the strip by their transforms. */
const layers = StyleSheet.create({
  placed: { position: 'absolute', top: 0, left: 0 },
  clip: { position: 'absolute', left: 0, overflow: 'hidden' },
  fill: { width: '100%' },
});

/**
 * A marker's layer, laid along the strip from `from` to `to` as it scrolls
 * and zooms. When selecting a comment changes its lane, it rises or drops
 * there with the opening comment.
 */
function MarkerLane({
  drawn,
  from,
  to,
  lane,
  step,
  size,
  top,
  children,
  testID,
}: {
  drawn: Drawn;
  from: number;
  to: number;
  lane: number;
  step: number;
  /** The face; tiny ranges still have one to tap. */
  size: number;
  top: number;
  children: React.ReactNode;
  testID?: string;
}) {
  const eased = useOpenEase(lane);
  const { start, end, held, settle, head, place } = drawn;
  // The lane lives only in this transform, never in layout, so a re-render
  // can't paint the marker in its new lane before the ease starts. Touches
  // follow the transform.
  const lift = useAnimatedStyle(() => {
    const g = place(
      start.value,
      end.value,
      held.value,
      settle.value,
      head.value,
    );
    return {
      width: Math.max(size, (to - from) * g.px),
      transform: [
        { translateX: g.stripX + from * g.px },
        { translateY: -eased.value * step },
      ],
    };
  });
  return (
    <Animated.View
      pointerEvents="box-none"
      style={[layers.placed, { top, height: size }, lift]}
      testID={testID}
    >
      {children}
    </Animated.View>
  );
}

/** A saved comment's band, laid along the strip. */
function BandLayer({
  drawn,
  from,
  to,
  top,
  height,
  children,
}: {
  drawn: Drawn;
  from: number;
  to: number;
  top: number;
  height: number;
  children: React.ReactNode;
}) {
  const { start, end, held, settle, head, place } = drawn;
  const at = useAnimatedStyle(() => {
    const g = place(
      start.value,
      end.value,
      held.value,
      settle.value,
      head.value,
    );
    return {
      width: (to - from) * g.px,
      transform: [{ translateX: g.stripX + from * g.px }],
    };
  });
  return (
    <Animated.View
      pointerEvents="none"
      style={[layers.placed, { top, height }, at]}
    >
      {children}
    </Animated.View>
  );
}

/**
 * The bars' layer: laid out at 1× and zoomed about its middle. Inside the
 * lit clip, it's placed from the range's start.
 */
function BarsLayer({
  drawn,
  width,
  height,
  top,
  fromRange = false,
  style,
  children,
  testID,
}: {
  drawn: Drawn;
  width: number;
  height: number;
  top: number;
  fromRange?: boolean;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
  testID?: string;
}) {
  const { start, end, held, settle, head, place } = drawn;
  const middle = width / 2;
  const at = useAnimatedStyle(() => {
    const g = place(
      start.value,
      end.value,
      held.value,
      settle.value,
      head.value,
    );
    const x = fromRange ? -start.value * g.px : g.stripX;
    return {
      transform: [
        { translateX: x + middle * (g.zoom - 1) },
        { scaleX: g.zoom },
      ],
    };
  });
  return (
    <Animated.View
      pointerEvents="none"
      style={[layers.placed, { top, width, height }, style, at]}
      testID={testID}
    >
      {children}
    </Animated.View>
  );
}

/**
 * The window's played bars, from the range's start up to the playhead while
 * it plays, or the whole range otherwise.
 */
function LitLayer({
  drawn,
  playing,
  top,
  height,
  children,
  testID,
}: {
  drawn: Drawn;
  /** The range plays in its window, or the take plays on from it. */
  playing: 'range' | 'take' | null;
  top: number;
  height: number;
  children: React.ReactNode;
  testID?: string;
}) {
  const { start, end, held, settle, head, place } = drawn;
  const at = useAnimatedStyle(() => {
    const g = place(
      start.value,
      end.value,
      held.value,
      settle.value,
      head.value,
    );
    const litTo =
      playing === 'range'
        ? clamp(head.value, start.value, end.value)
        : playing === 'take'
          ? Math.max(start.value, head.value)
          : end.value;
    return {
      width: Math.max(0, (litTo - start.value) * g.px),
      transform: [{ translateX: g.stripX + start.value * g.px }],
    };
  });
  return (
    <Animated.View
      pointerEvents="none"
      style={[layers.clip, { top, height }, at]}
      testID={testID}
    >
      {children}
    </Animated.View>
  );
}

/** The Range window's layer, centered and as long as the range. */
function WindowLayer({
  drawn,
  top,
  height,
  children,
  testID,
}: {
  drawn: Drawn;
  top: number;
  height: number;
  children: React.ReactNode;
  testID?: string;
}) {
  const { start, end, held, settle, head, place } = drawn;
  const at = useAnimatedStyle(() => {
    const g = place(
      start.value,
      end.value,
      held.value,
      settle.value,
      head.value,
    );
    return {
      width: g.windowWidth,
      transform: [{ translateX: g.windowLeft }],
    };
  });
  return (
    <Animated.View
      pointerEvents="none"
      style={[layers.placed, { top, height }, at]}
      testID={testID}
    >
      {children}
    </Animated.View>
  );
}

/** The playhead's layer, its head centered on the time playing. */
function PlayheadLayer({
  drawn,
  head: headSize,
  top,
  children,
  testID,
}: {
  drawn: Drawn;
  head: number;
  top: number;
  children: React.ReactNode;
  testID?: string;
}) {
  const { start, end, held, settle, head, place } = drawn;
  const at = useAnimatedStyle(() => {
    const g = place(
      start.value,
      end.value,
      held.value,
      settle.value,
      head.value,
    );
    return {
      transform: [{ translateX: g.stripX + head.value * g.px - headSize / 2 }],
    };
  });
  return (
    <Animated.View
      pointerEvents="none"
      style={[layers.placed, { top }, at]}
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
  const styles = useThemedStyles(t => ({
    root: { overflow: 'hidden' },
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
  const length = target.end - target.start;
  const fitSeconds =
    frameWidth > 0 ? (frameWidth - 2 * FIT_MARGIN) / PX_PER_SECOND : Infinity;
  // At rest. While a drag or pinch holds its zoom, only the UI thread knows.
  const zoom = zoomFor(length, scale, fitSeconds);
  const longest = longestAt(zoom, fitSeconds);

  const center = frameWidth / 2;
  const playingRange = mode === 'playingRange' && playhead !== undefined;
  const playing = mode === 'playing' && playhead !== undefined;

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
  const stripWidth = levels.length * BAR_SLOT;

  const start = useSharedValue(target.start);
  const end = useSharedValue(target.end);
  const head = useSharedValue(playhead ?? 0);
  const held = useSharedValue(0);
  const settle = useSharedValue(0);
  const place = useMemo(
    () =>
      (s: number, e: number, h: number, st: number, hd: number): Strip => {
        'worklet';
        // A drag or pinch holds the zoom it started at (`h`, 0 when none).
        // Once it ends, `st` runs 0 to 1 to ease that to the zoom the range
        // rests at.
        const rest = zoomFor(e - s, scale, fitSeconds);
        const z = h > 0 ? h + (rest - h) * st : rest;
        const px = PX_PER_SECOND * z;
        const windowWidth = (e - s) * px;
        const windowLeft = center - windowWidth / 2;
        // Playing the take, the waveform scrolls under a playhead held at
        // center.
        const stripX = playing ? center - hd * px : windowLeft - s * px;
        return { zoom: z, px, windowLeft, windowWidth, stripX };
      },
    [scale, fitSeconds, center, playing],
  );
  const drawn: Drawn = { start, end, held, settle, head, place };

  // A range the zone didn't report itself, like opening a comment, eases
  // there; TalkBack's lands at once. A drag or pinch owns the drawn range
  // until it ends.
  const reported = useRef<ReviewRange | null>(null);
  const gesturing = useRef(false);
  const [gestureEnds, setGestureEnds] = useState(0);
  // Where an ease set out from, so the bars along the way stay mounted.
  // Numbered, so an ease that was cut short clears only its own.
  const [glideFrom, setGlideFrom] = useState<ReviewRange | null>(null);
  const glides = useRef(0);
  const easeMs = reduceMotion ? 0 : OPEN_MS;
  const { x1, y1, x2, y2 } = theme.motion.easeStandard;
  const ease = useMemo(
    () => ({ duration: easeMs, easing: Easing.bezier(x1, y1, x2, y2) }),
    [easeMs, x1, y1, x2, y2],
  );
  useLayoutEffect(() => {
    if (gesturing.current) return;
    const own = reported.current;
    reported.current = null;
    const to = { start: target.start, end: target.end };
    if (start.value === to.start && end.value === to.end) return;
    cancelAnimation(start);
    cancelAnimation(end);
    const glide = ++glides.current;
    if (easeMs === 0 || (own && own.start === to.start && own.end === to.end)) {
      setGlideFrom(null);
      start.value = to.start;
      end.value = to.end;
      return;
    }
    setGlideFrom({ start: start.value, end: end.value });
    const landed = () => {
      if (glides.current === glide) setGlideFrom(null);
    };
    start.value = withTiming(to.start, ease);
    end.value = withTiming(to.end, ease, () => {
      scheduleOnRN(landed);
    });
  }, [target.start, target.end, gestureEnds, easeMs, ease, start, end]);

  // Playback reports every 100ms or so; the playhead runs on between them,
  // linear like Waveform's strip.
  // The playhead mounts once its first report is in, or it would draw a
  // frame where the last playback left it.
  const lastHead = useRef<number | null>(null);
  const [headPlaced, setHeadPlaced] = useState(false);
  const moving = playing || playingRange;
  const releaseMs = theme.motion.releaseMs;
  useLayoutEffect(() => {
    if (!moving || playhead === undefined) {
      lastHead.current = null;
      setHeadPlaced(false);
      return;
    }
    const prev = lastHead.current;
    lastHead.current = playhead;
    cancelAnimation(head);
    if (
      prev === null ||
      reduceMotion ||
      Math.abs(playhead - prev) > SEEK_JUMP
    ) {
      head.value = playhead;
      setHeadPlaced(true);
      return;
    }
    head.value = withTiming(playhead, {
      duration: releaseMs,
      easing: Easing.linear,
    });
  }, [moving, playhead, reduceMotion, releaseMs, head]);

  // Gestures move the drawn range on the UI thread and report each step to
  // JS: the range is the parent's.
  const dragKind = useSharedValue(NO_DRAG);
  const from = useSharedValue<ReviewRange>({ start: 0, end: 0 });
  const pinching = useSharedValue(false);
  const limited = useSharedValue(false);
  const editable = mode === 'idle';

  // The second a drag has reached, so its bars stay mounted even if the
  // parent keeps its own range.
  const [dragAt, setDragAt] = useState<number | null>(null);

  const tick = () => haptics.tick();
  const begin = (resizing: boolean) => {
    gesturing.current = true;
    glides.current += 1;
    setGlideFrom(null);
    if (resizing) setAdjusting(true);
  };
  const report = (next: ReviewRange, isLimited: boolean) => {
    setAtLimit(isLimited);
    setDragAt(Math.round((next.start + next.end) / 2));
    onRangeChange(next);
  };
  const finish = () => {
    gesturing.current = false;
    setAdjusting(false);
    setAtLimit(false);
    setDragAt(null);
    // A parent that kept its own range gets it drawn again.
    setGestureEnds(n => n + 1);
  };
  /** Holds the drawn range and zoom where the gesture finds them. */
  const grab = () => {
    'worklet';
    cancelAnimation(start);
    cancelAnimation(end);
    // Partway through easing back to rest, it holds the zoom it got to.
    cancelAnimation(settle);
    from.value = { start: start.value, end: end.value };
    held.value = place(
      start.value,
      end.value,
      held.value,
      settle.value,
      head.value,
    ).zoom;
    settle.value = 0;
  };
  const apply = (next: ReviewRange, resizing: boolean) => {
    'worklet';
    start.value = next.start;
    end.value = next.end;
    const nextLength = next.end - next.start;
    const most = longestAt(held.value, fitSeconds);
    const isLimited =
      resizing && (nextLength <= MIN_RANGE + 1e-6 || nextLength >= most - 1e-6);
    if (isLimited && !limited.value) scheduleOnRN(tick);
    limited.value = isLimited;
    scheduleOnRN(report, next, isLimited);
  };
  /**
   * Ends a pan or pinch that started; a touch that never became one, like a
   * tap or a page scroll, leaves the range alone.
   */
  const release = (panning: boolean) => {
    'worklet';
    if (panning) {
      if (dragKind.value === NO_DRAG) return;
      dragKind.value = NO_DRAG;
    } else {
      if (!pinching.value) return;
      pinching.value = false;
    }
    if (dragKind.value !== NO_DRAG || pinching.value) return;
    limited.value = false;
    // The gesture held its zoom, so a range it shrank may now rest zoomed
    // further in: ease there rather than jump. Reduce motion lands it on the
    // next frame.
    settle.value = withTiming(1, ease, finished => {
      if (!finished) return;
      held.value = 0;
      settle.value = 0;
    });
    scheduleOnRN(finish);
  };

  const pan = Gesture.Pan()
    .withTestId(`${testID ?? 'range-waveform'}-pan`)
    .enabled(editable)
    .maxPointers(1)
    .activeOffsetX([-PAN_SLOP, PAN_SLOP])
    .failOffsetY([-VERTICAL_FAIL, VERTICAL_FAIL])
    .onStart(e => {
      grab();
      // Judged where the finger came down, not where the drag activated.
      const x = e.x - e.translationX;
      const g = place(
        start.value,
        end.value,
        held.value,
        settle.value,
        head.value,
      );
      const toStart = Math.abs(x - g.windowLeft);
      const toEnd = Math.abs(x - (g.windowLeft + g.windowWidth));
      // A short window has both edges in reach; take the nearer one.
      const kind =
        Math.min(toStart, toEnd) > EDGE_GRAB
          ? SCROLL
          : toEnd < toStart
            ? END_EDGE
            : START_EDGE;
      dragKind.value = kind;
      scheduleOnRN(begin, kind !== SCROLL);
    })
    .onUpdate(e => {
      const kind = dragKind.value;
      if (kind === NO_DRAG || pinching.value) return;
      const f = from.value;
      const px = PX_PER_SECOND * held.value;
      const most = longestAt(held.value, fitSeconds);
      // Scrolling drags the waveform, so the range moves the other way.
      const dt = e.translationX / px;
      // The window stays centered, so an edge moves half as far as its
      // length changes; doubling keeps the edge, and the time under it, on
      // the finger.
      const edge = (2 * e.translationX) / px;
      // A take under 3s is its own shortest range.
      const shortest = Math.min(MIN_RANGE, duration);
      if (kind === SCROLL) {
        apply(clampRange(f.start - dt, f.end - dt, duration), false);
      } else if (kind === START_EDGE) {
        const s = clamp(
          f.start + edge,
          Math.max(0, f.end - most),
          f.end - shortest,
        );
        apply({ start: s, end: f.end }, true);
      } else {
        const en = clamp(
          f.end + edge,
          f.start + shortest,
          Math.min(duration, f.start + most),
        );
        apply({ start: f.start, end: en }, true);
      }
    })
    .onFinalize(() => {
      release(true);
    });
  const pinch = Gesture.Pinch()
    .withTestId(`${testID ?? 'range-waveform'}-pinch`)
    .enabled(editable)
    .onStart(() => {
      grab();
      pinching.value = true;
      scheduleOnRN(begin, true);
    })
    .onUpdate(e => {
      if (!pinching.value) return;
      const f = from.value;
      const most = longestAt(held.value, fitSeconds);
      const mid = (f.start + f.end) / 2;
      const half = clamp((f.end - f.start) * e.scale, MIN_RANGE, most) / 2;
      apply(clampRange(mid - half, mid + half, duration, most), true);
    })
    .onFinalize(() => {
      release(false);
    });

  const onAccessibilityAction = (e: AccessibilityActionEvent) => {
    const step = {
      increment: [A11Y_STEP, A11Y_STEP],
      decrement: [-A11Y_STEP, -A11Y_STEP],
      longer: [0, A11Y_STEP],
      shorter: [0, -A11Y_STEP],
    }[e.nativeEvent.actionName];
    if (step) {
      const next = clampRange(
        target.start + step[0],
        target.end + step[1],
        duration,
        longest,
      );
      reported.current = next;
      onRangeChange(next);
    }
  };

  // Mount only bars near the range; a five-minute take has 600 of them.
  const reach = (frameWidth || UNMEASURED_WIDTH) / PX_PER_SECOND;
  const middle = (r: ReviewRange) => (r.start + r.end) / 2;
  const anchors = playing
    ? [playhead]
    : [
        middle(target),
        ...(glideFrom ? [middle(glideFrom)] : []),
        ...(dragAt === null ? [] : [dragAt]),
      ];
  const first = Math.max(
    0,
    Math.floor(((Math.min(...anchors) - reach) * BARS_PER_SECOND) / BAR_CHUNK) *
      BAR_CHUNK,
  );
  const last = Math.min(
    levels.length,
    Math.ceil(((Math.max(...anchors) + reach) * BARS_PER_SECOND) / BAR_CHUNK) *
      BAR_CHUNK,
  );

  const recording = mode === 'recording';
  const played = playingRange ? (playhead - target.start) / length : 0;
  const chip = recording
    ? {
        kind: 'locked' as const,
        text: `${formatTime(target.start)} – ${formatTime(target.end)}`,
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
          // Recording or playing, the range can't move: no swipe-to-adjust.
          accessibilityRole={editable ? 'adjustable' : undefined}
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
            layers.placed,
            {
              top: waveTop,
              width: frameWidth || UNMEASURED_WIDTH,
              height: rowHeight,
            },
          ]}
          testID={id('range')}
        />
        {frameWidth > 0 ? (
          <>
            {comments.map(c => (
              <BandLayer
                key={`band-${c.id}`}
                drawn={drawn}
                from={c.start}
                to={c.end}
                top={waveTop}
                height={rowHeight}
              >
                <RangeBand height={rowHeight} selected={c.id === selectedId} />
              </BandLayer>
            ))}
            <BarsLayer
              drawn={drawn}
              width={stripWidth}
              height={rowHeight}
              top={waveTop}
              style={recording && styles.dim}
              testID={id('strip')}
            >
              <Bars
                levels={levels}
                first={first}
                last={last}
                rowHeight={rowHeight}
                barMax={barMax}
                comments={comments}
              />
            </BarsLayer>
            <LitLayer
              drawn={drawn}
              playing={playingRange ? 'range' : playing ? 'take' : null}
              top={waveTop}
              height={rowHeight}
              testID={id('lit')}
            >
              <BarsLayer
                drawn={drawn}
                width={stripWidth}
                height={rowHeight}
                top={0}
                fromRange
              >
                <Bars
                  levels={levels}
                  first={first}
                  last={last}
                  rowHeight={rowHeight}
                  barMax={barMax}
                  played
                />
              </BarsLayer>
            </LitLayer>
            {comments.map(c => (
              <MarkerLane
                key={`marker-${c.id}`}
                drawn={drawn}
                from={c.start}
                to={c.end}
                lane={lanes.get(c.id) ?? 0}
                step={markerLane}
                size={markerSize}
                top={waveTop - MARKER_TO_WAVE - markerSize}
                testID={id(`lane-${c.id}`)}
              >
                <RangeMarker
                  author={c.author}
                  width={(c.end - c.start) * PX_PER_SECOND * zoom}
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
                  style={layers.fill}
                  testID={id(`marker-${c.id}`)}
                />
              </MarkerLane>
            ))}
            {playing ? null : (
              <WindowLayer
                drawn={drawn}
                top={waveTop}
                height={rowHeight}
                testID={id('window')}
              >
                <RangeWindow
                  height={rowHeight}
                  state={
                    recording
                      ? 'recording'
                      : adjusting || atLimit
                        ? 'adjusting'
                        : 'idle'
                  }
                />
              </WindowLayer>
            )}
            {(playing || playingRange) && headPlaced ? (
              <PlayheadLayer
                drawn={drawn}
                head={playheadHead}
                top={waveTop - playheadHead / 2 - (playingRange ? overhang : 0)}
                testID={id('playhead')}
              >
                <Playhead
                  height={rowHeight + (playingRange ? 2 * overhang : 0)}
                  head={playheadHead}
                />
              </PlayheadLayer>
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
  rowHeight: number;
  /** The tallest bar, at level 1. */
  barMax: number;
  /**
   * Off: Wave bar Unplayed (fg/inactive), or Marked (fg/secondary) inside a
   * saved comment. On: Played (fg/primary), for the bars inside the window.
   */
  played?: boolean;
  comments?: readonly RangeComment[];
}

/**
 * Figma Wave bar (2409:505), one per half second of the take, laid out at 1×
 * along the strip; the strip zooms them.
 */
const Bars = memo(function Bars({
  levels,
  first,
  last,
  rowHeight,
  barMax,
  played = false,
  comments = NO_COMMENTS,
}: BarsProps) {
  const styles = useThemedStyles(t => ({
    bar: {
      position: 'absolute',
      width: BAR_WIDTH,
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
          { left: i * BAR_SLOT, top: (rowHeight - h) / 2, height: h },
        ]}
      />,
    );
  }
  return <>{bars}</>;
});
