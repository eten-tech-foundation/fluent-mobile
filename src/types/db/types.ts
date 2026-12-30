export interface Bible {
  id: number;
  languageId: number;
  name: string;
  abbreviation: string;
}

export interface Book {
  id: number;
  code: string;
  eng_display_name: string;
}

export interface Project {
  id: number;
  name: string;
  sourceLanguageId?: number;
  source_language_id?: number;
  source_language_name?: string;
  targetLanguageId?: number;
  target_language_id?: number;
  target_language_name: string;
  isActive?: boolean;
  status?: string;
  updatedAt?: string;
  metadata?: Record<string, unknown>;
  pericopeSetId?: number | null;
}

export type ProjectSyncState = 'none' | 'synced' | 'unsynced';

export type ChapterSyncState = 'none' | 'synced' | 'deviceOnly';

export type ChapterOwnershipState = 'unassigned' | 'mine' | 'other';

export type WorkflowBadgeStage =
  | 'not_started'
  | 'draft'
  | 'peer_check'
  | 'community_review'
  | 'advanced_check'
  | 'complete';

/**
 * Verified My Work row access after query eligibility (#505).
 * `open_peer` = unassigned Peer Check for a non-drafter Project Translator.
 */
export type MyWorkListAccess = 'assigned' | 'open_peer' | 'observer';

export interface MyWorkChapter {
  id: number;
  displayLabel: string;
  bookName: string;
  chapterNumber: number;
  /** Raw `chapter_assignments.status` for My Work stage accordions (#505). */
  assignmentStatus: string;
  workflowStage: WorkflowBadgeStage | null;
  syncState: ChapterSyncState;
  ownershipState: ChapterOwnershipState;
  /** This user's stage change is still queued locally (#257). */
  hasPendingStageAdvance?: boolean;
  completedVerses: number;
  totalVerses: number;
  downloadedVerses: number;
  hasConflict: boolean;
  lastActivityAt?: string;
  lastActivityLabel?: string;
  projectName: string;
  /** The project unit's name, or the project's when it has none, as on Milestones. */
  milestoneName: string;
  targetLanguageName: string;
  /** `chapter_assignments.project_unit_id` for draft-download requests. */
  projectUnitId: number;
  /** `project_units.project_id` for grant + download scoping. */
  projectId: number;
  /** `chapter_assignments.bible_id` for draft-download requests. */
  bibleId: number;
  /** `chapter_assignments.book_id` for draft-download requests. */
  bookId: number;
  /** `books.code` for draft-download requests. */
  bookCode: string;
  assignedUserId: number | null;
  peerCheckerId: number | null;
  /**
   * Assigned → the passage; observer → guarded read-only destination.
   * Set only after verified eligibility (not status alone).
   */
  listAccess: MyWorkListAccess;
}

/**
 * One book in one milestone on Next Home, its chapters counted by whose turn
 * the current stage is.
 */
export interface HomeBookSummary {
  /**
   * `${projectUnitId}:${bookId}`; a book in two milestones is two cards. A
   * milestone with no chapters yet is one card, `${projectUnitId}:empty`.
   */
  key: string;
  /** Null for a milestone with no chapters yet; it's named for the milestone. */
  bookId: number | null;
  bookName: string;
  projectId: number;
  projectUnitId: number;
  projectName: string;
  milestoneName: string;
  targetLanguageName: string;
  /** The book's lowest chapter in this milestone; where its book page opens. */
  firstChapterId: number | null;
  /** Not started, draft or peer check, and the stage is mine. */
  mine: number;
  /** Someone else's stage, an unassigned peer check, or any stage past it. */
  withOthers: number;
  /** Not started or draft with nobody assigned. */
  open: number;
  complete: number;
  totalChapters: number;
  /** With a take on this phone, or submitted for peer check or further along. */
  recordedChapters: number;
  /** Past peer check. */
  checkedChapters: number;
  /** My selected takes in this book still to upload, as Legacy Milestones counts. */
  pendingUploads: number;
}

export interface ProjectChapter {
  id: number;
  displayLabel: string;
  bookName: string;
  chapterNumber: number;
  workflowStage: WorkflowBadgeStage | null;
  syncState: ChapterSyncState;
  ownershipState: ChapterOwnershipState;
  completedVerses: number;
  totalVerses: number;
  downloadedVerses: number;
  hasConflict: boolean;
  lastActivityAt?: string;
  lastActivityLabel?: string;
}

export interface ProjectChapterRow {
  id: number;
  book_id: number;
  chapter_number: number;
  status: string;
  book_name: string;
  updated_at?: string | null;
  submitted_time?: string | null;
  last_recording_activity?: string | null;
  recording_count: number;
  pending_count: number;
  total_verses: number;
  completed_verses: number;
  downloaded_verses: number;
  assigned_user_id?: number | null;
  peer_checker_id?: number | null;
  has_conflict: number;
}

