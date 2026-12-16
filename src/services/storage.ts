import { Storage } from '@op-engineering/op-sqlite';
import { logger } from '../utils/logger';

const log = logger.create('KVStorage');

export const kvStorage = new Storage({ location: 'kv' });

export const MAX_DEVICE_ACCOUNTS = 3;

export const KV_KEYS = {
  USER_ID: 'userId',
  USER_EMAIL: 'userEmail',
  ACTIVE_USER_ID: 'active_user_id',
  KNOWN_USER_IDS: 'known_user_ids',
  /** Accounts whose SecureStore password verifier could not be deleted. */
  PENDING_VERIFIER_CLEANUP_USER_IDS: 'pending_verifier_cleanup_user_ids',
  LAST_ASSIGNMENT_SYNC_AT: 'last_assignment_sync_at',
  LAST_SYNCED_AT: 'last_synced_at',
  /**
   * Legacy device-clock watermark. Read once to seed per-collection
   * `updatedAt` cursors; new writes go to the collection keys only.
   */
  LAST_MASTER_DATA_SYNCED_AT: 'last_master_data_synced_at',
  LAST_MASTER_DATA_LANGUAGES_UPDATED_AT:
    'last_master_data_languages_updated_at',
  LAST_MASTER_DATA_BOOKS_UPDATED_AT: 'last_master_data_books_updated_at',
  LAST_MASTER_DATA_BIBLES_UPDATED_AT: 'last_master_data_bibles_updated_at',
  SYNC_COUNT_PROJECTS: 'sync_count_projects',
  SYNC_COUNT_CHAPTERS: 'sync_count_chapters',
  SYNC_COUNT_BIBLES: 'sync_count_bibles',
  SYNC_ERROR_USER: 'sync_error_user',
  SYNC_ERROR_MASTER_DATA: 'sync_error_master_data',
  SYNC_ERROR_PROJECTS: 'sync_error_projects',
  SYNC_ERROR_CHAPTER_ASSIGNMENTS: 'sync_error_chapter_assignments',
  SYNC_ERROR_CHAPTER_CLAIMS: 'sync_error_chapter_claims',
  SYNC_ERROR_PROJECT_UNITS: 'sync_error_project_units',
  SYNC_ERROR_BIBLE_TEXTS: 'sync_error_bible_texts',
  /** Prepare Offline chapter text sync only — not shown as full bible-text sync. */
  SYNC_ERROR_PREPARE_OFFLINE_BIBLE_TEXTS:
    'sync_error_prepare_offline_bible_texts',
  SYNC_ERROR_PERICOPES: 'sync_error_pericopes',
  SYNC_ERROR_PERICOPE_SETS: 'sync_error_pericope_sets',
  /** ISO timestamp; empty / missing = not paused. */
  SYNC_PAUSED_UNTIL: 'sync_paused_until',
  /**
   * When `'1'`, next bible-text sync full-fetches (no `updatedAfter`) so local
   * autoincrement ids remap to server verse ids (#469).
   */
  BIBLE_TEXTS_SERVER_IDS_REMAP_PENDING: 'bible_texts_server_ids_remap_pending',
} as const;

export function clearUserSession() {
  kvStorage.removeItemSync(KV_KEYS.USER_ID);
  kvStorage.removeItemSync(KV_KEYS.USER_EMAIL);
  log.info('User session cleared from KV');
}

export function getLastSyncedAt(): string {
  return kvStorage.getItemSync(KV_KEYS.LAST_SYNCED_AT) ?? '';
}

export function setLastSyncedAt(timestamp: string) {
  kvStorage.setItemSync(KV_KEYS.LAST_SYNCED_AT, timestamp);
  log.info('Last synced timestamp updated', { timestamp });
}

export function getMasterDataLastSyncedAt(): string {
  return kvStorage.getItemSync(KV_KEYS.LAST_MASTER_DATA_SYNCED_AT) ?? '';
}

export function setMasterDataLastSyncedAt(timestamp: string) {
  kvStorage.setItemSync(KV_KEYS.LAST_MASTER_DATA_SYNCED_AT, timestamp);
  log.info('Master data last synced timestamp updated', { timestamp });
}

export type MasterDataCollection = 'languages' | 'books' | 'bibles';

