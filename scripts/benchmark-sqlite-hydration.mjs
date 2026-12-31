#!/usr/bin/env node
/**
 * Reproducible isolated scratch SQLite benchmark for bulk sync hydration writes (#762).
 *
 * Uses Node's built-in `node:sqlite` (DatabaseSync) on isolated temporary
 * SQLite files in `os.tmpdir()` with the exact table definitions, indexes,
 * trigger, and pragmas from `src/db/schema.ts` and `src/db/index.ts` for the
 * benchmarked tables. No user databases, QA data, or external fixtures are read.
 *
 * IMPORTANT SCOPE LIMITATION:
 * Desktop `node:sqlite` runs synchronous C++ bindings in Node on the host CPU
 * and disk. It CANNOT measure production Android `op-sqlite` JSI/bridge
 * overhead, Android flash/storage latency, or end-to-end sync wall time.
 *
 * Usage:
 *   node scripts/benchmark-sqlite-hydration.mjs
 *   node scripts/benchmark-sqlite-hydration.mjs --iterations 15 --warmup 3
 *   node scripts/benchmark-sqlite-hydration.mjs --json
 *   node scripts/benchmark-sqlite-hydration.mjs --verify-only
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, copyFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SQLITE_LEGACY_MAX_PARAMS = 999;

export const DEFAULT_CONFIG = {
  iterations: 15,
  warmup: 2,
  masterLanguages: 1000,
  masterBooks: 66,
  masterBibles: 400,
  bibleTextChapters: 50,
  bibleTextVersesPerChapter: 30,
  pericopeVerses: 1533,
  chapterAssignments: 1200,
  chapterAssignmentUnits: 20,
};

const SCHEMA_STATEMENTS = [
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
    project_unit_id  INTEGER NOT NULL REFERENCES project_units(id) ON DELETE CASCADE,
    bible_id         INTEGER NOT NULL REFERENCES bibles(id),
    book_id          INTEGER NOT NULL REFERENCES books(id),
    chapter_number   INTEGER NOT NULL,
    assigned_user_id INTEGER REFERENCES users(id),
    peer_checker_id  INTEGER,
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
  `CREATE TABLE IF NOT EXISTS bible_texts (
    id             INTEGER PRIMARY KEY,
    bible_id       INTEGER NOT NULL REFERENCES bibles(id),
    book_id        INTEGER NOT NULL REFERENCES books(id),
    chapter_number INTEGER NOT NULL,
    verse_number   INTEGER NOT NULL,
    text           TEXT NOT NULL,
    UNIQUE (bible_id, book_id, chapter_number, verse_number)
  );`,
  `CREATE INDEX IF NOT EXISTS idx_bt_chapter ON bible_texts(bible_id, book_id, chapter_number);`,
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
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL
  );`,
  `CREATE INDEX IF NOT EXISTS idx_rec_verse ON recordings(bible_text_id, is_selected);`,
  `CREATE INDEX IF NOT EXISTS idx_rec_verse_user ON recordings(bible_text_id, recorded_by_user_id, is_selected);`,
  `CREATE INDEX IF NOT EXISTS idx_rec_canonical ON recordings(bible_text_id, is_canonical);`,
  `CREATE INDEX IF NOT EXISTS idx_rec_project_unit ON recordings(project_unit_id);`,
  `CREATE INDEX IF NOT EXISTS idx_rec_pending ON recordings(sync_status) WHERE sync_status != 'uploaded';`,
  `CREATE TRIGGER IF NOT EXISTS recordings_upload_intent_changed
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
  END;`,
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
  `CREATE INDEX IF NOT EXISTS idx_pv_book_chapter ON pericope_verses(book_id, chapter_number);`,
  `CREATE INDEX IF NOT EXISTS idx_pv_pericope ON pericope_verses(pericope_set_id, book_id, pericope_number, chapter_number, verse_number);`,
];

function applyPragmas(db) {
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
}

function createSchema(db) {
  applyPragmas(db);
  for (const sql of SCHEMA_STATEMENTS) {
    db.exec(sql);
  }
}

function createInstrumentedRunner(db) {
  let statementCount = 0;
  let maxBinds = 0;

  return {
    run(sql, params = []) {
      statementCount += 1;
      if (params.length > maxBinds) maxBinds = params.length;
      const stmt = db.prepare(sql);
      return stmt.run(...params);
    },
    all(sql, params = []) {
      statementCount += 1;
      if (params.length > maxBinds) maxBinds = params.length;
      const stmt = db.prepare(sql);
      return stmt.all(...params);
    },
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        run(params = []) {
          statementCount += 1;
          if (params.length > maxBinds) maxBinds = params.length;
          return stmt.run(...params);
        },
        all(params = []) {
          statementCount += 1;
          if (params.length > maxBinds) maxBinds = params.length;
          return stmt.all(...params);
        },
      };
    },
    stats() {
      return { statementCount, maxBindsPerStatement: maxBinds };
    },
  };
}

function runInTransaction(db, fn) {
  db.exec('BEGIN');
  try {
    fn();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function getTotalChanges(db) {
  return Number(db.prepare('SELECT total_changes() AS n').get().n);
}

// ---------------------------------------------------------------------------
// Synthetic representative fixtures (deterministic, no user/QA data)
// ---------------------------------------------------------------------------

export function buildMasterDataFixture(config = DEFAULT_CONFIG) {
  const languages = Array.from({ length: config.masterLanguages }, (_, i) => {
    const id = i + 1;
    return {
      id,
      langName: `Language ${id}`,
      langNameLocalized: i % 3 === 0 ? null : `Localized ${id}`,
      langCode: `l${String(id).padStart(3, '0')}`.slice(0, 3),
      scriptDirection: i % 10 === 0 ? 'rtl' : 'ltr',
    };
  });
  const books = Array.from({ length: config.masterBooks }, (_, i) => {
    const id = i + 1;
    return {
      id,
      code: `B${String(id).padStart(2, '0')}`,
      eng_display_name: `Book ${id}`,
    };
  });
  const bibles = Array.from({ length: config.masterBibles }, (_, i) => {
    const id = i + 1;
    return {
      id,
      languageId: (i % config.masterLanguages) + 1,
      name: `Bible Version ${id}`,
      abbreviation: `BV${id}`,
    };
  });
  return { languages, books, bibles };
}

export function mutateMasterDataFixture(fixture, changeFraction = 0.1) {
  const langStep = Math.max(1, Math.round(1 / changeFraction));
  const bibleStep = Math.max(1, Math.round(1 / changeFraction));
  return {
    languages: fixture.languages.map((lang, i) =>
      i % langStep === 0
        ? { ...lang, langNameLocalized: `Updated Localized ${lang.id}` }
        : lang,
    ),
    books: fixture.books.map((book, i) =>
      i === 0 ? { ...book, eng_display_name: 'Book 1 Revised' } : book,
    ),
    bibles: fixture.bibles.map((bible, i) =>
      i % bibleStep === 0 ? { ...bible, name: `Bible Version ${bible.id} v2` } : bible,
    ),
  };
}

export function buildBibleTextsFixture(config = DEFAULT_CONFIG) {
  const verses = [];
  let nextId = 100001;
  for (let ch = 1; ch <= config.bibleTextChapters; ch += 1) {
    for (let v = 1; v <= config.bibleTextVersesPerChapter; v += 1) {
      verses.push({
        id: nextId,
        bible_id: 1,
        book_id: 1,
        chapter_number: ch,
        verse_number: v,
        text: `Synthetic verse text for chapter ${ch} verse ${v}: the quick brown fox jumps over the lazy dog with deterministic length padding ${nextId}.`,
      });
      nextId += 1;
    }
  }
  return verses;
}

export function buildPericopeFixture(config = DEFAULT_CONFIG) {
  return Array.from({ length: config.pericopeVerses }, (_, i) => ({
    chapterNumber: Math.floor(i / 31) + 1,
    verseNumber: (i % 31) + 1,
    section: (i % 4) + 1,
    pericopeNumber: `P${Math.floor(i / 8) + 1}`,
    pericopeTitle: `Synthetic Section Title ${Math.floor(i / 8) + 1}`,
  }));
}

export function buildChapterAssignmentsFixture(config = DEFAULT_CONFIG) {
  const assignments = [];
  const booksCount = Math.min(config.masterBooks, 66);
  for (let i = 0; i < config.chapterAssignments; i += 1) {
    const id = i + 1;
    const unitId = (i % config.chapterAssignmentUnits) + 1;
    const bibleId = (i % 2) + 1;
    const bookId = (Math.floor(i / config.chapterAssignmentUnits) % booksCount) + 1;
    const chapterNumber = Math.floor(i / (config.chapterAssignmentUnits * booksCount)) + 1;
    assignments.push({
      chapterAssignmentId: id,
      projectUnitId: unitId,
      projectId: 1,
      bibleId,
      bookId,
      chapterNumber,
      assignedUserId: (i % 10) + 1,
      peerCheckerId: i % 3 === 0 ? null : ((i + 1) % 10) + 1,
      chapterStatus: i % 4 === 0 ? 'draft' : 'not_started',
      submittedTime: i % 5 === 0 ? '2026-11-01T10:00:00Z' : null,
      updatedAt: '2026-11-05T20:25:24Z',
      totalVerses: 25 + (i % 20),
      completedVerses: i % 15,
      hasConflict: i % 3 === 0 ? undefined : i % 6 === 0,
    });
  }
  return assignments;
}

export function mutateChapterAssignmentsFixture(assignments, changeFraction = 0.1) {
  const step = Math.max(1, Math.round(1 / changeFraction));
  return assignments.map((a, i) => {
    if (i % step !== 0) return a;
    return {
      ...a,
      chapterStatus: 'peer_check',
      peerCheckerId: 9,
      completedVerses: a.completedVerses + 2,
      totalVerses: i % (step * 2) === 0 ? a.totalVerses - 5 : a.totalVerses + 3,
      updatedAt: '2026-11-06T12:00:00Z',
      hasConflict: i % (step * 3) === 0 ? undefined : true,
    };
  });
}

// ---------------------------------------------------------------------------
// Workload A: Master data (languages, books, bibles)
// ---------------------------------------------------------------------------

const MASTER_CHUNK_ROWS = 100;

function insertLanguagePerRow(r, lang) {
  r.run(
    `INSERT OR IGNORE INTO languages
     (id, lang_name, lang_name_localized, lang_code_iso_639_3, script_direction)
     VALUES (?, ?, ?, ?, ?)`,
    [
      lang.id,
      lang.langName,
      lang.langNameLocalized ?? null,
      lang.langCode ?? null,
      lang.scriptDirection ?? 'ltr',
    ],
  );
  const values = [
    lang.langName,
    lang.langNameLocalized ?? null,
    lang.langCode ?? null,
    lang.scriptDirection ?? 'ltr',
  ];
  r.run(
    `UPDATE languages SET
       lang_name = ?, lang_name_localized = ?,
       lang_code_iso_639_3 = ?, script_direction = ?
     WHERE id = ? AND (lang_name IS NOT ? OR lang_name_localized IS NOT ?
       OR lang_code_iso_639_3 IS NOT ? OR script_direction IS NOT ?)`,
    [...values, lang.id, ...values],
  );
}

function insertBookPerRow(r, book) {
  if (!book.eng_display_name) return;
  r.run(
    `INSERT OR IGNORE INTO books (id, code, eng_display_name) VALUES (?, ?, ?)`,
    [book.id, book.code, book.eng_display_name],
  );
  r.run(
    `UPDATE books SET code = ?, eng_display_name = ?
     WHERE id = ? AND (code IS NOT ? OR eng_display_name IS NOT ?)`,
    [book.code, book.eng_display_name, book.id, book.code, book.eng_display_name],
  );
}

function insertBiblePerRow(r, bible) {
  if (!bible.name || !bible.abbreviation) return;
  r.run(
    `INSERT OR IGNORE INTO bibles (id, language_id, name, abbreviation) VALUES (?, ?, ?, ?)`,
    [bible.id, bible.languageId, bible.name, bible.abbreviation],
  );
  const values = [bible.languageId, bible.name, bible.abbreviation];
  r.run(
    `UPDATE bibles SET language_id = ?, name = ?, abbreviation = ?
     WHERE id = ? AND (language_id IS NOT ? OR name IS NOT ? OR abbreviation IS NOT ?)`,
    [...values, bible.id, ...values],
  );
}

function runMasterDataPerRow(db, fixture) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    for (const lang of fixture.languages) insertLanguagePerRow(r, lang);
    for (const book of fixture.books) insertBookPerRow(r, book);
    for (const bible of fixture.bibles) insertBiblePerRow(r, bible);
  });
  return { ...r.stats(), chunkSize: 1 };
}

function runMasterDataPrepared(db, fixture) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    const langIns = r.prepare(
      `INSERT OR IGNORE INTO languages
       (id, lang_name, lang_name_localized, lang_code_iso_639_3, script_direction)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const langUpd = r.prepare(
      `UPDATE languages SET
         lang_name = ?, lang_name_localized = ?,
         lang_code_iso_639_3 = ?, script_direction = ?
       WHERE id = ? AND (lang_name IS NOT ? OR lang_name_localized IS NOT ?
         OR lang_code_iso_639_3 IS NOT ? OR script_direction IS NOT ?)`,
    );
    const bookIns = r.prepare(
      `INSERT OR IGNORE INTO books (id, code, eng_display_name) VALUES (?, ?, ?)`,
    );
    const bookUpd = r.prepare(
      `UPDATE books SET code = ?, eng_display_name = ?
       WHERE id = ? AND (code IS NOT ? OR eng_display_name IS NOT ?)`,
    );
    const bibleIns = r.prepare(
      `INSERT OR IGNORE INTO bibles (id, language_id, name, abbreviation) VALUES (?, ?, ?, ?)`,
    );
    const bibleUpd = r.prepare(
      `UPDATE bibles SET language_id = ?, name = ?, abbreviation = ?
       WHERE id = ? AND (language_id IS NOT ? OR name IS NOT ? OR abbreviation IS NOT ?)`,
    );

    for (const lang of fixture.languages) {
      const vals = [
        lang.langName,
        lang.langNameLocalized ?? null,
        lang.langCode ?? null,
        lang.scriptDirection ?? 'ltr',
      ];
      langIns.run([lang.id, ...vals]);
      langUpd.run([...vals, lang.id, ...vals]);
    }
    for (const book of fixture.books) {
      if (!book.eng_display_name) continue;
      bookIns.run([book.id, book.code, book.eng_display_name]);
      bookUpd.run([book.code, book.eng_display_name, book.id, book.code, book.eng_display_name]);
    }
    for (const bible of fixture.bibles) {
      if (!bible.name || !bible.abbreviation) continue;
      const vals = [bible.languageId, bible.name, bible.abbreviation];
      bibleIns.run([bible.id, ...vals]);
      bibleUpd.run([...vals, bible.id, ...vals]);
    }
  });
  return { ...r.stats(), chunkSize: 1 };
}

function upsertCatalogueChunksHead(r, rows, table, columns, valuesFn, upsertRow) {
  for (let i = 0; i < rows.length; i += MASTER_CHUNK_ROWS) {
    const chunk = rows.slice(i, i + MASTER_CHUNK_ROWS);
    const ids = chunk.map(row => row.id);
    if (!ids.every(id => Number.isSafeInteger(id)) || new Set(ids).size !== ids.length) {
      for (const row of chunk) upsertRow(r, row);
      continue;
    }
    const stored = r.all(
      `SELECT id, ${columns.join(', ')} FROM ${table}
       WHERE id IN (${ids.map(() => '?').join(', ')})`,
      ids,
    );
    const storedById = new Map(stored.map(row => [Number(row.id), row]));
    const absent = chunk.filter(row => !storedById.has(row.id));
    if (absent.length > 0) {
      const placeholders = `(${['?', ...columns.map(() => '?')].join(', ')})`;
      r.run(
        `INSERT OR IGNORE INTO ${table} (id, ${columns.join(', ')})
         VALUES ${absent.map(() => placeholders).join(', ')}`,
        absent.flatMap(row => [row.id, ...valuesFn(row)]),
      );
    }
    for (const row of chunk) {
      const current = storedById.get(row.id);
      if (current && valuesFn(row).some((value, c) => current[columns[c]] !== value)) {
        upsertRow(r, row);
      }
    }
  }
}

function runMasterDataHeadChunked(db, fixture) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    upsertCatalogueChunksHead(
      r,
      fixture.languages,
      'languages',
      ['lang_name', 'lang_name_localized', 'lang_code_iso_639_3', 'script_direction'],
      lang => [
        lang.langName,
        lang.langNameLocalized ?? null,
        lang.langCode ?? null,
        lang.scriptDirection ?? 'ltr',
      ],
      insertLanguagePerRow,
    );
    for (const book of fixture.books) insertBookPerRow(r, book);
    upsertCatalogueChunksHead(
      r,
      fixture.bibles.filter(b => b.name && b.abbreviation),
      'bibles',
      ['language_id', 'name', 'abbreviation'],
      bible => [bible.languageId, bible.name, bible.abbreviation],
      insertBiblePerRow,
    );
  });
  return { ...r.stats(), chunkSize: MASTER_CHUNK_ROWS };
}

function runMasterDataMultiRowUpsert(db, fixture) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    for (let i = 0; i < fixture.languages.length; i += MASTER_CHUNK_ROWS) {
      const chunk = fixture.languages.slice(i, i + MASTER_CHUNK_ROWS);
      r.run(
        `INSERT INTO languages
           (id, lang_name, lang_name_localized, lang_code_iso_639_3, script_direction)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?)').join(', ')}
         ON CONFLICT(id) DO UPDATE SET
           lang_name = excluded.lang_name,
           lang_name_localized = excluded.lang_name_localized,
           lang_code_iso_639_3 = excluded.lang_code_iso_639_3,
           script_direction = excluded.script_direction
         WHERE lang_name IS NOT excluded.lang_name
            OR lang_name_localized IS NOT excluded.lang_name_localized
            OR lang_code_iso_639_3 IS NOT excluded.lang_code_iso_639_3
            OR script_direction IS NOT excluded.script_direction`,
        chunk.flatMap(lang => [
          lang.id,
          lang.langName,
          lang.langNameLocalized ?? null,
          lang.langCode ?? null,
          lang.scriptDirection ?? 'ltr',
        ]),
      );
    }
    const validBooks = fixture.books.filter(b => b.eng_display_name);
    for (let i = 0; i < validBooks.length; i += MASTER_CHUNK_ROWS) {
      const chunk = validBooks.slice(i, i + MASTER_CHUNK_ROWS);
      r.run(
        `INSERT INTO books (id, code, eng_display_name)
         VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')}
         ON CONFLICT(id) DO UPDATE SET
           code = excluded.code,
           eng_display_name = excluded.eng_display_name
         WHERE code IS NOT excluded.code
            OR eng_display_name IS NOT excluded.eng_display_name`,
        chunk.flatMap(book => [book.id, book.code, book.eng_display_name]),
      );
    }
    const validBibles = fixture.bibles.filter(b => b.name && b.abbreviation);
    for (let i = 0; i < validBibles.length; i += MASTER_CHUNK_ROWS) {
      const chunk = validBibles.slice(i, i + MASTER_CHUNK_ROWS);
      r.run(
        `INSERT INTO bibles (id, language_id, name, abbreviation)
         VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')}
         ON CONFLICT(id) DO UPDATE SET
           language_id = excluded.language_id,
           name = excluded.name,
           abbreviation = excluded.abbreviation
         WHERE language_id IS NOT excluded.language_id
            OR name IS NOT excluded.name
            OR abbreviation IS NOT excluded.abbreviation`,
        chunk.flatMap(bible => [bible.id, bible.languageId, bible.name, bible.abbreviation]),
      );
    }
  });
  return { ...r.stats(), chunkSize: MASTER_CHUNK_ROWS };
}

// ---------------------------------------------------------------------------
// Workload B: Bible texts (cold, warm unchanged, warm changed + server-id remap)
// ---------------------------------------------------------------------------

const BIBLE_TEXT_CHUNK_VERSES = 100;

function parkedBibleTextVerseNumber(id) {
  return -Math.abs(id) - 1_000_000;
}

function parkBibleTextRow(r, row) {
  const parkedId = parkedBibleTextVerseNumber(row.id);
  r.run(`UPDATE bible_texts SET verse_number = ? WHERE id = ?`, [parkedId, row.id]);
  r.run(
    `INSERT INTO bible_texts (id, bible_id, book_id, chapter_number, verse_number, text)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [parkedId, row.bible_id, row.book_id, row.chapter_number, row.verse_number, row.text],
  );
  r.run(`UPDATE recordings SET bible_text_id = ? WHERE bible_text_id = ?`, [parkedId, row.id]);
  r.run(`DELETE FROM bible_texts WHERE id = ?`, [row.id]);
}

function upsertBibleTextVersePerRow(r, verse) {
  const serverId = verse.id;
  if (!Number.isFinite(serverId) || serverId <= 0) {
    throw new Error(`Invalid bible text id: ${serverId}`);
  }
  const byNatural = r.all(
    `SELECT id FROM bible_texts
     WHERE bible_id = ? AND book_id = ? AND chapter_number = ? AND verse_number = ?`,
    [verse.bible_id, verse.book_id, verse.chapter_number, verse.verse_number],
  );
  const localId = byNatural.length ? Number(byNatural[0].id) : Number.NaN;
  if (Number.isFinite(localId) && localId === serverId) {
    r.run(`UPDATE bible_texts SET text = ? WHERE id = ?`, [verse.text, serverId]);
    return;
  }
  if (Number.isFinite(localId) && localId !== serverId) {
    r.run(`UPDATE bible_texts SET verse_number = ? WHERE id = ?`, [
      parkedBibleTextVerseNumber(localId),
      localId,
    ]);
  }
  const byPk = r.all(
    `SELECT id, bible_id, book_id, chapter_number, verse_number, text
     FROM bible_texts WHERE id = ?`,
    [serverId],
  );
  const serverRow = byPk[0] ?? null;
  if (
    serverRow &&
    (serverRow.bible_id !== verse.bible_id ||
      serverRow.book_id !== verse.book_id ||
      serverRow.chapter_number !== verse.chapter_number ||
      serverRow.verse_number !== verse.verse_number)
  ) {
    parkBibleTextRow(r, serverRow);
  }
  r.run(
    `INSERT INTO bible_texts (id, bible_id, book_id, chapter_number, verse_number, text)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       bible_id = excluded.bible_id,
       book_id = excluded.book_id,
       chapter_number = excluded.chapter_number,
       verse_number = excluded.verse_number,
       text = excluded.text`,
    [serverId, verse.bible_id, verse.book_id, verse.chapter_number, verse.verse_number, verse.text],
  );
  if (Number.isFinite(localId) && localId !== serverId) {
    r.run(`UPDATE recordings SET bible_text_id = ? WHERE bible_text_id = ?`, [serverId, localId]);
    r.run(`DELETE FROM bible_texts WHERE id = ?`, [localId]);
  }
}

function runBibleTextsPerRow(db, verses) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    for (const verse of verses) {
      upsertBibleTextVersePerRow(r, verse);
    }
  });
  return { ...r.stats(), chunkSize: 1 };
}

function runBibleTextsPrepared(db, verses) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    const selNatural = r.prepare(
      `SELECT id FROM bible_texts
       WHERE bible_id = ? AND book_id = ? AND chapter_number = ? AND verse_number = ?`,
    );
    const updText = r.prepare(`UPDATE bible_texts SET text = ? WHERE id = ?`);
    const selPk = r.prepare(
      `SELECT id, bible_id, book_id, chapter_number, verse_number, text
       FROM bible_texts WHERE id = ?`,
    );
    const insUpsert = r.prepare(
      `INSERT INTO bible_texts (id, bible_id, book_id, chapter_number, verse_number, text)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         bible_id = excluded.bible_id,
         book_id = excluded.book_id,
         chapter_number = excluded.chapter_number,
         verse_number = excluded.verse_number,
         text = excluded.text`,
    );
    const parkVerseNum = r.prepare(`UPDATE bible_texts SET verse_number = ? WHERE id = ?`);
    const remapRec = r.prepare(`UPDATE recordings SET bible_text_id = ? WHERE bible_text_id = ?`);
    const delById = r.prepare(`DELETE FROM bible_texts WHERE id = ?`);

    for (const verse of verses) {
      const serverId = verse.id;
      if (!Number.isFinite(serverId) || serverId <= 0) {
        throw new Error(`Invalid bible text id: ${serverId}`);
      }
      const byNatural = selNatural.all([
        verse.bible_id,
        verse.book_id,
        verse.chapter_number,
        verse.verse_number,
      ]);
      const localId = byNatural.length ? Number(byNatural[0].id) : Number.NaN;
      if (Number.isFinite(localId) && localId === serverId) {
        updText.run([verse.text, serverId]);
        continue;
      }
      if (Number.isFinite(localId) && localId !== serverId) {
        parkVerseNum.run([parkedBibleTextVerseNumber(localId), localId]);
      }
      const byPk = selPk.all([serverId]);
      const serverRow = byPk[0] ?? null;
      if (
        serverRow &&
        (serverRow.bible_id !== verse.bible_id ||
          serverRow.book_id !== verse.book_id ||
          serverRow.chapter_number !== verse.chapter_number ||
          serverRow.verse_number !== verse.verse_number)
      ) {
        parkBibleTextRow(r, serverRow);
      }
      insUpsert.run([
        serverId,
        verse.bible_id,
        verse.book_id,
        verse.chapter_number,
        verse.verse_number,
        verse.text,
      ]);
      if (Number.isFinite(localId) && localId !== serverId) {
        remapRec.run([serverId, localId]);
        delById.run([localId]);
      }
    }
  });
  return { ...r.stats(), chunkSize: 1 };
}

function isNewBibleTextChunkHead(r, chunk) {
  const ids = new Set();
  const keys = new Set();
  for (const verse of chunk) {
    if (!Number.isFinite(verse.id) || verse.id <= 0) return false;
    const key = `${verse.bible_id}:${verse.book_id}:${verse.chapter_number}:${verse.verse_number}`;
    if (ids.has(verse.id) || keys.has(key)) return false;
    ids.add(verse.id);
    keys.add(key);
  }
  const byId = r.all(
    `SELECT id FROM bible_texts WHERE id IN (${chunk.map(() => '?').join(', ')})`,
    chunk.map(v => v.id),
  );
  if (byId.length) return false;
  const byNatural = r.all(
    `SELECT id FROM bible_texts
     WHERE (bible_id, book_id, chapter_number, verse_number) IN
       (VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')})`,
    chunk.flatMap(v => [v.bible_id, v.book_id, v.chapter_number, v.verse_number]),
  );
  return !byNatural.length;
}

function runBibleTextsHeadChunked(db, verses) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    for (let i = 0; i < verses.length; i += BIBLE_TEXT_CHUNK_VERSES) {
      const chunk = verses.slice(i, i + BIBLE_TEXT_CHUNK_VERSES);
      if (isNewBibleTextChunkHead(r, chunk)) {
        r.run(
          `INSERT INTO bible_texts (id, bible_id, book_id, chapter_number, verse_number, text)
           VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`,
          chunk.flatMap(v => [v.id, v.bible_id, v.book_id, v.chapter_number, v.verse_number, v.text]),
        );
        continue;
      }
      for (const verse of chunk) {
        upsertBibleTextVersePerRow(r, verse);
      }
    }
  });
  return { ...r.stats(), chunkSize: BIBLE_TEXT_CHUNK_VERSES };
}

/**
 * Candidate bounded chunked upsert for warm/mixed bible_texts chunks:
 * fetches existing rows by id and natural key once per 100-verse chunk,
 * skips unchanged matching rows, multi-row inserts brand-new non-colliding
 * rows, multi-row updates text-only changes on matching ids, and delegates
 * only actual id/natural-key remaps or duplicates to `upsertBibleTextVersePerRow`.
 */
