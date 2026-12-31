/** Keep a later user operation pending when an earlier upload acknowledges. */
export const RECORDING_UPLOAD_INTENT_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS recordings_upload_intent_changed
  AFTER UPDATE OF is_selected, is_canonical, bible_text_id, project_unit_id,
    recorded_by_user_id, local_file_path, granularity,
    start_chapter, start_verse, end_chapter, end_verse ON recordings
  WHEN OLD.is_selected IS NOT NEW.is_selected
    OR OLD.is_canonical IS NOT NEW.is_canonical
    OR OLD.bible_text_id IS NOT NEW.bible_text_id
    OR OLD.project_unit_id IS NOT NEW.project_unit_id
    OR OLD.recorded_by_user_id IS NOT NEW.recorded_by_user_id
    OR OLD.local_file_path IS NOT NEW.local_file_path
    OR OLD.granularity IS NOT NEW.granularity
    OR OLD.start_chapter IS NOT NEW.start_chapter
    OR OLD.start_verse IS NOT NEW.start_verse
    OR OLD.end_chapter IS NOT NEW.end_chapter
    OR OLD.end_verse IS NOT NEW.end_verse
  BEGIN
    UPDATE recordings
    SET upload_intent_version = OLD.upload_intent_version + 1
    WHERE id = NEW.id;
  END;
