const mockApplyChapterClaimResponse = jest.fn();
const mockSetChapterAssignmentConflict = jest.fn();
const mockResolveChapterClaimQueueEntry = jest.fn();
const mockMarkChapterClaimQueueEntryRejected = jest.fn();
const mockGetPendingChapterClaims = jest.fn();
const mockIsChapterClaimQueueEntryPending = jest.fn();
const mockGetRejectedChapterClaims = jest.fn();
const mockGetChapterAssignmentById = jest.fn();
const mockFluentClaim = jest.fn();

jest.mock('./api', () => ({
  FluentAPI: {
    claimChapterAssignment: (...args: unknown[]) => mockFluentClaim(...args),
  },
}));

jest.mock('../db/repository', () => ({
  applyChapterClaimResponse: (...args: unknown[]) =>
    mockApplyChapterClaimResponse(...args),
  setChapterAssignmentConflict: (...args: unknown[]) =>
    mockSetChapterAssignmentConflict(...args),
  resolveChapterClaimQueueEntry: (...args: unknown[]) =>
    mockResolveChapterClaimQueueEntry(...args),
  markChapterClaimQueueEntryRejected: (...args: unknown[]) =>
    mockMarkChapterClaimQueueEntryRejected(...args),
}));

jest.mock('../db/queries', () => ({
  getPendingChapterClaims: (...args: unknown[]) =>
    mockGetPendingChapterClaims(...args),
  isChapterClaimQueueEntryPending: (...args: unknown[]) =>
    mockIsChapterClaimQueueEntryPending(...args),
  getRejectedChapterClaims: (...args: unknown[]) =>
    mockGetRejectedChapterClaims(...args),
  getChapterAssignmentById: (...args: unknown[]) =>
    mockGetChapterAssignmentById(...args),
}));

import { ApiError } from '../types/api/errors';
import { AuthError } from './authError';
import {
  isClaimHeldByOtherError,
  reconcilePendingClaimsAfterAssignmentPull,
  syncChapterClaim,
  syncPendingChapterClaims,
} from './chapterClaimSync';

describe('syncChapterClaim', () => {
  const winningResponse = {
    chapterAssignmentId: 3,
    assignedUserId: 9,
    status: 'draft',
    hasClaimConflict: false,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockFluentClaim.mockResolvedValue(winningResponse);
    mockApplyChapterClaimResponse.mockResolvedValue(undefined);
    mockSetChapterAssignmentConflict.mockResolvedValue(undefined);
  });

  it('calls API and stores the owner and stage on a winning claim', async () => {
    await expect(syncChapterClaim(3, 9)).resolves.toEqual(winningResponse);
    expect(mockFluentClaim).toHaveBeenCalledWith(3, 9, undefined);
    expect(mockApplyChapterClaimResponse).toHaveBeenCalledWith(3, {
      assignedUserId: 9,
      status: 'draft',
    });
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
  });

  it('forwards the owner token so the claim is attributed to the queued user (#886)', async () => {
    await syncChapterClaim(3, 9, 'owner-9-token');
    expect(mockFluentClaim).toHaveBeenCalledWith(3, 9, 'owner-9-token');
  });

  it('stores the owner and stage and persists has_conflict when the API reports a claim conflict', async () => {
    mockFluentClaim.mockResolvedValue({
      ...winningResponse,
      assignedUserId: 99,
      hasClaimConflict: true,
    });

    await expect(syncChapterClaim(3, 9)).resolves.toEqual({
      ...winningResponse,
      assignedUserId: 99,
      hasClaimConflict: true,
    });
    // The loser's phone wrote itself as owner offline: the server's owner wins.
    expect(mockApplyChapterClaimResponse).toHaveBeenCalledWith(3, {
      assignedUserId: 99,
      status: 'draft',
    });
    expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(3, true);
  });

  it('stores the owner and stage and persists has_conflict when another finite assignee wins in Draft without the flag', async () => {
    mockFluentClaim.mockResolvedValue({
      ...winningResponse,
      assignedUserId: 99,
      hasClaimConflict: false,
    });

    await expect(syncChapterClaim(3, 9)).resolves.toEqual({
      ...winningResponse,
      assignedUserId: 99,
      hasClaimConflict: false,
    });
    expect(mockApplyChapterClaimResponse).toHaveBeenCalledWith(3, {
      assignedUserId: 99,
      status: 'draft',
    });
    expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(3, true);
  });

  it.each([
    ['not_started', true],
    ['draft', true],
    ['Draft ', true],
    ['', true],
    ['peer_check', false],
    ['community_review', false],
    ['complete', false],
  ])(
    'another assignee wins with the stage %p: has_conflict is set = %p',
    async (status, flagsConflict) => {
      mockFluentClaim.mockResolvedValue({
        ...winningResponse,
        assignedUserId: 99,
        status,
        hasClaimConflict: false,
      });

      await syncChapterClaim(3, 9);

      expect(mockApplyChapterClaimResponse).toHaveBeenCalledWith(3, {
        assignedUserId: 99,
        status,
      });
      if (flagsConflict) {
        expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(3, true);
      } else {
        expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
      }
    },
  );

  it('S6: stores the owner and stage of a chapter past Draft without flagging a conflict', async () => {
    mockFluentClaim.mockResolvedValue({
      ...winningResponse,
      assignedUserId: 99,
      status: 'peer_check',
      hasClaimConflict: false,
    });

    await syncChapterClaim(3, 9);

    expect(mockApplyChapterClaimResponse).toHaveBeenCalledWith(3, {
      assignedUserId: 99,
      status: 'peer_check',
    });
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
  });
});

