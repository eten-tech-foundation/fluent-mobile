import React from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';
import { useHaptics } from '../../hooks/useHaptics';
import { useThemedStyles } from '../../theme/useTheme';
import { PauseFill, PlayFill } from './icons';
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
}: CommentBarsProps) {
  const styles = useThemedStyles(t => ({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.spacing.xs,
      height: rowHeight,
    },
    bar: {
      width: BAR_WIDTH,
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgPrimary,
    },
    marked: { backgroundColor: t.roles.fgSecondary },
  }));
  const shown = levels.slice(-COMMENT_MAX_BARS);
  const passed = Math.round(Math.min(1, Math.max(0, playedTo)) * levels.length);
  const played = Math.max(0, passed - (levels.length - shown.length));
  return (
    <View style={styles.row}>
      {shown.map((level, i) => (
        <View
          key={i}
          style={[
            styles.bar,
            tone === 'marked' && i >= played && styles.marked,
            {
              height: Math.round(
                BAR_MIN +
                  Math.min(1, Math.max(0, level)) * (rowHeight - BAR_MIN),
              ),
            },
          ]}
        />
      ))}
    </View>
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
  const styles = useThemedStyles(t => ({
    pill: {
      height: PILL_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      borderRadius: t.radius.full,
      backgroundColor: t.roles.surfaceSunken,
    },
    // The whole pill but its play button selects it.
    hit: {
      height: '100%',
      justifyContent: 'center',
      paddingHorizontal: t.spacing.lg,
    },
    hitBeforePlay: { paddingRight: t.spacing.md },
    play: { marginRight: t.spacing.md },
    // The ring sits around the button without moving it or the bars.
    ring: {
      margin: -(PROGRESS_RING_SIZE - BUTTON_SIZE) / 2,
      marginRight: t.spacing.md - (PROGRESS_RING_SIZE - BUTTON_SIZE) / 2,
    },
    // Figma draws the ring outside; the negative margin keeps the stack's
    // rows from shifting when one is selected.
    selected: {
      height: PILL_SELECTED_HEIGHT,
      borderRadius: t.radius.md,
      borderWidth: t.stroke[2],
      borderColor: t.roles.fgPrimary,
      margin: -t.stroke[2],
    },
  }));
  return (
    <View
      style={[styles.pill, selected && styles.selected, style]}
      testID={testID}
    >
      <Pressable
        onPressIn={() => haptics.press()}
        onPress={onPress}
        disabled={!onPress}
        android_disableSound
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ selected }}
        style={[styles.hit, selected && onPlay ? styles.hitBeforePlay : null]}
        testID={testID ? `${testID}-select` : undefined}
      >
        <CommentBars
          levels={levels}
          tone={selected ? 'marked' : 'played'}
          playedTo={playing ? progress : 0}
          rowHeight={selected ? ROW_TALL : ROW_SHORT}
        />
      </Pressable>
      {selected && onPlay ? (
        playing ? (
          <ProgressRing
            value={progress}
            accessibilityLabel="Comment played"
            style={styles.ring}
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
        )
      ) : null}
    </View>
  );
}
