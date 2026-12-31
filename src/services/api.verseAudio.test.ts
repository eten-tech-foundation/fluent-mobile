jest.mock('./connectivity', () => ({
  checkServerReachable: jest.fn(),
}));

import { ApiError } from '../types/api/errors';
import { FluentAPI, buildMultipartAuthHeaders } from './api';
import { AuthError } from './authError';
import { authToken } from './authToken';
import { parseApiErrorBody } from './apiError';
import {
  buildVerseAudioFormData,
  verseAudioRangeUploadPath,
  verseAudioTakeDeletePath,
  verseAudioUploadPath,
} from './verseAudioFormData';
import {
  __setMockFileBytes,
  resetFileSystemMock,
  writeAsStringAsync,
} from '../test/mocks/expo-file-system';

const successBody = {
  id: 9,
  projectUnitId: 12,
  bibleTextId: 3401,
  uploadedBy: 3,
  contentType: 'audio/mp4',
  sizeBytes: 4096,
  durationSeconds: 12.5,
  versionToken: 2,
  conflictStatus: 'clean',
  activeTakeId: 9,
  takes: [],
  verseNumber: 1,
  downloadUrl: 'https://example.test/sas',
  createdAt: '2026-07-15T00:00:00.000Z',
  updatedAt: '2026-07-15T00:00:00.000Z',
};

describe('buildMultipartAuthHeaders', () => {
  beforeEach(() => {
    authToken.set(null);
  });

  it('omits Content-Type so FormData can set the boundary', () => {
    authToken.set('tok');
    expect(buildMultipartAuthHeaders()).toEqual({
      Authorization: 'Bearer tok',
    });
    expect(buildMultipartAuthHeaders()).not.toHaveProperty('Content-Type');
  });
});

describe('verseAudioFormData helpers', () => {
  type GlobalWithFormData = typeof globalThis & {
    FormData: new () => { append: jest.Mock };
  };

  it('builds the PUT path from path params only', () => {
    expect(verseAudioUploadPath(12, 3401)).toBe('/verse-audio/12/3401');
  });

  it('builds the pericope range PUT path (#584)', () => {
    expect(verseAudioRangeUploadPath(12)).toBe('/verse-audio/12/range');
  });

  it('appends file and optional durationSeconds', async () => {
    const append = jest.fn();
    const g = globalThis as GlobalWithFormData;
    const OriginalFormData = g.FormData;
    g.FormData = jest.fn(() => ({ append })) as unknown as typeof g.FormData;

    try {
      const blob = { __blob: true } as unknown as Blob;
      await buildVerseAudioFormData({ file: blob, durationSeconds: 12.5 });
      expect(append).toHaveBeenCalledWith('file', blob);
      expect(append).toHaveBeenCalledWith('durationSeconds', '12.5');
    } finally {
      g.FormData = OriginalFormData;
    }
  });

  it('appends baseVersionToken when provided', async () => {
    const append = jest.fn();
    const g = globalThis as GlobalWithFormData;
    const OriginalFormData = g.FormData;
    g.FormData = jest.fn(() => ({ append })) as unknown as typeof g.FormData;

    try {
      const blob = { __blob: true } as unknown as Blob;
      await buildVerseAudioFormData({
        file: blob,
        baseVersionToken: 3,
      });
      expect(append).toHaveBeenCalledWith('baseVersionToken', '3');
    } finally {
      g.FormData = OriginalFormData;
    }
  });

  it('builds the per-take DELETE path (#716)', () => {
    expect(verseAudioTakeDeletePath(12, 3401, 55)).toBe(
      '/verse-audio/12/3401/takes/55',
    );
  });

  it.each([
    [true, 'true'],
    [false, 'false'],
  ])('appends activate=%s as %s (#716)', async (activate, expected) => {
    const append = jest.fn();
    const g = globalThis as GlobalWithFormData;
    const OriginalFormData = g.FormData;
    g.FormData = jest.fn(() => ({ append })) as unknown as typeof g.FormData;

    try {
      const blob = { __blob: true } as unknown as Blob;
      await buildVerseAudioFormData({ file: blob, activate });
      expect(append).toHaveBeenCalledWith('activate', expected);
    } finally {
      g.FormData = OriginalFormData;
    }
  });

  it('omits activate when not provided (#716)', async () => {
    const append = jest.fn();
    const g = globalThis as GlobalWithFormData;
    const OriginalFormData = g.FormData;
    g.FormData = jest.fn(() => ({ append })) as unknown as typeof g.FormData;

    try {
      const blob = { __blob: true } as unknown as Blob;
      await buildVerseAudioFormData({ file: blob });
      expect(append).not.toHaveBeenCalledWith('activate', expect.anything());
    } finally {
      g.FormData = OriginalFormData;
    }
  });

  it('omits baseVersionToken when not provided', async () => {
    const append = jest.fn();
    const g = globalThis as GlobalWithFormData;
    const OriginalFormData = g.FormData;
    g.FormData = jest.fn(() => ({ append })) as unknown as typeof g.FormData;

    try {
      const blob = { __blob: true } as unknown as Blob;
      await buildVerseAudioFormData({ file: blob });
      expect(append).not.toHaveBeenCalledWith(
        'baseVersionToken',
        expect.anything(),
      );
    } finally {
      g.FormData = OriginalFormData;
    }
  });

  it('appends pericope granularity, bibleTextId, and range fields (#584)', async () => {
    const append = jest.fn();
    const g = globalThis as GlobalWithFormData;
    const OriginalFormData = g.FormData;
    g.FormData = jest.fn(() => ({ append })) as unknown as typeof g.FormData;

    try {
      const blob = { __blob: true } as unknown as Blob;
      await buildVerseAudioFormData({
        file: blob,
        granularity: 'pericope',
        bibleTextId: 3401,
        startChapter: 1,
        startVerse: 1,
        endChapter: 1,
        endVerse: 8,
      });
      expect(append).toHaveBeenCalledWith('granularity', 'pericope');
      expect(append).toHaveBeenCalledWith('bibleTextId', '3401');
      expect(append).toHaveBeenCalledWith('startChapter', '1');
      expect(append).toHaveBeenCalledWith('startVerse', '1');
      expect(append).toHaveBeenCalledWith('endChapter', '1');
      expect(append).toHaveBeenCalledWith('endVerse', '8');
    } finally {
      g.FormData = OriginalFormData;
    }
  });

  it('reads uri file parts into an Expo bytes-part before append', async () => {
    resetFileSystemMock();
    const uri = 'file:///mock-document/recordings/a.m4a';
    // Expo fetch rejects raw `{ uri }` FormData parts, and RN Blob rejects
    // ArrayBufferView. Bytes outside ASCII prove no text round trip.
    const raw = Uint8Array.from([0x00, 0x68, 0x69, 0xff, 0x80]);
    __setMockFileBytes(uri, raw);

    const append = jest.fn();
    const g = globalThis as GlobalWithFormData;
    const OriginalFormData = g.FormData;
    g.FormData = jest.fn(() => ({ append })) as unknown as typeof g.FormData;

    try {
      await buildVerseAudioFormData({
        file: {
          uri,
          name: 'a.m4a',
          type: 'audio/mp4',
        },
      });
      expect(append).toHaveBeenCalledWith(
        'file',
        expect.objectContaining({
          name: 'a.m4a',
          type: 'audio/mp4',
          bytes: expect.any(Function),
        }),
        'a.m4a',
      );
      const part = append.mock.calls.find(call => call[0] === 'file')?.[1] as {
        bytes: () => Uint8Array;
      };
      expect(Array.from(part.bytes())).toEqual(Array.from(raw));
      expect(append).not.toHaveBeenCalledWith(
        'durationSeconds',
        expect.anything(),
      );
    } finally {
      g.FormData = OriginalFormData;
    }
  });
});

