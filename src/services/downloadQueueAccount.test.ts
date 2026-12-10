import { emitDownloadQueueChanged } from '../utils/downloadQueueEvents';
import {
  filterDownloadItemsForActiveAccount,
  getActiveDownloadUserId,
  suspendDownloadQueueForAccountSwitch,
  waitForDownloadQueueSuspend,
} from './downloadQueueAccount';
import { getSharedDownloadQueueWorker } from './downloadQueueWorkerSingleton';
import { getActiveUserId } from './storage';
import type { DownloadQueueItem } from '../types/download/types';

jest.mock('./storage', () => ({
  getActiveUserId: jest.fn(() => '7'),
}));

jest.mock('./downloadQueueWorkerSingleton', () => ({
  getSharedDownloadQueueWorker: jest.fn(),
}));

jest.mock('../utils/downloadQueueEvents', () => ({
  emitDownloadQueueChanged: jest.fn(),
}));

jest.mock('../utils/logger', () => ({
  logger: {
    create: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }),
  },
}));

describe('downloadQueueAccount (#1048)', () => {
  const mockSuspend = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    mockSuspend.mockResolvedValue(undefined);
    (getSharedDownloadQueueWorker as jest.Mock).mockReturnValue({
      suspendForAccountSwitch: mockSuspend,
    });
  });

  describe('getActiveDownloadUserId', () => {
    it.each([
      ['7', 7],
      ['', null],
      ['abc', null],
      ['0', null],
    ])('maps %p to %p', (stored, expected) => {
      (getActiveUserId as jest.Mock).mockReturnValue(stored);
      expect(getActiveDownloadUserId()).toBe(expected);
    });
  });

  describe('filterDownloadItemsForActiveAccount', () => {
    const own: DownloadQueueItem = {
      id: 'own',
      tier: 1,
      label: 'Own',
      progress: 0,
      status: 'queued',
      userId: 7,
    };
    const other: DownloadQueueItem = {
      id: 'other',
      tier: 1,
      label: 'Other',
      progress: 0,
      status: 'queued',
      userId: 8,
    };
    const unscoped: DownloadQueueItem = {
      id: 'legacy',
      tier: 1,
      label: 'Legacy',
      progress: 0,
      status: 'queued',
    };

    it('keeps only the active account rows when signed in', () => {
      jest.mocked(getActiveUserId).mockReturnValue('7');
      expect(
        filterDownloadItemsForActiveAccount([own, other, unscoped]),
      ).toEqual([own]);
    });

    it('drops account-owned rows when nobody is signed in', () => {
      jest.mocked(getActiveUserId).mockReturnValue('');
      expect(
        filterDownloadItemsForActiveAccount([own, other, unscoped]),
      ).toEqual([unscoped]);
    });
  });

  it('suspends the shared worker and notifies queue consumers', async () => {
    await suspendDownloadQueueForAccountSwitch();

    expect(mockSuspend).toHaveBeenCalledTimes(1);
    expect(emitDownloadQueueChanged).toHaveBeenCalledTimes(1);
  });

  it('still notifies consumers when suspension fails', async () => {
    mockSuspend.mockRejectedValue(new Error('native pause failed'));

    await expect(suspendDownloadQueueForAccountSwitch()).resolves.toBe(
      undefined,
    );

    expect(emitDownloadQueueChanged).toHaveBeenCalledTimes(1);
  });

  it('waitForDownloadQueueSuspend holds until the suspension settles', async () => {
    let finish: () => void = () => undefined;
    mockSuspend.mockReturnValue(
      new Promise<void>(resolve => {
        finish = resolve;
      }),
    );
    let waited = false;

    void suspendDownloadQueueForAccountSwitch();
    const waiting = waitForDownloadQueueSuspend().then(() => {
      waited = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(waited).toBe(false);

    finish();
    await waiting;
    expect(waited).toBe(true);
  });

  it('waitForDownloadQueueSuspend resolves immediately when nothing is pending', async () => {
    await expect(waitForDownloadQueueSuspend()).resolves.toBeUndefined();
  });
});
