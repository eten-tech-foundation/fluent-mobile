import React from 'react';
import {
  Pressable,
  type GestureResponderEvent,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import Animated, { type AnimatedStyle } from 'react-native-reanimated';
import { useThemedStyles } from '../../theme/useTheme';

export type WordStyle =
  | 'plain'
  | 'note'
  | 'phrase'
  | 'verse'
  | 'read'
  | 'current'
  | 'ahead'
  | 'marked'
  | 'recording';

/** Figma `Size`: Reading (the player) or Lead (Review's source-text pane). */
export type WordSize = 'reading' | 'lead';

export interface WordProps {
  word: string;
  /**
   * Plain: fg/secondary, no fill. Note: fg/primary in a stroke/2
   * accent/primary outline, a phrase with a translation note at rest (not in
   * Figma yet).
   * Phrase: accent/primary fill, fg/on-accent, the phrase in focus.
   *
   * Review (Size=Lead): Verse is a verse number (surface/inverse-muted).
   * Read was already played (fg/primary). Current is the selected range or
   * the word playing now (accent/primary, fg/on-accent). Ahead is the rest of
   * the range while it plays (surface/highlight). Marked sits inside a saved
   * comment (surface/sunken, fg/primary). Recording is the locked range while
   * a comment records (a stroke/2 accent/comment outline, no fill).
   */
  variant: WordStyle;
  /** Reading by default; Lead is type/lead, for Review. */
  size?: WordSize;
  /**
   * The reading size; the caller animates it as the script grows. Pass a
   * lineHeight a space/4 shorter than the line's, so wrapped chips keep a
   * space/4 gap (Figma: chip height = line height − space/4).
   */
  textStyle?: StyleProp<AnimatedStyle<StyleProp<TextStyle>>>;
  /** Positions the box, e.g. to drop an inline chip onto the text's line. */
  boxStyle?: StyleProp<AnimatedStyle<StyleProp<ViewStyle>>>;
  maxFontSizeMultiplier?: number;
  onPress?: (e: GestureResponderEvent) => void;
  accessibilityLabel?: string;
  /** Later words of a phrase: TalkBack reads the phrase once, on its first. */
  hiddenFromAccessibility?: boolean;
  /** Square the side that touches the next word of a phrase on its line. */
  joinStart?: boolean;
  joinEnd?: boolean;
  /** A note that can't open here: its outline goes fg/inactive, unfilled. */
  dimmed?: boolean;
  testID?: string;
}

/**
 * Figma Word (2409:495): one reading token, laid inline in the script's
 * text. Phrase marks a phrase with a translation note and opens it.
 */
export function Word({
  word,
  variant: requested,
  size = 'reading',
  textStyle,
  boxStyle,
  maxFontSizeMultiplier,
  onPress,
  accessibilityLabel,
  hiddenFromAccessibility = false,
  joinStart = false,
  joinEnd = false,
  dimmed = false,
  testID,
}: WordProps) {
  const variant = dimmed && requested === 'phrase' ? 'note' : requested;
  const styles = useThemedStyles(t => ({
    box: {
      borderRadius: t.radius.xs,
      paddingHorizontal: t.spacing.xs,
    },
    // Same border as Note, in the fill's color, so both are one size.
    phrase: {
      backgroundColor: t.roles.accentPrimary,
      borderWidth: t.stroke[2],
      borderColor: t.roles.accentPrimary,
    },
    note: {
      borderWidth: t.stroke[2],
      borderColor: t.roles.accentPrimary,
    },
    dimmed: { borderColor: t.roles.fgInactive },
    // Touching words of a phrase drop the border between them, padding its
    // width back so the line doesn't re-wrap when the phrase is focused.
    collapseStart: {
      borderLeftWidth: 0,
      paddingLeft: t.spacing.xs + t.stroke[2],
    },
    collapseEnd: {
      borderRightWidth: 0,
      paddingRight: t.spacing.xs + t.stroke[2],
    },
    pressed: { opacity: t.opacity.disabled },
    joinStart: { borderTopLeftRadius: 0, borderBottomLeftRadius: 0 },
    joinEnd: { borderTopRightRadius: 0, borderBottomRightRadius: 0 },
    text: { ...t.type.reading, color: t.roles.fgSecondary },
    lead: { ...t.type.lead },
    phraseText: { color: t.roles.fgOnAccent },
    noteText: { color: t.roles.fgPrimary },
    verseText: { color: t.roles.surfaceInverseMuted },
    current: { backgroundColor: t.roles.accentPrimary },
    ahead: { backgroundColor: t.roles.surfaceHighlight },
    marked: { backgroundColor: t.roles.surfaceSunken },
    // Figma draws the outline outside the box; the negative margin keeps the
    // line from re-wrapping when a range locks for recording.
    recording: {
      borderWidth: t.stroke[2],
      borderColor: t.roles.accentComment,
      margin: -t.stroke[2],
    },
  }));
  const onFill = variant === 'phrase' || variant === 'current';
  const primaryText =
    variant === 'note' ||
    variant === 'read' ||
    variant === 'ahead' ||
    variant === 'marked' ||
    variant === 'recording';
  const box = [
    styles.box,
    variant === 'phrase' && styles.phrase,
    variant === 'note' && styles.note,
    variant === 'note' && dimmed && styles.dimmed,
    variant === 'current' && styles.current,
    variant === 'ahead' && styles.ahead,
    variant === 'marked' && styles.marked,
    variant === 'recording' && styles.recording,
    joinStart && styles.joinStart,
    joinEnd && styles.joinEnd,
    variant !== 'plain' && joinStart && styles.collapseStart,
    variant !== 'plain' && joinEnd && styles.collapseEnd,
  ];
  const label = (
    <Animated.Text
      style={[
        styles.text,
        size === 'lead' && styles.lead,
        onFill && styles.phraseText,
        primaryText && styles.noteText,
        variant === 'verse' && styles.verseText,
        textStyle,
      ]}
      maxFontSizeMultiplier={maxFontSizeMultiplier}
    >
      {word}
    </Animated.Text>
  );
  if (!onPress) {
    return (
      <Animated.View style={[box, boxStyle]} testID={testID}>
        {label}
      </Animated.View>
    );
  }
  return (
    <Animated.View style={boxStyle}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? word}
        importantForAccessibility={
          hiddenFromAccessibility ? 'no-hide-descendants' : 'auto'
        }
        style={({ pressed }) => [box, pressed && styles.pressed]}
        testID={testID}
      >
        {label}
      </Pressable>
    </Animated.View>
  );
}
