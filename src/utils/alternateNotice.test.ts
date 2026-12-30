import { alternateNoticeMessage } from './alternateNotice';

const base = {
  chapterAssignmentId: 1,
  bookName: 'Mark',
  chapterNumber: 3,
  status: 'peer_check',
  takeCount: 5,
  takeIds: ['a', 'b', 'c', 'd', 'e'],
};

describe('alternateNoticeMessage (#1098)', () => {
  it('gives the number of recordings, the chapter and its stage', () => {
    expect(alternateNoticeMessage(base)).toBe(
      '5 recordings were saved as alternates, because Mark 3 is already in Peer Check.',
    );
  });

  it('uses the singular for one recording', () => {
    expect(alternateNoticeMessage({ ...base, takeCount: 1 })).toBe(
      '1 recording was saved as an alternate, because Mark 3 is already in Peer Check.',
    );
  });

  it.each([
    ['community_review', 'Community Check'],
    ['linguist_check', 'Advanced Check'],
    ['theological_check', 'Advanced Check'],
    ['complete', 'Complete'],
  ])('names %s with the label the app shows (%s)', (status, label) => {
    expect(alternateNoticeMessage({ ...base, status })).toContain(
      `already in ${label}.`,
    );
  });

  it.each(['mystery', 'draft', 'not_started'])(
    'says only that the chapter moved on for status %s',
    status => {
      expect(alternateNoticeMessage({ ...base, status })).toBe(
        '5 recordings were saved as alternates, because Mark 3 had already moved on.',
      );
    },
  );
});
