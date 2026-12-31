import {
  verseAudioBlobKey,
  type VerseAudioResponse,
} from '../types/api/verseAudio';
import { ApiError } from '../types/api/errors';
import {
  blobKeyFromVerseAudioResponse,
  filterChapterVerseAudioListItems,
  outcomeFromVerseAudioFailure,
  outcomeFromVerseAudioSuccess,
  parseVerseAudioResponse,
  takeIdFromVerseAudioResponse,
  versionTokenFromVerseAudioBody,
} from './verseAudioContract';
import { resolveActiveTakeDownload } from './draftAudioActiveTake';

const validTake = {
  id: 10,
  uploadedBy: 3,
  contentType: 'audio/mp4',
  sizeBytes: 2048,
  durationSeconds: 12.5,
  contentHash: 'abc123',
  downloadUrl: 'https://example.test/take',
  createdAt: '2026-07-15T00:00:00.000Z',
  updatedAt: '2026-07-15T00:00:00.000Z',
};

const validResponse: VerseAudioResponse = {
  id: 9,
  projectUnitId: 12,
  bibleTextId: 3401,
  uploadedBy: 3,
  contentType: 'audio/mp4',
  sizeBytes: 4096,
  durationSeconds: 12.5,
  versionToken: 2,
  conflictStatus: 'clean',
  activeTakeId: 10,
  takes: [validTake],
  verseNumber: 1,
  downloadUrl: 'https://example.test/sas',
  createdAt: '2026-07-15T00:00:00.000Z',
  updatedAt: '2026-07-15T00:00:00.000Z',
};

