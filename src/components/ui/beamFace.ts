/**
 * Reviewer faces: a port of the "beam" variant of Boring Avatars
 * (https://github.com/boringdesigners/boring-avatars, MIT License,
 * Copyright (c) 2021 Boring Designers). Same name in, same face out, so a
 * reviewer looks the same on every phone with nothing uploaded.
 *
 * Changes from the original: the ink is one fixed color (Figma's
 * color/bone/950) instead of black or white by contrast, and the eyes and
 * the closed mouth match the Figma Avatar's proportions.
 */

/** The face is drawn in a 36 × 36 box and scaled to the avatar's size. */
export const BEAM_SIZE = 36;

export interface BeamFace {
  /** Fill behind the face, from the palette. */
  backgroundColor: string;
  /** The face's body. */
  wrapperColor: string;
  wrapperTranslateX: number;
  wrapperTranslateY: number;
  wrapperRotate: number;
  wrapperScale: number;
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

/** The face for `name`, with colors picked from `palette`. */
export function beamFace(name: string, palette: readonly string[]): BeamFace {
  const n = hashCode(name);
  const pick = (i: number) => palette[i % palette.length];
  const preX = unit(n, 10, 1);
  const wrapperTranslateX = preX < 5 ? preX + BEAM_SIZE / 9 : preX;
  const preY = unit(n, 10, 2);
  const wrapperTranslateY = preY < 5 ? preY + BEAM_SIZE / 9 : preY;
  return {
    backgroundColor: pick(n + 13),
    wrapperColor: pick(n),
    wrapperTranslateX,
    wrapperTranslateY,
    wrapperRotate: unit(n, 360),
    wrapperScale: 1 + unit(n, BEAM_SIZE / 12) / 10,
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
