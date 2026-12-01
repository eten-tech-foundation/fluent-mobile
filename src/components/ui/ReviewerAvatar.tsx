import React, { createContext, useContext, useId } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { Circle, ClipPath, Defs, G, Path, Rect } from 'react-native-svg';
import { useTheme, useThemedStyles } from '../../theme/useTheme';
import { BEAM_SIZE, beamFace, inkFor } from './beamFace';

/** Figma Avatar's base size; rings scale with it. */
const BASE_SIZE = 48;
/** Ring widths at the base size (Figma Avatar description). */
const GAP_RING = 2;
const STATE_RING = 2;
/** Playback: a 3pt ring, 3pt outside the face, at every size. */
const PLAYBACK_RING = 3;
const PLAYBACK_OFFSET = 3;
/** Eyes and mouth stroke in the 36-unit face box, matched to Figma. */
const EYE_WIDTH = 2;
const EYE_HEIGHT = 2.8;
const MOUTH_STROKE = 1.4;

export type ReviewerAvatarRing =
  | 'none'
  | 'gap'
  | 'selected'
  | 'recording'
  | 'playback';

/**
 * The reviewers in a session, in turn order. Inside it, a reviewer's color
 * comes from their turn, so up to six people never share one; outside it,
 * or for anyone not in it, from their name.
 */
export const ReviewerTurnOrder = createContext<readonly string[]>([]);

