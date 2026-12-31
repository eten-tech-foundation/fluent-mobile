import {
  canEnrichDraftAudioCoverage,
  coverageFromTake,
  isCompatibleDraftAudioCoverage,
  isValidInclusiveCoverage,
  needsDraftAudioCoverageEnrichment,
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

  it('reads exact take coverage without inventing bounds and rejects invalid geometry', () => {
    expect(
      coverageFromTake({
        granularity: 'verse',
        startChapter: 1,
        startVerse: 3,
        endChapter: 1,
        endVerse: 3,
      }),
    ).toEqual({
      granularity: 'verse',
      startChapter: 1,
      startVerse: 3,
      endChapter: 1,
      endVerse: 3,
    });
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
    expect(
      coverageFromTake({
        granularity: 'verse',
        startChapter: null,
        startVerse: null,
        endChapter: null,
        endVerse: null,
      }),
    ).toEqual({
      granularity: 'verse',
      startChapter: null,
      startVerse: null,
      endChapter: null,
      endVerse: null,
    });
    // Multi-verse and multi-chapter verse-only geometry rejected at boundary.
    expect(
      coverageFromTake({
        granularity: 'verse',
        startChapter: 1,
        startVerse: 3,
        endChapter: 1,
        endVerse: 4,
      }),
    ).toBeNull();
    expect(
      coverageFromTake({
        granularity: 'verse',
        startChapter: 1,
        startVerse: 3,
        endChapter: 2,
        endVerse: 3,
      }),
    ).toBeNull();
    // Reversed pericope rejected at boundary.
    expect(
      coverageFromTake({
        granularity: 'pericope',
        startChapter: 2,
        startVerse: 1,
        endChapter: 1,
        endVerse: 5,
      }),
    ).toBeNull();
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
    // Reject multi-verse and multi-chapter verse-only geometry.
    expect(
      isValidInclusiveCoverage({
        granularity: 'verse',
        startChapter: 1,
        startVerse: 3,
        endChapter: 1,
        endVerse: 4,
      }),
    ).toBe(false);
    expect(
      isValidInclusiveCoverage({
        granularity: 'verse',
        startChapter: 1,
        startVerse: 3,
        endChapter: 2,
        endVerse: 3,
      }),
    ).toBe(false);
    expect(
      isValidInclusiveCoverage({
        granularity: 'pericope',
        startChapter: null,
        startVerse: null,
        endChapter: null,
        endVerse: null,
      }),
    ).toBe(true);
  });

  it('normalizes persisted manifest coverage and drops malformed/reversed values', () => {
    const valid = {
      granularity: 'pericope' as const,
      startChapter: 1,
      startVerse: 3,
      endChapter: 2,
      endVerse: 4,
    };
    const validVerse = {
      granularity: 'verse' as const,
      startChapter: 1,
      startVerse: 3,
      endChapter: 1,
      endVerse: 3,
    };
    const allNullVerse = {
      granularity: 'verse' as const,
      startChapter: null,
      startVerse: null,
      endChapter: null,
      endVerse: null,
    };
    expect(normalizePersistedCoverage(valid)).toEqual(valid);
    expect(normalizePersistedCoverage(validVerse)).toEqual(validVerse);
    expect(normalizePersistedCoverage(allNullVerse)).toEqual(allNullVerse);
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
        granularity: 'verse',
        startChapter: 1,
        startVerse: 3,
        endChapter: 1,
        endVerse: 4,
      }),
    ).toBeNull();
    expect(
      normalizePersistedCoverage({
        granularity: 'verse',
        startChapter: 1,
        startVerse: 3,
        endChapter: 2,
        endVerse: 3,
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

  it('distinguishes all-null coverage from concrete geometry and bounds additive enrichment', () => {
    const allNullVerse = {
      granularity: 'verse' as const,
      startChapter: null,
      startVerse: null,
      endChapter: null,
      endVerse: null,
    };
    const allNullPericope = {
      granularity: 'pericope' as const,
      startChapter: null,
      startVerse: null,
      endChapter: null,
      endVerse: null,
    };
    const concreteVerse = {
      granularity: 'verse' as const,
      startChapter: 1,
      startVerse: 3,
      endChapter: 1,
      endVerse: 3,
    };
    const concretePericope = {
      granularity: 'pericope' as const,
      startChapter: 1,
      startVerse: 3,
      endChapter: 2,
      endVerse: 4,
    };

    expect(needsDraftAudioCoverageEnrichment(null)).toBe(true);
    expect(needsDraftAudioCoverageEnrichment(allNullVerse)).toBe(true);
    expect(needsDraftAudioCoverageEnrichment(allNullPericope)).toBe(true);
    expect(needsDraftAudioCoverageEnrichment(concreteVerse)).toBe(false);
    expect(needsDraftAudioCoverageEnrichment(concretePericope)).toBe(false);

    // Literal null retains existing additive behavior.
    expect(canEnrichDraftAudioCoverage(null, null)).toBe(false);
    expect(isCompatibleDraftAudioCoverage(null, null)).toBe(true);
    expect(canEnrichDraftAudioCoverage(null, allNullVerse)).toBe(true);
    expect(canEnrichDraftAudioCoverage(null, concretePericope)).toBe(true);
    expect(isCompatibleDraftAudioCoverage(null, concretePericope)).toBe(true);

    // All-null enriches only to concrete bounds with identical granularity.
    expect(canEnrichDraftAudioCoverage(allNullVerse, concreteVerse)).toBe(true);
    expect(isCompatibleDraftAudioCoverage(allNullVerse, concreteVerse)).toBe(
      true,
    );
    expect(canEnrichDraftAudioCoverage(allNullVerse, allNullVerse)).toBe(false);
    expect(isCompatibleDraftAudioCoverage(allNullVerse, allNullVerse)).toBe(
      true,
    );
    expect(canEnrichDraftAudioCoverage(allNullVerse, concretePericope)).toBe(
      false,
    );
    expect(isCompatibleDraftAudioCoverage(allNullVerse, concretePericope)).toBe(
      false,
    );
    expect(canEnrichDraftAudioCoverage(allNullVerse, allNullPericope)).toBe(
      false,
    );
    expect(isCompatibleDraftAudioCoverage(allNullVerse, allNullPericope)).toBe(
      false,
    );
    expect(canEnrichDraftAudioCoverage(allNullVerse, null)).toBe(false);
    expect(isCompatibleDraftAudioCoverage(allNullVerse, null)).toBe(false);

    // Real geometry is never overwritten or relaxed.
    expect(canEnrichDraftAudioCoverage(concreteVerse, concreteVerse)).toBe(
      false,
    );
    expect(isCompatibleDraftAudioCoverage(concreteVerse, concreteVerse)).toBe(
      true,
    );
    expect(
      isCompatibleDraftAudioCoverage(concretePericope, {
        ...concretePericope,
        endVerse: 5,
      }),
    ).toBe(false);
    expect(canEnrichDraftAudioCoverage(concreteVerse, allNullVerse)).toBe(
      false,
    );
    expect(isCompatibleDraftAudioCoverage(concreteVerse, allNullVerse)).toBe(
      false,
    );
    expect(isCompatibleDraftAudioCoverage(concreteVerse, null)).toBe(false);
  });
});
