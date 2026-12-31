import {
  ApiBible,
  ApiBookMeta,
  ApiLanguage,
  ApiUser,
  ApiPericopeSet,
  BibleTextsResponse,
  ChapterAssignmentsResponse,
  ForgotPasswordResponse,
  PericopeSetsResponse,
  SignInResponse,
  SignOutResponse,
  UserChapterAssignmentsResponse,
  UserProjectsResponse,
  UserMilestonesResponse,
  unwrapApiListResponse,
} from '../types/api/responses';
import type {
  ApiSourceAudioResponse,
  ApiSourceAudioManifestResponse,
  GetChapterSourceAudioParams,
  GetSourceAudioManifestParams,
} from '../types/api/sourceAudio';
import type {
  ApiTranslationNotesResponse,
  ApiTranslationImagesResponse,
  ApiTranslationQuestionsResponse,
  ApiPrepareOfflineManifestResponse,
} from '../types/api/translationResources';
import type {
  UploadVerseAudioParams,
  VerseAudioListResponse,
  VerseAudioResponse,
} from '../types/api/verseAudio';
import type {
  GetTranslatedVersesParams,
  TranslatedVerseResponse,
} from '../types/api/translatedVerse';
import {
  normalizeClaimResponse,
  type ClaimChapterAssignmentResponse,
  type NormalizedClaimChapterAssignmentResponse,
} from '../types/api/chapterClaim';
import type { ApiChapterAssignment } from '../types/api/types';
import type { SubmitChapterAssignmentResponse } from '../types/api/submitChapterAssignment';
import type {
  PutUserSettingsBody,
  UserSettingsResponse,
} from '../types/api/userSettings';
import { checkServerReachable } from './connectivity';
import type {
  ApiPericopeSetPayload,
  GetPericopeSetOptions,
} from '../types/api/pericopeSets';
import {
  authedConditionalGet,
  authedMultipartRequest,
  authedRequest,
  publicRequest,
  publicRequestWithResponse,
  type ConditionalGetResult,
} from './httpClient';
import { resolveSessionToken } from './sessionToken';
import { createApiError } from './apiError';
import {
  parseVerseAudioListResponse,
  parseVerseAudioResponse,
  versionTokenFromVerseAudioBody,
} from './verseAudioContract';
import { parseTranslatedVersesResponse } from './translatedVerseContract';
import {
  buildVerseAudioFormData,
  verseAudioRangeUploadPath,
  verseAudioTakeDeletePath,
  verseAudioUploadPath,
} from './verseAudioFormData';

export type GetChapterVerseAudioParams = {
  projectUnitId: number;
  bibleId: number;
  bookId: number;
  chapterNumber: number;
};

function chapterVerseAudioPath(params: GetChapterVerseAudioParams): string {
  const query = new URLSearchParams({
    projectUnitId: String(params.projectUnitId),
    bibleId: String(params.bibleId),
    bookId: String(params.bookId),
    chapterNumber: String(params.chapterNumber),
  });
  return `/verse-audio?${query.toString()}`;
}

function translatedVersesPath(params: GetTranslatedVersesParams): string {
  const query = new URLSearchParams({
    projectUnitId: String(params.projectUnitId),
    bookId: String(params.bookId),
    chapterNumber: String(params.chapterNumber),
  });
  return `/translated-verses?${query.toString()}`;
}

function translationResourcesVersePath(
  projectId: number,
  kind: 'notes' | 'questions' | 'images',
  bookCode: string,
  chapter: number,
  verse: number,
  languageCode: string,
): string {
  const params = new URLSearchParams({ languageCode });
  return `/projects/${projectId}/translation-resources/${kind}/${encodeURIComponent(
    bookCode,
  )}/${chapter}/${verse}?${params.toString()}`;
}

function prepareOfflineManifestPath(
  projectId: number,
  params: {
    languageCode: string;
    bookCode: string;
    startChapter: number;
    endChapter: number;
    includeContent?: boolean;
  },
): string {
  const query = new URLSearchParams({
    languageCode: params.languageCode,
    bookCode: params.bookCode,
    startChapter: String(params.startChapter),
    endChapter: String(params.endChapter),
  });
  if (params.includeContent) {
    query.set('includeContent', 'true');
  }
  return `/projects/${projectId}/translation-resources/manifest?${query.toString()}`;
}

function chapterSourceAudioPath(params: GetChapterSourceAudioParams): string {
  const query = new URLSearchParams({
    languageCode: params.languageCode,
    bibleId: String(params.bibleId),
  });
  if (params.verse !== undefined) {
    query.set('verse', String(params.verse));
  }
  return `/projects/${params.projectId}/source-audio/${encodeURIComponent(
    params.bookCode,
  )}/${params.chapter}?${query.toString()}`;
}

