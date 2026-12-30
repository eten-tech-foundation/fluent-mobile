import * as FileSystem from 'expo-file-system/legacy';

jest.mock('../utils/logger', () => {
  const mockWorkerLog = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  return {
    logger: {
      create: () => mockWorkerLog,
    },
    mockWorkerLog,
  };
});

const { mockWorkerLog } = jest.requireMock('../utils/logger') as {
  mockWorkerLog: {
    debug: jest.Mock;
    info: jest.Mock;
    warn: jest.Mock;
    error: jest.Mock;
  };
};

import {
  DownloadQueueWorker,
  isMissingNativeDownloadObjectError,
} from './downloadQueueWorker';
import type { DownloadQueueItem } from '../types/download/types';
import { resetFileSystemMock } from '../test/mocks/expo-file-system';
import { filterDownloadItemsForActiveAccount } from './downloadQueueAccount';

const flushMicrotasks = () =>
  new Promise<void>(resolve => setTimeout(resolve, 0));

const mockSha256File = jest.fn();
jest.mock('./fileSha256', () => ({
  ...jest.requireActual('./fileSha256'),
  sha256File: (...args: unknown[]) => mockSha256File(...args),
}));

// Pass-through by default so existing fixtures keep working. Individual
// account-switch tests override the mock to simulate the active account.
jest.mock('./downloadQueueAccount', () => ({
  filterDownloadItemsForActiveAccount: jest.fn(
    (items: DownloadQueueItem[]) => items,
  ),
}));

const mockEnsureDownloadsDir = jest.fn().mockResolvedValue(undefined);
const mockDownloadResourcePath = jest.fn(
  (projectId: number, id: string, ext: string) =>
    `file:///docs/downloads/${projectId}/${id}.${ext}`,
);

jest.mock('./downloadStorage', () => ({
  ensureDownloadsDir: (...args: unknown[]) => mockEnsureDownloadsDir(...args),
  downloadResourcePath: (...args: [number, string, string]) =>
    mockDownloadResourcePath(...args),
}));

const mockMarkDownloadItemCompleted = jest.fn().mockResolvedValue(undefined);
const mockMarkDownloadItemFailed = jest.fn().mockResolvedValue(undefined);
const mockMarkDownloadItemPaused = jest.fn().mockResolvedValue(true);
const mockMarkDownloadItemCancelled = jest.fn().mockResolvedValue(undefined);
const mockMarkDownloadItemDownloading = jest.fn().mockResolvedValue(undefined);
const mockUpdateDownloadItemProgress = jest.fn().mockResolvedValue(undefined);
const mockClearDownloadItemResumeState = jest.fn().mockResolvedValue(true);

jest.mock('../db/downloadQueueRepository', () => ({
  clearDownloadItemResumeState: (...args: unknown[]) =>
    mockClearDownloadItemResumeState(...args),

  markDownloadItemCancelled: (...args: unknown[]) =>
    mockMarkDownloadItemCancelled(...args),

  markDownloadItemCompleted: (...args: unknown[]) =>
    mockMarkDownloadItemCompleted(...args),

  markDownloadItemFailed: (...args: unknown[]) =>
    mockMarkDownloadItemFailed(...args),

  markDownloadItemPaused: (...args: unknown[]) =>
    mockMarkDownloadItemPaused(...args),

  markDownloadItemDownloading: (...args: unknown[]) =>
    mockMarkDownloadItemDownloading(...args),

  updateDownloadItemProgress: (...args: unknown[]) =>
    mockUpdateDownloadItemProgress(...args),
}));

/** Real Expo results always carry status + headers; download validation relies on them. */
function ok(uri: string, status = 200) {
  return { uri, status, headers: {} as Record<string, string> };
}

/**
 * Realistic 206 for the mock resume: the mock writes the whole 10-byte body
 * ('mock-bytes') from offset 0 (no prior partial file in these fixtures).
 */
function okResumed(uri: string, start = 0, total = 10) {
  return {
    uri,
    status: 206,
    headers: {
      'Content-Range': `bytes ${start}-${total - 1}/${total}`,
    } as Record<string, string>,
  };
}

function makeItem(
  overrides: Partial<DownloadQueueItem> = {},
): DownloadQueueItem {
  return {
    id: 'item-1',
    tier: 1,
    label: 'Source Bible — Audio',
    progress: 0,
    status: 'queued',
    projectId: 1,
    ...overrides,
  };
}

function spyResumable(overrides: Record<string, unknown> = {}) {
  return jest.spyOn(FileSystem, 'createDownloadResumable').mockImplementation(
    (_url, dest) =>
      ({
        downloadAsync: jest.fn().mockImplementation(async () => {
          await FileSystem.writeAsStringAsync(dest, 'mock-bytes');
          return ok(dest);
        }),
        pauseAsync: jest.fn().mockResolvedValue({
          url: 'https://example.com/x.mp3',
          fileUri: dest,
          options: {},
          resumeData: 'resume-token',
        }),
        resumeAsync: jest.fn().mockImplementation(async () => {
          await FileSystem.writeAsStringAsync(dest, 'mock-bytes');
          return okResumed(dest);
        }),
        ...overrides,
      } as unknown as FileSystem.DownloadResumable),
  );
}

describe('isMissingNativeDownloadObjectError', () => {
  it('matches Expo FS / Android IOException phrasing', () => {
    expect(
      isMissingNativeDownloadObjectError(
        new Error(
          "Call to function 'ExponentFileSystem.downloadResumablePauseAsync' has been rejected.\n→ Caused by: java.io.IOException: No download object available",
        ),
      ),
    ).toBe(true);
    expect(
      isMissingNativeDownloadObjectError('No download object available'),
    ).toBe(true);
  });

  it('fails closed for unrelated and malformed values', () => {
    expect(isMissingNativeDownloadObjectError(new Error('ENOSPC'))).toBe(false);
    expect(isMissingNativeDownloadObjectError(null)).toBe(false);
    expect(isMissingNativeDownloadObjectError(undefined)).toBe(false);
    expect(
      isMissingNativeDownloadObjectError({
        message: 'No download object available',
      }),
    ).toBe(false);
  });
});

