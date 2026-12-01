/**
 * Reviewer faces: a port of the "beam" variant of Boring Avatars
 * (https://github.com/boringdesigners/boring-avatars). Same name in, same
 * face out, so a reviewer looks the same on every phone with nothing
 * uploaded.
 *
 * Changes from the original: each face is one hue over its tint instead of
 * two colors from a palette; the body is never scaled up and always sits at
 * least `MIN_OFFSET` off center, so the tint always shows; the inks are
 * bone/950 and bone/50 instead of black and white; and the eyes and the
 * closed mouth match the Figma Avatar's proportions.
 *
 * MIT License
 *
 * Copyright (c) 2021 boringdesigners
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to
 * deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
 * sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */

/** The face is drawn in a 36 × 36 box and scaled to the avatar's size. */
export const BEAM_SIZE = 36;
/**
 * How far the body sits off center at least. Nearer, a rounded-square body
 * covers the whole circle and the tint is a sliver or nothing.
 */
export const MIN_OFFSET = BEAM_SIZE / 4;

export interface BeamFace {
  /** Fill behind the face, its color's tint. */
  backgroundColor: string;
  /** The face's body. */
  wrapperColor: string;
  wrapperTranslateX: number;
  wrapperTranslateY: number;
  wrapperRotate: number;
  /** Circle or rounded square body. */
  isCircle: boolean;
  /**
   * Beam's name for it: true draws the mouth as a stroked smile line, false
   * as a filled half moon. (Figma's faces confirm the mapping.)
   */
  isMouthOpen: boolean;
  eyeSpread: number;
  mouthSpread: number;
  faceRotate: number;
  faceTranslateX: number;
  faceTranslateY: number;
}

export function hashCode(name: string): number {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash << 5) - hash + name.charCodeAt(i);
    hash &= hash;
  }
  return Math.abs(hash);
}

function digit(number: number, place: number): number {
  return Math.floor((number / Math.pow(10, place)) % 10);
}

function boolean(number: number, place: number): boolean {
  return digit(number, place) % 2 === 0;
}

function unit(number: number, range: number, index?: number): number {
  const value = number % range;
  return index && digit(number, index) % 2 === 0 ? -value : value;
}

/** Pushes an offset out along its direction to at least `MIN_OFFSET`. */
function offCenter(x: number, y: number): [number, number] {
  const length = Math.hypot(x, y);
  if (length >= MIN_OFFSET) return [x, y];
  if (length === 0) return [MIN_OFFSET / Math.SQRT2, MIN_OFFSET / Math.SQRT2];
  return [(x * MIN_OFFSET) / length, (y * MIN_OFFSET) / length];
}

/** WCAG relative luminance of a `#RRGGBB` color. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The ink that reads better on `color`, as Beam picks black or white. */
export function inkFor(color: string, dark: string, light: string): string {
  return contrast(color, dark) >= contrast(color, light) ? dark : light;
}

/**
 * The face for `name`, in one of `colors`: the one at `turn` when given,
 * else one picked by the name. The body is always the hue, never the tint, so
 * the color shows at any size.
 */
export function beamFace(
  name: string,
  colors: readonly { readonly face: string; readonly tint: string }[],
  turn?: number,
): BeamFace {
  const n = hashCode(name);
  const { face, tint } = colors[(turn ?? n) % colors.length];
  const preX = unit(n, 10, 1);
  const preY = unit(n, 10, 2);
  const [wrapperTranslateX, wrapperTranslateY] = offCenter(
    preX < 5 ? preX + BEAM_SIZE / 9 : preX,
    preY < 5 ? preY + BEAM_SIZE / 9 : preY,
  );
  return {
    backgroundColor: tint,
    wrapperColor: face,
    wrapperTranslateX,
    wrapperTranslateY,
    wrapperRotate: unit(n, 360),
    isMouthOpen: boolean(n, 2),
    isCircle: boolean(n, 1),
    eyeSpread: unit(n, 5),
    mouthSpread: unit(n, 3),
    faceRotate: unit(n, 10, 3),
    faceTranslateX:
      wrapperTranslateX > BEAM_SIZE / 6 ? wrapperTranslateX / 2 : unit(n, 8, 1),
    faceTranslateY:
      wrapperTranslateY > BEAM_SIZE / 6 ? wrapperTranslateY / 2 : unit(n, 7, 2),
  };
}
