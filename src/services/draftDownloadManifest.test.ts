import {
  readDraftDownloadManifest,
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
});
