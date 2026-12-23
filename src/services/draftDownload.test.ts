const mockEnqueue = jest.fn();
const mockGetByPrefix = jest.fn();
const mockRequeue = jest.fn();
const mockDeleteItem = jest.fn();
const mockGetChapterVerseAudio = jest.fn();
const mockGetTranslatedVerses = jest.fn();
const mockGetBibleTexts = jest.fn();
const mockWorkerStart = jest.fn();
const mockWorkerResume = jest.fn();
const mockWorkerEnqueueAdditional = jest.fn();
const mockWorkerDropItems = jest.fn();
const mockWorkerGetState = jest.fn(() => 'idle');
const mockWriteManifest = jest.fn();
const mockEnrichManifest = jest.fn();
const mockSettleValidation = jest.fn();
const mockWriteTombstone = jest.fn();
const mockReadManifest = jest.fn();
const mockTransportSnapshot = jest.fn();
const mockFileExists = jest.fn(async (_path: string) => true);
const mockDeleteFile = jest.fn();
const mockGetActiveUserId = jest.fn(() => '7');
const mockGetCredentials = jest.fn(async (_userId: string) => ({
  token: 'session-tok-7',
}));

jest.mock('../db/downloadQueueRepository', () => ({
  enqueueDownloadItems: (...args: unknown[]) => mockEnqueue(...args),
  getDownloadQueueItemsByResourcePrefix: (...args: unknown[]) =>
    mockGetByPrefix(...args),
  requeueDownloadItems: (...args: unknown[]) => mockRequeue(...args),
  deleteDownloadItem: (...args: unknown[]) => mockDeleteItem(...args),
  markDownloadItemCancelled: jest.fn(),
}));

jest.mock('./api', () => ({
  FluentAPI: {
    getChapterVerseAudio: (...args: unknown[]) =>
      mockGetChapterVerseAudio(...args),
    getTranslatedVerses: (...args: unknown[]) =>
      mockGetTranslatedVerses(...args),
    getBibleTexts: (...args: unknown[]) => mockGetBibleTexts(...args),
  },
}));

jest.mock('./downloadQueueWorkerSingleton', () => ({
  getSharedDownloadQueueWorker: () => ({
    start: (...args: unknown[]) => mockWorkerStart(...args),
    resume: (...args: unknown[]) => mockWorkerResume(...args),
    enqueueAdditional: (...args: unknown[]) =>
      mockWorkerEnqueueAdditional(...args),
    dropItems: (...args: unknown[]) => mockWorkerDropItems(...args),
    getState: () => mockWorkerGetState(),
  }),
}));

jest.mock('./draftDownloadManifest', () => ({
  runDraftDownloadPublication: jest.requireActual('./draftDownloadManifest')
    .runDraftDownloadPublication,
  writeDraftDownloadManifest: (...args: unknown[]) =>
    mockWriteManifest(...args),
  enrichConfirmedDraftDownloadManifest: (...args: unknown[]) =>
    mockEnrichManifest(...args),
  settleDraftDownloadValidation: (...args: unknown[]) =>
    mockSettleValidation(...args),
  readDraftDownloadManifest: (...args: unknown[]) => mockReadManifest(...args),
  deleteDraftDownloadManifest: jest.fn(),
  writeDraftDownloadPurgeTombstone: (...args: unknown[]) =>
    mockWriteTombstone(...args),
}));

jest.mock('./downloadStorage', () => ({
  fileExists: (path: string) => mockFileExists(path),
  deleteDownloadResourceFile: (...args: unknown[]) => mockDeleteFile(...args),
}));

jest.mock('./connectivity', () => ({
  getTransferTransportSnapshot: (...args: unknown[]) =>
    mockTransportSnapshot(...args),
}));

jest.mock('./userPreferences', () => ({
  getUploadOverCellular: () => false,
}));

jest.mock('./storage', () => ({
  getActiveUserId: () => mockGetActiveUserId(),
}));

jest.mock('./keychain', () => ({
  getCredentials: (userId: string) => mockGetCredentials(userId),
}));

jest.mock('../utils/downloadQueueEvents', () => ({
  onDownloadQueueChanged: () => () => undefined,
  emitDownloadQueueChanged: jest.fn(),
}));

import {
  awaitDraftFreshnessChecksForTests,
  getDraftChapterLocalBundle,
  getDraftDownloadState,
  resetDraftDownloadReadyClocksForTests,
  startDraftDownload,
  DRAFT_DOWNLOAD_READY_HOLD_MS,
  DRAFT_DOWNLOAD_READY_FADE_MS,
} from './draftDownload';
import { draftAudioResourceId } from './draftDownloadIds';
import { purgeDraftDownloadsOnStageExit } from './draftDownloadPurge';
import type {
  DraftDownloadManifest,
  DraftDownloadManifestUnit,
  DraftDownloadValidationSettlement,
} from './draftDownloadManifest';
import type { DownloadQueueItem } from '../types/download/types';
import {
  clearDraftListingSnapshots,
  readDraftListingSnapshot,
} from './draftListingSnapshot';

const request = {
  chapterAssignmentId: 9,
  projectUnitId: 12,
  projectId: 1,
  userId: 7,
  bibleId: 1,
  bookId: 41,
  bookCode: 'MRK',
  chapterNumber: 1,
  role: 'peer_check' as const,
};

const take = {
  id: 10,
  uploadedBy: 3,
  contentType: 'audio/mp4',
  sizeBytes: 2048,
  durationSeconds: 12.5,
  contentHash: 'abc123hash',
  granularity: 'verse' as const,
  startChapter: 1,
  startVerse: 1,
  endChapter: 1,
  endVerse: 1,
  downloadUrl: 'https://example.test/take',
  createdAt: '2026-07-15T00:00:00.000Z',
  updatedAt: '2026-07-15T00:00:00.000Z',
};

const pericopeCoverage = {
  granularity: 'pericope' as const,
  startChapter: 1,
  startVerse: 3,
  endChapter: 2,
  endVerse: 4,
};

const allNullVerse = {
  granularity: 'verse' as const,
  startChapter: null,
  startVerse: null,
  endChapter: null,
  endVerse: null,
};

const audioResourceId = draftAudioResourceId(9, 3401, 10, 'abc123hash');