function runBibleTextsBoundedChunkUpsert(db, verses) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    for (let i = 0; i < verses.length; i += BIBLE_TEXT_CHUNK_VERSES) {
      const chunk = verses.slice(i, i + BIBLE_TEXT_CHUNK_VERSES);
      const ids = new Set();
      const keys = new Set();
      let clean = true;
      for (const v of chunk) {
        if (!Number.isFinite(v.id) || v.id <= 0) {
          clean = false;
          break;
        }
        const key = `${v.bible_id}:${v.book_id}:${v.chapter_number}:${v.verse_number}`;
        if (ids.has(v.id) || keys.has(key)) {
          clean = false;
          break;
        }
        ids.add(v.id);
        keys.add(key);
      }
      if (!clean) {
        for (const v of chunk) upsertBibleTextVersePerRow(r, v);
        continue;
      }

      const byIdRows = r.all(
        `SELECT id, bible_id, book_id, chapter_number, verse_number, text
         FROM bible_texts WHERE id IN (${chunk.map(() => '?').join(', ')})`,
        chunk.map(v => v.id),
      );
      const byNaturalRows = r.all(
        `SELECT id, bible_id, book_id, chapter_number, verse_number, text
         FROM bible_texts
         WHERE (bible_id, book_id, chapter_number, verse_number) IN
           (VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')})`,
        chunk.flatMap(v => [v.bible_id, v.book_id, v.chapter_number, v.verse_number]),
      );

      const byIdMap = new Map(byIdRows.map(row => [Number(row.id), row]));
      const byNaturalMap = new Map(
        byNaturalRows.map(row => [
          `${row.bible_id}:${row.book_id}:${row.chapter_number}:${row.verse_number}`,
          row,
        ]),
      );

      const brandNew = [];
      const textOnlyUpdate = [];
      const complexRemap = [];

      for (const v of chunk) {
        const key = `${v.bible_id}:${v.book_id}:${v.chapter_number}:${v.verse_number}`;
        const existingById = byIdMap.get(v.id);
        const existingByNat = byNaturalMap.get(key);
        if (!existingById && !existingByNat) {
          brandNew.push(v);
        } else if (existingByNat && Number(existingByNat.id) === v.id) {
          if (existingByNat.text !== v.text) {
            textOnlyUpdate.push(v);
          }
        } else {
          complexRemap.push(v);
        }
      }

      if (brandNew.length > 0) {
        r.run(
          `INSERT INTO bible_texts (id, bible_id, book_id, chapter_number, verse_number, text)
           VALUES ${brandNew.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`,
          brandNew.flatMap(v => [v.id, v.bible_id, v.book_id, v.chapter_number, v.verse_number, v.text]),
        );
      }
      if (textOnlyUpdate.length > 0) {
        r.run(
          `INSERT INTO bible_texts (id, bible_id, book_id, chapter_number, verse_number, text)
           VALUES ${textOnlyUpdate.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}
           ON CONFLICT(id) DO UPDATE SET text = excluded.text`,
          textOnlyUpdate.flatMap(v => [
            v.id,
            v.bible_id,
            v.book_id,
            v.chapter_number,
            v.verse_number,
            v.text,
          ]),
        );
      }
      for (const v of complexRemap) {
        upsertBibleTextVersePerRow(r, v);
      }
    }
  });
  return { ...r.stats(), chunkSize: BIBLE_TEXT_CHUNK_VERSES };
}

