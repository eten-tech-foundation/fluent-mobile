import { isTakeReadOnly, takeStage } from './takeStage';

describe('takeStage', () => {
  it.each([
    ['', 'draft'],
    ['not_started', 'draft'],
    ['draft', 'draft'],
    [' Peer_Check ', 'peer_check'],
    [null, null],
    [undefined, null],
  ])('reads %p as %p', (status, stage) => {
    expect(takeStage(status)).toBe(stage);
  });
});

describe('isTakeReadOnly (#887)', () => {
  it.each([
    // [recorded under, chapter now, read-only]
    ['draft', 'draft', false],
    ['not_started', 'draft', false],
    ['draft', 'not_started', false],
    ['draft', 'peer_check', true],
    ['peer_check', 'peer_check', false],
    ['peer_check', 'community_review', true],
    ['consultant_check', 'complete', true],
    // A take whose stage was never stored.
    [null, 'draft', false],
    [null, 'not_started', false],
    [null, 'peer_check', true],
    // The chapter's status isn't known here; the delete itself still checks.
    ['draft', undefined, false],
  ])('recorded under %p, chapter at %p: %p', (recorded, current, readOnly) => {
    expect(isTakeReadOnly(recorded, current)).toBe(readOnly);
  });
});