describe('syncChapterClaim claim conflict loser (#1094)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('hands the loser from the response to the local store', async () => {
    mockFluentClaim.mockResolvedValue({
      chapterAssignmentId: 3,
      assignedUserId: 9,
      status: 'draft',
      hasClaimConflict: true,
      claimConflictUserId: 7,
    });

    await syncChapterClaim(3, 7);

    expect(mockApplyChapterClaimResponse).toHaveBeenCalledWith(3, {
      assignedUserId: 9,
      status: 'draft',
      claimConflictUserId: 7,
    });
  });
});

describe('syncPendingChapterClaims', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveChapterClaimQueueEntry.mockResolvedValue(undefined);
    mockGetPendingChapterClaims.mockResolvedValue([]);
    mockIsChapterClaimQueueEntryPending.mockResolvedValue(true);
  });

  it('does not send a claim whose queue row was undone after the snapshot (#1094)', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 1,
        chapterAssignmentId: 10,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
      {
        id: 2,
        chapterAssignmentId: 11,
        userId: 9,
        claimedAt: '2026-08-28T00:00:01.000Z',
      },
    ]);
    // The first row's last take was deleted while the pass was running.
    mockIsChapterClaimQueueEntryPending.mockImplementation(
      async (id: number) => id !== 1,
    );
    mockFluentClaim.mockResolvedValue({
      chapterAssignmentId: 11,
      assignedUserId: 9,
      status: 'draft',
      hasClaimConflict: false,
    });

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 1,
      conflicts: 0,
      failed: 0,
    });
    expect(mockFluentClaim).toHaveBeenCalledTimes(1);
    expect(mockFluentClaim).toHaveBeenCalledWith(11, 9, undefined);
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledTimes(1);
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(2);
  });

  it('syncs a winning pending claim and resolves the queue row', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 1,
        chapterAssignmentId: 10,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockFluentClaim.mockResolvedValue({
      chapterAssignmentId: 10,
      assignedUserId: 9,
      status: 'draft',
      hasClaimConflict: false,
    });

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 1,
      conflicts: 0,
      failed: 0,
    });
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(1);
  });

  it('counts conflicts, persists them, and resolves the queue row', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 2,
        chapterAssignmentId: 11,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockFluentClaim.mockResolvedValue({
      chapterAssignmentId: 11,
      assignedUserId: 99,
      status: 'draft',
      hasClaimConflict: true,
    });

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 0,
      conflicts: 1,
      failed: 0,
    });
    expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(11, true);
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(2);
  });

  it('uses the owner token for every row it drains (#886)', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      { id: 1, chapterAssignmentId: 10, userId: 9, claimedAt: 'x' },
      { id: 2, chapterAssignmentId: 11, userId: 9, claimedAt: 'x' },
    ]);
    mockFluentClaim.mockResolvedValue({
      chapterAssignmentId: 10,
      assignedUserId: 9,
      status: 'draft',
      hasClaimConflict: false,
    });

    await syncPendingChapterClaims(9, 'owner-9-token');

    expect(mockFluentClaim).toHaveBeenNthCalledWith(1, 10, 9, 'owner-9-token');
    expect(mockFluentClaim).toHaveBeenNthCalledWith(2, 11, 9, 'owner-9-token');
  });

  it('rethrows an expired owner session instead of counting it as a transient failure (#886)', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      { id: 1, chapterAssignmentId: 10, userId: 9, claimedAt: 'x' },
      { id: 2, chapterAssignmentId: 11, userId: 9, claimedAt: 'x' },
    ]);
    mockFluentClaim.mockRejectedValue(new AuthError('Session expired'));

    await expect(syncPendingChapterClaims(9, 'stale-token')).rejects.toThrow(
      AuthError,
    );
    // Stops at the first auth failure — no further rows are attempted with
    // the dead session, and nothing is resolved or rejected locally.
    expect(mockFluentClaim).toHaveBeenCalledTimes(1);
    expect(mockResolveChapterClaimQueueEntry).not.toHaveBeenCalled();
    expect(mockMarkChapterClaimQueueEntryRejected).not.toHaveBeenCalled();
  });

  it('leaves the queue row pending on transient API failure', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 3,
        chapterAssignmentId: 12,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockFluentClaim.mockRejectedValue(new Error('network'));

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 0,
      conflicts: 0,
      failed: 1,
    });
    expect(mockResolveChapterClaimQueueEntry).not.toHaveBeenCalled();
  });

  it('treats claim 404 as terminal: marks the row rejected, no pre-pull conflict write or resolve (#610)', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 9,
        chapterAssignmentId: 18,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockFluentClaim.mockRejectedValue(
      new ApiError(404, 'Chapter assignment not found'),
    );

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 0,
      conflicts: 1,
      failed: 0,
    });
    expect(mockMarkChapterClaimQueueEntryRejected).toHaveBeenCalledWith(9);
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).not.toHaveBeenCalled();
  });

  it('treats the claim policy 403 (Forbidden) like 404: marks the row rejected, no pre-pull conflict write or resolve (#1041)', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 10,
        chapterAssignmentId: 19,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockFluentClaim.mockRejectedValue(new ApiError(403, 'Forbidden'));

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 0,
      conflicts: 1,
      failed: 0,
    });
    expect(mockMarkChapterClaimQueueEntryRejected).toHaveBeenCalledWith(10);
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).not.toHaveBeenCalled();
  });

  it('leaves the queue row pending when the claim 403 comes from an inactive account (#1041)', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 11,
        chapterAssignmentId: 20,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    // authenticateUser answers this before the claim policy runs, so the claim
    // was never judged: it must go out again once the account is active.
    mockFluentClaim.mockRejectedValue(
      new ApiError(403, 'User account is inactive'),
    );

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 0,
      conflicts: 0,
      failed: 1,
    });
    expect(mockMarkChapterClaimQueueEntryRejected).not.toHaveBeenCalled();
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).not.toHaveBeenCalled();
  });

  it('resolves the queue row when another finite assignee wins without the flag', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 7,
        chapterAssignmentId: 16,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockFluentClaim.mockResolvedValue({
      chapterAssignmentId: 16,
      assignedUserId: 42,
      status: 'draft',
      hasClaimConflict: false,
    });

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 0,
      conflicts: 1,
      failed: 0,
    });
    expect(mockApplyChapterClaimResponse).toHaveBeenCalledWith(16, {
      assignedUserId: 42,
      status: 'draft',
    });
    expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(16, true);
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(7);
  });

  it('S6: resolves the queue row and stores the stage and owner of a chapter past Draft without a conflict', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 12,
        chapterAssignmentId: 21,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockFluentClaim.mockResolvedValue({
      chapterAssignmentId: 21,
      assignedUserId: 42,
      status: 'peer_check',
      hasClaimConflict: false,
    });

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 0,
      conflicts: 1,
      failed: 0,
    });
    expect(mockApplyChapterClaimResponse).toHaveBeenCalledWith(21, {
      assignedUserId: 42,
      status: 'peer_check',
    });
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(12);
  });

  it('leaves the queue row pending on malformed non-finite assignee', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 8,
        chapterAssignmentId: 17,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockFluentClaim.mockResolvedValue({
      chapterAssignmentId: 17,
      assignedUserId: Number.NaN,
      status: 'draft',
      hasClaimConflict: false,
    });

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 0,
      conflicts: 0,
      failed: 1,
    });
    expect(mockApplyChapterClaimResponse).not.toHaveBeenCalled();
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).not.toHaveBeenCalled();
  });

  it('skips pending rows for other users', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 4,
        chapterAssignmentId: 13,
        userId: 42,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 0,
      conflicts: 0,
      failed: 0,
    });
    expect(mockFluentClaim).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).not.toHaveBeenCalled();
  });

  it('isolates per-row failures so one error does not abort the rest', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 5,
        chapterAssignmentId: 14,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
      {
        id: 6,
        chapterAssignmentId: 15,
        userId: 9,
        claimedAt: '2026-08-28T00:00:01.000Z',
      },
    ]);
    mockFluentClaim
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({
        chapterAssignmentId: 15,
        assignedUserId: 9,
        status: 'draft',
        hasClaimConflict: false,
      });

    await expect(syncPendingChapterClaims(9)).resolves.toEqual({
      synced: 1,
      conflicts: 0,
      failed: 1,
    });
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledTimes(1);
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(6);
  });
});