`;

export const createTableQueries: string[] = [
  `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT,
      email TEXT NOT NULL UNIQUE,
      first_name TEXT,
      last_name TEXT
    );`,

  `CREATE TABLE IF NOT EXISTS languages (
      id                  INTEGER PRIMARY KEY,
      lang_name           TEXT NOT NULL,
      lang_name_localized TEXT,
      lang_code_iso_639_3 TEXT,
      script_direction    TEXT NOT NULL DEFAULT 'ltr'
    );`,

  `CREATE TABLE IF NOT EXISTS books (
      id               INTEGER PRIMARY KEY,
      code             TEXT NOT NULL,
      eng_display_name TEXT NOT NULL
    );`,

  `CREATE TABLE IF NOT EXISTS bibles (
      id           INTEGER PRIMARY KEY,
      language_id  INTEGER NOT NULL REFERENCES languages(id),
      name         TEXT NOT NULL,
      abbreviation TEXT NOT NULL
    );`,

  `CREATE TABLE IF NOT EXISTS projects (
      id                 INTEGER PRIMARY KEY,
      name               TEXT NOT NULL,
      source_language_id INTEGER NOT NULL REFERENCES languages(id),
      target_language_id INTEGER NOT NULL REFERENCES languages(id),
      is_active          INTEGER NOT NULL DEFAULT 1,
      status             TEXT NOT NULL DEFAULT 'not_assigned',
      updated_at         TEXT NOT NULL,
      metadata           TEXT,
      pericope_set_id    INTEGER
    );`,

  `CREATE TABLE IF NOT EXISTS project_units (
      id         INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      status     TEXT NOT NULL DEFAULT 'not_started',
      name       TEXT NOT NULL DEFAULT '',
      updated_at TEXT 
    );`,

  `CREATE INDEX IF NOT EXISTS idx_pu_project ON project_units(project_id);`,

  `CREATE TABLE IF NOT EXISTS chapter_assignments (
      id               INTEGER PRIMARY KEY,
      project_unit_id INTEGER NOT NULL REFERENCES project_units(id) ON DELETE CASCADE,
      bible_id         INTEGER NOT NULL REFERENCES bibles(id),
      book_id          INTEGER NOT NULL REFERENCES books(id),
      chapter_number   INTEGER NOT NULL,
      assigned_user_id  INTEGER REFERENCES users(id),
      peer_checker_id    INTEGER,
      status           TEXT NOT NULL DEFAULT 'not_started',
      submitted_time   TEXT,
      updated_at       TEXT NOT NULL,
      total_verses     INTEGER NOT NULL DEFAULT 0,
      completed_verses INTEGER NOT NULL DEFAULT 0,
      has_conflict     INTEGER NOT NULL DEFAULT 0,
      UNIQUE (project_unit_id, bible_id, book_id, chapter_number)
    );`,

  `CREATE INDEX IF NOT EXISTS idx_ca_project_unit ON chapter_assignments(project_unit_id);`,
  `CREATE INDEX IF NOT EXISTS idx_ca_assigned_user ON chapter_assignments(assigned_user_id);`,

  /**
   * `id` is the Fluent API bible-text id (bulk-texts `verses[].id`), not a
   * local surrogate — recordings upload that value as `bibleTextId` (#469).
   */
  `CREATE TABLE IF NOT EXISTS bible_texts (
      id             INTEGER PRIMARY KEY,
      bible_id       INTEGER NOT NULL REFERENCES bibles(id),
      book_id        INTEGER NOT NULL REFERENCES books(id),
      chapter_number INTEGER NOT NULL,
      verse_number   INTEGER NOT NULL,
      text           TEXT NOT NULL,
      UNIQUE (bible_id, book_id, chapter_number, verse_number)
    )`,

  `CREATE INDEX IF NOT EXISTS idx_bt_chapter ON bible_texts(bible_id, book_id, chapter_number);`,

  /**
   * Chapters the API has no text for (an NT-only bible asked for an OT
   * chapter). Catalogues legitimately request these, so they are recorded as
   * known-absent rather than failing the text sync. A row is dropped as soon
   * as the chapter does return verses.
   */
  `CREATE TABLE IF NOT EXISTS bible_text_absences (
      bible_id       INTEGER NOT NULL,
      book_id        INTEGER NOT NULL,
      chapter_number INTEGER NOT NULL,
      recorded_at    TEXT NOT NULL,
      PRIMARY KEY (bible_id, book_id, chapter_number)
    )`,

  /**
   * Recordings link to a verse via `bible_text_id` (canonical; see #98 / #99).
   * Do not join recordings on `chapter_assignment_id` — that column is not used.
   * `recorded_by_user_id` attributes the take to the active account (#105).
   * `is_selected` marks the take chosen as the active draft (#71) — it is not
   * necessarily the most recently recorded take; see recordingsRepository.
   * `recorded_status` is the chapter's stage at capture (#887); a take is
   * read-only once the chapter leaves it. A take across chapters also stores
   * each one's status in `recorded_chapter_statuses`, as JSON by chapter
   * number, since they can be at different stages. `recorded_status` is only
   * valid while that is NULL: for a take across chapters it holds the status of
   * whichever chapter was open at capture, not always the anchor's.
   */
  `CREATE TABLE IF NOT EXISTS recordings (
      id                    TEXT PRIMARY KEY,
      bible_text_id         INTEGER NOT NULL REFERENCES bible_texts(id),
      recorded_by_user_id   INTEGER REFERENCES users(id),
      project_unit_id       INTEGER REFERENCES project_units(id),
      local_file_path       TEXT NOT NULL,
      blob_key              TEXT,
      duration_ms           INTEGER,
      file_size_bytes       INTEGER,
      take_number           INTEGER NOT NULL DEFAULT 1,
      is_selected           INTEGER NOT NULL DEFAULT 1,
      is_canonical          INTEGER NOT NULL DEFAULT 0,
      granularity           TEXT NOT NULL DEFAULT 'verse',
      start_chapter         INTEGER NOT NULL DEFAULT 0,
      start_verse           INTEGER NOT NULL DEFAULT 0,
      end_chapter           INTEGER NOT NULL DEFAULT 0,
      end_verse             INTEGER NOT NULL DEFAULT 0,
      sync_status           TEXT NOT NULL DEFAULT 'pending',
      upload_intent_version INTEGER NOT NULL DEFAULT 0,
      version_token         INTEGER,
      server_take_id        INTEGER,
      upload_error          TEXT,
      recorded_status       TEXT,
      recorded_chapter_statuses TEXT,
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL
    );`,

  `CREATE INDEX IF NOT EXISTS idx_rec_verse      ON recordings(bible_text_id, is_selected);`,
  `CREATE INDEX IF NOT EXISTS idx_rec_verse_user ON recordings(bible_text_id, recorded_by_user_id, is_selected);`,
  `CREATE INDEX IF NOT EXISTS idx_rec_canonical  ON recordings(bible_text_id, is_canonical);`,
  `CREATE INDEX IF NOT EXISTS idx_rec_project_unit ON recordings(project_unit_id);`,
  `CREATE INDEX IF NOT EXISTS idx_rec_pending    ON recordings(sync_status) WHERE sync_status != 'uploaded';`,

  `CREATE TABLE IF NOT EXISTS user_projects (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, project_id)
);`,

  `CREATE INDEX IF NOT EXISTS idx_up_user ON user_projects(user_id);`,

  /**
   * `id` is the scoped queue identity `<projectId>-<userId>-<resourceId>` (see
   * buildDownloadQueueId in downloadQueueRepository); `resource_id` is the raw
   * manifest member id used for status lookups. There is one row per manifest
   * member, so there is intentionally NO unique index on
   * (user, project, kind, resource_name) — many members share those values.
   * Nullable scope columns map downloaded resources back to book/chapter/verse
   * offline; NULL verse fields mean chapter-level.
   */
  `CREATE TABLE IF NOT EXISTS download_queue (
    id              TEXT PRIMARY KEY,
    project_id      INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id         INTEGER REFERENCES users(id) ON DELETE CASCADE,
    tier            INTEGER NOT NULL,
    kind            TEXT NOT NULL,
    resource_name   TEXT NOT NULL,
    label           TEXT NOT NULL,
    source_url      TEXT,
    file_ext        TEXT,
    status          TEXT NOT NULL DEFAULT 'queued',
    progress        REAL NOT NULL DEFAULT 0,
    bytes_total     INTEGER,
    local_file_path TEXT,
    resume_data     TEXT,
    queue_order     INTEGER NOT NULL,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    serialized_content TEXT,
    resource_id     TEXT,
    book_code       TEXT,
    start_chapter   INTEGER,
    end_chapter     INTEGER,
    verse_start     INTEGER,
    verse_end       INTEGER
  );`,

  `CREATE INDEX IF NOT EXISTS idx_dq_project ON download_queue(project_id);`,
  `CREATE INDEX IF NOT EXISTS idx_dq_status ON download_queue(status);`,
  `CREATE INDEX IF NOT EXISTS idx_dq_project_user_resource
    ON download_queue(project_id, user_id, resource_id);`,
  `CREATE INDEX IF NOT EXISTS idx_dq_scope
    ON download_queue(project_id, user_id, resource_name, book_code, start_chapter);`,

  `CREATE TABLE IF NOT EXISTS chapter_claim_queue (
      id                    INTEGER PRIMARY KEY,
      chapter_assignment_id INTEGER NOT NULL REFERENCES chapter_assignments(id) ON DELETE CASCADE,
      user_id               INTEGER NOT NULL REFERENCES users(id),
      claimed_at            TEXT NOT NULL,
      sync_status           TEXT NOT NULL DEFAULT 'pending'
    );`,

  `CREATE INDEX IF NOT EXISTS idx_ccq_chapter_assignment ON chapter_claim_queue(chapter_assignment_id);`,
  `CREATE INDEX IF NOT EXISTS idx_ccq_status ON chapter_claim_queue(sync_status);`,

  `CREATE TABLE IF NOT EXISTS stage_advance_queue (
      id                    INTEGER PRIMARY KEY,
      chapter_assignment_id INTEGER NOT NULL REFERENCES chapter_assignments(id) ON DELETE CASCADE,
      user_id               INTEGER NOT NULL REFERENCES users(id),
      from_status           TEXT NOT NULL,
      to_status             TEXT NOT NULL,
      peer_checker_id       INTEGER,
      created_at            TEXT NOT NULL,
      sync_status           TEXT NOT NULL DEFAULT 'pending'
    );`,

  `CREATE INDEX IF NOT EXISTS idx_saq_chapter_assignment ON stage_advance_queue(chapter_assignment_id);`,
  `CREATE INDEX IF NOT EXISTS idx_saq_status ON stage_advance_queue(sync_status);`,

  `CREATE TABLE IF NOT EXISTS recording_deletions (
      id                    TEXT PRIMARY KEY,
      project_unit_id       INTEGER NOT NULL,
      bible_text_id         INTEGER NOT NULL,
      server_take_id        INTEGER NOT NULL,
      recorded_by_user_id   INTEGER,
      created_at            TEXT NOT NULL
    );`,

  `CREATE TABLE IF NOT EXISTS pericope_sets (
      id          INTEGER PRIMARY KEY,
      name        TEXT NOT NULL,
      description TEXT
    );`,

  `CREATE TABLE IF NOT EXISTS pericope_verses (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      pericope_set_id INTEGER REFERENCES pericope_sets(id),
      book_id         INTEGER NOT NULL REFERENCES books(id),
      chapter_number  INTEGER NOT NULL,
      verse_number    INTEGER NOT NULL,
      section         INTEGER,
      pericope_number TEXT NOT NULL,
      pericope_title  TEXT,
      UNIQUE (pericope_set_id, book_id, chapter_number, verse_number)
    );`,

  `CREATE INDEX IF NOT EXISTS idx_pv_book_chapter
     ON pericope_verses(book_id, chapter_number);`,

  `CREATE INDEX IF NOT EXISTS idx_pv_pericope
     ON pericope_verses(pericope_set_id, book_id, pericope_number, chapter_number, verse_number);`,
];