describe('verseAudioContract', () => {
  it('maps success to blob_key matching server audioBlobName', () => {
    expect(verseAudioBlobKey(12, 3401)).toBe('unit-12/text-3401');
    expect(blobKeyFromVerseAudioResponse(validResponse)).toBe(
      'unit-12/text-3401',
    );
    expect(outcomeFromVerseAudioSuccess(validResponse)).toEqual({
      kind: 'uploaded',
      blobKey: 'unit-12/text-3401',
      recordingId: 9,
    });
  });

  it('treats 4xx as terminal failed', () => {
    expect(
      outcomeFromVerseAudioFailure(new ApiError(400, 'Missing audio file')),
    ).toEqual({
      kind: 'failed',
      message: 'Missing audio file',
      retryable: false,
    });
    expect(
      outcomeFromVerseAudioFailure(
        new ApiError(413, 'Audio file exceeds the 30 MB limit'),
      ),
    ).toMatchObject({ kind: 'failed', retryable: false });
  });

  it('treats 409 compare-and-swap race as retryable', () => {
    expect(
      outcomeFromVerseAudioFailure(
        new ApiError(409, 'Concurrent write invalidated upload'),
      ),
    ).toEqual({
      kind: 'retryable',
      message: 'Concurrent write invalidated upload',
      retryable: true,
    });
  });

  it('extracts currentVersionToken from 409 response body', () => {
    const error = new ApiError(
      409,
      'Verse audio changed concurrently',
      undefined,
      { currentVersionToken: 7 },
    );

    const outcome = outcomeFromVerseAudioFailure(error);

    expect(outcome).toEqual({
      kind: 'retryable',
      message: 'Verse audio changed concurrently',
      retryable: true,
      currentVersionToken: 7,
    });
  });

  it('handles 409 without currentVersionToken gracefully', () => {
    const error = new ApiError(409, 'Conflict', undefined, {});

    const outcome = outcomeFromVerseAudioFailure(error);

    expect(outcome).toEqual({
      kind: 'retryable',
      message: 'Conflict',
      retryable: true,
      currentVersionToken: undefined,
    });
  });

  it('handles 409 with non-number currentVersionToken', () => {
    const error = new ApiError(409, 'Conflict', undefined, {
      currentVersionToken: 'invalid',
    });

    const outcome = outcomeFromVerseAudioFailure(error);

    expect(outcome).toEqual({
      kind: 'retryable',
      message: 'Conflict',
      retryable: true,
      currentVersionToken: undefined,
    });
  });

  it('treats 503 storage-unavailable as terminal failed (no retry loop)', () => {
    expect(
      outcomeFromVerseAudioFailure(
        new ApiError(
          503,
          'Verse audio is not available: Audio storage is not configured',
        ),
      ),
    ).toEqual({
      kind: 'failed',
      message: 'Verse audio is not available: Audio storage is not configured',
      retryable: false,
    });
  });

  it('treats other 5xx and network as retryable', () => {
    expect(
      outcomeFromVerseAudioFailure(new ApiError(500, 'Internal server error')),
    ).toEqual({
      kind: 'retryable',
      message: 'Internal server error',
      retryable: true,
    });
    expect(
      outcomeFromVerseAudioFailure(new ApiError(0, 'Network request failed')),
    ).toMatchObject({ kind: 'retryable', retryable: true });
  });

  it('parses a valid verse audio payload', () => {
    expect(parseVerseAudioResponse(validResponse)).toEqual(validResponse);
  });

  it('parses conflictStatus conflict', () => {
    expect(
      parseVerseAudioResponse({
        ...validResponse,
        conflictStatus: 'conflict',
        activeTakeId: null,
      }).conflictStatus,
    ).toBe('conflict');
  });

  it('rejects malformed success bodies', () => {
    expect(() => parseVerseAudioResponse(null)).toThrow(ApiError);
    expect(() => parseVerseAudioResponse({})).toThrow(/missing id/);
    expect(() =>
      parseVerseAudioResponse({
        ...validResponse,
        downloadUrl: '',
      }),
    ).toThrow(/downloadUrl/);
    expect(() =>
      parseVerseAudioResponse({
        ...validResponse,
        contentType: 1,
      }),
    ).toThrow(/contentType/);
    expect(() =>
      parseVerseAudioResponse({
        ...validResponse,
        versionToken: undefined,
      }),
    ).toThrow(/versionToken/);
    expect(() =>
      parseVerseAudioResponse({
        ...validResponse,
        conflictStatus: 'unknown',
      }),
    ).toThrow(/conflictStatus/);
  });

  it('accepts a null unit downloadUrl when no take is active (#864)', () => {
    expect(
      parseVerseAudioResponse({
        ...validResponse,
        downloadUrl: null,
        activeTakeId: null,
        takeId: 11,
      }).downloadUrl,
    ).toBeNull();
  });

  it('allows null durationSeconds', () => {
    expect(
      parseVerseAudioResponse({ ...validResponse, durationSeconds: null })
        .durationSeconds,
    ).toBeNull();
  });

  it('parses takeId when present and rejects a non-numeric takeId (#716)', () => {
    expect(
      parseVerseAudioResponse({ ...validResponse, takeId: 11 }).takeId,
    ).toBe(11);
    expect(parseVerseAudioResponse(validResponse)).not.toHaveProperty('takeId');
    expect(() =>
      parseVerseAudioResponse({ ...validResponse, takeId: 'x' }),
    ).toThrow(/takeId/);
  });

  it('resolves the server take id from takeId, else activeTakeId only when activated (#716)', () => {
    expect(
      takeIdFromVerseAudioResponse({ ...validResponse, takeId: 11 }, false),
    ).toBe(11);
    expect(takeIdFromVerseAudioResponse(validResponse, true)).toBe(10);
    expect(takeIdFromVerseAudioResponse(validResponse, false)).toBeNull();
  });

  it('reads the unit version token from a take delete body (#716)', () => {
    expect(
      versionTokenFromVerseAudioBody({
        ...validResponse,
        versionToken: 5,
        downloadUrl: null,
        activeTakeId: null,
      }),
    ).toEqual({ versionToken: 5 });
    expect(versionTokenFromVerseAudioBody(null)).toEqual({
      versionToken: null,
    });
    expect(versionTokenFromVerseAudioBody({ versionToken: 'x' })).toEqual({
      versionToken: null,
    });
  });

  it('parses nullable top-level downloadUrl without dropping takes (#784)', () => {
    const parsed = parseVerseAudioResponse({
      ...validResponse,
      activeTakeId: null,
      downloadUrl: null,
    });
    expect(parsed.downloadUrl).toBeNull();
    expect(parsed.takes).toHaveLength(1);
    expect(parsed.takes[0]?.downloadUrl).toBe('https://example.test/take');
  });

  it('omits coverage when only a subset of coverage keys is present (upload-safe)', () => {
    const parsed = parseVerseAudioResponse({
      ...validResponse,
      granularity: 'verse',
      takes: [validTake],
    });
    expect(parsed.granularity).toBeUndefined();
    expect(parsed.takes[0]?.granularity).toBeUndefined();
  });

  it('rejects a full coverage set with invalid granularity or non-positive/fractional bounds', () => {
    expect(() =>
      parseVerseAudioResponse({
        ...validResponse,
        granularity: 'chapter',
        startChapter: 1,
        startVerse: 1,
        endChapter: 1,
        endVerse: 1,
      }),
    ).toThrow(/invalid granularity/);
    expect(() =>
      parseVerseAudioResponse({
        ...validResponse,
        granularity: 'verse',
        startChapter: 1.5,
        startVerse: 1,
        endChapter: 1,
        endVerse: 1,
      }),
    ).toThrow(/invalid startChapter/);
    expect(() =>
      parseVerseAudioResponse({
        ...validResponse,
        granularity: 'verse',
        startChapter: 1,
        startVerse: 1,
        endChapter: 1,
        endVerse: 1,
        takes: [
          {
            ...validTake,
            granularity: 'verse',
            startChapter: 1,
            startVerse: 2.25,
            endChapter: 1,
            endVerse: 2,
          },
        ],
      }),
    ).toThrow(/take invalid startVerse/);
    expect(() =>
      parseVerseAudioResponse({
        ...validResponse,
        granularity: 'verse',
        startChapter: 0,
        startVerse: 1,
        endChapter: 1,
        endVerse: 1,
      }),
    ).toThrow(/invalid startChapter/);
  });

  it('parses all-null coverage bounds as unavailable and passes resolveActiveTakeDownload', () => {
    const parsed = parseVerseAudioResponse({
      ...validResponse,
      granularity: 'verse',
      startChapter: null,
      startVerse: null,
      endChapter: null,
      endVerse: null,
      takes: [
        {
          ...validTake,
          granularity: 'verse',
          startChapter: null,
          startVerse: null,
          endChapter: null,
          endVerse: null,
        },
      ],
    });
    expect(parsed).toMatchObject({
      granularity: 'verse',
      startChapter: null,
      startVerse: null,
      endChapter: null,
      endVerse: null,
    });
    const resolved = resolveActiveTakeDownload(parsed);
    expect(resolved.coverage).toEqual({
      granularity: 'verse',
      startChapter: null,
      startVerse: null,
      endChapter: null,
      endVerse: null,
    });
  });

  it('falls back to matched active take startChapter when recording coverage is absent or null', () => {
    const omittedTopLevel = parseVerseAudioResponse({
      ...validResponse,
      id: 101,
      granularity: 'pericope',
      takes: [
        {
          ...validTake,
          id: 10,
          granularity: 'pericope',
          startChapter: 1,
          startVerse: 3,
          endChapter: 2,
          endVerse: 4,
        },
      ],
    });
    const nullTopLevel = parseVerseAudioResponse({
      ...validResponse,
      id: 102,
      granularity: 'pericope',
      startChapter: null,
      startVerse: null,
      endChapter: null,
      endVerse: null,
      takes: [
        {
          ...validTake,
          id: 10,
          granularity: 'pericope',
          startChapter: 1,
          startVerse: 3,
          endChapter: 2,
          endVerse: 4,
        },
      ],
    });
    // Inactive take has startChapter: 1, but matched active take has no coverage.
    const inactiveOnly = parseVerseAudioResponse({
      ...validResponse,
      id: 103,
      activeTakeId: 10,
      takes: [
        { ...validTake, id: 10 },
        {
          ...validTake,
          id: 11,
          granularity: 'pericope',
          startChapter: 1,
          startVerse: 1,
          endChapter: 2,
          endVerse: 3,
        },
      ],
    });

    expect(
      filterChapterVerseAudioListItems(
        [omittedTopLevel, nullTopLevel, inactiveOnly],
        2,
      ).map(item => item.id),
    ).toEqual([103]);
    expect(
      filterChapterVerseAudioListItems(
        [omittedTopLevel, omittedTopLevel, nullTopLevel],
        1,
      ).map(item => item.id),
    ).toEqual([101, 102]);
  });
});
