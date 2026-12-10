import { collectLaunchRecoveries } from './pausedTakeLaunchRecovery';
import {
  listPausedTakes,
  upsertPausedTake,
  type PausedTakeMarker,
} from './pausedTakes';

const mockStore = new Map<string, string>();
const mockExisting = new Set<string>();
const mockDeleteFile = jest.fn();

jest.mock('./storage', () => ({
  kvStorage: {
    getItemSync: (key: string) => mockStore.get(key) ?? null,
    setItemSync: (key: string, value: string) => {
      mockStore.set(key, value);
    },
  },
}));

jest.mock('../utils/audioStorage', () => ({
  fileExists: (uri: string) => Promise.resolve(mockExisting.has(uri)),
  deleteFile: (uri: string) => mockDeleteFile(uri),
  recordingsScratchPath: (id: string, ext: string) =>
    `file:///recordings/${id}.part${ext}`,
}));

jest.mock('../utils/logger', () => ({
  logger: {
    create: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
  },
}));

const marker = (
  overrides: Partial<PausedTakeMarker> = {},
): PausedTakeMarker => ({
  sessionKey: '7:3',
  segments: ['file:///a.aac'],
  elapsedMs: 10_000,
  startedAt: '2026-10-05T10:00:00.000Z',
  chapterAssignmentId: 7,
  verseNumber: 3,
  ...overrides,
});

beforeEach(() => {
  mockStore.clear();
  mockExisting.clear();
  mockDeleteFile.mockReset();
  mockDeleteFile.mockResolvedValue(undefined);
});