// ---------------------------------------------------------------------------
// Workload C: Pericope book replacement
// ---------------------------------------------------------------------------

const PERICOPE_CHUNK_ROWS = 100;

function runPericopePerRow(db, pericopeSetId, bookId, verses) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    r.run(`DELETE FROM pericope_verses WHERE pericope_set_id = ? AND book_id = ?`, [
      pericopeSetId,
      bookId,
    ]);
    for (const v of verses) {
      r.run(
        `INSERT INTO pericope_verses
         (pericope_set_id, book_id, chapter_number, verse_number, section, pericope_number, pericope_title)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pericope_set_id, book_id, chapter_number, verse_number) DO UPDATE SET
           section = excluded.section,
           pericope_number = excluded.pericope_number,
           pericope_title = excluded.pericope_title`,
        [
          pericopeSetId,
          bookId,
          v.chapterNumber,
          v.verseNumber,
          v.section,
          v.pericopeNumber,
          v.pericopeTitle,
        ],
      );
    }
  });
  return { ...r.stats(), chunkSize: 1 };
}

function runPericopePrepared(db, pericopeSetId, bookId, verses) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    r.run(`DELETE FROM pericope_verses WHERE pericope_set_id = ? AND book_id = ?`, [
      pericopeSetId,
      bookId,
    ]);
    const stmt = r.prepare(
      `INSERT INTO pericope_verses
       (pericope_set_id, book_id, chapter_number, verse_number, section, pericope_number, pericope_title)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(pericope_set_id, book_id, chapter_number, verse_number) DO UPDATE SET
         section = excluded.section,
         pericope_number = excluded.pericope_number,
         pericope_title = excluded.pericope_title`,
    );
    for (const v of verses) {
      stmt.run([
        pericopeSetId,
        bookId,
        v.chapterNumber,
        v.verseNumber,
        v.section,
        v.pericopeNumber,
        v.pericopeTitle,
      ]);
    }
  });
  return { ...r.stats(), chunkSize: 1 };
}

