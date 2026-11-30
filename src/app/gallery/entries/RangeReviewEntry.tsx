import React, { useEffect, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  Text,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { setMicActive } from '../../../audio/micActivity';
import { CommentCard } from '../../../components/ui/CommentCard';
import { CommentPill } from '../../../components/ui/CommentPill';
import { HardwarePanel } from '../../../components/ui/HardwarePanel';
import {
  EjectFill,
  PauseFill,
  PlayFill,
  TextAlignLeftBold,
  X,
  type NextIconProps,
} from '../../../components/ui/icons';
import { Key } from '../../../components/ui/Key';
import { PassButton } from '../../../components/ui/PassButton';
import {
  BARS_PER_SECOND,
  RangeWaveform,
  formatTime,
  type RangeComment,
  type RangeWaveformMode,
  type ReviewRange,
} from '../../../components/ui/RangeWaveform';
import { ReviewerAvatar } from '../../../components/ui/ReviewerAvatar';
import { RoundButton } from '../../../components/ui/RoundButton';
import { Word, type WordStyle } from '../../../components/ui/Word';
import {
  ColorModeScope,
  useTheme,
  useThemedStyles,
} from '../../../theme/useTheme';
import { RecordDot } from '../../v2/screens/passage/PlayerKeys';

/** Playback and the recorder both tick every 100ms, like the app's. */
const TICK_MS = 100;
/** Mark 14:17–21 (World English Bible), read at about this pace. */
const SECONDS_PER_WORD = 1.75;
const SCRIPT = `17 When it was evening he came with the twelve. 18 As they sat and were eating, Jesus said, “Most certainly I tell you, one of you will betray me—he who eats with me.” 19 They began to be sorrowful, and to ask him one by one, “Surely not I?” And another said, “Surely not I?” 20 He answered them, “It is one of the twelve, he who dips with me in the dish. 21 For the Son of Man goes, even as it is written about him, but woe to that man by whom the Son of Man is betrayed! It would be better for that man if he had not been born.”`;
/** The reviewers around one phone, in turn order. */
const REVIEWERS = ['Naomi', 'Joseph', 'Grace', 'Amani'];
/** How long the next reviewer's face fills the screen (RR 13). */
const HANDOVER_MS = 1400;
/** Figma Review: the source-text pane is 292 tall, the gutter 76 wide. */
const PANE_HEIGHT = 292;
const GUTTER = 76;
const GUTTER_AVATAR = 28;
/** Where the range's first line rests in the pane: the third line down. */
const LINE_ANCHOR = 88;
/** Figma Review caption: the current reviewer at 44, the handover at 132. */
const CAPTION_AVATAR = 44;
const HANDOVER_AVATAR = 132;
const STACK_AVATAR = 32;
/** Figma Review caption row: 64 tall; comment counts are 20pt badges. */
const CAPTION_HEIGHT = 64;
const BADGE = 20;
/** The pane handle (Figma: 40 × 4 at opacity/40). */
const HANDLE_W = 40;
const HANDLE_H = 4;

interface ScriptWord {
  text: string;
  /** Seconds into the take when it's read. */
  at: number;
  verse: boolean;
}

const WORDS: ScriptWord[] = (() => {
  let at = 1;
  return SCRIPT.split(' ').map(text => {
    const verse = /^\d+$/.test(text);
    const word = { text, at, verse };
    if (!verse) at += SECONDS_PER_WORD;
    return word;
  });
})();
const DURATION = Math.ceil(WORDS[WORDS.length - 1].at + 2);

/** Syllable bursts with pauses between phrases, like speech. */
function level(i: number) {
  const t = i * 0.37;
  if (Math.sin(t * 0.9) < -0.6) return 0.04;
  return Math.min(
    1,
    Math.abs(Math.sin(t * 7.3)) * (0.35 + 0.65 * Math.abs(Math.sin(t * 1.7))),
  );
}
const LEVELS = Array.from({ length: DURATION * BARS_PER_SECOND }, (_, i) =>
  level(i),
);

interface Comment extends RangeComment {
  levels: number[];
}

/** Earlier reviewers to see, or the current one's own comments. */
type Viewing = 'mine' | 'all' | string;

/** Figma's Pause on the Record key while a comment records: red, like the dot. */
function PauseRed({ size }: NextIconProps) {
  const theme = useTheme();
  return <PauseFill color={theme.roles.accentRecord} size={size} />;
}

/**
 * Range Review on the official take (Figma Record & Review › Range Review,
 * RR 01–21). Scroll the waveform to move the range and pinch or drag its
 * edge to resize it. Play it with the knob or the Play key, and Record to
 * leave a comment on it. Tap a marker to select a comment. The text toggle
 * swaps the script for the comment stack, where a selected comment plays.
 * Hold the Pass button to hand the phone to the next reviewer; their faces
 * and counts then let you look back at earlier reviewers' comments.
 */
export function RangeReviewEntry() {
  return <Review />;
}

function Review() {
  const theme = useTheme();
  const reduceMotion = useReducedMotion();
  const [turn, setTurn] = useState(0);
  const [comments, setComments] = useState<Comment[]>([]);
  const [range, setRange] = useState<ReviewRange>({ start: 1, end: 8 });
  const [mode, setMode] = useState<RangeWaveformMode>('idle');
  const [playhead, setPlayhead] = useState(0);
  const [live, setLive] = useState<number[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [commentAt, setCommentAt] = useState(0);
  const [textOn, setTextOn] = useState(true);
  const [viewing, setViewing] = useState<Viewing>('mine');
  const [nudge, setNudge] = useState(false);
  const [handover, setHandover] = useState<string | null>(null);
  const [lineY, setLineY] = useState<Record<number, number>>({});

  const reviewer = REVIEWERS[turn % REVIEWERS.length];
  const next = REVIEWERS[(turn + 1) % REVIEWERS.length];
  const recording = mode === 'recording';
  const shown = comments.filter(c =>
    viewing === 'all'
      ? true
      : viewing === 'mine'
      ? c.author === reviewer
      : c.author === viewing,
  );
  const others = REVIEWERS.filter(
    r => r !== reviewer && comments.some(c => c.author === r),
  );

  const styles = useThemedStyles(t => ({
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.spacing.md,
      paddingTop: t.spacing.lg,
      paddingHorizontal: t.spacing.xxl,
    },
    title: { ...t.type.overline, color: t.roles.fgPrimary, flex: 1 },
    pane: { height: PANE_HEIGHT, overflow: 'hidden', marginTop: t.spacing.lg },
    words: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      rowGap: t.spacing.xs,
      marginLeft: GUTTER,
      marginRight: t.spacing.xxl,
    },
    gutter: { position: 'absolute', left: t.spacing.xl },
    floating: { position: 'absolute', left: GUTTER - t.spacing.lg },
    fadeTop: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      height: t.spacing.xxl * 2,
      experimental_backgroundImage: t.fade.reading,
      transform: [{ rotate: '180deg' }],
    },
    fadeBottom: {
      position: 'absolute',
      bottom: 0,
      left: 0,
      right: 0,
      height: t.spacing.xxl * 2,
      experimental_backgroundImage: t.fade.reading,
    },
    stack: {
      gap: t.spacing.md,
      paddingVertical: t.spacing.md,
      paddingLeft: t.spacing.xl,
      paddingRight: t.spacing.xxl,
    },
    stackRow: { flexDirection: 'row', alignItems: 'center', gap: t.spacing.md },
    empty: { ...t.type.meta, color: t.roles.fgSecondary, marginLeft: GUTTER },
    handle: {
      alignSelf: 'center',
      width: HANDLE_W,
      height: HANDLE_H,
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgSecondary,
      opacity: t.opacity.disabled,
      marginVertical: t.spacing.lg,
    },
    caption: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.spacing.md,
      paddingHorizontal: t.spacing.xxl,
      paddingVertical: t.spacing.md,
      minHeight: CAPTION_HEIGHT,
    },
    time: { ...t.type.title, color: t.roles.fgPrimary },
    total: { ...t.type.meta, color: t.roles.fgSecondary },
    reviewers: { flexDirection: 'row', gap: t.spacing.md, flex: 1 },
    badge: {
      position: 'absolute',
      right: -t.spacing.xxs,
      bottom: -t.spacing.xxs,
      minWidth: BADGE,
      height: BADGE,
      borderRadius: t.radius.full,
      borderWidth: t.stroke[2],
      borderColor: t.roles.bgDefault,
      backgroundColor: t.roles.surfaceInverse,
      alignItems: 'center',
      justifyContent: 'center',
    },
    badgeText: { ...t.type.label, color: t.roles.fgOnInverse },
    spacer: { flex: 1 },
    handover: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      height: PANE_HEIGHT,
      alignItems: 'center',
      justifyContent: 'center',
    },
    halo: {
      position: 'absolute',
      width: HANDOVER_AVATAR + t.spacing.xxl * 2,
      height: HANDOVER_AVATAR + t.spacing.xxl * 2,
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgPrimary,
      opacity: t.opacity[16],
    },
    key: { flex: 1 },
  }));

  // A comment records like a take: haptics stay quiet until it's saved.
  useEffect(() => {
    if (!recording) return;
    setMicActive('gallery-range-review', true);
    return () => setMicActive('gallery-range-review', false);
  }, [recording]);

  // The recorder: a level every tick while the comment records.
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(
      () => setLive(l => [...l, level(l.length * 3 + 11)]),
      TICK_MS,
    );
    return () => clearInterval(timer);
  }, [recording]);

  // Playing the range: the playhead runs from its start to its end.
  useEffect(() => {
    if (mode !== 'playing') return;
    if (playhead >= range.end) {
      setMode('idle');
      return;
    }
    const timer = setTimeout(
      () => setPlayhead(p => p + TICK_MS / 1000),
      TICK_MS,
    );
    return () => clearTimeout(timer);
  }, [mode, playhead, range.end]);

  // Playing a comment from the stack: its author's ring fills.
  const playing = comments.find(c => c.id === playingId);
  useEffect(() => {
    if (!playing) return;
    const length = playing.levels.length * TICK_MS;
    if (commentAt >= 1) {
      setPlayingId(null);
      return;
    }
    const timer = setTimeout(
      () => setCommentAt(p => Math.min(1, p + TICK_MS / length)),
      TICK_MS,
    );
    return () => clearTimeout(timer);
  }, [playing, commentAt]);

  const handoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (handoverTimer.current) clearTimeout(handoverTimer.current);
    },
    [],
  );

  const stopPlayback = () => {
    setMode(m => (m === 'playing' ? 'idle' : m));
    setPlayingId(null);
  };
  const play = () => {
    if (mode === 'playing') {
      setMode('idle');
      return;
    }
    setPlayingId(null);
    setPlayhead(range.start);
    setMode('playing');
  };
  const toggleRecord = () => {
    if (recording) {
      const id = `comment-${comments.length + 1}`;
      setComments(cs => [
        ...cs,
        { id, author: reviewer, ...range, levels: live.length ? live : [0.2] },
      ]);
      setMode('idle');
      setNudge(true);
      setViewing('mine');
      return;
    }
    stopPlayback();
    setSelectedId(null);
    setLive([]);
    setMode('recording');
  };
  // While a comment records, its range is locked: nothing else can move it.
  const select = (id: string) => {
    if (recording) return;
    stopPlayback();
    const picked = comments.find(c => c.id === id);
    if (picked && selectedId !== id) {
      setRange({ start: picked.start, end: picked.end });
    }
    setSelectedId(s => (s === id ? null : id));
  };
  const playComment = (id: string) => {
    if (recording) return;
    if (playingId === id) {
      setPlayingId(null);
      return;
    }
    setMode('idle');
    setCommentAt(0);
    setPlayingId(id);
  };
  const pass = () => {
    stopPlayback();
    setSelectedId(null);
    setNudge(false);
    setHandover(next);
    handoverTimer.current = setTimeout(() => {
      setHandover(null);
      setTurn(t => t + 1);
      setViewing('mine');
    }, HANDOVER_MS);
  };
  const reset = () => {
    if (handoverTimer.current) clearTimeout(handoverTimer.current);
    setHandover(null);
    setTurn(0);
    setComments([]);
    setRange({ start: 1, end: 8 });
    setMode('idle');
    setSelectedId(null);
    setPlayingId(null);
    setViewing('mine');
    setNudge(false);
    setTextOn(true);
  };

  const styleOf = (w: ScriptWord): WordStyle => {
    if (w.verse) return 'verse';
    const inRange = w.at >= range.start && w.at < range.end;
    if (recording && inRange) return 'recording';
    if (mode === 'playing' && inRange) {
      if (w.at + SECONDS_PER_WORD <= playhead) return 'read';
      if (w.at <= playhead) return 'current';
      return 'ahead';
    }
    if (inRange) return 'current';
    if (shown.some(c => w.at >= c.start && w.at < c.end)) return 'marked';
    return 'plain';
  };

  // The line a time falls on, measured as the words lay out.
  const lineAt = (seconds: number) => {
    const i = WORDS.findIndex(w => !w.verse && w.at >= seconds);
    return lineY[i < 0 ? WORDS.length - 1 : i] ?? 0;
  };
  const focus = mode === 'playing' ? playhead : range.start;
  const scroll = useSharedValue(0);
  const target = Math.min(0, LINE_ANCHOR - lineAt(focus));
  useEffect(() => {
    scroll.value = reduceMotion
      ? target
      : withTiming(target, { duration: theme.motion.releaseMs });
  }, [target, reduceMotion, scroll, theme.motion.releaseMs]);
  const scriptStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: scroll.value }],
  }));
  const measure = (i: number) => (e: LayoutChangeEvent) => {
    const y = Math.round(e.nativeEvent.layout.y);
    setLineY(prev => (prev[i] === y ? prev : { ...prev, [i]: y }));
  };

  const timeLabel =
    mode === 'playing'
      ? formatTime(playhead)
      : `${formatTime(range.start)}–${formatTime(range.end)}`;
  const rangeLabel = `${formatTime(range.start)} – ${formatTime(range.end)}`;
  const label = (c: RangeComment) =>
    `${c.author}'s comment, ${formatTime(c.start)} to ${formatTime(c.end)}`;

  return (
    <View>
      <ColorModeScope value="accent">
        <BlueScreen>
          <View style={styles.header}>
            <Text style={styles.title} numberOfLines={1}>
              Review · Take 4
            </Text>
            <RoundButton
              variant="flat"
              icon={TextAlignLeftBold}
              selected={textOn}
              accessibilityLabel="Show the text"
              onPress={() => setTextOn(v => !v)}
              testID="gallery-review-text"
            />
            <RoundButton
              variant="flat"
              icon={X}
              accessibilityLabel="Close review"
              onPress={reset}
              testID="gallery-review-close"
            />
          </View>

          <View style={styles.pane}>
            {textOn ? (
              <Animated.View style={scriptStyle}>
                <View style={styles.words}>
                  {WORDS.map((w, i) => (
                    <View key={i} onLayout={measure(i)}>
                      <Word word={w.text} variant={styleOf(w)} size="lead" />
                    </View>
                  ))}
                </View>
                {shown.map(c => (
                  <ReviewerAvatar
                    key={c.id}
                    name={c.author}
                    size={GUTTER_AVATAR}
                    ring={c.id === selectedId ? 'selected' : 'gap'}
                    style={[
                      styles.gutter,
                      {
                        top:
                          lineAt(c.start) +
                          (theme.type.lead.lineHeight - GUTTER_AVATAR) / 2,
                      },
                    ]}
                  />
                ))}
                {recording ? (
                  <>
                    <ReviewerAvatar
                      name={reviewer}
                      size={GUTTER_AVATAR}
                      ring="recording"
                      style={[styles.gutter, { top: lineAt(range.start) }]}
                    />
                    <CommentCard
                      rangeLabel={rangeLabel}
                      levels={live}
                      style={[styles.floating, { top: lineAt(range.start) }]}
                      testID="gallery-review-card"
                    />
                  </>
                ) : null}
              </Animated.View>
            ) : (
              <ScrollView contentContainerStyle={styles.stack}>
                {shown.length === 0 && !recording ? (
                  <Text style={styles.empty}>No comments yet</Text>
                ) : null}
                {shown.map(c => (
                  <View key={c.id} style={styles.stackRow}>
                    <ReviewerAvatar
                      name={c.author}
                      size={STACK_AVATAR}
                      ring={c.id === playingId ? 'playback' : 'none'}
                      playbackProgress={commentAt}
                    />
                    <CommentPill
                      levels={c.levels}
                      selected={c.id === selectedId}
                      onPress={recording ? undefined : () => select(c.id)}
                      onPlay={recording ? undefined : () => playComment(c.id)}
                      playing={c.id === playingId}
                      accessibilityLabel={label(c)}
                      testID={`gallery-review-pill-${c.id}`}
                    />
                  </View>
                ))}
                {recording ? (
                  <View style={styles.stackRow}>
                    <ReviewerAvatar
                      name={reviewer}
                      size={STACK_AVATAR}
                      ring="recording"
                    />
                    <CommentCard rangeLabel={rangeLabel} levels={live} />
                  </View>
                ) : null}
              </ScrollView>
            )}
            <View pointerEvents="none" style={styles.fadeTop} />
            <View pointerEvents="none" style={styles.fadeBottom} />
            {handover ? (
              <View style={styles.handover} testID="gallery-review-handover">
                <View style={styles.halo} />
                <ReviewerAvatar
                  name={handover}
                  size={HANDOVER_AVATAR}
                  accessibilityLabel={`${handover}'s turn`}
                />
              </View>
            ) : null}
          </View>

          <View style={styles.handle} />

          <RangeWaveform
            levels={LEVELS}
            duration={DURATION}
            range={range}
            onRangeChange={r => {
              setSelectedId(null);
              setRange(r);
            }}
            mode={mode}
            playhead={playhead}
            comments={shown}
            selectedId={selectedId}
            onSelectComment={select}
            onPlay={play}
            testID="gallery-review-range"
          />

          <View style={styles.caption}>
            {others.length > 0 ? (
              <View style={styles.reviewers}>
                {REVIEWERS.filter(
                  r => r === reviewer || others.includes(r),
                ).map(r => {
                  const count = comments.filter(c => c.author === r).length;
                  const active =
                    viewing === r || (viewing === 'mine' && r === reviewer);
                  return (
                    <Pressable
                      key={r}
                      onPress={() =>
                        setViewing(v =>
                          r === reviewer
                            ? v === 'all'
                              ? 'mine'
                              : 'all'
                            : v === r
                            ? 'mine'
                            : r,
                        )
                      }
                      hitSlop={(48 - CAPTION_AVATAR) / 2}
                      android_disableSound
                      accessibilityRole="button"
                      accessibilityLabel={`${r}, ${count} ${
                        count === 1 ? 'comment' : 'comments'
                      }`}
                      accessibilityState={{
                        selected: active || viewing === 'all',
                      }}
                      testID={`gallery-review-reviewer-${r}`}
                    >
                      <ReviewerAvatar
                        name={r}
                        size={CAPTION_AVATAR}
                        ring={active || viewing === 'all' ? 'selected' : 'gap'}
                      />
                      {count > 0 ? (
                        <View style={styles.badge}>
                          <Text style={styles.badgeText}>{count}</Text>
                        </View>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            ) : (
              <>
                <ReviewerAvatar
                  name={reviewer}
                  size={CAPTION_AVATAR}
                  accessibilityLabel={`${reviewer} is reviewing`}
                />
                <Text style={styles.time}>
                  {timeLabel}
                  <Text style={styles.total}>{` / ${formatTime(
                    DURATION,
                  )}`}</Text>
                </Text>
                <View style={styles.spacer} />
              </>
            )}
            {!recording && !handover ? (
              <PassButton
                nextReviewer={next}
                nudge={nudge}
                onPass={pass}
                testID="gallery-review-pass"
              />
            ) : null}
          </View>
        </BlueScreen>
      </ColorModeScope>
      <ColorModeScope value="hardware">
        <HardwarePanel
          recordMode
          onRecordModeChange={() => undefined}
          modeLocked
          safeAreaBottom={false}
        >
          <Key
            icon={recording ? PauseRed : RecordDot}
            accessibilityLabel={
              recording ? 'Save the comment' : 'Record a comment'
            }
            announceLatched={false}
            active={recording}
            disabled={handover !== null}
            onPress={toggleRecord}
            style={styles.key}
            testID="gallery-review-record"
          />
          <Key
            icon={mode === 'playing' ? PauseFill : PlayFill}
            accessibilityLabel={mode === 'playing' ? 'Pause' : 'Play the range'}
            announceLatched={false}
            active={mode === 'playing'}
            disabled={recording || handover !== null}
            onPress={play}
            style={styles.key}
            testID="gallery-review-play"
          />
          <Key
            icon={EjectFill}
            accessibilityLabel="Finish take"
            disabled
            style={styles.key}
          />
        </HardwarePanel>
      </ColorModeScope>
    </View>
  );
}

/** The blue Review screen, read inside its Accent scope. */
function BlueScreen({ children }: { children: React.ReactNode }) {
  const styles = useThemedStyles(t => ({
    screen: {
      backgroundColor: t.roles.bgDefault,
      borderTopLeftRadius: t.radius.sm,
      borderTopRightRadius: t.radius.sm,
      overflow: 'hidden',
    },
  }));
  return <View style={styles.screen}>{children}</View>;
}
