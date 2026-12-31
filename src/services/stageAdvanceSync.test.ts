jest.mock('./api', () => ({
  FluentAPI: {
    getChapterAssignment: jest.fn(),
    submitChapterAssignment: jest.fn(),
  },
}));

jest.mock('../db/stageAdvanceQueueRepository', () => ({
  getPendingStageAdvances: jest.fn(),
  deleteStageAdvanceQueueEntry: jest.fn(),
}));

jest.mock('../db/repository', () => ({
  setChapterAssignmentStatus: jest.fn(),
}));

jest.mock('../db/queries', () => ({
  assignmentHasPendingUploads: jest.fn(),
}));

import { FluentAPI } from './api';
import {
  deleteStageAdvanceQueueEntry,
  getPendingStageAdvances,
} from '../db/stageAdvanceQueueRepository';
import { assignmentHasPendingUploads } from '../db/queries';
import { setChapterAssignmentStatus } from '../db/repository';
import { ApiError } from '../types/api/errors';
import {
  __resetStageAdvanceSyncForTests,
  drainStageAdvancesForAccounts,
  syncPendingStageAdvances,
} from './stageAdvanceSync';
import { AuthError } from './authError';

const getAssignment = jest.mocked(FluentAPI.getChapterAssignment);
const submitAssignment = jest.mocked(FluentAPI.submitChapterAssignment);
const listPending = jest.mocked(getPendingStageAdvances);
const deleteRow = jest.mocked(deleteStageAdvanceQueueEntry);
const setStatus = jest.mocked(setChapterAssignmentStatus);
const hasPendingUploads = jest.mocked(assignmentHasPendingUploads);

const draftToPeerCheck = {
  id: 1,
  chapterAssignmentId: 7,
  userId: 9,
  fromStatus: 'draft',
  toStatus: 'peer_check',
  peerCheckerId: null,
  createdAt: '2026-10-22T12:00:00.000Z',
};

const flush = async () => {
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
};

