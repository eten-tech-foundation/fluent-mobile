import { nextPrimitives } from './nextPrimitives';
import { DEFAULT_COLOR_MODE, type ColorMode } from './colorMode';

const { bone, blue, red, yellow, white, black, opacity, cat } = nextPrimitives;

function withAlpha(hex: string, alpha: number): string {
  const normalized = hex.replace('#', '');
  const r = parseInt(normalized.slice(0, 2), 16);
  const g = parseInt(normalized.slice(2, 4), 16);
  const b = parseInt(normalized.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

type Oklab = [number, number, number];
const toLinear = (c: number) =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const toGamma = (c: number) =>
  c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;

function toOklab(hex: string): Oklab {
  const [r, g, b] = [1, 3, 5].map(i =>
    toLinear(parseInt(hex.slice(i, i + 2), 16) / 255),
  );
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function fromOklab([L, a, b]: Oklab): string {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const channels = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const byte = (c: number) =>
    Math.round(toGamma(Math.min(1, Math.max(0, c))) * 255)
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `#${channels.map(byte).join('')}`;
}

/**
 * `color-mix(in oklab, hex weight, base)`, as the web registry mixes its
 * tints. React Native can't mix colors, so the mix is worked out here.
 */
function mixOklab(hex: string, weight: number, base: string): string {
  const over = toOklab(hex);
  const under = toOklab(base);
  return fromOklab(
    over.map((v, i) => v * weight + under[i] * (1 - weight)) as Oklab,
  );
}

/**
 * Semantic color roles from Figma Foundations · 02 Color roles.
 * Three modes: Canvas (dark reading), Hardware (light chrome), Accent (blue overlays).
 * Values resolve to primitives (or transparent / alpha composites).
 */
export type NextColorRoleMode = ColorMode;

export type NextColorRoles = {
  bgDefault: string;
  bgClear: string;
  surfaceHighlight: string;
  surfaceDefault: string;
  surfaceInverse: string;
  surfaceInverseMuted: string;
  surfaceSunken: string;
  fgPrimary: string;
  fgSecondary: string;
  fgInactive: string;
  fgOnInverse: string;
  fgOnAccent: string;
  borderHighlight: string;
  borderShadow: string;
  borderRim: string;
  shadowCast: string;
  shadowFloat: string;
  shadowEdge: string;
  shadowDish: string;
  accentPrimary: string;
  accentRecord: string;
  /** Review comments: the range a comment is recording, its card and chip. */
  accentComment: string;
};

export const nextColorRoles = {
  canvas: {
    bgDefault: black,
    bgClear: withAlpha(black, opacity[0]),
    surfaceHighlight: bone[800],
    surfaceDefault: bone[900],
    surfaceInverse: bone[100],
    surfaceInverseMuted: bone[600],
    surfaceSunken: bone[950],
    fgPrimary: bone[100],
    fgSecondary: bone[400],
    fgInactive: bone[900],
    fgOnInverse: black,
    fgOnAccent: white,
    borderHighlight: bone[800],
    borderShadow: black,
    borderRim: bone[900],
    shadowCast: withAlpha(black, opacity[32]),
    shadowFloat: withAlpha(black, opacity[24]),
    shadowEdge: withAlpha(black, opacity[12]),
    shadowDish: withAlpha(black, opacity[8]),
    accentPrimary: blue[700],
    accentRecord: red[500],
    accentComment: yellow[400],
  },
  hardware: {
    bgDefault: bone[50],
    bgClear: withAlpha(bone[50], opacity[0]),
    surfaceHighlight: bone[50],
    surfaceDefault: bone[100],
    surfaceInverse: bone[900],
    surfaceInverseMuted: bone[700],
    surfaceSunken: bone[200],
    fgPrimary: bone[900],
    fgSecondary: bone[700],
    fgInactive: bone[300],
    fgOnInverse: bone[100],
    fgOnAccent: white,
    borderHighlight: white,
    borderShadow: bone[400],
    borderRim: bone[400],
    shadowCast: withAlpha(black, opacity[32]),
    shadowFloat: withAlpha(black, opacity[24]),
    shadowEdge: withAlpha(black, opacity[12]),
    shadowDish: withAlpha(black, opacity[8]),
    accentPrimary: blue[700],
    accentRecord: red[600],
    accentComment: yellow[400],
  },
  accent: {
    bgDefault: blue[700],
    bgClear: withAlpha(blue[700], opacity[0]),
    surfaceHighlight: blue[500],
    surfaceDefault: blue[600],
    surfaceInverse: bone[100],
    surfaceInverseMuted: blue[400],
    surfaceSunken: blue[800],
    fgPrimary: white,
    fgSecondary: blue[100],
    fgInactive: blue[600],
    fgOnInverse: blue[900],
    fgOnAccent: blue[800],
    borderHighlight: blue[500],
    borderShadow: blue[900],
    borderRim: blue[400],
    shadowCast: withAlpha(black, opacity[32]),
    shadowFloat: withAlpha(black, opacity[24]),
    shadowEdge: withAlpha(black, opacity[12]),
    shadowDish: withAlpha(black, opacity[8]),
    accentPrimary: bone[100],
    accentRecord: red[300],
    accentComment: yellow[400],
  },
} as const satisfies Record<NextColorRoleMode, NextColorRoles>;

type NextAvatarColors = {
  colors: readonly { face: string; tint: string }[];
  ink: string;
  inkOnDark: string;
};

/** A reviewer's face over its tint: 35% of the face mixed into bone/50. */
const face = (hex: string) => ({
  face: hex,
  tint: mixOklab(hex, 0.35, bone[50]),
});

/**
 * Reviewer faces (Figma Avatar). The same in every mode, as the web
 * registry's category hues are (`--sys-cat-*`): green, pink, purple, yellow
 * and orange from the category hues, then blue/500. Eyes and mouth are drawn
 * in whichever ink reads on the face.
 */
export const nextAvatarColors: NextAvatarColors = {
  colors: [
    cat.green,
    cat.pink,
    cat.purple,
    cat.yellow,
    cat.orange,
    blue[500],
  ].map(face),
  ink: bone[950],
  inkOnDark: bone[50],
};

/** Default Next chrome mode for app shell (Settings, lists, drawers). */
export const NEXT_DEFAULT_COLOR_MODE: NextColorRoleMode = DEFAULT_COLOR_MODE;
