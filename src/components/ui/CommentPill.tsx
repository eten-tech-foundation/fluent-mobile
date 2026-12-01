import React, { useEffect, useState } from 'react';
import { type StyleProp, type ViewStyle } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';
import Animated, {
  interpolate,
  type SharedValue,
  useAnimatedStyle,
} from 'react-native-reanimated';
import { useHaptics } from '../../hooks/useHaptics';
import { useTheme, useThemedStyles } from '../../theme/useTheme';
import { PauseFill, PlayFill } from './icons';
import { OPEN_MS, useOpenEase } from './motion';
import { PROGRESS_RING_SIZE, ProgressRing } from './ProgressRing';
import { BUTTON_SIZE, RoundButton } from './RoundButton';

/** Wave bars in a comment: 2 wide, space/4 apart, at most 30 (176pt). */
const BAR_WIDTH = 2;
export const COMMENT_MAX_BARS = 30;
/** Bar rows: 28 in a resting pill, 44 when selected or in the Comment card. */
const ROW_SHORT = 28;
export const ROW_TALL = 44;
const BAR_MIN = 4;
/** Figma Comment pill: 48 tall at rest, 76 when selected. */
const PILL_HEIGHT = 48;
const PILL_SELECTED_HEIGHT = 76;
/** The play button grows in from 60% as the pill opens (Q25). */
const PLAY_FROM_SCALE = 0.6;

export interface CommentBarsProps {
  levels: readonly number[];
  /** Played (fg/primary) or Marked (fg/secondary). */
  tone: 'played' | 'marked';
  /**
   * 0–1 through the whole comment: bars playback has passed are Played
   * whatever the tone.
   */
  playedTo?: number;
  rowHeight: number;
  /** 0–1: the row grows from `rowHeight` to ROW_TALL as a pill opens. */
  open?: SharedValue<number>;
}

const barHeight = (level: number, row: number) =>
  Math.round(BAR_MIN + Math.min(1, Math.max(0, level)) * (row - BAR_MIN));

function Bar({
  level,
  rowHeight,
  open,
  style,
}: {
  level: number;
  rowHeight: number;
  open?: SharedValue<number>;
  style: StyleProp<ViewStyle>;
}) {
  const rest = barHeight(level, rowHeight);
  const tall = barHeight(level, ROW_TALL);
  const grow = useAnimatedStyle(() => ({
    height: open ? interpolate(open.value, [0, 1], [rest, tall]) : rest,
  }));
  return <Animated.View style={[style, grow]} />;
}

/**
 * A comment's waveform: Figma Wave bars in a row, the newest at the end.
 * Longer comments show their last 30 bars.
 */
export function CommentBars({
  levels,
  tone,
  playedTo = 0,
  rowHeight,
  open,
}: CommentBarsProps) {
  const styles = useThemedStyles(t => ({
    row: { flexDirection: 'row', alignItems: 'center', gap: t.spacing.xs },
    bar: {
      width: BAR_WIDTH,
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgPrimary,
    },
    marked: { backgroundColor: t.roles.fgSecondary },
  }));
  const grow = useAnimatedStyle(() => ({
    height: open
      ? interpolate(open.value, [0, 1], [rowHeight, ROW_TALL])
      : rowHeight,
  }));
  const shown = levels.slice(-COMMENT_MAX_BARS);
  const passed = Math.round(Math.min(1, Math.max(0, playedTo)) * levels.length);
  const played = Math.max(0, passed - (levels.length - shown.length));
  return (
    <Animated.View style={[styles.row, grow]}>
      {shown.map((level, i) => (
        <Bar
          key={i}
          level={level}
          rowHeight={rowHeight}
          open={open}
          style={[
            styles.bar,
            tone === 'marked' && i >= played && styles.marked,
          ]}
        />
      ))}
    </Animated.View>
  );
}

