# Agent onboarding — Fluent Mobile

Quick map for Cursor agents, other coding tools, and new contributors. Verified against Expo SDK 58 + CNG (Android-only).

**Delivery judgment** (acceptance criteria, scope, abstraction budget, human device QA): root [`AGENTS.md`](../AGENTS.md).

**Any AI tool (not only Cursor):** start at [`AGENTS.md`](../AGENTS.md). Claude Code also loads [`CLAUDE.md`](../CLAUDE.md) (`@AGENTS.md`). Board mutations: [`guides/project-board.md`](guides/project-board.md). Foreign tickets (other repos / Linear): [`.cursor/rules/foreign-tickets.mdc`](../.cursor/rules/foreign-tickets.mdc) (also summarized in `AGENTS.md`). New deps: [`guides/expo-first-dependencies.md`](guides/expo-first-dependencies.md).

## What this project is

**Fluent Mobile** is an offline-first React Native companion app for Bible translation recording workflows. **Android-only permanently** — no iOS app. On launch it initializes a local SQLite database and restores the auth session, then shows the navigator. After login (or when the user triggers sync), it syncs Fluent API data into SQLite. Signed-in work is **Home → book → passage** (Listen and Record), with a read-only **Observer** screen when the account may only observe. The passage captures audio, persists takes to the `recordings` table, and uploads pending takes via `recordingSync` + `uploadOrchestrator` (see **Repository layout** and [recordings-sync-contract.md](guides/recordings-sync-contract.md)).

