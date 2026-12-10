/**
 * Allocate a recording take id (`recordings.id`). Allocated before a save
 * starts so a retry after process death commits under the same id (#1047).
 */
export function allocateTakeId(): string {
  return `rec_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}
