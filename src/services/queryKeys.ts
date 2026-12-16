import type { DraftingUnit } from './draftingUnitPreference';

/**
 * Stable react-query keys. Network actions use react-query; UI reads stay
 * SQLite-first without it. Passage SQLite reads (`usePassage`) are the one
 * intentional pilot (#1049).
 */
export const queryKeys = {
  auth: {
    root: ['auth'] as const,
    signIn: ['auth', 'sign-in'] as const,
    forgotPassword: ['auth', 'forgot-password'] as const,
    signOut: ['auth', 'sign-out'] as const,
  },
  passage: {
    root: ['passage'] as const,
    detail: (p: {
      accountId: number | null;
      userSwitchEpoch: number;
      chapterAssignmentId: number;
      projectUnitId: number;
      anchorVerse: number;
      draftingUnit: DraftingUnit;
    }) =>
      [
        'passage',
        p.accountId,
        p.userSwitchEpoch,
        p.chapterAssignmentId,
        p.projectUnitId,
        p.anchorVerse,
        p.draftingUnit,
      ] as const,
  },
} as const;
