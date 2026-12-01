/**
 * Workflow stage ids and icon spacing. Screen color, type, and color modes
 * live in `src/theme/next.ts` and `nextBaseline.ts`. Do not add presentation
 * colors here.
 */

/** Converts HSL (degrees, percent, percent) to hex for React Native StyleSheet. */
function hslToHex(h: number, s: number, l: number): string {
  const sat = s / 100;
  const light = l / 100;
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = light - c / 2;

  let r = 0;
  let g = 0;
  let b = 0;

  if (h < 60) {
    r = c;
    g = x;
  } else if (h < 120) {
    r = x;
    g = c;
  } else if (h < 180) {
    g = c;
    b = x;
  } else if (h < 240) {
    g = x;
    b = c;
  } else if (h < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }

  const toHex = (value: number) =>
    Math.round((value + m) * 255)
      .toString(16)
      .padStart(2, '0');

  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/** Stage accent + 15% tint (`bg-badge-*-bg` in mock). */
function stageColors(h: number, s: number, l: number) {
  const hex = hslToHex(h, s, l);
  return {
    phaseColor: hex,
    phaseTint: `${hex}26`,
    badgeBorder: hex,
  } as const;
}

/** Workflow stage tokens (light mode). */
export const workflowStages = {
  not_started: {
    label: 'Not Started',
    phaseColor: null,
    phaseTint: null,
    phaseIcon: null,
    badgeBorder: hslToHex(220, 9, 46),
  },
  draft: {
    label: 'Draft',
    phaseIcon: 'mic',
    ...stageColors(43, 96, 56),
  },
  peer_check: {
    label: 'Peer Check',
    phaseIcon: 'user-check',
    ...stageColors(20, 89, 48),
  },
  community_review: {
    label: 'Community Check',
    phaseIcon: 'users-round',
    ...stageColors(271, 81, 56),
  },
  advanced_check: {
    label: 'Advanced Check',
    phaseIcon: 'badge-check',
    ...stageColors(203, 87, 53),
  },
  complete: {
    label: 'Complete',
    phaseIcon: 'circle-check',
    ...stageColors(142, 76, 36),
  },
} as const;

export type WorkflowStageId = keyof typeof workflowStages;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
} as const;