describe('isClaimHeldByOtherError', () => {
  it('matches ApiError 404 and the claim policy 403 (Forbidden) only', () => {
    expect(
      isClaimHeldByOtherError(
        new ApiError(404, 'Chapter assignment not found'),
      ),
    ).toBe(true);
    expect(isClaimHeldByOtherError(new ApiError(403, 'Forbidden'))).toBe(true);
    expect(isClaimHeldByOtherError(new ApiError(401, 'Unauthorized'))).toBe(
      false,
    );
    expect(isClaimHeldByOtherError(new ApiError(409, 'Conflict'))).toBe(false);
    expect(isClaimHeldByOtherError(new ApiError(500, 'boom'))).toBe(false);
    expect(isClaimHeldByOtherError(new Error('network'))).toBe(false);
  });

  it.each([
    ['an inactive account', 'User account is inactive'],
    ['a proxy page', '<html><body><h1>403 Forbidden</h1></body></html>'],
  ])('does not match a 403 from %s (#1041)', (_label, message) => {
    expect(isClaimHeldByOtherError(new ApiError(403, message))).toBe(false);
  });
});

describe('reconcilePendingClaimsAfterAssignmentPull', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveChapterClaimQueueEntry.mockResolvedValue(undefined);
    mockSetChapterAssignmentConflict.mockResolvedValue(undefined);
    mockGetPendingChapterClaims.mockResolvedValue([]);
    mockGetRejectedChapterClaims.mockResolvedValue([]);
    mockGetChapterAssignmentById.mockResolvedValue(null);
  });

  it('persists conflict + resolves claim-404 rows after the pull, even when still unassigned (#610)', async () => {
    mockGetRejectedChapterClaims.mockResolvedValue([
      {
        id: 30,
        chapterAssignmentId: 40,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);

    await expect(
      reconcilePendingClaimsAfterAssignmentPull(9, []),
    ).resolves.toEqual({ conflicts: 1 });
    expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(40, true);
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(30);
  });

  it('resolves a claim-403 row without a conflict when My Work confirms the claimant holds the chapter (#1041)', async () => {
    mockGetRejectedChapterClaims.mockResolvedValue([
      {
        id: 33,
        chapterAssignmentId: 43,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockGetChapterAssignmentById.mockResolvedValue({
      id: 43,
      assignedUserId: 9,
    });

    await expect(
      reconcilePendingClaimsAfterAssignmentPull(9, [43]),
    ).resolves.toEqual({ conflicts: 0 });
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(33);
  });

  it.each([
    ['an empty My Work list', []],
    ['a My Work list without the chapter', [46]],
  ])(
    'keeps the conflict for a rejected claim whose local assignee is only the offline claim, with %s (#1041)',
    async (_label, serverAssignedChapterIds) => {
      mockGetRejectedChapterClaims.mockResolvedValue([
        {
          id: 35,
          chapterAssignmentId: 45,
          userId: 9,
          claimedAt: '2026-08-28T00:00:00.000Z',
        },
      ]);
      // claimChapterOffline wrote 9 and the server never listed chapter 45 for
      // the claimant (e.g. they lost access), so 9 is still provisional.
      mockGetChapterAssignmentById.mockResolvedValue({
        id: 45,
        assignedUserId: 9,
      });

      await expect(
        reconcilePendingClaimsAfterAssignmentPull(9, serverAssignedChapterIds),
      ).resolves.toEqual({ conflicts: 1 });
      expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(45, true);
      expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(35);
    },
  );

  it('keeps the conflict when My Work lists the chapter but a later pull moved it to someone else (#1041)', async () => {
    mockGetRejectedChapterClaims.mockResolvedValue([
      {
        id: 36,
        chapterAssignmentId: 47,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockGetChapterAssignmentById.mockResolvedValue({
      id: 47,
      assignedUserId: 42,
    });

    await expect(
      reconcilePendingClaimsAfterAssignmentPull(9, [47]),
    ).resolves.toEqual({ conflicts: 1 });
    expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(47, true);
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(36);
  });

  it('S6: resolves a still-pending claim whose chapter moved past Draft without flagging a conflict', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 50,
        chapterAssignmentId: 60,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockGetChapterAssignmentById.mockResolvedValue({
      id: 60,
      assignedUserId: 42,
      status: 'peer_check',
    });

    await expect(
      reconcilePendingClaimsAfterAssignmentPull(9, []),
    ).resolves.toEqual({ conflicts: 1 });
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(50);
  });

  it('flags a still-pending claim whose chapter is still in Draft with another assignee', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 51,
        chapterAssignmentId: 61,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockGetChapterAssignmentById.mockResolvedValue({
      id: 61,
      assignedUserId: 42,
      status: 'draft',
    });

    await reconcilePendingClaimsAfterAssignmentPull(9, []);

    expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(61, true);
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(51);
  });

  it('leaves a rejected row for the next pass when the assignment read fails', async () => {
    mockGetRejectedChapterClaims.mockResolvedValue([
      {
        id: 34,
        chapterAssignmentId: 44,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockGetChapterAssignmentById.mockRejectedValue(new Error('db'));

    await expect(
      reconcilePendingClaimsAfterAssignmentPull(9, []),
    ).resolves.toEqual({ conflicts: 0 });
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).not.toHaveBeenCalled();
  });

  it('persists conflict for a claim-404 row after a PM-assign pull (assignee is someone else)', async () => {
    mockGetRejectedChapterClaims.mockResolvedValue([
      {
        id: 31,
        chapterAssignmentId: 41,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockGetChapterAssignmentById.mockResolvedValue({
      id: 41,
      assignedUserId: 42,
    });

    await expect(
      reconcilePendingClaimsAfterAssignmentPull(9, []),
    ).resolves.toEqual({ conflicts: 1 });
    expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(41, true);
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(31);
  });

  it('skips claim-404 rows for other users', async () => {
    mockGetRejectedChapterClaims.mockResolvedValue([
      {
        id: 32,
        chapterAssignmentId: 42,
        userId: 42,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);

    await expect(
      reconcilePendingClaimsAfterAssignmentPull(9, []),
    ).resolves.toEqual({ conflicts: 0 });
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).not.toHaveBeenCalled();
  });

  it('marks conflict when pulled assignee differs from claimant (#610)', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 10,
        chapterAssignmentId: 20,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockGetChapterAssignmentById.mockResolvedValue({
      id: 20,
      assignedUserId: 42,
    });

    await expect(
      reconcilePendingClaimsAfterAssignmentPull(9, []),
    ).resolves.toEqual({ conflicts: 1 });
    expect(mockSetChapterAssignmentConflict).toHaveBeenCalledWith(20, true);
    expect(mockResolveChapterClaimQueueEntry).toHaveBeenCalledWith(10);
  });

  it('leaves the queue row when assignee is still the claimant', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 11,
        chapterAssignmentId: 21,
        userId: 9,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);
    mockGetChapterAssignmentById.mockResolvedValue({
      id: 21,
      assignedUserId: 9,
    });

    await expect(
      reconcilePendingClaimsAfterAssignmentPull(9, []),
    ).resolves.toEqual({ conflicts: 0 });
    expect(mockSetChapterAssignmentConflict).not.toHaveBeenCalled();
    expect(mockResolveChapterClaimQueueEntry).not.toHaveBeenCalled();
  });

  it('skips pending rows for other users', async () => {
    mockGetPendingChapterClaims.mockResolvedValue([
      {
        id: 12,
        chapterAssignmentId: 22,
        userId: 42,
        claimedAt: '2026-08-28T00:00:00.000Z',
      },
    ]);

    await expect(
      reconcilePendingClaimsAfterAssignmentPull(9, []),
    ).resolves.toEqual({ conflicts: 0 });
    expect(mockGetChapterAssignmentById).not.toHaveBeenCalled();
  });
});
