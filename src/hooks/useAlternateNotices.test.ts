import { act, renderHook, waitFor } from '@testing-library/react-native';
import { useAlternateNotices } from './useAlternateNotices';
import type { AlternateNotice } from '../db/repositories/alternateNoticesRepository';

jest.mock('expo-router', () => ({
  useFocusEffect: (callback: () => void | (() => void)) => {
    const React = require('react');
    React.useEffect(() => callback(), [callback]);
  },
}));

const mockGetAlternateNotices = jest.fn();
const mockDismissAlternateNotices = jest.fn();
jest.mock('../db/repositories/alternateNoticesRepository', () => ({
  getAlternateNotices: (...args: unknown[]) => mockGetAlternateNotices(...args),
  dismissAlternateNotices: (...args: unknown[]) =>
    mockDismissAlternateNotices(...args),
}));

let mockActiveUserId: string | null = '7';
jest.mock('../services/storage', () => ({
  getActiveUserId: () => mockActiveUserId,
}));

let uploadListener: ((event: { type: string }) => void) | null = null;
jest.mock('../services/syncEvents', () => ({
  onUploadSessionEvent: (fn: (event: { type: string }) => void) => {
    uploadListener = fn;
    return () => {
      uploadListener = null;
    };
  },
}));

function notice(id: number): AlternateNotice {
  return {
    chapterAssignmentId: id,
    bookName: 'Mark',
    chapterNumber: id,
    status: 'peer_check',
    takeCount: 2,
    takeIds: [`t${id}a`, `t${id}b`],
  };
}

describe('useAlternateNotices (#1098)', () => {
  let rows: AlternateNotice[];

  beforeEach(() => {
    jest.resetAllMocks();
    mockActiveUserId = '7';
    uploadListener = null;
    rows = [];
    mockGetAlternateNotices.mockImplementation(async () => rows);
    mockDismissAlternateNotices.mockResolvedValue(undefined);
  });

  it('publishes the active account notices', async () => {
    rows = [notice(1), notice(2)];

    const { result } = await renderHook(() => useAlternateNotices(0));

    await waitFor(() => expect(result.current.notices).toHaveLength(2));
    expect(mockGetAlternateNotices).toHaveBeenCalledWith(7);
  });

  it('reloads after an upload session ends, so a fresh notice shows', async () => {
    const { result } = await renderHook(() => useAlternateNotices(0));
    await waitFor(() => expect(mockGetAlternateNotices).toHaveBeenCalled());
    expect(result.current.notices).toEqual([]);

    rows = [notice(1)];
    await act(async () => {
      uploadListener?.({ type: 'complete' });
    });

    await waitFor(() => expect(result.current.notices).toHaveLength(1));
  });

  it('dismisses one chapter: it leaves the list and is stored as told', async () => {
    rows = [notice(1), notice(2)];
    const { result } = await renderHook(() => useAlternateNotices(0));
    await waitFor(() => expect(result.current.notices).toHaveLength(2));

    rows = [notice(2)];
    await act(async () => {
      await result.current.dismiss(notice(1));
    });

    expect(mockDismissAlternateNotices).toHaveBeenCalledWith(7, ['t1a', 't1b']);
    expect(result.current.notices.map(n => n.chapterAssignmentId)).toEqual([2]);
  });

  it('brings the notice back when storing it as told fails', async () => {
    rows = [notice(1)];
    const { result } = await renderHook(() => useAlternateNotices(0));
    await waitFor(() => expect(result.current.notices).toHaveLength(1));

    mockDismissAlternateNotices.mockRejectedValue(new Error('disk'));
    await act(async () => {
      await result.current.dismiss(notice(1));
    });

    await waitFor(() => expect(result.current.notices).toHaveLength(1));
  });

  it('keeps going when reading the notices fails', async () => {
    mockGetAlternateNotices.mockRejectedValue(new Error('disk'));

    const { result } = await renderHook(() => useAlternateNotices(0));

    await waitFor(() => expect(mockGetAlternateNotices).toHaveBeenCalled());
    expect(result.current.notices).toEqual([]);
  });

  it('reloads when refreshKey changes', async () => {
    const { rerender } = await renderHook(
      ({ key }: { key: number }) => useAlternateNotices(key),
      { initialProps: { key: 0 } },
    );
    await waitFor(() => expect(mockGetAlternateNotices).toHaveBeenCalled());
    const before = mockGetAlternateNotices.mock.calls.length;

    await rerender({ key: 1 });

    await waitFor(() =>
      expect(mockGetAlternateNotices.mock.calls.length).toBeGreaterThan(before),
    );
  });

  it('drops a result that resolves after the account changed', async () => {
    let resolveA: (value: AlternateNotice[]) => void = () => {};
    mockGetAlternateNotices.mockImplementationOnce(
      () => new Promise<AlternateNotice[]>(resolve => (resolveA = resolve)),
    );
    const { result } = await renderHook(() => useAlternateNotices(0));
    await waitFor(() =>
      expect(mockGetAlternateNotices).toHaveBeenCalledWith(7),
    );

    mockActiveUserId = '8';
    rows = [];
    await act(async () => {
      uploadListener?.({ type: 'complete' });
    });
    await waitFor(() =>
      expect(mockGetAlternateNotices).toHaveBeenCalledWith(8),
    );

    await act(async () => {
      resolveA([notice(1)]);
    });

    expect(result.current.notices).toEqual([]);
  });

  it('shows no notices of the previous account on the render after a switch', async () => {
    rows = [notice(1)];
    const { result, rerender } = await renderHook(
      ({ key }: { key: number }) => useAlternateNotices(key),
      { initialProps: { key: 0 } },
    );
    await waitFor(() => expect(result.current.notices).toHaveLength(1));

    mockActiveUserId = '8';
    await rerender({ key: 0 });

    expect(result.current.notices).toEqual([]);
  });

  it('drops the rows of an older load that resolves after a newer one', async () => {
    // Each load waits for its own resolver, so the test picks the order.
    const pending: Array<(value: AlternateNotice[]) => void> = [];
    mockGetAlternateNotices.mockImplementation(
      () => new Promise<AlternateNotice[]>(resolve => pending.push(resolve)),
    );
    const { result } = await renderHook(() => useAlternateNotices(0));
    // Mount runs two loads (focus and refreshKey); the second is the newer one.
    await waitFor(() => expect(pending).toHaveLength(2));

    await act(async () => {
      pending[1]([notice(2)]);
    });
    await waitFor(() => expect(result.current.notices).toHaveLength(1));
    await act(async () => {
      pending[0]([notice(1)]);
    });

    expect(result.current.notices.map(n => n.chapterAssignmentId)).toEqual([2]);
  });

  it('hides a dismissed notice at once, before the store write finishes', async () => {
    rows = [notice(1), notice(2)];
    const { result } = await renderHook(() => useAlternateNotices(0));
    await waitFor(() => expect(result.current.notices).toHaveLength(2));
    mockDismissAlternateNotices.mockReturnValue(new Promise<void>(() => {}));

    await act(async () => {
      void result.current.dismiss(notice(1));
    });

    expect(result.current.notices.map(n => n.chapterAssignmentId)).toEqual([2]);
  });

  it('shows nothing without an active account', async () => {
    mockActiveUserId = null;

    const { result } = await renderHook(() => useAlternateNotices(0));

    expect(result.current.notices).toEqual([]);
    expect(mockGetAlternateNotices).not.toHaveBeenCalled();
  });
});