function withUpdatedAfter(path: string, updatedAfter?: string): string {
  if (!updatedAfter) return path;
  const params = new URLSearchParams({ updatedAfter });
  return `${path}?${params.toString()}`;
}

/**
 * `mobileV2` names the first build that handles the verse-audio upload rule
 * (fluent-api#552). The API reads `mobile` as an older build: it keeps the old upload
 * contract for it and never applies the new rule.
 */
const CLIENT_TYPE_HEADER = { 'x-client-type': 'mobileV2' };

const MOBILE_HEADERS = {
  ...CLIENT_TYPE_HEADER,
  'User-Agent': 'fluent-mobile',
};

async function signInRequest(
  email: string,
  password: string,
): Promise<SignInResponse> {
  const { data, response } = await publicRequestWithResponse<
    Omit<SignInResponse, 'token'> & { token?: string }
  >('/api/auth/sign-in/email', {
    method: 'POST',
    headers: MOBILE_HEADERS,
    body: JSON.stringify({ email, password }),
  });

  const token = resolveSessionToken(
    response.headers.get('set-auth-token'),
    data.token,
  );

  if (!token) {
    throw createApiError(
      500,
      'Sign-in succeeded but no session token was returned',
    );
  }

  return { ...data, token };
}

async function uploadVerseAudioRequest(
  params: UploadVerseAudioParams,
  token?: string,
  request?: { signal?: AbortSignal },
): Promise<VerseAudioResponse> {
  const formData = await buildVerseAudioFormData(params);
  const path =
    params.granularity === 'pericope'
      ? verseAudioRangeUploadPath(params.projectUnitId)
      : verseAudioUploadPath(params.projectUnitId, params.bibleTextId);
  const raw = await authedMultipartRequest<unknown>(
    path,
    formData,
    {
      method: 'PUT',
      headers: CLIENT_TYPE_HEADER,
      ...(request?.signal ? { signal: request.signal } : {}),
    },
    token,
  );
  return parseVerseAudioResponse(raw);
}

/**
 * The server assigns the chapter to the **bearer's** session user, so the
 * token must belong to the account that queued the claim. Callers that drain
 * another account's queue (multi-account sync) pass that account's captured
 * token; `undefined` falls back to the active session (#886).
 */
async function claimChapterAssignmentRequest(
  chapterAssignmentId: number,
  token?: string,
): Promise<NormalizedClaimChapterAssignmentResponse> {
  const api = await authedRequest<ClaimChapterAssignmentResponse>(
    `/chapter-assignments/${chapterAssignmentId}/claim`,
    { method: 'POST' },
    token,
  );

  return normalizeClaimResponse(api);
}

/** Wire shape for GET /chapter-assignments/:id (fluent-api returns `id`). */
type ChapterAssignmentByIdWire = Omit<
  ApiChapterAssignment,
  'chapterAssignmentId'
> & {
  id?: number;
  chapterAssignmentId?: number;
};

async function getChapterAssignmentRequest(
  chapterAssignmentId: number,
  token?: string,
): Promise<ApiChapterAssignment> {
  const api = await authedRequest<ChapterAssignmentByIdWire>(
    `/chapter-assignments/${chapterAssignmentId}`,
    undefined,
    token,
  );
  const { id: wireId, ...rest } = api;
  const resolvedId = api.chapterAssignmentId ?? wireId;
  if (resolvedId === undefined) {
    throw new Error('Chapter assignment response missing id');
  }
  return {
    ...rest,
    chapterAssignmentId: resolvedId,
  };
}

function sourceAudioManifestPath(
  projectId: number,
  params: {
    languageCode: string;
    bibleId: number;
    bookCode: string;
    startChapter: number;
    endChapter: number;
  },
): string {
  const query = new URLSearchParams({
    languageCode: params.languageCode,
    bibleId: String(params.bibleId),
    bookCode: params.bookCode,
    startChapter: String(params.startChapter),
    endChapter: String(params.endChapter),
  });
  return `/projects/${projectId}/source-audio/manifest?${query.toString()}`;
}