function runPericopeHeadChunked(db, pericopeSetId, bookId, verses) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    r.run(`DELETE FROM pericope_verses WHERE pericope_set_id = ? AND book_id = ?`, [
      pericopeSetId,
      bookId,
    ]);
    for (let i = 0; i < verses.length; i += PERICOPE_CHUNK_ROWS) {
      const chunk = verses.slice(i, i + PERICOPE_CHUNK_ROWS);
      r.run(
        `INSERT INTO pericope_verses
         (pericope_set_id, book_id, chapter_number, verse_number, section, pericope_number, pericope_title)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}
         ON CONFLICT(pericope_set_id, book_id, chapter_number, verse_number) DO UPDATE SET
           section = excluded.section,
           pericope_number = excluded.pericope_number,
           pericope_title = excluded.pericope_title`,
        chunk.flatMap(v => [
          pericopeSetId,
          bookId,
          v.chapterNumber,
          v.verseNumber,
          v.section,
          v.pericopeNumber,
          v.pericopeTitle,
        ]),
      );
    }
  });
  return { ...r.stats(), chunkSize: PERICOPE_CHUNK_ROWS };
}

// ---------------------------------------------------------------------------
// Workload D: Chapter assignments (still per-row in HEAD)
// ---------------------------------------------------------------------------

/** 60 rows x 13 binds = 780 params <= 999 legacy SQLite limit. */
const CHAPTER_ASSIGNMENT_CHUNK_ROWS = 60;

const STAGE_ADVANCE_PENDING = `EXISTS (
  SELECT 1 FROM stage_advance_queue saq
  WHERE saq.chapter_assignment_id = chapter_assignments.id
    AND saq.sync_status = 'pending'
)`;
const PEER_CHECKER_AFTER_PULL = `CASE WHEN ${STAGE_ADVANCE_PENDING}
  THEN chapter_assignments.peer_checker_id ELSE excluded.peer_checker_id END`;
const STATUS_AFTER_PULL = `CASE WHEN ${STAGE_ADVANCE_PENDING}
  THEN chapter_assignments.status ELSE excluded.status END`;
const TOTAL_VERSES_AFTER_PULL =
  'MAX(chapter_assignments.total_verses, excluded.total_verses)';

