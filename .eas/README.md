# EAS Workflows

Automated **Android-only** production releases for Fluent Mobile.

## Workflows

| File | Purpose |
|------|---------|
| `create-production-builds.yml` | Production Android AAB build + Play Store submit on version tags |
| `maestro-android.yml` | Informational Maestro E2E (`e2e-test` APK → `type: maestro`; `workflow_dispatch` suite) |

Tag-based version sync runs in GitHub Actions (`.github/workflows/eas-build.yml`).

## Maestro E2E (informational)

Android-only hosted suite — Expo-canonical path ([docs](https://docs.expo.dev/eas/workflows/examples/e2e-tests/)):

```bash
npm run maestro:eas -- -F suite=harness   # or smokes / multi-account
```

Requires `eas.json` profile **`e2e-test`** and EAS **preview** secrets `MAESTRO_*` for credentialed suites. Full playbook: [docs/guides/maestro.md](../docs/guides/maestro.md).

## How it works

```
Tag pushed (e.g. v1.0.1)
    ↓
GitHub Actions (eas-build.yml)
    ├─ Set `APP_VERSION_FALLBACK` in app.config.ts to match tag
    ├─ Commit [skip ci] and move tag to that commit
    └─ Push to main
    ↓
EAS Workflow (create-production-builds.yml)
    ├─ Fingerprint check
    └─ Android production build → submit (internal track)
```

## One-time setup

1. **Expo GitHub app** — Connect this repo to EAS project `b0919574-f268-4768-b3bd-7cfa5172bbab` on [expo.dev](https://expo.dev).
2. **GitHub Actions permissions** — Repo **Settings → Actions → General → Workflow permissions**: **Read and write**.
3. **Google Play credentials** — Configure in EAS project credentials (or `eas.json` submit profile). Required for `submit: true`.
4. **`EXPO_TOKEN`** (optional for local `eas` CLI) — Create at [expo.dev/settings/access-tokens](https://expo.dev/settings/access-tokens).

## Release a version

```bash
git tag v1.0.1
git push origin v1.0.1
```

Use semantic versioning with a `v` prefix (`v1.0.0`, `v1.0.1`, `v1.1.0`).

Monitor:

- **GitHub Actions** — `.github/workflows/eas-build.yml`
- **EAS Dashboard** — Workflows / Builds for project `fluent-mobile`

## PR preview builds (optional debug)

Add the **`preview-build`** label to a pull request. GitHub Actions (`.github/workflows/preview-build.yml`) will:

- Start a **fresh Android `preview` internal APK** for that PR commit (binary only — no `eas update` / shared OTA channel)
- Post an install comment on the **PR only** (does **not** move Project 4 or start the QA queue)

Each labeled PR forces a new build so multiple debug APKs can exist at once. Preview profile has Expo Updates **disabled** (same idea as nightly) and bakes `EXPO_PUBLIC_API_BASE_URL=https://qa.api.fluent.bible` (matching web: https://qa.app.fluent.bible/). Re-request after fixes: remove and re-add the label.

**Default QA path** is post-merge **nightly** — [docs/guides/qa-process.md](../docs/guides/qa-process.md).

**Install how-to:** [`docs/guides/qa-preview-testing.md`](../docs/guides/qa-preview-testing.md)

Uses the latest git tag for runtime version when available; otherwise falls back to `app.config.ts` / `package.json` version (no tag required for first preview). Requires `EXPO_TOKEN` in GitHub Actions secrets.

## Nightly builds (binary only)

GitHub Actions [`.github/workflows/nightly-preview.yml`](../.github/workflows/nightly-preview.yml) builds a fresh Android **internal APK** with the EAS **`nightly`** profile each night (or on `workflow_dispatch`).

- Bakes `EXPO_PUBLIC_API_BASE_URL=https://qa.api.fluent.bible` (matching web: https://qa.app.fluent.bible/)
- **No Updates channel** and **no `eas update`** — what you install is what you run
- Does **not** require the Expo GitHub App (uses `EXPO_TOKEN`, same as PR preview)
- Comments install links on issues with a recent post-merge QA handoff
- Distinct from optional PR `preview` (also binary-only APKs; no shared OTA channel)

See [`.github/README.md`](../.github/README.md) for secrets and skip / force behavior.

## Manual build (without tag)

Build a production AAB without sending it to Play:

```bash
npx eas-cli build --profile production --platform android
```

Do not add `--auto-submit`, and do not push a `v*` tag for a build-only check: the tag workflow also submits. On the EAS build page, confirm the artifact is an AAB and check its version and `versionCode`.

Sending it to Play is a separate manual step:

- **First upload:** upload the AAB by hand in Play Console once the Play app exists. EAS Submit works only after that.
- **Later uploads:** use Play Console, or run `npx eas-cli submit --profile production --platform android` and select the intended build.

**A build-only AAB can affect the next tag release.** The tag workflow skips its build and submit job when `get-build` finds a `production` build with the same fingerprint. Changing only the app version may not change the fingerprint. After pushing a tag, check that **Build and submit Android** ran. If it was skipped, nothing was sent to Play. Check that the existing AAB has the intended version and `versionCode`, then upload it manually once the Play app exists. If it is not the intended AAB, run a new production build first.

Nightly-equivalent local build:

```bash
npx eas build --profile nightly --platform android
```

### Version numbers

| Value | Source |
|-------|--------|
| Marketing version (`versionName`) | `APP_VERSION_FALLBACK` in `app.config.ts`, set from the release tag |
| Android `versionCode` | Stored by EAS for each application ID (`cli.appVersionSource: remote` in `eas.json`) |

- All profiles share the latest EAS `versionCode` for the same application ID. Only `production` increments it, even if the build later fails. Gaps are normal.
- If EAS has no value for that application ID, the first build from any profile seeds it from `android.versionCode` in `app.config.ts` (currently `1`). A first `production` build also increments, so it gets `2`. After that, EAS ignores the config value. Do not bump it for a release.
- If a build with the same application ID was already distributed with a higher `versionCode`, run `npx eas-cli build:version:set --platform android --profile production` before the first build and set the baseline to at least that number.