export interface ReviewerAvatarProps {
  /**
   * The face comes from the name, so it's the same on every phone; inside
   * `ReviewerTurnOrder`, its color comes from the turn.
   */
  name: string;
  /** Figma uses 28 (markers, text gutter), 32 (pass), 44–48 (caption), 132 (handover). */
  size?: number;
  /**
   * Gap: a bg/default ring, for avatars that overlap others or sit on a
   * marker. Selected and Recording add a fg/primary or accent/comment ring
   * outside it. Playback draws a track with a progress arc, for the person
   * whose comment is playing.
   */
  ring?: ReviewerAvatarRing;
  /** 0–1, for `ring="playback"`. Fills clockwise from 12 o'clock. */
  playbackProgress?: number;
  /** Omit when a row or marker around it already names the person. */
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Figma Avatar (2763:979): a generated face for a reviewer, one category hue
 * over its tint.
 */
export function ReviewerAvatar({
  name,
  size = BASE_SIZE,
  ring = 'none',
  playbackProgress = 0,
  accessibilityLabel,
  style,
  testID,
}: ReviewerAvatarProps) {
  const theme = useTheme();
  const clipId = `face-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const styles = useThemedStyles(t => ({
    root: { alignItems: 'center', justifyContent: 'center' },
    ring: { position: 'absolute', borderRadius: t.radius.full },
    gap: { backgroundColor: t.roles.bgDefault },
    selected: { backgroundColor: t.roles.fgPrimary },
    recording: { backgroundColor: t.roles.accentComment },
    playback: { position: 'absolute' },
  }));

  const turn = useContext(ReviewerTurnOrder).indexOf(name);
  const face = beamFace(name, theme.avatar.colors, turn < 0 ? undefined : turn);
  const ink = inkFor(
    face.wrapperColor,
    theme.avatar.ink,
    theme.avatar.inkOnDark,
  );
  const scale = size / BASE_SIZE;
  const gap = ring === 'none' || ring === 'playback' ? 0 : GAP_RING * scale;
  const outer =
    ring === 'selected' || ring === 'recording' ? STATE_RING * scale : 0;
  const disc = (inset: number) => ({
    top: -inset,
    left: -inset,
    width: size + inset * 2,
    height: size + inset * 2,
  });
  const playbackRadius = size / 2 + PLAYBACK_OFFSET + PLAYBACK_RING / 2;
  const playbackBox = (playbackRadius + PLAYBACK_RING / 2) * 2;
  const circumference = 2 * Math.PI * playbackRadius;
  const progress = Math.min(1, Math.max(0, playbackProgress));

  return (
    <View
      style={[styles.root, { width: size, height: size }, style]}
      accessible={Boolean(accessibilityLabel)}
      accessibilityRole={accessibilityLabel ? 'image' : undefined}
      accessibilityLabel={accessibilityLabel}
      importantForAccessibility={
        accessibilityLabel ? 'yes' : 'no-hide-descendants'
      }
      testID={testID}
    >
      {outer > 0 ? (
        <View
          style={[
            styles.ring,
            ring === 'selected' ? styles.selected : styles.recording,
            disc(gap + outer),
          ]}
          testID={testID ? `${testID}-ring` : undefined}
        />
      ) : null}
      {gap > 0 ? (
        <View
          style={[styles.ring, styles.gap, disc(gap)]}
          testID={testID ? `${testID}-gap` : undefined}
        />
      ) : null}
      <Svg width={size} height={size} viewBox={`0 0 ${BEAM_SIZE} ${BEAM_SIZE}`}>
        <Defs>
          <ClipPath id={clipId}>
            <Rect width={BEAM_SIZE} height={BEAM_SIZE} rx={BEAM_SIZE / 2} />
          </ClipPath>
        </Defs>
        <G clipPath={`url(#${clipId})`}>
          <Rect
            width={BEAM_SIZE}
            height={BEAM_SIZE}
            fill={face.backgroundColor}
          />
          <Rect
            width={BEAM_SIZE}
            height={BEAM_SIZE}
            rx={face.isCircle ? BEAM_SIZE : BEAM_SIZE / 6}
            fill={face.wrapperColor}
            transform={`translate(${face.wrapperTranslateX} ${
              face.wrapperTranslateY
            }) rotate(${face.wrapperRotate} ${BEAM_SIZE / 2} ${BEAM_SIZE / 2})`}
          />
          <G
            transform={`translate(${face.faceTranslateX} ${
              face.faceTranslateY
            }) rotate(${face.faceRotate} ${BEAM_SIZE / 2} ${BEAM_SIZE / 2})`}
          >
            {face.isMouthOpen ? (
              <Path
                d={`M15 ${19 + face.mouthSpread}c2 1 4 1 6 0`}
                stroke={ink}
                strokeWidth={MOUTH_STROKE}
                strokeLinecap="round"
                fill="none"
              />
            ) : (
              <Path
                d={`M13,${19 + face.mouthSpread} a1,0.75 0 0,0 10,0`}
                fill={ink}
              />
            )}
            <Rect
              x={14.75 - face.eyeSpread - EYE_WIDTH / 2}
              y={14}
              width={EYE_WIDTH}
              height={EYE_HEIGHT}
              rx={EYE_WIDTH / 2}
              fill={ink}
            />
            <Rect
              x={20.75 + face.eyeSpread - EYE_WIDTH / 2}
              y={14}
              width={EYE_WIDTH}
              height={EYE_HEIGHT}
              rx={EYE_WIDTH / 2}
              fill={ink}
            />
          </G>
        </G>
      </Svg>
      {ring === 'playback' ? (
        <Svg
          width={playbackBox}
          height={playbackBox}
          style={[
            styles.playback,
            {
              top: size / 2 - playbackBox / 2,
              left: size / 2 - playbackBox / 2,
            },
          ]}
          testID={testID ? `${testID}-playback` : undefined}
        >
          <Circle
            cx={playbackBox / 2}
            cy={playbackBox / 2}
            r={playbackRadius}
            stroke={theme.roles.fgPrimary}
            strokeOpacity={theme.opacity[32]}
            strokeWidth={PLAYBACK_RING}
            fill="none"
          />
          <Circle
            cx={playbackBox / 2}
            cy={playbackBox / 2}
            r={playbackRadius}
            stroke={theme.roles.fgPrimary}
            strokeWidth={PLAYBACK_RING}
            strokeLinecap="round"
            strokeDasharray={`${circumference} ${circumference}`}
            strokeDashoffset={circumference * (1 - progress)}
            fill="none"
            transform={`rotate(-90 ${playbackBox / 2} ${playbackBox / 2})`}
          />
        </Svg>
      ) : null}
    </View>
  );
}
