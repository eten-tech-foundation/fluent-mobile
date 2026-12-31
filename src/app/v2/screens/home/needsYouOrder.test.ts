import {
  MAX_NEEDS_YOU,
  pickNeedsYou,
  type NeedsYouItem,
} from './needsYouOrder';

const item = (
  id: number,
  lastActivityAt?: string,
  othersWaiting = false,
): NeedsYouItem => ({ chapter: { id, lastActivityAt }, othersWaiting });

const ids = (items: NeedsYouItem[]) =>
  pickNeedsYou(items).map(i => i.chapter.id);

describe('pickNeedsYou', () => {
  it('puts chapters others wait on ahead of my own, each oldest first', () => {
    expect(
      ids([
        item(1, '2026-10-01T10:00:00Z'),
        item(2, '2026-10-20T10:00:00Z', true),
        item(3, '2026-09-01T10:00:00Z'),
        item(4, '2026-10-10T10:00:00Z', true),
      ]),
    ).toEqual([4, 2, 3, 1]);
  });

  it('breaks ties by id, and puts chapters with no readable date last', () => {
    const same = '2026-10-01T10:00:00Z';
    expect(
      ids([item(1), item(9, same), item(2, 'not a date'), item(5, same)]),
    ).toEqual([5, 9, 1, 2]);
  });

  it('holds back the newest past the limit, without touching the input', () => {
    const items = [5, 4, 3, 2, 1].map(n => item(n, `2026-10-0${n}T10:00:00Z`));
    expect(ids(items)).toEqual([1, 2, 3, 4]);
    expect(ids(items)).toHaveLength(MAX_NEEDS_YOU);
    expect(items.map(i => i.chapter.id)).toEqual([5, 4, 3, 2, 1]);
  });
});
