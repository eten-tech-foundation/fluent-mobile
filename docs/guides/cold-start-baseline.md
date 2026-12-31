# Cold-start measurement and baseline

How to measure Android cold start, and the Expo SDK 58 release-build baseline
for [#971](https://github.com/eten-tech-foundation/fluent-mobile/issues/971).
These are engineering measurements from an emulator, not device QA.

## Measure cold start

Run from the repo root.

### 1. Build a traced release APK

Tracing is read at build time, so the flag must be set for both commands.

```bash
EXPO_PUBLIC_STARTUP_TRACE=1 EXPO_PUBLIC_API_BASE_URL=https://dev.api.fluent.bible \
  npx expo prebuild --clean --platform android --no-install &&
  (cd android &&
    EXPO_PUBLIC_STARTUP_TRACE=1 EXPO_PUBLIC_API_BASE_URL=https://dev.api.fluent.bible \
      ./gradlew assembleRelease --no-daemon)
```

For the QA lane, use `https://qa.api.fluent.bible` in both places.

### 2. Install it

```bash
adb -s <serial> install -r android/app/build/outputs/apk/release/app-release.apk
```

The application ID is `org.etentechfoundation.fluent`. For returning-user
scenarios, log in and let the first sync finish before measuring.

### 3. Run the script

```bash
node ./scripts/measure-cold-start.cjs --serial <serial> --runs 10 \
  --settle-ms 14000 --label "<scenario>" --out-dir <dir>
```

Each run force-stops the app, clears logcat, launches with `am start -W`, waits
for `--settle-ms`, then reads the trace. The output directory gets the run files,
`summary.json`, and `summary.md`. Use a fresh directory for each batch: the script
refuses one that already contains run files, `summary.json`, or `summary.md`. To
summarize saved runs again without a device:

```bash
node ./scripts/measure-cold-start.cjs --parse <dir>
```

Only cold launches are summarized. The script stops with an error if `am start -W`
does not report both `Status: ok` and `LaunchState: COLD`; a missing or unknown
launch state counts as not cold. `--parse` applies the same check to each saved
`run-*.amstart.txt`. A saved log without that file, such as a manual capture, is
still included, with a warning that its launch state was not verified.

A `kind: "loading"` first commit is a spinner, so it is left out of the content
intervals and the Next up count. Blank time is reported only for launches that do
not restore signed out (`session_restored` with `authenticated: false` is excluded,
so login delay is not counted even on a `fallback` hide) and when the splash hide
reason is `fallback` or `home:*`, except `home:blurred`, which means another screen
is covering Home. `home:blurred` still counts in the splash hide reasons.

### Capture a first login

The script does not log in, so capture this scenario by hand. `pm clear` deletes
the app's local data, including recordings that have not been uploaded.

1. Clear app data and logcat:

```bash
adb -s <serial> shell pm clear org.etentechfoundation.fluent
adb -s <serial> logcat -c
```

2. Launch the app on the device, sign in with a Dev/QA account, and wait for the
   first Tier 1 sync to finish and Next up to appear (`nextup_ready` occurs after
   `tier1_complete`). If Next up does not appear after a short wait, dump the
   trace anyway; the unavailable mark will be omitted.
3. Save the trace lines into a fresh directory as `run-01.logcat.txt`:

```bash
mkdir -p <dir>
adb -s <serial> logcat -d -v epoch | grep "\[StartupTrace\]" > <dir>/run-01.logcat.txt
```

4. Summarize the saved capture:

```bash
node ./scripts/measure-cold-start.cjs --parse <dir>
```

### Network scenarios

1. Set up one scenario.

Slow network setup (emulator only):

```bash
adb -s <serial> emu network speed edge
```

Offline setup:

```bash
adb -s <serial> shell svc wifi disable && adb -s <serial> shell svc data disable
```

2. [Run the script](#3-run-the-script) and wait for every run to finish.
3. Restore the network. Run the matching block **only after the measurements**.

Restore after slow network:

```bash
adb -s <serial> emu network speed full
```

Restore after offline:

```bash
adb -s <serial> shell svc wifi enable && adb -s <serial> shell svc data enable
```

### Privacy

- Tracing is off by default; `EXPO_PUBLIC_STARTUP_TRACE=1` enables it. Never
  enable it in production.
- From logcat, the script saves every line containing `[StartupTrace]`, whatever
  its source or content. It also saves the `am start -W` launch timing output.
- Inspect saved output for tokens, emails, verse text, and other private data
  before sharing it. This includes the manual first-login dump.

## SDK 58 baseline (2026-12-28)

- **Commit:** `cb50e317`
- **Stack:** Expo SDK `~58.1.4`, React Native `0.88.2`, Hermes
- **Build:** `assembleRelease`, `EXPO_PUBLIC_STARTUP_TRACE=1`,
  `org.etentechfoundation.fluent`
- **API:** Dev, `https://dev.api.fluent.bible`
- **Device:** Android emulator `Medium_Phone` (arm64, API 36 / Android 16)
- **Fixture:** Dev returning user, 22 chapters / 7 books

All values are milliseconds. Milestones count from `js_entry`. Percentiles are
nearest-rank, so with n=5 or n=10 the p95 is the slowest run.

### Returning user, quiet network (n=10)

| Milestone                   |    p50 |     p95 |
| --------------------------- | -----: | ------: |
| `js_entry`                  |      0 |       0 |
| `db_open`                   |    0.1 |     0.1 |
| `migrations_done`           |    6.3 |   148.1 |
| `paused_takes_cleared`      |   10.7 |   149.0 |
| `session_restored`          |   10.6 |   148.5 |
| `app_tree_render`           |   16.1 |   179.1 |
| `route_group_mounted`       |  138.3 |   894.4 |
| `splash_hide_requested`     |  344.6 |  2043.4 |
| `splash_hidden`             |  678.1 |  4638.5 |
| `home_mount`                |   56.3 |   460.1 |
| `chapters_read`             |  177.2 |  1173.0 |
| `books_read`                |  192.4 |  1281.3 |
| `first_content_commit`      |  341.3 |  2042.5 |
| `nextup_ready`              |  248.7 |  1585.6 |
| `health_resolved`           | 1048.1 |  3189.9 |
| `metadata_refresh_complete` |  369.4 | 11112.6 |

`tier1_complete` was not recorded (`n=0`) on these returning-user launches. Other
flows can record it, including a first login and a re-login with existing local
projects.

| Interval                                                      |   p50 |    p95 |
| ------------------------------------------------------------- | ----: | -----: |
| Blank (`first_content_commit - splash_hide_requested`, min 0) | **0** |  **0** |
| `nextup_ready - first_content_commit`                         | -92.6 |  -58.1 |
| `chapters_read` → `nextup_ready`                              |  64.6 |  412.6 |
| `first_content_commit - session_restored` (#1002 metric)      | 332.2 | 1894.0 |
| `am start -W` `TotalTime`                                     |   695 |   3671 |

- Next up was ready in the first content commit on **10/10** runs. A negative
  `nextup_ready - first_content_commit` means Next up was ready first.
- The splash hide reason was `home:content` on **10/10** runs, with 0 fallbacks.
- **Run 1 was the slow outlier.** It was the first cold launch after install and
  login, with `first_content_commit` at 2042.5 ms. It also ran a server metadata
  refresh (`reachedServer: true`) that finished at 11112.6 ms, after first paint.
- Runs 2–10 were inside the 15-minute quiet window (`reachedServer: false`), with
  `first_content_commit` between 263.9 and 591.8 ms.

### Returning user, slow network and offline

Same build and emulator, n=5 each. Values are p50 / p95.

| Metric                                    | Slow (`edge`)   | Offline       |
| ----------------------------------------- | --------------- | ------------- |
| Blank                                     | **0 / 0**       | **0 / 0**     |
| `first_content_commit`                    | 300.0 / 1173.1  | 257.2 / 287.1 |
| `nextup_ready - first_content_commit`     | -95.4 / -64.8   | -73.9 / -41.7 |
| `first_content_commit - session_restored` | 291.5 / 1086.5  | 244.6 / 272.9 |
| `health_resolved`                         | 5176.5 / 5655.2 | 140.8 / 163.6 |
| `am start -W` `TotalTime`                 | 476 / 1565      | 437 / 468     |
| Next up ready in first commit             | 5/5             | 5/5           |
| Splash hide reason `home:content`         | 5/5             | 5/5           |

On the slow network, Home content committed well before `health_resolved`, so the
network health check does not gate Home.

### Signed-out launch (n=5)

| Metric                                      |   p50 |    p95 |
| ------------------------------------------- | ----: | -----: |
| `session_restored` (`authenticated: false`) |   4.9 |   51.0 |
| `app_tree_render`                           |  11.1 |  154.8 |
| `splash_hide_requested` (`auth` 5/5)        |  53.6 |  522.1 |
| `splash_hidden`                             | 187.0 | 1042.4 |
| `am start -W` `TotalTime`                   |   616 |   3187 |

### First login (n=1)

One run, captured [by hand](#capture-a-first-login). Treat it as a single
observation.

- `home_mount` → `tier1_complete`: **10,187.2 ms** (about 10.2 s), bound by the Dev
  server.
- `first_content_commit` painted `kind: "loading"` 1,070.8 ms after `home_mount`.
- `nextup_ready` landed 1,098.6 ms after `tier1_complete`.

## Comparison with November 2026

Earlier figures come from the
[#971](https://github.com/eten-tech-foundation/fluent-mobile/issues/971) comments.
Values are p50 / p95 in milliseconds.

| Build                              | Blank     | `first_content_commit` | Next up in first commit |
| ---------------------------------- | --------- | ---------------------- | ----------------------- |
| Before #972 (`c440e649`)           | 189 / 215 | 229 / 249              | 1/10                    |
| After #972 / #973 (Nov 2026)       | 0 / 0     | 212 / 258              | 10/10                   |
| SDK 58 (`cb50e317`, quiet network) | **0 / 0** | 341.3 / 2042.5         | **10/10**               |

- The SDK 58 build also includes #1000, #1001, #1002, #1003, and the Next-only
  retirement.
- The blank and Next up results held. The splash hide reason is `home:content` on
  10/10 runs.
- `first_content_commit` is higher than in November at both p50 and p95. The p95 is
  run 1. This pass did not isolate the cause of the p50 difference.
- The `app_tree_render` and `route_group_mounted` marks from #1000 are now captured.

## Remaining gaps

Not re-measured in this pass:

- **142-book QA translator account** on `qa.api.fluent.bible`. Last measured in
  #971 comment 2: blank 0 / 0 ms, `first_content_commit` 370 / 1020 ms, Next up
  10/10.
- **A dedicated n=10 batch outside the 15-minute quiet window.** This was seen only
  on run 1 of the quiet-network batch, where `metadata_refresh_complete` came at
  11.1 s, after `first_content_commit` at 2.0 s.
