import {
  colors,
  spacing,
  radius,
  typography,
  workflowBadges,
  workflowStages,
  recordControlSizes,
  shadows,
  waveform,
} from './tokens';
import { homeListContent, listCard, workflowBadge } from './layout';
import { headerLayout } from './iconSpecs';
import { legacyRoles } from './legacyRoles';
import { buildElevation } from './elevation';
import { buildFades } from './gradients';
import { nextPrimitives } from './nextPrimitives';
import {
  buildTypeStyles,
  systemFontFamilies,
  teluguTypeOverrides,
} from './typeStyles';

/** Frozen Legacy theme — matches today's shipped UI token values. */
export const legacyTheme = {
  colors,
  spacing: { xxs: 2, ...spacing },
  radius: { xs: 4, ...radius },
  typography,
  /** Foundations role names (Next components); Legacy maps to nearest colors. */
  roles: legacyRoles,
  elevation: buildElevation(legacyRoles),
  /** Figma `fade/*` gradients, built from roles. */
  fade: buildFades(legacyRoles),
  /**
   * Passage cover art. `status` is Foundations blue 900 to 500, how blue a
   * cover gets as it's recorded; no Legacy screen draws covers.
   */
  cover: {
    status: [
      nextPrimitives.blue[900],
      nextPrimitives.blue[800],
      nextPrimitives.blue[700],
      nextPrimitives.blue[600],
      nextPrimitives.blue[500],
    ],
  },
  /**
   * Reviewer avatar faces (Figma Avatar, 2763:979): one category hue per
   * face, its body, over that hue's tint, and the inks for eyes and
   * mouth, dark or light, whichever reads on the body. Same in every mode and
   * in Legacy. A session gives them out by turn, so six reviewers get six
   * colors. Blue/500 stands in for the category blue, the Review screen's
   * own; no red (record), amber or gray.
   */
  avatar: {
    colors: [
      { face: nextPrimitives.cat.green, tint: nextPrimitives.catTint.green },
      { face: nextPrimitives.cat.pink, tint: nextPrimitives.catTint.pink },
      { face: nextPrimitives.cat.purple, tint: nextPrimitives.catTint.purple },
      { face: nextPrimitives.cat.yellow, tint: nextPrimitives.catTint.yellow },
      { face: nextPrimitives.cat.orange, tint: nextPrimitives.catTint.orange },
      { face: nextPrimitives.blue[500], tint: nextPrimitives.catTint.blue },
    ] as readonly { readonly face: string; readonly tint: string }[],
    ink: nextPrimitives.bone[950],
    inkOnDark: nextPrimitives.bone[50],
  },
  motion: {
    pressMs: 80,
    releaseMs: 180,
    easeStandard: { x1: 0.2, y1: 0, x2: 0, y2: 1 },
  },
  /** Figma `opacity/disabled` and the `opacity/*` stops components bind to. */
  opacity: { disabled: 0.4, 8: 0.08, 16: 0.16, 32: 0.32 },
  controlSizes: { icon20: 20, icon24: 24, icon32: 32 },
  /** Figma `stroke/1` (rims on screen buttons), `stroke/2` (hardware bevels). */
  stroke: { 1: 1, 2: 2 },
  /** Figma named type styles; no Legacy screen uses them, so same metrics. */
  type: buildTypeStyles(systemFontFamilies, 'uppercase'),
  typeTelugu: teluguTypeOverrides,
  fontScale: { readingMax: 1.3 },
  workflowBadges,
  workflowStages,
  recordControlSizes,
  shadows,
  waveform,
  homeListContent,
  listCard,
  workflowBadge,
  headerLayout,
} as const;

export type Theme = typeof legacyTheme;

/** Static alias of `legacyTheme` — Legacy-pinned for existing module-level StyleSheets. */
export const theme = legacyTheme;