export const FluentAPI = {
  checkServerReachable,

  signIn: (email: string, password: string): Promise<SignInResponse> =>
    signInRequest(email, password),

  forgotPassword: (email: string): Promise<ForgotPasswordResponse> =>
    publicRequest<ForgotPasswordResponse>('/api/auth/forget-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
      headers: MOBILE_HEADERS,
    }),

  signOut: (): Promise<SignOutResponse> =>
    authedRequest<SignOutResponse>('/api/auth/sign-out', {
      method: 'POST',
      headers: MOBILE_HEADERS,
    }),

  getLanguages: (
    updatedAfter?: string,
    token?: string,
  ): Promise<ApiLanguage[]> =>
    authedRequest<ApiLanguage[]>(
      withUpdatedAfter('/languages', updatedAfter),
      undefined,
      token,
    ),

  /** Authenticated raw-row GET /languages/{id} — scoped FK seed (#679). */
  getLanguage: (id: number, token?: string): Promise<ApiLanguage> =>
    authedRequest<ApiLanguage>(`/languages/${id}`, undefined, token),

  getBooks: (updatedAfter?: string, token?: string): Promise<ApiBookMeta[]> =>
    authedRequest<ApiBookMeta[]>(
      withUpdatedAfter('/books', updatedAfter),
      undefined,
      token,
    ),

  /** Authenticated raw-row GET /books/{id} — scoped FK seed (#679). */
  getBook: (id: number, token?: string): Promise<ApiBookMeta> =>
    authedRequest<ApiBookMeta>(`/books/${id}`, undefined, token),

  getBibles: (updatedAfter?: string, token?: string): Promise<ApiBible[]> =>
    authedRequest<ApiBible[]>(
      withUpdatedAfter('/bibles', updatedAfter),
      undefined,
      token,
    ),

  /** Authenticated raw-row GET /bibles/{id} — scoped FK seed (#679). */
  getBible: (id: number, token?: string): Promise<ApiBible> =>
    authedRequest<ApiBible>(`/bibles/${id}`, undefined, token),

  getUserByEmail: (email: string, token?: string): Promise<ApiUser> =>
    authedRequest<ApiUser>(
      `/users/email/${encodeURIComponent(email)}`,
      undefined,
      token,
    ),

  getUserProjects: (
    _userId: number,
    token?: string,
  ): Promise<UserProjectsResponse> =>
    authedRequest<UserProjectsResponse>('/self/projects', undefined, token),

  getUserMilestones: (
    _userId: number,
    token?: string,
  ): Promise<UserMilestonesResponse> =>
    authedRequest<UserMilestonesResponse>('/self/milestones', undefined, token),

  /**
   * Account settings (#754 / fluent-api#434). Pass an explicit bearer for the
   * target account — do not rely on mutating the global auth token mid-sync.
   * Responses may include top-level `settingsCapabilities` (not stored keys).
   */
  getSelfSettings: (token?: string): Promise<UserSettingsResponse> =>
    authedRequest<UserSettingsResponse>('/self/settings', undefined, token),

  /**
   * Partial settings update. Absent keys are untouched server-side when
   * `settingsCapabilities.partialMerge` is true; explicit `displayMode: null`
   * deletes only that key. Mobile must GET capabilities before calling this
   * for displayMode-only writes.
   */
  putSelfSettings: (
    body: PutUserSettingsBody,
    token?: string,
  ): Promise<UserSettingsResponse> =>
    authedRequest<UserSettingsResponse>(
      '/self/settings',
      {
        method: 'PUT',
        body: JSON.stringify(body),
      },
      token,
    ),

  getChapterAssignments: (
    _userId: number,
    updatedAfter?: string,
    excludeProjectIds?: number[],
    token?: string,
  ): Promise<ChapterAssignmentsResponse> => {
    const params = new URLSearchParams();
    if (updatedAfter) params.append('updatedAfter', updatedAfter);
    if (excludeProjectIds?.length) {
      params.append('excludeProjectIds', excludeProjectIds.join(','));
    }
    const query = params.toString();
    return authedRequest<ChapterAssignmentsResponse>(
      `/self/chapter-assignments/all${query ? `?${query}` : ''}`,
      undefined,
      token,
    );
  },

  /** Role-filtered assignments — matches web My Work / My History. */
  getUserChapterAssignments: (
    _userId: number,
    token?: string,
  ): Promise<UserChapterAssignmentsResponse> =>
    authedRequest<UserChapterAssignmentsResponse>(
      '/self/chapter-assignments',
      undefined,
      token,
    ),

  /**
   * Translator READ of one assignment. Drain compares this status before PATCH
   * (#257). Complete confirmation (#806) also uses this path and normalizes
   * fluent-api's wire `id` to `chapterAssignmentId`.
   */
  getChapterAssignment: (
    chapterAssignmentId: number,
    token?: string,
  ): Promise<ApiChapterAssignment> =>
    getChapterAssignmentRequest(chapterAssignmentId, token),

  /**
   * Advance a chapter assignment one step. Body stays empty.
   * Callers that already hold a per-user session pass `token` (#257).
   */
  submitChapterAssignment: (
    chapterAssignmentId: number,
    token?: string,
  ): Promise<SubmitChapterAssignmentResponse> =>
    authedRequest<SubmitChapterAssignmentResponse>(
      `/chapter-assignments/${chapterAssignmentId}/submit`,
      { method: 'PATCH' },
      token,
    ),

  getBibleTexts: (
    bibleId: number,
    chapters: Array<{ bookId: number; chapterNumber: number }>,
    updatedAfter?: string,
  ): Promise<BibleTextsResponse> =>
    publicRequest<BibleTextsResponse>(`/bibles/${bibleId}/bulk-texts`, {
      method: 'POST',
      body: JSON.stringify({ chapters, ...(updatedAfter && { updatedAfter }) }),
    }),

  /**
   * Upload or replace one verse recording (Azure Blob via Fluent API).
   * Contract: docs/guides/recordings-sync-contract.md (#102 / fluent-api #224).
   * Worker orchestration lives in #100 (`recordingSync.ts`).
   */
  uploadVerseAudio: (
    params: UploadVerseAudioParams,
    token?: string,
    request?: { signal?: AbortSignal },
  ): Promise<VerseAudioResponse> =>
    uploadVerseAudioRequest(params, token, request),

  /**
   * One unit with its takes, active take and version token.
   * `GET /verse-audio/{projectUnitId}/{bibleTextId}`; 404 when the unit has
   * no recording. Range uploads are keyed by their start `bibleTextId`.
   */
  getVerseAudioUnit: async (
    params: { projectUnitId: number; bibleTextId: number },
    token?: string,
    request?: { signal?: AbortSignal },
  ): Promise<VerseAudioResponse> => {
    const raw = await authedRequest<unknown>(
      verseAudioUploadPath(params.projectUnitId, params.bibleTextId),
      request?.signal ? { signal: request.signal } : undefined,
      token,
    );
    return parseVerseAudioResponse(raw);
  },

  /**
   * Delete one take by id (fluent-api#465 / #716).
   * `DELETE /verse-audio/{projectUnitId}/{bibleTextId}/takes/{takeId}`.
   */
  deleteVerseAudioTake: (
    params: {
      projectUnitId: number;
      bibleTextId: number;
      takeId: number;
    },
    token?: string,
    request?: { signal?: AbortSignal },
  ): Promise<{ versionToken: number | null }> =>
    authedRequest<unknown>(
      verseAudioTakeDeletePath(
        params.projectUnitId,
        params.bibleTextId,
        params.takeId,
      ),
      {
        method: 'DELETE',
        ...(request?.signal ? { signal: request.signal } : {}),
      },
      token,
    ).then(versionTokenFromVerseAudioBody),

  /**
   * Chapter draft audio listing (#508 / #704).
   * `GET /verse-audio?projectUnitId&bibleId&bookId&chapterNumber`.
   * Callers must resolve playback via exact `take.id === activeTakeId`
   * (see `resolveActiveTakeDownload`) — never the top-level downloadUrl.
   */
  getChapterVerseAudio: async (
    params: GetChapterVerseAudioParams,
    token?: string,
    request?: { signal?: AbortSignal },
  ): Promise<VerseAudioListResponse> => {
    const raw = await authedRequest<unknown>(
      chapterVerseAudioPath(params),
      request?.signal ? { signal: request.signal } : undefined,
      token,
    );
    return parseVerseAudioListResponse(raw);
  },

  /**
   * Chapter draft text with verse anchors/markers (#508 / #704).
   * `GET /translated-verses?projectUnitId&bookId&chapterNumber`.
   */
  getTranslatedVerses: async (
    params: GetTranslatedVersesParams,
    token?: string,
  ): Promise<TranslatedVerseResponse[]> => {
    const raw = await authedRequest<unknown>(
      translatedVersesPath(params),
      undefined,
      token,
    );
    return parseTranslatedVersesResponse(raw);
  },

  claimChapterAssignment: (
    chapterAssignmentId: number,
    _userId: number,
    token?: string,
  ): Promise<NormalizedClaimChapterAssignmentResponse> =>
    claimChapterAssignmentRequest(chapterAssignmentId, token),

  /**
   * Aquifer-backed Translation Notes for one verse (fluent-api #274).
   * Empty Aquifer hits return `{ items: [] }`; upstream failure is `502`.
   */
  getTranslationNotes: (
    projectId: number,
    bookCode: string,
    chapter: number,
    verse: number,
    languageCode: string,
    token?: string,
  ): Promise<ApiTranslationNotesResponse> =>
    authedRequest<ApiTranslationNotesResponse>(
      translationResourcesVersePath(
        projectId,
        'notes',
        bookCode,
        chapter,
        verse,
        languageCode,
      ),
      undefined,
      token,
    ),

  /**
   * Aquifer-backed Translation Questions for one verse (fluent-api #274).
   */
  getTranslationQuestions: (
    projectId: number,
    bookCode: string,
    chapter: number,
    verse: number,
    languageCode: string,
  ): Promise<ApiTranslationQuestionsResponse> =>
    authedRequest<ApiTranslationQuestionsResponse>(
      translationResourcesVersePath(
        projectId,
        'questions',
        bookCode,
        chapter,
        verse,
        languageCode,
      ),
    ),

  /**
   * Aquifer-backed Images & Maps for one verse (fluent-api #274).
   */
  getTranslationImages: (
    projectId: number,
    bookCode: string,
    chapter: number,
    verse: number,
    languageCode: string,
  ): Promise<ApiTranslationImagesResponse> =>
    authedRequest<ApiTranslationImagesResponse>(
      translationResourcesVersePath(
        projectId,
        'images',
        bookCode,
        chapter,
        verse,
        languageCode,
      ),
    ),

  /**
   * Prepare Offline resource manifest — Tier 1/2/3 availability, sizes,
   * and metadata for a project/chapter range (#504).
   * Max 20 chapters per range. `includeContent` omitted/false for catalog
   * loading — metadata and sizes only, not full text bodies.
   */
  getPrepareOfflineManifest: (
    projectId: number,
    params: {
      languageCode: string;
      bookCode: string;
      startChapter: number;
      endChapter: number;
      includeContent?: boolean;
    },
    request?: { signal?: AbortSignal },
  ): Promise<ApiPrepareOfflineManifestResponse> =>
    authedRequest<ApiPrepareOfflineManifestResponse>(
      prepareOfflineManifestPath(projectId, params),
      request?.signal ? { signal: request.signal } : undefined,
    ),

  getPericopeSets: async (token?: string): Promise<ApiPericopeSet[]> => {
    const response = await authedRequest<PericopeSetsResponse>(
      '/pericope-sets',
      undefined,
      token,
    );
    const raw = unwrapApiListResponse(response);
    return Array.isArray(raw) ? raw : [];
  },

  /**
   * Set-level (or book-scoped) pericope hydrate with ETag revalidation (#587).
   * 200 returns groups; 304 means local KV ETag still matches.
   */
  getPericopeSet: async (
    id: number,
    options?: GetPericopeSetOptions,
    token?: string,
  ): Promise<ConditionalGetResult<ApiPericopeSetPayload>> => {
    const params = new URLSearchParams();
    if (options?.bookCode) {
      params.set('bookCode', options.bookCode);
    }
    const query = params.toString();
    const endpoint = `/pericope-sets/${id}${query ? `?${query}` : ''}`;
    const etag = options?.etag?.trim();
    return authedConditionalGet<ApiPericopeSetPayload>(
      endpoint,
      {
        headers: etag ? { 'If-None-Match': etag } : undefined,
      },
      token,
    );
  },

  /**
   * Prepare Offline Tier 1 source audio manifest — sizes/metadata for a
   * project/bible/chapter range (#504 follow-on). Same 20-chapter-per-range
   * cap as the translation-resources manifest; `bibleId` comes from the
   * chapter assignment, not the project record.
   */
  getSourceAudioManifest: (
    projectId: number,
    params: GetSourceAudioManifestParams,
    request?: { signal?: AbortSignal },
  ): Promise<ApiSourceAudioManifestResponse> =>
    authedRequest<ApiSourceAudioManifestResponse>(
      sourceAudioManifestPath(projectId, params),
      request?.signal ? { signal: request.signal } : undefined,
    ),

  /**
   * Source/reference chapter audio for the drafting dock (fluent-api #282).
   * Empty `items` means no audio (HTTP 200). Distinct from `/verse-audio` takes.
   */
  getChapterSourceAudio: (
    params: GetChapterSourceAudioParams,
    request?: { signal?: AbortSignal },
    token?: string,
  ): Promise<ApiSourceAudioResponse> =>
    authedRequest<ApiSourceAudioResponse>(
      chapterSourceAudioPath(params),
      request?.signal ? { signal: request.signal } : undefined,
      token,
    ),
};

export { buildHeaders, buildMultipartAuthHeaders } from './httpClient';