export interface MyWorkChapterRow {
  id: number;
  book_id: number;
  chapter_number: number;
  status: string;
  book_name: string;
  book_code: string;
  project_name: string;
  milestone_name: string;
  target_language_name: string;
  project_unit_id: number;
  project_id: number;
  bible_id: number;
  updated_at?: string | null;
  submitted_time?: string | null;
  recording_count: number;
  pending_count: number;
  has_pending_stage_advance?: number;
  last_recording_activity?: string | null;
  total_verses: number;
  completed_verses: number;
  downloaded_verses: number;
  assigned_user_id?: number | null;
  peer_checker_id?: number | null;
  has_conflict: number;
}

export interface ProjectSummary extends Project {
  chapterCount: number;
  syncState: ProjectSyncState;
  connectivityProfile: ConnectivityProfile | null;
}

/** Home Milestones tab row — one `project_units` row plus parent project context. */
export interface MilestoneSummary {
  id: number;
  name: string;
  projectId: number;
  projectName: string;
  targetLanguageName: string;
  milestoneCount: number;
  syncState: ProjectSyncState;
}

/** Raw SQLite row shape for getProjectsWithSummary (snake_case columns). */
export interface ProjectSummaryRow {
  id: number;
  name: string;
  source_language_id: number;
  target_language_id: number;
  is_active: number;
  status: string;
  updated_at: string;
  metadata: string | null;
  source_language_name?: string;
  target_language_name: string;
  chapter_count: number;
  recording_count: number;
  pending_count: number;
}

export interface ChapterAssignment {
  chapterAssignmentId: number;
  projectUnitId: number;
  projectId: number;
  bibleId: number;
  bookId: number;
  chapterNumber: number;
  assignedUserId?: number;
  peerCheckerId?: number;
  chapterStatus?: string;
  submittedTime?: string;
  updatedAt?: string;
  totalVerses?: number;
  completedVerses?: number;
  /**
   * Unresolved audio-take conflict rollup. `undefined` means the API payload
   * omitted the field — preserve the existing SQLite value on upsert.
   */
  hasConflict?: boolean;
  /**
   * First account that lost the claim race, from the API (#1094). `undefined`
   * means the payload omitted it (keep the stored value); `null` clears it.
   */
  claimConflictUserId?: number | null;
}

export interface Verse {
  /** Server bible-text id (same as API `verses[].id` / upload `bibleTextId`). */
  id: number;
  bible_id: number;
  book_id: number;
  chapter_number: number;
  verse_number: number;
  text: string;
}

export interface BibleText {
  bibleId: number;
  bookId: number;
  chapterNumber: number;
  verses: Verse[];
}

export interface ChapterAssignmentData {
  id: number;
  projectUnitId: number;
  /** Owning Fluent project — used for Prepare Offline / Resources inventory (#192). */
  projectId: number | null;
  bibleId: number;
  bookId: number;
  chapterNumber: number;
  assignedUserId?: number;
  peerCheckerId?: number;
  status: string;
  submittedTime?: string | null;
  updatedAt?: string;
  bookCode?: string;
  bookName?: string;
  bibleName?: string;
  bibleAbbreviation?: string;
  /** Project source language ISO-639-3 (Aquifer / source-audio query). */
  sourceLanguageCode?: string;
  hasConflict: boolean;
  /** Verses the assignment says the chapter contains; 0 when unknown. */
  totalVerses: number;
}

export interface ChapterAssignmentRow {
  id: number;
  project_unit_id: number;
  project_id: number | null;
  bible_id: number;
  book_id: number;
  chapter_number: number;
  assigned_user_id?: number;
  peer_checker_id?: number;
  status: string;
  submitted_time?: string | null;
  updated_at?: string;
  book_code?: string;
  book_name?: string;
  bible_name?: string;
  bible_abbreviation?: string;
  source_language_code?: string;
  has_conflict?: number;
  total_verses?: number | null;
}

export interface ChapterListItem {
  id: number;
  chapter_number: number;
  status: string;
  book_name: string;
  assigned_user_id?: number;
}

export interface ChapterRow {
  bible_id: number;
  book_id: number;
  chapter_number: number;
}

export interface CountRow {
  count: number;
}

export interface Language {
  id: number;
  langName: string;
  langNameLocalized?: string;
  langCode?: string;
  scriptDirection?: string;
}
export interface User {
  id: number;
  username?: string;
  email: string;
  firstName?: string;
  lastName?: string;
}

export interface UserRow {
  id: number;
  username?: string | null;
  email: string;
  first_name?: string | null;
  last_name?: string | null;
}

export interface VerseData {
  bibleId: number;
  bookId: number;
  chapterNumber: number;
  verseNumber: number;
  text: string;
}

export interface VerseRow {
  bible_id: number;
  book_id: number;
  chapter_number: number;
  verse_number: number;
  text: string;
}

/**
 * Local recording upload lifecycle (`recordings.sync_status`).
 *
 * `held` keeps a take on the device when the account that recorded it is no
 * longer a member of the take's project (#855). Held rows are not uploaded and
 * are never marked failed; the next upload pass returns them to `pending` once
 * membership is restored.
 */
