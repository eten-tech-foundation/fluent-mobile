import { getSelectedTakeCoverages } from '../db/queries';
import type { MyWorkChapter, ProjectChapter } from '../types/db/types';
import type { BookPassage } from './useBookPassages';
import {
  bookSendCandidates,
  chapterProgress,
  homeSendCandidates,
} from './chapterSendCandidates';

jest.mock('../db/queries', () => ({ getSelectedTakeCoverages: jest.fn() }));

const mockCoverages = getSelectedTakeCoverages as jest.Mock;

function row(id: number, over: Partial<ProjectChapter> = {}): ProjectChapter {
  return {
    id,
    displayLabel: `Mark ${id}`,
    bookName: 'Mark',
    chapterNumber: id,
    workflowStage: 'draft',
    ownershipState: 'mine',
    completedVerses: 0,
    totalVerses: 6,
    downloadedVerses: 6,
    hasConflict: false,
    ...over,
  } as ProjectChapter;
}

function pericope(n: number, recorded: number, total = 4): BookPassage {
  return {
    key: `pericope::${n}`,
    recordedVerses: recorded,
    totalVerses: total,
    recordedStatus:
      recorded === 0 ? 'none' : recorded < total ? 'partial' : 'recorded',
  } as BookPassage;
}

function whole(id: number, recorded: number, total = 6): BookPassage {
  return { ...pericope(0, recorded, total), key: `chapter:${id}` };
}

describe('bookSendCandidates', () => {
  const candidates = (
    chapter: ProjectChapter,
    passages: BookPassage[],
    grants: { observer?: number[] | null; translator?: number[] } = {},
  ) =>
    bookSendCandidates({
      chapters: [chapter],
      byChapter: new Map([[chapter.id, passages]]),
      projectId: 9,
      observerProjectIds: grants.observer === undefined ? [] : grants.observer,
      translatorProjectIds: grants.translator ?? [],
    });

  it('keeps only my drafts with every pericope recorded', () => {
    expect(candidates(row(1), [pericope(1, 4), pericope(2, 4)])).toEqual([1]);
    expect(candidates(row(1), [pericope(1, 4), pericope(2, 3)])).toEqual([]);
    expect(candidates(row(1), [])).toEqual([]);
    for (const ownershipState of ['other', 'unassigned'] as const) {
      expect(candidates(row(1, { ownershipState }), [pericope(1, 4)])).toEqual(
        [],
      );
    }
  });

  it('leaves a started whole chapter to the gate, and skips an empty one', () => {
    // Numbers a bible leaves out can keep a complete count under the total.
    expect(candidates(row(1), [whole(1, 5)])).toEqual([1]);
    expect(candidates(row(1), [whole(1, 0)])).toEqual([]);
  });

  it('keeps a conflict, which the book page shows as a disabled Send', () => {
    expect(candidates(row(1, { hasConflict: true }), [pericope(1, 4)])).toEqual(
      [1],
    );
  });

  it('skips a queued chapter and a Complete one', () => {
    expect(
      candidates(row(1), [{ ...pericope(1, 4), waitingToSend: true }]),
    ).toEqual([]);
    expect(
      candidates(row(1, { workflowStage: 'complete' }), [pericope(1, 4)]),
    ).toEqual([]);
  });

  it('keeps Peer Check for its checker, or a Translator while it is open', () => {
    const at = (ownershipState: ProjectChapter['ownershipState']) =>
      row(1, { workflowStage: 'peer_check', ownershipState });
    const recorded = [pericope(1, 4)];
    expect(candidates(at('mine'), recorded)).toEqual([1]);
    expect(candidates(at('other'), recorded, { translator: [9] })).toEqual([]);
    expect(candidates(at('unassigned'), recorded)).toEqual([]);
    expect(candidates(at('unassigned'), recorded, { translator: [8] })).toEqual(
      [],
    );
    expect(candidates(at('unassigned'), recorded, { translator: [9] })).toEqual(
      [1],
    );
  });

  it.each(['community_review', 'advanced_check'] as const)(
    'keeps %s unless this account only observes the project',
    workflowStage => {
      const chapter = row(1, { workflowStage, ownershipState: 'unassigned' });
      expect(candidates(chapter, [])).toEqual([1]);
      expect(candidates(chapter, [], { observer: [8] })).toEqual([1]);
      expect(candidates(chapter, [], { observer: [9] })).toEqual([]);
    },
  );

  it('keeps no later stage while grants are unknown, but still my draft', () => {
    for (const workflowStage of [
      'community_review',
      'advanced_check',
    ] as const) {
      const chapter = row(1, { workflowStage, ownershipState: 'unassigned' });
      expect(candidates(chapter, [], { observer: null })).toEqual([]);
    }
    expect(candidates(row(1), [pericope(1, 4)], { observer: null })).toEqual([
      1,
    ]);
  });
});