describe('syncPendingStageAdvances', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetStageAdvanceSyncForTests();
    listPending.mockResolvedValue([draftToPeerCheck]);
    deleteRow.mockResolvedValue(undefined);
    setStatus.mockResolvedValue(undefined);
    submitAssignment.mockResolvedValue({ chapterAssignmentId: 7 });
    hasPendingUploads.mockResolvedValue(false);
  });

  it('does not PATCH while the assignment still has pending uploads', async () => {
    hasPendingUploads.mockResolvedValue(true);
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'draft',
    });

    await expect(syncPendingStageAdvances(9, 'token-9')).resolves.toEqual({
      synced: 0,
      dropped: 0,
      failed: 0,
      blocked: 0,
    });

    // Only takes recorded before the stage advance hold it (#854).
    expect(hasPendingUploads).toHaveBeenCalledWith(
      7,
      9,
      draftToPeerCheck.createdAt,
    );
    expect(submitAssignment).not.toHaveBeenCalled();
    expect(deleteRow).not.toHaveBeenCalled();
  });

  it('still drops the row when the server is already the to-status despite pending uploads', async () => {
    hasPendingUploads.mockResolvedValue(true);
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'peer_check',
    });

    await expect(syncPendingStageAdvances(9)).resolves.toEqual({
      synced: 0,
      dropped: 1,
      failed: 0,
      blocked: 0,
    });

    expect(submitAssignment).not.toHaveBeenCalled();
    expect(deleteRow).toHaveBeenCalledWith(1);
    expect(hasPendingUploads).not.toHaveBeenCalled();
  });

  it('PATCHes and deletes when the server is still the from status', async () => {
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'draft',
    });

    await expect(syncPendingStageAdvances(9, 'token-9')).resolves.toEqual({
      synced: 1,
      dropped: 0,
      failed: 0,
      blocked: 0,
    });

    expect(getAssignment).toHaveBeenCalledWith(7, 'token-9');
    expect(submitAssignment).toHaveBeenCalledWith(7, 'token-9');
    expect(deleteRow).toHaveBeenCalledWith(1);
    expect(getAssignment.mock.invocationCallOrder[0]).toBeLessThan(
      submitAssignment.mock.invocationCallOrder[0],
    );
  });

  it('PATCHes and deletes when the server moved from the from-status but is still short of to (not_started row, server draft)', async () => {
    // New chapter: Send offline queued not_started → peer_check. Claim + takes
    // upload move the server to draft before the drain runs.
    listPending.mockResolvedValue([
      { ...draftToPeerCheck, fromStatus: 'not_started' },
    ]);
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'draft',
    });

    await expect(syncPendingStageAdvances(9, 'token-9')).resolves.toEqual({
      synced: 1,
      dropped: 0,
      failed: 0,
      blocked: 0,
    });

    expect(submitAssignment).toHaveBeenCalledWith(7, 'token-9');
    expect(deleteRow).toHaveBeenCalledWith(1);
  });

  it('deletes without PATCH when the server is already the to status', async () => {
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'peer_check',
    });

    await expect(syncPendingStageAdvances(9)).resolves.toEqual({
      synced: 0,
      dropped: 1,
      failed: 0,
      blocked: 0,
    });

    expect(submitAssignment).not.toHaveBeenCalled();
    expect(deleteRow).toHaveBeenCalledWith(1);
    expect(setStatus).not.toHaveBeenCalled();
  });

  it('keeps the lower stage and drops the row when the server is ahead', async () => {
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'community_review',
    });

    await expect(syncPendingStageAdvances(9)).resolves.toEqual({
      synced: 0,
      dropped: 1,
      failed: 0,
      blocked: 0,
    });

    expect(submitAssignment).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenCalledWith(7, 'peer_check');
    expect(deleteRow).toHaveBeenCalledWith(1);
  });

  it('keeps the row pending when the PATCH response is still below the target', async () => {
    listPending.mockResolvedValue([
      { ...draftToPeerCheck, fromStatus: 'not_started' },
    ]);
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'not_started',
    });
    submitAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      status: 'draft',
    });

    await expect(syncPendingStageAdvances(9, 'token-9')).resolves.toEqual({
      synced: 0,
      dropped: 0,
      failed: 1,
      blocked: 0,
    });

    expect(submitAssignment).toHaveBeenCalledTimes(1);
    expect(deleteRow).not.toHaveBeenCalled();
  });

  it('deletes the row when the PATCH response reaches the target or omits status', async () => {
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'draft',
    });
    submitAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      status: 'peer_check',
    });

    await expect(syncPendingStageAdvances(9)).resolves.toEqual({
      synced: 1,
      dropped: 0,
      failed: 0,
      blocked: 0,
    });
    expect(deleteRow).toHaveBeenCalledWith(1);
  });

  it('leaves the row pending when the server status is empty', async () => {
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: '',
    });

    await expect(syncPendingStageAdvances(9)).resolves.toEqual({
      synced: 0,
      dropped: 0,
      failed: 1,
      blocked: 0,
    });
    expect(setStatus).not.toHaveBeenCalled();
    expect(deleteRow).not.toHaveBeenCalled();
  });

  it('leaves the row pending when GET throws', async () => {
    getAssignment.mockRejectedValue(new Error('network'));

    await expect(syncPendingStageAdvances(9)).resolves.toEqual({
      synced: 0,
      dropped: 0,
      failed: 1,
      blocked: 0,
    });

    expect(submitAssignment).not.toHaveBeenCalled();
    expect(deleteRow).not.toHaveBeenCalled();
  });

  it('GETs again after a bad-transition PATCH and does not PATCH twice', async () => {
    getAssignment
      .mockResolvedValueOnce({
        chapterAssignmentId: 7,
        projectId: 1,
        projectUnitId: 1,
        bibleId: 1,
        bookId: 1,
        chapterNumber: 4,
        status: 'draft',
      })
      .mockResolvedValueOnce({
        chapterAssignmentId: 7,
        projectId: 1,
        projectUnitId: 1,
        bibleId: 1,
        bookId: 1,
        chapterNumber: 4,
        status: 'community_review',
      });
    submitAssignment.mockRejectedValue(
      new ApiError(400, 'Invalid status transition'),
    );

    await expect(syncPendingStageAdvances(9)).resolves.toEqual({
      synced: 0,
      dropped: 1,
      failed: 0,
      blocked: 0,
    });

    expect(submitAssignment).toHaveBeenCalledTimes(1);
    expect(getAssignment).toHaveBeenCalledTimes(2);
    expect(setStatus).toHaveBeenCalledWith(7, 'peer_check');
    expect(deleteRow).toHaveBeenCalledWith(1);
  });

  it('keeps the lower stage and drops the row when the server is behind from', async () => {
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'not_started',
    });

    await expect(syncPendingStageAdvances(9)).resolves.toEqual({
      synced: 0,
      dropped: 1,
      failed: 0,
      blocked: 0,
    });

    expect(submitAssignment).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenCalledWith(7, 'not_started');
    expect(deleteRow).toHaveBeenCalledWith(1);
  });

  it('leaves the row pending when the server status is unrecognized', async () => {
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'unknown_stage',
    });

    await expect(syncPendingStageAdvances(9)).resolves.toEqual({
      synced: 0,
      dropped: 0,
      failed: 1,
      blocked: 0,
    });

    expect(submitAssignment).not.toHaveBeenCalled();
    expect(deleteRow).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it('joins an in-flight drain without a concurrent GET, then runs one more pass', async () => {
    // The row is gone after the first pass, as in the real queue.
    listPending.mockResolvedValueOnce([draftToPeerCheck]).mockResolvedValue([]);
    let release!: (value: Awaited<ReturnType<typeof getAssignment>>) => void;
    getAssignment.mockImplementation(
      () =>
        new Promise(resolve => {
          release = resolve;
        }),
    );

    const first = syncPendingStageAdvances(9);
    const second = syncPendingStageAdvances(9);
    await Promise.resolve();
    expect(getAssignment).toHaveBeenCalledTimes(1);

    release({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'peer_check',
    });

    await expect(Promise.all([first, second])).resolves.toEqual([
      { synced: 0, dropped: 1, failed: 0, blocked: 0 },
      { synced: 0, dropped: 1, failed: 0, blocked: 0 },
    ]);
    expect(submitAssignment).not.toHaveBeenCalled();
    // Initial pass + the rerun the joiner requested.
    expect(listPending).toHaveBeenCalledTimes(2);
  });

  it('re-reads uploads on the rerun so a joiner triggered after takes finish can PATCH', async () => {
    hasPendingUploads
      .mockResolvedValueOnce(true) // stale pass: takes still uploading
      .mockResolvedValue(false); // rerun: takes finished
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'draft',
    });
    let releaseList!: () => void;
    listPending.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseList = () => resolve([draftToPeerCheck]);
        }),
    );

    const first = syncPendingStageAdvances(9, 'token-9');
    const second = syncPendingStageAdvances(9, 'token-9');
    releaseList();

    const [firstResult] = await Promise.all([first, second]);
    expect(submitAssignment).toHaveBeenCalledTimes(1);
    expect(deleteRow).toHaveBeenCalledWith(1);
    expect(firstResult.synced).toBe(1);
  });

  it("runs the joiner's follow-up pass with the joiner's newer token", async () => {
    hasPendingUploads
      .mockResolvedValueOnce(true) // first pass: takes still uploading
      .mockResolvedValue(false);
    getAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'draft',
    });
    let releaseList!: () => void;
    listPending.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseList = () => resolve([draftToPeerCheck]);
        }),
    );

    const first = syncPendingStageAdvances(9, 'old-token');
    const second = syncPendingStageAdvances(9, 'new-token');
    releaseList();
    await Promise.all([first, second]);

    expect(submitAssignment).toHaveBeenCalledWith(7, 'new-token');
  });

  it('runs overlapping drains for different users one after another, never at once (#854)', async () => {
    const userTwo = {
      id: 2,
      chapterAssignmentId: 8,
      userId: 2,
      fromStatus: 'draft',
      toStatus: 'peer_check',
      peerCheckerId: null,
      createdAt: '2026-10-22T12:01:00.000Z',
    };
    listPending.mockResolvedValue([draftToPeerCheck, userTwo]);

    const releases = new Map<
      number,
      (value: Awaited<ReturnType<typeof getAssignment>>) => void
    >();
    getAssignment.mockImplementation(
      (chapterAssignmentId: number) =>
        new Promise(resolve => {
          releases.set(chapterAssignmentId, resolve);
        }),
    );

    const first = syncPendingStageAdvances(9, 'token-9');
    const second = syncPendingStageAdvances(2, 'token-2');
    await flush();

    // User 2's drain waits for user 9's to finish.
    expect(getAssignment.mock.calls).toEqual([[7, 'token-9']]);

    releases.get(7)!({
      chapterAssignmentId: 7,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'peer_check',
    });
    await flush();
    expect(getAssignment.mock.calls).toEqual([
      [7, 'token-9'],
      [8, 'token-2'],
    ]);
    releases.get(8)!({
      chapterAssignmentId: 8,
      projectId: 1,
      projectUnitId: 1,
      bibleId: 1,
      bookId: 1,
      chapterNumber: 4,
      status: 'draft',
    });

    await expect(Promise.all([first, second])).resolves.toEqual([
      { synced: 0, dropped: 1, failed: 0, blocked: 0 },
      { synced: 1, dropped: 0, failed: 0, blocked: 0 },
    ]);
  });

  it('never submits one row twice when a multi-account drain overlaps a single-user drain (#854)', async () => {
    let rows = [draftToPeerCheck];
    listPending.mockImplementation(async () => rows);
    deleteRow.mockImplementation(async (id: number) => {
      rows = rows.filter(row => row.id !== id);
    });
    let releaseGet!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGet = resolve;
    });
    getAssignment.mockImplementation(async () => {
      await gate;
      return {
        chapterAssignmentId: 7,
        projectId: 1,
        projectUnitId: 1,
        bibleId: 1,
        bookId: 1,
        chapterNumber: 4,
        status: 'draft',
      };
    });
    submitAssignment.mockResolvedValue({
      chapterAssignmentId: 7,
      status: 'peer_check',
    });

    const all = drainStageAdvancesForAccounts(
      new Map([
        [9, 'token-9'],
        [2, 'token-2'],
      ]),
      jest.fn(),
    );
    const single = syncPendingStageAdvances(9, 'token-9');
    await flush();
    releaseGet();
    await Promise.all([all, single]);

    expect(submitAssignment).toHaveBeenCalledTimes(1);
  });

  it('does not keep-lower a later chained row when an earlier row fails', async () => {
    const peerToCommunity = {
      id: 2,
      chapterAssignmentId: 7,
      userId: 9,
      fromStatus: 'peer_check',
      toStatus: 'community_review',
      peerCheckerId: null,
      createdAt: '2026-10-22T12:01:00.000Z',
    };
    listPending.mockResolvedValue([draftToPeerCheck, peerToCommunity]);
    getAssignment
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValue({
        chapterAssignmentId: 7,
        projectId: 1,
        projectUnitId: 1,
        bibleId: 1,
        bookId: 1,
        chapterNumber: 4,
        status: 'draft',
      });

    await expect(syncPendingStageAdvances(9)).resolves.toEqual({
      synced: 0,
      dropped: 0,
      failed: 1,
      blocked: 0,
    });

    expect(getAssignment).toHaveBeenCalledTimes(1);
    expect(submitAssignment).not.toHaveBeenCalled();
    expect(deleteRow).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });
});