describe('startDraftDownload', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearDraftListingSnapshots();
    resetDraftDownloadReadyClocksForTests();
    mockGetActiveUserId.mockReturnValue('7');
    mockFileExists.mockResolvedValue(true);
    mockGetCredentials.mockResolvedValue({ token: 'session-tok-7' });
    mockTransportSnapshot.mockResolvedValue({
      isLinkOnline: true,
      isWifi: true,
      isCellular: false,
      connectionType: 'wifi',
    });
    mockGetChapterVerseAudio.mockResolvedValue({
      items: [
        {
          id: 9,
          projectUnitId: 12,
          bibleTextId: 3401,
          uploadedBy: 3,
          contentType: 'audio/mp4',
          sizeBytes: 4096,
          durationSeconds: 12.5,
          versionToken: 2,
          conflictStatus: 'conflict',
          activeTakeId: 10,
          ...pericopeCoverage,
          takes: [take],
          verseNumber: 1,
          downloadUrl: 'https://example.test/top',
          createdAt: '2026-07-15T00:00:00.000Z',
          updatedAt: '2026-07-15T00:00:00.000Z',
        },
      ],
      hasConflict: true,
    });
    mockGetTranslatedVerses.mockResolvedValue([
      {
        id: 1,
        projectUnitId: 12,
        bibleTextId: 3401,
        assignedUserId: null,
        content: 'Hello',
        markers: null,
        verseNumber: 1,
        createdAt: '2026-07-15T00:00:00.000Z',
        updatedAt: '2026-07-15T00:00:00.000Z',
      },
    ]);
    mockEnqueue.mockResolvedValue([`1-7-${audioResourceId}`]);
    mockGetByPrefix.mockResolvedValue([
      {
        id: `1-7-${audioResourceId}`,
        resourceId: audioResourceId,
        status: 'queued',
        kind: 'audio',
        progress: 0,
      },
      {
        id: '1-7-draft-text-9',
        resourceId: 'draft-text-9',
        status: 'queued',
        kind: 'text',
        progress: 0,
      },
    ]);
    mockRequeue.mockResolvedValue(undefined);
    mockDeleteItem.mockResolvedValue(undefined);
    mockWriteManifest.mockResolvedValue('file:///manifest.json');
    mockReadManifest.mockResolvedValue(null);
    mockWorkerStart.mockResolvedValue(undefined);
    mockWorkerDropItems.mockResolvedValue(undefined);
  });

  it('enqueues take/hash-bound audio before draft text; peer excludes scripture', async () => {
    const result = await startDraftDownload(request);
    expect(result.ok).toBe(true);

    expect(mockGetCredentials).toHaveBeenCalledWith('7');
    expect(mockGetChapterVerseAudio).toHaveBeenCalledWith(
      expect.any(Object),
      'session-tok-7',
    );
    expect(mockGetTranslatedVerses).toHaveBeenCalledWith(
      expect.any(Object),
      'session-tok-7',
    );

    const inputs = mockEnqueue.mock.calls[0]?.[0] as Array<{
      id: string;
      kind: string;
      sourceUrl?: string;
      serializedContent?: string;
    }>;
    expect(inputs.map(i => i.id)).toEqual([audioResourceId, 'draft-text-9']);
    expect(inputs[0]?.kind).toBe('audio');
    expect(inputs[0]?.sourceUrl).toBeUndefined();
    expect(inputs[0]?.serializedContent).toContain('"expectedActiveTakeId":10');
    expect(inputs[0]?.serializedContent).toContain(
      '"expectedContentHash":"abc123hash"',
    );
    expect(inputs.some(i => i.id.startsWith('draft-scripture-'))).toBe(false);
    expect(mockGetBibleTexts).not.toHaveBeenCalled();
    expect(mockWorkerStart).toHaveBeenCalled();
    expect(mockWorkerResume).not.toHaveBeenCalled();

    expect(mockWriteManifest).toHaveBeenCalledWith(
      expect.objectContaining({
        units: [
          expect.objectContaining({
            resourceId: audioResourceId,
            activeTakeId: 10,
            contentHash: 'abc123hash',
            coverage: {
              granularity: 'verse',
              startChapter: 1,
              startVerse: 1,
              endChapter: 1,
              endVerse: 1,
            },
          }),
        ],
      }),
      expect.any(Object),
    );
  });

  it('drops cross-chapter list duplicates when chapter 2 repeats the anchor recording', async () => {
    mockGetChapterVerseAudio.mockResolvedValue({
      items: [
        {
          id: 2,
          projectUnitId: 12,
          bibleTextId: 3401,
          uploadedBy: 3,
          contentType: 'audio/mp4',
          sizeBytes: 4096,
          durationSeconds: 40,
          versionToken: 3,
          conflictStatus: 'conflict',
          activeTakeId: 20,
          ...pericopeCoverage,
          takes: [
            {
              ...take,
              id: 20,
              contentHash: 'HASH_PERICOPE',
              ...pericopeCoverage,
            },
          ],
          verseNumber: 4,
          downloadUrl: 'https://example.test/pericope',
          createdAt: '2026-07-15T00:00:00.000Z',
          updatedAt: '2026-07-15T00:00:00.000Z',
        },
      ],
      hasConflict: true,
    });

    const result = await startDraftDownload({
      ...request,
      chapterNumber: 2,
    });
    expect(result).toEqual({ ok: false, reason: 'no_active_takes' });
    expect(mockWriteManifest).not.toHaveBeenCalled();
  });

  it('invalidates stale cached audio and range when active take or hash changes on re-download', async () => {
    const newPericopeResourceId = draftAudioResourceId(
      9,
      3401,
      20,
      'HASH_PERICOPE_NEW',
    );
    mockGetByPrefix.mockResolvedValue([
      {
        id: `1-7-${audioResourceId}`,
        resourceId: audioResourceId,
        status: 'completed',
        kind: 'audio',
        progress: 1,
        localFilePath: 'file:///old-verse.m4a',
        projectId: 1,
      },
      {
        id: '1-7-draft-text-9',
        resourceId: 'draft-text-9',
        status: 'completed',
        kind: 'text',
        progress: 1,
        localFilePath: 'file:///old-text.json',
        projectId: 1,
      },
    ]);
    mockGetChapterVerseAudio.mockResolvedValue({
      items: [
        {
          id: 9,
          projectUnitId: 12,
          bibleTextId: 3401,
          uploadedBy: 3,
          contentType: 'audio/mp4',
          sizeBytes: 8192,
          durationSeconds: 40,
          versionToken: 3,
          conflictStatus: 'clean',
          activeTakeId: 20,
          ...pericopeCoverage,
          takes: [
            take,
            {
              ...take,
              id: 20,
              contentHash: 'HASH_PERICOPE_NEW',
              ...pericopeCoverage,
            },
          ],
          verseNumber: 3,
          downloadUrl: 'https://example.test/pericope',
          createdAt: '2026-07-15T00:00:00.000Z',
          updatedAt: '2026-07-16T00:00:00.000Z',
        },
      ],
      hasConflict: false,
    });

    const result = await startDraftDownload(request);
    expect(result.ok).toBe(true);
    expect(mockWorkerDropItems).toHaveBeenCalledWith(
      expect.arrayContaining([`1-7-${audioResourceId}`, '1-7-draft-text-9']),
    );
    expect(mockDeleteFile).toHaveBeenCalledWith(1, 'file:///old-verse.m4a');
    expect(mockWriteManifest).toHaveBeenCalledWith(
      expect.objectContaining({
        units: [
          expect.objectContaining({
            resourceId: newPericopeResourceId,
            activeTakeId: 20,
            contentHash: 'HASH_PERICOPE_NEW',
            coverage: pericopeCoverage,
          }),
        ],
      }),
      expect.any(Object),
    );
  });

  it('seeds the chapter listing snapshot for the worker from the manifest listing (#886)', async () => {
    const result = await startDraftDownload(request);
    expect(result.ok).toBe(true);

    const snapshot = readDraftListingSnapshot(
      { projectUnitId: 12, bibleId: 1, bookId: 41, chapterNumber: 1 },
      '7',
    );
    expect(snapshot?.list.items.map(item => item.bibleTextId)).toEqual([3401]);
    // Keyed per user: another account does not see it.
    expect(
      readDraftListingSnapshot(
        { projectUnitId: 12, bibleId: 1, bookId: 41, chapterNumber: 1 },
        '8',
      ),
    ).toBeNull();
  });

  it('does not seed the snapshot when the account changed during the listing', async () => {
    mockGetChapterVerseAudio.mockImplementation(async () => {
      mockGetActiveUserId.mockReturnValue('99');
      return { items: [], hasConflict: false };
    });

    const result = await startDraftDownload(request);
    expect(result.ok).toBe(false);
    expect(
      readDraftListingSnapshot(
        { projectUnitId: 12, bibleId: 1, bookId: 41, chapterNumber: 1 },
        '7',
      ),
    ).toBeNull();
  });

  it('fail-closes when active account changes before list/text responses apply', async () => {
    mockGetChapterVerseAudio.mockImplementation(async () => {
      mockGetActiveUserId.mockReturnValue('99');
      return {
        items: [
          {
            id: 9,
            projectUnitId: 12,
            bibleTextId: 3401,
            uploadedBy: 3,
            contentType: 'audio/mp4',
            sizeBytes: 4096,
            durationSeconds: 12.5,
            versionToken: 2,
            conflictStatus: 'conflict',
            activeTakeId: 10,
            takes: [take],
            verseNumber: 1,
            downloadUrl: 'https://example.test/top',
            createdAt: '2026-07-15T00:00:00.000Z',
            updatedAt: '2026-07-15T00:00:00.000Z',
          },
        ],
        hasConflict: true,
      };
    });

    const result = await startDraftDownload(request);
    expect(result).toEqual({
      ok: false,
      reason: 'error',
      message: 'Active account changed during draft download start',
    });
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockWriteManifest).not.toHaveBeenCalled();
  });

  it('fail-closes when request userId is not the active account', async () => {
    mockGetActiveUserId.mockReturnValue('99');
    const result = await startDraftDownload(request);
    expect(result).toEqual({
      ok: false,
      reason: 'error',
      message: 'Active account session mismatch',
    });
    expect(mockGetChapterVerseAudio).not.toHaveBeenCalled();
  });

  it('appends to the shared worker when already downloading (no second engine)', async () => {
    mockWorkerGetState.mockReturnValue('downloading');
    await startDraftDownload(request);
    expect(mockWorkerStart).not.toHaveBeenCalled();
    expect(mockWorkerResume).not.toHaveBeenCalled();
    expect(mockWorkerEnqueueAdditional).toHaveBeenCalled();
  });

  it('appends but does not resume when worker is user-paused', async () => {
    mockWorkerGetState.mockReturnValue('paused');
    await startDraftDownload(request);
    expect(mockWorkerResume).not.toHaveBeenCalled();
    expect(mockWorkerEnqueueAdditional).toHaveBeenCalled();
  });

  it('replaces existing draft text row on re-download (stable resource id)', async () => {
    mockGetByPrefix.mockResolvedValue([
      {
        id: `1-7-${audioResourceId}`,
        resourceId: audioResourceId,
        status: 'completed',
        kind: 'audio',
        progress: 1,
        localFilePath: 'file:///audio.m4a',
        projectId: 1,
      },
      {
        id: '1-7-draft-text-9',
        resourceId: 'draft-text-9',
        status: 'completed',
        kind: 'text',
        progress: 1,
        localFilePath: 'file:///old-text.json',
        projectId: 1,
        serializedContent: null,
      },
    ]);

    const result = await startDraftDownload(request);
    expect(result.ok).toBe(true);
    expect(mockWorkerDropItems).toHaveBeenCalledWith(['1-7-draft-text-9']);
    expect(mockDeleteItem).toHaveBeenCalledWith('1-7-draft-text-9');
    expect(mockDeleteFile).toHaveBeenCalledWith(1, 'file:///old-text.json');
    expect(mockEnqueue).toHaveBeenCalled();
    const inputs = mockEnqueue.mock.calls[0]?.[0] as Array<{ id: string }>;
    expect(inputs.map(i => i.id)).toContain('draft-text-9');
  });

  it('rejects when any chapter unit lacks an exact active take', async () => {
    mockGetChapterVerseAudio.mockResolvedValue({
      items: [
        {
          id: 9,
          projectUnitId: 12,
          bibleTextId: 3401,
          uploadedBy: 3,
          contentType: 'audio/mp4',
          sizeBytes: 4096,
          durationSeconds: 12.5,
          versionToken: 2,
          conflictStatus: 'clean',
          activeTakeId: null,
          takes: [take],
          verseNumber: 1,
          downloadUrl: 'https://example.test/top',
          createdAt: '2026-07-15T00:00:00.000Z',
          updatedAt: '2026-07-15T00:00:00.000Z',
        },
      ],
      hasConflict: false,
    });
    const result = await startDraftDownload(request);
    expect(result).toEqual({ ok: false, reason: 'no_active_takes' });
    // A listing with an unresolvable unit must not be cached for the worker.
    expect(
      readDraftListingSnapshot(
        { projectUnitId: 12, bibleId: 1, bookId: 41, chapterNumber: 1 },
        '7',
      ),
    ).toBeNull();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it.each(['peer_check', 'observer'] as const)(
    'orders a %s purge after an in-progress queue publication so no late rows survive',
    async purgeRole => {
      let manifest: DraftDownloadManifest | null = null;
      let rows: DownloadQueueItem[] = [];
      let entered!: () => void;
      let release!: () => void;
      const blocked = new Promise<void>(resolve => {
        release = resolve;
      });
      const enqueueStarted = new Promise<void>(resolve => {
        entered = resolve;
      });
      mockReadManifest.mockImplementation(async () => manifest);
      mockWriteManifest.mockImplementation(async next => {
        manifest = next;
        return 'file:///manifest';
      });
      mockWriteTombstone.mockImplementation(async () => {
        manifest = {
          ...manifest!,
          purged: true,
          purgeGeneration: 1,
          units: [],
        };
      });
      mockGetByPrefix.mockImplementation(async () => rows);
      mockEnqueue.mockImplementation(async inputs => {
        entered();
        await blocked;
        rows = inputs.map((input: DownloadQueueItem) => ({
          ...input,
          status: 'queued',
          resourceId: input.id,
        }));
        return rows.map(row => row.id);
      });
      mockDeleteItem.mockImplementation(async id => {
        rows = rows.filter(row => row.id !== id);
      });
      const start = startDraftDownload(request);
      await enqueueStarted;
      const purge = purgeDraftDownloadsOnStageExit({
        ...request,
        role: purgeRole,
        leftStage: 'peer_check',
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(mockWriteTombstone).not.toHaveBeenCalled();
      release();
      await start;
      await purge;
      expect(rows).toEqual([]);
      expect(manifest).toMatchObject({ purged: true });
      expect(mockWorkerDropItems).toHaveBeenCalledWith(
        expect.arrayContaining([audioResourceId, 'draft-text-9']),
      );
    },
  );

  it('does not start old-owner work after an account switch during publication', async () => {
    mockEnqueue.mockImplementationOnce(async () => {
      mockGetActiveUserId.mockReturnValue('8');
      return ['audio'];
    });
    expect(await startDraftDownload(request)).toMatchObject({ ok: false });
    expect(mockWorkerStart).not.toHaveBeenCalled();
    expect(mockWorkerEnqueueAdditional).not.toHaveBeenCalled();
  });

  describe('offline snapshot vs server freshness', () => {
    let current: DraftDownloadManifest | null;
    let startListing: { items: Array<Record<string, unknown>> };
    const completedRows = [
      {
        id: 'audio',
        resourceId: audioResourceId,
        kind: 'audio',
        status: 'completed',
        progress: 1,
        localFilePath: 'file:///a',
      },
      {
        id: 'text',
        resourceId: 'draft-text-9',
        kind: 'text',
        status: 'completed',
        progress: 1,
        localFilePath: 'file:///t',
      },
    ];
    const offline = { isLinkOnline: false, isWifi: false, isCellular: false };
    const cellular = { isLinkOnline: true, isWifi: false, isCellular: true };
    const wifi = { isLinkOnline: true, isWifi: true, isCellular: false };

    function sameImmutableIdentity(
      left: DraftDownloadManifest,
      right: DraftDownloadManifest,
    ): boolean {
      if (
        left.projectId !== right.projectId ||
        left.userId !== right.userId ||
        left.chapterAssignmentId !== right.chapterAssignmentId ||
        left.role !== right.role ||
        left.projectUnitId !== right.projectUnitId ||
        left.bibleId !== right.bibleId ||
        left.bookId !== right.bookId ||
        left.bookCode !== right.bookCode ||
        left.chapterNumber !== right.chapterNumber ||
        left.purgeGeneration !== right.purgeGeneration ||
        left.audioValidationId !== right.audioValidationId ||
        left.units.length !== right.units.length
      ) {
        return false;
      }
      return left.units.every((unit, index) => {
        const other = right.units[index];
        return (
          unit.bibleTextId === other.bibleTextId &&
          unit.verseNumber === other.verseNumber &&
          unit.activeTakeId === other.activeTakeId &&
          unit.contentHash === other.contentHash &&
          unit.conflictStatus === other.conflictStatus &&
          unit.resourceId === other.resourceId
        );
      });
    }

    async function completeDownload(): Promise<void> {
      await startDraftDownload(request);
      current = mockWriteManifest.mock.calls[0][0];
      expect(current?.audioValidation).toBe('pending');
      startListing = await mockGetChapterVerseAudio.mock.results[0].value;
      mockReadManifest.mockImplementation(async () => current);
      // Same guards as draftDownloadManifest writers: superseded writes are dropped.
      mockWriteManifest.mockImplementation(
        async (
          next: DraftDownloadManifest,
          options?: { shouldWrite?: () => boolean },
        ) => {
          if (
            current &&
            (current.purged ||
              current.purgeGeneration !== next.purgeGeneration ||
              current.audioValidationId !== next.audioValidationId)
          )
            return null;
          if (options?.shouldWrite && !options.shouldWrite()) return null;
          current = next;
          return 'file:///manifest.json';
        },
      );
      mockEnrichManifest.mockImplementation(
        async (
          expected: DraftDownloadManifest,
          enrichedUnits: DraftDownloadManifestUnit[] | null,
          options?: { shouldWrite?: () => boolean },
        ) => {
          if (
            !current ||
            current.purged ||
            current.audioValidation !== 'confirmed' ||
            current.coverageEnrichmentChecked ||
            !sameImmutableIdentity(current, expected)
          ) {
            return null;
          }
          if (options?.shouldWrite && !options.shouldWrite()) return null;
          current = {
            ...current,
            units: enrichedUnits ?? current.units,
            coverageEnrichmentChecked: true,
          };
          return 'file:///manifest.json';
        },
      );
      mockSettleValidation.mockImplementation(
        async (
          expected: DraftDownloadManifest,
          settlement: DraftDownloadValidationSettlement,
          options?: { shouldWrite?: () => boolean },
        ) => {
          if (
            !current ||
            current.purged ||
            !sameImmutableIdentity(current, expected)
          ) {
            return null;
          }
          if (
            current.audioValidation &&
            current.audioValidation !== 'pending'
          ) {
            return null;
          }
          if (options?.shouldWrite && !options.shouldWrite()) return null;
          current = {
            ...current,
            units:
              settlement.status === 'confirmed' &&
              settlement.units !== undefined
                ? settlement.units
                : current.units,
            audioValidation: settlement.status,
            ...(settlement.status === 'confirmed'
              ? { coverageEnrichmentChecked: true }
              : {}),
          };
          return 'file:///manifest.json';
        },
      );
      mockGetByPrefix.mockResolvedValue(completedRows);
      mockGetChapterVerseAudio.mockClear();
    }

    function advanceClock(ms: number): jest.SpyInstance {
      const at = Date.now() + ms;
      return jest.spyOn(Date, 'now').mockReturnValue(at);
    }

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('treats a snapshot with no validation field as not yet checked', async () => {
      await completeDownload();
      current = { ...current!, audioValidation: undefined };
      const state = await getDraftDownloadState(request);
      expect(state).toMatchObject({ status: 'ready', freshness: 'pending' });
      await awaitDraftFreshnessChecksForTests();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      expect(current?.audioValidation).toBe('confirmed');
    });

    it('is playable at once and confirmed by one background listing', async () => {
      await completeDownload();
      const state = await getDraftDownloadState(request);
      expect(state).toMatchObject({ status: 'ready', freshness: 'pending' });
      await awaitDraftFreshnessChecksForTests();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      expect(current?.audioValidation).toBe('confirmed');
      expect(await getDraftDownloadState(request)).toMatchObject({
        status: 'ready',
        freshness: 'confirmed',
      });
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
    });

    it('never waits on the network to read state or playback URIs', async () => {
      await completeDownload();
      mockGetChapterVerseAudio.mockReturnValue(new Promise(() => undefined));
      const state = await getDraftDownloadState(request);
      const bundle = await getDraftChapterLocalBundle(request);
      expect(state).toMatchObject({ status: 'ready', freshness: 'pending' });
      expect(bundle.freshness).toBe('pending');
      expect(bundle.units[0].localPlaybackUri).toBe('file:///a');
    });

    it('stays playable when the link drops before the final listing, with backed-off retries', async () => {
      await completeDownload();
      mockGetChapterVerseAudio.mockRejectedValue(
        new Error('Network request failed'),
      );
      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      expect(current?.audioValidation).toBe('pending');

      let clock = advanceClock(6_000);
      expect(await getDraftDownloadState(request)).toMatchObject({
        status: 'ready',
        freshness: 'pending',
      });
      await awaitDraftFreshnessChecksForTests();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      clock.mockRestore();

      clock = advanceClock(11_000);
      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(2);
      expect(
        (await getDraftChapterLocalBundle(request)).units[0].localPlaybackUri,
      ).toBe('file:///a');
      clock.mockRestore();
    });

    it('does not use cellular under the Wi-Fi-only policy, yet plays locally', async () => {
      await completeDownload();
      mockTransportSnapshot.mockResolvedValue(cellular);
      const state = await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(state).toMatchObject({ status: 'ready', freshness: 'pending' });
      expect(mockGetChapterVerseAudio).not.toHaveBeenCalled();
      expect(
        (await getDraftChapterLocalBundle(request)).units[0].localPlaybackUri,
      ).toBe('file:///a');
    });

    it('serves a pending snapshot after an app restart and revalidates it', async () => {
      await completeDownload();
      mockTransportSnapshot.mockResolvedValue(offline);
      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      resetDraftDownloadReadyClocksForTests();
      mockTransportSnapshot.mockResolvedValue(wifi);
      const bundle = await getDraftChapterLocalBundle(request);
      expect(bundle).toMatchObject({ status: 'ready', freshness: 'pending' });
      expect(bundle.units[0].localPlaybackUri).toBe('file:///a');
      await awaitDraftFreshnessChecksForTests();
      expect(current?.audioValidation).toBe('confirmed');
    });

    it('drops a pending check that settles after an account switch', async () => {
      await completeDownload();
      let resolveListing!: (value: unknown) => void;
      mockGetChapterVerseAudio.mockReturnValue(
        new Promise(resolve => {
          resolveListing = resolve;
        }),
      );
      await getDraftDownloadState(request);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      mockGetActiveUserId.mockReturnValue('8');
      resolveListing(startListing);
      await awaitDraftFreshnessChecksForTests();
      expect(current?.audioValidation).toBe('pending');
    });

    it('drops a pending check that settles after a stage purge', async () => {
      await completeDownload();
      let resolveListing!: (value: unknown) => void;
      mockGetChapterVerseAudio.mockReturnValue(
        new Promise(resolve => {
          resolveListing = resolve;
        }),
      );
      await getDraftDownloadState(request);
      current = { ...current!, purged: true, purgeGeneration: 1, units: [] };
      resolveListing(startListing);
      await awaitDraftFreshnessChecksForTests();
      expect(current).toMatchObject({ purged: true, purgeGeneration: 1 });
      expect(await getDraftDownloadState(request)).toMatchObject({
        status: 'idle',
      });
      expect((await getDraftChapterLocalBundle(request)).units).toEqual([]);
    });

    it('withdraws playback when the server selection changed while offline', async () => {
      await completeDownload();
      mockTransportSnapshot.mockResolvedValue(offline);
      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(
        (await getDraftChapterLocalBundle(request)).units[0].localPlaybackUri,
      ).toBe('file:///a');

      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: startListing.items.map(item => ({ ...item, activeTakeId: 99 })),
      });
      const clock = advanceClock(6_000);
      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(current?.audioValidation).toBe('stale');
      expect(await getDraftDownloadState(request)).toMatchObject({
        status: 'failed',
        errorMessage: expect.stringContaining('changed on the server'),
      });
      const bundle = await getDraftChapterLocalBundle(request);
      expect(bundle.freshness).toBeUndefined();
      expect(bundle.units[0].localPlaybackUri).toBeNull();
      clock.mockRestore();
    });

    it('marks snapshot stale when active take hash or coverage changes on server', async () => {
      await completeDownload();
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: startListing.items.map(item => ({
          ...item,
          takes: [
            {
              ...take,
              granularity: 'pericope',
              startChapter: 1,
              startVerse: 1,
              endChapter: 1,
              endVerse: 4,
            },
          ],
        })),
      });
      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(current?.audioValidation).toBe('stale');
      const bundle = await getDraftChapterLocalBundle(request);
      expect(bundle.units[0].localPlaybackUri).toBeNull();
    });

    it('keeps legacy null-coverage manifests usable and enriches coverage when audioValidation is undefined or pending', async () => {
      for (const initialValidation of [undefined, 'pending'] as const) {
        resetDraftDownloadReadyClocksForTests();
        await completeDownload();
        current = {
          ...current!,
          audioValidation: initialValidation,
          units: current!.units.map(unit => ({ ...unit, coverage: null })),
        };
        mockTransportSnapshot.mockResolvedValue(wifi);
        mockGetChapterVerseAudio.mockResolvedValue(startListing);

        const beforeState = await getDraftDownloadState(request);
        expect(beforeState).toMatchObject({
          status: 'ready',
          freshness: 'pending',
        });
        await awaitDraftFreshnessChecksForTests();

        expect(current?.audioValidation).toBe('confirmed');
        expect(current?.units[0]?.coverage).toEqual({
          granularity: 'verse',
          startChapter: 1,
          startVerse: 1,
          endChapter: 1,
          endVerse: 1,
        });
        const afterState = await getDraftDownloadState(request);
        expect(afterState).toMatchObject({
          status: 'ready',
          freshness: 'confirmed',
        });
        const bundle = await getDraftChapterLocalBundle(request);
        expect(bundle.units[0]?.localPlaybackUri).toBe('file:///a');
        expect(bundle.units[0]?.coverage).toEqual({
          granularity: 'verse',
          startChapter: 1,
          startVerse: 1,
          endChapter: 1,
          endVerse: 1,
        });
      }
    });

    it('still marks legacy null-coverage manifest stale when server active take or hash changed', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: undefined,
        units: current!.units.map(unit => ({ ...unit, coverage: null })),
      };
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: startListing.items.map(item => ({
          ...item,
          takes: [{ ...take, contentHash: 'changed-hash' }],
        })),
      });

      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(current?.audioValidation).toBe('stale');
      expect(current?.units[0]?.coverage).toBeNull();
      const bundle = await getDraftChapterLocalBundle(request);
      expect(bundle.units[0]?.localPlaybackUri).toBeNull();
    });

    it('confirms snapshot when fresh listing includes cross-chapter recordings', async () => {
      await completeDownload();
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: [
          ...startListing.items,
          {
            ...startListing.items[0],
            id: 99,
            bibleTextId: 3999,
            startChapter: 2,
            startVerse: 1,
            endChapter: 2,
            endVerse: 5,
            takes: [
              {
                ...take,
                startChapter: 2,
                startVerse: 1,
                endChapter: 2,
                endVerse: 5,
              },
            ],
          },
          {
            ...startListing.items[0],
            id: 100,
            bibleTextId: 4000,
            startChapter: null,
            startVerse: null,
            endChapter: null,
            endVerse: null,
            takes: [
              {
                ...take,
                startChapter: 2,
                startVerse: 6,
                endChapter: 2,
                endVerse: 8,
              },
            ],
          },
        ],
      });
      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(current?.audioValidation).toBe('confirmed');
    });

    it('confirms snapshot when fresh listing repeats the same recording id', async () => {
      await completeDownload();
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: [startListing.items[0], { ...startListing.items[0] }],
      });
      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(current?.audioValidation).toBe('confirmed');
    });

    it('enriches confirmed pre-coverage manifest (including cross-chapter pericope) without re-downloading audio', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: 'confirmed',
        coverageEnrichmentChecked: undefined,
        units: current!.units.map(unit => ({ ...unit, coverage: null })),
      };
      mockEnqueue.mockClear();
      mockWorkerStart.mockClear();
      mockWorkerEnqueueAdditional.mockClear();
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: startListing.items.map(item => ({
          ...item,
          takes: [{ ...take, ...pericopeCoverage }],
        })),
      });

      const before = await getDraftDownloadState(request);
      expect(before).toMatchObject({ status: 'ready', freshness: 'confirmed' });
      await awaitDraftFreshnessChecksForTests();

      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockWorkerStart).not.toHaveBeenCalled();
      expect(mockWorkerEnqueueAdditional).not.toHaveBeenCalled();
      expect(current?.audioValidation).toBe('confirmed');
      expect(current?.coverageEnrichmentChecked).toBe(true);
      expect(current?.units[0]?.coverage).toEqual(pericopeCoverage);

      const bundle = await getDraftChapterLocalBundle(request);
      expect(bundle.units[0]?.localPlaybackUri).toBe('file:///a');
      expect(bundle.units[0]?.coverage).toEqual(pericopeCoverage);
      await awaitDraftFreshnessChecksForTests();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
    });

    it('refuses confirmed enrichment on take/hash mismatch while preserving local playable snapshot', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: 'confirmed',
        coverageEnrichmentChecked: undefined,
        units: current!.units.map(unit => ({ ...unit, coverage: null })),
      };
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: startListing.items.map(item => ({
          ...item,
          takes: [
            { ...take, contentHash: 'different-hash', ...pericopeCoverage },
          ],
        })),
      });

      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();

      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      expect(current?.audioValidation).toBe('confirmed');
      expect(current?.coverageEnrichmentChecked).toBe(true);
      expect(current?.units[0]?.coverage).toBeNull();
      const bundle = await getDraftChapterLocalBundle(request);
      expect(bundle.units[0]?.localPlaybackUri).toBe('file:///a');
      expect(bundle.units[0]?.coverage).toBeNull();
      await awaitDraftFreshnessChecksForTests();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
    });

    it('skips confirmed enrichment when local audio bytes are missing on disk', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: 'confirmed',
        coverageEnrichmentChecked: undefined,
        units: current!.units.map(unit => ({ ...unit, coverage: null })),
      };
      mockFileExists.mockResolvedValue(false);
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue(startListing);

      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();

      expect(mockGetChapterVerseAudio).not.toHaveBeenCalled();
      expect(current?.units[0]?.coverage).toBeNull();
      expect(current?.coverageEnrichmentChecked).toBeUndefined();
    });

    it('drops confirmed enrichment that settles after an account switch', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: 'confirmed',
        coverageEnrichmentChecked: undefined,
        units: current!.units.map(unit => ({ ...unit, coverage: null })),
      };
      let resolveListing!: (value: unknown) => void;
      mockGetChapterVerseAudio.mockReturnValue(
        new Promise(resolve => {
          resolveListing = resolve;
        }),
      );

      await getDraftDownloadState(request);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      mockGetActiveUserId.mockReturnValue('8');
      resolveListing(startListing);
      await awaitDraftFreshnessChecksForTests();

      expect(current?.units[0]?.coverage).toBeNull();
      expect(current?.coverageEnrichmentChecked).toBeUndefined();
    });

    it('drops confirmed enrichment when superseded by a newer snapshot before write', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: 'confirmed',
        coverageEnrichmentChecked: undefined,
        units: current!.units.map(unit => ({ ...unit, coverage: null })),
      };
      let resolveListing!: (value: unknown) => void;
      mockGetChapterVerseAudio.mockReturnValue(
        new Promise(resolve => {
          resolveListing = resolve;
        }),
      );

      await getDraftDownloadState(request);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      current = {
        ...current!,
        audioValidationId: 'superseded-session',
        audioValidation: 'pending',
      };
      resolveListing(startListing);
      await awaitDraftFreshnessChecksForTests();

      expect(current?.audioValidationId).toBe('superseded-session');
      expect(current?.audioValidation).toBe('pending');
      expect(current?.units[0]?.coverage).toBeNull();
    });

    it('bounds confirmed no-data enrichment so legitimately unknown/null metadata stays playable without repeated fetches', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: 'confirmed',
        coverageEnrichmentChecked: undefined,
        units: current!.units.map(unit => ({ ...unit, coverage: null })),
      };
      const {
        granularity: _g,
        startChapter: _sc,
        startVerse: _sv,
        endChapter: _ec,
        endVerse: _ev,
        ...legacyTake
      } = take;
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: startListing.items.map(item => ({
          ...item,
          takes: [legacyTake],
        })),
      });

      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();

      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      expect(current?.audioValidation).toBe('confirmed');
      expect(current?.coverageEnrichmentChecked).toBe(true);
      expect(current?.units[0]?.coverage).toBeNull();

      // Advance clock and simulate app restart: must remain playable with no repeat fetch.
      const clock = advanceClock(120_000);
      resetDraftDownloadReadyClocksForTests();
      const state = await getDraftDownloadState(request);
      const bundle = await getDraftChapterLocalBundle(request);
      await awaitDraftFreshnessChecksForTests();
      expect(state).toMatchObject({ status: 'ready', freshness: 'confirmed' });
      expect(bundle.units[0]?.localPlaybackUri).toBe('file:///a');
      expect(bundle.units[0]?.coverage).toBeNull();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      clock.mockRestore();
    });

    it('preserves concurrent sourceScriptureError updates during confirmed enrichment', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: 'confirmed',
        coverageEnrichmentChecked: undefined,
        sourceScriptureError: undefined,
        units: current!.units.map(unit => ({ ...unit, coverage: null })),
      };
      let resolveListing!: (value: unknown) => void;
      mockGetChapterVerseAudio.mockReturnValue(
        new Promise(resolve => {
          resolveListing = resolve;
        }),
      );

      await getDraftDownloadState(request);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      // Concurrent scripture watcher records an error while enrichment is in flight.
      current = { ...current!, sourceScriptureError: 'retry' };
      resolveListing({
        ...startListing,
        items: startListing.items.map(item => ({
          ...item,
          takes: [{ ...take, ...pericopeCoverage }],
        })),
      });
      await awaitDraftFreshnessChecksForTests();

      expect(current?.audioValidation).toBe('confirmed');
      expect(current?.coverageEnrichmentChecked).toBe(true);
      expect(current?.sourceScriptureError).toBe('retry');
      expect(current?.units[0]?.coverage).toEqual(pericopeCoverage);
    });

    it('does not reinstate a cleared sourceScriptureError when pending validation settles', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: 'pending',
        sourceScriptureError: 'stale-scripture-error',
        units: current!.units.map(unit => ({ ...unit, coverage: null })),
      };
      let resolveListing!: (value: unknown) => void;
      mockGetChapterVerseAudio.mockReturnValue(
        new Promise(resolve => {
          resolveListing = resolve;
        }),
      );

      await getDraftDownloadState(request);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      // Scripture watcher clears the error while pending validation is in flight.
      current = { ...current!, sourceScriptureError: undefined };
      resolveListing(startListing);
      await awaitDraftFreshnessChecksForTests();

      expect(current?.audioValidation).toBe('confirmed');
      expect(current?.sourceScriptureError).toBeUndefined();
      expect(current?.units[0]?.coverage).toEqual({
        granularity: 'verse',
        startChapter: 1,
        startVerse: 1,
        endChapter: 1,
        endVerse: 1,
      });
    });

    it('rejects confirmed enrichment on a legacy manifest missing audioValidationId when replaced before write', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidationId: undefined,
        audioValidation: 'confirmed',
        coverageEnrichmentChecked: undefined,
        units: current!.units.map(unit => ({ ...unit, coverage: null })),
      };
      let resolveListing!: (value: unknown) => void;
      mockGetChapterVerseAudio.mockReturnValue(
        new Promise(resolve => {
          resolveListing = resolve;
        }),
      );

      await getDraftDownloadState(request);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      // Replaced by another legacy-shaped manifest with a new hash (still missing audioValidationId).
      current = {
        ...current!,
        units: current!.units.map(unit => ({
          ...unit,
          contentHash: 'replaced-hash',
        })),
      };
      resolveListing(startListing);
      await awaitDraftFreshnessChecksForTests();

      expect(current?.units[0]?.contentHash).toBe('replaced-hash');
      expect(current?.units[0]?.coverage).toBeNull();
      expect(current?.coverageEnrichmentChecked).toBeUndefined();
    });

    it('confirms and enriches a pending pre-hydration all-null verse snapshot when server hydrates identical take', async () => {
      mockGetChapterVerseAudio.mockResolvedValueOnce({
        items: [
          {
            id: 9,
            projectUnitId: 12,
            bibleTextId: 3401,
            uploadedBy: 3,
            contentType: 'audio/mp4',
            sizeBytes: 4096,
            durationSeconds: 12.5,
            versionToken: 2,
            conflictStatus: 'conflict',
            activeTakeId: 10,
            ...allNullVerse,
            takes: [{ ...take, ...allNullVerse }],
            verseNumber: 1,
            downloadUrl: 'https://example.test/top',
            createdAt: '2026-07-15T00:00:00.000Z',
            updatedAt: '2026-07-15T00:00:00.000Z',
          },
        ],
        hasConflict: true,
      });
      await completeDownload();
      expect(current?.units[0]?.coverage).toEqual(allNullVerse);
      mockEnqueue.mockClear();
      mockWorkerStart.mockClear();
      mockTransportSnapshot.mockResolvedValue(wifi);
      // Deployed API b21fb6c4 hydrates the same take without changing id/hash.
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: startListing.items.map(item => ({
          ...item,
          takes: [take],
        })),
      });

      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();

      const hydratedVerse = {
        granularity: 'verse',
        startChapter: 1,
        startVerse: 1,
        endChapter: 1,
        endVerse: 1,
      };
      expect(mockSettleValidation).toHaveBeenCalledWith(
        expect.objectContaining({
          units: [expect.objectContaining({ coverage: allNullVerse })],
        }),
        {
          status: 'confirmed',
          units: [expect.objectContaining({ coverage: hydratedVerse })],
        },
        expect.objectContaining({ shouldWrite: expect.any(Function) }),
      );
      expect(current?.audioValidation).toBe('confirmed');
      expect(current?.coverageEnrichmentChecked).toBe(true);
      expect(current?.units[0]?.coverage).toEqual(hydratedVerse);
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockWorkerStart).not.toHaveBeenCalled();
      const bundle = await getDraftChapterLocalBundle(request);
      expect(bundle.units[0]?.localPlaybackUri).toBe('file:///a');
      expect(bundle.units[0]?.coverage).toEqual(hydratedVerse);
    });

    it('marks pending all-null verse snapshot stale on different-granularity hydration', async () => {
      await completeDownload();
      current = {
        ...current!,
        units: current!.units.map(unit => ({
          ...unit,
          coverage: allNullVerse,
        })),
      };
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: startListing.items.map(item => ({
          ...item,
          takes: [{ ...take, ...pericopeCoverage }],
        })),
      });

      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(mockSettleValidation).toHaveBeenCalledWith(
        expect.objectContaining({
          units: [expect.objectContaining({ coverage: allNullVerse })],
        }),
        { status: 'stale' },
        expect.objectContaining({ shouldWrite: expect.any(Function) }),
      );
      expect(current?.audioValidation).toBe('stale');
      expect(
        (await getDraftChapterLocalBundle(request)).units[0]?.localPlaybackUri,
      ).toBeNull();
    });

    it('marks pending snapshot stale on known-bound mismatch with same granularity', async () => {
      await completeDownload();
      current = {
        ...current!,
        units: current!.units.map(unit => ({
          ...unit,
          coverage: pericopeCoverage,
        })),
      };
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: startListing.items.map(item => ({
          ...item,
          takes: [{ ...take, ...pericopeCoverage, endVerse: 5 }],
        })),
      });

      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(mockSettleValidation).toHaveBeenCalledWith(
        expect.objectContaining({
          units: [expect.objectContaining({ coverage: pericopeCoverage })],
        }),
        { status: 'stale' },
        expect.objectContaining({ shouldWrite: expect.any(Function) }),
      );
      expect(current?.audioValidation).toBe('stale');
      expect(
        (await getDraftChapterLocalBundle(request)).units[0]?.localPlaybackUri,
      ).toBeNull();
    });

    it('enriches confirmed pre-hydration all-null manifest once without re-downloading audio', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: 'confirmed',
        coverageEnrichmentChecked: undefined,
        units: current!.units.map(unit => ({
          ...unit,
          coverage: allNullVerse,
        })),
      };
      mockEnqueue.mockClear();
      mockWorkerStart.mockClear();
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue(startListing);

      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();

      const hydratedVerse = {
        granularity: 'verse',
        startChapter: 1,
        startVerse: 1,
        endChapter: 1,
        endVerse: 1,
      };
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      expect(mockEnrichManifest).toHaveBeenCalledWith(
        expect.objectContaining({
          units: [expect.objectContaining({ coverage: allNullVerse })],
        }),
        [expect.objectContaining({ coverage: hydratedVerse })],
        expect.objectContaining({ shouldWrite: expect.any(Function) }),
      );
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockWorkerStart).not.toHaveBeenCalled();
      expect(current?.audioValidation).toBe('confirmed');
      expect(current?.coverageEnrichmentChecked).toBe(true);
      expect(current?.units[0]?.coverage).toEqual(hydratedVerse);

      // Second read does not re-fetch once bounded marker is set.
      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
    });

    it('keeps confirmed pre-hydration all-null manifest playable and bounded on granularity mismatch', async () => {
      await completeDownload();
      current = {
        ...current!,
        audioValidation: 'confirmed',
        coverageEnrichmentChecked: undefined,
        units: current!.units.map(unit => ({
          ...unit,
          coverage: allNullVerse,
        })),
      };
      mockTransportSnapshot.mockResolvedValue(wifi);
      mockGetChapterVerseAudio.mockResolvedValue({
        ...startListing,
        items: startListing.items.map(item => ({
          ...item,
          takes: [{ ...take, ...pericopeCoverage }],
        })),
      });

      await getDraftDownloadState(request);
      await awaitDraftFreshnessChecksForTests();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
      expect(mockEnrichManifest).toHaveBeenCalledWith(
        expect.objectContaining({
          units: [expect.objectContaining({ coverage: allNullVerse })],
        }),
        null,
        expect.objectContaining({ shouldWrite: expect.any(Function) }),
      );
      expect(current?.audioValidation).toBe('confirmed');
      expect(current?.coverageEnrichmentChecked).toBe(true);
      expect(current?.units[0]?.coverage).toEqual(allNullVerse);
      const bundle = await getDraftChapterLocalBundle(request);
      expect(bundle.units[0]?.localPlaybackUri).toBe('file:///a');
      expect(bundle.units[0]?.coverage).toEqual(allNullVerse);
      await awaitDraftFreshnessChecksForTests();
      expect(mockGetChapterVerseAudio).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps status ready through hold+fade window', async () => {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    mockReadManifest.mockResolvedValue({
      chapterAssignmentId: 9,
      projectId: 1,
      userId: 7,
      role: 'peer_check',
      projectUnitId: 12,
      bibleId: 1,
      bookId: 41,
      bookCode: 'MRK',
      chapterNumber: 1,
      units: [
        {
          bibleTextId: 3401,
          verseNumber: 1,
          conflictStatus: 'conflict',
          activeTakeId: 10,
          contentHash: 'abc123hash',
          resourceId: audioResourceId,
          coverage: null,
        },
      ],
      purgeGeneration: 0,
      purged: false,
    });
    mockGetByPrefix.mockResolvedValue([
      {
        id: `1-7-${audioResourceId}`,
        resourceId: audioResourceId,
        status: 'completed',
        kind: 'audio',
        progress: 1,
        localFilePath: 'file:///a.m4a',
      },
      {
        id: '1-7-draft-text-9',
        resourceId: 'draft-text-9',
        status: 'completed',
        kind: 'text',
        progress: 1,
        localFilePath: 'file:///t.json',
      },
    ]);

    const first = await getDraftDownloadState(request);
    expect(first.status).toBe('ready');
    expect(first.readyAtMs).toBe(now);

    jest
      .spyOn(Date, 'now')
      .mockReturnValue(now + DRAFT_DOWNLOAD_READY_HOLD_MS + 50);
    const duringFade = await getDraftDownloadState(request);
    expect(duringFade.status).toBe('ready');

    jest
      .spyOn(Date, 'now')
      .mockReturnValue(
        now + DRAFT_DOWNLOAD_READY_HOLD_MS + DRAFT_DOWNLOAD_READY_FADE_MS + 1,
      );
    const after = await getDraftDownloadState(request);
    expect(after.status).toBe('idle');
    expect(after.progress).toBe(1);
  });
});
