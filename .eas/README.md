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

Both workflows start on the same tag push; EAS does not wait for GitHub Actions. See the [tag workflow limits](#tag-workflow-limits) before relying on a tag release.

## One-time setup

1. **Expo GitHub app** — Connect this repo to EAS project `b0919574-f268-4768-b3bd-7cfa5172bbab` on [expo.dev](https://expo.dev).
2. **GitHub Actions permissions** — Repo **Settings → Actions → General → Workflow permissions**: **Read and write**.
3. **Google Play credentials** — Configure in EAS project credentials (or `eas.json` submit profile). Required for `submit: true`.
4. **`EXPO_TOKEN`** (optional for local `eas` CLI) — Create at [expo.dev/settings/access-tokens](https://expo.dev/settings/access-tokens).

## Android package identity

| Setting | Value | Source |
|---------|-------|--------|
| Application ID | `org.etentechfoundation.fluent` | `android.package` in `app.config.ts` |
| Launcher label | `Fluent` | `name` in `app.config.ts` |
| Deep-link scheme | `fluent` | `scheme` in `app.config.ts` |
| EAS project / slug | `b0919574-f268-4768-b3bd-7cfa5172bbab` / `fluent-mobile` | `app.config.ts` |
| Play Console title | `Fluent.Bible` (desired) | Manual release setting, not in this repo |

Builds before [#1065](https://github.com/eten-tech-foundation/fluent-mobile/issues/1065) used `com.eten.fluent`. Android treats the new ID as a **different app**:

- **No in-place upgrade.** The new build installs next to the old one. Both show the label `Fluent`.
- **Fresh local state.** The new app starts signed out with an empty database, no downloads, no recordings and default settings and permissions. Nothing is migrated.
- **Unsynced work stays in the old app.** Sync there and confirm uploads finished before uninstalling it. Uninstalling deletes its local recordings.
- **Both apps can stay installed.** You do not need to uninstall the old one. Both register `fluent://`, so Android may ask which app opens a link. Target the new one with `adb shell am start -a android.intent.action.VIEW -d <url> org.etentechfoundation.fluent`, or use a device without the old app.
- **Stale local `android/`.** Run `npm run prebuild` before `npm run android`; an older generated folder still builds the old ID.

Old IDs under `docs/assessments/` and in the C-0051 fixture manifest and baselines are historical evidence. Leave them unchanged.

### Before the first noninteractive build: signing keystore

EAS stores Android signing keystores per application ID, so the one for `com.eten.fluent` does not carry over by itself. With installed EAS CLI v28.5.0, a `--non-interactive` build can generate a new random keystore when none exists, depending on account/token authorization, rather than using an intentionally provisioned signing identity.

Before merging #1065, and before the first managed `development`, `preview` or `nightly` build, an EAS maintainer must verify or provision the intended signing identity and CI access:

1. Run `npx eas-cli credentials --platform android` from a checkout with the new ID and select a build profile.
2. Confirm the application ID shown is `org.etentechfoundation.fluent`.
3. Confirm it has the intended keystore, or provision one. Check that `development`, `preview`, `nightly` and `production` all resolve to the intended keystore and that CI (`EXPO_TOKEN`) can access it.
4. Keep that keystore. Changing it later stops new internal APKs from installing over existing ones.

This does not depend on the Play Console app, its title or the first manual upload below. The `e2e-test` profile sets `withoutCredentials`, so a passing `e2e-test` build does not prove the keystore exists.

### Manual steps before the first production release

A release owner does these by hand. No workflow in this repo does them:

1. Create a Play Console app for `org.etentechfoundation.fluent`. An existing listing cannot change its package name.
2. Set the store listing title to **`Fluent.Bible`**. This does not change the launcher label.
3. Confirm the `production` profile uses the [keystore set up above](#before-the-first-noninteractive-build-signing-keystore), and set up Play submit credentials for the new application ID.
4. Upload the first AAB in Play Console. Automated submit works only after that.

Do not push a `v*` tag until these are done: it triggers a production build and submit.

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

Sending it to Play is a separate manual step. Complete the [checks before any manual upload](#checks-before-any-manual-upload) first:

- **First upload:** upload the AAB by hand in Play Console once the Play app exists. EAS Submit works only after that.
- **Later uploads:** use Play Console, or run `npx eas-cli submit --profile production --platform android` and select the intended build.

### Tag workflow limits

- **Submission can come before verification.** EAS can build and submit before `eas-build.yml` finishes or anyone checks the result. Checking afterwards can detect a wrong build, but cannot prevent its submission.
- **A build-only AAB can affect the next tag release.** The tag workflow skips its build and submit job when `get-build` finds a `production` build with the same fingerprint. Changing only the app version may not change the fingerprint. If the job was skipped, that run sent nothing to Play.

After pushing a release tag, wait for `eas-build.yml` to finish and confirm it succeeded, since it can move the tag. Then check that **Build and submit Android** completed (was not skipped), that the commit it built is the exact commit the final tag points to now, and that the actual `versionName` inside the AAB matches the final tag (without the `v`). If `eas-build.yml` failed, the commit or `versionName` does not match, or the job was skipped, do not treat that run as a release (if a build ran, it may already have been submitted because pre-submission verification is not guaranteed).

Fixing these limits needs a separate workflow change.

### Checks before any manual upload

Do not upload an AAB just because its version, `versionCode`, or fingerprint matches. None of these proves which JavaScript is inside. When a release tag already exists, compare against the exact final tag and version. For an untagged build-only or manual release (such as a first upload), do **not** push a `v*` tag to validate or prepare it; explicitly record the intended marketing version and exact clean release commit SHA before building, and compare the AAB against both. Before uploading or submitting **any** AAB, existing or new, independently verify all three:

1. **Marketing version:** the actual `versionName` inside the AAB matches the intended marketing version (the final release tag without the `v` when tagged, or the recorded version for an untagged release). Do not infer it from a tag or `app.config.ts`: `APP_VERSION` in the EAS build environment can override the fallback.
2. **Source commit:** the build came from the exact clean release commit SHA (the commit the final release tag points to after `eas-build.yml` finishes, or the recorded commit for an untagged release).
3. **JS bundle:** the bundle inside the AAB was built from that exact commit, with no uncommitted changes.

This repo has no script or CI check for the bundle. If you do not have exact evidence for all three, **do not upload the AAB**. To replace it, run a new production build from a clean checkout of the final tag (when tagged) or the recorded release commit — do not push a `v*` tag as validation — and repeat these checks. Upload the new AAB manually only if it passes and the Play app exists.

### Nightly-equivalent local build

```bash
npx eas-cli build --profile nightly --platform android
```

### Version numbers

| Value | Source |
|-------|--------|
| Marketing version (`version` in `app.config.ts`) | `APP_VERSION` from the build environment if it is non-empty and does not start with `$`; otherwise `APP_VERSION_FALLBACK` |
| Android `versionCode` | Stored by EAS for each application ID (`cli.appVersionSource: remote` in `eas.json`) |

- On a `v*` tag, `eas-build.yml` sets only `APP_VERSION_FALLBACK` (tag without the `v`). It does not set or check `APP_VERSION`, so an `APP_VERSION` value in the EAS build environment would override the tag version. `eas.json` does not set one; EAS project variables are not visible in this repo.
- All profiles share the latest EAS `versionCode` for the same application ID. Only `production` increments it, even if the build later fails. Gaps are normal.
- If EAS has no value for that application ID, the first build from any profile seeds it from `android.versionCode` in `app.config.ts` (currently `1`). A first `production` build also increments, so it gets `2`. After that, EAS ignores the config value. Do not bump it for a release.
- If a build with the same application ID was already distributed with a higher `versionCode`, run `npx eas-cli build:version:set --platform android --profile production` before the first build and set the baseline to at least that number.