export type RecordingSyncStatus =
  | 'pending'
  | 'uploading'
  | 'uploaded'
  | 'failed'
  | 'conflicted'
  | 'held';

export type RecordingGranularity = 'verse' | 'pericope';

export interface Recording {
  id: string;
  bibleTextId: number;
  /** Active-user id at capture time (#105); null for pre-attribution rows. */
  recordedByUserId?: number | null;
  /** Project unit at capture time (#613); null for pre-migration / ambiguous rows. */
  projectUnitId?: number | null;
  localFilePath: string;
  blobKey?: string | null;
  durationMs?: number | null;
  fileSizeBytes?: number | null;
  takeNumber: number;
  isSelected: boolean;
  isCanonical: boolean;
  syncStatus: RecordingSyncStatus;
  versionToken?: number | null;
  uploadError?: string | null;
  createdAt: string;
  updatedAt: string;
  /** Capture granularity (#410). Defaults to verse for pre-migration rows. */
  granularity: RecordingGranularity;
  startChapter: number;
  startVerse: number;
  endChapter: number;
  endVerse: number;
}

export interface RecordingRow {
  id: string;
  bible_text_id: number;
  recorded_by_user_id: number | null;
  project_unit_id: number | null;
  local_file_path: string;
  blob_key: string | null;
  duration_ms: number | null;
  file_size_bytes: number | null;
  take_number: number;
  is_selected: number;
  is_canonical: number;
  sync_status: RecordingSyncStatus;
  version_token: number | null;
  /** Server take id from the PUT response (fluent-api#465 / #716). */
  server_take_id?: number | null;
  upload_error: string | null;
  created_at: string;
  updated_at: string;
  granularity: RecordingGranularity;
  start_chapter: number;
  start_verse: number;
  end_chapter: number;
  end_verse: number;
}

export type RecordingWithOwner = Recording & {
  ownerDisplayName: string;
};

/**
 * Latest non-uploaded recording row for the upload worker (#100).
 * `projectUnitId` prefers the capture-time column (#613); falls back to a
 * unique chapter_assignments match when the column is null.
 */
export interface PendingRecording {
  id: string;
  bibleTextId: number;
  localFilePath: string;
  durationMs: number | null;
  bookId: number;
  chapterNumber: number;
  /** Null when capture unit is unknown and no unique assignment maps the chapter. */
  projectUnitId: number | null;
  /** Capture-time owner; upload prefers this account's token (#105). */
  recordedByUserId: number | null;
  /** `verse` (default) or `pericope` — drives range upload (#584). */
  granularity: 'verse' | 'pericope';
  startChapter: number | null;
  startVerse: number | null;
  endChapter: number | null;
  endVerse: number | null;
  /** Canonical or selected takes activate on the server; other takes do not (#716). */
  isCanonical: boolean;
  isSelected: boolean;
  /** Incremented atomically when selection/canonical intent changes. */
  uploadIntentVersion?: number;
  /**
   * The chapter has left Draft under another owner and this take may not have
   * had the turn (it was recorded with a pending claim, or before the mark
   * existed). It uploads with `activate=false` so it cannot replace the
   * primary (#1094, S6).
   */
  holdPrimary?: boolean;
  /**
   * Last upload error. On a pending take it is only ever the released-from-hold
   * marker (#855), which lets a still-denied upload return to `held`.
   */
  uploadError?: string | null;
}

/** A take deleted on device whose server copy is still to be removed (#716). */
export interface PendingRecordingDeletion {
  /** Local recording id of the deleted take. */
  id: string;
  projectUnitId: number;
  bibleTextId: number;
  serverTakeId: number;
  recordedByUserId: number | null;
}

export const CHAPTER_ASSIGNMENT_STATUS = {
  not_started: 'Not Started',
  draft: 'Draft',
  peer_check: 'Peer Check',
  community_review: 'Community Review',
  linguist_check: 'Linguist Check',
  theological_check: 'Theological Check',
  consultant_check: 'Consultant Check',
  complete: 'Complete',
} as const;

export type ConnectivityProfile =
  | 'usually_connected'
  | 'sometimes_connected'
  | 'rarely_connected';

export interface PericopeSet {
  id: number;
  name: string;
  description?: string | null;
}

export interface PericopeVerse {
  pericopeSetId: number | null;
  bookId: number;
  chapterNumber: number;
  verseNumber: number;
  section?: number | null;
  pericopeNumber: string;
  pericopeTitle?: string | null;
}

export interface PericopeVerseRow {
  id: number;
  pericope_set_id: number | null;
  book_id: number;
  chapter_number: number;
  verse_number: number;
  section: number | null;
  pericope_number: string;
  pericope_title: string | null;
}

/** Identity of the accepted bytes, independent of later selection intent. */
export type AcceptedRecordingScope = Pick<
  PendingRecording,
  'bibleTextId' | 'projectUnitId' | 'localFilePath' | 'recordedByUserId'
>;