describe('collectLaunchRecoveries', () => {
  it('returns a good marker and leaves it stored', async () => {
    mockExisting.add('file:///a.aac');
    upsertPausedTake(marker());

    const result = await collectLaunchRecoveries(null);

    expect(result).toEqual([marker()]);
    expect(listPausedTakes()).toEqual([marker()]);
    expect(mockDeleteFile).not.toHaveBeenCalled();
  });

  it('clears an orphaned marker and deletes its files', async () => {
    mockExisting.add('file:///a.aac');
    upsertPausedTake(marker({ verseNumber: undefined }));

    const result = await collectLaunchRecoveries(null);

    expect(result).toEqual([]);
    expect(listPausedTakes()).toEqual([]);
    expect(mockDeleteFile).toHaveBeenCalledWith('file:///a.aac');
  });

  it('clears a marker with no surviving segment files', async () => {
    upsertPausedTake(marker());

    const result = await collectLaunchRecoveries(null);

    expect(result).toEqual([]);
    expect(listPausedTakes()).toEqual([]);
  });

  it('returns only surviving segments for a partly missing marker', async () => {
    mockExisting.add('file:///a.aac');
    upsertPausedTake(marker({ segments: ['file:///a.aac', 'file:///b.aac'] }));

    const result = await collectLaunchRecoveries(null);

    expect(result).toEqual([marker({ segments: ['file:///a.aac'] })]);
  });

  it('handles several markers, keeping good ones and cleaning bad ones', async () => {
    mockExisting.add('file:///a.aac');
    mockExisting.add('file:///c.aac');
    upsertPausedTake(marker({ sessionKey: '7:3' }));
    upsertPausedTake(
      marker({
        sessionKey: '7:4',
        verseNumber: undefined,
        segments: ['file:///b.aac'],
      }),
    );
    upsertPausedTake(
      marker({
        sessionKey: '7:5',
        verseNumber: 5,
        segments: ['file:///c.aac'],
      }),
    );

    const result = await collectLaunchRecoveries(null);

    expect(result.map(m => m.sessionKey)).toEqual(['7:3', '7:5']);
    expect(listPausedTakes().map(m => m.sessionKey)).toEqual(['7:3', '7:5']);
    expect(mockDeleteFile).toHaveBeenCalledWith('file:///b.aac');
  });

  it("leaves another account's take to that account, files and all", async () => {
    mockExisting.add('file:///a.aac');
    mockExisting.add('file:///b.aac');
    mockExisting.add('file:///c.aac');
    upsertPausedTake(marker({ userId: 8 }));
    upsertPausedTake(
      marker({ sessionKey: '7:4', segments: ['file:///b.aac'], userId: 7 }),
    );
    upsertPausedTake(
      marker({ sessionKey: '7:5', segments: ['file:///c.aac'] }),
    );

    const result = await collectLaunchRecoveries(7);

    // Its own take, and one from before owners were kept.
    expect(result.map(m => m.sessionKey)).toEqual(['7:4', '7:5']);
    expect(listPausedTakes().map(m => m.sessionKey)).toEqual([
      '7:3',
      '7:4',
      '7:5',
    ]);
    expect(mockDeleteFile).not.toHaveBeenCalled();
  });

  it("doesn't clean up another account's unrecoverable takes", async () => {
    mockExisting.add('file:///a.aac');
    // Orphaned (no verse) with files, and recoverable-looking with none left.
    upsertPausedTake(marker({ verseNumber: undefined, userId: 8 }));
    upsertPausedTake(
      marker({ sessionKey: '7:4', segments: ['file:///gone.aac'], userId: 8 }),
    );

    const result = await collectLaunchRecoveries(7);

    expect(result).toEqual([]);
    expect(listPausedTakes().map(m => m.sessionKey)).toEqual(['7:3', '7:4']);
    expect(mockDeleteFile).not.toHaveBeenCalled();
  });

  describe('interrupted Stop saves (#1047)', () => {
    const saving = (overrides: Partial<PausedTakeMarker> = {}) =>
      marker({ takeId: 'rec_1', phase: 'saving', userId: 7, ...overrides });

    it('after commit: clears the marker without a prompt and keeps the committed file', async () => {
      mockExisting.add('file:///a.aac');
      // The committed file is also listed, to prove it is never deleted.
      upsertPausedTake(
        saving({ segments: ['file:///a.aac', 'file:///recordings/rec_1.m4a'] }),
      );
      const lookup = jest
        .fn()
        .mockResolvedValue('file:///recordings/rec_1.m4a');

      const result = await collectLaunchRecoveries(7, lookup);

      expect(lookup).toHaveBeenCalledWith('rec_1');
      expect(result).toEqual([]);
      expect(listPausedTakes()).toEqual([]);
      // Leftover capture + scratch are disposable; the committed take is not.
      expect(mockDeleteFile).toHaveBeenCalledWith('file:///a.aac');
      expect(mockDeleteFile).toHaveBeenCalledWith(
        'file:///recordings/rec_1.part.aac',
      );
      expect(mockDeleteFile).not.toHaveBeenCalledWith(
        'file:///recordings/rec_1.m4a',
      );
    });

    it('after commit: an orphaned save intent is still recognised as committed', async () => {
      mockExisting.add('file:///a.aac');
      upsertPausedTake(saving({ verseNumber: undefined }));
      const lookup = jest
        .fn()
        .mockResolvedValue('file:///recordings/rec_1.m4a');

      const result = await collectLaunchRecoveries(7, lookup);

      expect(result).toEqual([]);
      expect(listPausedTakes()).toEqual([]);
      expect(lookup).toHaveBeenCalledWith('rec_1');
      expect(mockDeleteFile).not.toHaveBeenCalledWith(
        'file:///recordings/rec_1.m4a',
      );
    });

    it('before commit: prompts with the surviving segments and the same takeId', async () => {
      mockExisting.add('file:///a.aac');
      upsertPausedTake(
        saving({ segments: ['file:///a.aac', 'file:///b.aac'] }),
      );
      const lookup = jest.fn().mockResolvedValue(null);

      const result = await collectLaunchRecoveries(7, lookup);

      expect(result).toEqual([saving({ segments: ['file:///a.aac'] })]);
      expect(result[0]!.takeId).toBe('rec_1');
      expect(listPausedTakes()).toHaveLength(1);
      expect(mockDeleteFile).not.toHaveBeenCalled();
    });

    it('before commit with no surviving segments: cleans up the marker', async () => {
      upsertPausedTake(saving());

      const result = await collectLaunchRecoveries(
        7,
        jest.fn().mockResolvedValue(null),
      );

      expect(result).toEqual([]);
      expect(listPausedTakes()).toEqual([]);
    });

    it('treats a failed commit lookup as not committed and keeps the audio', async () => {
      mockExisting.add('file:///a.aac');
      upsertPausedTake(saving());

      const result = await collectLaunchRecoveries(
        7,
        jest.fn().mockRejectedValue(new Error('db not ready')),
      );

      expect(result).toEqual([saving()]);
      expect(mockDeleteFile).not.toHaveBeenCalled();
    });

    it("never looks up or touches another account's save intent", async () => {
      mockExisting.add('file:///a.aac');
      upsertPausedTake(saving({ userId: 8 }));
      const lookup = jest
        .fn()
        .mockResolvedValue('file:///recordings/rec_1.m4a');

      const result = await collectLaunchRecoveries(7, lookup);

      expect(result).toEqual([]);
      expect(lookup).not.toHaveBeenCalled();
      expect(listPausedTakes()).toHaveLength(1);
      expect(mockDeleteFile).not.toHaveBeenCalled();
    });

    it('does not look up markers that carry no takeId', async () => {
      mockExisting.add('file:///a.aac');
      upsertPausedTake(marker());
      const lookup = jest.fn();

      await collectLaunchRecoveries(null, lookup);

      expect(lookup).not.toHaveBeenCalled();
    });
  });

  it('still clears the marker when deleting a file fails', async () => {
    mockDeleteFile.mockRejectedValue(new Error('disk'));
    upsertPausedTake(marker({ verseNumber: undefined }));

    await expect(collectLaunchRecoveries(null)).resolves.toEqual([]);
    expect(listPausedTakes()).toEqual([]);
  });
});