export interface CommentPillProps {
  /** The comment's levels, oldest first. */
  levels: readonly number[];
  /**
   * Selected: 76 tall with a stroke/2 fg/primary ring, Marked bars and a
   * play button at the end.
   */
  selected?: boolean;
  /** Selects the comment. */
  onPress?: () => void;
  /**
   * Plays the selected comment. While it plays, the button shows Pause in a
   * Progress ring and the bars light up as playback passes them.
   */
  onPlay?: () => void;
  playing?: boolean;
  /** 0–1, how far the comment has played. */
  progress?: number;
  /** e.g. "Naomi's comment, 0:36 to 0:46". */
  accessibilityLabel: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Figma Comment pill (2772:923): one saved comment in the reviewer's stack,
 * shown when the text pane is off. The author's face sits beside it.
 */
export function CommentPill({
  levels,
  selected = false,
  onPress,
  onPlay,
  playing = false,
  progress = 0,
  accessibilityLabel,
  style,
  testID,
}: CommentPillProps) {
  const haptics = useHaptics();
  const { spacing, radius, stroke } = useTheme();
  const styles = useThemedStyles(t => ({
    pill: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      backgroundColor: t.roles.surfaceSunken,
    },
    // Figma draws the Selected ring outside the pill, so it's an overlay and
    // the stack's rows don't shift for it.
    ring: {
      position: 'absolute',
      top: -t.stroke[2],
      left: -t.stroke[2],
      right: -t.stroke[2],
      bottom: -t.stroke[2],
      borderWidth: t.stroke[2],
      borderColor: t.roles.fgPrimary,
    },
    // The whole pill but its play button selects it.
    hit: {
      height: '100%',
      justifyContent: 'center',
      paddingLeft: t.spacing.lg,
    },
    // The play button's room opens with the pill; the button stays at its end.
    slot: { alignItems: 'flex-end' },
    play: { marginRight: t.spacing.md },
    // The progress ring sits around the button without moving it or the bars.
    playRing: {
      margin: -(PROGRESS_RING_SIZE - BUTTON_SIZE) / 2,
      marginRight: t.spacing.md - (PROGRESS_RING_SIZE - BUTTON_SIZE) / 2,
    },
  }));
  const open = useOpenEase(selected ? 1 : 0);
  // The play button stays until the pill has closed around it.
  const [closing, setClosing] = useState(false);
  const [wasSelected, setWasSelected] = useState(selected);
  if (wasSelected !== selected) {
    setWasSelected(selected);
    setClosing(!selected);
  }
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => setClosing(false), OPEN_MS);
    return () => clearTimeout(timer);
  }, [closing]);
  const withPlay = Boolean(onPlay);
  // A pill's full radius is half its 48pt height; Selected is radius/md.
  const rest = PILL_HEIGHT / 2;
  const tight = radius.md;
  const ringGap = stroke[2];
  const pillStyle = useAnimatedStyle(() => ({
    height: interpolate(
      open.value,
      [0, 1],
      [PILL_HEIGHT, PILL_SELECTED_HEIGHT],
    ),
    borderRadius: interpolate(open.value, [0, 1], [rest, tight]),
  }));
  const ringStyle = useAnimatedStyle(() => ({
    opacity: open.value,
    borderRadius: interpolate(
      open.value,
      [0, 1],
      [rest + ringGap, tight + ringGap],
    ),
  }));
  const hitStyle = useAnimatedStyle(() => ({
    paddingRight: withPlay
      ? interpolate(open.value, [0, 1], [spacing.lg, spacing.md])
      : spacing.lg,
  }));
  const slotStyle = useAnimatedStyle(() => ({
    width: open.value * (BUTTON_SIZE + spacing.md),
    opacity: open.value,
    transform: [
      { scale: interpolate(open.value, [0, 1], [PLAY_FROM_SCALE, 1]) },
    ],
  }));
  return (
    <Animated.View style={[styles.pill, style, pillStyle]} testID={testID}>
      <Animated.View
        pointerEvents="none"
        style={[styles.ring, ringStyle]}
        testID={testID ? `${testID}-ring` : undefined}
      />
      <Pressable
        onPressIn={() => haptics.press()}
        onPress={onPress}
        disabled={!onPress}
        android_disableSound
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ selected }}
        style={styles.hit}
        testID={testID ? `${testID}-select` : undefined}
      >
        <Animated.View style={hitStyle}>
          <CommentBars
            levels={levels}
            tone={selected ? 'marked' : 'played'}
            playedTo={playing ? progress : 0}
            rowHeight={ROW_SHORT}
            open={open}
          />
        </Animated.View>
      </Pressable>
      {onPlay ? (
        <Animated.View
          pointerEvents={selected ? 'box-none' : 'none'}
          importantForAccessibility={selected ? 'auto' : 'no-hide-descendants'}
          style={[styles.slot, slotStyle]}
          testID={testID ? `${testID}-slot` : undefined}
        >
          {!selected && !closing ? null : playing ? (
            <ProgressRing
              value={progress}
              accessibilityLabel="Comment played"
              style={styles.playRing}
              testID={testID ? `${testID}-progress` : undefined}
            >
              <RoundButton
                variant="flat"
                selected
                announceSelected={false}
                icon={PauseFill}
                accessibilityLabel="Pause the comment"
                onPress={onPlay}
                testID={testID ? `${testID}-play` : undefined}
              />
            </ProgressRing>
          ) : (
            <RoundButton
              variant="flat"
              selected
              announceSelected={false}
              icon={PlayFill}
              accessibilityLabel="Play the comment"
              onPress={onPlay}
              style={styles.play}
              testID={testID ? `${testID}-play` : undefined}
            />
          )}
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}
