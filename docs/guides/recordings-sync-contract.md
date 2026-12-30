# Verse audio upload contract (mobile ↔ Fluent API)

Frozen client contract for uploading translator verse audio. Refs GitHub [#102](https://github.com/eten-tech-foundation/fluent-mobile/issues/102), epic [#117](https://github.com/eten-tech-foundation/fluent-mobile/issues/117), upload worker [#100](https://github.com/eten-tech-foundation/fluent-mobile/issues/100). Doc refresh: [#547](https://github.com/eten-tech-foundation/fluent-mobile/issues/547).

## fluent-api truth (consulted)

| Source | SHA / ref | Audio upload? |
| --- | --- | --- |
| Local clone `/Users/matt/Documents/Development/gloo/fluent-api` **`origin/main`** | `34375d76794b4565e1acf95c3f2c168762b6b293` | **Yes** — `src/domains/verse-audio/` registered; storage is **Cloudflare R2** via `src/lib/audio-storage.ts` (S3-compatible). Azure Blob is gone from this path. |
| Historical [fluent-api PR #224](https://github.com/eten-tech-foundation/fluent-api/pull/224) `feat/verse-audio` | **Merged / obsolete as an “open” gate** | Introduced the `PUT/GET/DELETE /verse-audio/...` surface mobile still uses; later work swapped storage to R2. Do not treat #224 as unmerged. |
| Historical draft [fluent-api PR #188](https://github.com/eten-tech-foundation/fluent-api/pull/188) `ft/audio-record-sync` | Superseded | Competing `POST /recordings/sync` design — **not** what mobile implements. |

**Mobile matches shipped `main` verse-audio routes** (multipart `PUT`, Bearer session, chapter-assignment edit gate). Original #102 text assumed `POST /recordings/sync`; that path was never the frozen client contract.

**Server owns storage secrets.** Mobile never ships `R2_*`, `AZURE_STORAGE_CONNECTION_STRING`, `AUDIO_CONTAINER`, or any other storage keys. Do not add them to this app’s `.env` / `EXPO_PUBLIC_*`.

### 503 when R2 is unavailable

If R2 credentials are unset or the audio bucket probe failed at API boot, verse-audio handlers return **`503`** with body `{ message: "Audio storage is unavailable" }` (`STORAGE_UNAVAILABLE_BODY` in `verse-audio.route.ts`). That is intentional — one clean 503 instead of scattered 500s from R2 calls.

**Mobile:** `outcomeFromVerseAudioFailure` in `src/services/verseAudioContract.ts` treats **`status === 503` as terminal `failed`** (`retryable: false`) — do not backoff-loop; fixing storage is an ops/config change on the API host.

## Upload endpoints (verse + pericope range)

| | Verse | Pericope / range |
| --- | --- | --- |
| Method / path | `PUT /verse-audio/{projectUnitId}/{bibleTextId}` | `PUT /verse-audio/{projectUnitId}/range` ([fluent-api#377](https://github.com/eten-tech-foundation/fluent-api/issues/377) / mobile [#584](https://github.com/eten-tech-foundation/fluent-mobile/issues/584)) |
| Content-Type | `multipart/form-data` (omit manual `Content-Type`; runtime sets boundary) | same |
| Auth | Bearer session + header `x-client-type: mobileV2` (the API reads a Bearer upload without it as an older build and keeps the old edit-only gate, [fluent-api#552](https://github.com/eten-tech-foundation/fluent-api/issues/552)); server `CONTENT_UPDATE` / chapter-assignment gate | same |
| Body | `file` (required), `durationSeconds` / `baseVersionToken` (optional) | same + `granularity=pericope`, `bibleTextId`, `startChapter`, `startVerse`, `endChapter`, `endVerse` |
| IDs | Path carries `projectUnitId` + `bibleTextId`. **`bibleTextId` must be the Fluent API `bible_texts.id`** (same as bulk-texts `verses[].id`). Local SQLite `bible_texts.id` is that server id (#469), not an autoincrement surrogate. | Path carries `projectUnitId` only; `bibleTextId` + range in multipart |
| Client | `FluentAPI.uploadVerseAudio()` → `src/services/api.ts` (`verseAudioUploadPath` / `verseAudioRangeUploadPath`) | same |
| Types | `src/types/api/verseAudio.ts` | same |
| Outcome helpers | `src/services/verseAudioContract.ts` | same |

**Dependency:** pericope range `PUT` requires fluent-api#377 deployed on the target environment. Until then, Sync Now still runs metadata sync; range PUTs fail terminal until that API lands. Verse `PUT` paths above are on fluent-api `main`.

### Success (`200`)

JSON matching `verseAudioResponseSchema`: `id`, `projectUnitId`, `bibleTextId`, `uploadedBy`, `contentType`, `sizeBytes`, `durationSeconds`, `verseNumber`, `downloadUrl`, `createdAt`, `updatedAt` (plus version/conflict fields when the API returns them).

**Local persistence (#100):** `sync_status = 'uploaded'`; store blob key `unit-{projectUnitId}/text-{bibleTextId}` via `blobKeyFromVerseAudioResponse()` (same as server `audioBlobName`).

### Every take uploads; per-take delete (#716 / fluent-api#465)

- Every take (verse and pericope) uploads, not only the selected one. Canonical and selected takes send `activate=true`; other takes send `activate=false`, which stores the take without changing the server's active take, `versionToken`, or conflict status. A selected take is still deferred while its verse has a canonical take (#701). A take with `holdPrimary` always sends `activate=false`, so it cannot replace the primary: the chapter has left Draft under another owner, and the take was recorded with a pending claim or before `recorded_with_pending_claim` existed (#1094).
- The response `takeId` is stored as `recordings.server_take_id`. Without `takeId` (API not yet on #465), only an activated upload can fall back to `activeTakeId`.
- Deleting a take that has a `server_take_id` queues a row in `recording_deletions`. The next upload pass sends `DELETE /verse-audio/{projectUnitId}/{bibleTextId}/takes/{takeId}` with the owner's token before uploading, treats `404` as done, and raises the unit's local `versionToken` from the response (the server promotes another take when the active one is deleted). Those rows are part of the pending-upload chapter list and badge count, so a chapter with no remaining recording still starts the worker.
- Deleting an account's last take in a chapter also undoes its unsent claim, in the same transaction: the `pending` `chapter_claim_queue` row is deleted and `assigned_user_id` is cleared, but only while it is still that account. A claim the server confirmed or that went out online, a queue row that is not `pending`, and any remaining take of the account in the chapter (any status) leave it alone (#1094).
- Takes uploaded before #716 have no `server_take_id`; deleting them locally does not delete the server copy.
- Deploy gate is [fluent-api#467](https://github.com/eten-tech-foundation/fluent-api/pull/467), which implements fluent-api#465. Older APIs ignore `activate` and would make every uploaded take active.

### Errors → client (#100)

| Status | Body shape | Client |
| --- | --- | --- |
| `400` / `413` / other `4xx` (except below) | `{ message }` | `failed` + `upload_error`; **no retry** |
| `401` | `{ message }` | `AuthError` — clear session |
| `403` / `404` | `{ message }` (forbidden often masked as 404) | terminal `failed` |
| `409` | CAS / version conflict (may include `currentVersionToken`) | activation: reconcile (below); stored-only: retry with `currentVersionToken` |
| `503` | `{ message: "Audio storage is unavailable" }` (R2 unset or bucket unreachable at boot) | **terminal `failed`** — `verseAudioContract.ts` (`retryable: false`; do not backoff-loop) |
| `5xx` (other) | `{ message }` | retry with backoff |
| Network / timeout | `ApiError` status `0` | retry with backoff |

### Activation retries (#886)

An activating `PUT` is not idempotent across a lost response, and the API has no operation id. The worker keeps a per-generation operation in KV (`upload_op:{recordingId}`) with the `baseVersionToken` captured once for that `upload_intent_version`. The token is `null` when none was known locally; the client never invents `0`.

- **200:** `takeId === activeTakeId` → uploaded. `takeId` stored but another take active, with no `conflictStatus: 'conflict'`, is the server's alternate (a take without the turn, or a stale-duplicate no-op) → uploaded (#1094): the take leaves the queue and is not resent. `conflictStatus: 'conflict'` → conflicted. A 200 with no active take is not an alternate: it takes the unverified path below.
- **200 without `takeId`** (APIs before `takeId` was returned) **or without an active take**: uploaded only when the active take's `contentHash` is a SHA-256 hex equal to the local file's hash. A missing active take, a legacy (prefixed) hash or a mismatch → needs attention. Legacy hashes are never treated as verified.
- **Lost response, timeout, 5xx (including the terminal `503`) or 409:** the next attempt calls `GET /verse-audio/{projectUnitId}/{bibleTextId}` (range units by start `bibleTextId`) and matches the local file's SHA-256 against `takes[].contentHash`:
  - matched take active → uploaded;
  - matched take not active and `versionToken` unchanged → replay with the original token;
  - matched take not active and the version moved → needs attention.
  - No matching take: with a token, replay once with the original token (main answers a stale token with a conflict 200, keeping both takes); if the version moved and that replay still did not land, needs attention. Without a token, the unit existing → needs attention.
- A 409 `currentVersionToken` is adopted only for stored-only (`activate=false`) uploads, never for activations.
- **Needs attention** is `failed` with an explanatory `upload_error`, shown on the Sync page. Automatic passes and Sync Now only re-check it with a `GET`; they never `PUT` or adopt a newer token. Choosing the take again starts a new generation whose precondition is raised to the observed server token: on the passage, tap the **Official** toggle, which stays live while the in-use take's upload has failed. That is the only path that may replace another device's selection.
- This is not exactly-once activation. That needs server idempotency (operation id, or a conditional activate that reports `activated: false`).

### Also on fluent-api `main` (related, not required for the upload worker)

- `GET /verse-audio/{projectUnitId}/{bibleTextId}` — metadata + signed `downloadUrl`; also the activation reconcile read above
- `GET /verse-audio?projectUnitId=&bookId=&chapterNumber=` — chapter list
- `POST /verse-audio/{projectUnitId}/{bibleTextId}/resolve` — conflict resolve
- `DELETE /verse-audio/{projectUnitId}/{bibleTextId}`

## Deviations from the original #102 proposal

| Proposed in #102 | What shipped (fluent-api `main` + mobile) |
| --- | --- |
| `POST /recordings/sync` | `PUT /verse-audio/{projectUnitId}/{bibleTextId}` (+ range path for pericopes) |
| Form fields `bible_text_id`, `take_number`, `relative_path`, … | Path IDs + multipart `file` / optional `durationSeconds` / `baseVersionToken` |
| Response `{ blob_key }` | Full metadata + `downloadUrl`; local `blob_key` = deterministic `unit-…/text-…` |
| R2 env vars **server-side only** (never in mobile / `EXPO_PUBLIC_*`) | Same on shipped `main` (`R2_*` in fluent-api). Historical Azure keys obsolete for this path. |

## Out of scope here

- Upload worker / retries / single-flight — #100 (`src/services/recordingSync.ts`)
- Upload orchestrator — #150 (`setChapterUploadWorker`)
- Provisioning R2 in any deployed environment — API / ops, not this app

## Local attribution (#105)

| | |
| --- | --- |
| Column | `recordings.recorded_by_user_id` (nullable FK → `users(id)`, migration v5) |
| Capture | `addRecordingTake` sets the column from `getActiveUserId()` |
| Latest / takes | Scoped per `(bible_text_id, recorded_by_user_id)` so shared devices keep separate take stacks |
| Claim mark | `recordings.recorded_with_pending_claim` (nullable, migration v26): `1` = recorded with a pending chapter claim, `0` = no pending claim, `NULL` = unknown (taken before v26). `addRecordingTake` writes `1` when the hook says a claim goes out with the take (`recordedWithPendingClaim`, the first take and online claims) or a claim is still queued for the chapter; otherwise `0`. It is not part of upload intent. `getPendingRecordings` turns it into `holdPrimary` (#1094) |
| Alternate notice | `recordings.alternate_notice` (nullable, migration v28, #1098): `1` = the take was sent as an S6 alternate (`holdPrimary`, `activate=false`) and the server answered 200, so the person who recorded it has not been told yet; `0` = told; `NULL` = no notice. Written by `markRecordingUploaded` with the upload (also when a lost acknowledgement is reconciled from the upload receipt, using `storedAsAlternate` that the receipt recorded when the take was sent, not the take's current `holdPrimary`); a take that uploads again with `holdPrimary` is marked `1` again. A normal upload clears a notice still at `1` (set to `NULL`); a `0` stays `0`. Home shows one message per chapter (`getAlternateNotices`: take count, chapter, current stage) and `dismissAlternateNotices` marks exactly the takes that notice counted as told, so it shows once per upload. No option to discard. It is not part of upload intent |
| Aggregates | Project / My Work joins filter `r.recorded_by_user_id = ?` for the active user |
| Upload | `recordingSync` prefers `getCredentials(recordedByUserId)` for each pending row; falls back to the pass token when owner credentials are missing or the row is unattributed (pre-v5) |

Server identity still comes from the Bearer token on `PUT /verse-audio/...`. Local attribution ensures the **correct** token is selected when multiple accounts share a device.

## Verification

```bash
npm run format:check && npm run lint && npm run typecheck && npm test -- --ci
```

Unit tests mock `fetch` (`api.verseAudio.test.ts`, `verseAudioContract.test.ts`). No live API in CI.
