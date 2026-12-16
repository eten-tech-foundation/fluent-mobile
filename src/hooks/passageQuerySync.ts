import type { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '../services/queryKeys';
import { onSyncComplete } from '../services/syncEvents';

/**
 * The app QueryClient owns this subscription even with no Passage onscreen.
 * SQLite sync invalidates only the Passage slice of its cache.
 */
export function subscribePassageSyncInvalidation(
  queryClient: QueryClient,
): () => void {
  return onSyncComplete(() => {
    const queryKey = queryKeys.passage.root;
    // Invalidate replaces in-flight background reads that have cached data
    // and active observers, but otherwise may leave stale reads in flight.
    // Cancel with revert + silent so prior cache state is restored without
    // setting an error state, while callers (e.g. fetchQuery) receive
    // CancelledError instead of resolving with the pre-fetch snapshot.
    const staleReads = queryClient.cancelQueries(
      {
        queryKey,
        fetchStatus: 'fetching',
        predicate: query => query.state.data === undefined || !query.isActive(),
      },
      { revert: true, silent: true },
    );
    void staleReads.then(() => queryClient.invalidateQueries({ queryKey }));
  });
}
