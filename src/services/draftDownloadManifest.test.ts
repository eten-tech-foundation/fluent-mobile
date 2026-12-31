import * as FileSystem from 'expo-file-system/legacy';
import {
  type DraftDownloadManifest,
  enrichConfirmedDraftDownloadManifest,
  readDraftDownloadManifest,
  settleDraftDownloadValidation,
  writeDraftDownloadManifest,
  writeDraftDownloadPurgeTombstone,
} from './draftDownloadManifest';
import {
  resetFileSystemMock,
  writeAsStringAsync,
} from '../test/mocks/expo-file-system';

describe('draftDownloadManifest identity scoping', () => {
  beforeEach(() => {
    resetFileSystemMock();
  });

  it('scopes path by userId+projectId+assignment+role and rejects mismatches', async () => {
    await writeDraftDownloadManifest({
      chapterAssignmentId: 9,
      projectId: 1,
      userId: 7,
      role: 'observer',
      projectUnitId: 12,
      bibleId: 1,
      bookId: 41,
      bookCode: 'MRK',
      chapterNumber: 1,
      units: [],
      purgeGeneration: 0,
      purged: false,
    });

    const ok = await readDraftDownloadManifest({
      projectId: 1,
      userId: 7,
      chapterAssignmentId: 9,
      role: 'observer',
    });
    expect(ok?.userId).toBe(7);

    const otherUser = await readDraftDownloadManifest({
      projectId: 1,
      userId: 99,
      chapterAssignmentId: 9,
      role: 'observer',
    });
    expect(otherUser).toBeNull();

    // Tamper file written under user 7 path with another userId body.
    await writeAsStringAsync(
      'file:///mock-document/downloads/1/draft-manifest-u7-a9-observer.json',
      JSON.stringify({
        chapterAssignmentId: 9,
        projectId: 1,
        userId: 99,
        role: 'observer',
        projectUnitId: 12,
        bibleId: 1,
        bookId: 41,
        bookCode: 'MRK',
        chapterNumber: 1,
        units: [],
        purgeGeneration: 0,
        purged: false,
      }),
    );
    const mismatched = await readDraftDownloadManifest({
      projectId: 1,
      userId: 7,
      chapterAssignmentId: 9,
      role: 'observer',
    });
    expect(mismatched).toBeNull();
  });
  it('rejects late validation and scripture writes from a superseded or purged session', async () => {
    const manifest = {
      chapterAssignmentId: 9,
      projectId: 1,
      userId: 7,
      role: 'observer' as const,
      projectUnitId: 12,
      bibleId: 1,
      bookId: 41,
      bookCode: 'MRK',
      chapterNumber: 1,
      units: [],
      purgeGeneration: 0,
      purged: false,
      audioValidationId: 'old',
      audioValidation: 'pending' as const,
    };
    await writeDraftDownloadManifest(manifest, { newSession: true });
    await writeDraftDownloadManifest(
      { ...manifest, audioValidationId: 'new' },
      { newSession: true },
    );
    await writeDraftDownloadManifest({
      ...manifest,
      audioValidation: 'confirmed',
    });
    expect(await readDraftDownloadManifest(manifest)).toMatchObject({
      audioValidationId: 'new',
      audioValidation: 'pending',
    });
    const current = (await readDraftDownloadManifest(manifest))!;
    await writeDraftDownloadManifest({
      ...current,
      audioValidation: 'confirmed',
    });
    await writeDraftDownloadManifest({
      ...current,
      sourceScriptureError: 'retry',
    });
    expect(await readDraftDownloadManifest(manifest)).toMatchObject({
      audioValidation: 'confirmed',
    });
    await writeDraftDownloadPurgeTombstone(manifest, current);
    await expect(
      writeDraftDownloadManifest(current, { newSession: true }),
    ).resolves.toBeNull();
    await writeDraftDownloadManifest({
      ...current,
      audioValidation: 'confirmed',
    });
    expect(await readDraftDownloadManifest(manifest)).toMatchObject({
      purged: true,
    });
  });

  it('reloads persisted pericope coverage, normalizes pre-#784 manifests, and drops malformed coverage', async () => {
    const identity = {
      projectId: 1,
      userId: 7,
      chapterAssignmentId: 9,
      role: 'observer' as const,
    };

    await writeDraftDownloadManifest({
      ...identity,
      projectUnitId: 12,
      bibleId: 1,
      bookId: 41,
      bookCode: 'MRK',
      chapterNumber: 1,
      units: [
        {
          bibleTextId: 3401,
          verseNumber: 3,
          conflictStatus: 'clean',
          activeTakeId: 20,
          contentHash: 'HASH_PERICOPE',
          resourceId: 'draft-audio-9-3401-t20-HASH_PERICOPE',
          coverage: {
            granularity: 'pericope',
            startChapter: 1,
            startVerse: 3,
            endChapter: 2,
            endVerse: 4,
          },
        },
      ],
      purgeGeneration: 0,
      purged: false,
    });

    const reloaded = await readDraftDownloadManifest(identity);
    expect(reloaded?.units[0]?.coverage).toEqual({
      granularity: 'pericope',
      startChapter: 1,
      startVerse: 3,
      endChapter: 2,
      endVerse: 4,
    });

    // Simulate an older pre-#784 manifest without coverage keys and a unit with reversed/partial coverage.
    await writeAsStringAsync(
      'file:///mock-document/downloads/1/draft-manifest-u7-a9-observer.json',
      JSON.stringify({
        ...identity,
        projectUnitId: 12,
        bibleId: 1,
        bookId: 41,
        bookCode: 'MRK',
        chapterNumber: 1,
        units: [
          {
            bibleTextId: 3401,
            verseNumber: 1,
            conflictStatus: 'clean',
            activeTakeId: 10,
            contentHash: 'HASH_OLD',
            resourceId: 'draft-audio-9-3401-t10-HASH_OLD',
          },
          {
            bibleTextId: 3402,
            verseNumber: 2,
            conflictStatus: 'clean',
            activeTakeId: 11,
            contentHash: 'HASH_BAD',
            resourceId: 'draft-audio-9-3402-t11-HASH_BAD',
            coverage: {
              granularity: 'pericope',
              startChapter: 3,
              startVerse: 1,
              endChapter: 2,
              endVerse: 5,
            },
          },
        ],
        purgeGeneration: 0,
        purged: false,
      }),
    );

    const legacyAndMalformed = await readDraftDownloadManifest(identity);
    expect(legacyAndMalformed?.units).toHaveLength(2);
    expect(legacyAndMalformed?.units[0]?.coverage).toBeNull();
    expect(legacyAndMalformed?.units[1]?.coverage).toBeNull();
  });

  it('preserves settled enriched units when a concurrent same-session writer updates metadata', async () => {
    const baseManifest = {
      chapterAssignmentId: 9,
      projectId: 1,
      userId: 7,
      role: 'observer' as const,
      projectUnitId: 12,
      bibleId: 1,
      bookId: 41,
      bookCode: 'MRK',
      chapterNumber: 1,
      units: [
        {
          bibleTextId: 3401,
          verseNumber: 1,
          conflictStatus: 'clean' as const,
          activeTakeId: 10,
          contentHash: 'HASH_1',
          resourceId: 'draft-audio-9-3401-t10-HASH_1',
          coverage: null,
        },
      ],
      purgeGeneration: 0,
      purged: false,
      audioValidationId: 'v1',
      audioValidation: 'pending' as const,
    };
    await writeDraftDownloadManifest(baseManifest, { newSession: true });

    const enrichedCoverage = {
      granularity: 'pericope' as const,
      startChapter: 1,
      startVerse: 1,
      endChapter: 1,
      endVerse: 4,
    };
    await writeDraftDownloadManifest({
      ...baseManifest,
      audioValidation: 'confirmed',
      units: [{ ...baseManifest.units[0], coverage: enrichedCoverage }],
    });

    // Stale reader from before confirmation writes sourceScriptureError.
    await writeDraftDownloadManifest({
      ...baseManifest,
      sourceScriptureError: 'retry',
    });

    const settled = await readDraftDownloadManifest(baseManifest);
    expect(settled?.audioValidation).toBe('confirmed');
    expect(settled?.units[0]?.coverage).toEqual(enrichedCoverage);
  });

  it('drops persisted multi-verse verse-only coverage while preserving playable audio identity', async () => {
    const identity = {
      projectId: 1,
      userId: 7,
      chapterAssignmentId: 9,
      role: 'observer' as const,
    };

    await writeAsStringAsync(
      'file:///mock-document/downloads/1/draft-manifest-u7-a9-observer.json',
      JSON.stringify({
        ...identity,
        projectUnitId: 12,
        bibleId: 1,
        bookId: 41,
        bookCode: 'MRK',
        chapterNumber: 1,
        units: [
          {
            bibleTextId: 3401,
            verseNumber: 3,
            conflictStatus: 'clean',
            activeTakeId: 10,
            contentHash: 'HASH_BAD_VERSE',
            resourceId: 'draft-audio-9-3401-t10-HASH_BAD_VERSE',
            coverage: {
              granularity: 'verse',
              startChapter: 1,
              startVerse: 3,
              endChapter: 1,
              endVerse: 5,
            },
          },
          {
            bibleTextId: 3402,
            verseNumber: 4,
            conflictStatus: 'conflict',
            activeTakeId: 11,
            contentHash: 'HASH_BAD_CHAPTER_VERSE',
            resourceId: 'draft-audio-9-3402-t11-HASH_BAD_CHAPTER_VERSE',
            coverage: {
              granularity: 'verse',
              startChapter: 1,
              startVerse: 4,
              endChapter: 2,
              endVerse: 4,
            },
          },
        ],
        purgeGeneration: 0,
        purged: false,
      }),
    );

    const reloaded = await readDraftDownloadManifest(identity);
    expect(reloaded?.units).toEqual([
      expect.objectContaining({
        bibleTextId: 3401,
        activeTakeId: 10,
        contentHash: 'HASH_BAD_VERSE',
        resourceId: 'draft-audio-9-3401-t10-HASH_BAD_VERSE',
        coverage: null,
      }),
      expect.objectContaining({
        bibleTextId: 3402,
        activeTakeId: 11,
        contentHash: 'HASH_BAD_CHAPTER_VERSE',
        resourceId: 'draft-audio-9-3402-t11-HASH_BAD_CHAPTER_VERSE',
        conflictStatus: 'conflict',
        coverage: null,
      }),
    ]);
  });

  it('allows one explicit bounded enrichment on a confirmed manifest and preserves concurrent metadata', async () => {
    const confirmedManifest = {
      chapterAssignmentId: 9,
      projectId: 1,
      userId: 7,
      role: 'observer' as const,
      projectUnitId: 12,
      bibleId: 1,
      bookId: 41,
      bookCode: 'MRK',
      chapterNumber: 1,
      units: [
        {
          bibleTextId: 3401,
          verseNumber: 3,
          conflictStatus: 'clean' as const,
          activeTakeId: 10,
          contentHash: 'HASH_1',
          resourceId: 'draft-audio-9-3401-t10-HASH_1',
          coverage: null,
        },
      ],
      purgeGeneration: 0,
      purged: false,
      audioValidationId: 'v1',
      audioValidation: 'confirmed' as const,
    };
    await writeDraftDownloadManifest(confirmedManifest, { newSession: true });

    const crossChapterPericope = {
      granularity: 'pericope' as const,
      startChapter: 1,
      startVerse: 3,
      endChapter: 2,
      endVerse: 4,
    };

    // Ordinary writer cannot smuggle coverage enrichment onto a confirmed manifest.
    await writeDraftDownloadManifest({
      ...confirmedManifest,
      coverageEnrichmentChecked: true,
      units: [
        { ...confirmedManifest.units[0], coverage: crossChapterPericope },
      ],
    });
    const afterSmuggleAttempt = await readDraftDownloadManifest(
      confirmedManifest,
    );
    expect(afterSmuggleAttempt?.coverageEnrichmentChecked).toBeUndefined();
    expect(afterSmuggleAttempt?.units[0]?.coverage).toBeNull();

    // Concurrent scripture failure written after enrichment read `confirmedManifest`.
    await writeDraftDownloadManifest({
      ...confirmedManifest,
      sourceScriptureError: 'retry',
    });

    // Explicit enrichment starts from the latest current manifest and preserves
    // concurrent fields such as sourceScriptureError.
    const enrichedPath = await enrichConfirmedDraftDownloadManifest(
      confirmedManifest,
      [{ ...confirmedManifest.units[0], coverage: crossChapterPericope }],
    );
    expect(enrichedPath).not.toBeNull();

    const afterEnrich = await readDraftDownloadManifest(confirmedManifest);
    expect(afterEnrich?.audioValidation).toBe('confirmed');
    expect(afterEnrich?.coverageEnrichmentChecked).toBe(true);
    expect(afterEnrich?.sourceScriptureError).toBe('retry');
    expect(afterEnrich?.units[0]?.coverage).toEqual(crossChapterPericope);

    // Stale general writer from before enrichment must not erase marker or coverage,
    // while still applying its own scripture metadata update.
    await writeDraftDownloadManifest({
      ...confirmedManifest,
      sourceScriptureError: 'retry-again',
    });

    // Late duplicate enrichment must be ignored and must not overwrite any fields.
    const duplicatePath = await enrichConfirmedDraftDownloadManifest(
      confirmedManifest,
      [
        {
          ...confirmedManifest.units[0],
          coverage: {
            granularity: 'verse',
            startChapter: 1,
            startVerse: 3,
            endChapter: 1,
            endVerse: 3,
          },
        },
      ],
    );
    expect(duplicatePath).toBeNull();

    const settled = await readDraftDownloadManifest(confirmedManifest);
    expect(settled?.audioValidation).toBe('confirmed');
    expect(settled?.coverageEnrichmentChecked).toBe(true);
    expect(settled?.sourceScriptureError).toBe('retry-again');
    expect(settled?.units[0]?.coverage).toEqual(crossChapterPericope);
  });

  it('preserves concurrent scripture clears during confirmed enrichment and allows bounded no-data check', async () => {
    const confirmedWithError = {
      chapterAssignmentId: 9,
      projectId: 1,
      userId: 7,
      role: 'observer' as const,
      projectUnitId: 12,
      bibleId: 1,
      bookId: 41,
      bookCode: 'MRK',
      chapterNumber: 1,
      units: [
        {
          bibleTextId: 3401,
          verseNumber: 3,
          conflictStatus: 'clean' as const,
          activeTakeId: 10,
          contentHash: 'HASH_1',
          resourceId: 'draft-audio-9-3401-t10-HASH_1',
          coverage: null,
        },
      ],
      purgeGeneration: 0,
      purged: false,
      audioValidationId: 'v1',
      audioValidation: 'confirmed' as const,
      sourceScriptureError: 'stale-error',
    };
    await writeDraftDownloadManifest(confirmedWithError, { newSession: true });

    // Concurrent scripture watcher clears sourceScriptureError while enrichment is in flight.
    await writeDraftDownloadManifest({
      ...confirmedWithError,
      sourceScriptureError: undefined,
    });

    // Server returned mismatched/unknown metadata for the same valid bytes/identity:
    // consumes the one bounded attempt without discarding audio or reinstating old error.
    const checkedPath = await enrichConfirmedDraftDownloadManifest(
      confirmedWithError,
      null,
    );
    expect(checkedPath).not.toBeNull();

    const settled = await readDraftDownloadManifest(confirmedWithError);
    expect(settled?.audioValidation).toBe('confirmed');
    expect(settled?.coverageEnrichmentChecked).toBe(true);
    expect(settled?.sourceScriptureError).toBeUndefined();
    expect(settled?.units).toEqual(confirmedWithError.units);
  });

  it('rejects confirmed enrichment on mismatched or replaced immutable identity including missing old validation IDs', async () => {
    const legacyConfirmed = {
      chapterAssignmentId: 9,
      projectId: 1,
      userId: 7,
      role: 'observer' as const,
      projectUnitId: 12,
      bibleId: 1,
      bookId: 41,
      bookCode: 'MRK',
      chapterNumber: 1,
      units: [
        {
          bibleTextId: 3401,
          verseNumber: 3,
          conflictStatus: 'clean' as const,
          activeTakeId: 10,
          contentHash: 'HASH_OLD',
          resourceId: 'draft-audio-9-3401-t10-HASH_OLD',
          coverage: null,
        },
      ],
      purgeGeneration: 0,
      purged: false,
      audioValidation: 'confirmed' as const,
    };
    await writeDraftDownloadManifest(legacyConfirmed, { newSession: true });

    // Reject incoming units with mismatched immutable unit identity before recording check.
    const mismatchedUnitsResult = await enrichConfirmedDraftDownloadManifest(
      legacyConfirmed,
      [
        {
          ...legacyConfirmed.units[0],
          activeTakeId: 99,
          coverage: {
            granularity: 'verse',
            startChapter: 1,
            startVerse: 3,
            endChapter: 1,
            endVerse: 3,
          },
        },
      ],
    );
    expect(mismatchedUnitsResult).toBeNull();
    expect(
      (await readDraftDownloadManifest(legacyConfirmed))
        ?.coverageEnrichmentChecked,
    ).toBeUndefined();

    // Replace manifest with another legacy manifest (still missing audioValidationId)
    // that has a different contentHash.
    await writeDraftDownloadManifest(
      {
        ...legacyConfirmed,
        units: [
          {
            ...legacyConfirmed.units[0],
            contentHash: 'HASH_NEW',
            resourceId: 'draft-audio-9-3401-t10-HASH_NEW',
          },
        ],
      },
      { newSession: true },
    );
    expect(
      await enrichConfirmedDraftDownloadManifest(legacyConfirmed, null),
    ).toBeNull();
    expect(
      (await readDraftDownloadManifest(legacyConfirmed))
        ?.coverageEnrichmentChecked,
    ).toBeUndefined();

    // Replace manifest with a newer session that has an audioValidationId.
    await writeDraftDownloadManifest(
      {
        ...legacyConfirmed,
        audioValidationId: 'v2',
      },
      { newSession: true },
    );
    expect(
      await enrichConfirmedDraftDownloadManifest(legacyConfirmed, null),
    ).toBeNull();
    const current = await readDraftDownloadManifest(legacyConfirmed);
    expect(current?.audioValidationId).toBe('v2');
    expect(current?.coverageEnrichmentChecked).toBeUndefined();
  });

  it('settles pending validation from latest current manifest without reinstating stale scripture state', async () => {
    const pendingWithError = {
      chapterAssignmentId: 9,
      projectId: 1,
      userId: 7,
      role: 'observer' as const,
      projectUnitId: 12,
      bibleId: 1,
      bookId: 41,
      bookCode: 'MRK',
      chapterNumber: 1,
      units: [
        {
          bibleTextId: 3401,
          verseNumber: 1,
          conflictStatus: 'clean' as const,
          activeTakeId: 10,
          contentHash: 'HASH_1',
          resourceId: 'draft-audio-9-3401-t10-HASH_1',
          coverage: null,
        },
      ],
      purgeGeneration: 0,
      purged: false,
      audioValidationId: 'v1',
      audioValidation: 'pending' as const,
      sourceScriptureError: 'old-scripture-error',
    };
    await writeDraftDownloadManifest(pendingWithError, { newSession: true });

    // Scripture watcher clears sourceScriptureError while validation is in flight.
    await writeDraftDownloadManifest({
      ...pendingWithError,
      sourceScriptureError: undefined,
    });

    const enrichedCoverage = {
      granularity: 'pericope' as const,
      startChapter: 1,
      startVerse: 1,
      endChapter: 1,
      endVerse: 4,
    };
    const settledPath = await settleDraftDownloadValidation(pendingWithError, {
      status: 'confirmed',
      units: [{ ...pendingWithError.units[0], coverage: enrichedCoverage }],
    });
    expect(settledPath).not.toBeNull();

    const settled = await readDraftDownloadManifest(pendingWithError);
    expect(settled?.audioValidation).toBe('confirmed');
    expect(settled?.coverageEnrichmentChecked).toBe(true);
    expect(settled?.sourceScriptureError).toBeUndefined();
    expect(settled?.units[0]?.coverage).toEqual(enrichedCoverage);

    // Late duplicate validation settlement must not overwrite any fields.
    await writeDraftDownloadManifest({
      ...settled!,
      sourceScriptureError: 'new-error',
    });
    expect(
      await settleDraftDownloadValidation(pendingWithError, {
        status: 'stale',
      }),
    ).toBeNull();
    const afterLateDuplicate = await readDraftDownloadManifest(
      pendingWithError,
    );
    expect(afterLateDuplicate?.audioValidation).toBe('confirmed');
    expect(afterLateDuplicate?.sourceScriptureError).toBe('new-error');
    expect(afterLateDuplicate?.units[0]?.coverage).toEqual(enrichedCoverage);
  });

  const makeGuardedManifest = (
    audioValidation: 'pending' | 'confirmed',
  ): DraftDownloadManifest => ({
    chapterAssignmentId: 9,
    projectId: 1,
    userId: 7,
    role: 'observer',
    projectUnitId: 12,
    bibleId: 1,
    bookId: 41,
    bookCode: 'MRK',
    chapterNumber: 1,
    units: [
      {
        bibleTextId: 3401,
        verseNumber: 1,
        conflictStatus: 'clean',
        activeTakeId: 10,
        contentHash: 'HASH_1',
        resourceId: 'draft-audio-9-3401-t10-HASH_1',
        coverage: null,
      },
    ],
    purgeGeneration: 0,
    purged: false,
    audioValidationId: 'v1',
    audioValidation,
  });

  const guardedWriters = [
    {
      name: 'enrichConfirmedDraftDownloadManifest',
      audioValidation: 'confirmed' as const,
      run: (
        manifest: DraftDownloadManifest,
        options?: { shouldWrite?: () => boolean },
      ) =>
        enrichConfirmedDraftDownloadManifest(
          manifest,
          [
            {
              ...manifest.units[0],
              coverage: {
                granularity: 'pericope',
                startChapter: 1,
                startVerse: 1,
                endChapter: 1,
                endVerse: 4,
              },
            },
          ],
          options,
        ),
    },
    {
      name: 'settleDraftDownloadValidation',
      audioValidation: 'pending' as const,
      run: (
        manifest: DraftDownloadManifest,
        options?: { shouldWrite?: () => boolean },
      ) =>
        settleDraftDownloadValidation(
          manifest,
          {
            status: 'confirmed',
            units: [
              {
                ...manifest.units[0],
                coverage: {
                  granularity: 'pericope',
                  startChapter: 1,
                  startVerse: 1,
                  endChapter: 1,
                  endVerse: 4,
                },
              },
            ],
          },
          options,
        ),
    },
  ];

  it.each(guardedWriters)(
    '$name returns null and preserves on-disk state without writing when shouldWrite is false',
    async ({ audioValidation, run }) => {
      const manifest = makeGuardedManifest(audioValidation);
      await writeDraftDownloadManifest(manifest, { newSession: true });
      const before = await readDraftDownloadManifest(manifest);

      const writeSpy = jest.spyOn(FileSystem, 'writeAsStringAsync');
      try {
        await expect(
          run(manifest, { shouldWrite: () => false }),
        ).resolves.toBeNull();
        expect(writeSpy).not.toHaveBeenCalled();
      } finally {
        writeSpy.mockRestore();
      }

      expect(await readDraftDownloadManifest(manifest)).toEqual(before);
    },
  );

  it.each(guardedWriters)(
    '$name returns null and preserves purge tombstone without writing when current manifest is purged',
    async ({ audioValidation, run }) => {
      const manifest = makeGuardedManifest(audioValidation);
      await writeDraftDownloadManifest(manifest, { newSession: true });
      await writeDraftDownloadPurgeTombstone(manifest, manifest);
      const tombstone = await readDraftDownloadManifest(manifest);
      expect(tombstone).toMatchObject({
        purged: true,
        purgeGeneration: 1,
        units: [],
      });

      const writeSpy = jest.spyOn(FileSystem, 'writeAsStringAsync');
      try {
        await expect(run(manifest)).resolves.toBeNull();
        expect(writeSpy).not.toHaveBeenCalled();
      } finally {
        writeSpy.mockRestore();
      }

      expect(await readDraftDownloadManifest(manifest)).toEqual(tombstone);
    },
  );

  it('enriches all-null pre-hydration coverage for identical granularity without interchanging granularity or overwriting real bounds', async () => {
    const allNullVerse = {
      granularity: 'verse' as const,
      startChapter: null,
      startVerse: null,
      endChapter: null,
      endVerse: null,
    };
    const hydratedVerse = {
      granularity: 'verse' as const,
      startChapter: 1,
      startVerse: 1,
      endChapter: 1,
      endVerse: 1,
    };
    const concretePericope = {
      granularity: 'pericope' as const,
      startChapter: 1,
      startVerse: 1,
      endChapter: 1,
      endVerse: 4,
    };

    const pendingPreHydration: DraftDownloadManifest = {
      ...makeGuardedManifest('pending'),
      units: [
        {
          ...makeGuardedManifest('pending').units[0],
          coverage: allNullVerse,
        },
      ],
    };
    await writeDraftDownloadManifest(pendingPreHydration, { newSession: true });
    await expect(
      settleDraftDownloadValidation(pendingPreHydration, {
        status: 'confirmed',
        units: [{ ...pendingPreHydration.units[0], coverage: hydratedVerse }],
      }),
    ).resolves.not.toBeNull();
    expect(
      (await readDraftDownloadManifest(pendingPreHydration))?.units[0]
        ?.coverage,
    ).toEqual(hydratedVerse);

    const confirmedPreHydration: DraftDownloadManifest = {
      ...makeGuardedManifest('confirmed'),
      audioValidationId: 'v2',
      units: [
        {
          ...makeGuardedManifest('confirmed').units[0],
          coverage: allNullVerse,
        },
      ],
    };
    await writeDraftDownloadManifest(confirmedPreHydration, {
      newSession: true,
    });
    // Different-granularity incoming unit must not overwrite all-null verse.
    await expect(
      enrichConfirmedDraftDownloadManifest(confirmedPreHydration, [
        { ...confirmedPreHydration.units[0], coverage: concretePericope },
      ]),
    ).resolves.not.toBeNull();
    const afterMismatch = await readDraftDownloadManifest(
      confirmedPreHydration,
    );
    expect(afterMismatch?.coverageEnrichmentChecked).toBe(true);
    expect(afterMismatch?.units[0]?.coverage).toEqual(allNullVerse);
  });
});