describe('stage advances from several accounts on one device (#854)', () => {
  // #847: A (user 9) sends the chapter draft → peer_check, then B (user 2)
  // sends it peer_check → community_review, both offline on one device.
  const aToPeerCheck = draftToPeerCheck;
  const bToCommunityReview = {
    id: 2,
    chapterAssignmentId: 7,
    userId: 2,
    fromStatus: 'peer_check',
    toStatus: 'community_review',
    peerCheckerId: null,
    createdAt: '2026-10-22T12:05:00.000Z',
  };
  const assignment = (status: string) => ({
    chapterAssignmentId: 7,
    projectId: 1,
    projectUnitId: 1,
    bibleId: 1,
    bookId: 1,
    chapterNumber: 3,
    status,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    __resetStageAdvanceSyncForTests();
    listPending.mockResolvedValue([aToPeerCheck, bToCommunityReview]);
    deleteRow.mockResolvedValue(undefined);
    setStatus.mockResolvedValue(undefined);
    hasPendingUploads.mockResolvedValue(false);
  });

  it("holds B's later stage advance behind A's in a single-user drain instead of rolling it back", async () => {
    // Server is still in draft: A's advance has not landed.
    getAssignment.mockResolvedValue(assignment('draft'));

    await expect(syncPendingStageAdvances(2, 'token-2')).resolves.toEqual({
      synced: 0,
      dropped: 0,
      failed: 0,
      blocked: 1,
    });

    expect(getAssignment).not.toHaveBeenCalled();
    expect(submitAssignment).not.toHaveBeenCalled();
    // The keep-lower rule never ran: B's row and B's local stage stay put.
    expect(setStatus).not.toHaveBeenCalled();
    expect(deleteRow).not.toHaveBeenCalled();
  });

  it("sends A's advance with A's token, then B's with B's token, in queue order", async () => {
    getAssignment
      .mockResolvedValueOnce(assignment('draft'))
      .mockResolvedValueOnce(assignment('peer_check'));
    submitAssignment
      .mockResolvedValueOnce(assignment('peer_check'))
      .mockResolvedValueOnce(assignment('community_review'));

    await expect(
      drainStageAdvancesForAccounts(
        new Map([
          [9, 'token-9'],
          [2, 'token-2'],
        ]),
        jest.fn(() => true),
      ),
    ).resolves.toEqual({ synced: 2, dropped: 0, failed: 0, blocked: 0 });

    expect(submitAssignment.mock.calls).toEqual([
      [7, 'token-9'],
      [7, 'token-2'],
    ]);
    expect(hasPendingUploads.mock.calls).toEqual([
      [7, 9, aToPeerCheck.createdAt],
      [7, 2, bToCommunityReview.createdAt],
    ]);
    expect(deleteRow.mock.calls).toEqual([[1], [2]]);
  });

  it("holds B's advance while A has no stored session, without failing it", async () => {
    await expect(
      drainStageAdvancesForAccounts(
        new Map([[2, 'token-2']]),
        jest.fn(() => true),
      ),
    ).resolves.toEqual({
      synced: 0,
      dropped: 0,
      failed: 0,
      blocked: 1,
      unsentOwners: [9],
    });

    expect(getAssignment).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
    expect(deleteRow).not.toHaveBeenCalled();
  });

  it("names A when its advance fails, holds B's behind it, and keeps what landed", async () => {
    const otherChapter = { ...aToPeerCheck, id: 3, chapterAssignmentId: 8 };
    listPending.mockResolvedValue([
      { ...otherChapter, userId: 2 },
      aToPeerCheck,
      bToCommunityReview,
    ]);
    getAssignment.mockImplementation(async (id: number) => ({
      ...assignment('draft'),
      chapterAssignmentId: id,
    }));
    submitAssignment.mockImplementation(async (id: number) => {
      if (id === 7) throw new Error('unavailable');
      return { ...assignment('peer_check'), chapterAssignmentId: id };
    });

    await expect(
      drainStageAdvancesForAccounts(
        new Map([
          [9, 'token-9'],
          [2, 'token-2'],
        ]),
        jest.fn(() => true),
      ),
    ).resolves.toEqual({
      synced: 1,
      dropped: 0,
      failed: 1,
      blocked: 1,
      failedOwners: [9],
    });
    expect(deleteRow.mock.calls).toEqual([[3]]);
  });

  it("holds B's advance while A's own takes are still uploading", async () => {
    hasPendingUploads.mockImplementation(async (_id, userId) => userId === 9);
    getAssignment.mockResolvedValue(assignment('draft'));

    await expect(
      drainStageAdvancesForAccounts(
        new Map([
          [9, 'token-9'],
          [2, 'token-2'],
        ]),
        jest.fn(() => true),
      ),
    ).resolves.toEqual({
      synced: 0,
      dropped: 0,
      failed: 0,
      blocked: 1,
      ownTakesOwners: [9],
    });

    // A waits for its own takes; B is held behind A (same chapter) and is
    // never sent against a server still in draft.
    expect(submitAssignment).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
    expect(getAssignment).toHaveBeenCalledTimes(1);
  });

  it("reports one account's rejected token and keeps draining the others", async () => {
    const otherChapter = {
      ...bToCommunityReview,
      id: 3,
      chapterAssignmentId: 8,
      fromStatus: 'draft',
      toStatus: 'peer_check',
    };
    listPending.mockResolvedValue([aToPeerCheck, otherChapter]);
    getAssignment.mockImplementation(async (id: number, token?: string) => {
      if (token === 'token-9') {
        throw new AuthError('expired', 'TOKEN_EXPIRED');
      }
      return { ...assignment('draft'), chapterAssignmentId: id };
    });
    submitAssignment.mockResolvedValue({
      ...assignment('peer_check'),
      chapterAssignmentId: 8,
    });
    const onOwnerAuthFailure = jest.fn(() => true);

    await expect(
      drainStageAdvancesForAccounts(
        new Map([
          [9, 'token-9'],
          [2, 'token-2'],
        ]),
        onOwnerAuthFailure,
      ),
    ).resolves.toEqual({
      synced: 1,
      dropped: 0,
      failed: 0,
      blocked: 0,
      unsentOwners: [9],
    });

    expect(onOwnerAuthFailure).toHaveBeenCalledWith(9);
    expect(submitAssignment).toHaveBeenCalledWith(8, 'token-2');
    expect(deleteRow).toHaveBeenCalledWith(3);
    expect(deleteRow).not.toHaveBeenCalledWith(1);
  });

  it("counts only other accounts' rows held behind a rejected account as blocked", async () => {
    const aSecond = {
      ...aToPeerCheck,
      id: 3,
      fromStatus: 'peer_check',
      toStatus: 'community_review',
    };
    listPending.mockResolvedValue([aToPeerCheck, aSecond, bToCommunityReview]);
    getAssignment.mockRejectedValue(new AuthError('expired', 'TOKEN_EXPIRED'));

    await expect(
      drainStageAdvancesForAccounts(
        new Map([
          [9, 'token-9'],
          [2, 'token-2'],
        ]),
        jest.fn(() => true),
      ),
    ).resolves.toEqual({
      synced: 0,
      dropped: 0,
      failed: 0,
      blocked: 1,
      unsentOwners: [9],
    });

    // A's rejected token is sent once, never for A's second row.
    expect(getAssignment).toHaveBeenCalledTimes(1);
    expect(submitAssignment).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it('releases the lock when a drain rejects, so the drain queued behind it still runs', async () => {
    const otherChapter = {
      ...bToCommunityReview,
      id: 3,
      chapterAssignmentId: 8,
      fromStatus: 'draft',
      toStatus: 'peer_check',
    };
    listPending.mockResolvedValue([aToPeerCheck, otherChapter]);
    let rejectFirst!: (error: Error) => void;
    getAssignment.mockImplementation((id: number) =>
      id === 7
        ? new Promise((_resolve, reject) => {
            rejectFirst = reject;
          })
        : Promise.resolve({ ...assignment('draft'), chapterAssignmentId: 8 }),
    );
    submitAssignment.mockResolvedValue({
      ...assignment('peer_check'),
      chapterAssignmentId: 8,
    });

    const first = syncPendingStageAdvances(9, 'token-9');
    const second = syncPendingStageAdvances(2, 'token-2');
    await flush();
    // User 9's GET is in flight and user 2's drain is still waiting its turn.
    expect(getAssignment.mock.calls).toEqual([[7, 'token-9']]);
    rejectFirst(new AuthError('expired', 'TOKEN_EXPIRED'));

    await expect(first).rejects.toBeInstanceOf(AuthError);
    await expect(second).resolves.toMatchObject({ synced: 1 });
    expect(submitAssignment).toHaveBeenCalledWith(8, 'token-2');
  });

  it("rethrows the active account's rejected token from a multi-account drain", async () => {
    listPending.mockResolvedValue([aToPeerCheck, bToCommunityReview]);
    getAssignment.mockRejectedValue(new AuthError('expired', 'TOKEN_EXPIRED'));
    // The callback answers false for the active account (9).
    const onOwnerAuthFailure = jest.fn((userId: number) => userId !== 9);

    await expect(
      drainStageAdvancesForAccounts(
        new Map([
          [9, 'token-9'],
          [2, 'token-2'],
        ]),
        onOwnerAuthFailure,
      ),
    ).rejects.toBeInstanceOf(AuthError);
    expect(onOwnerAuthFailure).toHaveBeenCalledWith(9);
  });

  it("reports a landed advance before the active account's 401 ends the drain", async () => {
    listPending.mockResolvedValue([
      { ...bToCommunityReview, chapterAssignmentId: 8 },
      aToPeerCheck,
    ]);
    getAssignment.mockImplementation(async (_id: number, token?: string) => {
      if (token === 'token-9') throw new AuthError('expired', 'TOKEN_EXPIRED');
      return { ...assignment('peer_check'), chapterAssignmentId: 8 };
    });
    submitAssignment.mockResolvedValue({
      ...assignment('community_review'),
      chapterAssignmentId: 8,
    });
    const onLanded = jest.fn();

    await expect(
      drainStageAdvancesForAccounts(
        new Map([
          [9, 'token-9'],
          [2, 'token-2'],
        ]),
        userId => userId !== 9,
        onLanded,
      ),
    ).rejects.toBeInstanceOf(AuthError);
    expect(deleteRow.mock.calls).toEqual([[2]]);
    expect(onLanded).toHaveBeenCalled();
  });

  describe('a caller that joins a running drain', () => {
    const tokens = () =>
      new Map([
        [9, 'token-9'],
        [2, 'token-2'],
      ]);
    const drain = (onLanded: () => void) =>
      drainStageAdvancesForAccounts(tokens(), userId => userId !== 9, onLanded);
    /** User 2's advance on chapter 8, then user 9's on chapter 7. */
    let answers: Map<number, (status: string | Error) => void>;

    beforeEach(() => {
      answers = new Map();
      listPending.mockResolvedValue([
        { ...bToCommunityReview, chapterAssignmentId: 8 },
        aToPeerCheck,
      ]);
      getAssignment.mockImplementation(
        (id: number) =>
          new Promise((resolve, reject) => {
            answers.set(id, status =>
              status instanceof Error
                ? reject(status)
                : resolve({ ...assignment(status), chapterAssignmentId: id }),
            );
          }),
      );
      submitAssignment.mockResolvedValue({
        ...assignment('community_review'),
        chapterAssignmentId: 8,
      });
    });

    it('hears about a row that lands after it joined, though the drain then rejects', async () => {
      const onFirst = jest.fn();
      const onJoined = jest.fn();
      const first = drain(onFirst);
      const joined = drain(onJoined);
      const settled = Promise.allSettled([first, joined]);
      await flush();
      expect(onJoined).not.toHaveBeenCalled();

      answers.get(8)!('peer_check');
      await flush();
      expect(onFirst).toHaveBeenCalled();
      expect(onJoined).toHaveBeenCalled();

      answers.get(7)!(new AuthError('expired', 'TOKEN_EXPIRED'));
      expect((await settled).map(({ status }) => status)).toEqual([
        'rejected',
        'rejected',
      ]);
      expect(submitAssignment).toHaveBeenCalledTimes(1);
    });

    it('hears about a row that landed before it joined, without sending it again', async () => {
      const first = drain(jest.fn());
      await flush();
      answers.get(8)!('peer_check');
      await flush();
      expect(deleteRow.mock.calls).toEqual([[2]]);

      const onJoined = jest.fn();
      const joined = drain(onJoined);
      const settled = Promise.allSettled([first, joined]);
      expect(onJoined).toHaveBeenCalledTimes(1);

      answers.get(7)!(new AuthError('expired', 'TOKEN_EXPIRED'));
      await settled;
      expect(getAssignment.mock.calls).toEqual([
        [8, 'token-2'],
        [7, 'token-9'],
      ]);
      expect(submitAssignment).toHaveBeenCalledTimes(1);
    });

    it('hears nothing when nothing lands, nor from a drain that already ended', async () => {
      const onFirst = jest.fn();
      const first = drain(onFirst);
      await flush();
      answers.get(8)!('peer_check');
      await flush();
      answers.get(7)!(new AuthError('expired', 'TOKEN_EXPIRED'));
      await expect(first).rejects.toBeInstanceOf(AuthError);
      const heard = onFirst.mock.calls.length;

      // A new drain, with a joiner, that lands nothing.
      listPending.mockResolvedValue([aToPeerCheck]);
      const onNext = jest.fn();
      const onJoined = jest.fn();
      const settled = Promise.allSettled([drain(onNext), drain(onJoined)]);
      await flush();
      answers.get(7)!(new AuthError('expired', 'TOKEN_EXPIRED'));
      await settled;

      expect(onNext).not.toHaveBeenCalled();
      expect(onJoined).not.toHaveBeenCalled();
      expect(onFirst).toHaveBeenCalledTimes(heard);
    });
  });

  it('reports nothing landed when the first row is rejected', async () => {
    listPending.mockResolvedValue([aToPeerCheck]);
    getAssignment.mockRejectedValue(new AuthError('expired', 'TOKEN_EXPIRED'));
    const onLanded = jest.fn();

    await expect(
      drainStageAdvancesForAccounts(
        new Map([[9, 'token-9']]),
        () => false,
        onLanded,
      ),
    ).rejects.toBeInstanceOf(AuthError);
    expect(onLanded).not.toHaveBeenCalled();
  });

  it('still rethrows a rejected token from a single-user drain', async () => {
    listPending.mockResolvedValue([aToPeerCheck]);
    getAssignment.mockRejectedValue(new AuthError('expired', 'TOKEN_EXPIRED'));

    await expect(syncPendingStageAdvances(9, 'token-9')).rejects.toBeInstanceOf(
      AuthError,
    );
  });
});