const MASTER_DATA_UPDATED_AT_KEYS: Record<MasterDataCollection, string> = {
  languages: KV_KEYS.LAST_MASTER_DATA_LANGUAGES_UPDATED_AT,
  books: KV_KEYS.LAST_MASTER_DATA_BOOKS_UPDATED_AT,
  bibles: KV_KEYS.LAST_MASTER_DATA_BIBLES_UPDATED_AT,
};

/**
 * Per-collection server `updatedAt` cursor. Seeds once from the legacy
 * `LAST_MASTER_DATA_SYNCED_AT` key when the collection key is empty.
 */
export function getMasterDataUpdatedAt(
  collection: MasterDataCollection,
): string {
  const key = MASTER_DATA_UPDATED_AT_KEYS[collection];
  const existing = kvStorage.getItemSync(key);
  if (existing) {
    return existing;
  }

  const legacy =
    kvStorage.getItemSync(KV_KEYS.LAST_MASTER_DATA_SYNCED_AT) ?? '';
  if (!legacy) {
    return '';
  }

  kvStorage.setItemSync(key, legacy);
  log.info('Seeded master-data cursor from legacy last-synced timestamp', {
    collection,
    timestamp: legacy,
  });
  return legacy;
}

/** Persist a collection cursor. Does not write the legacy synced-at key. */
export function setMasterDataUpdatedAt(
  collection: MasterDataCollection,
  timestamp: string,
): void {
  if (!timestamp) {
    return;
  }
  kvStorage.setItemSync(MASTER_DATA_UPDATED_AT_KEYS[collection], timestamp);
  log.info('Master data updatedAt cursor stored', { collection, timestamp });
}

export function getSyncCount(
  key: (typeof KV_KEYS)[keyof typeof KV_KEYS],
): number {
  const value = kvStorage.getItemSync(key);
  return value ? parseInt(value, 10) : 0;
}

export function setSyncCount(
  key: (typeof KV_KEYS)[keyof typeof KV_KEYS],
  count: number,
) {
  kvStorage.setItemSync(key, String(count));
  log.info('Sync count updated', { key, count });
}

export function setSyncError(
  key: (typeof KV_KEYS)[keyof typeof KV_KEYS],
  errorMessage: string,
) {
  kvStorage.setItemSync(key, errorMessage);
  log.info('Sync error stored', { key, errorMessage });
}

export function getSyncError(
  key: (typeof KV_KEYS)[keyof typeof KV_KEYS],
): string | undefined {
  return kvStorage.getItemSync(key);
}

export function clearSyncError(key: (typeof KV_KEYS)[keyof typeof KV_KEYS]) {
  kvStorage.removeItemSync(key);
  log.info('Sync error cleared', { key });
}

export function clearAllSyncErrors() {
  clearSyncError(KV_KEYS.SYNC_ERROR_USER);
  clearSyncError(KV_KEYS.SYNC_ERROR_MASTER_DATA);
  clearSyncError(KV_KEYS.SYNC_ERROR_PROJECTS);
  clearSyncError(KV_KEYS.SYNC_ERROR_CHAPTER_ASSIGNMENTS);
  clearSyncError(KV_KEYS.SYNC_ERROR_CHAPTER_CLAIMS);
  clearSyncError(KV_KEYS.SYNC_ERROR_PROJECT_UNITS);
  clearSyncError(KV_KEYS.SYNC_ERROR_BIBLE_TEXTS);
  clearSyncError(KV_KEYS.SYNC_ERROR_PREPARE_OFFLINE_BIBLE_TEXTS);
  clearSyncError(KV_KEYS.SYNC_ERROR_PERICOPES);
  clearSyncError(KV_KEYS.SYNC_ERROR_PERICOPE_SETS);
  log.info('All sync errors cleared');
}

export type SyncState = {
  lastSyncedAt: string;
  projectsCount: number;
  chaptersCount: number;
  biblesCount: number;
};

export function getSyncState(): SyncState {
  return {
    lastSyncedAt: getLastSyncedAt(),
    projectsCount: getSyncCount(KV_KEYS.SYNC_COUNT_PROJECTS),
    chaptersCount: getSyncCount(KV_KEYS.SYNC_COUNT_CHAPTERS),
    biblesCount: getSyncCount(KV_KEYS.SYNC_COUNT_BIBLES),
  };
}

export function getActiveUserId(): string {
  return kvStorage.getItemSync(KV_KEYS.ACTIVE_USER_ID) ?? '';
}

// Process-local identity epoch: an async action from the first A session
// must not be allowed to act after A → B → A.
let activeUserGeneration = 0;

