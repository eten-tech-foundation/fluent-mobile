const mockKv = new Map<string, string>();

jest.mock('@op-engineering/op-sqlite', () => ({
  Storage: jest.fn().mockImplementation(() => ({
    getItemSync: (key: string) => mockKv.get(key) ?? null,
    setItemSync: (key: string, value: string) => {
      mockKv.set(key, value);
    },
    removeItemSync: (key: string) => {
      mockKv.delete(key);
    },
  })),
}));

jest.mock('../utils/logger', () => ({
  logger: {
    create: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
  },
}));

import {
  addKnownUserId,
  clearUserSession,
  getActiveUserId,
  getActiveUserGeneration,
  clearActiveUserId,
  getKnownUserIds,
  getMasterDataLastSyncedAt,
  getMasterDataUpdatedAt,
  getUserBibleTextSyncedAt,
  getUserEmail,
  getUserEmailSync,
  getUserLastSyncedAt,
  KV_KEYS,
  getBibleTextChapterSyncedAt,
  setBibleTextChapterSyncedAt,
  MAX_DEVICE_ACCOUNTS,
  registerKnownUser,
  setActiveUserId,
  setMasterDataLastSyncedAt,
  setMasterDataUpdatedAt,
  setUserBibleTextSyncedAt,
  setUserEmail,
  setUserLastSyncedAt,
  setUserSync,
  switchActiveUser,
  setReauthRequired,
  clearReauthRequired,
  isReauthRequired,
  isReauthRequiredForActiveUser,
  getCatalogueQuietSince,
  setCatalogueQuietSince,
} from './storage';