Source audio (architecture, not a device pass): the passage player calls [`useSourceAudio`](../src/hooks/useSourceAudio.ts) (FluentAPI source-audio + local cache). That is not a claim that Nightly or hardware QA has signed off. Nightly scenarios: [qa-process.md](guides/qa-process.md#next-nightly-scenarios).

## Tech stack

| Area | Choice |
|------|--------|
| Framework | Expo SDK **58**, React Native **0.88**, React **19.3.0** |
| Native | **CNG, Android-only** — `android/` generated via `npm run prebuild` (`--platform android`; not committed) |
| Language | TypeScript ~6.0 |
| Package manager | **npm** (`package-lock.json`). `yarn` in-repo is shimmed to npm; pnpm is blocked. |
| Node | `>= 24.14.0` (CI: `.nvmrc` `24.14.0`) |
| Local DB | `@op-engineering/op-sqlite` |
| Navigation | **Expo Router** (`expo-router`, file-based routes in `src/routes/`) |
| Server state (installed) | `@tanstack/react-query` (minimal use today) |
| Env | `EXPO_PUBLIC_API_BASE_URL` in `.env` (Expo public env) |
| EAS | Project `b0919574-f268-4768-b3bd-7cfa5172bbab`, profiles in `eas.json` |
| Lint | ESLint 9 flat config |
| Format | Prettier 3.10 |
| Test | Jest 29 + `jest-expo` + `@testing-library/react-native` |
| CI | GitHub Actions: lint, test, typecheck, lockfile expo-doctor, `expo install --check`; native compile via EAS preview/release. Two clocks: [docs/ci.md](ci.md#two-clocks--pr-ci-vs-scheduled-expo-health) |

## Repository layout

| Path | Purpose |
|------|---------|
| [`index.js`](../index.js) | Entry: gesture-handler + `expo-router/entry` |
| [`src/routes/`](../src/routes/) | Expo Router layouts/routes (auth + app groups, drawer) |
| [`src/app/v2/screens/`](../src/app/v2/screens/) | Product screens: Home, book, passage, Observer |
| [`src/app/screens/`](../src/app/screens/) | Retained operational screens: Settings, Sync, Prepare for offline |
| [`src/app/tabs/`](../src/app/tabs/) | Login, forgot-password, Privacy Policy, and Terms of Use |
| [`src/components/`](../src/components/) | Shared `layout/` + `ui/` |
| [`src/theme/`](../src/theme/) | One theme. Static `theme` is Next Hardware. `useTheme()` / `useThemedStyles()` from [`src/theme/useTheme`](../src/theme/useTheme.ts) follow Canvas and Accent ([ui-version-theming.md](guides/ui-version-theming.md)) |
| [`src/navigation/`](../src/navigation/) | Auth session provider, href helpers, auth gate |
| [`src/services/api.ts`](../src/services/api.ts) | HTTP client (`FluentAPI`) — see [api-client-standard.md](guides/api-client-standard.md) |
| [`src/services/sync.ts`](../src/services/sync.ts) | Sync orchestration, retries, KV counts |
| [`src/services/storage.ts`](../src/services/storage.ts) | KV sync state (`op-sqlite` Storage) |
| [`src/services/recordingSync.ts`](../src/services/recordingSync.ts) | Verse audio upload worker (#100) |
| [`src/services/uploadOrchestrator.ts`](../src/services/uploadOrchestrator.ts) | Upload session trigger, pause, cancel, cellular gate |
| [`src/db/`](../src/db/) | Schema, init, `repository` (writes), `queries` (reads), singleton |
| [`src/db/recordingsRepository.ts`](../src/db/recordingsRepository.ts) | Recording take CRUD + sync status |
| [`src/types/`](../src/types/) | API, DB, navigation, env types |
| [`src/hooks/`](../src/hooks/) | Screen data/sync/auth hooks (SQLite-first lists) |
| [`src/utils/logger.ts`](../src/utils/logger.ts) | Tagged logging |
| [`app.config.ts`](../app.config.ts) | Expo config, EAS project ID, config plugins |
| [`eas.json`](../eas.json) | EAS build/submit profiles (Android only) |
| [`.eas/workflows/`](../.eas/workflows/) | EAS release workflows (tag-triggered production builds) |
| [`plugins/`](../plugins/) | Custom config plugins (e.g. RNScreens fragment factory) |
| [`modules/`](../modules/) | Local Android Expo modules (`aac-remux`, `file-sha256`, `upload-sync-foreground`) |
| [`assets/`](../assets/) | App icon, adaptive icon, bootsplash source assets |
| [`.github/workflows/`](../.github/workflows/) | CI + tag version sync (`eas-build.yml`) |
| [`.github/dependabot.yml`](../.github/dependabot.yml) | Weekly dependency PRs (npm + GitHub Actions) |
| [`.cursor/rules/`](../.cursor/rules/) | Cursor agent rules |
| [`docs/guides/dependabot-process.md`](guides/dependabot-process.md) | Safe Dependabot merge process |
| [`docs/guides/local-development-workflow.md`](guides/local-development-workflow.md) | Hosted dev + local Docker API paths |
| [`docs/guides/recordings-sync-contract.md`](guides/recordings-sync-contract.md) | Verse audio upload contract (fluent-api `main` `/verse-audio` + R2; #102 / #547) — **not** Azure / open PR #224 |
| [`.claude/commands/`](../.claude/commands/) | Canonical slash commands (`/start-issue`, `/create-pr`, …) |
| [`.claude/agents/`](../.claude/agents/) | Review prompts. Claude spawns `correctness-reviewer`, then `code-reviewer` |
| [`.cursor/agents/`](../.cursor/agents/) | Cursor Task shims. Each reads the matching file in `.claude/agents/` |
| [`.cursor/commands/`](../.cursor/commands/) | Cursor `/` palette shims (point at `.claude/commands/`) |

## Setup

1. Node: `nvm use` (`.nvmrc` `24.14.0`) or any `>= 24.14.0` from `package.json` `engines`.
2. Copy env: `cp .env.example .env` — set `EXPO_PUBLIC_API_BASE_URL` (see [local development workflow](guides/local-development-workflow.md)).
3. `npm install`
4. Generate native project (first time or after config plugin changes): `npm run prebuild` (Android-only)
5. Android dev client (two terminals):

```bash
npm start
npm run android
```

Emulator API host: `10.0.2.2` in `.env.example` maps to host `localhost`.

**Expo MCP:** Authenticate before SDK/EAS work — see [`.cursor/rules/expo-mcp.mdc`](../.cursor/rules/expo-mcp.mdc).

## Commands (verified)

Run from repo root after `npm install`:

| Command | Purpose |
|---------|---------|
| `npm run lint` | ESLint (`eslint .`) |
| `npm run architecture-guard` | Fail on UI-layer `fetch(` / `getDatabase(` / `executeSql` (`--ci`) |
| `npm run format:check` | Prettier on `src/**/*.{ts,tsx}` |
| `npm run format` | Prettier write (same glob as `format:check`) |
| `npm run typecheck` | TypeScript check (`tsc --noEmit`) |
| `npm test -- --ci` | Jest + Testing Library (colocated `src/**/*.test.*`; see Testing strategy) |
| `npm run prebuild` | Regenerate `android/` from `app.config.ts` (`--platform android`) |
| `npm run android` | Build + run dev client on Android |

**Bootsplash assets:** committed under `assets/bootsplash/`. Regenerate with `--platforms=android` only (see README Step 6).

**Prebuild failures:** if `MainApplication does not exist` → `rm -rf android` then `npm run prebuild`.

**Before claiming PR-ready** (authoritative order in [`AGENTS.md`](../AGENTS.md) and [`.cursor/rules/commands.mdc`](../.cursor/rules/commands.mdc)): `npm run format:check` → `npm run lint` → `npm run architecture-guard` → `npm run typecheck` → `npm test -- --ci`. Green CI is not fulfilled AC or device QA.

## Production release (Android)

Tag-driven production releases — no iOS. PR previews are binary Android APKs (see below).

1. Merge release changes to `main`.
2. Tag and push: `git tag v1.0.1 && git push origin v1.0.1`
3. **GitHub Actions** (`.github/workflows/eas-build.yml`) sets `APP_VERSION_FALLBACK` in `app.config.ts` to match the tag, commits `[skip ci]`, and moves the tag.
4. **EAS Workflow** (`.eas/workflows/create-production-builds.yml`) builds Android `production` AAB and submits to Play **internal** track.

Setup and troubleshooting: [`.eas/README.md`](../.eas/README.md).

## PR preview + nightly QA (Android)

Process: [`docs/guides/qa-process.md`](guides/qa-process.md). Install steps: [`docs/guides/qa-preview-testing.md`](guides/qa-preview-testing.md).

**Default QA path:** merge Needs-QA PRs when an engineer approves → post-merge handoff → QA tests the **nightly** APK.

1. Check **Needs QA? Yes** in the PR body when device QA is required (`Refs #NNN` on its own Details line).
2. After merge, [`qa-handoff.yml`](../.github/workflows/qa-handoff.yml) comments on the issue, assigns `@Roslin22`, and may move Project 4 → **`In QA`**.
3. [`nightly-preview.yml`](../.github/workflows/nightly-preview.yml) builds a binary-only Android APK on a schedule and comments the install URL on recent handoff issues.
4. **Optional debug:** add the **`preview-build`** label for an isolated PR APK ([`preview-build.yml`](../.github/workflows/preview-build.yml) — **PR comment only**; does not start the QA queue). Re-request: remove and re-add the label.
5. Build notes:
   - **`runtimeVersion`:** `app.config.ts` sets **`runtimeVersion: { policy: 'appVersion' }`**.
   - Preview/nightly use `FORCE_NEW_BUILD` / fresh EAS binaries (no OTA).
   - **`.fingerprintignore`:** excludes `docs/**/*` and `.github/**/*` (among other non-native paths) from EAS build fingerprint hashing.
   - **`eas.json` / production skip:** `preview` and `development` set **`EAS_USE_CACHE: "1"`**; `production` sets **`EAS_SAVE_CACHE: "1"`** and **`EAS_RESTORE_CACHE: "0"`**.

Requires `EXPO_TOKEN` in GitHub repository secrets. Preview/nightly profiles are internal distribution with Expo Updates **disabled** and bake `https://qa.api.fluent.bible` (matching web: `qa.app.fluent.bible`). Local `.env` keeps emulator localhost or hosted Dev for engineers; `*.app.fluent.bible` is the web app, not the mobile API host. Local/engineering builds use profile `development` (`developmentClient: true`).

## Architecture and data flow

```mermaid
flowchart TD
  subgraph launch [App launch]
    Entry[expo-router entry / src/routes]
    InitDB[initializeDatabase]
    Restore[restoreSession]
    Gate[AuthSessionProvider + protected routes]
    Entry --> InitDB --> Restore --> Gate
  end

  subgraph postLogin [Post-login / manual sync]
    SyncAll[syncAllData / syncAllUsers]
  end

  subgraph remote [Remote]
    API[FluentAPI api.ts]
  end

  subgraph sync [Sync layer]
    SyncSvc[services/sync.ts]
    SyncAll --> SyncSvc
    SyncSvc --> API
    SyncSvc --> Repo[db/repository.ts writes]
    SyncSvc --> KV[services/storage.ts]
  end

  subgraph local [Local SQLite]
    DB[(fluent.db)]
    Repo --> DB
    Queries[db/queries.ts reads]
    DB --> Queries
  end

  subgraph ui [UI]
    Screens[screens + tabs via hooks]
    Queries --> Screens
  end
```

**Launch (actual):** `index.js` → Expo Router `src/routes/_layout.tsx` → `AuthSessionProvider` (`initializeDatabase()` → `restoreSession()`) → protected `(auth)` / `(app)` groups. **Sync is not automatic on every cold start**; it runs after successful login (`syncAllData`) and when the user/manual sync hooks call `syncAllUsers`.

**Layer rules (do not bypass):**

- **HTTP only in** `src/services/api.ts` (via `httpClient`)
- **Sync orchestration only in** `src/services/sync.ts`
- **Writes** → `src/db/repository.ts` (transactions)
- **Reads** → `src/db/queries.ts` (prefer hooks in UI; avoid importing queries from screens when a hook exists)
- **DB handle** → `setDatabase` / `getDatabase` in `src/db/db.ts` — must run after `initializeDatabase()`

Sync order in `syncAllData`: user → master data (languages, books, bibles) → projects → chapter assignments → bible texts.

Auth: email/password via `FluentAPI.signIn`; authenticated API calls use `Authorization: Bearer <token>` from keychain. User email for sync comes from KV (`getUserEmailSync`).

## Coding conventions

- **Logging:** `const log = logger.create('ComponentName')` — no raw `console` (ESLint); exception: `src/utils/logger.ts`, tests.
- **Env:** `EXPO_PUBLIC_API_BASE_URL` in `.env`; read via `getApiBaseUrl()` from `src/config/apiBaseUrl.ts` — never commit `.env`. ESLint blocks direct `process.env` reads and legacy imports (`@env`, `react-native-fs`, `react-native-keychain`, Simform waveform) outside the config layer.
- **Types:** API shapes in `src/types/api/`, DB in `src/types/db/`. Route hrefs/params in `src/navigation/hrefs.ts` / `routeParams.ts`.
- **Prettier:** single quotes, trailing commas, `arrowParens: 'avoid'`.
- **Styles:** Prefer **`useTheme()` / `useThemedStyles()` from `src/theme/useTheme`** inside a `ColorModeScope` (Canvas or Accent). The static **`theme`** export from `src/theme` is Next Hardware for module-level StyleSheets. Do not add new hardcoded hex colors in new StyleSheets. [`src/app/appStyles.ts`](../src/app/appStyles.ts) is old shared styles — migrate callers to tokens when you touch them; do not expand it with new hex. See [ui-version-theming.md](guides/ui-version-theming.md).
- **SVG:** import as React components (Metro SVG transformer).

Keep changes **small and scoped** — avoid drive-by refactors.

## Testing strategy

- **Unit:** Jest + Testing Library; auth bootstrap coverage in [`__tests__/AuthSessionProvider.test.tsx`](../__tests__/AuthSessionProvider.test.tsx); gate/href helpers under `src/navigation/*.test.ts`.
- **Expo mocks:** [`src/test/mocks/`](../src/test/mocks/) — global `moduleNameMapper` in `jest.config.cjs` for `expo-secure-store`, `expo-file-system`, `expo-audio`.
- **Colocated:** `src/**/*.test.ts(x)` — e.g. `src/utils/logger.test.ts`, `src/services/recordingSync.test.ts`.
- **Live API test:** `fluent-api.test.ts` is **skipped by default**; opt in with `RUN_LIVE_API_TESTS=1 npm test -- fluent-api.test.ts`.
- **Maestro (opt-in Android E2E):** harness + domain smokes + multi-account — see [guides/maestro.md](./guides/maestro.md). Playbook maps QA journeys → flows; residual manual listed there. Hosted runs: EAS Workflow `.eas/workflows/maestro-android.yml` (`npm run maestro:eas`). **Not** a PR/CI merge gate; does not replace Needs QA? / nightly handoff ([guides/qa-process.md](./guides/qa-process.md)).
- **Remux audio proof (#719):** Jest mocks cannot decode remux output. Host check: `npm run verify:remux-audio` (or `node scripts/verify-remux-audio.mjs <take.m4a>`) runs ffprobe/ffmpeg against `fixtures/audio/1khz-tone.aac` or an adb-pulled remuxed take under `files/recordings/`. Missing input fails. **Not** a CI / instrumented-test job.
- **Gap:** `src/db/` has partial unit coverage — prefer adding tests when changing queries/repository.

When adding features: mock `op-sqlite`, navigation, and sync in screen tests following existing patterns. Reset shared Expo mocks in `beforeEach` when mutating secure-store/file-system state.

## Common tasks

| Task | Start here |
|------|------------|
| New stack screen | Add a route file under `src/routes/(app)/(stack)/` that re-exports a screen in `src/app/v2/screens/`. Add an `hrefs` helper if it takes params. Do not branch the route on a UI version. |
| Nested passage UI | `src/app/v2/screens/passage/` or `src/components/ui/` |
| New API endpoint | `FluentAPI` in `api.ts`, then `sync.ts` step + `repository.ts` |
| New table / column | `schema.ts` → prefer versioned migrations (`#110`) → repository inserts → queries → types |
| Manual re-sync | Sync page / header sync → `useSync` / `syncAllUsers` |
| PR workflow | `/start-issue` (full loop), `/create-pr-branch`, `/generate-pr-description`, `/create-pr` (alias `/open-pr`) — canonical: `.claude/commands/` (read those files; Cursor `/` shims are palette-only). No-ticket chores: in-session `Refs: none` + `{author}/chore/{slug}` |
| Android application ID | `org.etentechfoundation.fluent`, set by `android.package` in `app.config.ts`. Old/new app behavior and manual Play steps: [`.eas/README.md`](../.eas/README.md#android-package-identity) |
| Assert remuxed take is non-silent | `npm run verify:remux-audio -- /path/to/take.m4a`. See `scripts/verify-remux-audio.mjs` (adb pull `files/recordings/` via `run-as org.etentechfoundation.fluent`) |

## Risk areas (change carefully)

| Area | Risk |
|------|------|
| `src/db/schema.ts` + `migrations.ts` | Baseline DDL + versioned `user_version` migrations |
| `getDatabase()` before init | Calling `getDatabase()` before `initializeDatabase()` throws |
| `fluent-api.test.ts` | Skipped in CI; opt-in live network via `RUN_LIVE_API_TESTS=1` |
| `format` vs `format:check` | Same glob (`src/**/*.{ts,tsx}`) — CI checks match `npm run format` |
| Native folders | `android/` is gitignored CNG output — customize via `app.config.ts` + plugins. No iOS project. |
| Upload FG service | `modules/upload-sync-foreground` posts a real Android shade notification (`setOngoing`) so uploads can continue in background. Requires `npm run prebuild` after module/plugin changes; device QA is mandatory. |
| File SHA-256 | `modules/file-sha256` hashes recordings and draft audio natively (`MessageDigest`, bounded buffer). `src/services/fileSha256.ts` falls back to the JS hasher when the module is not linked, so a JS-only bundle without `npm run prebuild` is correct but slow. |
| Dual styles | `src/theme` vs old `appStyles.ts` hex — new UI must use the Next theme |

## Open questions / TODOs

- [ ] Remove unused `const db = getDatabase()` in `sync.ts:24`
- [x] Dependabot reviewers: `eten-tech-foundation/fluent-admin`
- [x] Mock or gate `fluent-api.test.ts` for offline CI
- [x] Align `format:check` glob with `format` or document intentionally narrow check
- [ ] Wire source audio dock to real fetch + playback (#235)

## Related docs

- Human setup: [README.md](../README.md)
- Agent delivery guardrails: [`AGENTS.md`](../AGENTS.md)
- Issue tracking (Project 4 Fluent Mobile Board): [issue-tracking.md](issue-tracking.md)
- QA process / post-merge nightly: [guides/qa-process.md](guides/qa-process.md)
- QA install how-to: [guides/qa-preview-testing.md](guides/qa-preview-testing.md)
- CI inventory: [ci.md](ci.md)
- Cursor rules: [`.cursor/rules/`](../.cursor/rules/) — **Android-only:** [android-only.mdc](../.cursor/rules/android-only.mdc)
- Dependabot: [guides/dependabot-process.md](guides/dependabot-process.md) — use with `.cursor/rules/dependabot-workflow.mdc`
- PR template: [`.cursor/templates/pr-template.md`](../.cursor/templates/pr-template.md)
- Slash commands: `/start-issue`, `/onboard`, `/dep-bump`, `/create-pr-branch`, `/create-pr` (`/open-pr` alias), `/generate-pr-description`, `/handle-dependabot` — canonical files in [`.claude/commands/`](../.claude/commands/). Cursor [`.cursor/commands/`](../.cursor/commands/) shims only register `/` palette names; always execute by reading the `.claude` file. Shared agent contract: [`AGENTS.md`](../AGENTS.md); Claude adapter: [`CLAUDE.md`](../CLAUDE.md) (`@AGENTS.md`).
- Hot-path notes: [src/services/AGENTS.md](../src/services/AGENTS.md), [src/db/AGENTS.md](../src/db/AGENTS.md)