export function getActiveUserGeneration(): number {
  return activeUserGeneration;
}

export function setActiveUserId(userId: string) {
  const changed = getActiveUserId() !== userId;
  kvStorage.setItemSync(KV_KEYS.ACTIVE_USER_ID, userId);
  if (changed) activeUserGeneration++;
}

export function clearActiveUserId(): void {
  kvStorage.removeItemSync(KV_KEYS.ACTIVE_USER_ID);
  activeUserGeneration++;
}

export function getKnownUserIds(): string[] {
  const raw = kvStorage.getItemSync(KV_KEYS.KNOWN_USER_IDS) ?? '';
  return raw ? raw.split(',').filter(Boolean) : [];
}

export function addKnownUserId(userId: string) {
  const existing = getKnownUserIds();
  if (!existing.includes(userId)) {
    existing.push(userId);
    kvStorage.setItemSync(KV_KEYS.KNOWN_USER_IDS, existing.join(','));
  }
}

export function getPendingVerifierCleanupUserIds(): string[] {
  const raw =
    kvStorage.getItemSync(KV_KEYS.PENDING_VERIFIER_CLEANUP_USER_IDS) ?? '';
  return raw ? raw.split(',').filter(Boolean) : [];
}

export function setVerifierCleanupPending(
  userId: string,
  pending: boolean,
): void {
  const others = getPendingVerifierCleanupUserIds().filter(id => id !== userId);
  const next = pending ? [...others, userId] : others;
  if (next.length > 0) {
    kvStorage.setItemSync(
      KV_KEYS.PENDING_VERIFIER_CLEANUP_USER_IDS,
      next.join(','),
    );
  } else {
    kvStorage.removeItemSync(KV_KEYS.PENDING_VERIFIER_CLEANUP_USER_IDS);
  }
}

/** Registers a device account without changing the active session pointer. */
export function registerKnownUser(userId: string, userEmail: string) {
  addKnownUserId(userId);
  setUserEmail(userId, userEmail);
}

export function getUserEmail(userId: string): string {
  return kvStorage.getItemSync(`${userId}:email`) ?? '';
}

export function setUserEmail(userId: string, email: string) {
  kvStorage.setItemSync(`${userId}:email`, email);
}

const reauthRequiredKey = (userId: string) => `${userId}:reauth_required`;

/** Returns false when the flag was already set, so callers log and emit once. */
export function setReauthRequired(userId: string): boolean {
  if (isReauthRequired(userId)) {
    return false;
  }
  clearCatalogueQuietSince(userId);
  kvStorage.setItemSync(reauthRequiredKey(userId), 'true');
  log.info('Reauth required flag set', { userId });
  return true;
}

export function clearReauthRequired(userId: string): void {
  kvStorage.removeItemSync(reauthRequiredKey(userId));
  log.info('Reauth required flag cleared', { userId });
}

export function isReauthRequired(userId: string): boolean {
  return kvStorage.getItemSync(reauthRequiredKey(userId)) === 'true';
}

export function isReauthRequiredForActiveUser(): boolean {
  const userId = getActiveUserId();
  return userId ? isReauthRequired(userId) : false;
}

export function getUserIdSync(): string {
  return getActiveUserId();
}

export function getUserEmailSync(): string {
  const activeUserId = getActiveUserId();
  if (activeUserId) {
    const email = getUserEmail(activeUserId);
    if (email) return email;
  }
  // Fall back to legacy key — set during login before syncUser runs
  return kvStorage.getItemSync(KV_KEYS.USER_EMAIL) ?? '';
}

const catalogueQuietSinceKey = (userId: string) =>
  `${userId}:catalogue_quiet_since`;

/**
 * Device-clock ms when this account's catalogue last refreshed cleanly.
 * Never derived from a server cursor; cleared on any session change.
 */
export function getCatalogueQuietSince(userId: string): number | null {
  const raw = kvStorage.getItemSync(catalogueQuietSinceKey(userId));
  const at = raw ? Number(raw) : NaN;
  return Number.isSafeInteger(at) && at > 0 ? at : null;
}

export function setCatalogueQuietSince(userId: string, atMs: number): void {
  kvStorage.setItemSync(catalogueQuietSinceKey(userId), String(atMs));
}

export function clearCatalogueQuietSince(userId: string): void {
  kvStorage.removeItemSync(catalogueQuietSinceKey(userId));
}

