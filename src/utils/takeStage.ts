/**
 * The workflow stage a take is recorded under, from a chapter status. Not
 * started and Draft are one stage: the first take is what starts a chapter.
 * Null when the status is unknown.
 */
export function takeStage(status: string | null | undefined): string | null {
  if (status === null || status === undefined) return null;
  const normalized = status.trim().toLowerCase();
  return normalized === '' || normalized === 'not_started'
    ? 'draft'
    : normalized;
}

/**
 * True once a chapter has left the stage it was in when the take was recorded
 * (#887). Compares one chapter with its own status at capture; a take across
 * chapters is checked once per chapter. A take whose stage was never stored
 * (recorded before the upgrade, and not known for certain) is read-only as soon
 * as the chapter is past Draft.
 */
export function isTakeReadOnly(
  recordedStatus: string | null | undefined,
  chapterStatus: string | null | undefined,
): boolean {
  const current = takeStage(chapterStatus);
  if (current === null) return false;
  const recorded = takeStage(recordedStatus);
  return recorded === null ? current !== 'draft' : recorded !== current;
}