const CHAPTER_ASSIGNMENT_PER_ROW_SQL = `INSERT INTO chapter_assignments
  (id, project_unit_id, bible_id, book_id, chapter_number,
   assigned_user_id, peer_checker_id, status, submitted_time, updated_at,
   total_verses, completed_verses, has_conflict)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    project_unit_id = excluded.project_unit_id,
    bible_id = excluded.bible_id,
    book_id = excluded.book_id,
    chapter_number = excluded.chapter_number,
    assigned_user_id = excluded.assigned_user_id,
    peer_checker_id = ${PEER_CHECKER_AFTER_PULL},
    status = ${STATUS_AFTER_PULL},
    submitted_time = excluded.submitted_time,
    updated_at = excluded.updated_at,
    total_verses = ${TOTAL_VERSES_AFTER_PULL},
    completed_verses = excluded.completed_verses,
    has_conflict = CASE
      WHEN ? = 1 THEN excluded.has_conflict
      ELSE chapter_assignments.has_conflict
    END
  WHERE project_unit_id IS NOT excluded.project_unit_id
    OR bible_id IS NOT excluded.bible_id
    OR book_id IS NOT excluded.book_id
    OR chapter_number IS NOT excluded.chapter_number
    OR assigned_user_id IS NOT excluded.assigned_user_id
    OR peer_checker_id IS NOT ${PEER_CHECKER_AFTER_PULL}
    OR status IS NOT ${STATUS_AFTER_PULL}
    OR submitted_time IS NOT excluded.submitted_time
    OR updated_at IS NOT excluded.updated_at
    OR total_verses IS NOT ${TOTAL_VERSES_AFTER_PULL}
    OR completed_verses IS NOT excluded.completed_verses
    OR (? = 1 AND has_conflict IS NOT excluded.has_conflict)`;

function assignmentBaseParams(a) {
  return [
    a.chapterAssignmentId,
    a.projectUnitId,
    a.bibleId,
    a.bookId,
    a.chapterNumber,
    a.assignedUserId ?? null,
    a.peerCheckerId ?? null,
    a.chapterStatus ?? 'not_started',
    a.submittedTime ?? null,
    a.updatedAt,
    a.totalVerses ?? 0,
    a.completedVerses ?? 0,
    a.hasConflict === true ? 1 : 0,
  ];
}

function runChapterAssignmentsHeadPerRow(db, assignments) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    for (const a of assignments) {
      const hasConflictKnown = typeof a.hasConflict === 'boolean' ? 1 : 0;
      r.run(CHAPTER_ASSIGNMENT_PER_ROW_SQL, [
        ...assignmentBaseParams(a),
        hasConflictKnown,
        hasConflictKnown,
      ]);
    }
  });
  return { ...r.stats(), chunkSize: 1 };
}

function runChapterAssignmentsPrepared(db, assignments) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    const stmt = r.prepare(CHAPTER_ASSIGNMENT_PER_ROW_SQL);
    for (const a of assignments) {
      const hasConflictKnown = typeof a.hasConflict === 'boolean' ? 1 : 0;
      stmt.run([...assignmentBaseParams(a), hasConflictKnown, hasConflictKnown]);
    }
  });
  return { ...r.stats(), chunkSize: 1 };
}

function buildChapterAssignmentMultiRowSql(rowCount, hasConflictKnown) {
  const placeholders = Array.from(
    { length: rowCount },
    () => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).join(', ');
  const conflictSet = hasConflictKnown
    ? 'excluded.has_conflict'
    : 'chapter_assignments.has_conflict';
  const conflictWhere = hasConflictKnown
    ? ' OR has_conflict IS NOT excluded.has_conflict'
    : '';
  return `INSERT INTO chapter_assignments
    (id, project_unit_id, bible_id, book_id, chapter_number,
     assigned_user_id, peer_checker_id, status, submitted_time, updated_at,
     total_verses, completed_verses, has_conflict)
    VALUES ${placeholders}
    ON CONFLICT(id) DO UPDATE SET
      project_unit_id = excluded.project_unit_id,
      bible_id = excluded.bible_id,
      book_id = excluded.book_id,
      chapter_number = excluded.chapter_number,
      assigned_user_id = excluded.assigned_user_id,
      peer_checker_id = ${PEER_CHECKER_AFTER_PULL},
      status = ${STATUS_AFTER_PULL},
      submitted_time = excluded.submitted_time,
      updated_at = excluded.updated_at,
      total_verses = ${TOTAL_VERSES_AFTER_PULL},
      completed_verses = excluded.completed_verses,
      has_conflict = ${conflictSet}
    WHERE project_unit_id IS NOT excluded.project_unit_id
      OR bible_id IS NOT excluded.bible_id
      OR book_id IS NOT excluded.book_id
      OR chapter_number IS NOT excluded.chapter_number
      OR assigned_user_id IS NOT excluded.assigned_user_id
      OR peer_checker_id IS NOT ${PEER_CHECKER_AFTER_PULL}
      OR status IS NOT ${STATUS_AFTER_PULL}
      OR submitted_time IS NOT excluded.submitted_time
      OR updated_at IS NOT excluded.updated_at
      OR total_verses IS NOT ${TOTAL_VERSES_AFTER_PULL}
      OR completed_verses IS NOT excluded.completed_verses${conflictWhere}`;
}

/**
 * Bounded multi-row upsert for chapter_assignments (60 rows x 13 binds = 780 <= 999).
 * When a chunk has unique ids, partitions by `hasConflictKnown` (at most 2 statements
 * per 60 rows). Falls back to consecutive-run order if a chunk contains duplicate ids.
 */
function runChapterAssignmentsMultiRow(db, assignments) {
  const r = createInstrumentedRunner(db);
  runInTransaction(db, () => {
    for (let i = 0; i < assignments.length; i += CHAPTER_ASSIGNMENT_CHUNK_ROWS) {
      const chunk = assignments.slice(i, i + CHAPTER_ASSIGNMENT_CHUNK_ROWS);
      const ids = chunk.map(a => a.chapterAssignmentId);
      const uniqueIds = new Set(ids).size === ids.length;
      if (uniqueIds) {
        const known = chunk.filter(a => typeof a.hasConflict === 'boolean');
        const unknown = chunk.filter(a => typeof a.hasConflict !== 'boolean');
        if (known.length > 0) {
          r.run(
            buildChapterAssignmentMultiRowSql(known.length, true),
            known.flatMap(assignmentBaseParams),
          );
        }
        if (unknown.length > 0) {
          r.run(
            buildChapterAssignmentMultiRowSql(unknown.length, false),
            unknown.flatMap(assignmentBaseParams),
          );
        }
        continue;
      }
      let j = 0;
      while (j < chunk.length) {
        const isKnown = typeof chunk[j].hasConflict === 'boolean';
        const run = [];
        while (
          j < chunk.length &&
          (typeof chunk[j].hasConflict === 'boolean') === isKnown
        ) {
          run.push(chunk[j]);
          j += 1;
        }
        r.run(
          buildChapterAssignmentMultiRowSql(run.length, isKnown),
          run.flatMap(assignmentBaseParams),
        );
      }
    }
  });
  return { ...r.stats(), chunkSize: CHAPTER_ASSIGNMENT_CHUNK_ROWS };
}

// ---------------------------------------------------------------------------
// State snapshots & equivalence verification
// ---------------------------------------------------------------------------

function dumpTables(db, tables) {
  const out = {};
  for (const table of tables) {
    out[table] = db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all();
  }
  return JSON.stringify(out);
}