describe('storage (KV wrapper)', () => {
  beforeEach(() => {
    mockKv.clear();
  });

  describe('active user pointer', () => {
    it('returns an empty string when no active user has been set', () => {
      expect(getActiveUserId()).toBe('');
    });

    it('round-trips the active user id', () => {
      setActiveUserId('42');
      expect(getActiveUserId()).toBe('42');
    });

    it('changes the generation across account round trips and sign out', () => {
      setActiveUserId('42');
      const generation = getActiveUserGeneration();
      setActiveUserId('42');
      expect(getActiveUserGeneration()).toBe(generation);
      switchActiveUser('77');
      switchActiveUser('42');
      expect(getActiveUserGeneration()).toBe(generation + 2);
      clearActiveUserId();
      expect(getActiveUserId()).toBe('');
      expect(getActiveUserGeneration()).toBe(generation + 3);
    });
  });

  describe('known user ids', () => {
    it('returns an empty array when nothing is stored', () => {
      expect(getKnownUserIds()).toEqual([]);
    });

    it('parses a comma-separated list', () => {
      mockKv.set(KV_KEYS.KNOWN_USER_IDS, '1,2,3');
      expect(getKnownUserIds()).toEqual(['1', '2', '3']);
    });

    it('filters out empty entries from a malformed list (e.g. trailing comma)', () => {
      mockKv.set(KV_KEYS.KNOWN_USER_IDS, '1,,2,');
      expect(getKnownUserIds()).toEqual(['1', '2']);
    });

    it('adds a new user id without duplicating an existing one', () => {
      addKnownUserId('1');
      addKnownUserId('2');
      addKnownUserId('1'); // duplicate, should be a no-op

      expect(getKnownUserIds()).toEqual(['1', '2']);
    });

    it('respects MAX_DEVICE_ACCOUNTS as the cap constant used elsewhere', () => {
      // addKnownUserId itself doesn't enforce the cap — callers do — but
      // this locks in the constant's value so a silent change elsewhere
      // (e.g. bumping the cap) is a deliberate, visible edit.
      expect(MAX_DEVICE_ACCOUNTS).toBe(3);
    });
  });

  describe('per-user email', () => {
    it('returns an empty string for an unknown user', () => {
      expect(getUserEmail('99')).toBe('');
    });

    it('stores and retrieves email scoped to a specific user id', () => {
      setUserEmail('1', 'one@example.com');
      setUserEmail('2', 'two@example.com');

      expect(getUserEmail('1')).toBe('one@example.com');
      expect(getUserEmail('2')).toBe('two@example.com');
    });
  });

  describe('getUserEmailSync fallback', () => {
    it('returns the active user email when set', () => {
      setActiveUserId('1');
      setUserEmail('1', 'active@example.com');

      expect(getUserEmailSync()).toBe('active@example.com');
    });

    it('falls back to the legacy USER_EMAIL key when the active user has no scoped email', () => {
      setActiveUserId('1');
      mockKv.set(KV_KEYS.USER_EMAIL, 'legacy@example.com');

      expect(getUserEmailSync()).toBe('legacy@example.com');
    });

    it('falls back to the legacy key when there is no active user at all', () => {
      mockKv.set(KV_KEYS.USER_EMAIL, 'legacy@example.com');

      expect(getUserEmailSync()).toBe('legacy@example.com');
    });
  });

  describe('registerKnownUser', () => {
    it('adds the user and email without changing the active user pointer', () => {
      setUserSync('1', 'one@example.com');
      registerKnownUser('2', 'two@example.com');

      expect(getActiveUserId()).toBe('1');
      expect(getKnownUserIds()).toEqual(['1', '2']);
      expect(getUserEmail('2')).toBe('two@example.com');
      expect(mockKv.get(KV_KEYS.USER_ID)).toBe('1');
      expect(mockKv.get(KV_KEYS.USER_EMAIL)).toBe('one@example.com');
    });
  });

  describe('setUserSync', () => {
    it('sets the active user, adds them to known users, and stores their email', () => {
      setUserSync('1', 'one@example.com');

      expect(getActiveUserId()).toBe('1');
      expect(getKnownUserIds()).toEqual(['1']);
      expect(getUserEmail('1')).toBe('one@example.com');
    });
  });

  describe('switchActiveUser', () => {
    it('updates the active user pointer and legacy USER_ID/USER_EMAIL keys together', () => {
      setUserSync('1', 'one@example.com');
      setUserSync('2', 'two@example.com'); // this also switches active to '2'
      switchActiveUser('1');

      expect(getActiveUserId()).toBe('1');
      expect(mockKv.get(KV_KEYS.USER_ID)).toBe('1');
      expect(mockKv.get(KV_KEYS.USER_EMAIL)).toBe('one@example.com');
    });

    it('does not remove either user from the known users list', () => {
      setUserSync('1', 'one@example.com');
      setUserSync('2', 'two@example.com');
      switchActiveUser('1');

      expect(getKnownUserIds()).toEqual(['1', '2']);
    });

    it('leaves USER_EMAIL empty if the target user has no stored email', () => {
      addKnownUserId('3');
      switchActiveUser('3');

      expect(getActiveUserId()).toBe('3');
      expect(mockKv.get(KV_KEYS.USER_EMAIL)).toBe('');
    });
  });

  describe('reauth required flag', () => {
    it('round-trips per-user reauth state', () => {
      expect(isReauthRequired('7')).toBe(false);
      expect(setReauthRequired('7')).toBe(true);
      expect(isReauthRequired('7')).toBe(true);
      expect(setReauthRequired('7')).toBe(false);
      expect(isReauthRequired('7')).toBe(true);
      clearReauthRequired('7');
      expect(isReauthRequired('7')).toBe(false);
    });

    it('reflects the active user reauth state', () => {
      setUserSync('3', 'three@example.com');
      expect(isReauthRequiredForActiveUser()).toBe(false);
      setReauthRequired('3');
      expect(isReauthRequiredForActiveUser()).toBe(true);
    });

    it('ignores inactive users when checking active-user reauth', () => {
      setUserSync('1', 'one@example.com');
      addKnownUserId('2');
      setUserEmail('2', 'two@example.com');
      setReauthRequired('2');

      expect(isReauthRequired('2')).toBe(true);
      expect(getActiveUserId()).toBe('1');
      expect(isReauthRequiredForActiveUser()).toBe(false);
    });
  });

  describe('clearUserSession', () => {
    it('removes the legacy USER_ID and USER_EMAIL keys', () => {
      mockKv.set(KV_KEYS.USER_ID, '1');
      mockKv.set(KV_KEYS.USER_EMAIL, 'one@example.com');

      clearUserSession();

      expect(mockKv.has(KV_KEYS.USER_ID)).toBe(false);
      expect(mockKv.has(KV_KEYS.USER_EMAIL)).toBe(false);
    });

    it('does not touch the active user pointer or known user ids', () => {
      setUserSync('1', 'one@example.com');

      clearUserSession();

      // clearUserSession only clears the legacy USER_ID/USER_EMAIL keys —
      // ACTIVE_USER_ID and KNOWN_USER_IDS are separate and intentionally
      // untouched, since signOut() (in authSession.ts) is what clears
      // ACTIVE_USER_ID specifically.
      expect(getActiveUserId()).toBe('1');
      expect(getKnownUserIds()).toEqual(['1']);
    });
  });

  describe('master data sync cursor', () => {
    it('returns empty when unset and round-trips a timestamp', () => {
      expect(getMasterDataLastSyncedAt()).toBe('');
      setMasterDataLastSyncedAt('2026-06-01T00:00:00.000Z');
      expect(getMasterDataLastSyncedAt()).toBe('2026-06-01T00:00:00.000Z');
      expect(mockKv.get(KV_KEYS.LAST_MASTER_DATA_SYNCED_AT)).toBe(
        '2026-06-01T00:00:00.000Z',
      );
    });

    it('seeds each collection once from the legacy last-synced key', () => {
      const legacy = '2026-03-01T00:00:00.000Z';
      mockKv.set(KV_KEYS.LAST_MASTER_DATA_SYNCED_AT, legacy);

      expect(getMasterDataUpdatedAt('languages')).toBe(legacy);
      expect(getMasterDataUpdatedAt('books')).toBe(legacy);
      expect(getMasterDataUpdatedAt('bibles')).toBe(legacy);
      expect(mockKv.get(KV_KEYS.LAST_MASTER_DATA_LANGUAGES_UPDATED_AT)).toBe(
        legacy,
      );
      expect(mockKv.get(KV_KEYS.LAST_MASTER_DATA_BOOKS_UPDATED_AT)).toBe(
        legacy,
      );
      expect(mockKv.get(KV_KEYS.LAST_MASTER_DATA_BIBLES_UPDATED_AT)).toBe(
        legacy,
      );
    });

    it('does not re-seed a collection after its cursor is stored', () => {
      mockKv.set(
        KV_KEYS.LAST_MASTER_DATA_SYNCED_AT,
        '2026-01-01T00:00:00.000Z',
      );
      expect(getMasterDataUpdatedAt('languages')).toBe(
        '2026-01-01T00:00:00.000Z',
      );

      mockKv.set(
        KV_KEYS.LAST_MASTER_DATA_SYNCED_AT,
        '2026-12-01T00:00:00.000Z',
      );
      expect(getMasterDataUpdatedAt('languages')).toBe(
        '2026-01-01T00:00:00.000Z',
      );
      expect(getMasterDataUpdatedAt('books')).toBe('2026-12-01T00:00:00.000Z');
    });

    it('does not write the legacy key when storing a collection cursor', () => {
      mockKv.set(
        KV_KEYS.LAST_MASTER_DATA_SYNCED_AT,
        '2026-01-01T00:00:00.000Z',
      );
      setMasterDataUpdatedAt('languages', '2026-06-01T00:00:00.123Z');

      expect(getMasterDataUpdatedAt('languages')).toBe(
        '2026-06-01T00:00:00.123Z',
      );
      expect(mockKv.get(KV_KEYS.LAST_MASTER_DATA_SYNCED_AT)).toBe(
        '2026-01-01T00:00:00.000Z',
      );
    });

    it('ignores empty collection writes and returns empty without a legacy seed', () => {
      setMasterDataUpdatedAt('bibles', '');
      expect(getMasterDataUpdatedAt('bibles')).toBe('');
      expect(mockKv.has(KV_KEYS.LAST_MASTER_DATA_BIBLES_UPDATED_AT)).toBe(
        false,
      );
    });
  });

  describe('per-user sync cursors (#886)', () => {
    it('requires full recovery instead of deriving text coverage from legacy shared markers', () => {
      setUserLastSyncedAt('7', '2026-03-01T00:00:00.000Z');
      mockKv.set(KV_KEYS.LAST_SYNCED_AT, '2026-04-01T00:00:00.000Z');
      expect(getUserBibleTextSyncedAt('7')).toBe('');
      expect(mockKv.has('7:bible_text_synced_at')).toBe(false);
      // Another account's later full sync cannot move this account's watermark.
      mockKv.set(KV_KEYS.LAST_SYNCED_AT, '2026-06-01T00:00:00.000Z');
      expect(getUserBibleTextSyncedAt('7')).toBe('');
    });

    it('tracks committed coverage by exact shared text chapter', () => {
      setUserBibleTextSyncedAt('7', '2026-06-01T00:00:00.000Z');
      expect(getBibleTextChapterSyncedAt(1, 40, 1)).toBe('');
      setBibleTextChapterSyncedAt(1, 40, 1, '2026-01-01T00:00:00.000Z');
      expect(getBibleTextChapterSyncedAt(1, 40, 1)).toBe(
        '2026-01-01T00:00:00.000Z',
      );
      expect(getBibleTextChapterSyncedAt(1, 40, 2)).toBe('');
      expect(getBibleTextChapterSyncedAt(2, 40, 1)).toBe('');
      expect(() => setBibleTextChapterSyncedAt(1, 40, 1, 'invalid')).toThrow();
    });

    it('returns empty (full fetch) and persists nothing when legacy evidence is incomplete or unparseable', () => {
      setUserLastSyncedAt('7', '2026-03-01T00:00:00.000Z');
      expect(getUserBibleTextSyncedAt('7')).toBe('');
      expect(mockKv.has('7:bible_text_synced_at')).toBe(false);

      mockKv.set(KV_KEYS.LAST_SYNCED_AT, 'not-a-date');
      expect(getUserBibleTextSyncedAt('7')).toBe('');
      expect(mockKv.has('7:bible_text_synced_at')).toBe(false);

      mockKv.set(KV_KEYS.LAST_SYNCED_AT, '2026-02-01T00:00:00.000Z');
      setUserLastSyncedAt('8', '');
      expect(getUserBibleTextSyncedAt('8')).toBe('');
      expect(mockKv.has('8:bible_text_synced_at')).toBe(false);
    });

    it('keeps the assignment and bible-text cursors independent once split', () => {
      setUserLastSyncedAt('7', '2026-01-01T00:00:00.000Z');
      setUserBibleTextSyncedAt('7', '2026-01-02T00:00:00.000Z');

      expect(mockKv.has('7:bible_text_synced_at')).toBe(true);
      expect(getUserBibleTextSyncedAt('7')).toBe('2026-01-02T00:00:00.000Z');

      // An assignment-only refresh must not move the text watermark.
      setUserLastSyncedAt('7', '2026-01-03T00:00:00.000Z');
      expect(getUserLastSyncedAt('7')).toBe('2026-01-03T00:00:00.000Z');
      expect(getUserBibleTextSyncedAt('7')).toBe('2026-01-02T00:00:00.000Z');
    });
  });

  describe('catalogue quiet window stamp', () => {
    it('is per account and rejects malformed values', () => {
      setCatalogueQuietSince('7', 1_700_000_000_000);
      expect(getCatalogueQuietSince('7')).toBe(1_700_000_000_000);
      expect(getCatalogueQuietSince('8')).toBeNull();
      mockKv.set('7:catalogue_quiet_since', 'not-a-number');
      expect(getCatalogueQuietSince('7')).toBeNull();
    });

    it.each([
      ['sign-in', () => setUserSync('7', 'a@example.com')],
      ['account switch', () => switchActiveUser('7')],
      ['re-auth required', () => setReauthRequired('7')],
    ])('is cleared by %s', (_label, change) => {
      setCatalogueQuietSince('7', Date.now());
      change();
      expect(getCatalogueQuietSince('7')).toBeNull();
    });
  });
});
