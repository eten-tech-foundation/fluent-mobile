import {
  coverageFromTake,
  isValidInclusiveCoverage,
  normalizePersistedCoverage,
  sameDraftAudioCoverage,
} from './draftAudioCoverage';

describe('draftAudioCoverage', () => {
  it('returns null for older takes without coverage keys', () => {
    expect(
      coverageFromTake({
        /* granularity absent */
      }),
    ).toBeNull();
  });

  it('returns null when granularity is set but bound keys are missing', () => {
    expect(
      coverageFromTake({
        granularity: 'verse',
        // bounds undefined; do not invent nulls
      }),
    ).toBeNull();
  });

  it('reads exact take coverage without inventing bounds', () => {
    expect(
      coverageFromTake({
        granularity: 'pericope',
        startChapter: 1,
        startVerse: 3,
        endChapter: 2,
        endVerse: 4,
      }),
    ).toEqual({
      granularity: 'pericope',
      startChapter: 1,
      startVerse: 3,
      endChapter: 2,
      endVerse: 4,
    });
  });

  it('validates inclusive coverage ordering and rejects malformed/partial/reversed bounds', () => {
    expect(
      isValidInclusiveCoverage({
        granularity: 'verse',
        startChapter: 1,
        startVerse: 3,
        endChapter: 1,
        endVerse: 3,
      }),
    ).toBe(true);
    expect(
      isValidInclusiveCoverage({
        granularity: 'pericope',
        startChapter: 1,
        startVerse: 3,
        endChapter: 2,
        endVerse: 4,
      }),
    ).toBe(true);
    expect(
      isValidInclusiveCoverage({
        granularity: 'verse',
        startChapter: null,
        startVerse: null,
        endChapter: null,
        endVerse: null,
      }),
    ).toBe(true);
    expect(
      isValidInclusiveCoverage({
        granularity: 'pericope',
        startChapter: 2,
        startVerse: 1,
        endChapter: 1,
        endVerse: 20,
      }),
    ).toBe(false);
    expect(
      isValidInclusiveCoverage({
        granularity: 'verse',
        startChapter: 1,
        startVerse: 5,
        endChapter: 1,
        endVerse: 4,
      }),
    ).toBe(false);
    expect(
      isValidInclusiveCoverage({
        granularity: 'verse',
        startChapter: 1,
        startVerse: null,
        endChapter: 1,
        endVerse: 3,
      }),
    ).toBe(false);
    expect(
      isValidInclusiveCoverage({
        granularity: 'verse',
        startChapter: 1.5,
        startVerse: 3,
        endChapter: 1,
        endVerse: 3,
      }),
    ).toBe(false);
    expect(
      isValidInclusiveCoverage({
        granularity: 'pericope',
        startChapter: 1,
        startVerse: 3.25,
        endChapter: 2,
        endVerse: 4,
      }),
    ).toBe(false);
    expect(
      isValidInclusiveCoverage({
        granularity: 'verse',
        startChapter: 0,
        startVerse: 1,
        endChapter: 1,
        endVerse: 1,
      }),
    ).toBe(false);
  });

  it('normalizes persisted manifest coverage and drops malformed/reversed values', () => {
    const valid = {
      granularity: 'pericope' as const,
      startChapter: 1,
      startVerse: 3,
      endChapter: 2,
      endVerse: 4,
    };
    expect(normalizePersistedCoverage(valid)).toEqual(valid);
    expect(normalizePersistedCoverage(undefined)).toBeNull();
    expect(normalizePersistedCoverage(null)).toBeNull();
    expect(normalizePersistedCoverage('pericope')).toBeNull();
    expect(
      normalizePersistedCoverage({ granularity: 'pericope', startChapter: 1 }),
    ).toBeNull();
    expect(
      normalizePersistedCoverage({
        granularity: 'pericope',
        startChapter: 2,
        startVerse: 1,
        endChapter: 1,
        endVerse: 4,
      }),
    ).toBeNull();
    expect(
      normalizePersistedCoverage({
        granularity: 'chapter',
        startChapter: 1,
        startVerse: 1,
        endChapter: 1,
        endVerse: 5,
      }),
    ).toBeNull();
  });

  it('compares coverage equality including null and each individual field', () => {
    const verse = {
      granularity: 'verse' as const,
      startChapter: 1,
      startVerse: 3,
      endChapter: 1,
      endVerse: 3,
    };
    const pericope = {
      granularity: 'pericope' as const,
      startChapter: 1,
      startVerse: 3,
      endChapter: 2,
      endVerse: 4,
    };
    expect(sameDraftAudioCoverage(null, null)).toBe(true);
    expect(sameDraftAudioCoverage(verse, null)).toBe(false);
    expect(sameDraftAudioCoverage(null, verse)).toBe(false);
    expect(sameDraftAudioCoverage(verse, { ...verse })).toBe(true);
    expect(
      sameDraftAudioCoverage(verse, { ...verse, granularity: 'pericope' }),
    ).toBe(false);
    expect(
      sameDraftAudioCoverage(pericope, { ...pericope, startChapter: 2 }),
    ).toBe(false);
    expect(
      sameDraftAudioCoverage(pericope, { ...pericope, startVerse: 4 }),
    ).toBe(false);
    expect(
      sameDraftAudioCoverage(pericope, { ...pericope, endChapter: 3 }),
    ).toBe(false);
    expect(sameDraftAudioCoverage(pericope, { ...pericope, endVerse: 5 })).toBe(
      false,
    );
  });
});