function summarizeTimings(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const n = sorted.length;
  const percentile = p => {
    const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
    return sorted[idx];
  };
  const median =
    n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const mean = sorted.reduce((acc, v) => acc + v, 0) / n;
  const variance = sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / n;
  const q1 = percentile(25);
  const q3 = percentile(75);
  return {
    medianMs: Number(median.toFixed(3)),
    meanMs: Number(mean.toFixed(3)),
    stdDevMs: Number(Math.sqrt(variance).toFixed(3)),
    iqrMs: Number((q3 - q1).toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    p95Ms: Number(percentile(95).toFixed(3)),
    maxMs: Number(sorted[n - 1].toFixed(3)),
  };
}

function seedParentTables(db, config) {
  runInTransaction(db, () => {
    for (let u = 1; u <= 10; u += 1) {
      db.prepare(`INSERT INTO users (id, email) VALUES (?, ?)`).run(u, `u${u}@synthetic.local`);
    }
    db.prepare(`INSERT INTO languages (id, lang_name, script_direction) VALUES (1, 'Lang 1', 'ltr')`).run();
    for (let b = 1; b <= Math.min(config.masterBooks, 66); b += 1) {
      db.prepare(`INSERT INTO books (id, code, eng_display_name) VALUES (?, ?, ?)`).run(
        b,
        `B${String(b).padStart(2, '0')}`,
        `Book ${b}`,
      );
    }
    db.prepare(`INSERT INTO bibles (id, language_id, name, abbreviation) VALUES (1, 1, 'Bible 1', 'B1')`).run();
    db.prepare(`INSERT INTO bibles (id, language_id, name, abbreviation) VALUES (2, 1, 'Bible 2', 'B2')`).run();
    db.prepare(
      `INSERT INTO projects (id, name, source_language_id, target_language_id, updated_at)
       VALUES (1, 'Synthetic Project', 1, 1, '2026-11-01T00:00:00Z')`,
    ).run();
    for (let pu = 1; pu <= config.chapterAssignmentUnits; pu += 1) {
      db.prepare(`INSERT INTO project_units (id, project_id, name) VALUES (?, 1, ?)`).run(
        pu,
        `Unit ${pu}`,
      );
    }
    db.prepare(`INSERT INTO pericope_sets (id, name) VALUES (1, 'Set 1'), (2, 'Set 2')`).run();
  });
}

function prepareBaseDbFile(tmpDir, name, seedFn) {
  const basePath = path.join(tmpDir, `base-${name}.sqlite`);
  const db = new DatabaseSync(basePath);
  createSchema(db);
  if (seedFn) seedFn(db);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();
  return basePath;
}

function openClonedScratchDb(basePath, tmpDir, tag) {
  const runPath = path.join(tmpDir, `run-${tag}.sqlite`);
  copyFileSync(basePath, runPath);
  const db = new DatabaseSync(runPath);
  applyPragmas(db);
  return {
    db,
    cleanup() {
      db.close();
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          rmSync(`${runPath}${suffix}`, { force: true });
        } catch {
          // ignore scratch cleanup errors
        }
      }
    },
  };
}

function measureScenario({
  tmpDir,
  scenarioId,
  workload,
  description,
  rowsProcessed,
  tablesToVerify,
  basePath,
  variants,
  iterations,
  warmup,
  verifyOnly,
}) {
  let referenceDump = null;
  const variantResults = [];

  for (const variant of variants) {
    // 1. Equivalence verification run on identical base DB state
    const verifyHandle = openClonedScratchDb(basePath, tmpDir, `${scenarioId}-${variant.name}-verify`);
    let meta;
    let sqliteChanges;
    try {
      const beforeChanges = getTotalChanges(verifyHandle.db);
      meta = variant.run(verifyHandle.db);
      sqliteChanges = getTotalChanges(verifyHandle.db) - beforeChanges;
      const dump = dumpTables(verifyHandle.db, tablesToVerify);
      if (referenceDump === null) {
        referenceDump = dump;
      } else if (dump !== referenceDump) {
        throw new Error(
          `Row equivalence mismatch in ${scenarioId}: variant "${variant.name}" diverged from reference "${variants[0].name}"`,
        );
      }
      if (meta.maxBindsPerStatement > SQLITE_LEGACY_MAX_PARAMS) {
        throw new Error(
          `Parameter bound exceeded in ${scenarioId}/${variant.name}: ${meta.maxBindsPerStatement} > ${SQLITE_LEGACY_MAX_PARAMS}`,
        );
      }
    } finally {
      verifyHandle.cleanup();
    }

    // 2. Rollback equivalence verification (mid-batch failure) when supplied
    let rollbackVerified = false;
    if (variant.runFailing) {
      const rbHandle = openClonedScratchDb(basePath, tmpDir, `${scenarioId}-${variant.name}-rollback`);
      try {
        const beforeDump = dumpTables(rbHandle.db, tablesToVerify);
        let threw = false;
        try {
          variant.runFailing(rbHandle.db);
        } catch {
          threw = true;
        }
        if (!threw) {
          throw new Error(`Rollback check failed in ${scenarioId}/${variant.name}: expected error was not thrown`);
        }
        const afterDump = dumpTables(rbHandle.db, tablesToVerify);
        if (afterDump !== beforeDump) {
          throw new Error(
            `Rollback equivalence mismatch in ${scenarioId}/${variant.name}: partial writes remained after rollback`,
          );
        }
        rollbackVerified = true;
      } finally {
        rbHandle.cleanup();
      }
    }

    if (verifyOnly) {
      variantResults.push({
        variant: variant.name,
        rowsProcessed,
        statementCount: meta.statementCount,
        maxBindsPerStatement: meta.maxBindsPerStatement,
        chunkSize: meta.chunkSize,
        sqliteChanges,
        equivalenceVerified: true,
        rollbackVerified,
      });
      continue;
    }

    // 3. Timed runs (warmup + measured iterations, each on fresh identical DB state)
    for (let w = 0; w < warmup; w += 1) {
      const handle = openClonedScratchDb(basePath, tmpDir, `${scenarioId}-${variant.name}-w${w}`);
      try {
        variant.run(handle.db);
      } finally {
        handle.cleanup();
      }
    }

    const samplesMs = [];
    let maxHeapDeltaBytes = 0;
    let maxRssDeltaBytes = 0;

    for (let iter = 0; iter < iterations; iter += 1) {
      const handle = openClonedScratchDb(basePath, tmpDir, `${scenarioId}-${variant.name}-i${iter}`);
      try {
        const memBefore = process.memoryUsage();
        const t0 = process.hrtime.bigint();
        variant.run(handle.db);
        const t1 = process.hrtime.bigint();
        const memAfter = process.memoryUsage();
        samplesMs.push(Number(t1 - t0) / 1e6);
        maxHeapDeltaBytes = Math.max(maxHeapDeltaBytes, memAfter.heapUsed - memBefore.heapUsed);
        maxRssDeltaBytes = Math.max(maxRssDeltaBytes, memAfter.rss - memBefore.rss);
      } finally {
        handle.cleanup();
      }
    }

    variantResults.push({
      variant: variant.name,
      rowsProcessed,
      statementCount: meta.statementCount,
      maxBindsPerStatement: meta.maxBindsPerStatement,
      chunkSize: meta.chunkSize,
      sqliteChanges,
      ...summarizeTimings(samplesMs),
      maxHeapDeltaKB: Math.round(maxHeapDeltaBytes / 1024),
      maxRssDeltaKB: Math.round(maxRssDeltaBytes / 1024),
      equivalenceVerified: true,
      rollbackVerified,
    });
  }

  return {
    scenarioId,
    workload,
    description,
    variants: variantResults,
  };
}

