# Waveform device measurements

Device/build profiling note for [#1004](https://github.com/eten-tech-foundation/fluent-mobile/issues/1004), fulfilling the fourth Done-when item of [#904](https://github.com/eten-tech-foundation/fluent-mobile/issues/904). [#992](https://github.com/eten-tech-foundation/fluent-mobile/pull/992) (commit `27ef5487`) bounded waveform bookkeeping to a 240-bar live window, a saved envelope of at most 240 finished bars plus the open bar (241) whose stride doubles when full, and pruning of deleted-take samples. Because `#992` only had Jest fake-timer copy counts, this note records 10-minute and 30-minute before/after captures on a named Android device and build.

## Device and builds

- **Device:** Samsung Galaxy Tab A9+ (`SM-X210`), serial `R9KY700WN9L`, Android 16 (API 36), screen `1200x1920` at density `240`. Connected over USB and kept awake with `svc power stayon usb`.
- **App identity:** `org.etentechfoundation.fluent`, `versionName` `1.0.0`, release builds.
- **Base commit:** `cb50e317` (`origin/main`, `[#1065]: Adopt org.etentechfoundation.fluent as the Android application ID (#1086)`).
- **Before build:** `cb50e317` with a local patch that rewrote `src/hooks/useLiveLevels.ts` so the live wave and the saved envelope keep every 100 ms sample (unbounded, stride 1), and that disabled the deleted-take pruning in `src/app/v2/screens/passage/useRecorder.ts`; the other `#992` changes in `useRecorder.ts` stayed. APK SHA-256: `c679afc5583d49b6cf370d7ae9c319340e7062ef2f5bdb1e4db3e6e49f9bc9df`.
- **After build:** `cb50e317` unchanged, including `#992`'s bounded live window and saved envelope. APK SHA-256: `5bdd1a82773254b01e5c58c93f2f78c519443c009a9581b03b890dc73a05078c`.
- **Instrumentation:** Both builds carried temporary `[WAVEFORM_BENCH]` console logging in `src/hooks/useLiveLevels.ts` and `src/app/v2/screens/passage/useRecorder.ts` added only for this measurement. That logging is not committed.
- **Account and screen:** QA account, Genesis 2 ("The Beginning" book), verse 1 recording screen.

## Method

1. Clear `logcat` and record baseline `dumpsys meminfo org.etentechfoundation.fluent`.
2. Tap **Record** and sample `meminfo` plus the latest `[WAVEFORM_BENCH]` lines about once a minute.
3. At the target length, record pre-stop `meminfo`, tap **Finish take**, wait about 6 s, dump `[WAVEFORM_BENCH]` `logcat` lines, record `meminfo`, and count `passage-take-wave-bar-*` nodes in a `uiautomator` dump.

Captures ran on Monday, Dec 28, 2026 in this order: before 10 min (4:38 PM MST), before 30 min (4:48 PM MST), after 10 min (5:39 PM MST), and after 30 min (5:50 PM MST). The before build was replaced by the after build between the before and after captures.

Bench lines logged at start, every 600 ticks, and at stop: `elapsedMs`, `ticks` (meter samples), `liveLen` (bars in live recording wave), `envLen` (bars in take envelope), `stride` (samples per envelope bar), `cumLiveCopies` and `cumEnvCopies` (cumulative array elements copied when building the live wave and envelope, computed from array lengths at each tick rather than measured allocations), `cumTotalCopies`, `nonZeroBars`, and `maxBar` (of the envelope at that moment). On save: `savedLen`, `retainedTakes`, and `retainedBars` (takes and bars held in the screen's in-memory levels map). The meter is scheduled every 100 ms; measured ticks averaged about 114 ms apart.

## Results

| Metric | Before 10 min | After 10 min | Before 30 min | After 30 min |
| --- | ---: | ---: | ---: | ---: |
| Elapsed (`elapsedMs`) | 601,425 | 599,748 | 1,802,572 | 1,801,989 |
| Ticks (~ms/tick) | 5,265 (~114.2) | 5,238 (~114.5) | 15,752 (~114.4) | 15,768 (~114.3) |
| Live length at stop (`liveLen`) | 5,265 | 240 | 15,752 | 240 |
| Envelope length at stop (`envLen`) | 5,265 | 164 | 15,752 | 124 |
| Stride at stop (`stride`) | 1 | 32 | 1 | 128 |
| Cumulative live copies (`cumLiveCopies`) | 13,862,745 | 1,228,440 | 124,070,628 | 3,755,640 |
| Cumulative envelope copies (`cumEnvCopies`) | 0 | 881,440 | 0 | 2,823,144 |
| Cumulative total copies (`cumTotalCopies`) | 13,862,745 | 2,109,880 | 124,070,628 | 6,578,784 |
| Saved length (`savedLen`) | 5,265 | 164 | Not logged¹ | 124² |
| Retained takes / bars on save | 2 / 5,285 | 1 / 164 | Not logged¹ | 2 / 288² |
| Non-zero bars (`nonZeroBars`) | 1,219 | 78 | 2,001 | 106 |
| Max bar (`maxBar`) | 0.6809 | 0.6161 | 0.8208 | 0.7054 |
| UI wave slot bars (`passage-take-wave-bar-*`) | 196 | 196 | 196 | 196 |
| `TOTAL PSS` baseline (KB) | 732,928 | 1,190,805 | 775,485 | 1,190,883 |
| `TOTAL PSS` pre-stop (KB) | 803,437 | 1,219,756 | 806,292 | 1,209,131 |
| `TOTAL PSS` about 6 s after Finish take (KB)³ | 780,746 | 1,198,375 | 777,767 | 1,192,222 |

In the before build, `cumEnvCopies` is `0` because one array serves as both the live wave and the saved envelope, so its copies are counted once under `cumLiveCopies`.

¹ Before 30 min: the capture script dumped `logcat` about 6 s after **Finish take**, no save event was captured, and no later `logcat` dump of that run exists, so `savedLen` and retained counts were not recorded. The saved take was visible on screen afterwards as "v. 1 · Take 3" (duration `30:02`) with its waveform drawn.
² After 30 min: the save event was logged about 7.5 s after stop (after the capture script's `logcat` dump) and recovered from a later `logcat` read. The saved take was visible as Take 5 (duration `30:01`), and a later UI dump at 6:22 PM MST confirmed 196 `passage-take-wave-bar-*` views for Take 5.
³ The capture script read `meminfo` about 6 s after tapping **Finish take**. For both 30-minute captures, this read is not confirmed to be after the save: for after 30 min, the read (6:20:37 PM MST) happened before the save event (6:20:39 PM MST); for before 30 min, no save event was logged, so it is unproven that the save had finished.

## Findings and limits

**What this shows:** The bounded build performs reduced, bounded waveform bookkeeping while drawing non-flat saved waves in the post-save screenshots.

- In the after captures, `liveLen` stayed capped at 240 bars and `envLen` stayed at or below 241 bars in every logged sample, with `stride` doubling as the take grew (logged values: 1, 4, 8, 16, 32 at 10 min; up to 128 at 30 min). In the before captures, `liveLen` and `envLen` grew one bar per tick.
- Cumulative element copies dropped by **6.6x** at 10 min (`13,862,745` vs `2,109,880`) and **18.9x** at 30 min (`124,070,628` vs `6,578,784`).
- Every capture had 196 `passage-take-wave-bar-*` views — the take wave slot's bar count (`TakeCard` fits any take, including one with no levels, which draws flat bars), so 196 alone does not show the wave is non-flat. Evidence that the saved waves were drawn and non-flat (without checking the displayed bars against the recorded audio samples) rests on:
  - Post-save screenshots showing a drawn, non-flat waveform for the saved take: before 30 min (5:19 PM MST, saved take v. 1 Take 3, `30:02`), after 10 min (5:50 PM MST, Take 4, `9:59`), and after 30 min (6:22 PM MST, Take 5, `30:01`). No post-save screenshot was kept for before 10 min.
  - Where a save event was logged, `savedLen` equaled `envLen` at stop (before 10 min `5,265`; after 10 min `164`; after 30 min `124`).
  - Every take had non-zero bars in its envelope at stop.
  - Saved waves are held in memory only for the session, so after the app was reinstalled with the after build, the earlier before-build take (v. 1 Take 3) showed flat placeholder bars at 5:39 PM MST.

**Limits:**

- **Memory (`TOTAL PSS`):** Reported as observed; this note does **not** claim a memory improvement or regression, nor an out-of-memory, battery, or frame-rate fix. The after build's baseline PSS (~1.19 GB) was already higher than the before build's (~0.73–0.78 GB) before recording started, and swap usage changed between captures, so `TOTAL PSS` is not a like-for-like comparison of the waveform change.
- **Missing save log:** The before 30-minute `savedLen` and retained counts were not logged (see footnote 1).
- **Sample size:** Single device, single run per length, release builds with temporary bench logging.
- **Incidental screen observations** (did not affect waveform numbers): the 5:19 PM MST screenshot after the before 30-minute capture does not show the conflict message; `"Unresolved audio take conflict on this chapter/pericope."` appears in screenshots from 5:38 PM MST onward, after the after build was installed, and after capture 4 the verse reached 5 takes (`"This passage has 5 takes. Delete one to record another."`).

## Reproduction outline

1. Build two Android release APKs with `EXPO_PUBLIC_API_BASE_URL=https://qa.api.fluent.bible` (the captures used a QA account, and `.env.example` defaults to an emulator address): one from `cb50e317` (after) and one from `cb50e317` with a local patch rewriting `src/hooks/useLiveLevels.ts` to keep every sample unbounded at stride 1 and disabling deleted-take pruning in `src/app/v2/screens/passage/useRecorder.ts` while keeping the other `#992` changes in `useRecorder.ts` (before), adding temporary `[WAVEFORM_BENCH]` logging in both files. Generate `android/` with `npm run prebuild` before assembling release APKs.
2. Connect the Android device over USB and keep the screen awake: `adb shell svc power stayon usb`.
3. Install the before APK, sign in to the QA account, and navigate to Genesis 2, verse 1.
4. For each target length (10 min, 30 min): clear `logcat`, capture baseline `adb shell dumpsys meminfo org.etentechfoundation.fluent`, record, capture pre-stop `meminfo`, finish the take, wait until the `[WAVEFORM_BENCH]` save event appears in `logcat` (the after 30-minute save was logged about 7.5 s after stop, so a 6 s wait can miss it), then dump `[WAVEFORM_BENCH]` lines from `logcat`, capture `meminfo`, and count `passage-take-wave-bar-*` nodes via `uiautomator`.
5. Replace the before APK with the after APK and repeat step 4.