export function setUserSync(userId: string, userEmail: string) {
  clearCatalogueQuietSince(userId);
  kvStorage.setItemSync(KV_KEYS.USER_ID, userId);
  kvStorage.setItemSync(KV_KEYS.USER_EMAIL, userEmail);
  setActiveUserId(userId);
  addKnownUserId(userId);
  setUserEmail(userId, userEmail);
  log.info('User stored in KV', { userId, userEmail });
}

export function switchActiveUser(userId: string) {
  clearCatalogueQuietSince(userId);
  setActiveUserId(userId);
  kvStorage.setItemSync(KV_KEYS.USER_ID, userId);
  kvStorage.setItemSync(KV_KEYS.USER_EMAIL, getUserEmail(userId));
  log.info('Switched active user', { userId });
}

export function getLastAssignmentSyncAt(): string {
  return kvStorage.getItemSync(KV_KEYS.LAST_ASSIGNMENT_SYNC_AT) ?? '';
}

export function setLastAssignmentSyncAt(timestamp: string) {
  kvStorage.setItemSync(KV_KEYS.LAST_ASSIGNMENT_SYNC_AT, timestamp);
  log.info('Last assignment sync timestamp updated', { timestamp });
}

/**
 * Per-user **chapter-assignment** cursor (`updatedAfter` for assignment
 * pulls). Historically this single key also fed the Bible-text cursor; that
 * coupling let an assignment-only refresh skip text edits (#886). Bible text
 * now has its own key (`getUserBibleTextSyncedAt`).
 */
export function getUserLastSyncedAt(userId: string): string {
  return kvStorage.getItemSync(`${userId}:last_synced_at`) ?? '';
}

export function setUserLastSyncedAt(userId: string, timestamp: string) {
  kvStorage.setItemSync(`${userId}:last_synced_at`, timestamp);
  log.info('Per-user last synced timestamp updated', { userId, timestamp });
}

const userBibleTextSyncedAtKey = (userId: string) =>
  `${userId}:bible_text_synced_at`;

function parseIsoMs(value: string): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Legacy assignment/device markers cannot prove this account's text coverage. */
function reconcileLegacyBibleTextCursor(userId: string): string {
  log.info('Legacy bible-text coverage requires a full reconciliation', {
    userId,
  });
  return '';
}

const bibleTextChapterCursorKey = (
  bibleId: number,
  bookId: number,
  chapterNumber: number,
) => `bible_text_coverage:${bibleId}:${bookId}:${chapterNumber}`;

/** Text rows are shared between accounts; coverage belongs to the actual chapter. */
export function getBibleTextChapterSyncedAt(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
): string {
  const value = kvStorage.getItemSync(
    bibleTextChapterCursorKey(bibleId, bookId, chapterNumber),
  );
  return typeof value === 'string' && parseIsoMs(value) !== null ? value : '';
}

const bibleTextFullReconcileKey = (
  bibleId: number,
  bookId: number,
  chapterNumber: number,
) => `bible_text_full_at:${bibleId}:${bookId}:${chapterNumber}`;

/**
 * Device epoch ms of this chapter's last committed full (cursor-less) text
 * fetch, or `null` when none was recorded. Scheduling only, never a cursor.
 */