export function runBenchmarkSuite(options = {}) {
  const config = { ...DEFAULT_CONFIG, ...options };
  if (!config.verifyOnly) {
    if (!Number.isInteger(config.iterations) || config.iterations < 1) {
      throw new Error(
        `Invalid iterations (${config.iterations}): expected integer >= 1`,
      );
    }
    if (!Number.isInteger(config.warmup) || config.warmup < 0) {
      throw new Error(`Invalid warmup (${config.warmup}): expected integer >= 0`);
    }
  }
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'fluent-762-sqlite-bench-'));

  try {
    const probeDb = new DatabaseSync(':memory:');
    const sqliteVersion = String(probeDb.prepare('SELECT sqlite_version() AS v').get().v);
    probeDb.close();

    const masterFixture = buildMasterDataFixture(config);
    const masterMutated = mutateMasterDataFixture(masterFixture, 0.1);
    const masterFailing = {
      ...masterFixture,
      bibles: masterFixture.bibles.map((b, i) =>
        i === Math.min(150, masterFixture.bibles.length - 1)
          ? { ...b, languageId: 999999 } // FK violation mid-batch
          : b,
      ),
    };

    const bibleVerses = buildBibleTextsFixture(config);
    const swapIdxA = 0;
    const swapIdxB = bibleVerses.length > 50 ? 50 : -1;
    const bibleVersesMixed = bibleVerses.map((v, i) => {
      if (swapIdxB !== -1 && i === swapIdxA) {
        // Colliding PK-swap remap pair (exercises parkBibleTextRow + recordings FK remap)
        return { ...v, id: bibleVerses[swapIdxB].id, text: `${v.text} [remapped-swap]` };
      }
      if (swapIdxB !== -1 && i === swapIdxB) {
        return { ...v, id: bibleVerses[swapIdxA].id, text: `${v.text} [remapped-swap]` };
      }
      if (i % 50 === 0) {
        // 2% server-id remap (30/1500 total including the colliding swap pair above)
        return { ...v, id: v.id + 500000, text: `${v.text} [remapped]` };
      }
      if (i % 20 === 1) {
        // 5% text-only edit with matching id (75/1500, disjoint from i % 50 === 0)
        return { ...v, text: `${v.text} [edited]` };
      }
      return v;
    });
    const bibleVersesFailing = bibleVerses.map((v, i) =>
      i === Math.min(205, bibleVerses.length - 1) ? { ...v, bible_id: 999999 } : v,
    );
    const bibleVersesMixedFailing = bibleVersesMixed.map((v, i) =>
      i === Math.min(205, bibleVersesMixed.length - 1) ? { ...v, bible_id: 999999 } : v,
    );

    const pericopeVerses = buildPericopeFixture(config);
    const pericopeFailing = pericopeVerses.map((v, i) =>
      i === Math.min(205, pericopeVerses.length - 1) ? { ...v, pericopeNumber: null } : v,
    );

    const assignments = buildChapterAssignmentsFixture(config);
    const assignmentsMutated = mutateChapterAssignmentsFixture(assignments, 0.1);
    const assignmentsFailing = assignments.map((a, i) =>
      i === Math.min(125, assignments.length - 1) ? { ...a, bookId: 999999 } : a,
    );
    const assignmentsMutatedFailing = assignmentsMutated.map((a, i) =>
      i === Math.min(125, assignmentsMutated.length - 1) ? { ...a, bookId: 999999 } : a,
    );

    // Prepare base DB files for each scenario
    const masterColdBase = prepareBaseDbFile(tmpDir, 'master-cold', null);
    const masterWarmBase = prepareBaseDbFile(tmpDir, 'master-warm', db => {
      runMasterDataPerRow(db, masterFixture);
    });

    const bibleColdBase = prepareBaseDbFile(tmpDir, 'bible-cold', db => {
      seedParentTables(db, config);
    });
    const bibleWarmBase = prepareBaseDbFile(tmpDir, 'bible-warm', db => {
      seedParentTables(db, config);
      runBibleTextsPerRow(db, bibleVerses);
      // Seed 60 recordings pointing at verses (including ones that will remap)
      runInTransaction(db, () => {
        const stmt = db.prepare(
          `INSERT INTO recordings
             (id, bible_text_id, recorded_by_user_id, project_unit_id, local_file_path, created_at, updated_at)
           VALUES (?, ?, 1, 1, ?, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
        );
        for (let i = 0; i < Math.min(60, bibleVerses.length); i += 1) {
          const targetIdx = (i * 25) % bibleVerses.length;
          stmt.run(`rec-${i + 1}`, bibleVerses[targetIdx].id, `/synthetic/rec-${i + 1}.m4a`);
        }
      });
    });

    const pericopeBase = prepareBaseDbFile(tmpDir, 'pericope-replace', db => {
      seedParentTables(db, config);
      // Seed existing rows for set 1 book 1 (to be replaced) and set 2 book 1 (must stay intact)
      runPericopeHeadChunked(db, 1, 1, pericopeVerses.slice(0, 500));
      runPericopeHeadChunked(db, 2, 1, pericopeVerses.slice(0, 120));
    });

    const caColdBase = prepareBaseDbFile(tmpDir, 'ca-cold', db => {
      seedParentTables(db, config);
    });
    const caWarmBase = prepareBaseDbFile(tmpDir, 'ca-warm', db => {
      seedParentTables(db, config);
      runChapterAssignmentsHeadPerRow(db, assignments);
      // Seed 30 pending stage_advance_queue rows to exercise the EXISTS guard
      runInTransaction(db, () => {
        const stmt = db.prepare(
          `INSERT INTO stage_advance_queue
             (id, chapter_assignment_id, user_id, from_status, to_status, peer_checker_id, created_at, sync_status)
           VALUES (?, ?, 1, 'draft', 'peer_check', 7, '2026-11-05T21:00:00Z', 'pending')`,
        );
        for (let i = 0; i < Math.min(30, assignments.length); i += 1) {
          stmt.run(i + 1, assignments[i * 10].chapterAssignmentId);
        }
      });
    });

    const masterRows =
      masterFixture.languages.length + masterFixture.books.length + masterFixture.bibles.length;

    const scenarios = [
      measureScenario({
        tmpDir,
        scenarioId: 'master-cold',
        workload: 'master_data',
        description: `Cold insert (${masterFixture.languages.length} languages, ${masterFixture.books.length} books, ${masterFixture.bibles.length} bibles)`,
        rowsProcessed: masterRows,
        tablesToVerify: ['languages', 'books', 'bibles'],
        basePath: masterColdBase,
        iterations: config.iterations,
        warmup: config.warmup,
        verifyOnly: Boolean(config.verifyOnly),
        variants: [
          {
            name: 'per-row-tx (pre-#934)',
            run: db => runMasterDataPerRow(db, masterFixture),
            runFailing: db => runMasterDataPerRow(db, masterFailing),
          },
          {
            name: 'prepared-tx',
            run: db => runMasterDataPrepared(db, masterFixture),
            runFailing: db => runMasterDataPrepared(db, masterFailing),
          },
          {
            name: 'head-chunked-tx (#934)',
            run: db => runMasterDataHeadChunked(db, masterFixture),
            runFailing: db => runMasterDataHeadChunked(db, masterFailing),
          },
          {
            name: 'multi-row-upsert-tx',
            run: db => runMasterDataMultiRowUpsert(db, masterFixture),
            runFailing: db => runMasterDataMultiRowUpsert(db, masterFailing),
          },
        ],
      }),
      measureScenario({
        tmpDir,
        scenarioId: 'master-warm-unchanged',
        workload: 'master_data',
        description: `Warm unchanged re-sync (${masterRows} rows, 0% changed)`,
        rowsProcessed: masterRows,
        tablesToVerify: ['languages', 'books', 'bibles'],
        basePath: masterWarmBase,
        iterations: config.iterations,
        warmup: config.warmup,
        verifyOnly: Boolean(config.verifyOnly),
        variants: [
          { name: 'per-row-tx (pre-#934)', run: db => runMasterDataPerRow(db, masterFixture) },
          { name: 'prepared-tx', run: db => runMasterDataPrepared(db, masterFixture) },
          { name: 'head-chunked-tx (#934)', run: db => runMasterDataHeadChunked(db, masterFixture) },
          { name: 'multi-row-upsert-tx', run: db => runMasterDataMultiRowUpsert(db, masterFixture) },
        ],
      }),
      measureScenario({
        tmpDir,
        scenarioId: 'master-warm-10pct-changed',
        workload: 'master_data',
        description: `Warm partial-change re-sync (${masterRows} rows, ~10% changed)`,
        rowsProcessed: masterRows,
        tablesToVerify: ['languages', 'books', 'bibles'],
        basePath: masterWarmBase,
        iterations: config.iterations,
        warmup: config.warmup,
        verifyOnly: Boolean(config.verifyOnly),
        variants: [
          { name: 'per-row-tx (pre-#934)', run: db => runMasterDataPerRow(db, masterMutated) },
          { name: 'prepared-tx', run: db => runMasterDataPrepared(db, masterMutated) },
          { name: 'head-chunked-tx (#934)', run: db => runMasterDataHeadChunked(db, masterMutated) },
          { name: 'multi-row-upsert-tx', run: db => runMasterDataMultiRowUpsert(db, masterMutated) },
        ],
      }),
      measureScenario({
        tmpDir,
        scenarioId: 'bible-texts-cold',
        workload: 'bible_texts',
        description: `Cold insert (${bibleVerses.length} verses across ${config.bibleTextChapters} chapters)`,
        rowsProcessed: bibleVerses.length,
        tablesToVerify: ['bible_texts', 'recordings'],
        basePath: bibleColdBase,
        iterations: config.iterations,
        warmup: config.warmup,
        verifyOnly: Boolean(config.verifyOnly),
        variants: [
          {
            name: 'per-row-tx (pre-#934)',
            run: db => runBibleTextsPerRow(db, bibleVerses),
            runFailing: db => runBibleTextsPerRow(db, bibleVersesFailing),
          },
          {
            name: 'prepared-tx',
            run: db => runBibleTextsPrepared(db, bibleVerses),
            runFailing: db => runBibleTextsPrepared(db, bibleVersesFailing),
          },
          {
            name: 'head-chunked-tx (#934)',
            run: db => runBibleTextsHeadChunked(db, bibleVerses),
            runFailing: db => runBibleTextsHeadChunked(db, bibleVersesFailing),
          },
          {
            name: 'bounded-chunk-upsert-tx',
            run: db => runBibleTextsBoundedChunkUpsert(db, bibleVerses),
            runFailing: db => runBibleTextsBoundedChunkUpsert(db, bibleVersesFailing),
          },
        ],
      }),
      measureScenario({
        tmpDir,
        scenarioId: 'bible-texts-warm-unchanged',
        workload: 'bible_texts',
        description: `Warm unchanged re-sync (${bibleVerses.length} verses, HEAD falls back to per-verse)`,
        rowsProcessed: bibleVerses.length,
        tablesToVerify: ['bible_texts', 'recordings'],
        basePath: bibleWarmBase,
        iterations: config.iterations,
        warmup: config.warmup,
        verifyOnly: Boolean(config.verifyOnly),
        variants: [
          { name: 'per-row-tx (pre-#934)', run: db => runBibleTextsPerRow(db, bibleVerses) },
          { name: 'prepared-tx', run: db => runBibleTextsPrepared(db, bibleVerses) },
          { name: 'head-chunked-tx (#934)', run: db => runBibleTextsHeadChunked(db, bibleVerses) },
          {
            name: 'bounded-chunk-upsert-tx',
            run: db => runBibleTextsBoundedChunkUpsert(db, bibleVerses),
          },
        ],
      }),
      measureScenario({
        tmpDir,
        scenarioId: 'bible-texts-warm-mixed-remap',
        workload: 'bible_texts',
        description: `Warm mixed reconcile (${bibleVerses.length} verses: 5% text edit, 2% server-id remap incl. colliding PK swap + recordings FK)`,
        rowsProcessed: bibleVerses.length,
        tablesToVerify: ['bible_texts', 'recordings'],
        basePath: bibleWarmBase,
        iterations: config.iterations,
        warmup: config.warmup,
        verifyOnly: Boolean(config.verifyOnly),
        variants: [
          {
            name: 'per-row-tx (pre-#934)',
            run: db => runBibleTextsPerRow(db, bibleVersesMixed),
            runFailing: db => runBibleTextsPerRow(db, bibleVersesMixedFailing),
          },
          {
            name: 'prepared-tx',
            run: db => runBibleTextsPrepared(db, bibleVersesMixed),
            runFailing: db => runBibleTextsPrepared(db, bibleVersesMixedFailing),
          },
          {
            name: 'head-chunked-tx (#934)',
            run: db => runBibleTextsHeadChunked(db, bibleVersesMixed),
            runFailing: db => runBibleTextsHeadChunked(db, bibleVersesMixedFailing),
          },
          {
            name: 'bounded-chunk-upsert-tx',
            run: db => runBibleTextsBoundedChunkUpsert(db, bibleVersesMixed),
            runFailing: db => runBibleTextsBoundedChunkUpsert(db, bibleVersesMixedFailing),
          },
        ],
      }),
      measureScenario({
        tmpDir,
        scenarioId: 'pericope-book-replace',
        workload: 'pericope_verses',
        description: `Book replacement (${pericopeVerses.length} verses, preserving other sets)`,
        rowsProcessed: pericopeVerses.length,
        tablesToVerify: ['pericope_verses'],
        basePath: pericopeBase,
        iterations: config.iterations,
        warmup: config.warmup,
        verifyOnly: Boolean(config.verifyOnly),
        variants: [
          {
            name: 'per-row-tx (pre-#934)',
            run: db => runPericopePerRow(db, 1, 1, pericopeVerses),
            runFailing: db => runPericopePerRow(db, 1, 1, pericopeFailing),
          },
          {
            name: 'prepared-tx',
            run: db => runPericopePrepared(db, 1, 1, pericopeVerses),
            runFailing: db => runPericopePrepared(db, 1, 1, pericopeFailing),
          },
          {
            name: 'head-chunked-tx (#934)',
            run: db => runPericopeHeadChunked(db, 1, 1, pericopeVerses),
            runFailing: db => runPericopeHeadChunked(db, 1, 1, pericopeFailing),
          },
        ],
      }),
      measureScenario({
        tmpDir,
        scenarioId: 'chapter-assignments-cold',
        workload: 'chapter_assignments',
        description: `Cold insert (${assignments.length} assignments, still per-row in HEAD)`,
        rowsProcessed: assignments.length,
        tablesToVerify: ['chapter_assignments'],
        basePath: caColdBase,
        iterations: config.iterations,
        warmup: config.warmup,
        verifyOnly: Boolean(config.verifyOnly),
        variants: [
          {
            name: 'head-per-row-tx (HEAD)',
            run: db => runChapterAssignmentsHeadPerRow(db, assignments),
            runFailing: db => runChapterAssignmentsHeadPerRow(db, assignmentsFailing),
          },
          {
            name: 'prepared-tx',
            run: db => runChapterAssignmentsPrepared(db, assignments),
            runFailing: db => runChapterAssignmentsPrepared(db, assignmentsFailing),
          },
          {
            name: 'multi-row-upsert-tx',
            run: db => runChapterAssignmentsMultiRow(db, assignments),
            runFailing: db => runChapterAssignmentsMultiRow(db, assignmentsFailing),
          },
        ],
      }),
      measureScenario({
        tmpDir,
        scenarioId: 'chapter-assignments-warm-unchanged',
        workload: 'chapter_assignments',
        description: `Warm unchanged re-sync (${assignments.length} assignments, 30 pending stage_advance_queue)`,
        rowsProcessed: assignments.length,
        tablesToVerify: ['chapter_assignments'],
        basePath: caWarmBase,
        iterations: config.iterations,
        warmup: config.warmup,
        verifyOnly: Boolean(config.verifyOnly),
        variants: [
          {
            name: 'head-per-row-tx (HEAD)',
            run: db => runChapterAssignmentsHeadPerRow(db, assignments),
          },
          {
            name: 'prepared-tx',
            run: db => runChapterAssignmentsPrepared(db, assignments),
          },
          {
            name: 'multi-row-upsert-tx',
            run: db => runChapterAssignmentsMultiRow(db, assignments),
          },
        ],
      }),
      measureScenario({
        tmpDir,
        scenarioId: 'chapter-assignments-warm-10pct-changed',
        workload: 'chapter_assignments',
        description: `Warm 10% changed re-sync (${assignments.length} assignments, stage_advance_queue guard active)`,
        rowsProcessed: assignments.length,
        tablesToVerify: ['chapter_assignments'],
        basePath: caWarmBase,
        iterations: config.iterations,
        warmup: config.warmup,
        verifyOnly: Boolean(config.verifyOnly),
        variants: [
          {
            name: 'head-per-row-tx (HEAD)',
            run: db => runChapterAssignmentsHeadPerRow(db, assignmentsMutated),
            runFailing: db => runChapterAssignmentsHeadPerRow(db, assignmentsMutatedFailing),
          },
          {
            name: 'prepared-tx',
            run: db => runChapterAssignmentsPrepared(db, assignmentsMutated),
            runFailing: db => runChapterAssignmentsPrepared(db, assignmentsMutatedFailing),
          },
          {
            name: 'multi-row-upsert-tx',
            run: db => runChapterAssignmentsMultiRow(db, assignmentsMutated),
            runFailing: db => runChapterAssignmentsMultiRow(db, assignmentsMutatedFailing),
          },
        ],
      }),
    ];

    return {
      environment: {
        nodeVersion: process.version,
        sqliteVersion,
        platform: process.platform,
        arch: process.arch,
        cpuModel: os.cpus()[0]?.model ?? 'unknown',
        cpuCount: os.cpus().length,
        iterations: config.iterations,
        warmup: config.warmup,
        sqliteLegacyMaxParams: SQLITE_LEGACY_MAX_PARAMS,
        pragmas: 'foreign_keys=ON, journal_mode=WAL, synchronous=NORMAL, busy_timeout=5000',
      },
      scenarios,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseIntegerArg(flag, rawValue, min) {
  if (rawValue === undefined || rawValue.trim() === '') {
    throw new Error(`Missing value for ${flag}: expected integer >= ${min}`);
  }
  const value = Number(rawValue);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`Invalid value for ${flag} (${rawValue}): expected integer >= ${min}`);
  }
  return value;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--verify-only') opts.verifyOnly = true;
    else if (arg === '--iterations') {
      opts.iterations = parseIntegerArg('--iterations', argv[i + 1], 1);
      i += 1;
    } else if (arg === '--warmup') {
      opts.warmup = parseIntegerArg('--warmup', argv[i + 1], 0);
      i += 1;
    }
  }
  return opts;
}

function formatTextReport(result) {
  const lines = [];
  const env = result.environment;
  lines.push('=== SQLite Hydration Write Benchmark (#762, Isolated Scratch Desktop SQLite) ===');
  lines.push(
    `Node ${env.nodeVersion} | SQLite ${env.sqliteVersion} | ${env.platform}/${env.arch} | ${env.cpuModel} (${env.cpuCount} cores)`,
  );
  lines.push(
    `Pragmas: ${env.pragmas} | Warmup: ${env.warmup} | Iterations: ${env.iterations} | Param cap: <= ${env.sqliteLegacyMaxParams}`,
  );
  lines.push(
    'NOTE: Desktop node:sqlite cannot measure Android op-sqlite JS/native bridge overhead or identify the Android runtime hot path.',
  );
  lines.push('');

  for (const s of result.scenarios) {
    lines.push(`--- ${s.scenarioId}: ${s.description} ---`);
    for (const v of s.variants) {
      const timing =
        v.medianMs !== undefined
          ? `median=${v.medianMs.toFixed(3)}ms iqr=${v.iqrMs.toFixed(3)}ms p95=${v.p95Ms.toFixed(3)}ms [min=${v.minMs.toFixed(3)}, max=${v.maxMs.toFixed(3)}]`
          : 'verify-only';
      const rb = v.rollbackVerified ? ' rollback=ok' : '';
      lines.push(
        `  ${v.variant.padEnd(26)} | ${timing} | stmts=${v.statementCount} maxBinds=${v.maxBindsPerStatement} chunk=${v.chunkSize} changes=${v.sqliteChanges}${rb}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const result = runBenchmarkSuite(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatTextReport(result)}\n`);
  }
}
