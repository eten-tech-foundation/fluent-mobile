import type { ChapterAssignmentData } from '../types/db/types';
import { isChapterTakenByOther } from './chapterTakenStatus';

const baseChapter: ChapterAssignmentData = {
  id: 1,
  projectUnitId: 1,
  projectId: 1,
  bibleId: 1,
  bookId: 1,
  chapterNumber: 1,
  status: 'draft',
  hasConflict: false,
  totalVerses: 0,
};

describe('isChapterTakenByOther', () => {
  const currentUserId = 42;

  it('returns false when both assignee slots are empty', () => {
    expect(isChapterTakenByOther(baseChapter, currentUserId)).toBe(false);
  });

  it('returns false when current user is the Drafter', () => {
    expect(
      isChapterTakenByOther(
        { ...baseChapter, assignedUserId: currentUserId },
        currentUserId,
      ),
    ).toBe(false);
  });

  it.each(['draft', 'not_started', ''])(
    'returns true in %p when current user is only the Peer Checker and someone else is Drafter (S5: the claim loser)',
    status => {
      expect(
        isChapterTakenByOther(
          {
            ...baseChapter,
            status,
            assignedUserId: 99,
            peerCheckerId: currentUserId,
          },
          currentUserId,
        ),
      ).toBe(true);
    },
  );

  it('returns true when another Drafter is assigned and current user holds no slot', () => {
    expect(
      isChapterTakenByOther(
        { ...baseChapter, assignedUserId: 99 },
        currentUserId,
      ),
    ).toBe(true);
  });

  it.each(['draft', 'not_started', ''])(
    'returns false in %p when the chapter has no Drafter and another person is the Peer Checker (the chapter can still be claimed)',
    status => {
      expect(
        isChapterTakenByOther(
          { ...baseChapter, status, peerCheckerId: 99 },
          currentUserId,
        ),
      ).toBe(false);
    },
  );

  it.each(['draft', 'not_started', ''])(
    'returns false in %p when the chapter has no Drafter and current user is the Peer Checker',
    status => {
      expect(
        isChapterTakenByOther(
          { ...baseChapter, status, peerCheckerId: currentUserId },
          currentUserId,
        ),
      ).toBe(false);
    },
  );

  it.each(['draft', 'not_started', ''])(
    'returns false in %p when current user is the Drafter, whoever the Peer Checker is',
    status => {
      expect(
        isChapterTakenByOther(
          {
            ...baseChapter,
            status,
            assignedUserId: currentUserId,
            peerCheckerId: 99,
          },
          currentUserId,
        ),
      ).toBe(false);
    },
  );

  it('ignores case and spaces in the stage, as before', () => {
    expect(
      isChapterTakenByOther(
        {
          ...baseChapter,
          status: ' Draft ',
          assignedUserId: 99,
          peerCheckerId: currentUserId,
        },
        currentUserId,
      ),
    ).toBe(true);
  });

  it('returns false when current user is Drafter and someone else is Peer Checker', () => {
    expect(
      isChapterTakenByOther(
        {
          ...baseChapter,
          assignedUserId: currentUserId,
          peerCheckerId: 99,
        },
        currentUserId,
      ),
    ).toBe(false);
  });

  it('returns false when current user id is missing', () => {
    expect(
      isChapterTakenByOther({ ...baseChapter, assignedUserId: 99 }, null),
    ).toBe(false);
  });

  it('returns false for a non-drafter on unassigned Peer Check', () => {
    expect(
      isChapterTakenByOther(
        {
          ...baseChapter,
          status: 'peer_check',
          assignedUserId: 99,
          peerCheckerId: undefined,
        },
        currentUserId,
      ),
    ).toBe(false);
  });

  it('returns true for a non-assignee when Peer Check is PM-assigned', () => {
    expect(
      isChapterTakenByOther(
        {
          ...baseChapter,
          status: 'peer_check',
          assignedUserId: 7,
          peerCheckerId: 99,
        },
        currentUserId,
      ),
    ).toBe(true);
  });

  it('returns false for the PM-assigned Peer Checker', () => {
    expect(
      isChapterTakenByOther(
        {
          ...baseChapter,
          status: 'peer_check',
          assignedUserId: 7,
          peerCheckerId: currentUserId,
        },
        currentUserId,
      ),
    ).toBe(false);
  });

  it.each([
    'community_review',
    'linguist_check',
    'theological_check',
    'consultant_check',
  ] as const)(
    'returns false in %s even when another drafter/checker id is still set',
    status => {
      expect(
        isChapterTakenByOther(
          {
            ...baseChapter,
            status,
            assignedUserId: 99,
            peerCheckerId: 7,
          },
          currentUserId,
        ),
      ).toBe(false);
    },
  );
});