describe('homeSendCandidates', () => {
  const work = (id: number, over: Partial<MyWorkChapter> = {}): MyWorkChapter =>
    ({
      ...row(id),
      assignmentStatus: 'draft',
      projectUnitId: 3,
      projectId: 9,
      bibleId: 1,
      bookId: 41,
      assignedUserId: 4,
      peerCheckerId: null,
      listAccess: 'assigned',
      ...over,
    } as MyWorkChapter);
  const covers = (chapter: number, from: number, to: number) => ({
    granularity: 'verse',
    startChapter: chapter,
    startVerse: from,
    endChapter: chapter,
    endVerse: to,
  });

  beforeEach(() => {
    mockCoverages.mockReset();
    mockCoverages.mockResolvedValue([]);
  });

  it('keeps drafts whose takes cover the chapter, reading each book once', async () => {
    mockCoverages.mockResolvedValue([
      covers(1, 1, 6),
      covers(2, 1, 5),
      // One take over two chapters.
      {
        ...covers(3, 1, 0),
        endChapter: 4,
        endVerse: 6,
      },
    ]);
    const chapters = [work(1), work(2), work(3), work(4), work(5)];
    expect(await homeSendCandidates(chapters, 4)).toEqual([1, 3, 4]);
    expect(mockCoverages).toHaveBeenCalledTimes(1);
    expect(mockCoverages).toHaveBeenCalledWith(1, 41, 3);
  });

  it('counts verses, not numbers, when a bible leaves one out', async () => {
    mockCoverages.mockResolvedValue([covers(1, 1, 3), covers(1, 5, 7)]);
    expect(await homeSendCandidates([work(1)], 4)).toEqual([1]);
  });

  it('rules chapters out from the row, with no reads', async () => {
    const out = [
      work(1, { hasPendingStageAdvance: true }),
      work(2, { hasConflict: true }),
      work(3, { assignedUserId: 5 }),
      work(4, { assignmentStatus: 'complete' }),
      work(5, { assignmentStatus: 'community_review', listAccess: 'observer' }),
      work(6, { downloadedVerses: 0 }),
      work(7, { assignmentStatus: 'peer_check' }),
      work(8, {
        assignmentStatus: 'peer_check',
        assignedUserId: 5,
        peerCheckerId: 6,
      }),
    ];
    expect(await homeSendCandidates(out, 4)).toEqual([]);
    expect(mockCoverages).not.toHaveBeenCalled();
  });

  it('leaves later stages to the passage and the book page', async () => {
    const peer = { assignmentStatus: 'peer_check', assignedUserId: 5 };
    expect(
      await homeSendCandidates(
        [
          work(1, { ...peer, peerCheckerId: 4 }),
          work(2, { ...peer, listAccess: 'open_peer' }),
          work(3, {
            assignmentStatus: 'community_review',
            listAccess: 'community_review',
          }),
        ],
        4,
      ),
    ).toEqual([]);
    expect(mockCoverages).not.toHaveBeenCalled();
  });
});

describe('chapterProgress', () => {
  it('counts passages, or verses for a whole chapter', () => {
    expect(
      chapterProgress(row(1), [pericope(1, 4), pericope(2, 2), pericope(3, 0)]),
    ).toBe('1 of 3 passages recorded');
    expect(chapterProgress(row(1), [whole(1, 4)])).toBe(
      '4 of 6 verses recorded',
    );
    expect(chapterProgress(row(1), [pericope(1, 0)])).toBe(
      '0 of 1 passage recorded',
    );
  });

  it("says nothing once it's recorded, sent, or not mine", () => {
    expect(chapterProgress(row(1), [pericope(1, 4)])).toBeNull();
    expect(chapterProgress(row(1), [])).toBeNull();
    expect(
      chapterProgress(row(1, { ownershipState: 'other' }), [pericope(1, 0)]),
    ).toBeNull();
    expect(
      chapterProgress(row(1, { workflowStage: 'peer_check' }), [
        pericope(1, 0),
      ]),
    ).toBeNull();
  });
});
