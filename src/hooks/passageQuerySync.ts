import type { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '../services/queryKeys';
import { onSyncComplete } from '../services/syncEvents';

type Entry = { count: number; unsub: () => void };

const refs = new WeakMap<QueryClient, Entry>();

/**
 * One sync-completion listener per QueryClient: invalidate Passage queries
 * so a fresh SQLite load runs (cancelRefetch restarts an in-flight first
 * load). Ref-counted so tests' clients clean up.
 */
export function retainPassageSyncInvalidation(
  queryClient: QueryClient,
): () => void {
  let entry = refs.get(queryClient);
  if (!entry) {
    const unsub = onSyncComplete(() => {
      // cancelRefetch (default) restarts in-flight Passage reads without a
      // separate cancel+revert that would publish the pre-download snapshot.
      void queryClient.invalidateQueries({ queryKey: queryKeys.passage.root });
    });
    entry = { count: 0, unsub };
    refs.set(queryClient, entry);
  }
  entry.count += 1;
  return () => {
    const current = refs.get(queryClient);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      current.unsub();
      refs.delete(queryClient);
    }
  };
}
