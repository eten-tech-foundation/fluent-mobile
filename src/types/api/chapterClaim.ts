/** Wire shape for POST /chapter-assignments/:id/claim (fluent-api#272). */
export interface ClaimChapterAssignmentResponse {
  id: number;
  assignedUserId: number;
  status: string;
  hasClaimConflict?: boolean;
  /** First account that lost the race for this chapter (fluent-api, #1094). */
  claimConflictUserId?: number | null;
}

/** Normalized shape used by FluentAPI (compat with stub branch). */
export interface NormalizedClaimChapterAssignmentResponse {
  chapterAssignmentId: number;
  assignedUserId: number;
  status: string;
  hasClaimConflict: boolean;
  claimConflictUserId: number | null;
}

export function normalizeClaimResponse(
  api: ClaimChapterAssignmentResponse,
): NormalizedClaimChapterAssignmentResponse {
  return {
    chapterAssignmentId: api.id,
    assignedUserId: api.assignedUserId,
    status: api.status,
    hasClaimConflict: api.hasClaimConflict ?? false,
    claimConflictUserId: api.claimConflictUserId ?? null,
  };
}