export function getBibleTextChapterFullReconcileAt(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
): number | null {
  const value = kvStorage.getItemSync(
    bibleTextFullReconcileKey(bibleId, bookId, chapterNumber),
  );
  const ms = typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export function setBibleTextChapterFullReconcileAt(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
  epochMs: number,
): void {
  if (!Number.isFinite(epochMs)) return;
  kvStorage.setItemSync(
    bibleTextFullReconcileKey(bibleId, bookId, chapterNumber),
    String(Math.trunc(epochMs)),
  );
}

/** Call only after all associated verse/absence writes committed. */
export function setBibleTextChapterSyncedAt(
  bibleId: number,
  bookId: number,
  chapterNumber: number,
  timestamp: string,
): void {
  if (parseIsoMs(timestamp) === null) {
    throw new Error('Invalid bible-text coverage timestamp');
  }
  kvStorage.setItemSync(
    bibleTextChapterCursorKey(bibleId, bookId, chapterNumber),
    timestamp,
  );
}

/**
 * Per-user **Bible-text** cursor: the server `syncedAt` of the last complete
 * text pull for this user's eligible chapters. Advanced only by Bible-text
 * sync after its writes commit — never by assignment-only refreshes (#886).
 *
 * Installs without the key go through `reconcileLegacyBibleTextCursor` once;
 * the legacy shared cursor is never copied as-is.
 */
export function getUserBibleTextSyncedAt(userId: string): string {
  const own = kvStorage.getItemSync(userBibleTextSyncedAtKey(userId));
  if (typeof own === 'string') return own;
  return reconcileLegacyBibleTextCursor(userId);
}

export function setUserBibleTextSyncedAt(userId: string, timestamp: string) {
  kvStorage.setItemSync(userBibleTextSyncedAtKey(userId), timestamp);
  log.info('Per-user bible-text cursor updated', { userId, timestamp });
}

const prepareOfflineDismissedKey = (userId: string, projectId: number) =>
  `${userId}:${projectId}:prepareOfflineDismissed`;

const prepareOfflineDownloadStartedKey = (userId: string, projectId: number) =>
  `${userId}:${projectId}:prepareOfflineDownloadStarted`;

export function getPrepareOfflineDownloadStarted(
  userId: string,
  projectId: number,
): boolean {
  return (
    kvStorage.getItemSync(
      prepareOfflineDownloadStartedKey(userId, projectId),
    ) === 'true'
  );
}

export function setPrepareOfflineDismissed(userId: string, projectId: number) {
  kvStorage.setItemSync(prepareOfflineDismissedKey(userId, projectId), 'true');
}

export function setPrepareOfflineDownloadStarted(
  userId: string,
  projectId: number,
) {
  kvStorage.setItemSync(
    prepareOfflineDownloadStartedKey(userId, projectId),
    'true',
  );
}

/** End of user pause window (ms since epoch), or null if not paused. */
export function getSyncPausedUntilMs(): number | null {
  const raw = kvStorage.getItemSync(KV_KEYS.SYNC_PAUSED_UNTIL);
  if (!raw) {
    return null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function setSyncPausedUntilMs(ms: number | null): void {
  if (ms === null) {
    kvStorage.removeItemSync(KV_KEYS.SYNC_PAUSED_UNTIL);
    return;
  }
  kvStorage.setItemSync(KV_KEYS.SYNC_PAUSED_UNTIL, new Date(ms).toISOString());
}

export function clearSyncPausedUntil(): void {
  setSyncPausedUntilMs(null);
}

const pericopeSetVersionKey = (pericopeSetId: number) =>
  `pericope_set_version:${pericopeSetId}`;

export function getPericopeSetVersion(pericopeSetId: number): string {
  return kvStorage.getItemSync(pericopeSetVersionKey(pericopeSetId)) ?? '';
}

export function setPericopeSetVersion(
  pericopeSetId: number,
  version: string,
): void {
  kvStorage.setItemSync(pericopeSetVersionKey(pericopeSetId), version);
  log.info('Pericope set version updated', { pericopeSetId, version });
}

const pericopeBookVersionKey = (pericopeSetId: number, bookCode: string) =>
  `pericope_book_version:${pericopeSetId}:${bookCode}`;

export function getPericopeBookVersion(
  pericopeSetId: number,
  bookCode: string,
): string {
  return (
    kvStorage.getItemSync(pericopeBookVersionKey(pericopeSetId, bookCode)) ?? ''
  );
}

export function setPericopeBookVersion(
  pericopeSetId: number,
  bookCode: string,
  version: string,
): void {
  kvStorage.setItemSync(
    pericopeBookVersionKey(pericopeSetId, bookCode),
    version,
  );
}

/** Mark that the next bible-text sync must full-fetch to remap server ids (#469). */
export function markBibleTextsServerIdRemapPending(): void {
  kvStorage.setItemSync(KV_KEYS.BIBLE_TEXTS_SERVER_IDS_REMAP_PENDING, '1');
  log.info('Bible texts server-id remap pending');
}

/** True when next bible-text sync must full-fetch to remap server ids (#469). */
export function isBibleTextsServerIdRemapPending(): boolean {
  return (
    kvStorage.getItemSync(KV_KEYS.BIBLE_TEXTS_SERVER_IDS_REMAP_PENDING) === '1'
  );
}

/** Clear the one-shot remap flag after a successful bible-text sync (#469). */
export function clearBibleTextsServerIdRemapPending(): void {
  if (!isBibleTextsServerIdRemapPending()) {
    return;
  }
  kvStorage.removeItemSync(KV_KEYS.BIBLE_TEXTS_SERVER_IDS_REMAP_PENDING);
  log.info('Cleared bible texts server-id remap pending flag');
}