describe('DownloadQueueWorker', () => {
  beforeEach(() => {
    resetFileSystemMock();
    jest.clearAllMocks();
    mockMarkDownloadItemCompleted.mockReset().mockResolvedValue(undefined);
    mockMarkDownloadItemFailed.mockReset().mockResolvedValue(undefined);
    mockMarkDownloadItemPaused.mockReset().mockResolvedValue(true);
    mockMarkDownloadItemCancelled.mockReset().mockResolvedValue(undefined);
    mockMarkDownloadItemDownloading.mockReset().mockResolvedValue(undefined);
    mockUpdateDownloadItemProgress.mockReset().mockResolvedValue(undefined);
    mockClearDownloadItemResumeState.mockReset().mockResolvedValue(true);
    jest
      .mocked(filterDownloadItemsForActiveAccount)
      .mockImplementation((items: DownloadQueueItem[]) => items);
    mockSha256File.mockImplementation(
      (...args: Parameters<typeof import('./fileSha256').sha256File>) =>
        jest.requireActual('./fileSha256').sha256File(...args),
    );
  });

  it('starts idle', () => {
    const worker = new DownloadQueueWorker(async () => ({
      url: 'https://example.com/x.mp3',
      ext: 'mp3',
    }));
    expect(worker.getState()).toBe('idle');
  });

  it('enqueueAdditional appends while downloading and de-dupes active/queued ids', async () => {
    let resolveFirst!: (value: ReturnType<typeof ok>) => void;
    const firstPending = new Promise<ReturnType<typeof ok>>(resolve => {
      resolveFirst = resolve;
    });
    const createSpy = jest
      .spyOn(FileSystem, 'createDownloadResumable')
      .mockImplementation(
        (_url, dest) =>
          ({
            downloadAsync: jest.fn().mockImplementation(async () => {
              if (dest.includes('item-1')) {
                await firstPending;
              }
              await FileSystem.writeAsStringAsync(dest, 'mock-bytes');
              return ok(dest);
            }),
            pauseAsync: jest.fn(),
            resumeAsync: jest.fn(),
          } as unknown as FileSystem.DownloadResumable),
      );

    const worker = new DownloadQueueWorker(async () => ({
      url: 'https://example.com/x.mp3',
      ext: 'mp3',
    }));
    const startPromise = worker.start([makeItem({ id: 'item-1' })]);
    await flushMicrotasks();

    worker.enqueueAdditional([
      makeItem({ id: 'item-1' }),
      makeItem({ id: 'item-2', label: 'Draft' }),
    ]);
    resolveFirst(ok('file:///docs/downloads/1/item-1.mp3'));
    await startPromise;

    expect(createSpy).toHaveBeenCalled();
    expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
      'item-2',
      expect.any(String),
      expect.any(Number),
    );
  });

  it('dropItems during deferred resolver cancels shifted item; re-enqueue completes once', async () => {
    let resolveDraft!: (value: { url: string; ext: string }) => void;
    const draftResolverPending = new Promise<{ url: string; ext: string }>(
      resolve => {
        resolveDraft = resolve;
      },
    );
    let draftResolveCount = 0;
    const resolver = jest
      .fn()
      .mockImplementation(async (item: DownloadQueueItem) => {
        if (item.id === 'draft-resolving') {
          draftResolveCount += 1;
          if (draftResolveCount === 1) {
            return draftResolverPending;
          }
          return { url: 'https://example.com/draft-retry.mp3', ext: 'mp3' };
        }
        return { url: 'https://example.com/pfo.mp3', ext: 'mp3' };
      });
    const createSpy = spyResumable();

    const worker = new DownloadQueueWorker(resolver);
    const startPromise = worker.start([
      makeItem({ id: 'draft-resolving', label: 'Draft audio' }),
      makeItem({ id: 'pfo-unrelated', label: 'PFO audio', tier: 2 }),
    ]);
    await flushMicrotasks();
    await flushMicrotasks();

    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'draft-resolving' }),
      { signal: expect.any(AbortSignal) },
    );
    expect(createSpy).not.toHaveBeenCalled();

    // Stage-exit purge while resolver is still pending — active is null.
    await worker.dropItems(['draft-resolving']);
    worker.enqueueAdditional([
      makeItem({ id: 'draft-resolving', label: 'Draft audio' }),
    ]);

    // Stale first resolver result must not complete the dropped claim.
    resolveDraft({ url: 'https://example.com/draft.mp3', ext: 'mp3' });
    await startPromise;
    await flushMicrotasks();
    await flushMicrotasks();

    expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
      'pfo-unrelated',
      expect.any(String),
      expect.any(Number),
    );
    const completedIds = mockMarkDownloadItemCompleted.mock.calls.map(
      call => call[0],
    );
    expect(completedIds.filter(id => id === 'draft-resolving')).toHaveLength(1);
    expect(completedIds).toContain('pfo-unrelated');
    // First (cancelled) resolver must not be the completion path; second run completes.
    expect(draftResolveCount).toBeGreaterThanOrEqual(2);
  });

  it('enqueueAdditional de-dupes the resolving (pre-active) item id', async () => {
    let resolveDraft!: (value: { url: string; ext: string }) => void;
    const draftResolverPending = new Promise<{ url: string; ext: string }>(
      resolve => {
        resolveDraft = resolve;
      },
    );
    const resolver = jest
      .fn()
      .mockImplementation(async () => draftResolverPending);
    spyResumable();

    const worker = new DownloadQueueWorker(resolver);
    const startPromise = worker.start([makeItem({ id: 'draft-resolving' })]);
    await flushMicrotasks();
    await flushMicrotasks();

    worker.enqueueAdditional([
      makeItem({ id: 'draft-resolving' }),
      makeItem({ id: 'item-extra' }),
    ]);

    resolveDraft({ url: 'https://example.com/x.mp3', ext: 'mp3' });
    await startPromise;

    expect(
      resolver.mock.calls.filter(c => c[0].id === 'draft-resolving'),
    ).toHaveLength(1);
    expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
      'item-extra',
      expect.any(String),
      expect.any(Number),
    );
  });

  it('dropItems removes pending ids and does not clear unrelated paused state', async () => {
    const worker = new DownloadQueueWorker(async () => ({
      url: 'https://example.com/x.mp3',
      ext: 'mp3',
    }));
    // Seed a paused session with a pending second item via private state through start+pause.
    let resolveDownload!: (value: ReturnType<typeof ok>) => void;
    const pending = new Promise<ReturnType<typeof ok>>(resolve => {
      resolveDownload = resolve;
    });
    jest.spyOn(FileSystem, 'createDownloadResumable').mockImplementation(
      (_url, dest) =>
        ({
          downloadAsync: jest.fn().mockImplementation(async () => {
            await pending;
            await FileSystem.writeAsStringAsync(dest, 'mock-bytes');
            return ok(dest);
          }),
          pauseAsync: jest.fn().mockResolvedValue({
            url: 'https://example.com/x.mp3',
            fileUri: dest,
            options: {},
            resumeData: 'resume-token',
          }),
          resumeAsync: jest.fn(),
        } as unknown as FileSystem.DownloadResumable),
    );

    const startPromise = worker.start([
      makeItem({ id: 'item-1' }),
      makeItem({ id: 'item-2' }),
    ]);
    await flushMicrotasks();
    await worker.pause('user');
    await worker.dropItems(['item-2']);
    expect(worker.getState()).toBe('paused');
    resolveDownload(ok('file:///docs/downloads/1/item-1.mp3'));
    await startPromise;
  });

  it('downloads image rows as binary even when serializedContent is present', async () => {
    spyResumable();
    const resolver = jest
      .fn()
      .mockResolvedValue({ url: 'https://example.com/img.png', ext: 'png' });

    const worker = new DownloadQueueWorker(resolver);
    await worker.start([
      makeItem({
        id: 'ref-img-1',
        kind: 'image',
        resourceName: 'Reference Images',
        label: 'Genesis 1',
        fileExt: 'png',
        serializedContent: '<svg />',
      }),
    ]);

    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ref-img-1', kind: 'image' }),
      { signal: expect.any(AbortSignal) },
    );
    expect(mockDownloadResourcePath).toHaveBeenCalledWith(
      1,
      'ref-img-1',
      'png',
    );
    expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
      'ref-img-1',
      'file:///docs/downloads/1/ref-img-1.png',
      expect.any(Number),
    );
  });

  it('processes a single item end to end and returns to idle', async () => {
    spyResumable();
    const resolver = jest
      .fn()
      .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

    const worker = new DownloadQueueWorker(resolver);
    await worker.start([makeItem()]);

    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'item-1' }),
      { signal: expect.any(AbortSignal) },
    );
    expect(mockEnsureDownloadsDir).toHaveBeenCalledWith(1);
    expect(mockDownloadResourcePath).toHaveBeenCalledWith(1, 'item-1', 'mp3');
    expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
      'item-1',
      'file:///docs/downloads/1/item-1.mp3',
      expect.any(Number),
    );
    expect(worker.getState()).toBe('idle');
  });

  describe('result validation (#886)', () => {
    const dest = 'file:///docs/downloads/1/item-1.mp3';

    it('does not publish a 403 error body as a completed download; re-resolves once, then fails', async () => {
      const downloadAsync = jest.fn().mockImplementation(async () => {
        await FileSystem.writeAsStringAsync(dest, '<Error>Expired</Error>');
        return {
          uri: dest,
          status: 403,
          headers: { 'content-type': 'application/xml' },
        };
      });
      spyResumable({ downloadAsync });
      const resolver = jest
        .fn()
        .mockResolvedValueOnce({ url: 'https://s3/x?sig=old', ext: 'mp3' })
        .mockResolvedValueOnce({ url: 'https://s3/x?sig=new', ext: 'mp3' });

      const worker = new DownloadQueueWorker(resolver);
      await worker.start([makeItem({ kind: 'audio' })]);

      // Fresh URL requested exactly once after the rejected body.
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(downloadAsync).toHaveBeenCalledTimes(2);
      expect(mockClearDownloadItemResumeState).toHaveBeenCalledWith('item-1');
      expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemFailed).toHaveBeenCalledTimes(1);
      // Rejected bytes are never left on disk.
      expect((await FileSystem.getInfoAsync(dest)).exists).toBe(false);
      expect(worker.getState()).toBe('idle');
    });

    it('restarts from scratch when the server ignores Range on resume, then completes', async () => {
      // Partial bytes on disk from a previous session.
      await FileSystem.writeAsStringAsync(dest, 'part');
      const resumeAsync = jest.fn().mockImplementation(async () => {
        // Server ignored Range: full 200 body appended onto the partial.
        await FileSystem.writeAsStringAsync(dest, 'part' + 'mock-bytes');
        return { uri: dest, status: 200, headers: { 'content-length': '10' } };
      });
      const downloadAsync = jest.fn().mockImplementation(async () => {
        await FileSystem.writeAsStringAsync(dest, 'mock-bytes');
        return { uri: dest, status: 200, headers: { 'content-length': '10' } };
      });
      spyResumable({ downloadAsync, resumeAsync });

      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      await worker.start([
        makeItem({
          kind: 'audio',
          resourceName: 'Draft Chapter',
          bytesTotal: 10,
          localFilePath: dest,
          resumeData: JSON.stringify({ fileUri: dest, resumeData: '4' }),
        }),
      ]);

      expect(resumeAsync).toHaveBeenCalledTimes(1);
      expect(downloadAsync).toHaveBeenCalledTimes(1);
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
        'item-1',
        dest,
        10,
      );
    });

    it('accepts a resumed 206 whose Content-Range matches the local offset and expected total', async () => {
      await FileSystem.writeAsStringAsync(dest, 'part');
      const resumeAsync = jest.fn().mockImplementation(async () => {
        await FileSystem.writeAsStringAsync(dest, 'part' + 'mock-b');
        return {
          uri: dest,
          status: 206,
          headers: { 'content-range': 'bytes 4-9/10', 'content-length': '6' },
        };
      });
      spyResumable({ downloadAsync: jest.fn(), resumeAsync });

      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      await worker.start([
        makeItem({
          kind: 'audio',
          resourceName: 'Draft Chapter',
          bytesTotal: 10,
          localFilePath: dest,
          resumeData: JSON.stringify({ fileUri: dest, resumeData: '4' }),
        }),
      ]);

      expect(mockClearDownloadItemResumeState).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
        'item-1',
        dest,
        10,
      );
    });

    it('rejects a size mismatch against the manifest and an HTML body for audio', async () => {
      const downloadAsync = jest
        .fn()
        .mockImplementationOnce(async () => {
          await FileSystem.writeAsStringAsync(dest, 'mock-bytes');
          return {
            uri: dest,
            status: 200,
            headers: { 'content-length': '10' },
          };
        })
        .mockImplementationOnce(async () => {
          await FileSystem.writeAsStringAsync(dest, '<html>captive</html>');
          return {
            uri: dest,
            status: 200,
            headers: { 'content-type': 'text/html' },
          };
        });
      spyResumable({ downloadAsync });

      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      // Draft take says 12 bytes (exact); both attempts are rejected.
      await worker.start([
        makeItem({
          kind: 'audio',
          resourceName: 'Draft Chapter',
          bytesTotal: 12,
        }),
      ]);

      expect(downloadAsync).toHaveBeenCalledTimes(2);
      expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemFailed).toHaveBeenCalledWith('item-1');
      expect(mockWorkerLog.warn).toHaveBeenCalledWith(
        'Download result rejected',
        expect.objectContaining({
          reason: 'restart: Content-Length 10 != expected 12',
        }),
      );
      expect(mockWorkerLog.warn).toHaveBeenCalledWith(
        'Download result rejected',
        expect.objectContaining({
          reason: 'restart: non-audio body (text/html)',
        }),
      );
    });

    it('does not count a clean restart against a different item', async () => {
      let call = 0;
      jest.spyOn(FileSystem, 'createDownloadResumable').mockImplementation(
        (_url, destPath) =>
          ({
            downloadAsync: jest.fn().mockImplementation(async () => {
              call += 1;
              if (call === 1) {
                await FileSystem.writeAsStringAsync(destPath, 'oops');
                return { uri: destPath, status: 403, headers: {} };
              }
              await FileSystem.writeAsStringAsync(destPath, 'mock-bytes');
              return { uri: destPath, status: 200, headers: {} };
            }),
            pauseAsync: jest.fn(),
            resumeAsync: jest.fn(),
          } as unknown as FileSystem.DownloadResumable),
      );

      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      await worker.start([
        makeItem({ id: 'item-1', kind: 'audio' }),
        makeItem({ id: 'item-2', kind: 'audio' }),
      ]);

      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemCompleted).toHaveBeenCalledTimes(2);
    });

    it('rejects a same-size audio body whose digest differs from the manifest', async () => {
      spyResumable();
      const resolver = jest.fn(
        async (
          _item: DownloadQueueItem,
          _options?: { forceRefresh?: boolean },
        ) => ({
          url: 'https://example.test/audio',
          ext: 'm4a',
          expectedBytes: 10,
        }),
      );
      const worker = new DownloadQueueWorker(resolver);
      await worker.start([
        makeItem({
          serializedContent: JSON.stringify({
            expectedContentHash: 'a'.repeat(64),
          }),
        }),
      ]);
      expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemFailed).toHaveBeenCalledTimes(1);
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(resolver.mock.calls[1]?.[1]).toMatchObject({ forceRefresh: true });
    });

    it('does not enforce advisory catalogue sizes (non-draft items) against the response', async () => {
      spyResumable({
        downloadAsync: jest.fn().mockImplementation(async () => {
          await FileSystem.writeAsStringAsync(dest, 'mock-bytes');
          return {
            uri: dest,
            status: 200,
            headers: { 'content-length': '10' },
          };
        }),
      });
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      // Aquifer-advertised size differs from what the CDN actually serves.
      await worker.start([makeItem({ kind: 'audio', bytesTotal: 123456 })]);

      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
        'item-1',
        dest,
        10,
      );
    });

    it('fails a 5xx immediately without spending a restart', async () => {
      const downloadAsync = jest.fn().mockImplementation(async () => {
        await FileSystem.writeAsStringAsync(dest, 'Internal Server Error');
        return { uri: dest, status: 500, headers: {} };
      });
      spyResumable({ downloadAsync });
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      await worker.start([makeItem({ kind: 'audio' })]);

      expect(downloadAsync).toHaveBeenCalledTimes(1);
      expect(mockClearDownloadItemResumeState).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemFailed).toHaveBeenCalledWith('item-1');
      expect((await FileSystem.getInfoAsync(dest)).exists).toBe(false);
    });

    it('restarts a rejected result that came through resume()', async () => {
      const downloadAsync = jest
        .fn()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockImplementationOnce(async () => {
          await FileSystem.writeAsStringAsync(dest, 'mock-bytes');
          return { uri: dest, status: 200, headers: {} };
        });
      const resumeAsync = jest.fn().mockImplementation(async () => {
        await FileSystem.writeAsStringAsync(dest, '<Error>Expired</Error>');
        return { uri: dest, status: 403, headers: {} };
      });
      spyResumable({ downloadAsync, resumeAsync });
      const worker = new DownloadQueueWorker(
        async () => ({ url: 'https://example.com/x.mp3', ext: 'mp3' }),
        async () => true,
      );
      void worker.start([makeItem({ kind: 'audio' })]);
      await flushMicrotasks();
      await flushMicrotasks();
      await worker.pause('transport');
      await worker.resume();
      await flushMicrotasks();
      await flushMicrotasks();

      expect(resumeAsync).toHaveBeenCalledTimes(1);
      expect(mockClearDownloadItemResumeState).toHaveBeenCalledWith('item-1');
      expect(downloadAsync).toHaveBeenCalledTimes(2);
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
        'item-1',
        dest,
        10,
      );
    });

    it('does not re-queue or write when cancel() lands during a restart', async () => {
      let releaseDelete!: () => void;
      const deleteGate = new Promise<void>(resolve => {
        releaseDelete = resolve;
      });
      const deleteSpy = jest
        .spyOn(FileSystem, 'deleteAsync')
        .mockImplementation(async () => {
          await deleteGate;
        });
      const createSpy = spyResumable({
        downloadAsync: jest.fn().mockImplementation(async () => {
          await FileSystem.writeAsStringAsync(dest, 'oops');
          return { uri: dest, status: 403, headers: {} };
        }),
      });
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      const run = worker.start([makeItem({ kind: 'audio' })]);
      await flushMicrotasks();
      await flushMicrotasks();
      // restartOrFail is now blocked inside deleteAsync; user cancels.
      await worker.cancel();
      releaseDelete();
      await run;
      deleteSpy.mockRestore();

      expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
        'item-1',
        undefined,
      );
      expect(mockClearDownloadItemResumeState).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(worker.getState()).toBe('idle');
      expect(worker.hasInterruptedPause('item-1')).toBe(true);
    });

    it('does not resurrect a dropped item when dropItems() lands during a restart', async () => {
      let releaseDelete!: () => void;
      const deleteGate = new Promise<void>(resolve => {
        releaseDelete = resolve;
      });
      const deleteSpy = jest
        .spyOn(FileSystem, 'deleteAsync')
        .mockImplementation(async () => {
          await deleteGate;
        });
      let attempts = 0;
      const createSpy = jest
        .spyOn(FileSystem, 'createDownloadResumable')
        .mockImplementation(
          (_url, destPath) =>
            ({
              downloadAsync: jest.fn().mockImplementation(async () => {
                attempts += 1;
                if (destPath === dest) {
                  await FileSystem.writeAsStringAsync(destPath, 'oops');
                  return { uri: destPath, status: 403, headers: {} };
                }
                await FileSystem.writeAsStringAsync(destPath, 'mock-bytes');
                return { uri: destPath, status: 200, headers: {} };
              }),
              pauseAsync: jest.fn().mockResolvedValue({
                url: 'https://example.com/x.mp3',
                fileUri: destPath,
                options: {},
                resumeData: 'r',
              }),
              resumeAsync: jest.fn(),
            } as unknown as FileSystem.DownloadResumable),
        );
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      const run = worker.start([
        makeItem({ id: 'item-1', kind: 'audio' }),
        makeItem({ id: 'item-2', kind: 'audio' }),
      ]);
      await flushMicrotasks();
      await flushMicrotasks();
      // item-1 is mid-restart (blocked in deleteAsync); it gets purged.
      await worker.dropItems(['item-1']);
      releaseDelete();
      await run;
      await flushMicrotasks();
      deleteSpy.mockRestore();

      expect(mockClearDownloadItemResumeState).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      // item-1 never came back: only item-2 completed, exactly once.
      expect(mockMarkDownloadItemCompleted).toHaveBeenCalledTimes(1);
      expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
        'item-2',
        expect.any(String),
        expect.any(Number),
      );
      expect(createSpy.mock.calls.filter(c => c[1] === dest)).toHaveLength(1);
      expect(attempts).toBe(2);
    });

    it('marks an inline text item failed (no restart) when the local write produced nothing', async () => {
      const writeSpy = jest
        .spyOn(FileSystem, 'writeAsStringAsync')
        .mockResolvedValue(undefined);
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.json',
        ext: 'json',
      }));
      await worker.start([
        makeItem({ kind: 'text', serializedContent: '{"type":"doc"}' }),
      ]);
      writeSpy.mockRestore();

      expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
      expect(mockClearDownloadItemResumeState).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemFailed).toHaveBeenCalledWith('item-1');
      expect(worker.getState()).toBe('idle');
    });
  });

  it('processes multiple items sequentially, one at a time', async () => {
    spyResumable();
    const resolver = jest
      .fn()
      .mockResolvedValueOnce({ url: 'https://example.com/a.mp3', ext: 'mp3' })
      .mockResolvedValueOnce({ url: 'https://example.com/b.txt', ext: 'txt' });

    const worker = new DownloadQueueWorker(resolver);
    await worker.start([
      makeItem({ id: 'item-1' }),
      makeItem({ id: 'item-2', tier: 2 }),
    ]);

    expect(resolver).toHaveBeenCalledTimes(2);
    expect(mockMarkDownloadItemCompleted).toHaveBeenNthCalledWith(
      1,
      'item-1',
      expect.any(String),
      expect.any(Number),
    );
    expect(mockMarkDownloadItemCompleted).toHaveBeenNthCalledWith(
      2,
      'item-2',
      expect.any(String),
      expect.any(Number),
    );
  });

  it('marks an item failed and continues to the next item when the resolver rejects', async () => {
    spyResumable();
    const resolver = jest
      .fn()
      .mockRejectedValueOnce(new Error('no manifest yet'))
      .mockResolvedValueOnce({ url: 'https://example.com/b.txt', ext: 'txt' });

    const worker = new DownloadQueueWorker(resolver);
    await worker.start([
      makeItem({ id: 'item-1' }),
      makeItem({ id: 'item-2' }),
    ]);

    expect(mockMarkDownloadItemFailed).toHaveBeenCalledWith('item-1');
    expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
      'item-2',
      expect.any(String),
      expect.any(Number),
    );
  });

  it('marks an item failed when downloadAsync itself rejects', async () => {
    spyResumable({
      downloadAsync: jest.fn().mockRejectedValue(new Error('network error')),
    });
    const resolver = jest
      .fn()
      .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

    const worker = new DownloadQueueWorker(resolver);
    await worker.start([makeItem()]);

    expect(mockMarkDownloadItemFailed).toHaveBeenCalledWith('item-1');
    expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
  });

  it('reports fractional progress via updateDownloadItemProgress as bytes arrive', async () => {
    let capturedProgressCallback:
      | ((progress: {
          totalBytesWritten: number;
          totalBytesExpectedToWrite: number;
        }) => void)
      | undefined;

    let finishDownload!: () => void;
    jest
      .spyOn(FileSystem, 'createDownloadResumable')
      .mockImplementation((_url, dest, _opts, onProgress) => {
        capturedProgressCallback = onProgress;
        return {
          downloadAsync: jest.fn().mockImplementation(async () => {
            await new Promise<void>(resolve => {
              finishDownload = resolve;
            });
            await FileSystem.writeAsStringAsync(dest, 'mock-bytes');
            return ok(dest);
          }),
          pauseAsync: jest.fn(),
          resumeAsync: jest.fn(),
        } as unknown as FileSystem.DownloadResumable;
      });
    const resolver = jest
      .fn()
      .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

    const worker = new DownloadQueueWorker(resolver);
    const startPromise = worker.start([makeItem()]);

    await flushMicrotasks();

    capturedProgressCallback?.({
      totalBytesWritten: 300,
      totalBytesExpectedToWrite: 1000,
    });
    expect(mockUpdateDownloadItemProgress).toHaveBeenCalledWith('item-1', 0.3);

    expect(finishDownload).toBeDefined();
    finishDownload();
    await startPromise;
  });

  describe('pause / resume', () => {
    it('pause suspends the active resumable and sets state to paused', async () => {
      let resolveDownload!: (value: ReturnType<typeof ok>) => void;
      const pending = new Promise<ReturnType<typeof ok>>(resolve => {
        resolveDownload = resolve;
      });
      const pauseAsync = jest.fn().mockResolvedValue({
        url: 'https://example.com/x.mp3',
        fileUri: 'file:///docs/downloads/1/item-1.mp3',
        options: {},
        resumeData: 'resume-token',
      });
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(pending),
        pauseAsync,
      });

      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

      const worker = new DownloadQueueWorker(resolver);
      const startPromise = worker.start([makeItem()]);

      await flushMicrotasks();
      await flushMicrotasks();

      await worker.pause();

      expect(pauseAsync).toHaveBeenCalled();
      expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
        'item-1',
        expect.stringContaining('resume-token'),
      );
      expect(worker.getState()).toBe('paused');

      resolveDownload(ok('file:///docs/downloads/1/item-1.mp3'));
      await startPromise;
    });

    it('resume continues the active resumable and completes the item', async () => {
      const resumeAsync = jest.fn().mockImplementation(async () => {
        await FileSystem.writeAsStringAsync(
          'file:///docs/downloads/1/item-1.mp3',
          'mock-bytes',
        );
        return okResumed('file:///docs/downloads/1/item-1.mp3');
      });
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        resumeAsync,
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

      const worker = new DownloadQueueWorker(resolver);
      void worker.start([makeItem()]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.pause();
      expect(worker.getState()).toBe('paused');

      await worker.resume();

      expect(resumeAsync).toHaveBeenCalled();
      expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
        'item-1',
        'file:///docs/downloads/1/item-1.mp3',
        expect.any(Number),
      );
      expect(worker.getState()).toBe('idle');
    });

    it('does not start a persisted resume after cancellation wins during file stat', async () => {
      let release!: (value: FileSystem.FileInfo) => void;
      const stat = jest.spyOn(FileSystem, 'getInfoAsync').mockReturnValue(
        new Promise(resolve => {
          release = resolve;
        }),
      );
      const resumeAsync = jest.fn().mockResolvedValue(null);
      spyResumable({
        resumeAsync,
        pauseAsync: jest
          .fn()
          .mockRejectedValue(new Error('No download object available')),
      });
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.test/audio',
        ext: 'm4a',
      }));
      const running = worker.start([
        makeItem({
          status: 'paused',
          resumeData: JSON.stringify({ resumeData: '4' }),
        }),
      ]);
      await flushMicrotasks();
      expect(stat).toHaveBeenCalled();
      await worker.cancel();
      release({
        exists: true,
        isDirectory: false,
        size: 4,
        uri: 'file:///a',
        modificationTime: 1,
      });
      await running;
      expect(resumeAsync).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
      stat.mockRestore();
    });

    it('does not mark a cancelled item failed when resumeAsync rejects after cancel()', async () => {
      // Mirror processNext(): if cancel() runs while resumeAsync() is in flight
      // and then rejects, the catch must not overwrite 'cancelled' with 'failed'.
      let rejectResume!: (reason?: unknown) => void;
      const pendingResume = new Promise<ReturnType<typeof ok>>((_, reject) => {
        rejectResume = reject;
      });
      const pauseAsync = jest.fn().mockResolvedValue({
        url: 'https://example.com/x.mp3',
        fileUri: 'file:///docs/downloads/1/item-1.mp3',
        options: {},
        resumeData: 'resume-token',
      });
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        pauseAsync,
        resumeAsync: jest.fn().mockReturnValue(pendingResume),
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

      const worker = new DownloadQueueWorker(resolver);
      void worker.start([makeItem()]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.pause();
      const resumePromise = worker.resume();
      await flushMicrotasks();

      await worker.cancel();
      rejectResume(new Error('resume aborted'));
      await resumePromise;

      expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
        'item-1',
        expect.stringContaining('resume-token'),
      );
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
    });

    it('pause is a no-op when nothing is active', async () => {
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      await worker.pause();
      expect(worker.getState()).toBe('idle');
    });

    it('resume is a no-op when not paused', async () => {
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      await worker.resume();
      expect(worker.getState()).toBe('idle');
    });
  });

  describe('cancel', () => {
    it('pauses the active transfer, retains no queue, and sets state to cancelled', async () => {
      const pauseAsync = jest.fn().mockResolvedValue({
        url: 'https://example.com/x.mp3',
        fileUri: 'file:///docs/downloads/1/item-1.mp3',
        options: {},
        resumeData: 'resume-token',
      });
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        pauseAsync,
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

      const worker = new DownloadQueueWorker(resolver);
      void worker.start([makeItem(), makeItem({ id: 'item-2' })]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.cancel();

      expect(pauseAsync).toHaveBeenCalled();
      expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
        'item-1',
        expect.stringContaining('resume-token'),
      );
      expect(worker.getState()).toBe('idle');
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
    });

    it('does not error-log when pauseAsync on cancel reports missing native download object', async () => {
      // #793: Expo FS pauseAsync can reject with
      // "No download object available" while cancel still completes benignly.
      const pauseAsync = jest
        .fn()
        .mockRejectedValue(
          new Error(
            "Call to function 'ExponentFileSystem.downloadResumablePauseAsync' has been rejected.\n→ Caused by: java.io.IOException: No download object available",
          ),
        );
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        pauseAsync,
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

      const worker = new DownloadQueueWorker(resolver);
      void worker.start([makeItem()]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.cancel();

      expect(pauseAsync).toHaveBeenCalled();
      expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
        'item-1',
        undefined,
      );
      expect(worker.getState()).toBe('idle');
      expect(mockWorkerLog.error).not.toHaveBeenCalled();
      expect(mockWorkerLog.info).toHaveBeenCalledWith(
        expect.stringMatching(/native download object/i),
        expect.objectContaining({ itemId: 'item-1' }),
      );
    });

    it('still error-logs genuine pauseAsync failures during cancel', async () => {
      const pauseAsync = jest
        .fn()
        .mockRejectedValue(new Error('ENOSPC: no space left on device'));
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        pauseAsync,
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

      const worker = new DownloadQueueWorker(resolver);
      void worker.start([makeItem()]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.cancel();

      expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
        'item-1',
        undefined,
      );
      expect(mockWorkerLog.error).toHaveBeenCalledWith(
        'Failed to pause on cancel',
        expect.objectContaining({ itemId: 'item-1' }),
      );
    });

    it('cancel after pause reuses saved pause state without calling pauseAsync again', async () => {
      const pauseAsync = jest.fn().mockResolvedValue({
        url: 'https://example.com/x.mp3',
        fileUri: 'file:///docs/downloads/1/item-1.mp3',
        options: {},
        resumeData: 'resume-token',
      });
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        pauseAsync,
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

      const worker = new DownloadQueueWorker(resolver);
      void worker.start([makeItem()]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.pause();
      expect(pauseAsync).toHaveBeenCalledTimes(1);

      await worker.cancel();

      expect(pauseAsync).toHaveBeenCalledTimes(1);
      expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
        'item-1',
        expect.stringContaining('resume-token'),
      );
      expect(worker.getState()).toBe('idle');
    });

    it('does not mark a cancelled item completed when downloadAsync settles after cancel() already reset state to idle', async () => {
      // Regression test for a race: calling pauseAsync() inside cancel()
      // can cause the in-flight downloadAsync() to settle around the same
      // time cancel() finishes and flips `state` back to 'idle'. If the
      // pending download's completion handler only checked
      // `this.state === 'cancelled'`, it could lose that race and mark a
      // cancelled item 'completed' instead of leaving it 'cancelled' — which
      // is why re-downloading it afterwards silently did nothing (#147 QA).
      let resolveDownload!: (value: ReturnType<typeof ok>) => void;
      const pending = new Promise<ReturnType<typeof ok>>(resolve => {
        resolveDownload = resolve;
      });
      const pauseAsync = jest.fn().mockResolvedValue({
        url: 'https://example.com/x.mp3',
        fileUri: 'file:///docs/downloads/1/item-1.mp3',
        options: {},
        resumeData: 'resume-token',
      });
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(pending),
        pauseAsync,
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

      const worker = new DownloadQueueWorker(resolver);
      const startPromise = worker.start([makeItem()]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.cancel();
      expect(worker.getState()).toBe('idle');

      // Simulate the native downloadAsync() finally settling after cancel()
      // has already run to completion — the exact ordering this fix guards
      // against.
      resolveDownload(ok('file:///docs/downloads/1/item-1.mp3'));
      await startPromise;

      expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
        'item-1',
        expect.stringContaining('resume-token'),
      );
      expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
    });

    it('cancel with nothing active still transitions state and clears the queue', async () => {
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      await worker.cancel();
      expect(worker.getState()).toBe('idle');
    });
  });

  describe('suspendForAccountSwitch (#1048)', () => {
    const pauseState = {
      url: 'https://example.com/x.mp3',
      fileUri: 'file:///docs/downloads/1/item-1.mp3',
      options: {},
      resumeData: 'resume-token',
    };

    it('pauses the active transfer with resume data, never cancels, and returns to idle', async () => {
      const pauseAsync = jest.fn().mockResolvedValue(pauseState);
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        pauseAsync,
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
      const worker = new DownloadQueueWorker(resolver);
      void worker.start([
        makeItem({ userId: 7 }),
        makeItem({ id: 'item-2', userId: 7 }),
      ]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.suspendForAccountSwitch();

      expect(pauseAsync).toHaveBeenCalledTimes(1);
      expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
        'item-1',
        expect.stringContaining('resume-token'),
      );
      expect(mockMarkDownloadItemCancelled).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(worker.getState()).toBe('idle');
      // The queued sibling was dropped from memory, not from the DB.
      expect(resolver).toHaveBeenCalledTimes(1);
    });

    it('lets the next account start immediately after the suspension', async () => {
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
      const worker = new DownloadQueueWorker(resolver);
      void worker.start([makeItem({ userId: 7 })]);
      await flushMicrotasks();
      await flushMicrotasks();
      await worker.suspendForAccountSwitch();

      void worker.start([makeItem({ id: 'b-1', userId: 8 })]);
      await flushMicrotasks();
      await flushMicrotasks();

      expect(worker.getState()).toBe('downloading');
      expect(resolver).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'b-1', userId: 8 }),
        expect.anything(),
      );
    });

    it('does not mark the previous account item completed when its download settles late', async () => {
      let resolveDownload!: (value: ReturnType<typeof ok>) => void;
      const pending = new Promise<ReturnType<typeof ok>>(resolve => {
        resolveDownload = resolve;
      });
      const downloadAsync = jest.fn().mockReturnValue(pending);
      spyResumable({
        downloadAsync,
        pauseAsync: jest.fn().mockResolvedValue(pauseState),
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
      const worker = new DownloadQueueWorker(resolver);
      const startPromise = worker.start([
        makeItem({ userId: 7 }),
        makeItem({ id: 'item-2', userId: 7 }),
      ]);
      await flushMicrotasks();
      await flushMicrotasks();

      expect(downloadAsync).toHaveBeenCalledTimes(1);
      await worker.suspendForAccountSwitch();
      expect(worker.getState()).toBe('idle');

      const path = 'file:///docs/downloads/1/item-1.mp3';
      await FileSystem.writeAsStringAsync(path, 'valid-file');
      resolveDownload(ok(path));
      await startPromise;
      await flushMicrotasks();

      expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      // The late completion must not advance into the old account's queue.
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(worker.getState()).toBe('idle');
    });

    it('does not fail the item when the transfer rejects after suspension', async () => {
      let rejectDownload!: (error: Error) => void;
      const pending = new Promise<ReturnType<typeof ok>>((_resolve, reject) => {
        rejectDownload = reject;
      });
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(pending),
        pauseAsync: jest.fn().mockResolvedValue(pauseState),
      });
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      const startPromise = worker.start([makeItem({ userId: 7 })]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.suspendForAccountSwitch();
      rejectDownload(new Error('paused'));
      await startPromise;

      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemCancelled).not.toHaveBeenCalled();
    });

    it('returns an interrupted inline download to a resumable state', async () => {
      let beginWrite!: () => void;
      let finishWrite!: () => void;
      const began = new Promise<void>(resolve => {
        beginWrite = resolve;
      });
      const write = jest
        .spyOn(FileSystem, 'writeAsStringAsync')
        .mockImplementationOnce(
          () =>
            new Promise<void>(resolve => {
              finishWrite = resolve;
              beginWrite();
            }),
        );
      try {
        const worker = new DownloadQueueWorker(async () => ({
          url: 'https://example.com/x.mp3',
          ext: 'mp3',
        }));
        const running = worker.start([
          makeItem({
            userId: 7,
            kind: 'text',
            serializedContent: '{}',
          }),
        ]);
        await began;
        expect(mockMarkDownloadItemDownloading).toHaveBeenCalledWith('item-1');
        await worker.suspendForAccountSwitch();
        expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
          'item-1',
          undefined,
        );
        finishWrite();
        await running;
        expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
      } finally {
        write.mockRestore();
      }
    });

    it.each([true, false])(
      'ignores an old transfer error after a switch (transport allowed: %s)',
      async canTransfer => {
        let releaseTransport!: (value: boolean) => void;
        let beginTransport!: () => void;
        const transportRecheck = new Promise<void>(resolve => {
          beginTransport = resolve;
        });
        const transport = jest
          .fn()
          .mockResolvedValue(true)
          .mockResolvedValueOnce(true)
          .mockImplementationOnce(
            () =>
              new Promise<boolean>(resolve => {
                releaseTransport = resolve;
                beginTransport();
              }),
          );
        const downloadAsync = jest
          .fn()
          .mockRejectedValueOnce(new Error('old download'))
          .mockImplementation(() => new Promise(() => {}));
        spyResumable({ downloadAsync });
        const worker = new DownloadQueueWorker(
          async () => ({
            url: 'https://example.com/x.mp3',
            ext: 'mp3',
          }),
          transport,
        );
        const old = worker.start([makeItem({ userId: 7 })]);
        await transportRecheck;
        await worker.suspendForAccountSwitch();
        void worker.start([makeItem({ id: 'b-1', userId: 8 })]);
        await flushMicrotasks();
        expect(downloadAsync).toHaveBeenCalledTimes(2);
        releaseTransport(canTransfer);
        await old;
        expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
        expect(worker.getState()).toBe('downloading');
        await worker.suspendForAccountSwitch();
        expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
          'b-1',
          expect.any(String),
        );
      },
    );

    it('does not let a late pause overwrite the same item after it restarts', async () => {
      let finishPause!: (value: typeof pauseState) => void;
      const pauseAsync = jest
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              finishPause = resolve;
            }),
        )
        .mockResolvedValue(pauseState);
      const downloadAsync = jest
        .fn()
        .mockImplementation(() => new Promise(() => {}));
      spyResumable({ pauseAsync, downloadAsync });
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      void worker.start([makeItem({ userId: 7 })]);
      await flushMicrotasks();
      const oldPause = worker.pause();
      expect(pauseAsync).toHaveBeenCalledTimes(1);
      await worker.suspendForAccountSwitch();
      void worker.start([makeItem({ userId: 7 })]);
      await flushMicrotasks();
      expect(downloadAsync).toHaveBeenCalledTimes(2);
      const writes = mockMarkDownloadItemPaused.mock.calls.length;
      finishPause(pauseState);
      await oldPause;
      expect(mockMarkDownloadItemPaused).toHaveBeenCalledTimes(writes);
      expect(worker.getState()).toBe('downloading');
    });

    it('retries a failed pause write with the new native token', async () => {
      spyResumable({
        pauseAsync: jest.fn().mockResolvedValue(pauseState),
        downloadAsync: jest
          .fn()
          .mockImplementation(() => new Promise(() => {})),
      });
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      void worker.start([makeItem({ userId: 7 })]);
      await flushMicrotasks();
      mockMarkDownloadItemPaused.mockRejectedValueOnce(new Error('db locked'));
      await worker.suspendForAccountSwitch();
      const token = expect.stringContaining('resume-token');
      expect(mockMarkDownloadItemPaused).toHaveBeenNthCalledWith(
        1,
        'item-1',
        token,
      );
      expect(mockMarkDownloadItemPaused).toHaveBeenNthCalledWith(
        2,
        'item-1',
        token,
      );
      expect(worker.hasInterruptedPause('item-1')).toBe(false);
    });

    describe('late completion after suspension', () => {
      const flushMany = async () => {
        for (let i = 0; i < 6; i++) {
          await flushMicrotasks();
        }
      };

      it('does not complete or advance when suspended while handleItemComplete awaits the file stat', async () => {
        spyResumable();
        const resolver = jest
          .fn()
          .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
        let releaseStat!: (value: FileSystem.FileInfo) => void;
        const stat = jest.spyOn(FileSystem, 'getInfoAsync').mockReturnValue(
          new Promise(resolve => {
            releaseStat = resolve;
          }),
        );
        const worker = new DownloadQueueWorker(resolver);
        const running = worker.start([
          makeItem({ userId: 7 }),
          makeItem({ id: 'item-2', userId: 7 }),
        ]);
        await flushMany();
        // Transfer finished; handleItemComplete is parked on the stat.
        expect(stat).toHaveBeenCalled();
        expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();

        await worker.suspendForAccountSwitch();
        releaseStat({
          exists: true,
          isDirectory: false,
          size: 10,
          uri: 'file:///a',
          modificationTime: 1,
        });
        await running;
        await flushMany();
        stat.mockRestore();

        expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
        expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
        // The old queue's second item never started.
        expect(resolver).toHaveBeenCalledTimes(1);
        expect(worker.getState()).toBe('idle');
      });

      it('does not clear the next account’s transfer when the old completion write returns', async () => {
        let finishWrite!: () => void;
        let beginWrite!: () => void;
        const began = new Promise<void>(resolve => {
          beginWrite = resolve;
        });
        let beginNextTransfer!: () => void;
        const nextTransferStarted = new Promise<void>(resolve => {
          beginNextTransfer = resolve;
        });
        mockMarkDownloadItemCompleted.mockImplementationOnce(
          () =>
            new Promise<void>(resolve => {
              finishWrite = resolve;
              beginWrite();
            }),
        );
        const original = jest.spyOn(FileSystem, 'createDownloadResumable');
        spyResumable();
        const worker = new DownloadQueueWorker(async () => ({
          url: 'https://example.com/x.mp3',
          ext: 'mp3',
        }));
        const runningA = worker.start([makeItem({ userId: 7 })]);
        await began;

        const suspendA = worker.suspendForAccountSwitch();
        original.mockImplementation(
          (_url, dest) =>
            ({
              downloadAsync: jest.fn().mockImplementation(() => {
                beginNextTransfer();
                return new Promise(() => {});
              }),
              pauseAsync: jest
                .fn()
                .mockResolvedValue({ ...pauseState, fileUri: dest }),
            } as unknown as FileSystem.DownloadResumable),
        );
        void worker.start([makeItem({ id: 'b-1', userId: 8 })]);
        await flushMicrotasks();
        expect(mockMarkDownloadItemDownloading).not.toHaveBeenCalledWith('b-1');

        finishWrite();
        await suspendA;
        await runningA;
        await nextTransferStarted;
        expect(mockMarkDownloadItemDownloading).toHaveBeenLastCalledWith('b-1');

        await worker.suspendForAccountSwitch();
        expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
          'b-1',
          expect.any(String),
        );
      });

      it('does not complete when suspended while the draft content hash is being verified', async () => {
        spyResumable();
        const resolver = jest
          .fn()
          .mockResolvedValue({ url: 'https://example.com/x.m4a', ext: 'm4a' });
        let releaseHash!: (value: string) => void;
        mockSha256File.mockReturnValue(
          new Promise<string>(resolve => {
            releaseHash = resolve;
          }),
        );
        const worker = new DownloadQueueWorker(resolver);
        const running = worker.start([
          makeItem({
            kind: 'audio',
            userId: 7,
            serializedContent: JSON.stringify({
              expectedContentHash: 'a'.repeat(64),
            }),
          }),
          makeItem({ id: 'item-2', kind: 'audio', userId: 7 }),
        ]);
        await flushMany();
        expect(mockSha256File).toHaveBeenCalled();

        await worker.suspendForAccountSwitch();
        // Hash matches: without the fence this would publish the row.
        releaseHash('a'.repeat(64));
        await running;
        await flushMany();

        expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
        expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
        expect(resolver).toHaveBeenCalledTimes(1);
        expect(worker.getState()).toBe('idle');
      });
    });

    describe('suspend barrier and session generation', () => {
      beforeEach(() => {
        jest
          .mocked(filterDownloadItemsForActiveAccount)
          .mockImplementation((items: DownloadQueueItem[]) => items);
      });

      it('start() waits for an in-flight suspension instead of starting mid-suspend', async () => {
        let releasePause!: (value: unknown) => void;
        const pauseAsync = jest.fn().mockReturnValue(
          new Promise(resolve => {
            releasePause = resolve;
          }),
        );
        spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          pauseAsync,
        });
        const resolver = jest
          .fn()
          .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
        const worker = new DownloadQueueWorker(resolver);
        void worker.start([makeItem({ userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();

        const suspending = worker.suspendForAccountSwitch();
        const nextStart = worker.start([makeItem({ id: 'b-1', userId: 8 })]);
        await flushMicrotasks();
        await flushMicrotasks();
        // Still suspending: the next account has not been claimed yet.
        expect(resolver).toHaveBeenCalledTimes(1);
        expect(worker.getState()).not.toBe('downloading');

        releasePause({ resumeData: 'rt', url: 'u', fileUri: 'f', options: {} });
        await suspending;
        await flushMicrotasks();
        await flushMicrotasks();

        expect(resolver).toHaveBeenCalledTimes(2);
        expect(resolver).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: 'b-1', userId: 8 }),
          expect.anything(),
        );
        expect(worker.getState()).toBe('downloading');
        void nextStart;
      });

      it('start() revalidates the batch owner after the suspension barrier', async () => {
        let releasePause!: (value: unknown) => void;
        spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          pauseAsync: jest.fn().mockReturnValue(
            new Promise(resolve => {
              releasePause = resolve;
            }),
          ),
        });
        const resolver = jest
          .fn()
          .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
        const worker = new DownloadQueueWorker(resolver);
        void worker.start([makeItem({ userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();

        const suspending = worker.suspendForAccountSwitch();
        // B's start races the pause; before the barrier lifts the user is on C.
        const staleStart = worker.start([makeItem({ id: 'b-1', userId: 8 })]);
        await flushMicrotasks();
        jest
          .mocked(filterDownloadItemsForActiveAccount)
          .mockImplementation((items: DownloadQueueItem[]) =>
            items.filter(item => item.userId === 9),
          );

        releasePause({ resumeData: 'rt', url: 'u', fileUri: 'f', options: {} });
        await suspending;
        await staleStart;
        await flushMicrotasks();
        await flushMicrotasks();

        expect(resolver).toHaveBeenCalledTimes(1);
        expect(worker.getState()).toBe('idle');
      });

      it('rechecks detached manual admission after the suspension barrier', async () => {
        let release!: (value: unknown) => void;
        let downloading!: () => void;
        const started = new Promise<void>(resolve => {
          downloading = resolve;
        });
        spyResumable({
          downloadAsync: jest.fn(() => {
            downloading();
            return new Promise(() => {});
          }),
          pauseAsync: jest.fn(
            () =>
              new Promise(resolve => {
                release = resolve;
              }),
          ),
        });
        const resolver = jest
          .fn()
          .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
        const worker = new DownloadQueueWorker(resolver);
        void worker.start([makeItem({ id: 'first-a', userId: 7 })]);
        await started;
        const suspending = worker.suspendForAccountSwitch();
        let generation = 1;
        const onAdmitted = jest.fn();
        const stale = worker.start(
          [makeItem({ id: 'stale-a', userId: 7 })],
          onAdmitted,
          () => generation === 1,
        );
        generation = 3; // A → B → A while the previous suspension still holds.
        release({ resumeData: 'token', url: 'u', fileUri: 'f', options: {} });
        await suspending;
        await stale;

        expect(onAdmitted).not.toHaveBeenCalled();
        expect(resolver).toHaveBeenCalledTimes(1);
        expect(worker.getState()).toBe('idle');
      });

      it('enqueueAdditional during a suspension is applied after it settles', async () => {
        let releasePause!: (value: unknown) => void;
        spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          pauseAsync: jest.fn().mockReturnValue(
            new Promise(resolve => {
              releasePause = resolve;
            }),
          ),
        });
        const resolver = jest
          .fn()
          .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
        const worker = new DownloadQueueWorker(resolver);
        void worker.start([makeItem({ userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();

        const suspending = worker.suspendForAccountSwitch();
        worker.enqueueAdditional([makeItem({ id: 'b-1', userId: 8 })]);
        await flushMicrotasks();
        expect(resolver).toHaveBeenCalledTimes(1);

        releasePause({ resumeData: 'rt', url: 'u', fileUri: 'f', options: {} });
        await suspending;
        await flushMicrotasks();
        await flushMicrotasks();

        expect(resolver).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: 'b-1' }),
          expect.anything(),
        );
        expect(worker.getState()).toBe('downloading');
      });

      it('does not append a deferred A row to B’s already-admitted batch', async () => {
        let releasePause!: (value: unknown) => void;
        let aDownloading!: () => void;
        const aStarted = new Promise<void>(resolve => {
          aDownloading = resolve;
        });
        spyResumable({
          downloadAsync: jest.fn(() => {
            aDownloading();
            return new Promise(() => {});
          }),
          pauseAsync: jest.fn().mockReturnValue(
            new Promise(resolve => {
              releasePause = resolve;
            }),
          ),
        });
        const resolver = jest
          .fn()
          .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
        const worker = new DownloadQueueWorker(resolver);
        void worker.start([makeItem({ userId: 7 })]);
        await aStarted;

        const suspending = worker.suspendForAccountSwitch();
        // Let subsequent native attempts complete with a real test file.
        spyResumable();
        jest
          .mocked(filterDownloadItemsForActiveAccount)
          .mockImplementation((items: DownloadQueueItem[]) =>
            items.filter(item => item.userId === 8),
          );

        // Register B's start ahead of the deferred enqueue continuation.
        const admitted = jest.fn();
        const bDone = worker.start(
          [makeItem({ id: 'b-1', userId: 8 })],
          admitted,
        );
        worker.enqueueAdditional([makeItem({ id: 'a-scripture', userId: 7 })]);

        releasePause({ resumeData: 'rt', url: 'u', fileUri: 'f', options: {} });
        await suspending;
        await bDone;

        expect(admitted).toHaveBeenCalledWith([
          expect.objectContaining({ id: 'b-1' }),
        ]);
        expect(resolver).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'b-1' }),
          expect.anything(),
        );
        expect(resolver).not.toHaveBeenCalledWith(
          expect.objectContaining({ id: 'a-scripture' }),
          expect.anything(),
        );
      });

      it('does not clear B’s active transfer when A’s pending draft drop finishes', async () => {
        let aDownloading!: () => void;
        const aStarted = new Promise<void>(resolve => {
          aDownloading = resolve;
        });
        let releaseDrop!: (value: unknown) => void;
        const pendingDrop = new Promise(resolve => {
          releaseDrop = resolve;
        });
        const pauseState = {
          resumeData: 'token',
          url: 'u',
          fileUri: 'f',
          options: {},
        };
        const pauseA = jest
          .fn()
          .mockReturnValueOnce(pendingDrop)
          .mockResolvedValueOnce(pauseState);
        spyResumable({
          downloadAsync: jest.fn(() => {
            aDownloading();
            return new Promise(() => {});
          }),
          pauseAsync: pauseA,
        });
        const worker = new DownloadQueueWorker(
          jest.fn().mockResolvedValue({
            url: 'https://example.com/x.mp3',
            ext: 'mp3',
          }),
        );
        void worker.start([makeItem({ id: 'a-draft', userId: 7 })]);
        await aStarted;
        const dropping = worker.dropItems(['a-draft']);
        expect(pauseA).toHaveBeenCalledTimes(1);
        await worker.suspendForAccountSwitch();
        expect(pauseA).toHaveBeenCalledTimes(2);

        let bDownloading!: () => void;
        const bStarted = new Promise<void>(resolve => {
          bDownloading = resolve;
        });
        const pauseB = jest.fn().mockResolvedValue(pauseState);
        spyResumable({
          downloadAsync: jest.fn(() => {
            bDownloading();
            return new Promise(() => {});
          }),
          pauseAsync: pauseB,
        });
        void worker.start([makeItem({ id: 'b-offline', userId: 8 })]);
        await bStarted;

        releaseDrop(pauseState);
        await dropping;
        expect(worker.getState()).toBe('downloading');
        expect(mockMarkDownloadItemCancelled).not.toHaveBeenCalled();
        await worker.pause();
        expect(pauseB).toHaveBeenCalledTimes(1);
        expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
          'b-offline',
          expect.any(String),
        );
      });

      it.each(['native pause', 'row write'] as const)(
        'keeps B active when A’s Cancel settles late during %s',
        async boundary => {
          let signalAStarted!: () => void;
          const aStarted = new Promise<void>(resolve => {
            signalAStarted = resolve;
          });
          let signalPending!: () => void;
          const pendingReached = new Promise<void>(resolve => {
            signalPending = resolve;
          });
          let finishPause!: (state: unknown) => void;
          let finishWrite!: () => void;
          const pauseState = {
            resumeData: 'token',
            url: 'u',
            fileUri: 'f',
            options: {},
          };
          const pauseA = jest.fn().mockResolvedValue(pauseState);
          if (boundary === 'native pause') {
            pauseA.mockImplementationOnce(
              () =>
                new Promise(resolve => {
                  finishPause = resolve;
                  signalPending();
                }),
            );
          } else {
            mockMarkDownloadItemCancelled.mockImplementationOnce(
              () =>
                new Promise<void>(resolve => {
                  finishWrite = resolve;
                  signalPending();
                }),
            );
          }
          spyResumable({
            downloadAsync: jest.fn(() => {
              signalAStarted();
              return new Promise(() => {});
            }),
            pauseAsync: pauseA,
          });
          const worker = new DownloadQueueWorker(
            jest.fn().mockResolvedValue({
              url: 'https://example.com/x.mp3',
              ext: 'mp3',
            }),
          );
          void worker.start([makeItem({ id: 'a-offline', userId: 7 })]);
          await aStarted;
          const cancelling = worker.cancel();
          await pendingReached;
          await worker.suspendForAccountSwitch();

          let signalBStarted!: () => void;
          const bStarted = new Promise<void>(resolve => {
            signalBStarted = resolve;
          });
          const pauseB = jest.fn().mockResolvedValue(pauseState);
          spyResumable({
            downloadAsync: jest.fn(() => {
              signalBStarted();
              return new Promise(() => {});
            }),
            pauseAsync: pauseB,
          });
          void worker.start([makeItem({ id: 'b-offline', userId: 8 })]);
          await bStarted;

          if (boundary === 'native pause') finishPause(pauseState);
          else finishWrite();
          expect(await cancelling).toBe(false);
          expect(mockMarkDownloadItemCancelled).toHaveBeenCalledTimes(
            boundary === 'native pause' ? 0 : 1,
          );
          expect(worker.getState()).toBe('downloading');
          await worker.pause();
          expect(pauseB).toHaveBeenCalledTimes(1);
          expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
            'b-offline',
            expect.any(String),
          );
        },
      );

      it('a stale resolver continuation cannot drive or idle the next account session', async () => {
        let releaseOld!: (value: { url: string; ext: string }) => void;
        const oldPending = new Promise<{ url: string; ext: string }>(
          resolve => {
            releaseOld = resolve;
          },
        );
        const resolver = jest.fn(async (item: DownloadQueueItem) =>
          item.id === 'a-1'
            ? oldPending
            : { url: 'https://example.com/x.mp3', ext: 'mp3' },
        );
        const create = spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        });
        const worker = new DownloadQueueWorker(resolver);
        void worker.start([
          makeItem({ id: 'a-1', userId: 7 }),
          makeItem({ id: 'a-2', userId: 7 }),
        ]);
        await flushMicrotasks();
        await flushMicrotasks();
        expect(resolver).toHaveBeenCalledTimes(1);

        // Suspend while the old account's URL is still resolving, then the
        // next account starts right away.
        await worker.suspendForAccountSwitch();
        void worker.start([makeItem({ id: 'b-1', userId: 8 })]);
        await flushMicrotasks();
        await flushMicrotasks();
        expect(resolver).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: 'b-1' }),
          expect.anything(),
        );

        releaseOld({ url: 'https://example.com/old.mp3', ext: 'mp3' });
        await flushMicrotasks();
        await flushMicrotasks();
        await flushMicrotasks();

        // Only the new account's item is resolved/transferring; the stale
        // continuation neither idled the worker nor touched a-2.
        expect(resolver.mock.calls.map(call => call[0].id)).toEqual([
          'a-1',
          'b-1',
        ]);
        expect(create).toHaveBeenCalledTimes(1);
        expect(worker.getState()).toBe('downloading');
        expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
        expect(mockMarkDownloadItemCancelled).not.toHaveBeenCalled();
        expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      });

      it('a pause() still awaiting pauseAsync when the account switches cannot wedge the worker back to downloading', async () => {
        let releasePause!: (value: unknown) => void;
        const pauseAsync = jest.fn().mockReturnValue(
          new Promise(resolve => {
            releasePause = resolve;
          }),
        );
        spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          pauseAsync,
        });
        const resolver = jest
          .fn()
          .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
        const worker = new DownloadQueueWorker(resolver);
        void worker.start([makeItem({ userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();

        const pausing = worker.pause('user');
        await flushMicrotasks();
        await worker.suspendForAccountSwitch();
        expect(worker.getState()).toBe('idle');

        releasePause({
          url: 'https://example.com/x.mp3',
          fileUri: 'file:///docs/downloads/1/item-1.mp3',
          options: {},
          resumeData: 'late-resume',
        });
        await pausing;

        expect(worker.getState()).toBe('idle');
        expect(worker.getPauseReason()).toBeNull();
        // The late resume data still reaches the previous account's row.
        expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
          'item-1',
          expect.stringContaining('late-resume'),
        );
        expect(mockMarkDownloadItemCancelled).not.toHaveBeenCalled();

        // The next account can start cleanly.
        void worker.start([makeItem({ id: 'b-1', userId: 8 })]);
        await flushMicrotasks();
        await flushMicrotasks();
        expect(worker.getState()).toBe('downloading');
      });

      it('a pauseAsync that rejects after the account switch does not restore the downloading state', async () => {
        let rejectPause!: (error: Error) => void;
        spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          pauseAsync: jest.fn().mockReturnValue(
            new Promise((_resolve, reject) => {
              rejectPause = reject;
            }),
          ),
        });
        const worker = new DownloadQueueWorker(async () => ({
          url: 'https://example.com/x.mp3',
          ext: 'mp3',
        }));
        void worker.start([makeItem({ userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();

        const pausing = worker.pause();
        await flushMicrotasks();
        await worker.suspendForAccountSwitch();
        rejectPause(new Error('native pause failed'));
        await pausing;

        expect(worker.getState()).toBe('idle');
        expect(worker.getPauseReason()).toBeNull();
      });

      it('suspendForAccountSwitch never rejects when persisting the pause fails', async () => {
        spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        });
        const worker = new DownloadQueueWorker(async () => ({
          url: 'https://example.com/x.mp3',
          ext: 'mp3',
        }));
        void worker.start([makeItem({ userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();
        mockMarkDownloadItemPaused.mockRejectedValue(new Error('db locked'));

        await expect(worker.suspendForAccountSwitch()).resolves.toBeUndefined();

        mockMarkDownloadItemPaused.mockResolvedValue(true);
        expect(worker.getState()).toBe('idle');
        expect(worker.hasInterruptedPause('item-1')).toBe(true);
        // Barrier released: the next account can start.
        void worker.start([makeItem({ id: 'b-1', userId: 8 })]);
        await flushMicrotasks();
        await flushMicrotasks();
        expect(worker.getState()).toBe('downloading');
      });

      it('clears an interrupted pause token on restart so a rejected resume gets a fresh retry', async () => {
        const dest = 'file:///documents/downloads/1/item-1.mp3';
        const downloadAsync = jest
          .fn()
          .mockImplementationOnce(() => new Promise(() => {}))
          .mockImplementationOnce(async () => {
            await FileSystem.writeAsStringAsync(dest, 'mock-bytes');
            return {
              uri: dest,
              status: 200,
              headers: { 'content-length': '10' },
            };
          });
        const resumeAsync = jest.fn().mockImplementation(async () => {
          await FileSystem.writeAsStringAsync(dest, 'part' + 'mock-bytes');
          return {
            uri: dest,
            status: 200,
            headers: { 'content-length': '10' },
          };
        });
        const createSpy = spyResumable({
          downloadAsync,
          resumeAsync,
          pauseAsync: jest.fn().mockResolvedValue({
            url: 'https://example.com/x.mp3',
            fileUri: dest,
            options: { md5: true },
            resumeData: '4',
          }),
        });
        const worker = new DownloadQueueWorker(async () => ({
          url: 'https://example.com/x.mp3',
          ext: 'mp3',
        }));

        const item = makeItem({
          kind: 'audio',
          resourceName: 'Draft Chapter',
          bytesTotal: 10,
          localFilePath: dest,
          userId: 7,
        });
        void worker.start([item]);
        await flushMicrotasks();
        await flushMicrotasks();

        mockMarkDownloadItemPaused
          .mockRejectedValueOnce(new Error('db locked 1'))
          .mockRejectedValueOnce(new Error('db locked 2'));
        await worker.suspendForAccountSwitch();

        expect(mockMarkDownloadItemPaused).toHaveBeenCalledTimes(2);
        expect(worker.hasInterruptedPause('item-1')).toBe(true);

        // Partial bytes remain on disk while SQLite still shows downloading with no resumeData.
        await FileSystem.writeAsStringAsync(dest, 'part');
        await worker.start([{ ...item, status: 'downloading' }]);

        expect(createSpy).toHaveBeenCalledTimes(3);
        expect(createSpy.mock.calls[1]?.[4]).toBe('4');
        expect(createSpy.mock.calls[2]?.[4]).toBeUndefined();
        expect(resumeAsync).toHaveBeenCalledTimes(1);
        expect(downloadAsync).toHaveBeenCalledTimes(2);
        expect(mockClearDownloadItemResumeState).toHaveBeenCalledWith('item-1');
        expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
        expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
          'item-1',
          dest,
          10,
        );
        expect(worker.hasInterruptedPause('item-1')).toBe(false);
      });

      it('clears a stale interrupted pause token after a successful ordinary pause', async () => {
        const dest = 'file:///documents/downloads/1/item-1.mp3';
        const pauseAsync = jest
          .fn()
          .mockResolvedValueOnce({
            url: 'https://example.com/x.mp3',
            fileUri: dest,
            options: {},
            resumeData: 'stale-token',
          })
          .mockResolvedValueOnce({
            url: 'https://example.com/x.mp3',
            fileUri: dest,
            options: {},
            resumeData: 'fresh-pause-token',
          });
        const createSpy = spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          resumeAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          pauseAsync,
        });
        const worker = new DownloadQueueWorker(async () => ({
          url: 'https://example.com/x.mp3',
          ext: 'mp3',
        }));

        void worker.start([makeItem({ userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();

        mockMarkDownloadItemPaused
          .mockRejectedValueOnce(new Error('db locked 1'))
          .mockRejectedValueOnce(new Error('db locked 2'));
        await worker.suspendForAccountSwitch();
        expect(worker.hasInterruptedPause('item-1')).toBe(true);

        void worker.start([makeItem({ status: 'downloading', userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();

        await worker.pause('user');
        expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
          'item-1',
          expect.stringContaining('fresh-pause-token'),
        );
        const persistedPauseResumeData = mockMarkDownloadItemPaused.mock.calls[
          mockMarkDownloadItemPaused.mock.calls.length - 1
        ]?.[1] as string;
        expect(worker.hasInterruptedPause('item-1')).toBe(false);

        await worker.suspendForAccountSwitch();
        void worker.start([
          makeItem({
            status: 'paused',
            resumeData: persistedPauseResumeData,
            userId: 7,
          }),
        ]);
        await flushMicrotasks();
        await flushMicrotasks();

        expect(createSpy.mock.calls[2]?.[4]).toBe('fresh-pause-token');
      });

      it('does not let a superseded ordinary pause clear a newer interrupted pause token', async () => {
        const dest = 'file:///documents/downloads/1/item-1.mp3';
        let finishOrdinaryPauseWrite!: (updated: boolean) => void;
        let ordinaryWriteStarted!: () => void;
        const ordinaryWriteBegan = new Promise<void>(resolve => {
          ordinaryWriteStarted = resolve;
        });

        spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          resumeAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          pauseAsync: jest.fn().mockResolvedValue({
            url: 'https://example.com/x.mp3',
            fileUri: dest,
            options: {},
            resumeData: 'switch-token',
          }),
        });
        const worker = new DownloadQueueWorker(async () => ({
          url: 'https://example.com/x.mp3',
          ext: 'mp3',
        }));

        void worker.start([makeItem({ userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();

        // Ordinary pause blocks on its SQLite write.
        mockMarkDownloadItemPaused
          .mockImplementationOnce(
            () =>
              new Promise<boolean>(resolve => {
                finishOrdinaryPauseWrite = resolve;
                ordinaryWriteStarted();
              }),
          )
          .mockRejectedValueOnce(new Error('db locked 1'))
          .mockRejectedValueOnce(new Error('db locked 2'));

        const ordinaryPause = worker.pause('user');
        await ordinaryWriteBegan;

        // Account switch supersedes the ordinary pause and double-fails its own write.
        await worker.suspendForAccountSwitch();
        expect(worker.hasInterruptedPause('item-1')).toBe(true);

        // The superseded ordinary pause write now resolves true and must not clear the newer token.
        finishOrdinaryPauseWrite(true);
        await ordinaryPause;

        expect(worker.hasInterruptedPause('item-1')).toBe(true);
      });

      it('clears a stale interrupted pause token after an explicit cancel', async () => {
        const dest = 'file:///documents/downloads/1/item-1.mp3';
        const pauseAsync = jest
          .fn()
          .mockResolvedValueOnce({
            url: 'https://example.com/x.mp3',
            fileUri: dest,
            options: {},
            resumeData: 'stale-token',
          })
          .mockResolvedValueOnce({
            url: 'https://example.com/x.mp3',
            fileUri: dest,
            options: {},
            resumeData: 'cancel-token',
          });
        const createSpy = spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          resumeAsync: jest.fn().mockReturnValue(new Promise(() => {})),
          pauseAsync,
        });
        const worker = new DownloadQueueWorker(async () => ({
          url: 'https://example.com/x.mp3',
          ext: 'mp3',
        }));

        void worker.start([makeItem({ userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();

        mockMarkDownloadItemPaused
          .mockRejectedValueOnce(new Error('db locked 1'))
          .mockRejectedValueOnce(new Error('db locked 2'));
        await worker.suspendForAccountSwitch();
        expect(worker.hasInterruptedPause('item-1')).toBe(true);

        void worker.start([makeItem({ status: 'downloading', userId: 7 })]);
        await flushMicrotasks();
        await flushMicrotasks();

        await expect(worker.cancel()).resolves.toBe(true);
        expect(mockMarkDownloadItemCancelled).toHaveBeenLastCalledWith(
          'item-1',
          expect.stringContaining('cancel-token'),
        );
        const persistedCancelResumeData = mockMarkDownloadItemCancelled.mock
          .calls[
          mockMarkDownloadItemCancelled.mock.calls.length - 1
        ]?.[1] as string;
        expect(worker.hasInterruptedPause('item-1')).toBe(false);

        void worker.start([
          makeItem({
            status: 'cancelled',
            resumeData: persistedCancelResumeData,
            userId: 7,
          }),
        ]);
        await flushMicrotasks();
        await flushMicrotasks();
        expect(createSpy.mock.calls[2]?.[4]).toBe('cancel-token');
      });

      describe('interrupted pause token lifecycle guards', () => {
        const dest = 'file:///documents/downloads/1/item-1.mp3';
        const defaultResolver = async () => ({
          url: 'https://example.com/x.mp3',
          ext: 'mp3',
        });

        function createDeferred<T = void>() {
          let resolve!: (value: T) => void;
          let reject!: (error: unknown) => void;
          const promise = new Promise<T>((res, rej) => {
            resolve = res;
            reject = rej;
          });
          return { promise, resolve, reject };
        }

        function pauseSnapshot(resumeData: string) {
          return {
            url: 'https://example.com/x.mp3',
            fileUri: dest,
            options: {},
            resumeData,
          };
        }

        async function seedInterruptedPause(
          worker: DownloadQueueWorker,
          item: DownloadQueueItem = makeItem({ userId: 7 }),
        ) {
          void worker.start([item]);
          await flushMicrotasks();
          await flushMicrotasks();
          mockMarkDownloadItemPaused
            .mockRejectedValueOnce(new Error('db locked 1'))
            .mockRejectedValueOnce(new Error('db locked 2'));
          await worker.suspendForAccountSwitch();
          expect(worker.hasInterruptedPause(item.id)).toBe(true);
        }

        it('clears a stale interrupted pause token after a successful transport-loss pause', async () => {
          let allowTransport = true;
          const resumeTransfer = createDeferred<unknown>();
          spyResumable({
            downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            resumeAsync: jest.fn().mockReturnValue(resumeTransfer.promise),
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('stale-token'))
              .mockResolvedValueOnce(pauseSnapshot('transport-token')),
          });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            async () => allowTransport,
          );

          await seedInterruptedPause(worker);

          const restarted = worker.start([
            makeItem({ status: 'downloading', userId: 7 }),
          ]);
          await flushMicrotasks();
          await flushMicrotasks();

          allowTransport = false;
          resumeTransfer.reject(new Error('network lost'));
          await restarted;

          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('transport');
          expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
            'item-1',
            expect.stringContaining('transport-token'),
          );
          expect(worker.hasInterruptedPause('item-1')).toBe(false);
        });

        it('persists the retained interrupted pause token on transport-loss pauseAsync fallback and keeps it if the DB write fails', async () => {
          let allowTransport = true;
          const resumeTransfer = createDeferred<unknown>();
          spyResumable({
            downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            resumeAsync: jest.fn().mockReturnValue(resumeTransfer.promise),
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('stale-token'))
              .mockRejectedValueOnce(new Error('native pause unavailable')),
          });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            async () => allowTransport,
          );

          await seedInterruptedPause(worker);
          // Simulate DB failure on the transport-loss fallback write: token stays retained.
          mockMarkDownloadItemPaused.mockRejectedValueOnce(
            new Error('db locked'),
          );

          const restarted = worker.start([
            makeItem({ status: 'downloading', userId: 7 }),
          ]);
          await flushMicrotasks();
          await flushMicrotasks();

          allowTransport = false;
          resumeTransfer.reject(new Error('network lost'));
          await restarted;

          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('transport');
          expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
            'item-1',
            expect.stringContaining('stale-token'),
          );
          expect(worker.hasInterruptedPause('item-1')).toBe(true);
        });

        it('clears the interrupted pause token on transport-loss pauseAsync fallback when savedPauseState is persisted', async () => {
          let allowTransport = true;
          const resumeTransfer = createDeferred<unknown>();
          spyResumable({
            downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            resumeAsync: jest.fn().mockReturnValue(resumeTransfer.promise),
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('stale-token'))
              .mockResolvedValueOnce(pauseSnapshot('saved-before-loss'))
              .mockRejectedValueOnce(new Error('No download object available')),
          });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            async () => allowTransport,
          );

          await seedInterruptedPause(worker);

          const restarted = worker.start([
            makeItem({ status: 'downloading', userId: 7 }),
          ]);
          await flushMicrotasks();
          await flushMicrotasks();

          // A failed ordinary pause persists savedPauseState on active without clearing interruptedPauses.
          mockMarkDownloadItemPaused.mockRejectedValueOnce(
            new Error('db locked'),
          );
          await worker.pause('user');
          expect(worker.getState()).toBe('downloading');
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          allowTransport = false;
          resumeTransfer.reject(new Error('network lost'));
          await restarted;

          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('transport');
          expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
            'item-1',
            expect.stringContaining('saved-before-loss'),
          );
          expect(worker.hasInterruptedPause('item-1')).toBe(false);
        });

        it('does not let a superseded transport-loss pause clear a newer interrupted pause token', async () => {
          let allowTransport = true;
          const transfer = createDeferred<unknown>();
          const transportWriteStarted = createDeferred<void>();
          const finishTransportWrite = createDeferred<boolean>();
          spyResumable({
            downloadAsync: jest.fn().mockReturnValue(transfer.promise),
            pauseAsync: jest
              .fn()
              .mockResolvedValue(pauseSnapshot('switch-token')),
          });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            async () => allowTransport,
          );

          const started = worker.start([makeItem({ userId: 7 })]);
          await flushMicrotasks();
          await flushMicrotasks();

          mockMarkDownloadItemPaused
            .mockImplementationOnce(() => {
              transportWriteStarted.resolve();
              return finishTransportWrite.promise;
            })
            .mockRejectedValueOnce(new Error('db locked 1'))
            .mockRejectedValueOnce(new Error('db locked 2'));

          allowTransport = false;
          transfer.reject(new Error('network lost'));
          await transportWriteStarted.promise;

          await worker.suspendForAccountSwitch();
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          finishTransportWrite.resolve(true);
          await started;

          expect(worker.hasInterruptedPause('item-1')).toBe(true);
        });

        it('clears a stale interrupted pause token when a rejected download fails terminally', async () => {
          spyResumable({
            downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            resumeAsync: jest.fn().mockImplementation(async () => {
              await FileSystem.writeAsStringAsync(dest, 'not-found');
              return ok(dest, 404);
            }),
            pauseAsync: jest
              .fn()
              .mockResolvedValue(pauseSnapshot('stale-token')),
          });
          const worker = new DownloadQueueWorker(defaultResolver);
          const item = makeItem({
            kind: 'audio',
            localFilePath: dest,
            userId: 7,
          });

          await seedInterruptedPause(worker, item);

          await worker.start([{ ...item, status: 'downloading' }]);

          expect(mockMarkDownloadItemFailed).toHaveBeenCalledWith('item-1');
          expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
          expect(worker.hasInterruptedPause('item-1')).toBe(false);
        });

        it('does not let a superseded terminal failure clear a newer interrupted pause token', async () => {
          const failWriteStarted = createDeferred<void>();
          const finishFailWrite = createDeferred<void>();
          spyResumable({
            downloadAsync: jest.fn().mockImplementation(async () => {
              await FileSystem.writeAsStringAsync(dest, 'not-found');
              return ok(dest, 404);
            }),
            pauseAsync: jest
              .fn()
              .mockResolvedValue(pauseSnapshot('switch-token')),
          });
          const worker = new DownloadQueueWorker(defaultResolver);

          mockMarkDownloadItemFailed.mockImplementationOnce(() => {
            failWriteStarted.resolve();
            return finishFailWrite.promise;
          });
          mockMarkDownloadItemPaused
            .mockRejectedValueOnce(new Error('db locked 1'))
            .mockRejectedValueOnce(new Error('db locked 2'));

          const started = worker.start([
            makeItem({ kind: 'audio', localFilePath: dest, userId: 7 }),
          ]);
          await failWriteStarted.promise;

          await worker.suspendForAccountSwitch();
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          finishFailWrite.resolve();
          await started;

          expect(worker.hasInterruptedPause('item-1')).toBe(true);
        });

        it('does not let a superseded cancel clear a newer interrupted pause token', async () => {
          const cancelWriteStarted = createDeferred<void>();
          const finishCancelWrite = createDeferred<void>();
          spyResumable({
            downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            pauseAsync: jest
              .fn()
              .mockResolvedValue(pauseSnapshot('switch-token')),
          });
          const worker = new DownloadQueueWorker(defaultResolver);

          void worker.start([makeItem({ userId: 7 })]);
          await flushMicrotasks();
          await flushMicrotasks();

          mockMarkDownloadItemCancelled.mockImplementationOnce(() => {
            cancelWriteStarted.resolve();
            return finishCancelWrite.promise;
          });
          mockMarkDownloadItemPaused
            .mockRejectedValueOnce(new Error('db locked 1'))
            .mockRejectedValueOnce(new Error('db locked 2'));

          const cancelling = worker.cancel();
          await cancelWriteStarted.promise;

          await worker.suspendForAccountSwitch();
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          finishCancelWrite.resolve();
          await expect(cancelling).resolves.toBe(false);
          expect(worker.hasInterruptedPause('item-1')).toBe(true);
        });

        it('persists the only usable retained token when already-paused cancel has no savedPauseState', async () => {
          let allowTransport = true;
          const resumeTransfer = createDeferred<unknown>();
          const nativePauseStarted = createDeferred<void>();
          const nativePause = createDeferred<unknown>();
          const createSpy = spyResumable({
            downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            resumeAsync: jest
              .fn()
              .mockReturnValueOnce(resumeTransfer.promise)
              .mockReturnValue(new Promise(() => {})),
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('usable-token'))
              .mockImplementationOnce(() => {
                nativePauseStarted.resolve();
                return nativePause.promise;
              }),
          });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            async () => allowTransport,
          );

          await seedInterruptedPause(worker);

          const restarted = worker.start([
            makeItem({ status: 'downloading', userId: 7 }),
          ]);
          await flushMicrotasks();
          await flushMicrotasks();

          allowTransport = false;
          resumeTransfer.reject(new Error('network lost'));
          // Cancel while native pause is pending: once it settles, the handler
          // copies the retained token into savedPauseState and hides the fallback.
          await nativePauseStarted.promise;

          expect(worker.getState()).toBe('paused');
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          await expect(worker.cancel()).resolves.toBe(true);
          nativePause.reject(new Error('native pause unavailable'));
          await restarted;
          expect(mockMarkDownloadItemCancelled).toHaveBeenLastCalledWith(
            'item-1',
            expect.stringContaining('usable-token'),
          );
          const persistedCancelResumeData = mockMarkDownloadItemCancelled.mock
            .calls[
            mockMarkDownloadItemCancelled.mock.calls.length - 1
          ]?.[1] as string;
          expect(worker.hasInterruptedPause('item-1')).toBe(false);

          allowTransport = true;
          void worker.start([
            makeItem({
              status: 'cancelled',
              resumeData: persistedCancelResumeData,
              userId: 7,
            }),
          ]);
          await flushMicrotasks();
          await flushMicrotasks();

          expect(createSpy.mock.calls[2]?.[4]).toBe('usable-token');
        });

        it('prefers savedPauseState over a stale retained token on already-paused cancel', async () => {
          let allowTransport = true;
          const resumeTransfer = createDeferred<unknown>();
          const createSpy = spyResumable({
            downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            resumeAsync: jest
              .fn()
              .mockReturnValueOnce(resumeTransfer.promise)
              .mockReturnValue(new Promise(() => {})),
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('stale-token'))
              .mockResolvedValueOnce(pauseSnapshot('fresh-snapshot'))
              .mockRejectedValueOnce(new Error('native pause unavailable')),
          });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            async () => allowTransport,
          );

          await seedInterruptedPause(worker);
          const restarted = worker.start([
            makeItem({ status: 'downloading', userId: 7 }),
          ]);
          await flushMicrotasks();
          await flushMicrotasks();

          // Ordinary pause captures savedPauseState on active, but its DB write fails.
          mockMarkDownloadItemPaused.mockRejectedValueOnce(
            new Error('db locked'),
          );
          await worker.pause('user');
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          // Transport loss enters paused state while its DB write also fails, leaving interruptedPauses set.
          allowTransport = false;
          mockMarkDownloadItemPaused.mockRejectedValueOnce(
            new Error('db locked'),
          );
          resumeTransfer.reject(new Error('network lost'));
          await restarted;
          expect(worker.getState()).toBe('paused');
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          await expect(worker.cancel()).resolves.toBe(true);
          expect(mockMarkDownloadItemCancelled).toHaveBeenLastCalledWith(
            'item-1',
            expect.stringContaining('fresh-snapshot'),
          );
          const persistedCancelResumeData = mockMarkDownloadItemCancelled.mock
            .calls[
            mockMarkDownloadItemCancelled.mock.calls.length - 1
          ]?.[1] as string;
          expect(worker.hasInterruptedPause('item-1')).toBe(false);

          allowTransport = true;
          void worker.start([
            makeItem({
              status: 'cancelled',
              resumeData: persistedCancelResumeData,
              userId: 7,
            }),
          ]);
          await flushMicrotasks();
          await flushMicrotasks();

          expect(createSpy.mock.calls[2]?.[4]).toBe('fresh-snapshot');
        });

        it('keeps a clean restart eligible after clearDownloadItemResumeState fails without restoring the rejected token', async () => {
          let allowTransport = true;
          const resolver = jest.fn(defaultResolver);
          const downloadAsync = jest
            .fn()
            .mockReturnValueOnce(new Promise(() => {}))
            .mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest, 200);
            });
          const resumeAsync = jest.fn().mockImplementationOnce(async () => {
            allowTransport = false;
            await FileSystem.writeAsStringAsync(dest, '0123456789');
            return ok(dest, 200);
          });
          const createSpy = spyResumable({
            downloadAsync,
            resumeAsync,
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('rejected-token')),
          });
          const worker = new DownloadQueueWorker(
            resolver,
            async () => allowTransport,
          );
          const item = makeItem({
            kind: 'audio',
            resourceName: 'Draft Chapter',
            bytesTotal: 10,
            localFilePath: dest,
            userId: 7,
          });

          await seedInterruptedPause(worker, item);

          await FileSystem.writeAsStringAsync(dest, 'part');
          mockClearDownloadItemResumeState.mockRejectedValueOnce(
            new Error('db locked'),
          );

          await worker.start([{ ...item, status: 'downloading' }]);

          // Transport blocked the clean retry before it became active.
          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('transport');
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          // Account switch discards the in-memory queue while SQLite still shows downloading.
          await worker.suspendForAccountSwitch();
          expect(worker.getState()).toBe('idle');
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          // Owner returns on eligible connectivity; auto-resume reloads the downloading row
          // (even with stale SQLite resumeData) and must perform a fresh download without the rejected token.
          allowTransport = true;
          await worker.start([
            {
              ...item,
              status: 'downloading',
              resumeData: JSON.stringify(pauseSnapshot('rejected-token')),
            },
          ]);

          expect(mockClearDownloadItemResumeState).toHaveBeenCalledTimes(2);
          expect(resolver).toHaveBeenLastCalledWith(
            expect.objectContaining({ id: 'item-1', resumeData: undefined }),
            expect.objectContaining({ forceRefresh: true }),
          );
          expect(createSpy).toHaveBeenCalledTimes(3);
          expect(createSpy.mock.calls[1]?.[4]).toBe('rejected-token');
          expect(createSpy.mock.calls[2]?.[4]).toBeUndefined();
          expect(resumeAsync).toHaveBeenCalledTimes(1);
          expect(downloadAsync).toHaveBeenCalledTimes(2);
          expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
            'item-1',
            dest,
            10,
          );
          expect(worker.hasInterruptedPause('item-1')).toBe(false);
        });

        it('does not let a superseded clean-restart reset clear the marker after an account switch', async () => {
          let allowTransport = true;
          const resolver = jest.fn(defaultResolver);
          const resetStarted = createDeferred<void>();
          const finishReset = createDeferred<boolean>();
          const downloadAsync = jest
            .fn()
            .mockReturnValue(new Promise(() => {}));
          const resumeAsync = jest.fn().mockImplementationOnce(async () => {
            allowTransport = false;
            await FileSystem.writeAsStringAsync(dest, '0123456789');
            return ok(dest, 200);
          });
          spyResumable({
            downloadAsync,
            resumeAsync,
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('rejected-token')),
          });
          const worker = new DownloadQueueWorker(
            resolver,
            async () => allowTransport,
          );
          const item = makeItem({
            kind: 'audio',
            resourceName: 'Draft Chapter',
            bytesTotal: 10,
            localFilePath: dest,
            userId: 7,
          });

          await seedInterruptedPause(worker, item);

          await FileSystem.writeAsStringAsync(dest, 'part');
          mockClearDownloadItemResumeState
            .mockRejectedValueOnce(new Error('db locked'))
            .mockImplementationOnce(() => {
              resetStarted.resolve();
              return finishReset.promise;
            });

          await worker.start([{ ...item, status: 'downloading' }]);
          await worker.suspendForAccountSwitch();
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          allowTransport = true;
          resolver.mockClear();
          const restarted = worker.start([{ ...item, status: 'downloading' }]);
          await resetStarted.promise;

          await worker.suspendForAccountSwitch();
          finishReset.resolve(true);
          await restarted;

          expect(resolver).not.toHaveBeenCalled();
          expect(worker.hasInterruptedPause('item-1')).toBe(true);
          expect(worker.getState()).toBe('idle');
        });

        it('requests includeCancelled on clean-restart reset and keeps pendingCleanRestarts when 0 rows update', async () => {
          let allowTransport = true;
          const resolver = jest.fn(defaultResolver);
          const downloadAsync = jest
            .fn()
            .mockReturnValueOnce(new Promise(() => {}))
            .mockRejectedValueOnce(new Error('transient network error'))
            .mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest, 200);
            });
          const resumeAsync = jest.fn().mockImplementationOnce(async () => {
            allowTransport = false;
            await FileSystem.writeAsStringAsync(dest, '0123456789');
            return ok(dest, 200);
          });
          const createSpy = spyResumable({
            downloadAsync,
            resumeAsync,
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('rejected-token')),
          });
          const worker = new DownloadQueueWorker(
            resolver,
            async () => allowTransport,
          );
          const item = makeItem({
            kind: 'audio',
            resourceName: 'Draft Chapter',
            bytesTotal: 10,
            localFilePath: dest,
            userId: 7,
          });

          await seedInterruptedPause(worker, item);
          await FileSystem.writeAsStringAsync(dest, 'part');
          mockClearDownloadItemResumeState
            .mockRejectedValueOnce(new Error('db locked'))
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true);

          await worker.start([{ ...item, status: 'downloading' }]);
          await worker.suspendForAccountSwitch();

          // First restart sees 0 rows updated in SQLite and fails transfer: marker must stay set.
          allowTransport = true;
          await worker.start([
            {
              ...item,
              status: 'cancelled',
              resumeData: JSON.stringify(pauseSnapshot('rejected-token')),
            },
          ]);
          expect(mockClearDownloadItemResumeState).toHaveBeenNthCalledWith(
            2,
            'item-1',
            { includeCancelled: true },
          );
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          // Second restart updates the row and completes cleanly without the rejected token.
          await worker.start([
            {
              ...item,
              status: 'cancelled',
              resumeData: JSON.stringify(pauseSnapshot('rejected-token')),
            },
          ]);
          expect(mockClearDownloadItemResumeState).toHaveBeenNthCalledWith(
            3,
            'item-1',
            { includeCancelled: true },
          );
          expect(createSpy.mock.calls[2]?.[4]).toBeUndefined();
          expect(createSpy.mock.calls[3]?.[4]).toBeUndefined();
          expect(worker.hasInterruptedPause('item-1')).toBe(false);
        });

        it('does not let a concurrent pause() persist a rejected native token or clear pendingCleanRestarts', async () => {
          const pauseDeferred =
            createDeferred<ReturnType<typeof pauseSnapshot>>();
          const resumeDeferred = createDeferred<ReturnType<typeof ok>>();
          const downloadAsync = jest
            .fn()
            .mockReturnValueOnce(new Promise(() => {}))
            .mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest, 200);
            });
          const createSpy = spyResumable({
            downloadAsync,
            resumeAsync: jest.fn().mockReturnValueOnce(resumeDeferred.promise),
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('rejected-token'))
              .mockReturnValueOnce(pauseDeferred.promise),
          });
          const worker = new DownloadQueueWorker(defaultResolver);
          const item = makeItem({
            kind: 'audio',
            resourceName: 'Draft Chapter',
            bytesTotal: 10,
            localFilePath: dest,
            userId: 7,
          });

          await seedInterruptedPause(worker, item);
          await FileSystem.writeAsStringAsync(dest, 'part');
          mockClearDownloadItemResumeState.mockRejectedValueOnce(
            new Error('db locked'),
          );

          const running = worker.start([{ ...item, status: 'downloading' }]);
          await flushMicrotasks();
          await flushMicrotasks();

          // Start pause() while resumeAsync() is in flight.
          mockMarkDownloadItemPaused.mockClear();
          const pausing = worker.pause('user');

          // Rejected 200 response resolves before pauseAsync() settles.
          await FileSystem.writeAsStringAsync(dest, '0123456789');
          resumeDeferred.resolve(ok(dest, 200));
          await running;
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          // Native pauseAsync() resolves late with a snapshot of the rejected transfer.
          pauseDeferred.resolve(pauseSnapshot('rejected-late-token'));
          await pausing;

          expect(mockMarkDownloadItemPaused).not.toHaveBeenCalled();
          expect(worker.hasInterruptedPause('item-1')).toBe(true);
          expect(worker.getState()).toBe('paused');

          // Subsequent resume performs a clean download without any rejected token.
          await worker.resume();
          expect(createSpy.mock.calls[2]?.[4]).toBeUndefined();
          expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
            'item-1',
            dest,
            10,
          );
          expect(worker.hasInterruptedPause('item-1')).toBe(false);
        });

        it('clears a stale interruptedPauses entry when processNext clean-restart reset succeeds', async () => {
          let allowTransport = true;
          const resolver = jest
            .fn()
            .mockImplementationOnce(defaultResolver)
            .mockImplementationOnce(defaultResolver)
            .mockImplementationOnce(defaultResolver)
            .mockRejectedValueOnce(new Error('resolver failed after reset'));
          const downloadAsync = jest
            .fn()
            .mockReturnValue(new Promise(() => {}));
          const resumeAsync = jest.fn().mockImplementationOnce(async () => {
            allowTransport = false;
            await FileSystem.writeAsStringAsync(dest, '0123456789');
            return ok(dest, 200);
          });
          spyResumable({
            downloadAsync,
            resumeAsync,
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('rejected-token'))
              .mockResolvedValueOnce(undefined),
          });
          const worker = new DownloadQueueWorker(
            resolver,
            async () => allowTransport,
          );
          const item = makeItem({
            kind: 'audio',
            resourceName: 'Draft Chapter',
            bytesTotal: 10,
            localFilePath: dest,
            userId: 7,
          });

          await seedInterruptedPause(worker, item);
          await FileSystem.writeAsStringAsync(dest, 'part');
          mockClearDownloadItemResumeState
            .mockRejectedValueOnce(new Error('db locked 1'))
            .mockRejectedValueOnce(new Error('db locked 2'))
            .mockResolvedValueOnce(true);

          await worker.start([{ ...item, status: 'downloading' }]);
          await worker.suspendForAccountSwitch();

          // Second start fails clearDownloadItemResumeState in processNext, enters active download,
          // then account switch fails both pause writes with undefined resumeData -> both sets populated.
          allowTransport = true;
          void worker.start([{ ...item, status: 'downloading' }]);
          await flushMicrotasks();
          await flushMicrotasks();
          mockMarkDownloadItemPaused
            .mockRejectedValueOnce(new Error('db locked 3'))
            .mockRejectedValueOnce(new Error('db locked 4'));
          await worker.suspendForAccountSwitch();
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          // Third start succeeds at clearDownloadItemResumeState, then fails during resolver.
          // Both pendingCleanRestarts and interruptedPauses must be cleared.
          await worker.start([{ ...item, status: 'downloading' }]);
          expect(worker.hasInterruptedPause('item-1')).toBe(false);
        });

        it('persists retained interruptedPauses token when active cancel pauseAsync rejects or returns undefined', async () => {
          for (const pauseOutcome of ['reject', 'undefined'] as const) {
            mockMarkDownloadItemCancelled.mockClear();
            const pauseAsync = jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('retained-active-token'));
            if (pauseOutcome === 'reject') {
              pauseAsync.mockRejectedValueOnce(
                new Error('native pause failed'),
              );
            } else {
              pauseAsync.mockResolvedValueOnce(undefined);
            }
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              pauseAsync,
            });
            const worker = new DownloadQueueWorker(defaultResolver);

            await seedInterruptedPause(worker);
            void worker.start([makeItem({ status: 'downloading', userId: 7 })]);
            await flushMicrotasks();
            await flushMicrotasks();

            expect(worker.getState()).toBe('downloading');
            await expect(worker.cancel()).resolves.toBe(true);
            expect(mockMarkDownloadItemCancelled).toHaveBeenLastCalledWith(
              'item-1',
              expect.stringContaining('retained-active-token'),
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }
        });

        it('clears pendingCleanRestarts on completion, dropItems, and fresh-snapshot pause/cancel/switch while keeping it when no snapshot is captured', async () => {
          const makeDraftItem = () =>
            makeItem({
              kind: 'audio',
              resourceName: 'Draft Chapter',
              bytesTotal: 10,
              localFilePath: dest,
              userId: 7,
            });

          async function seedPendingCleanRestartWithFailedProcessNextReset(
            worker: DownloadQueueWorker,
            item: DownloadQueueItem,
            setTransport: (allowed: boolean) => void,
          ) {
            await seedInterruptedPause(worker, item);
            await FileSystem.writeAsStringAsync(dest, 'part');
            mockClearDownloadItemResumeState
              .mockRejectedValueOnce(new Error('restartOrFail reset failed'))
              .mockRejectedValueOnce(new Error('processNext reset failed'));
            await worker.start([{ ...item, status: 'downloading' }]);
            await worker.suspendForAccountSwitch();
            setTransport(true);
          }

          // (a) Completion clears pendingCleanRestarts even after processNext reset rejected.
          {
            let allowTransport = true;
            spyResumable({
              downloadAsync: jest
                .fn()
                .mockReturnValueOnce(new Promise(() => {}))
                .mockImplementationOnce(async () => {
                  await FileSystem.writeAsStringAsync(dest, '0123456789');
                  return ok(dest, 200);
                }),
              resumeAsync: jest.fn().mockImplementationOnce(async () => {
                allowTransport = false;
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token')),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );
            const item = makeDraftItem();
            await seedPendingCleanRestartWithFailedProcessNextReset(
              worker,
              item,
              v => {
                allowTransport = v;
              },
            );
            await worker.start([{ ...item, status: 'downloading' }]);
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }

          // (b) dropItems clears pendingCleanRestarts.
          {
            let allowTransport = true;
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest.fn().mockImplementationOnce(async () => {
                allowTransport = false;
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token')),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );
            const item = makeDraftItem();
            await seedInterruptedPause(worker, item);
            await FileSystem.writeAsStringAsync(dest, 'part');
            mockClearDownloadItemResumeState.mockRejectedValueOnce(
              new Error('restartOrFail reset failed'),
            );
            await worker.start([{ ...item, status: 'downloading' }]);
            await worker.suspendForAccountSwitch();
            expect(worker.hasInterruptedPause('item-1')).toBe(true);
            await worker.dropItems(['item-1']);
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }

          // (c) pause() with undefined snapshot keeps pendingCleanRestarts; cancel() with fresh snapshot clears it.
          {
            let allowTransport = true;
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest.fn().mockImplementationOnce(async () => {
                allowTransport = false;
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token'))
                .mockResolvedValueOnce(undefined)
                .mockResolvedValueOnce(pauseSnapshot('fresh-cancel-token')),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );
            const item = makeDraftItem();
            await seedPendingCleanRestartWithFailedProcessNextReset(
              worker,
              item,
              v => {
                allowTransport = v;
              },
            );
            void worker.start([{ ...item, status: 'downloading' }]);
            await flushMicrotasks();
            await flushMicrotasks();

            await worker.pause('user');
            expect(worker.hasInterruptedPause('item-1')).toBe(true);

            // Switch without a snapshot keeps pendingCleanRestarts.
            await worker.suspendForAccountSwitch();
            expect(worker.hasInterruptedPause('item-1')).toBe(true);

            // Restart with another failed reset, then cancel with a fresh snapshot clears it.
            mockClearDownloadItemResumeState.mockRejectedValueOnce(
              new Error('processNext reset failed again'),
            );
            void worker.start([{ ...item, status: 'downloading' }]);
            await flushMicrotasks();
            await flushMicrotasks();

            await expect(worker.cancel()).resolves.toBe(true);
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }
        });

        it('keeps forceRefresh when pause() lands while clearDownloadItemResumeState is in flight', async () => {
          let allowTransport = true;
          const resolver = jest.fn(defaultResolver);
          const resetStarted = createDeferred<void>();
          const finishReset = createDeferred<boolean>();
          const downloadAsync = jest
            .fn()
            .mockReturnValueOnce(new Promise(() => {}))
            .mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest, 200);
            });
          const resumeAsync = jest.fn().mockImplementationOnce(async () => {
            allowTransport = false;
            await FileSystem.writeAsStringAsync(dest, '0123456789');
            return ok(dest, 200);
          });
          spyResumable({
            downloadAsync,
            resumeAsync,
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('rejected-token')),
          });
          const worker = new DownloadQueueWorker(
            resolver,
            async () => allowTransport,
          );
          const item = makeItem({
            kind: 'audio',
            resourceName: 'Draft Chapter',
            bytesTotal: 10,
            localFilePath: dest,
            userId: 7,
          });

          await seedInterruptedPause(worker, item);
          await FileSystem.writeAsStringAsync(dest, 'part');
          mockClearDownloadItemResumeState
            .mockRejectedValueOnce(new Error('db locked'))
            .mockImplementationOnce(() => {
              resetStarted.resolve();
              return finishReset.promise;
            })
            .mockResolvedValueOnce(true);

          await worker.start([{ ...item, status: 'downloading' }]);
          await worker.suspendForAccountSwitch();

          allowTransport = true;
          resolver.mockClear();
          const restarted = worker.start([{ ...item, status: 'downloading' }]);
          await resetStarted.promise;

          await worker.pause('user');
          finishReset.resolve(true);
          await restarted;

          expect(resolver).not.toHaveBeenCalled();
          expect(worker.getState()).toBe('paused');

          await worker.resume();
          expect(resolver).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'item-1', resumeData: undefined }),
            expect.objectContaining({ forceRefresh: true }),
          );
          expect(worker.hasInterruptedPause('item-1')).toBe(false);
        });

        it('preserves the only valid retained interruptedPauses token across pause, transport loss, and account switch when no new native snapshot is captured', async () => {
          // (a) pause('user') with undefined pauseAsync snapshot persists retained token.
          {
            const createSpy = spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('only-valid-pause'))
                .mockResolvedValueOnce(undefined),
            });
            const worker = new DownloadQueueWorker(defaultResolver);

            await seedInterruptedPause(worker);
            void worker.start([makeItem({ status: 'downloading', userId: 7 })]);
            await flushMicrotasks();
            await flushMicrotasks();

            await worker.pause('user');
            expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
              'item-1',
              expect.stringContaining('only-valid-pause'),
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
            expect(createSpy.mock.calls[1]?.[4]).toBe('only-valid-pause');
          }

          // (b) pauseAfterTransportLoss with undefined pauseAsync snapshot persists retained token.
          {
            let allowTransport = true;
            const resumeTransfer = createDeferred<unknown>();
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest.fn().mockReturnValue(resumeTransfer.promise),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('only-valid-transport'))
                .mockResolvedValueOnce(undefined),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );

            await seedInterruptedPause(worker);
            const run = worker.start([
              makeItem({ status: 'downloading', userId: 7 }),
            ]);
            await flushMicrotasks();
            await flushMicrotasks();

            allowTransport = false;
            resumeTransfer.reject(new Error('network lost'));
            await run;

            expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
              'item-1',
              expect.stringContaining('only-valid-transport'),
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }

          // (c) transport loss pauseAsync reject + failed DB write followed by switch preserves token even on double switch DB failure.
          {
            let allowTransport = true;
            const resumeTransfer = createDeferred<unknown>();
            const createSpy = spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest
                .fn()
                .mockReturnValueOnce(resumeTransfer.promise)
                .mockReturnValue(new Promise(() => {})),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('only-valid-switch'))
                .mockRejectedValueOnce(new Error('native pause failed')),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );

            await seedInterruptedPause(worker);
            mockMarkDownloadItemPaused
              .mockRejectedValueOnce(new Error('transport db fail'))
              .mockRejectedValueOnce(new Error('switch db fail 1'))
              .mockRejectedValueOnce(new Error('switch db fail 2'));

            const run = worker.start([
              makeItem({ status: 'downloading', userId: 7 }),
            ]);
            await flushMicrotasks();
            await flushMicrotasks();

            allowTransport = false;
            resumeTransfer.reject(new Error('network lost'));
            await run;

            await worker.suspendForAccountSwitch();
            expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
              'item-1',
              expect.stringContaining('only-valid-switch'),
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(true);

            // Next start still resumes with the retained token (not overwritten with undefined).
            allowTransport = true;
            void worker.start([makeItem({ status: 'downloading', userId: 7 })]);
            await flushMicrotasks();
            await flushMicrotasks();

            expect(
              createSpy.mock.calls[createSpy.mock.calls.length - 1]?.[4],
            ).toBe('only-valid-switch');
          }

          // (d) suspendForAccountSwitch while downloading when pauseAsync rejects or resolves undefined preserves retained token.
          for (const outcome of ['reject', 'undefined'] as const) {
            const pauseAsync = jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot(`switch-${outcome}-token`));
            if (outcome === 'reject') {
              pauseAsync.mockRejectedValueOnce(new Error('native pause error'));
            } else {
              pauseAsync.mockResolvedValueOnce(undefined);
            }
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              pauseAsync,
            });
            const worker = new DownloadQueueWorker(defaultResolver);

            await seedInterruptedPause(worker);
            void worker.start([makeItem({ status: 'downloading', userId: 7 })]);
            await flushMicrotasks();
            await flushMicrotasks();

            await worker.suspendForAccountSwitch();
            expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
              'item-1',
              expect.stringContaining(`switch-${outcome}-token`),
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }
        });

        it('prevents late cancelled or dropped pauses from persisting on switch and preserves pendingCleanRestarts on zero-row pause writes', async () => {
          const makeDraftItem = () =>
            makeItem({
              kind: 'audio',
              resourceName: 'Draft Chapter',
              bytesTotal: 10,
              localFilePath: dest,
              userId: 7,
            });

          // (a) pause() awaiting pauseAsync -> cancel() -> suspendForAccountSwitch() -> late pauseAsync resolves:
          // must not call markDownloadItemPaused or clear pendingCleanRestarts.
          {
            let allowTransport = true;
            const latePause = createDeferred<
              ReturnType<typeof pauseSnapshot> | undefined
            >();
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest.fn().mockImplementationOnce(async () => {
                allowTransport = false;
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token'))
                .mockReturnValueOnce(latePause.promise)
                .mockResolvedValueOnce(undefined),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );
            const item = makeDraftItem();

            await seedInterruptedPause(worker, item);
            await FileSystem.writeAsStringAsync(dest, 'part');
            mockClearDownloadItemResumeState
              .mockRejectedValueOnce(new Error('restartOrFail reset failed'))
              .mockRejectedValueOnce(new Error('processNext reset failed'));
            await worker.start([{ ...item, status: 'downloading' }]);
            await worker.suspendForAccountSwitch();

            allowTransport = true;
            void worker.start([{ ...item, status: 'downloading' }]);
            await flushMicrotasks();
            await flushMicrotasks();

            mockMarkDownloadItemPaused.mockClear();
            const pausing = worker.pause('user');
            await expect(worker.cancel()).resolves.toBe(true);
            await worker.suspendForAccountSwitch();

            latePause.resolve(pauseSnapshot('late-cancelled-token'));
            await pausing;

            expect(mockMarkDownloadItemPaused).not.toHaveBeenCalled();
            expect(worker.hasInterruptedPause('item-1')).toBe(true);
          }

          // (b) pause() awaiting pauseAsync -> dropItems() -> suspendForAccountSwitch() -> late pauseAsync resolves:
          // must not call markDownloadItemPaused or resurrect interruptedPauses.
          {
            const latePause = createDeferred<
              ReturnType<typeof pauseSnapshot> | undefined
            >();
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              pauseAsync: jest
                .fn()
                .mockReturnValueOnce(latePause.promise)
                .mockResolvedValueOnce(undefined),
            });
            const worker = new DownloadQueueWorker(defaultResolver);

            void worker.start([makeItem({ userId: 7 })]);
            await flushMicrotasks();
            await flushMicrotasks();

            mockMarkDownloadItemPaused.mockClear();
            const pausing = worker.pause('user');
            await worker.dropItems(['item-1']);
            await worker.suspendForAccountSwitch();

            latePause.resolve(pauseSnapshot('late-dropped-token'));
            await pausing;

            expect(mockMarkDownloadItemPaused).not.toHaveBeenCalled();
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }

          // (c) Zero-row markDownloadItemPaused (returns false) does not clear pendingCleanRestarts.
          {
            let allowTransport = true;
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest.fn().mockImplementationOnce(async () => {
                allowTransport = false;
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token'))
                .mockResolvedValueOnce(pauseSnapshot('zero-row-pause-token')),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );
            const item = makeDraftItem();

            await seedInterruptedPause(worker, item);
            await FileSystem.writeAsStringAsync(dest, 'part');
            mockClearDownloadItemResumeState
              .mockRejectedValueOnce(new Error('restartOrFail reset failed'))
              .mockRejectedValueOnce(new Error('processNext reset failed'));
            await worker.start([{ ...item, status: 'downloading' }]);
            await worker.suspendForAccountSwitch();

            allowTransport = true;
            void worker.start([{ ...item, status: 'downloading' }]);
            await flushMicrotasks();
            await flushMicrotasks();

            mockMarkDownloadItemPaused.mockResolvedValueOnce(false);
            await worker.pause('user');
            expect(worker.hasInterruptedPause('item-1')).toBe(true);

            mockMarkDownloadItemPaused.mockResolvedValueOnce(false);
            await worker.suspendForAccountSwitch();
            expect(worker.hasInterruptedPause('item-1')).toBe(true);
          }
        });

        it('disqualifies rejected tokens before restartOrFail async cleanup so switch or cancel forces a clean restart with forceRefresh', async () => {
          const makeDraftItem = () =>
            makeItem({
              kind: 'audio',
              resourceName: 'Draft Chapter',
              bytesTotal: 10,
              localFilePath: dest,
              userId: 7,
            });

          // (a) Account switch during FileSystem.deleteAsync in restartOrFail.
          {
            const deleteStarted = createDeferred<void>();
            const releaseDelete = createDeferred<void>();
            const deleteSpy = jest
              .spyOn(FileSystem, 'deleteAsync')
              .mockImplementationOnce(async () => {
                deleteStarted.resolve();
                await releaseDelete.promise;
              });
            const resolver = jest.fn(defaultResolver);
            const downloadAsync = jest
              .fn()
              .mockReturnValueOnce(new Promise(() => {}))
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              });
            const resumeAsync = jest.fn().mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest, 200);
            });
            const pauseAsync = jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('rejected-token'))
              .mockResolvedValueOnce(pauseSnapshot('must-not-be-captured'));
            const createSpy = spyResumable({
              downloadAsync,
              resumeAsync,
              pauseAsync,
            });
            const worker = new DownloadQueueWorker(resolver);
            const item = makeDraftItem();

            await seedInterruptedPause(worker, item);
            await FileSystem.writeAsStringAsync(dest, 'part');

            const run = worker.start([{ ...item, status: 'downloading' }]);
            await deleteStarted.promise;

            mockMarkDownloadItemPaused.mockClear();
            // The switch waits for the deletion, so release it before awaiting.
            const suspending = worker.suspendForAccountSwitch();
            await flushMicrotasks();
            releaseDelete.resolve();
            await suspending;
            await run;
            deleteSpy.mockRestore();

            expect(pauseAsync).toHaveBeenCalledTimes(1);
            expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
              'item-1',
              undefined,
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(true);

            resolver.mockClear();
            await worker.start([
              {
                ...item,
                status: 'paused',
                resumeData: JSON.stringify(pauseSnapshot('rejected-token')),
              },
            ]);
            expect(resolver).toHaveBeenCalledWith(
              expect.objectContaining({ id: 'item-1', resumeData: undefined }),
              expect.objectContaining({ forceRefresh: true }),
            );
            expect(createSpy.mock.calls[2]?.[4]).toBeUndefined();
            expect(resumeAsync).toHaveBeenCalledTimes(1);
            expect(downloadAsync).toHaveBeenCalledTimes(2);
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }

          // (b) cancel() during clearDownloadItemResumeState in restartOrFail.
          {
            const resetStarted = createDeferred<void>();
            const releaseReset = createDeferred<boolean>();
            const resolver = jest.fn(defaultResolver);
            const downloadAsync = jest
              .fn()
              .mockReturnValueOnce(new Promise(() => {}))
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              });
            const resumeAsync = jest.fn().mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest, 200);
            });
            const pauseAsync = jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('rejected-token'))
              .mockResolvedValueOnce(pauseSnapshot('must-not-be-captured'));
            const createSpy = spyResumable({
              downloadAsync,
              resumeAsync,
              pauseAsync,
            });
            const worker = new DownloadQueueWorker(resolver);
            const item = makeDraftItem();

            await seedInterruptedPause(worker, item);
            await FileSystem.writeAsStringAsync(dest, 'part');
            mockClearDownloadItemResumeState
              .mockImplementationOnce(() => {
                resetStarted.resolve();
                return releaseReset.promise;
              })
              .mockResolvedValueOnce(true);

            const run = worker.start([{ ...item, status: 'downloading' }]);
            await resetStarted.promise;

            mockMarkDownloadItemCancelled.mockClear();
            await expect(worker.cancel()).resolves.toBe(true);
            releaseReset.resolve(false);
            await run;

            expect(pauseAsync).toHaveBeenCalledTimes(1);
            expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
              'item-1',
              undefined,
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(true);

            resolver.mockClear();
            await worker.start([
              {
                ...item,
                status: 'cancelled',
                resumeData: JSON.stringify(pauseSnapshot('rejected-token')),
              },
            ]);
            expect(mockClearDownloadItemResumeState).toHaveBeenLastCalledWith(
              'item-1',
              { includeCancelled: true },
            );
            expect(resolver).toHaveBeenCalledWith(
              expect.objectContaining({ id: 'item-1', resumeData: undefined }),
              expect.objectContaining({ forceRefresh: true }),
            );
            expect(createSpy.mock.calls[2]?.[4]).toBeUndefined();
            expect(resumeAsync).toHaveBeenCalledTimes(1);
            expect(downloadAsync).toHaveBeenCalledTimes(2);
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }
        });

        it('preserves forceRefresh when pause+resume races clearDownloadItemResumeState or when resolver is interrupted across account switches', async () => {
          const makeDraftItem = () =>
            makeItem({
              kind: 'audio',
              resourceName: 'Draft Chapter',
              bytesTotal: 10,
              localFilePath: dest,
              userId: 7,
            });

          // (a) pause() + resume() while clearDownloadItemResumeState is in flight:
          // never invokes resolver with an aborted signal and preserves forceRefresh: true.
          {
            let allowTransport = true;
            const resetStarted = createDeferred<void>();
            const finishReset = createDeferred<boolean>();
            const observedSignals: boolean[] = [];
            const resolver = jest.fn(
              async (
                _item: DownloadQueueItem,
                options?: { signal?: AbortSignal; forceRefresh?: boolean },
              ) => {
                observedSignals.push(Boolean(options?.signal?.aborted));
                if (options?.signal?.aborted) {
                  throw new Error('AbortError');
                }
                return defaultResolver();
              },
            );
            const downloadAsync = jest
              .fn()
              .mockReturnValueOnce(new Promise(() => {}))
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              });
            const resumeAsync = jest.fn().mockImplementationOnce(async () => {
              allowTransport = false;
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest, 200);
            });
            spyResumable({
              downloadAsync,
              resumeAsync,
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token')),
            });
            const worker = new DownloadQueueWorker(
              resolver,
              async () => allowTransport,
            );
            const item = makeDraftItem();

            await seedInterruptedPause(worker, item);
            await FileSystem.writeAsStringAsync(dest, 'part');
            mockClearDownloadItemResumeState
              .mockRejectedValueOnce(new Error('db locked'))
              .mockImplementationOnce(() => {
                resetStarted.resolve();
                return finishReset.promise;
              });

            await worker.start([{ ...item, status: 'downloading' }]);
            await worker.suspendForAccountSwitch();

            allowTransport = true;
            resolver.mockClear();
            observedSignals.length = 0;

            const restarted = worker.start([
              { ...item, status: 'downloading' },
            ]);
            await resetStarted.promise;

            await worker.pause('user');
            await worker.resume();
            finishReset.resolve(true);
            await restarted;

            expect(observedSignals).toEqual([false]);
            expect(resolver).toHaveBeenCalledTimes(1);
            expect(resolver).toHaveBeenCalledWith(
              expect.objectContaining({ id: 'item-1', resumeData: undefined }),
              expect.objectContaining({ forceRefresh: true }),
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }

          // (b) Account switch interrupting resolver after clearDownloadItemResumeState succeeded
          // preserves forceRefresh: true on owner return while keeping hasInterruptedPause false.
          {
            let allowTransport = true;
            const resolveStarted = createDeferred<void>();
            const finishFirstResolve = createDeferred<{
              url: string;
              ext: string;
            }>();
            const resolver = jest
              .fn()
              .mockImplementationOnce(defaultResolver)
              .mockImplementationOnce(defaultResolver)
              .mockImplementationOnce(() => {
                resolveStarted.resolve();
                return finishFirstResolve.promise;
              })
              .mockImplementationOnce(defaultResolver);
            const downloadAsync = jest
              .fn()
              .mockReturnValueOnce(new Promise(() => {}))
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              });
            const resumeAsync = jest.fn().mockImplementationOnce(async () => {
              allowTransport = false;
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest, 200);
            });
            spyResumable({
              downloadAsync,
              resumeAsync,
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token')),
            });
            const worker = new DownloadQueueWorker(
              resolver,
              async () => allowTransport,
            );
            const item = makeDraftItem();

            await seedInterruptedPause(worker, item);
            await FileSystem.writeAsStringAsync(dest, 'part');
            mockClearDownloadItemResumeState
              .mockRejectedValueOnce(new Error('db locked'))
              .mockResolvedValueOnce(true);

            await worker.start([{ ...item, status: 'downloading' }]);
            await worker.suspendForAccountSwitch();

            allowTransport = true;
            const interruptedStart = worker.start([
              { ...item, status: 'downloading' },
            ]);
            await resolveStarted.promise;
            // SQLite clean-restart reset already succeeded before resolver was interrupted.
            expect(worker.hasInterruptedPause('item-1')).toBe(false);

            await worker.suspendForAccountSwitch();
            finishFirstResolve.reject(new Error('AbortError'));
            await interruptedStart;

            // Owner returns after switch: resolver still receives forceRefresh: true.
            await worker.start([{ ...item, status: 'queued' }]);
            expect(resolver).toHaveBeenLastCalledWith(
              expect.objectContaining({ id: 'item-1' }),
              expect.objectContaining({ forceRefresh: true }),
            );
            expect(
              resolver.mock.calls[resolver.mock.calls.length - 1]?.[0]
                ?.resumeData,
            ).toBeUndefined();
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }
        });

        it('clears pendingCleanRestarts on fresh-snapshot pause, transport-loss pause, and account switch', async () => {
          const makeDraftItem = () =>
            makeItem({
              kind: 'audio',
              resourceName: 'Draft Chapter',
              bytesTotal: 10,
              localFilePath: dest,
              userId: 7,
            });

          async function seedPendingCleanRestartWithFailedProcessNextReset(
            worker: DownloadQueueWorker,
            item: DownloadQueueItem,
            setTransport: (allowed: boolean) => void,
          ) {
            await seedInterruptedPause(worker, item);
            await FileSystem.writeAsStringAsync(dest, 'part');
            mockClearDownloadItemResumeState
              .mockRejectedValueOnce(new Error('restartOrFail reset failed'))
              .mockRejectedValueOnce(new Error('processNext reset failed'));
            await worker.start([{ ...item, status: 'downloading' }]);
            await worker.suspendForAccountSwitch();
            setTransport(true);
          }

          // (a) Fresh-snapshot pause('user') clears pendingCleanRestarts.
          {
            let allowTransport = true;
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest.fn().mockImplementationOnce(async () => {
                allowTransport = false;
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token'))
                .mockResolvedValueOnce(pauseSnapshot('fresh-user-pause')),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );
            const item = makeDraftItem();
            await seedPendingCleanRestartWithFailedProcessNextReset(
              worker,
              item,
              v => {
                allowTransport = v;
              },
            );
            void worker.start([{ ...item, status: 'downloading' }]);
            await flushMicrotasks();
            await flushMicrotasks();

            expect(worker.hasInterruptedPause('item-1')).toBe(true);
            await worker.pause('user');
            expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
              'item-1',
              expect.stringContaining('fresh-user-pause'),
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }

          // (b) Fresh-snapshot pauseAfterTransportLoss clears pendingCleanRestarts.
          {
            let allowTransport = true;
            const secondDownload = createDeferred<unknown>();
            spyResumable({
              downloadAsync: jest
                .fn()
                .mockReturnValueOnce(new Promise(() => {}))
                .mockReturnValueOnce(secondDownload.promise),
              resumeAsync: jest.fn().mockImplementationOnce(async () => {
                allowTransport = false;
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token'))
                .mockResolvedValueOnce(pauseSnapshot('fresh-transport-pause')),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );
            const item = makeDraftItem();
            await seedPendingCleanRestartWithFailedProcessNextReset(
              worker,
              item,
              v => {
                allowTransport = v;
              },
            );
            const run = worker.start([{ ...item, status: 'downloading' }]);
            await flushMicrotasks();
            await flushMicrotasks();

            expect(worker.hasInterruptedPause('item-1')).toBe(true);
            allowTransport = false;
            secondDownload.reject(new Error('network lost'));
            await run;

            expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
              'item-1',
              expect.stringContaining('fresh-transport-pause'),
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }

          // (c) Fresh-snapshot suspendForAccountSwitch clears pendingCleanRestarts on direct persist,
          // retry persist, and double-DB-failure (where interruptedPauses retains the fresh snapshot).
          for (const dbFailures of [0, 1, 2] as const) {
            let allowTransport = true;
            const createSpy = spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest
                .fn()
                .mockImplementationOnce(async () => {
                  allowTransport = false;
                  await FileSystem.writeAsStringAsync(dest, '0123456789');
                  return ok(dest, 200);
                })
                .mockReturnValue(new Promise(() => {})),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token'))
                .mockResolvedValueOnce(
                  pauseSnapshot(`fresh-switch-${dbFailures}`),
                ),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );
            const item = makeDraftItem();
            await seedPendingCleanRestartWithFailedProcessNextReset(
              worker,
              item,
              v => {
                allowTransport = v;
              },
            );
            void worker.start([{ ...item, status: 'downloading' }]);
            await flushMicrotasks();
            await flushMicrotasks();

            for (let i = 0; i < dbFailures; i++) {
              mockMarkDownloadItemPaused.mockRejectedValueOnce(
                new Error(`db fail ${i + 1}`),
              );
            }

            await worker.suspendForAccountSwitch();
            expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
              'item-1',
              expect.stringContaining(`fresh-switch-${dbFailures}`),
            );
            if (dbFailures < 2) {
              expect(worker.hasInterruptedPause('item-1')).toBe(false);
            } else {
              // Retained in interruptedPauses (not pendingCleanRestarts): next start resumes with fresh snapshot.
              expect(worker.hasInterruptedPause('item-1')).toBe(true);
              void worker.start([{ ...item, status: 'downloading' }]);
              await flushMicrotasks();
              await flushMicrotasks();
              expect(
                createSpy.mock.calls[createSpy.mock.calls.length - 1]?.[4],
              ).toBe(`fresh-switch-${dbFailures}`);
            }
          }
        });

        it('returns to idle when pause() races handleItemComplete on the last queued item so future starts are not wedged', async () => {
          for (const pauseOutcome of ['resolve', 'reject'] as const) {
            mockMarkDownloadItemPaused.mockClear();
            mockMarkDownloadItemCompleted.mockClear();

            const completedWriteStarted = createDeferred<void>();
            const finishCompletedWrite = createDeferred<void>();
            const pauseSettled = createDeferred<unknown>();

            const nextDest = 'file:///documents/downloads/1/item-next.mp3';
            const downloadAsync = jest
              .fn()
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              })
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(nextDest, '0123456789');
                return ok(nextDest, 200);
              });
            spyResumable({
              downloadAsync,
              pauseAsync: jest.fn().mockReturnValue(pauseSettled.promise),
            });
            const worker = new DownloadQueueWorker(defaultResolver);

            mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
              completedWriteStarted.resolve();
              return finishCompletedWrite.promise;
            });

            const run = worker.start([makeItem({ userId: 7 })]);
            await completedWriteStarted.promise;

            const pausing = worker.pause('user');
            if (pauseOutcome === 'resolve') {
              pauseSettled.resolve(pauseSnapshot('late-pause-token'));
            } else {
              pauseSettled.reject(new Error('No download object available'));
            }
            await pausing;

            finishCompletedWrite.resolve();
            await run;

            expect(worker.getState()).toBe('idle');
            expect(worker.getPauseReason()).toBeNull();
            expect(mockMarkDownloadItemPaused).not.toHaveBeenCalled();

            await worker.start([makeItem({ id: 'item-next', userId: 7 })]);
            expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
              'item-next',
              nextDest,
              10,
            );
            expect(worker.getState()).toBe('idle');
          }
        });

        it('keeps remaining queued items paused when pause() races handleItemComplete', async () => {
          const completedWriteStarted = createDeferred<void>();
          const finishCompletedWrite = createDeferred<void>();
          const dest2 = 'file:///documents/downloads/1/item-2.mp3';

          const downloadAsync = jest
            .fn()
            .mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest, 200);
            })
            .mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest2, '0123456789');
              return ok(dest2, 200);
            });
          spyResumable({
            downloadAsync,
            pauseAsync: jest
              .fn()
              .mockRejectedValue(new Error('No download object available')),
          });
          const worker = new DownloadQueueWorker(defaultResolver);

          mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
            completedWriteStarted.resolve();
            return finishCompletedWrite.promise;
          });

          const run = worker.start([
            makeItem({ id: 'item-1', userId: 7 }),
            makeItem({ id: 'item-2', userId: 7 }),
          ]);
          await completedWriteStarted.promise;

          await worker.pause('user');
          finishCompletedWrite.resolve();
          await run;

          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('user');
          expect(downloadAsync).toHaveBeenCalledTimes(1);

          await worker.resume();
          expect(downloadAsync).toHaveBeenCalledTimes(2);
          expect(mockMarkDownloadItemCompleted).toHaveBeenLastCalledWith(
            'item-2',
            dest2,
            10,
          );
          expect(worker.getState()).toBe('idle');
        });

        it('returns to idle when pause() races terminal restartOrFail on the last queued item', async () => {
          const failWriteStarted = createDeferred<void>();
          const finishFailWrite = createDeferred<void>();
          const nextDest = 'file:///documents/downloads/1/item-next.mp3';

          const downloadAsync = jest
            .fn()
            .mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, 'not-found');
              return ok(dest, 404);
            })
            .mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(nextDest, '0123456789');
              return ok(nextDest, 200);
            });
          spyResumable({
            downloadAsync,
            pauseAsync: jest
              .fn()
              .mockRejectedValue(new Error('No download object available')),
          });
          const worker = new DownloadQueueWorker(defaultResolver);

          mockMarkDownloadItemFailed.mockImplementationOnce(() => {
            failWriteStarted.resolve();
            return finishFailWrite.promise;
          });

          const run = worker.start([makeItem({ kind: 'audio', userId: 7 })]);
          await failWriteStarted.promise;

          await worker.pause('user');
          finishFailWrite.resolve();
          await run;

          expect(mockMarkDownloadItemFailed).toHaveBeenCalledWith('item-1');
          expect(worker.getState()).toBe('idle');
          expect(worker.getPauseReason()).toBeNull();

          await worker.start([makeItem({ id: 'item-next', userId: 7 })]);
          expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
            'item-next',
            nextDest,
            10,
          );
          expect(worker.getState()).toBe('idle');
        });

        it('holds the suspendForAccountSwitch() barrier through markDownloadItemCompleted so a successor attempt cannot inherit stale interruptedPauses', async () => {
          const completedWriteStarted = createDeferred<void>();
          const finishCompletedWrite = createDeferred<void>();

          const createSpy = spyResumable({
            downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            resumeAsync: jest.fn().mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return okResumed(dest, 0, 10);
            }),
            pauseAsync: jest
              .fn()
              .mockResolvedValueOnce(pauseSnapshot('stale-completed-token')),
          });
          const worker = new DownloadQueueWorker(defaultResolver);
          const item = makeItem({
            kind: 'audio',
            localFilePath: dest,
            userId: 7,
          });

          await seedInterruptedPause(worker, item);
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          mockMarkDownloadItemPaused.mockClear();
          mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
            completedWriteStarted.resolve();
            return finishCompletedWrite.promise;
          });

          const run = worker.start([{ ...item, status: 'downloading' }]);
          await completedWriteStarted.promise;
          const callsBeforeAttempt2 = createSpy.mock.calls.length;

          const suspend = worker.suspendForAccountSwitch();
          // Re-enqueueing the same id while completion is still in flight must
          // wait behind the suspension barrier instead of inheriting v1's token.
          void worker.start([
            {
              ...item,
              sourceUrl: 'https://example.com/v2.mp3',
              status: 'queued',
              resumeData: undefined,
            },
          ]);
          await flushMicrotasks();
          await flushMicrotasks();
          expect(createSpy.mock.calls.length).toBe(callsBeforeAttempt2);

          finishCompletedWrite.resolve();
          await suspend;
          await run;
          await flushMicrotasks();
          await flushMicrotasks();

          expect(mockMarkDownloadItemPaused).not.toHaveBeenCalled();
          expect(worker.hasInterruptedPause('item-1')).toBe(false);
          expect(createSpy.mock.calls.length).toBe(callsBeforeAttempt2 + 1);
          expect(
            createSpy.mock.calls[createSpy.mock.calls.length - 1]?.[4],
          ).toBeUndefined();
        });

        it('never lets a late markDownloadItemCompleted resolution from an earlier attempt clear a newer attempt interruptedPauses token', async () => {
          const attempt1CompletedStarted = createDeferred<void>();
          const finishAttempt1Completed = createDeferred<void>();

          const createSpy = spyResumable({
            downloadAsync: jest
              .fn()
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              })
              .mockReturnValue(new Promise(() => {})),
            resumeAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            pauseAsync: jest
              .fn()
              .mockRejectedValueOnce(new Error('No download object available'))
              .mockResolvedValueOnce(pauseSnapshot('attempt-2-token')),
          });
          const worker = new DownloadQueueWorker(defaultResolver);
          const item = makeItem({
            kind: 'audio',
            localFilePath: dest,
            userId: 7,
          });

          mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
            attempt1CompletedStarted.resolve();
            return finishAttempt1Completed.promise;
          });

          const attempt1Run = worker.start([item]);
          await attempt1CompletedStarted.promise;

          // Cancel finishes while attempt 1 is still awaiting markDownloadItemCompleted.
          await expect(worker.cancel()).resolves.toBe(true);
          expect(worker.getState()).toBe('idle');

          // A newer attempt starts for the same item and is suspended with a retained token.
          void worker.start([
            {
              ...item,
              sourceUrl: 'https://example.com/v2.mp3',
              status: 'queued',
            },
          ]);
          await flushMicrotasks();
          await flushMicrotasks();

          mockMarkDownloadItemPaused
            .mockRejectedValueOnce(new Error('db locked 1'))
            .mockRejectedValueOnce(new Error('db locked 2'));
          await worker.suspendForAccountSwitch();
          expect(worker.getState()).toBe('idle');
          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          // Attempt 1's completion now resolves after attempt 2 already owns item-1's retained token.
          finishAttempt1Completed.resolve();
          await attempt1Run;

          expect(worker.hasInterruptedPause('item-1')).toBe(true);

          void worker.start([{ ...item, status: 'downloading' }]);
          await flushMicrotasks();
          await flushMicrotasks();
          expect(
            createSpy.mock.calls[createSpy.mock.calls.length - 1]?.[4],
          ).toBe('attempt-2-token');
        });

        it('falls back to persistSuspendedPause and retains recovery when markDownloadItemCompleted rejects during suspendForAccountSwitch()', async () => {
          // (a) Completion write rejects, fallback pause write succeeds.
          {
            const completedWriteStarted = createDeferred<void>();
            const finishCompletedWrite = createDeferred<void>();

            spyResumable({
              downloadAsync: jest.fn().mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
            });
            const worker = new DownloadQueueWorker(defaultResolver);

            mockMarkDownloadItemPaused.mockClear();
            mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
              completedWriteStarted.resolve();
              return finishCompletedWrite.promise;
            });

            const run = worker.start([
              makeItem({ kind: 'audio', localFilePath: dest, userId: 7 }),
            ]);
            await completedWriteStarted.promise;

            const suspend = worker.suspendForAccountSwitch();
            finishCompletedWrite.reject(new Error('sqlite busy'));
            await expect(suspend).resolves.toBeUndefined();
            await run;

            expect(worker.getState()).toBe('idle');
            expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
              'item-1',
              undefined,
            );
            expect(worker.hasInterruptedPause('item-1')).toBe(false);
          }

          // (b) Completion write rejects and fallback pause fails twice -> retains recovery.
          {
            resetFileSystemMock();
            const completedWriteStarted = createDeferred<void>();
            const finishCompletedWrite = createDeferred<void>();

            const createSpy = spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              resumeAsync: jest.fn().mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return okResumed(dest, 0, 10);
              }),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('retained-recovery-tok')),
            });
            createSpy.mockClear();
            const worker = new DownloadQueueWorker(defaultResolver);
            const item = makeItem({
              kind: 'audio',
              localFilePath: dest,
              userId: 7,
            });

            await seedInterruptedPause(worker, item);

            mockMarkDownloadItemPaused.mockClear();
            mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
              completedWriteStarted.resolve();
              return finishCompletedWrite.promise;
            });

            const run = worker.start([{ ...item, status: 'downloading' }]);
            await completedWriteStarted.promise;

            mockMarkDownloadItemPaused
              .mockRejectedValueOnce(new Error('pause fail 1'))
              .mockRejectedValueOnce(new Error('pause fail 2'));

            const suspend = worker.suspendForAccountSwitch();
            finishCompletedWrite.reject(new Error('sqlite busy'));
            await expect(suspend).resolves.toBeUndefined();
            await run;

            expect(worker.getState()).toBe('idle');
            expect(worker.hasInterruptedPause('item-1')).toBe(true);
            expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
              'item-1',
              expect.stringContaining('retained-recovery-tok'),
            );
          }
        });

        it('does not clear this.active or break cancel() when markDownloadItemCompleted resolves while cancel() is awaiting pauseAsync', async () => {
          const completedWriteStarted = createDeferred<void>();
          const finishCompletedWrite = createDeferred<void>();
          const pauseStarted = createDeferred<void>();
          const finishPause = createDeferred<unknown>();

          spyResumable({
            downloadAsync: jest.fn().mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest, 200);
            }),
            pauseAsync: jest.fn().mockImplementationOnce(() => {
              pauseStarted.resolve();
              return finishPause.promise;
            }),
          });
          const worker = new DownloadQueueWorker(defaultResolver);

          mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
            completedWriteStarted.resolve();
            return finishCompletedWrite.promise;
          });

          const run = worker.start([makeItem({ userId: 7 })]);
          await completedWriteStarted.promise;

          const cancelling = worker.cancel();
          await pauseStarted.promise;

          // Completion resolves while cancel() is still awaiting pauseAsync().
          finishCompletedWrite.resolve();
          await run;

          finishPause.reject(new Error('No download object available'));
          await expect(cancelling).resolves.toBe(true);
          expect(worker.getState()).toBe('idle');
        });

        it('does not clear or advance a successor slot when an older markDownloadItemCompleted resolves after dropItems()', async () => {
          const completedWriteStarted = createDeferred<void>();
          const finishCompletedWrite = createDeferred<void>();
          const item2DownloadStarted = createDeferred<void>();

          const createSpy = spyResumable({
            downloadAsync: jest
              .fn()
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              })
              .mockImplementationOnce(() => {
                item2DownloadStarted.resolve();
                return new Promise(() => {});
              })
              .mockReturnValue(new Promise(() => {})),
            pauseAsync: jest
              .fn()
              .mockRejectedValueOnce(new Error('No download object available')),
          });
          createSpy.mockClear();
          const worker = new DownloadQueueWorker(defaultResolver);

          mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
            completedWriteStarted.resolve();
            return finishCompletedWrite.promise;
          });

          const run = worker.start([
            makeItem({ id: 'item-1', userId: 7 }),
            makeItem({ id: 'item-2', userId: 7 }),
            makeItem({ id: 'item-3', userId: 7 }),
          ]);
          await completedWriteStarted.promise;

          await worker.dropItems(['item-1']);
          await item2DownloadStarted.promise;

          expect(worker.getState()).toBe('downloading');
          expect(createSpy).toHaveBeenCalledTimes(2);

          // Late completion for dropped item-1 must not advance item-3 or idle the worker.
          finishCompletedWrite.resolve();
          await run;
          await flushMicrotasks();

          expect(worker.getState()).toBe('downloading');
          expect(createSpy).toHaveBeenCalledTimes(2);
        });

        it('does not clear or advance a same-generation restart when an older markDownloadItemCompleted or empty-write markDownloadItemFailed resolves', async () => {
          // (a) Active download completion resolving during a same-generation restart.
          {
            const completedWriteStarted = createDeferred<void>();
            const finishCompletedWrite = createDeferred<void>();
            const item2DownloadStarted = createDeferred<void>();

            const createSpy = spyResumable({
              downloadAsync: jest
                .fn()
                .mockImplementationOnce(async () => {
                  await FileSystem.writeAsStringAsync(dest, '0123456789');
                  return ok(dest, 200);
                })
                .mockImplementationOnce(() => {
                  item2DownloadStarted.resolve();
                  return new Promise(() => {});
                })
                .mockReturnValue(new Promise(() => {})),
              pauseAsync: jest
                .fn()
                .mockRejectedValueOnce(
                  new Error('No download object available'),
                ),
            });
            createSpy.mockClear();
            const worker = new DownloadQueueWorker(defaultResolver);

            mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
              completedWriteStarted.resolve();
              return finishCompletedWrite.promise;
            });

            const run1 = worker.start([makeItem({ id: 'item-1', userId: 7 })]);
            await completedWriteStarted.promise;

            await expect(worker.cancel()).resolves.toBe(true);
            void worker.start([
              makeItem({ id: 'item-2', userId: 7 }),
              makeItem({ id: 'item-3', userId: 7 }),
            ]);
            await item2DownloadStarted.promise;
            expect(createSpy).toHaveBeenCalledTimes(2);

            finishCompletedWrite.resolve();
            await run1;
            await flushMicrotasks();

            expect(worker.getState()).toBe('downloading');
            expect(createSpy).toHaveBeenCalledTimes(2);
          }

          // (b) Empty inline write failure resolving during a same-generation restart.
          {
            resetFileSystemMock();
            const failWriteStarted = createDeferred<void>();
            const finishFailWrite = createDeferred<void>();
            const item2DownloadStarted = createDeferred<void>();

            const createSpy = spyResumable({
              downloadAsync: jest
                .fn()
                .mockImplementationOnce(() => {
                  item2DownloadStarted.resolve();
                  return new Promise(() => {});
                })
                .mockReturnValue(new Promise(() => {})),
            });
            createSpy.mockClear();
            const worker = new DownloadQueueWorker(defaultResolver);

            mockMarkDownloadItemFailed.mockImplementationOnce(() => {
              failWriteStarted.resolve();
              return finishFailWrite.promise;
            });

            const run1 = worker.start([
              makeItem({
                id: 'text-empty',
                kind: 'text',
                serializedContent: '',
                userId: 7,
              }),
            ]);
            await failWriteStarted.promise;

            await expect(worker.cancel()).resolves.toBe(true);
            void worker.start([
              makeItem({ id: 'item-2', userId: 7 }),
              makeItem({ id: 'item-3', userId: 7 }),
            ]);
            await item2DownloadStarted.promise;
            expect(createSpy).toHaveBeenCalledTimes(1);

            finishFailWrite.resolve();
            await run1;
            await flushMicrotasks();

            expect(worker.getState()).toBe('downloading');
            expect(createSpy).toHaveBeenCalledTimes(1);
          }
        });

        it('excludes a completing item from userPausedItemIds on pause + suspendForAccountSwitch() while preserving queued items, unless completion fails', async () => {
          // (a) Completion succeeds -> item-1 not marked user-paused, item-2 is.
          {
            const completedWriteStarted = createDeferred<void>();
            const finishCompletedWrite = createDeferred<void>();

            spyResumable({
              downloadAsync: jest.fn().mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
              pauseAsync: jest
                .fn()
                .mockRejectedValue(new Error('No download object available')),
            });
            const worker = new DownloadQueueWorker(defaultResolver);

            mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
              completedWriteStarted.resolve();
              return finishCompletedWrite.promise;
            });

            const run = worker.start([
              makeItem({ id: 'item-1', userId: 7 }),
              makeItem({ id: 'item-2', userId: 7 }),
            ]);
            await completedWriteStarted.promise;

            await worker.pause('user');
            const suspend = worker.suspendForAccountSwitch();
            finishCompletedWrite.resolve();
            await suspend;
            await run;

            expect(worker.isUserPausedItem('item-1')).toBe(false);
            expect(worker.isUserPausedItem('item-2')).toBe(true);
          }

          // (b) Completion rejects -> fallback pause preserves user-paused identity on item-1 too.
          {
            resetFileSystemMock();
            const completedWriteStarted = createDeferred<void>();
            const finishCompletedWrite = createDeferred<void>();

            spyResumable({
              downloadAsync: jest.fn().mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
              pauseAsync: jest
                .fn()
                .mockRejectedValue(new Error('No download object available')),
            });
            const worker = new DownloadQueueWorker(defaultResolver);

            mockMarkDownloadItemPaused.mockClear();
            mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
              completedWriteStarted.resolve();
              return finishCompletedWrite.promise;
            });

            const run = worker.start([
              makeItem({ id: 'item-1', userId: 7 }),
              makeItem({ id: 'item-2', userId: 7 }),
            ]);
            await completedWriteStarted.promise;

            await worker.pause('user');
            const suspend = worker.suspendForAccountSwitch();
            finishCompletedWrite.reject(new Error('sqlite busy'));
            await suspend;
            await run;

            expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
              'item-1',
              undefined,
            );
            expect(worker.isUserPausedItem('item-1')).toBe(true);
            expect(worker.isUserPausedItem('item-2')).toBe(true);
          }
        });

        it('awaits inline text markDownloadItemCompleted during suspendForAccountSwitch() without pausing on success and falls back to pause on DB failure', async () => {
          // (a) Inline text completion succeeds during pause + suspendForAccountSwitch().
          {
            const completedWriteStarted = createDeferred<void>();
            const finishCompletedWrite = createDeferred<void>();
            const worker = new DownloadQueueWorker(defaultResolver);

            mockMarkDownloadItemPaused.mockClear();
            mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
              completedWriteStarted.resolve();
              return finishCompletedWrite.promise;
            });

            const run = worker.start([
              makeItem({
                id: 'text-1',
                kind: 'text',
                serializedContent: '{"ok":true}',
                userId: 7,
              }),
              makeItem({ id: 'item-2', userId: 7 }),
            ]);
            await completedWriteStarted.promise;

            await worker.pause('user');
            const suspend = worker.suspendForAccountSwitch();
            finishCompletedWrite.resolve();
            await suspend;
            await run;

            expect(mockMarkDownloadItemPaused).not.toHaveBeenCalled();
            expect(worker.isUserPausedItem('text-1')).toBe(false);
            expect(worker.isUserPausedItem('item-2')).toBe(true);
            expect(worker.getState()).toBe('idle');
          }

          // (b) Inline text completion rejects during suspendForAccountSwitch() -> falls back to pause.
          {
            resetFileSystemMock();
            const completedWriteStarted = createDeferred<void>();
            const finishCompletedWrite = createDeferred<void>();
            const worker = new DownloadQueueWorker(defaultResolver);

            mockMarkDownloadItemPaused.mockClear();
            mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
              completedWriteStarted.resolve();
              return finishCompletedWrite.promise;
            });

            const run = worker.start([
              makeItem({
                id: 'text-1',
                kind: 'text',
                serializedContent: '{"ok":true}',
                userId: 7,
              }),
            ]);
            await completedWriteStarted.promise;

            await worker.pause('user');
            const suspend = worker.suspendForAccountSwitch();
            finishCompletedWrite.reject(new Error('sqlite busy'));
            await expect(suspend).resolves.toBeUndefined();
            await run;

            expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
              'text-1',
              undefined,
            );
            expect(worker.isUserPausedItem('text-1')).toBe(true);
            expect(worker.getState()).toBe('idle');
          }
        });

        it.each(['reset', 'resolver'] as const)(
          'persists cancelled for only the claimed clean retry when cancel() lands during its %s',
          async phase => {
            let allowTransport = true;
            let rowStatus = 'downloading';
            const resetStarted = createDeferred<void>();
            const finishReset = createDeferred<void>();
            const resolverStarted = createDeferred<void>();
            const pendingResolve = createDeferred<{
              url: string;
              ext: string;
            }>();
            const resolver = jest.fn(defaultResolver);
            const createSpy = spyResumable({
              downloadAsync: jest
                .fn()
                .mockReturnValueOnce(new Promise(() => {}))
                .mockImplementationOnce(async () => {
                  await FileSystem.writeAsStringAsync(dest, '0123456789');
                  return ok(dest, 200);
                }),
              resumeAsync: jest.fn().mockImplementationOnce(async () => {
                allowTransport = false;
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest, 200);
              }),
              pauseAsync: jest
                .fn()
                .mockResolvedValueOnce(pauseSnapshot('rejected-token')),
            });
            const worker = new DownloadQueueWorker(
              resolver,
              async () => allowTransport,
            );
            const item = makeItem({
              kind: 'audio',
              resourceName: 'Draft Chapter',
              bytesTotal: 10,
              localFilePath: dest,
              userId: 7,
            });

            await seedInterruptedPause(worker, item);
            await FileSystem.writeAsStringAsync(dest, 'part');
            mockClearDownloadItemResumeState
              .mockRejectedValueOnce(new Error('db locked'))
              .mockImplementationOnce(async () => {
                resetStarted.resolve();
                await finishReset.promise;
                rowStatus = 'queued';
                return true;
              });
            mockMarkDownloadItemCancelled.mockImplementation(async () => {
              rowStatus = 'cancelled';
            });
            await worker.start([{ ...item, status: 'downloading' }]);
            await worker.suspendForAccountSwitch();

            allowTransport = true;
            if (phase === 'resolver') {
              resolver.mockImplementationOnce(() => {
                resolverStarted.resolve();
                return pendingResolve.promise;
              });
            }
            const retry = worker.start([
              { ...item, status: 'downloading' },
              makeItem({ id: 'item-2', userId: 7 }),
            ]);
            await resetStarted.promise;
            if (phase === 'resolver') {
              finishReset.resolve();
              await resolverStarted.promise;
              expect(rowStatus).toBe('queued');
            }

            const cancelling = worker.cancel();
            if (phase === 'reset') {
              finishReset.resolve();
            } else {
              pendingResolve.reject(new Error('AbortError'));
            }
            await expect(cancelling).resolves.toBe(true);
            await retry;

            expect(rowStatus).toBe('cancelled');
            expect(mockMarkDownloadItemCancelled.mock.calls).toEqual([
              ['item-1'],
            ]);
            expect(worker.getState()).toBe('idle');

            // A later Resume retries from scratch. During the reset phase even a
            // stale row token must be ignored; afterwards SQLite has no token.
            await worker.start([
              {
                ...item,
                status: 'cancelled',
                resumeData:
                  phase === 'reset'
                    ? JSON.stringify(pauseSnapshot('rejected-token'))
                    : undefined,
              },
            ]);
            expect(resolver).toHaveBeenLastCalledWith(
              expect.objectContaining({ id: 'item-1' }),
              expect.objectContaining({ forceRefresh: true }),
            );
            expect(
              createSpy.mock.calls[createSpy.mock.calls.length - 1]?.[4],
            ).toBeUndefined();
            expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
              'item-1',
              dest,
              10,
            );
          },
        );

        it.each(['download', 'resume', 'inline text'] as const)(
          'returns to idle when the %s completion write fails after a pause',
          async path => {
            const completedWriteStarted = createDeferred<void>();
            const finishCompletedWrite = createDeferred<void>();
            const nextDest = 'file:///docs/downloads/1/item-next.mp3';
            const downloadAsync = jest.fn();
            if (path === 'resume') {
              downloadAsync.mockReturnValueOnce(new Promise(() => {}));
            } else if (path === 'download') {
              downloadAsync.mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest);
              });
            }
            downloadAsync.mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(nextDest, '0123456789');
              return ok(nextDest);
            });
            const pauseAsync = jest.fn();
            if (path === 'resume') {
              pauseAsync.mockResolvedValueOnce(pauseSnapshot('first-pause'));
            }
            pauseAsync.mockRejectedValue(
              new Error('No download object available'),
            );
            spyResumable({
              downloadAsync,
              pauseAsync,
              resumeAsync: jest.fn().mockImplementation(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return okResumed(dest);
              }),
            });
            const worker = new DownloadQueueWorker(defaultResolver);
            mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
              completedWriteStarted.resolve();
              return finishCompletedWrite.promise;
            });

            let run = worker.start([
              path === 'inline text'
                ? makeItem({
                    kind: 'text',
                    serializedContent: '{"ok":true}',
                    userId: 7,
                  })
                : makeItem({ localFilePath: dest, userId: 7 }),
            ]);
            if (path === 'resume') {
              await flushMicrotasks();
              await flushMicrotasks();
              await worker.pause('user');
              run = worker.resume();
            }
            await completedWriteStarted.promise;

            await worker.pause('user');
            expect(worker.getState()).toBe('paused');
            finishCompletedWrite.reject(new Error('sqlite busy'));
            await run;

            expect(mockMarkDownloadItemFailed).toHaveBeenCalledWith('item-1');
            expect(worker.getState()).toBe('idle');
            expect(worker.getPauseReason()).toBeNull();

            await worker.start([makeItem({ id: 'item-next', userId: 7 })]);
            expect(mockMarkDownloadItemCompleted).toHaveBeenLastCalledWith(
              'item-next',
              nextDest,
              10,
            );
          },
        );

        it('stays paused when a completion write fails after a pause with items still queued', async () => {
          const completedWriteStarted = createDeferred<void>();
          const finishCompletedWrite = createDeferred<void>();
          const createSpy = spyResumable({
            pauseAsync: jest
              .fn()
              .mockRejectedValue(new Error('No download object available')),
          });
          createSpy.mockClear();
          const worker = new DownloadQueueWorker(defaultResolver);
          mockMarkDownloadItemCompleted.mockImplementationOnce(() => {
            completedWriteStarted.resolve();
            return finishCompletedWrite.promise;
          });

          const run = worker.start([
            makeItem({ userId: 7 }),
            makeItem({ id: 'item-2', userId: 7 }),
          ]);
          await completedWriteStarted.promise;
          await worker.pause('user');
          finishCompletedWrite.reject(new Error('sqlite busy'));
          await run;

          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('user');
          expect(createSpy).toHaveBeenCalledTimes(1);

          await worker.resume();
          expect(mockMarkDownloadItemCompleted).toHaveBeenLastCalledWith(
            'item-2',
            expect.any(String),
            10,
          );
          expect(worker.getState()).toBe('idle');
        });

        it('does not requeue a claim dropped while processNext() is yielding before the resolver', async () => {
          spyResumable();
          const resolver = jest.fn(
            async (_item: DownloadQueueItem) => await defaultResolver(),
          );
          const worker = new DownloadQueueWorker(resolver);
          // Land the drop in the gap between the last claim check returning
          // 'continue' and processNext() reading the aborted signal.
          const internals = worker as unknown as {
            abandonResolvingItem: (...args: unknown[]) => Promise<string>;
          };
          const abandon = internals.abandonResolvingItem.bind(worker);
          jest
            .spyOn(internals, 'abandonResolvingItem')
            .mockImplementationOnce(async (...args: unknown[]) => {
              const outcome = await abandon(...args);
              expect(outcome).toBe('continue');
              await worker.dropItems(['item-1']);
              return outcome;
            });

          await worker.start([
            makeItem({ userId: 7 }),
            makeItem({ id: 'item-2', userId: 7 }),
          ]);

          expect(resolver.mock.calls.map(([item]) => item.id)).toEqual([
            'item-2',
          ]);
          expect(mockMarkDownloadItemCompleted).toHaveBeenCalledTimes(1);
          expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
            'item-2',
            expect.any(String),
            10,
          );
          expect(worker.getState()).toBe('idle');
        });

        it('does not resume a rejected transfer when pause() and resume() land while its bytes are being deleted', async () => {
          const deleteStarted = createDeferred<void>();
          const releaseDelete = createDeferred<void>();
          const deleteSpy = jest
            .spyOn(FileSystem, 'deleteAsync')
            .mockImplementationOnce(async () => {
              deleteStarted.resolve();
              await releaseDelete.promise;
            });
          const downloadAsync = jest
            .fn()
            .mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, 'expired');
              return ok(dest, 403);
            })
            .mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return ok(dest);
            });
          const resumeAsync = jest.fn().mockImplementation(async () => {
            await FileSystem.writeAsStringAsync(dest, '0123456789');
            return okResumed(dest);
          });
          spyResumable({ downloadAsync, resumeAsync });
          const worker = new DownloadQueueWorker(defaultResolver);

          const run = worker.start([
            makeItem({ kind: 'audio', localFilePath: dest, userId: 7 }),
          ]);
          await deleteStarted.promise;
          await worker.pause('user');
          await worker.resume();
          // resume() left at its entry guard, before touching the row.
          expect(mockMarkDownloadItemDownloading).toHaveBeenCalledTimes(1);
          releaseDelete.resolve();
          await run;
          deleteSpy.mockRestore();

          expect(resumeAsync).not.toHaveBeenCalled();
          expect(downloadAsync).toHaveBeenCalledTimes(2);
          expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
          expect(mockMarkDownloadItemCompleted).toHaveBeenCalledTimes(1);
          expect(worker.getState()).toBe('idle');
        });

        it.each(['file stat', 'content hash'] as const)(
          'does not resume or complete twice when pause() and resume() land during the %s check',
          async check => {
            const checkStarted = createDeferred<void>();
            const releaseCheck = createDeferred<void>();
            const expectedHash = 'a'.repeat(64);
            const statSpy = jest.spyOn(FileSystem, 'getInfoAsync');
            if (check === 'file stat') {
              statSpy.mockImplementationOnce(async uri => {
                checkStarted.resolve();
                await releaseCheck.promise;
                return {
                  exists: true,
                  isDirectory: false,
                  size: 10,
                  uri,
                  modificationTime: 1,
                };
              });
            } else {
              mockSha256File.mockImplementationOnce(async () => {
                checkStarted.resolve();
                await releaseCheck.promise;
                return expectedHash;
              });
            }
            const resumeAsync = jest.fn().mockImplementation(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return okResumed(dest);
            });
            spyResumable({ resumeAsync });
            const worker = new DownloadQueueWorker(defaultResolver);

            const run = worker.start([
              makeItem({
                kind: 'audio',
                localFilePath: dest,
                userId: 7,
                serializedContent:
                  check === 'content hash'
                    ? JSON.stringify({ expectedContentHash: expectedHash })
                    : undefined,
              }),
            ]);
            await checkStarted.promise;
            await worker.pause('user');
            await worker.resume();
            expect(mockMarkDownloadItemDownloading).toHaveBeenCalledTimes(1);
            releaseCheck.resolve();
            await run;
            statSpy.mockRestore();

            expect(resumeAsync).not.toHaveBeenCalled();
            expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
            expect(mockMarkDownloadItemCompleted).toHaveBeenCalledTimes(1);
            expect(worker.getState()).toBe('idle');
          },
        );

        it.each(['verification', 'rejection'] as const)(
          'does not resume a transfer whose %s starts while resume() is marking the row downloading',
          async outcome => {
            const transfer = createDeferred<ReturnType<typeof ok>>();
            const markStarted = createDeferred<void>();
            const releaseMark = createDeferred<void>();
            const settleStarted = createDeferred<void>();
            const releaseSettle = createDeferred<void>();
            const statSpy = jest.spyOn(FileSystem, 'getInfoAsync');
            const deleteSpy = jest.spyOn(FileSystem, 'deleteAsync');
            const downloadAsync = jest
              .fn()
              .mockReturnValueOnce(transfer.promise)
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest);
              });
            const resumeAsync = jest.fn().mockImplementation(async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              return okResumed(dest);
            });
            spyResumable({ downloadAsync, resumeAsync });
            const worker = new DownloadQueueWorker(defaultResolver);

            const run = worker.start([
              makeItem({ kind: 'audio', localFilePath: dest, userId: 7 }),
            ]);
            await flushMicrotasks();
            await flushMicrotasks();
            await worker.pause('user');
            mockMarkDownloadItemDownloading.mockImplementationOnce(() => {
              markStarted.resolve();
              return releaseMark.promise;
            });
            const resuming = worker.resume();
            await markStarted.promise;

            // The original transfer finishes while resume() awaits its write.
            await FileSystem.writeAsStringAsync(dest, '0123456789');
            if (outcome === 'verification') {
              statSpy.mockImplementationOnce(async uri => {
                settleStarted.resolve();
                await releaseSettle.promise;
                return {
                  exists: true,
                  isDirectory: false,
                  size: 10,
                  uri,
                  modificationTime: 1,
                };
              });
            } else {
              deleteSpy.mockImplementationOnce(async () => {
                settleStarted.resolve();
                await releaseSettle.promise;
              });
            }
            transfer.resolve(ok(dest, outcome === 'rejection' ? 403 : 200));
            await settleStarted.promise;
            releaseMark.resolve();
            await resuming;
            expect(resumeAsync).not.toHaveBeenCalled();

            releaseSettle.resolve();
            await run;
            statSpy.mockRestore();
            deleteSpy.mockRestore();

            expect(resumeAsync).not.toHaveBeenCalled();
            expect(downloadAsync).toHaveBeenCalledTimes(
              outcome === 'rejection' ? 2 : 1,
            );
            expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
            expect(mockMarkDownloadItemCompleted).toHaveBeenCalledTimes(1);
            expect(worker.getState()).toBe('idle');
          },
        );

        it('can still resume after a completion write fails while transport is blocked', async () => {
          let allowTransport = true;
          const resumeAsync = jest.fn().mockImplementation(async () => {
            await FileSystem.writeAsStringAsync(dest, '0123456789');
            return okResumed(dest);
          });
          spyResumable({ resumeAsync });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            async () => allowTransport,
          );
          mockMarkDownloadItemCompleted.mockImplementationOnce(async () => {
            allowTransport = false;
            throw new Error('sqlite busy');
          });

          await worker.start([makeItem({ localFilePath: dest, userId: 7 })]);
          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('transport');
          expect(mockMarkDownloadItemPaused).toHaveBeenCalledTimes(1);
          expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
            'item-1',
            expect.stringContaining('resume-token'),
          );

          allowTransport = true;
          await worker.resume();

          expect(resumeAsync).toHaveBeenCalledTimes(1);
          expect(mockMarkDownloadItemCompleted).toHaveBeenCalledTimes(2);
          expect(worker.getState()).toBe('idle');
        });

        it('pauses the resumed native transfer on account switch after a completion write failed while transport was blocked', async () => {
          let allowTransport = true;
          const resumeStarted = createDeferred<void>();
          const pauseAsync = jest
            .fn()
            .mockResolvedValueOnce(pauseSnapshot('transport-token'))
            .mockResolvedValueOnce(pauseSnapshot('switch-token'));
          spyResumable({
            pauseAsync,
            resumeAsync: jest.fn().mockImplementation(() => {
              resumeStarted.resolve();
              return new Promise(() => {});
            }),
          });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            async () => allowTransport,
          );
          mockMarkDownloadItemCompleted.mockImplementationOnce(async () => {
            allowTransport = false;
            throw new Error('sqlite busy');
          });

          await worker.start([makeItem({ localFilePath: dest, userId: 7 })]);
          expect(worker.getPauseReason()).toBe('transport');
          expect(pauseAsync).toHaveBeenCalledTimes(1);

          allowTransport = true;
          void worker.resume();
          await resumeStarted.promise;
          await worker.suspendForAccountSwitch();

          expect(pauseAsync).toHaveBeenCalledTimes(2);
          expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
            'item-1',
            expect.stringContaining('switch-token'),
          );
          expect(worker.getState()).toBe('idle');
        });

        it('remembers a user pause across an account switch after a completion write failed while transport was blocked', async () => {
          let allowTransport = true;
          spyResumable();
          const worker = new DownloadQueueWorker(
            defaultResolver,
            async () => allowTransport,
          );
          mockMarkDownloadItemCompleted.mockImplementationOnce(async () => {
            allowTransport = false;
            throw new Error('sqlite busy');
          });

          await worker.start([makeItem({ localFilePath: dest, userId: 7 })]);
          expect(worker.getPauseReason()).toBe('transport');
          await worker.pause('user');
          await worker.suspendForAccountSwitch();

          expect(worker.isUserPausedItem('item-1')).toBe(true);
        });

        // The first native pause removes the task handler, so a second one on
        // the same transfer rejects with "No download object available".
        describe('older pause succeeds while a newer pause fails', () => {
          const missingObject = () => new Error('No download object available');

          /** User pause in flight, then the network drops and pauses again. */
          async function startOverlappingTransportPause() {
            let allowTransport = true;
            const transfer = createDeferred<unknown>();
            const firstPause =
              createDeferred<ReturnType<typeof pauseSnapshot>>();
            const secondPause = createDeferred<never>();
            const secondPauseStarted = createDeferred<void>();
            const restartStarted = createDeferred<void>();
            spyResumable({
              downloadAsync: jest
                .fn()
                .mockReturnValueOnce(transfer.promise)
                .mockImplementationOnce(() => {
                  restartStarted.resolve();
                  return new Promise(() => {});
                }),
              pauseAsync: jest
                .fn()
                .mockReturnValueOnce(firstPause.promise)
                .mockImplementationOnce(() => {
                  secondPauseStarted.resolve();
                  return secondPause.promise;
                }),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );
            const item = makeItem({ userId: 7 });
            const run = worker.start([item]);
            await flushMicrotasks();
            await flushMicrotasks();

            const pausing = worker.pause('user');
            allowTransport = false;
            transfer.reject(new Error('network lost'));
            await secondPauseStarted.promise;
            return {
              worker,
              item,
              run,
              pausing,
              firstPause,
              secondPause,
              restartStarted,
              restoreTransport: () => {
                allowTransport = true;
              },
            };
          }

          it.each(['older settles first', 'newer settles first'] as const)(
            'keeps the pause() snapshot when the transport-loss pause fails (%s)',
            async order => {
              const { worker, run, pausing, firstPause, secondPause } =
                await startOverlappingTransportPause();

              if (order === 'older settles first') {
                firstPause.resolve(pauseSnapshot('first-pause'));
                await pausing;
                secondPause.reject(missingObject());
                await run;
              } else {
                secondPause.reject(missingObject());
                await run;
                firstPause.resolve(pauseSnapshot('first-pause'));
                await pausing;
              }

              expect(worker.getState()).toBe('paused');
              expect(worker.getPauseReason()).toBe('user');
              expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
                'item-1',
                expect.stringContaining('first-pause'),
              );
              await worker.cancel();
              expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
                'item-1',
                expect.stringContaining('first-pause'),
              );
            },
          );

          it('does not let the older pause overwrite a restarted item after the newer pause failed', async () => {
            const {
              worker,
              item,
              run,
              pausing,
              firstPause,
              secondPause,
              restartStarted,
              restoreTransport,
            } = await startOverlappingTransportPause();
            secondPause.reject(missingObject());
            await run;

            await worker.suspendForAccountSwitch();
            restoreTransport();
            void worker.start([item]);
            await restartStarted.promise;
            mockMarkDownloadItemPaused.mockClear();

            firstPause.resolve(pauseSnapshot('first-pause'));
            await pausing;

            expect(mockMarkDownloadItemPaused).not.toHaveBeenCalled();
            expect(worker.getState()).toBe('downloading');
          });

          it.each(['older settles first', 'newer settles first'] as const)(
            'keeps the transport-loss snapshot when a later pause() fails (%s)',
            async order => {
              let allowTransport = true;
              const transfer = createDeferred<unknown>();
              const transportPauseStarted = createDeferred<void>();
              const transportPause =
                createDeferred<ReturnType<typeof pauseSnapshot>>();
              const userPause = createDeferred<never>();
              const resumeStarted = createDeferred<void>();
              spyResumable({
                downloadAsync: jest.fn().mockReturnValue(transfer.promise),
                pauseAsync: jest
                  .fn()
                  .mockImplementationOnce(() => {
                    transportPauseStarted.resolve();
                    return transportPause.promise;
                  })
                  .mockReturnValueOnce(userPause.promise)
                  .mockRejectedValue(missingObject()),
                resumeAsync: jest.fn().mockImplementation(() => {
                  resumeStarted.resolve();
                  return new Promise(() => {});
                }),
              });
              const worker = new DownloadQueueWorker(
                defaultResolver,
                async () => allowTransport,
              );
              const run = worker.start([makeItem({ userId: 7 })]);
              await flushMicrotasks();
              await flushMicrotasks();

              allowTransport = false;
              transfer.reject(new Error('network lost'));
              await transportPauseStarted.promise;
              allowTransport = true;
              void worker.resume();
              await resumeStarted.promise;
              const pausing = worker.pause('user');

              if (order === 'older settles first') {
                transportPause.resolve(pauseSnapshot('transport-pause'));
                await run;
                userPause.reject(missingObject());
                await pausing;
              } else {
                userPause.reject(missingObject());
                await pausing;
                transportPause.resolve(pauseSnapshot('transport-pause'));
                await run;
              }

              expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
                'item-1',
                expect.stringContaining('transport-pause'),
              );
              await worker.cancel();
              expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
                'item-1',
                expect.stringContaining('transport-pause'),
              );
            },
          );
        });

        describe('account-switch pause overlapping an older pause()', () => {
          /** Older pause in flight, resume(), then the switch pauses natively. */
          async function startOverlappingSwitchPause(
            olderPause: 'pause()' | 'transport-loss pause' = 'pause()',
          ) {
            let allowTransport = true;
            const transfer = createDeferred<unknown>();
            const firstPauseStarted = createDeferred<void>();
            const firstPause =
              createDeferred<ReturnType<typeof pauseSnapshot>>();
            const switchPause = createDeferred<
              FileSystem.DownloadPauseState | undefined
            >();
            const resumeStarted = createDeferred<void>();
            const pauseAsync = jest
              .fn()
              .mockImplementationOnce(() => {
                firstPauseStarted.resolve();
                return firstPause.promise;
              })
              .mockReturnValueOnce(switchPause.promise);
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(transfer.promise),
              pauseAsync,
              resumeAsync: jest.fn().mockImplementation(() => {
                resumeStarted.resolve();
                return new Promise(() => {});
              }),
            });
            const worker = new DownloadQueueWorker(
              defaultResolver,
              async () => allowTransport,
            );
            const run = worker.start([makeItem({ userId: 7 })]);
            await flushMicrotasks();
            await flushMicrotasks();

            let pausing = run;
            if (olderPause === 'pause()') {
              pausing = worker.pause('user');
            } else {
              allowTransport = false;
              transfer.reject(new Error('network lost'));
            }
            await firstPauseStarted.promise;
            allowTransport = true;
            void worker.resume();
            await resumeStarted.promise;
            const switching = worker.suspendForAccountSwitch();
            expect(pauseAsync).toHaveBeenCalledTimes(2);
            return { pausing, switching, firstPause, switchPause };
          }

          it('keeps the switch snapshot when the older pause() resolves late', async () => {
            const { pausing, switching, firstPause, switchPause } =
              await startOverlappingSwitchPause();
            switchPause.resolve(pauseSnapshot('switch-pause'));
            await switching;
            firstPause.resolve(pauseSnapshot('first-pause'));
            await pausing;

            expect(mockMarkDownloadItemPaused.mock.calls).toEqual([
              ['item-1', expect.stringContaining('switch-pause')],
            ]);
          });

          it.each([
            'rejects',
            'resolves undefined',
            'resolves without resumeData',
          ] as const)(
            'keeps the late pause() snapshot when the switch pause %s',
            async outcome => {
              const { pausing, switching, firstPause, switchPause } =
                await startOverlappingSwitchPause();
              if (outcome === 'rejects') {
                switchPause.reject(new Error('No download object available'));
              } else if (outcome === 'resolves undefined') {
                switchPause.resolve(undefined);
              } else {
                switchPause.resolve({
                  url: 'https://example.com/x.mp3',
                  fileUri: dest,
                  options: {},
                });
              }
              await switching;
              firstPause.resolve(pauseSnapshot('first-pause'));
              await pausing;

              expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
                'item-1',
                expect.stringContaining('first-pause'),
              );
            },
          );

          it('persists the older snapshot when it resolves before the switch pause rejects', async () => {
            const { pausing, switching, firstPause, switchPause } =
              await startOverlappingSwitchPause();
            firstPause.resolve(pauseSnapshot('first-pause'));
            await pausing;
            switchPause.reject(new Error('No download object available'));
            await switching;

            expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
              'item-1',
              expect.stringContaining('first-pause'),
            );
          });

          it.each(['pause()', 'transport-loss pause'] as const)(
            'does not retry an older failed %s write over the switch snapshot',
            async olderPause => {
              const { pausing, switching, firstPause, switchPause } =
                await startOverlappingSwitchPause(olderPause);
              const olderWriteStarted = createDeferred<void>();
              const olderWrite = createDeferred<boolean>();
              mockMarkDownloadItemPaused.mockImplementationOnce(() => {
                olderWriteStarted.resolve();
                return olderWrite.promise;
              });
              firstPause.resolve(pauseSnapshot('first-pause'));
              await olderWriteStarted.promise;
              switchPause.resolve(pauseSnapshot('switch-pause'));
              await switching;
              olderWrite.reject(new Error('db locked'));
              await pausing;

              expect(mockMarkDownloadItemPaused.mock.calls).toEqual([
                ['item-1', expect.stringContaining('first-pause')],
                ['item-1', expect.stringContaining('switch-pause')],
              ]);
            },
          );

          it('does not retry a failed switch write over a late pause() snapshot', async () => {
            const { pausing, switching, firstPause, switchPause } =
              await startOverlappingSwitchPause();
            const switchWriteStarted = createDeferred<void>();
            const switchWrite = createDeferred<boolean>();
            mockMarkDownloadItemPaused.mockImplementationOnce(() => {
              switchWriteStarted.resolve();
              return switchWrite.promise;
            });
            switchPause.reject(new Error('No download object available'));
            await switchWriteStarted.promise;
            firstPause.resolve(pauseSnapshot('first-pause'));
            await pausing;
            switchWrite.reject(new Error('db locked'));
            await switching;

            // A retry would add a third call that clears the stored token.
            expect(mockMarkDownloadItemPaused.mock.calls).toEqual([
              ['item-1', undefined],
              ['item-1', expect.stringContaining('first-pause')],
            ]);
          });
        });

        it('stays paused when an earlier pause() rejects after the transport-loss pause took over', async () => {
          const transportCheckStarted = createDeferred<void>();
          const transportCheck = createDeferred<boolean>();
          const firstPause = createDeferred<never>();
          const secondPauseStarted = createDeferred<void>();
          const secondPause =
            createDeferred<ReturnType<typeof pauseSnapshot>>();
          const pauseAsync = jest
            .fn()
            .mockReturnValueOnce(firstPause.promise)
            .mockImplementationOnce(() => {
              secondPauseStarted.resolve();
              return secondPause.promise;
            });
          const resumeAsync = jest.fn().mockImplementation(async () => {
            await FileSystem.writeAsStringAsync(dest, '0123456789');
            return okResumed(dest);
          });
          spyResumable({ pauseAsync, resumeAsync });
          const transportAllows = jest
            .fn()
            .mockResolvedValue(true)
            .mockResolvedValueOnce(true)
            .mockImplementationOnce(() => {
              transportCheckStarted.resolve();
              return transportCheck.promise;
            });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            transportAllows,
          );
          mockMarkDownloadItemCompleted.mockRejectedValueOnce(
            new Error('sqlite busy'),
          );

          const run = worker.start([
            makeItem({ localFilePath: dest, userId: 7 }),
          ]);
          await transportCheckStarted.promise;
          const pausing = worker.pause('user');
          transportCheck.resolve(false);
          await secondPauseStarted.promise;

          firstPause.reject(new Error('native pause error'));
          await pausing;
          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('user');

          secondPause.resolve(pauseSnapshot('second-pause'));
          await run;
          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('user');
          expect(pauseAsync).toHaveBeenCalledTimes(2);
          expect(mockMarkDownloadItemPaused).toHaveBeenCalledTimes(1);
          expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
            'item-1',
            expect.stringContaining('second-pause'),
          );

          await worker.resume();
          expect(resumeAsync).toHaveBeenCalledTimes(1);
          expect(mockMarkDownloadItemCompleted).toHaveBeenCalledTimes(2);
          expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
          expect(worker.getState()).toBe('idle');
        });

        it('does not let a transport-loss pause overwrite a restarted item after an earlier pause() rejected', async () => {
          const transportCheckStarted = createDeferred<void>();
          const transportCheck = createDeferred<boolean>();
          const firstPause = createDeferred<never>();
          const secondPauseStarted = createDeferred<void>();
          const secondPause =
            createDeferred<ReturnType<typeof pauseSnapshot>>();
          const restartStarted = createDeferred<void>();
          spyResumable({
            downloadAsync: jest
              .fn()
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest);
              })
              .mockImplementationOnce(() => {
                restartStarted.resolve();
                return new Promise(() => {});
              }),
            pauseAsync: jest
              .fn()
              .mockReturnValueOnce(firstPause.promise)
              .mockImplementationOnce(() => {
                secondPauseStarted.resolve();
                return secondPause.promise;
              }),
          });
          const transportAllows = jest
            .fn()
            .mockResolvedValue(true)
            .mockResolvedValueOnce(true)
            .mockImplementationOnce(() => {
              transportCheckStarted.resolve();
              return transportCheck.promise;
            });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            transportAllows,
          );
          mockMarkDownloadItemCompleted.mockRejectedValueOnce(
            new Error('sqlite busy'),
          );
          const item = makeItem({ localFilePath: dest, userId: 7 });

          const run = worker.start([item]);
          await transportCheckStarted.promise;
          const pausing = worker.pause('user');
          transportCheck.resolve(false);
          await secondPauseStarted.promise;
          firstPause.reject(new Error('native pause error'));
          await pausing;

          // Switch away and back, then restart while the second pause is pending.
          await worker.suspendForAccountSwitch();
          await worker.suspendForAccountSwitch();
          void worker.start([item]);
          await restartStarted.promise;
          mockMarkDownloadItemPaused.mockClear();

          secondPause.resolve(pauseSnapshot('second-pause'));
          await run;

          expect(mockMarkDownloadItemPaused).not.toHaveBeenCalled();
          expect(worker.getState()).toBe('downloading');
        });

        it('stays paused when the first pause() rejects after resume() and a second pause()', async () => {
          const firstPause = createDeferred<never>();
          const secondPause =
            createDeferred<ReturnType<typeof pauseSnapshot>>();
          const resumeStarted = createDeferred<void>();
          const pauseAsync = jest
            .fn()
            .mockReturnValueOnce(firstPause.promise)
            .mockReturnValueOnce(secondPause.promise);
          spyResumable({
            downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            pauseAsync,
            resumeAsync: jest.fn().mockImplementation(() => {
              resumeStarted.resolve();
              return new Promise(() => {});
            }),
          });
          const worker = new DownloadQueueWorker(defaultResolver);
          void worker.start([makeItem({ userId: 7 })]);
          await flushMicrotasks();
          await flushMicrotasks();

          const pausingFirst = worker.pause('user');
          void worker.resume();
          await resumeStarted.promise;
          const pausingSecond = worker.pause('user');
          expect(pauseAsync).toHaveBeenCalledTimes(2);

          firstPause.reject(new Error('native pause error'));
          await pausingFirst;
          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('user');

          secondPause.resolve(pauseSnapshot('second-pause'));
          await pausingSecond;
          expect(worker.getState()).toBe('paused');
          expect(mockMarkDownloadItemPaused.mock.calls).toEqual([
            ['item-1', expect.stringContaining('second-pause')],
          ]);
        });

        it('keeps the newer snapshot when the first pause() resolves after resume() and a second pause()', async () => {
          const firstPause = createDeferred<ReturnType<typeof pauseSnapshot>>();
          const resumeStarted = createDeferred<void>();
          spyResumable({
            downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
            pauseAsync: jest
              .fn()
              .mockReturnValueOnce(firstPause.promise)
              .mockResolvedValueOnce(pauseSnapshot('second-pause')),
            resumeAsync: jest.fn().mockImplementation(() => {
              resumeStarted.resolve();
              return new Promise(() => {});
            }),
          });
          const worker = new DownloadQueueWorker(defaultResolver);
          void worker.start([makeItem({ userId: 7 })]);
          await flushMicrotasks();
          await flushMicrotasks();

          const pausingFirst = worker.pause('user');
          void worker.resume();
          await resumeStarted.promise;
          await worker.pause('user');

          firstPause.resolve(pauseSnapshot('first-pause'));
          await pausingFirst;

          expect(worker.getState()).toBe('paused');
          expect(mockMarkDownloadItemPaused.mock.calls).toEqual([
            ['item-1', expect.stringContaining('second-pause')],
          ]);
          // cancel() while paused persists the in-memory snapshot.
          await worker.cancel();
          expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
            'item-1',
            expect.stringContaining('second-pause'),
          );
        });

        it('keeps the newer snapshot when a transport-loss pause resolves after resume() and a user pause()', async () => {
          let allowTransport = true;
          const transfer = createDeferred<unknown>();
          const transportPauseStarted = createDeferred<void>();
          const transportPause =
            createDeferred<ReturnType<typeof pauseSnapshot>>();
          const resumeStarted = createDeferred<void>();
          spyResumable({
            downloadAsync: jest.fn().mockReturnValue(transfer.promise),
            pauseAsync: jest
              .fn()
              .mockImplementationOnce(() => {
                transportPauseStarted.resolve();
                return transportPause.promise;
              })
              .mockResolvedValueOnce(pauseSnapshot('user-pause')),
            resumeAsync: jest.fn().mockImplementation(() => {
              resumeStarted.resolve();
              return new Promise(() => {});
            }),
          });
          const worker = new DownloadQueueWorker(
            defaultResolver,
            async () => allowTransport,
          );
          const run = worker.start([makeItem({ userId: 7 })]);
          await flushMicrotasks();
          await flushMicrotasks();

          allowTransport = false;
          transfer.reject(new Error('network lost'));
          await transportPauseStarted.promise;
          allowTransport = true;
          void worker.resume();
          await resumeStarted.promise;
          await worker.pause('user');

          transportPause.resolve(pauseSnapshot('transport-pause'));
          await run;

          expect(worker.getState()).toBe('paused');
          expect(worker.getPauseReason()).toBe('user');
          expect(mockMarkDownloadItemPaused.mock.calls).toEqual([
            ['item-1', expect.stringContaining('user-pause')],
          ]);
          await worker.cancel();
          expect(mockMarkDownloadItemCancelled).toHaveBeenCalledWith(
            'item-1',
            expect.stringContaining('user-pause'),
          );
        });

        it.each(['active', 'cancelled'] as const)(
          'holds the account-switch barrier until the rejected file of an %s transfer is deleted',
          async transferState => {
            const deleteStarted = createDeferred<void>();
            const releaseDelete = createDeferred<void>();
            const deleteFile = FileSystem.deleteAsync;
            const deleteSpy = jest
              .spyOn(FileSystem, 'deleteAsync')
              .mockImplementationOnce(async (uri, options) => {
                deleteStarted.resolve();
                await releaseDelete.promise;
                // The native deletion only takes effect once released.
                await deleteFile(uri, options);
              });
            const createSpy = spyRejectedThenCleanDownload();
            const worker = new DownloadQueueWorker(defaultResolver);
            const item = makeItem({
              kind: 'audio',
              localFilePath: dest,
              userId: 7,
            });

            const run = worker.start([item]);
            await deleteStarted.promise;
            if (transferState === 'cancelled') await worker.cancel();

            const suspending = worker.suspendForAccountSwitch();
            await flushMicrotasks();
            // Everything but the deletion has finished.
            expect(worker.getState()).toBe('idle');

            const retry = worker.start([{ ...item, status: 'paused' }]);
            await flushMicrotasks();
            await flushMicrotasks();
            expect(createSpy).toHaveBeenCalledTimes(1);

            releaseDelete.resolve();
            await suspending;
            await run;
            await retry;
            deleteSpy.mockRestore();

            expect(createSpy).toHaveBeenCalledTimes(2);
            expect(createSpy.mock.calls[1]?.[1]).toBe(dest);
            await expect(FileSystem.readAsStringAsync(dest)).resolves.toBe(
              '0123456789',
            );
            expect(mockMarkDownloadItemCompleted.mock.calls).toEqual([
              ['item-1', dest, 10],
            ]);
            expect(worker.getState()).toBe('idle');
          },
        );

        it.each([
          ['before the resume write rejects', 0],
          ['during the transport check after the rejection', 0],
          ['during the failed write after the rejection', 1],
        ] as const)(
          'lets the original transfer validate and complete when it settles %s',
          async (timing, expectedFailedWrites) => {
            const expectedHash = 'a'.repeat(64);
            const transfer = createDeferred<ReturnType<typeof ok>>();
            const markStarted = createDeferred<void>();
            const releaseMark = createDeferred<void>();
            const gapStarted = createDeferred<void>();
            const releaseGap = createDeferred<void>();
            const settleStarted = createDeferred<void>();
            const releaseSettle = createDeferred<void>();
            const statSpy = jest.spyOn(FileSystem, 'getInfoAsync');
            const resumeAsync = jest.fn();
            spyResumable({
              downloadAsync: jest.fn().mockReturnValueOnce(transfer.promise),
              resumeAsync,
            });
            mockSha256File.mockClear();
            mockSha256File.mockImplementationOnce(async () => expectedHash);
            const transportAllows = jest.fn(async () => true);
            const worker = new DownloadQueueWorker(
              defaultResolver,
              transportAllows,
            );
            const settleOriginal = async () => {
              await FileSystem.writeAsStringAsync(dest, '0123456789');
              statSpy.mockImplementationOnce(async uri => {
                settleStarted.resolve();
                await releaseSettle.promise;
                return {
                  exists: true,
                  isDirectory: false,
                  size: 10,
                  uri,
                  modificationTime: 1,
                };
              });
              transfer.resolve(ok(dest));
              await settleStarted.promise;
            };

            const run = worker.start([
              makeItem({
                kind: 'audio',
                localFilePath: dest,
                userId: 7,
                serializedContent: JSON.stringify({
                  expectedContentHash: expectedHash,
                }),
              }),
            ]);
            await flushMicrotasks();
            await flushMicrotasks();
            await worker.pause('user');
            mockMarkDownloadItemDownloading.mockImplementationOnce(() => {
              markStarted.resolve();
              return releaseMark.promise;
            });
            const resuming = worker.resume();
            await markStarted.promise;

            if (timing === 'before the resume write rejects') {
              await settleOriginal();
              releaseMark.reject(new Error('sqlite busy'));
            } else {
              if (timing === 'during the failed write after the rejection') {
                mockMarkDownloadItemFailed.mockImplementationOnce(() => {
                  gapStarted.resolve();
                  return releaseGap.promise;
                });
              } else {
                transportAllows.mockImplementationOnce(async () => {
                  gapStarted.resolve();
                  await releaseGap.promise;
                  return true;
                });
              }
              releaseMark.reject(new Error('sqlite busy'));
              await gapStarted.promise;
              await settleOriginal();
              releaseGap.resolve();
            }
            await resuming;
            expect(worker.getState()).toBe('downloading');

            releaseSettle.resolve();
            await run;
            statSpy.mockRestore();

            expect(resumeAsync).not.toHaveBeenCalled();
            expect(mockMarkDownloadItemFailed).toHaveBeenCalledTimes(
              expectedFailedWrites,
            );
            // Validation is skipped if resume() cleared the active slot.
            expect(mockSha256File).toHaveBeenCalledTimes(1);
            expect(mockMarkDownloadItemCompleted.mock.calls).toEqual([
              ['item-1', dest, 10],
            ]);
            expect(worker.getState()).toBe('idle');
          },
        );

        /** First transfer is a 403 (forces a clean retry); the next succeeds. */
        function spyRejectedThenCleanDownload() {
          return spyResumable({
            downloadAsync: jest
              .fn()
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, 'expired');
                return ok(dest, 403);
              })
              .mockImplementationOnce(async () => {
                await FileSystem.writeAsStringAsync(dest, '0123456789');
                return ok(dest);
              }),
          });
        }

        it.each(['resolver', 'reset'] as const)(
          'persists cancelled for only the queued clean retry when pause() lands during its %s and cancel() follows',
          async phase => {
            const phaseStarted = createDeferred<void>();
            const releaseReset = createDeferred<void>();
            const resolver = jest.fn(
              async (
                _item: DownloadQueueItem,
                _options?: { signal?: AbortSignal; forceRefresh?: boolean },
              ) => await defaultResolver(),
            );
            let rowStatus = 'downloading';
            mockClearDownloadItemResumeState.mockImplementationOnce(
              async () => {
                if (phase === 'reset') {
                  phaseStarted.resolve();
                  await releaseReset.promise;
                }
                rowStatus = 'queued';
                return true;
              },
            );
            mockMarkDownloadItemCancelled.mockImplementation(async () => {
              rowStatus = 'cancelled';
            });
            if (phase === 'resolver') {
              resolver
                .mockImplementationOnce(async () => await defaultResolver())
                .mockImplementationOnce(
                  (_item, options) =>
                    new Promise((_resolve, reject) => {
                      options?.signal?.addEventListener('abort', () =>
                        reject(new Error('AbortError')),
                      );
                      phaseStarted.resolve();
                    }),
                );
            }
            const createSpy = spyRejectedThenCleanDownload();
            const worker = new DownloadQueueWorker(resolver);
            const item = makeItem({
              kind: 'audio',
              localFilePath: dest,
              resumeData: undefined,
              userId: 7,
            });

            const run = worker.start([
              item,
              makeItem({ id: 'item-2', userId: 7 }),
            ]);
            await phaseStarted.promise;
            await worker.pause('user');
            releaseReset.resolve();
            await run;
            expect(worker.getState()).toBe('paused');
            expect(rowStatus).toBe('queued');

            await expect(worker.cancel()).resolves.toBe(true);
            expect(rowStatus).toBe('cancelled');
            expect(mockMarkDownloadItemCancelled.mock.calls).toEqual([
              ['item-1'],
            ]);
            expect(worker.getState()).toBe('idle');

            await worker.start([{ ...item, status: 'cancelled' }]);
            expect(resolver).toHaveBeenLastCalledWith(
              expect.objectContaining({ id: 'item-1' }),
              expect.objectContaining({ forceRefresh: true }),
            );
            expect(
              createSpy.mock.calls[createSpy.mock.calls.length - 1]?.[4],
            ).toBeUndefined();
            expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
              'item-1',
              dest,
              10,
            );
          },
        );

        it('persists cancelled when pause() lands during ensureDownloadsDir() of a clean retry and cancel() follows', async () => {
          const dirStarted = createDeferred<void>();
          const releaseDir = createDeferred<void>();
          mockEnsureDownloadsDir
            .mockResolvedValueOnce(undefined)
            .mockImplementationOnce(() => {
              dirStarted.resolve();
              return releaseDir.promise;
            });
          const resolver = jest.fn(
            async (
              _item: DownloadQueueItem,
              _options?: { signal?: AbortSignal; forceRefresh?: boolean },
            ) => await defaultResolver(),
          );
          spyRejectedThenCleanDownload();
          const worker = new DownloadQueueWorker(resolver);
          const item = makeItem({
            kind: 'audio',
            localFilePath: dest,
            userId: 7,
          });

          const run = worker.start([
            item,
            makeItem({ id: 'item-2', userId: 7 }),
          ]);
          await dirStarted.promise;
          await worker.pause('user');
          releaseDir.resolve();
          await run;
          expect(worker.getState()).toBe('paused');

          await expect(worker.cancel()).resolves.toBe(true);
          expect(mockMarkDownloadItemCancelled.mock.calls).toEqual([
            ['item-1'],
          ]);
          expect(worker.getState()).toBe('idle');

          await worker.start([{ ...item, status: 'cancelled' }]);
          expect(resolver).toHaveBeenLastCalledWith(
            expect.objectContaining({ id: 'item-1' }),
            expect.objectContaining({ forceRefresh: true }),
          );
        });

        it('stops cancelling queued clean retries when an account switch lands during the first write', async () => {
          const resolver = jest.fn(
            async (
              _item: DownloadQueueItem,
              _options?: { signal?: AbortSignal; forceRefresh?: boolean },
            ) => await defaultResolver(),
          );
          /** Next resolve succeeds; the clean retry's resolve hangs until aborted. */
          const holdNextRetry = () => {
            const retryStarted = createDeferred<void>();
            resolver
              .mockImplementationOnce(async () => await defaultResolver())
              .mockImplementationOnce(
                (_item, options) =>
                  new Promise((_resolve, reject) => {
                    options?.signal?.addEventListener('abort', () =>
                      reject(new Error('AbortError')),
                    );
                    retryStarted.resolve();
                  }),
              );
            return retryStarted.promise;
          };
          spyResumable({
            downloadAsync: jest.fn().mockImplementation(async () => {
              await FileSystem.writeAsStringAsync(dest, 'expired');
              return ok(dest, 403);
            }),
          });
          const worker = new DownloadQueueWorker(resolver);
          const first = makeItem({ kind: 'audio', userId: 7 });
          const second = makeItem({ id: 'item-2', kind: 'audio', userId: 7 });

          // Interrupt item-2's clean retry so it keeps its restart marker.
          const secondRetryStarted = holdNextRetry();
          const seedRun = worker.start([second]);
          await secondRetryStarted;
          await worker.suspendForAccountSwitch();
          await seedRun;

          // Pause item-1's clean retry: both now wait in the queue.
          const firstRetryStarted = holdNextRetry();
          const run = worker.start([first, second]);
          await firstRetryStarted;
          await worker.pause('user');
          await run;
          expect(worker.getState()).toBe('paused');

          const cancelWriteStarted = createDeferred<void>();
          const releaseCancelWrite = createDeferred<void>();
          mockMarkDownloadItemCancelled.mockImplementationOnce(() => {
            cancelWriteStarted.resolve();
            return releaseCancelWrite.promise;
          });
          const cancelling = worker.cancel();
          await cancelWriteStarted.promise;
          await worker.suspendForAccountSwitch();
          releaseCancelWrite.resolve();

          await expect(cancelling).resolves.toBe(false);
          expect(mockMarkDownloadItemCancelled.mock.calls).toEqual([
            ['item-1'],
          ]);
          expect(worker.getState()).toBe('idle');
        });

        it('persists cancelled when cancel() lands during the second resolver call after the first reset succeeded', async () => {
          const resolverStarted = createDeferred<void>();
          const pendingResolve = createDeferred<{ url: string; ext: string }>();
          const resolver = jest
            .fn()
            .mockImplementationOnce(defaultResolver)
            .mockImplementationOnce(() => {
              resolverStarted.resolve();
              return pendingResolve.promise;
            });
          spyRejectedThenCleanDownload();
          const worker = new DownloadQueueWorker(resolver);

          const run = worker.start([
            makeItem({ kind: 'audio', localFilePath: dest, userId: 7 }),
            makeItem({ id: 'item-2', userId: 7 }),
          ]);
          await resolverStarted.promise;
          // The reset is done, so only the force-refresh marker is left.
          expect(mockClearDownloadItemResumeState).toHaveBeenCalledTimes(1);
          expect(worker.hasInterruptedPause('item-1')).toBe(false);

          const cancelling = worker.cancel();
          pendingResolve.reject(new Error('AbortError'));
          await expect(cancelling).resolves.toBe(true);
          await run;

          expect(mockMarkDownloadItemCancelled.mock.calls).toEqual([
            ['item-1'],
          ]);
          expect(worker.getState()).toBe('idle');
        });

        it('does not persist cancelled when an account switch lands while cancel() awaits the clean reset', async () => {
          const resetStarted = createDeferred<void>();
          const finishReset = createDeferred<boolean>();
          mockClearDownloadItemResumeState
            .mockRejectedValueOnce(new Error('db locked'))
            .mockImplementationOnce(() => {
              resetStarted.resolve();
              return finishReset.promise;
            });
          spyRejectedThenCleanDownload();
          const worker = new DownloadQueueWorker(defaultResolver);

          const run = worker.start([
            makeItem({ kind: 'audio', localFilePath: dest, userId: 7 }),
          ]);
          await resetStarted.promise;

          const cancelling = worker.cancel();
          const suspending = worker.suspendForAccountSwitch();
          finishReset.resolve(true);
          await expect(cancelling).resolves.toBe(false);
          await suspending;
          await run;

          expect(mockMarkDownloadItemCancelled).not.toHaveBeenCalled();
          expect(worker.getState()).toBe('idle');
        });

        describe('start() during cancel()', () => {
          /** Item-1's clean retry, stopped inside its held SQLite reset. */
          const holdCleanReset = async () => {
            const resetStarted = createDeferred<void>();
            const finishReset = createDeferred<boolean>();
            mockClearDownloadItemResumeState
              .mockRejectedValueOnce(new Error('db locked'))
              .mockImplementationOnce(() => {
                resetStarted.resolve();
                return finishReset.promise;
              });
            spyRejectedThenCleanDownload();
            const worker = new DownloadQueueWorker(defaultResolver);
            const item = makeItem({
              kind: 'audio',
              localFilePath: dest,
              userId: 7,
            });
            const run = worker.start([item]);
            await resetStarted.promise;
            return {
              worker,
              item,
              run,
              releaseReset: () => finishReset.resolve(true),
            };
          };

          it('persists cancelled for the original item before a racing start() of it proceeds', async () => {
            const { worker, item, run, releaseReset } = await holdCleanReset();
            const events: string[] = [];
            mockMarkDownloadItemCancelled.mockImplementation(async () => {
              events.push('cancelled');
            });

            const cancelling = worker.cancel();
            const racing = worker.start([item], () => {
              events.push('admitted');
            });
            try {
              // Give the racing start a full turn while the reset is held.
              await flushMicrotasks();
              releaseReset();

              await expect(cancelling).resolves.toBe(true);
              expect(mockMarkDownloadItemCancelled.mock.calls).toEqual([
                ['item-1'],
              ]);
            } finally {
              releaseReset();
              await Promise.allSettled([cancelling, racing, run]);
            }

            expect(events).toEqual(['cancelled', 'admitted']);
            expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
              'item-1',
              dest,
              10,
            );
            expect(worker.getState()).toBe('idle');
          });

          it('releases a waiting start() when the cancelled write rejects', async () => {
            const { worker, item, run, releaseReset } = await holdCleanReset();
            mockMarkDownloadItemCancelled.mockRejectedValueOnce(
              new Error('db locked'),
            );
            const onAdmitted = jest.fn();

            const cancelling = worker.cancel();
            const racing = worker.start([item], onAdmitted);
            try {
              releaseReset();
              await expect(cancelling).rejects.toThrow('db locked');
            } finally {
              releaseReset();
              await Promise.allSettled([cancelling, racing, run]);
            }

            expect(onAdmitted).toHaveBeenCalledTimes(1);
            expect(worker.getState()).toBe('idle');
          });

          it('joins an overlapping cancel(), which also revokes the waiting start()', async () => {
            const { worker, item, run, releaseReset } = await holdCleanReset();
            const onAdmitted = jest.fn();

            const first = worker.cancel();
            const racing = worker.start([item], onAdmitted);
            const second = worker.cancel();
            try {
              releaseReset();
              await expect(first).resolves.toBe(true);
              await expect(second).resolves.toBe(true);
            } finally {
              releaseReset();
              await Promise.allSettled([first, second, racing, run]);
            }

            expect(onAdmitted).not.toHaveBeenCalled();
            expect(mockMarkDownloadItemCancelled.mock.calls).toEqual([
              ['item-1'],
            ]);
            expect(worker.getState()).toBe('idle');
          });

          it('runs every enqueueAdditional() batch requested during the cancel', async () => {
            const { worker, run, releaseReset } = await holdCleanReset();
            const draft = (id: string) =>
              makeItem({
                id,
                kind: 'text',
                serializedContent: '{"ok":true}',
                userId: 7,
              });

            const cancelling = worker.cancel();
            try {
              worker.enqueueAdditional([draft('draft-1')]);
              worker.enqueueAdditional([draft('draft-2')]);
              await flushMicrotasks();
              expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
            } finally {
              releaseReset();
              await Promise.allSettled([cancelling, run]);
            }
            await flushMicrotasks();
            await flushMicrotasks();

            expect(
              mockMarkDownloadItemCompleted.mock.calls.map(([id]) => id),
            ).toEqual(['draft-1', 'draft-2']);
            expect(worker.getState()).toBe('idle');
          });

          it('runs beforeRelease callbacks, joined ones included, before a waiting start()', async () => {
            const { worker, item, run, releaseReset } = await holdCleanReset();
            const events: string[] = [];
            const callbackStarted = createDeferred<void>();
            const finishCallback = createDeferred<void>();

            const first = worker.cancel(async () => {
              callbackStarted.resolve();
              await finishCallback.promise;
              events.push('first');
            });
            const second = worker.cancel(async () => {
              events.push('second');
            });
            const racing = worker.start([item], () => {
              events.push('admitted');
            });
            try {
              releaseReset();
              await callbackStarted.promise;
              await flushMicrotasks();
              expect(events).toEqual([]);
              // Auto-resume relies on this to keep skipping.
              expect(worker.getState()).toBe('cancelled');
            } finally {
              releaseReset();
              finishCallback.resolve();
              await Promise.allSettled([first, second, racing, run]);
            }

            expect(events).toEqual(['first', 'second', 'admitted']);
            expect(worker.getState()).toBe('idle');
          });

          it('releases a waiting start() when beforeRelease rejects', async () => {
            const { worker, item, run, releaseReset } = await holdCleanReset();
            const onAdmitted = jest.fn();

            const cancelling = worker.cancel(async () => {
              throw new Error('db locked');
            });
            const racing = worker.start([item], onAdmitted);
            releaseReset();
            await expect(cancelling).rejects.toThrow('db locked');
            await Promise.allSettled([racing, run]);

            expect(onAdmitted).toHaveBeenCalledTimes(1);
            expect(worker.getState()).toBe('idle');
          });

          it.each(['start', 'enqueueAdditional'] as const)(
            'dropItems() removes purged items from a deferred %s() batch',
            async method => {
              const { worker, run, releaseReset } = await holdCleanReset();
              const draft = (id: string) =>
                makeItem({
                  id,
                  kind: 'text',
                  serializedContent: '{"ok":true}',
                  userId: 7,
                });

              const cancelling = worker.cancel();
              try {
                void worker[method]([draft('purged'), draft('kept')]);
                await worker.dropItems(['purged']);
              } finally {
                releaseReset();
                await Promise.allSettled([cancelling, run]);
              }
              await flushMicrotasks();
              await flushMicrotasks();

              expect(
                mockMarkDownloadItemCompleted.mock.calls.map(([id]) => id),
              ).toEqual(['kept']);
              expect(mockMarkDownloadItemDownloading).not.toHaveBeenCalledWith(
                'purged',
              );
              expect(worker.getState()).toBe('idle');
            },
          );

          it('a later cancel() revokes a deferred enqueueAdditional() batch', async () => {
            const { worker, run, releaseReset } = await holdCleanReset();

            const first = worker.cancel();
            worker.enqueueAdditional([
              makeItem({
                id: 'draft-1',
                kind: 'text',
                serializedContent: '{"ok":true}',
                userId: 7,
              }),
            ]);
            const second = worker.cancel();
            releaseReset();
            await Promise.allSettled([first, second, run]);
            await flushMicrotasks();
            await flushMicrotasks();

            expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
            expect(worker.getState()).toBe('idle');
          });

          it("a previous account's late cancel() does not release the next account's cancel()", async () => {
            const pauseA = createDeferred<ReturnType<typeof pauseSnapshot>>();
            const pauseB = createDeferred<ReturnType<typeof pauseSnapshot>>();
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              pauseAsync: jest
                .fn()
                .mockReturnValueOnce(pauseA.promise)
                .mockResolvedValueOnce(pauseSnapshot('switch-token'))
                .mockReturnValueOnce(pauseB.promise),
            });
            const worker = new DownloadQueueWorker(defaultResolver);
            void worker.start([makeItem({ id: 'a-1', userId: 7 })]);
            await flushMicrotasks();
            await flushMicrotasks();
            const beforeReleaseA = jest.fn(async () => undefined);
            const cancellingA = worker.cancel(beforeReleaseA);
            await worker.suspendForAccountSwitch();

            void worker.start([makeItem({ id: 'b-1', userId: 8 })]);
            await flushMicrotasks();
            await flushMicrotasks();
            const cancellingB = worker.cancel();
            const onAdmitted = jest.fn();
            try {
              pauseA.resolve(pauseSnapshot('late-token'));
              await expect(cancellingA).resolves.toBe(false);
              expect(beforeReleaseA).not.toHaveBeenCalled();

              // Must still wait for B's cancel after A's has settled.
              void worker.start(
                [makeItem({ id: 'b-2', userId: 8 })],
                onAdmitted,
              );
              await flushMicrotasks();
              expect(onAdmitted).not.toHaveBeenCalled();
            } finally {
              pauseA.resolve(pauseSnapshot('late-token'));
              pauseB.resolve(pauseSnapshot('b-token'));
              await Promise.allSettled([cancellingA, cancellingB]);
            }

            await expect(cancellingB).resolves.toBe(true);
            await flushMicrotasks();
            expect(onAdmitted).toHaveBeenCalledTimes(1);
            expect(worker.getState()).toBe('downloading');
          });

          it('an account switch releases a start() waiting on a hung cancel()', async () => {
            const nativePause =
              createDeferred<ReturnType<typeof pauseSnapshot>>();
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              pauseAsync: jest
                .fn()
                .mockReturnValueOnce(nativePause.promise)
                .mockResolvedValue(pauseSnapshot('switch-token')),
            });
            const worker = new DownloadQueueWorker(defaultResolver);
            void worker.start([makeItem({ id: 'a-1', userId: 7 })]);
            await flushMicrotasks();
            await flushMicrotasks();
            const onAdmitted = jest.fn();

            const cancelling = worker.cancel();
            try {
              void worker.start(
                [makeItem({ id: 'b-1', userId: 8 })],
                onAdmitted,
              );
              await worker.suspendForAccountSwitch();
              await flushMicrotasks();
              expect(onAdmitted).toHaveBeenCalledTimes(1);
            } finally {
              nativePause.resolve(pauseSnapshot('late-token'));
              await Promise.allSettled([cancelling]);
            }

            await expect(cancelling).resolves.toBe(false);
            expect(mockMarkDownloadItemCancelled).not.toHaveBeenCalled();
            expect(worker.getState()).toBe('downloading');
          });

          it('cancel() keeps ownership when a failed write finishes during its native pause', async () => {
            const failStarted = createDeferred<void>();
            const finishFail = createDeferred<void>();
            const nativePause =
              createDeferred<ReturnType<typeof pauseSnapshot>>();
            mockMarkDownloadItemFailed.mockImplementationOnce(() => {
              failStarted.resolve();
              return finishFail.promise;
            });
            spyResumable({
              downloadAsync: jest
                .fn()
                .mockRejectedValueOnce(new Error('connection reset'))
                .mockReturnValue(new Promise(() => {})),
              pauseAsync: jest.fn().mockReturnValue(nativePause.promise),
            });
            const worker = new DownloadQueueWorker(defaultResolver);
            const itemB = makeItem({ id: 'b', userId: 7 });
            const run = worker.start([makeItem({ id: 'a', userId: 7 }), itemB]);
            await failStarted.promise;

            const beforeRelease = jest.fn(async () => undefined);
            const cancelling = worker.cancel(beforeRelease);
            finishFail.resolve();
            await run;
            expect(worker.getState()).toBe('cancelled');

            nativePause.resolve(pauseSnapshot('cancel-token'));
            await expect(cancelling).resolves.toBe(true);
            expect(beforeRelease).toHaveBeenCalledTimes(1);
            // Auto-resume skips 'cancelled', so it can only recover from idle.
            expect(worker.getState()).toBe('idle');

            const onAdmitted = jest.fn();
            void worker.start([itemB], onAdmitted);
            await flushMicrotasks();
            expect(onAdmitted).toHaveBeenCalledTimes(1);
          });

          it('dropItems() advances the queue once when a failed write finishes during its native pause', async () => {
            const failStarted = createDeferred<void>();
            const finishFail = createDeferred<void>();
            const nativePause =
              createDeferred<ReturnType<typeof pauseSnapshot>>();
            mockMarkDownloadItemFailed.mockImplementationOnce(() => {
              failStarted.resolve();
              return finishFail.promise;
            });
            spyResumable({
              downloadAsync: jest
                .fn()
                .mockRejectedValueOnce(new Error('connection reset'))
                .mockReturnValue(new Promise(() => {})),
              pauseAsync: jest.fn().mockReturnValue(nativePause.promise),
            });
            const worker = new DownloadQueueWorker(defaultResolver);
            const run = worker.start([
              makeItem({ id: 'a', userId: 7 }),
              makeItem({ id: 'b', userId: 7 }),
              makeItem({ id: 'c', userId: 7 }),
            ]);
            await failStarted.promise;

            const dropping = worker.dropItems(['a']);
            finishFail.resolve();
            await run;
            nativePause.resolve(pauseSnapshot('drop-token'));
            await dropping;
            await flushMicrotasks();

            expect(
              mockMarkDownloadItemDownloading.mock.calls.map(([id]) => id),
            ).toEqual(['a', 'b']);
            expect(worker.getState()).toBe('downloading');
          });

          it('dropItems() returns a paused worker to idle when it purges the last item during its failed write', async () => {
            const failStarted = createDeferred<void>();
            const finishFail = createDeferred<void>();
            mockMarkDownloadItemFailed.mockImplementationOnce(() => {
              failStarted.resolve();
              return finishFail.promise;
            });
            spyResumable({
              downloadAsync: jest
                .fn()
                .mockRejectedValueOnce(new Error('connection reset'))
                .mockReturnValue(new Promise(() => {})),
              pauseAsync: jest.fn().mockResolvedValue(pauseSnapshot('token')),
            });
            const worker = new DownloadQueueWorker(defaultResolver);
            const run = worker.start([makeItem({ id: 'a', userId: 7 })]);
            await failStarted.promise;

            await worker.pause('user');
            expect(worker.getState()).toBe('paused');
            const dropping = worker.dropItems(['a']);
            finishFail.resolve();
            await Promise.all([run, dropping]);

            expect(worker.getState()).toBe('idle');
            expect(worker.getPauseReason()).toBeNull();

            const onAdmitted = jest.fn();
            void worker.start([makeItem({ id: 'b', userId: 7 })], onAdmitted);
            await flushMicrotasks();
            expect(onAdmitted).toHaveBeenCalledTimes(1);
          });

          it('dropItems() finishing first leaves cleanup to an overlapping cancel()', async () => {
            const dropPause =
              createDeferred<ReturnType<typeof pauseSnapshot>>();
            const cancelPause =
              createDeferred<ReturnType<typeof pauseSnapshot>>();
            spyResumable({
              downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
              pauseAsync: jest
                .fn()
                .mockReturnValueOnce(dropPause.promise)
                .mockReturnValueOnce(cancelPause.promise),
            });
            const worker = new DownloadQueueWorker(defaultResolver);
            void worker.start([makeItem({ userId: 7 })]);
            await flushMicrotasks();
            await flushMicrotasks();

            const dropping = worker.dropItems(['item-1']);
            const beforeRelease = jest.fn(async () => undefined);
            const cancelling = worker.cancel(beforeRelease);
            dropPause.resolve(pauseSnapshot('drop-token'));
            await dropping;
            expect(worker.getState()).toBe('cancelled');
            expect(beforeRelease).not.toHaveBeenCalled();

            cancelPause.resolve(pauseSnapshot('cancel-token'));
            await expect(cancelling).resolves.toBe(true);
            expect(beforeRelease).toHaveBeenCalledTimes(1);
            expect(worker.getState()).toBe('idle');
          });

          it('runs the callback of a cancel() made right after an idle cancel()', async () => {
            const worker = new DownloadQueueWorker(defaultResolver);
            const beforeRelease = jest.fn(async () => undefined);

            const first = worker.cancel();
            const second = worker.cancel(beforeRelease);

            await expect(first).resolves.toBe(true);
            await expect(second).resolves.toBe(true);
            expect(beforeRelease).toHaveBeenCalledTimes(1);
            expect(worker.getState()).toBe('idle');
          });

          it('skips the remaining beforeRelease callbacks after an account switch', async () => {
            const { worker, run, releaseReset } = await holdCleanReset();
            const callbackStarted = createDeferred<void>();
            const finishCallback = createDeferred<void>();
            const secondCallback = jest.fn(async () => undefined);

            const first = worker.cancel(() => {
              callbackStarted.resolve();
              return finishCallback.promise;
            });
            const second = worker.cancel(secondCallback);
            releaseReset();
            await callbackStarted.promise;

            await worker.suspendForAccountSwitch();
            finishCallback.resolve();

            await expect(first).resolves.toBe(false);
            await expect(second).resolves.toBe(false);
            await run;
            expect(secondCallback).not.toHaveBeenCalled();
            expect(worker.getState()).toBe('idle');
          });

          it('start() after a completed cancel() downloads the cancelled item', async () => {
            spyResumable({
              downloadAsync: jest
                .fn()
                .mockReturnValueOnce(new Promise(() => {}))
                .mockImplementationOnce(async () => {
                  await FileSystem.writeAsStringAsync(dest, '0123456789');
                  return ok(dest);
                }),
            });
            const worker = new DownloadQueueWorker(defaultResolver);
            const item = makeItem({ localFilePath: dest, userId: 7 });
            void worker.start([item]);
            await flushMicrotasks();
            await flushMicrotasks();

            await expect(worker.cancel()).resolves.toBe(true);
            await worker.start([{ ...item, status: 'cancelled' }]);

            expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
              'item-1',
              dest,
              10,
            );
            expect(worker.getState()).toBe('idle');
          });
        });

        it('returns to idle when pause() races empty-inline-write markDownloadItemFailed on the last queued item', async () => {
          const failWriteStarted = createDeferred<void>();
          const finishFailWrite = createDeferred<void>();
          const nextDest = 'file:///documents/downloads/1/item-next.mp3';

          spyResumable({
            downloadAsync: jest.fn().mockImplementationOnce(async () => {
              await FileSystem.writeAsStringAsync(nextDest, '0123456789');
              return ok(nextDest, 200);
            }),
          });
          const worker = new DownloadQueueWorker(defaultResolver);

          mockMarkDownloadItemFailed.mockClear();
          mockMarkDownloadItemFailed.mockImplementationOnce(() => {
            failWriteStarted.resolve();
            return finishFailWrite.promise;
          });

          const run = worker.start([
            makeItem({
              id: 'text-empty',
              kind: 'text',
              serializedContent: '',
              userId: 7,
            }),
          ]);
          await failWriteStarted.promise;

          await worker.pause('user');
          finishFailWrite.resolve();
          await run;

          expect(mockMarkDownloadItemFailed).toHaveBeenCalledWith('text-empty');
          expect(worker.getState()).toBe('idle');
          expect(worker.getPauseReason()).toBeNull();

          await worker.start([makeItem({ id: 'item-next', userId: 7 })]);
          expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
            'item-next',
            nextDest,
            10,
          );
          expect(worker.getState()).toBe('idle');
        });
      });

      it('remembers a user pause across the switch so auto-resume can skip it', async () => {
        spyResumable({
          downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        });
        const worker = new DownloadQueueWorker(async () => ({
          url: 'https://example.com/x.mp3',
          ext: 'mp3',
        }));
        void worker.start([
          makeItem({ userId: 7 }),
          makeItem({ id: 'item-2', userId: 7 }),
        ]);
        await flushMicrotasks();
        await flushMicrotasks();
        await worker.pause('user');

        await worker.suspendForAccountSwitch();

        expect(worker.isUserPausedItem('item-1')).toBe(true);
        expect(worker.isUserPausedItem('item-2')).toBe(true);
        expect(mockMarkDownloadItemCancelled).not.toHaveBeenCalled();

        // A manual start that includes the item clears the mark.
        void worker.start([makeItem({ userId: 7 })]);
        await flushMicrotasks();
        expect(worker.isUserPausedItem('item-1')).toBe(false);
        expect(worker.isUserPausedItem('item-2')).toBe(true);
      });
    });

    it('reuses saved pause state when already paused (no second pauseAsync)', async () => {
      const pauseAsync = jest.fn().mockResolvedValue(pauseState);
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        pauseAsync,
      });
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));
      void worker.start([makeItem({ userId: 7 })]);
      await flushMicrotasks();
      await flushMicrotasks();
      await worker.pause();

      await worker.suspendForAccountSwitch();

      expect(pauseAsync).toHaveBeenCalledTimes(1);
      expect(mockMarkDownloadItemPaused).toHaveBeenLastCalledWith(
        'item-1',
        expect.stringContaining('resume-token'),
      );
      expect(mockMarkDownloadItemCancelled).not.toHaveBeenCalled();
      expect(worker.getState()).toBe('idle');
    });

    it('is a no-op on an idle worker', async () => {
      const worker = new DownloadQueueWorker(async () => ({
        url: 'https://example.com/x.mp3',
        ext: 'mp3',
      }));

      await worker.suspendForAccountSwitch();

      expect(worker.getState()).toBe('idle');
      expect(mockMarkDownloadItemPaused).not.toHaveBeenCalled();
    });
  });

  describe('start guard', () => {
    it('ignores a second start() call while already downloading', async () => {
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
      });
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });

      const worker = new DownloadQueueWorker(resolver);
      void worker.start([makeItem()]);
      await flushMicrotasks();
      await flushMicrotasks();

      expect(worker.getState()).toBe('downloading');
      await worker.start([makeItem({ id: 'should-be-ignored' })]);

      expect(resolver).toHaveBeenCalledTimes(1);
    });
  });

  it('restores a paused item using persisted resume data', async () => {
    const resumeAsync = jest.fn().mockImplementation(async () => {
      await FileSystem.writeAsStringAsync(
        'file:///docs/downloads/1/item-1.mp3',
        'mock-bytes',
      );
      return okResumed('file:///docs/downloads/1/item-1.mp3');
    });
    const createSpy = spyResumable({
      downloadAsync: jest.fn(),
      resumeAsync,
    });
    const resolver = jest
      .fn()
      .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
    const resumeData = JSON.stringify({
      url: 'https://example.com/x.mp3',
      fileUri: 'file:///docs/downloads/1/item-1.mp3',
      options: {},
      resumeData: 'resume-token',
    });

    const worker = new DownloadQueueWorker(resolver);
    await worker.start([makeItem({ status: 'paused', resumeData })]);

    expect(createSpy).toHaveBeenCalledWith(
      'https://example.com/x.mp3',
      'file:///docs/downloads/1/item-1.mp3',
      {},
      expect.any(Function),
      'resume-token',
    );
    expect(resumeAsync).toHaveBeenCalled();
    expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
      'item-1',
      'file:///docs/downloads/1/item-1.mp3',
      expect.any(Number),
    );
  });

  it('prefers a freshly resolved URL over a stale saved SAS url on resume', async () => {
    const resumeAsync = jest.fn().mockImplementation(async () => {
      await FileSystem.writeAsStringAsync(
        'file:///docs/downloads/1/item-1.m4a',
        'mock-bytes',
      );
      return okResumed('file:///docs/downloads/1/item-1.m4a');
    });
    const createSpy = spyResumable({
      downloadAsync: jest.fn(),
      resumeAsync,
    });
    const resolver = jest.fn().mockResolvedValue({
      url: 'https://example.com/fresh-sas',
      ext: 'm4a',
    });
    const resumeData = JSON.stringify({
      url: 'https://example.com/expired-sas',
      fileUri: 'file:///docs/downloads/1/item-1.m4a',
      options: {},
      resumeData: 'resume-token',
    });

    const worker = new DownloadQueueWorker(resolver);
    await worker.start([makeItem({ status: 'paused', resumeData })]);

    expect(createSpy).toHaveBeenCalledWith(
      'https://example.com/fresh-sas',
      'file:///docs/downloads/1/item-1.m4a',
      {},
      expect.any(Function),
      'resume-token',
    );
  });

  describe('transport gate (#619)', () => {
    it('pauses an in-flight download when transport becomes blocked and does not start the next item', async () => {
      let resolveDownload!: (value: ReturnType<typeof ok>) => void;
      const pending = new Promise<ReturnType<typeof ok>>(resolve => {
        resolveDownload = resolve;
      });
      const pauseAsync = jest.fn().mockResolvedValue({
        url: 'https://example.com/x.mp3',
        fileUri: 'file:///docs/downloads/1/item-1.mp3',
        options: {},
        resumeData: 'resume-token',
      });
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(pending),
        pauseAsync,
      });

      let transportAllowed = true;
      const resolver = jest
        .fn()
        .mockResolvedValue({ url: 'https://example.com/x.mp3', ext: 'mp3' });
      const worker = new DownloadQueueWorker(
        resolver,
        async () => transportAllowed,
      );

      const startPromise = worker.start([
        makeItem({ id: 'item-1' }),
        makeItem({ id: 'item-2' }),
      ]);
      await flushMicrotasks();
      await flushMicrotasks();

      expect(worker.getState()).toBe('downloading');
      expect(resolver).toHaveBeenCalledTimes(1);

      transportAllowed = false;
      await worker.pause('transport');

      expect(pauseAsync).toHaveBeenCalled();
      expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
        'item-1',
        expect.stringContaining('resume-token'),
      );
      expect(worker.getState()).toBe('paused');
      expect(worker.getPauseReason()).toBe('transport');
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();

      resolveDownload(ok('file:///docs/downloads/1/item-1.mp3'));
      await startPromise;
      expect(resolver).toHaveBeenCalledTimes(1);
    });

    it('does not start the next queued item when transport is blocked after a success', async () => {
      spyResumable();
      let transportAllowed = true;
      const resolver = jest.fn().mockImplementation(async () => {
        // After the first item resolves, block transport before item 2 starts.
        transportAllowed = false;
        return { url: 'https://example.com/x.mp3', ext: 'mp3' };
      });

      const worker = new DownloadQueueWorker(
        resolver,
        async () => transportAllowed,
      );
      await worker.start([
        makeItem({ id: 'item-1' }),
        makeItem({ id: 'item-2' }),
      ]);

      expect(resolver).toHaveBeenCalledTimes(1);
      expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
        'item-1',
        expect.any(String),
        expect.any(Number),
      );
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(worker.getState()).toBe('paused');
    });

    it('promotes a transport pause to a user pause so auto-resume will not undo it', async () => {
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
      });
      const worker = new DownloadQueueWorker(
        async () => ({ url: 'https://example.com/x.mp3', ext: 'mp3' }),
        async () => true,
      );
      void worker.start([makeItem()]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.pause('transport');
      expect(worker.getPauseReason()).toBe('transport');

      await worker.pause('user');
      expect(worker.getState()).toBe('paused');
      expect(worker.getPauseReason()).toBe('user');
    });

    it('claims resume synchronously so overlapping resume() calls resume the item once', async () => {
      let resolveResume!: (value: ReturnType<typeof ok>) => void;
      const resumeAsync = jest.fn().mockReturnValue(
        new Promise<ReturnType<typeof ok>>(resolve => {
          resolveResume = resolve;
        }),
      );
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        resumeAsync,
      });
      const worker = new DownloadQueueWorker(
        async () => ({ url: 'https://example.com/x.mp3', ext: 'mp3' }),
        async () => true,
      );
      void worker.start([makeItem()]);
      await flushMicrotasks();
      await flushMicrotasks();
      await worker.pause('transport');

      // Two NetInfo evaluations both observe `paused` before either awaits.
      const first = worker.resume();
      const second = worker.resume();
      await flushMicrotasks();
      await flushMicrotasks();

      expect(resumeAsync).toHaveBeenCalledTimes(1);

      await FileSystem.writeAsStringAsync(
        'file:///docs/downloads/1/item-1.mp3',
        'mock-bytes',
      );
      resolveResume(okResumed('file:///docs/downloads/1/item-1.mp3'));
      await Promise.all([first, second]);

      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
    });

    it('rolls back to paused with the original reason when resume() finds transport still blocked', async () => {
      let transportAllowed = true;
      const resumeAsync = jest.fn().mockImplementation(async () => {
        await FileSystem.writeAsStringAsync(
          'file:///docs/downloads/1/item-1.mp3',
          'mock-bytes',
        );
        return okResumed('file:///docs/downloads/1/item-1.mp3');
      });
      spyResumable({
        downloadAsync: jest.fn().mockReturnValue(new Promise(() => {})),
        resumeAsync,
      });
      const worker = new DownloadQueueWorker(
        async () => ({ url: 'https://example.com/x.mp3', ext: 'mp3' }),
        async () => transportAllowed,
      );
      void worker.start([makeItem()]);
      await flushMicrotasks();
      await flushMicrotasks();
      await worker.pause('transport');

      transportAllowed = false;
      await worker.resume();

      expect(resumeAsync).not.toHaveBeenCalled();
      expect(worker.getState()).toBe('paused');
      expect(worker.getPauseReason()).toBe('transport');

      transportAllowed = true;
      await worker.resume();
      expect(resumeAsync).toHaveBeenCalledTimes(1);
    });

    it('marks paused instead of failed when a download errors while transport is blocked', async () => {
      let transportAllowed = true;
      const pauseAsync = jest.fn().mockResolvedValue({
        url: 'https://example.com/x.mp3',
        fileUri: 'file:///docs/downloads/1/item-1.mp3',
        options: {},
        resumeData: 'resume-token',
      });
      spyResumable({
        downloadAsync: jest.fn().mockImplementation(async () => {
          transportAllowed = false;
          throw new Error('Software caused connection abort');
        }),
        pauseAsync,
      });

      const worker = new DownloadQueueWorker(
        async () => ({ url: 'https://example.com/x.mp3', ext: 'mp3' }),
        async () => transportAllowed,
      );
      await worker.start([
        makeItem({ id: 'item-1' }),
        makeItem({ id: 'item-2' }),
      ]);

      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemPaused).toHaveBeenCalledWith(
        'item-1',
        expect.stringContaining('resume-token'),
      );
      expect(worker.getState()).toBe('paused');
    });
  });

  describe('resolver cancellation (#886)', () => {
    /** Resolver that rejects with AbortError when its signal fires. */
    const abortableResolver = () => {
      let signalSeen: AbortSignal | undefined;
      const resolver = jest.fn().mockImplementation(
        (_item: DownloadQueueItem, options?: { signal?: AbortSignal }) =>
          new Promise<{ url: string; ext: string }>((resolve, reject) => {
            signalSeen = options?.signal;
            options?.signal?.addEventListener('abort', () => {
              const error = new Error('Request aborted');
              error.name = 'AbortError';
              reject(error);
            });
            // Never resolves unless aborted — models a hung URL refresh.
            void resolve;
          }),
      );
      return { resolver, signal: () => signalSeen };
    };

    it('pause() aborts an in-flight URL refresh and re-queues the item instead of failing it', async () => {
      const { resolver, signal } = abortableResolver();
      const worker = new DownloadQueueWorker(resolver);
      const startPromise = worker.start([makeItem({ id: 'hung-refresh' })]);
      await flushMicrotasks();
      await flushMicrotasks();
      expect(signal()?.aborted).toBe(false);

      await worker.pause();
      await startPromise;
      await flushMicrotasks();

      expect(signal()?.aborted).toBe(true);
      expect(worker.getState()).toBe('paused');
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();

      // Resume re-runs the resolver for the same item (it was re-queued).
      resolver.mockResolvedValueOnce({
        url: 'https://example.com/a.mp3',
        ext: 'mp3',
      });
      await worker.resume();
      await flushMicrotasks();
      await flushMicrotasks();
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(resolver).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'hung-refresh' }),
        { signal: expect.any(AbortSignal) },
      );
    });

    it('resume() before the aborted refresh settles does not strand the re-queued item', async () => {
      // Abort rejection is released manually so resume() can run first.
      let release: (() => void) | undefined;
      const resolver = jest
        .fn()
        .mockImplementationOnce(
          (_item: DownloadQueueItem, options?: { signal?: AbortSignal }) =>
            new Promise<{ url: string; ext: string }>((_resolve, reject) => {
              options?.signal?.addEventListener('abort', () => {
                release = () => {
                  const error = new Error('Request aborted');
                  error.name = 'AbortError';
                  reject(error);
                };
              });
            }),
        )
        .mockResolvedValueOnce({
          url: 'https://example.com/a.mp3',
          ext: 'mp3',
        });
      spyResumable();
      const worker = new DownloadQueueWorker(resolver);
      const startPromise = worker.start([makeItem({ id: 'hung-refresh' })]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.pause();
      expect(worker.getState()).toBe('paused');
      // Resume lands while the aborted refresh is still unwinding.
      await worker.resume();
      await flushMicrotasks();
      expect(worker.getState()).toBe('downloading');
      // resume() must defer to the unwinding claim, not start a second pass.
      expect(resolver).toHaveBeenCalledTimes(1);

      release?.();
      await startPromise;
      await flushMicrotasks();
      await flushMicrotasks();

      // The unwinding claim re-queued the item and drove the queue itself.
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(resolver).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'hung-refresh' }),
        { signal: expect.any(AbortSignal) },
      );
      // It ran to completion through the mocked transfer — not left behind
      // in an idle worker's queue.
      await flushMicrotasks();
      expect(mockMarkDownloadItemCompleted).toHaveBeenCalledWith(
        'hung-refresh',
        expect.any(String),
        expect.any(Number),
      );
      expect(worker.getState()).toBe('idle');
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
    });

    it('cancel() after resume() but before the aborted refresh settles ends idle without failing the item', async () => {
      let release: (() => void) | undefined;
      const resolver = jest.fn().mockImplementationOnce(
        (_item: DownloadQueueItem, options?: { signal?: AbortSignal }) =>
          new Promise<{ url: string; ext: string }>((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => {
              release = () => {
                const error = new Error('Request aborted');
                error.name = 'AbortError';
                reject(error);
              };
            });
          }),
      );
      const worker = new DownloadQueueWorker(resolver);
      const startPromise = worker.start([makeItem({ id: 'hung-refresh' })]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.pause();
      await worker.resume();
      await worker.cancel();
      release?.();
      await startPromise;
      await flushMicrotasks();

      expect(resolver).toHaveBeenCalledTimes(1);
      expect(worker.getState()).toBe('idle');
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
    });

    it('cancel() aborts an in-flight URL refresh and does not mark the item failed', async () => {
      const { resolver, signal } = abortableResolver();
      const worker = new DownloadQueueWorker(resolver);
      const startPromise = worker.start([makeItem({ id: 'hung-refresh' })]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.cancel();
      await startPromise;
      await flushMicrotasks();

      expect(signal()?.aborted).toBe(true);
      expect(worker.getState()).toBe('idle');
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
      expect(mockMarkDownloadItemCompleted).not.toHaveBeenCalled();
    });

    it('dropItems() aborts the refresh for the dropped id only', async () => {
      const { resolver, signal } = abortableResolver();
      const worker = new DownloadQueueWorker(resolver);
      const startPromise = worker.start([
        makeItem({ id: 'hung-refresh' }),
        makeItem({ id: 'other', tier: 2 }),
      ]);
      await flushMicrotasks();
      await flushMicrotasks();

      await worker.dropItems(['unrelated-id']);
      expect(signal()?.aborted).toBe(false);

      await worker.dropItems(['hung-refresh']);
      expect(signal()?.aborted).toBe(true);
      await worker.cancel();
      await startPromise;
      expect(mockMarkDownloadItemFailed).not.toHaveBeenCalled();
    });
  });
});