describe('parseApiErrorBody (verse-audio 503 shape)', () => {
  it('joins error + details from storage-unavailable bodies', () => {
    expect(
      parseApiErrorBody(
        JSON.stringify({
          error: 'Verse audio is not available',
          details: 'Audio storage is not configured',
        }),
      ),
    ).toEqual({
      message: 'Verse audio is not available: Audio storage is not configured',
      code: undefined,
    });
  });
});

describe('FluentAPI.uploadVerseAudio', () => {
  const fetchMock = jest.fn();
  const sampleFile = {
    uri: 'file:///mock-document/x.m4a',
    name: 'x.m4a',
    type: 'audio/mp4',
  };

  type GlobalWithFormData = typeof globalThis & {
    FormData: new () => { append: jest.Mock };
  };

  let OriginalFormData: GlobalWithFormData['FormData'];

  beforeEach(async () => {
    resetFileSystemMock();
    await writeAsStringAsync(sampleFile.uri, 'aGk=');

    // Jest's FormData requires real Blobs; production uses Expo bytes-parts.
    const g = globalThis as GlobalWithFormData;
    OriginalFormData = g.FormData;
    g.FormData = class MockFormData {
      append = jest.fn();
    } as unknown as GlobalWithFormData['FormData'];

    fetchMock.mockReset();
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(fetchMock as unknown as typeof fetch);
    authToken.set('session-token');
  });

  afterEach(() => {
    (globalThis as GlobalWithFormData).FormData = OriginalFormData;
    jest.restoreAllMocks();
    authToken.set(null);
  });

  it('PUTs multipart to /verse-audio/{projectUnitId}/{bibleTextId} with Bearer and no JSON Content-Type', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify(successBody),
    });

    const response = await FluentAPI.uploadVerseAudio({
      projectUnitId: 12,
      bibleTextId: 3401,
      file: sampleFile,
      durationSeconds: 12.5,
    });

    expect(response.id).toBe(9);
    expect(response.downloadUrl).toBe('https://example.test/sas');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:9999/verse-audio/12/3401');
    expect(init.method).toBe('PUT');
    expect(init.body).toEqual(
      expect.objectContaining({ append: expect.any(Function) }),
    );
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer session-token');
    expect(headers['Content-Type']).toBeUndefined();
    // The API treats a Bearer upload without this header as an older build.
    expect(headers['x-client-type']).toBe('mobileV2');
  });

  it('PUTs pericope takes to /verse-audio/{projectUnitId}/range (#584)', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify(successBody),
    });

    await FluentAPI.uploadVerseAudio({
      projectUnitId: 12,
      bibleTextId: 3401,
      file: sampleFile,
      granularity: 'pericope',
      startChapter: 1,
      startVerse: 1,
      endChapter: 1,
      endVerse: 8,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:9999/verse-audio/12/range');
    expect((init.headers as Record<string, string>)['x-client-type']).toBe(
      'mobileV2',
    );
  });

  it('throws when a 200 body is missing required fields', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify({ id: 1 }),
    });

    await expect(
      FluentAPI.uploadVerseAudio({
        projectUnitId: 1,
        bibleTextId: 2,
        file: sampleFile,
      }),
    ).rejects.toMatchObject({
      status: 500,
      message: expect.stringMatching(/Malformed verse audio response/),
    });
  });

  it('throws terminal ApiError on 400', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ message: 'Missing audio file' }),
    });

    await expect(
      FluentAPI.uploadVerseAudio({
        projectUnitId: 1,
        bibleTextId: 2,
        file: sampleFile,
      }),
    ).rejects.toMatchObject({
      status: 400,
      isTerminal: true,
      isRetryable: false,
    } as Partial<ApiError>);
  });

  it('throws terminal ApiError on 413 payload too large', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 413,
      text: async () =>
        JSON.stringify({ message: 'Audio file exceeds the 30 MB limit' }),
    });

    await expect(
      FluentAPI.uploadVerseAudio({
        projectUnitId: 1,
        bibleTextId: 2,
        file: sampleFile,
      }),
    ).rejects.toMatchObject({
      status: 413,
      isTerminal: true,
    } as Partial<ApiError>);
  });

  it('throws on 503 storage unavailable with error/details message', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      text: async () =>
        JSON.stringify({
          error: 'Verse audio is not available',
          details: 'Audio storage is not configured',
        }),
    });

    await expect(
      FluentAPI.uploadVerseAudio({
        projectUnitId: 1,
        bibleTextId: 2,
        file: sampleFile,
      }),
    ).rejects.toMatchObject({
      status: 503,
      message: 'Verse audio is not available: Audio storage is not configured',
    });
  });

  it('throws retryable ApiError on 409 compare-and-swap race', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      text: async () =>
        JSON.stringify({ message: 'Concurrent write invalidated upload' }),
    });

    await expect(
      FluentAPI.uploadVerseAudio({
        projectUnitId: 1,
        bibleTextId: 2,
        file: sampleFile,
      }),
    ).rejects.toMatchObject({
      status: 409,
      isTerminal: true,
    } as Partial<ApiError>);
  });

  it('throws retryable ApiError on 500', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ message: 'Internal server error' }),
    });

    await expect(
      FluentAPI.uploadVerseAudio({
        projectUnitId: 1,
        bibleTextId: 2,
        file: sampleFile,
      }),
    ).rejects.toMatchObject({
      status: 500,
      isRetryable: true,
    } as Partial<ApiError>);
  });

  it('throws AuthError on 401', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ message: 'Unauthorized' }),
    });

    await expect(
      FluentAPI.uploadVerseAudio({
        projectUnitId: 1,
        bibleTextId: 2,
        file: sampleFile,
      }),
    ).rejects.toBeInstanceOf(AuthError);
  });

  it('throws network ApiError (status 0) when fetch fails', async () => {
    fetchMock.mockRejectedValue(new TypeError('Network request failed'));

    await expect(
      FluentAPI.uploadVerseAudio({
        projectUnitId: 1,
        bibleTextId: 2,
        file: sampleFile,
      }),
    ).rejects.toMatchObject({
      status: 0,
      isRetryable: true,
    } as Partial<ApiError>);
  });
});

describe('FluentAPI.deleteVerseAudioTake (#716)', () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(fetchMock as unknown as typeof fetch);
    authToken.set('session-token');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    authToken.set(null);
  });

  it('DELETEs the take with the given bearer and returns the unit version token', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      text: async () =>
        JSON.stringify({
          ...successBody,
          versionToken: 4,
          activeTakeId: null,
          downloadUrl: null,
        }),
    });

    await expect(
      FluentAPI.deleteVerseAudioTake(
        { projectUnitId: 12, bibleTextId: 3401, takeId: 55 },
        'owner-token',
      ),
    ).resolves.toEqual({ versionToken: 4 });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:9999/verse-audio/12/3401/takes/55');
    expect(init.method).toBe('DELETE');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer owner-token',
    );
  });

  it('throws ApiError 404 when the take is already gone', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: 'Verse audio take not found' }),
    });

    await expect(
      FluentAPI.deleteVerseAudioTake({
        projectUnitId: 12,
        bibleTextId: 3401,
        takeId: 55,
      }),
    ).rejects.toMatchObject({ status: 404 } as Partial<ApiError>);
  });
});
