# Handle Dependabot PRs

## Overview

Process the open Dependabot queue for **fluent-mobile** end-to-end: triage, rebase, validate (including **Expo Doctor** when risky), merge safe PRs one at a time, rebase the rest.

**Canonical guide:** [`docs/guides/dependabot-process.md`](../../docs/guides/dependabot-process.md)
Cursor adapter (thin): [`.cursor/rules/dependabot-workflow.mdc`](../../.cursor/rules/dependabot-workflow.mdc)

## Autonomous mode (default)

Run the full queue without per-PR confirmation. Stop only on blockers (failed CI, conflicts after rebase, risky RN/react/navigation/native bumps that need smoke or a dedicated ticket).

**GitHub Actions** SHA bumps: merge when Action pins + required checks are green — **do not skip by default**.

**Never push agent work to `main`** — infra fixes (expo doctor CI, resolution-log catch-up, etc.) need a ticketed feature branch + PR ([delivery.mdc](../../.cursor/rules/delivery.mdc)). This command only squash-merges **existing Dependabot PRs**.

**Expo/RN alignment is not Dependabot's job.** `expo-sdk-align.yml` owns it, or local `/dep-bump` on a dedicated ticket while its bot secrets are not configured. Close any Dependabot PR that moves an Expo/RN-coupled package and fix the ignore list.

**Auto-merge:** `dependabot-auto-merge.yml` may already have enabled auto-merge on a safe PR. It never approves, so approving such a PR can merge it. Approve **one** at a time, only when all its checks are green. Tiers and limits: [Auto-merge policy](../../docs/guides/dependabot-process.md#auto-merge-policy).

## Queue loop

Approved Dependabot authors only: `app/dependabot` and `dependabot[bot]`. Target
branch must be `main` (`baseRefName` == `"main"`). Drop any other author or base.

1. List open bots targeting `main`: `gh pr list --search "author:app/dependabot state:open base:main" --json number,title,author,baseRefName,mergeable,mergeStateStatus,statusCheckRollup,files`
   Then keep only PRs whose author is `app/dependabot` or `dependabot[bot]` **and**
   whose `baseRefName` is `main`.
2. Triage: safe / risky / skip / RN upgrade / deferred major
3. `@dependabot rebase` on conflicting, stale, or post-merge bots (skip bots with fresh `IN_PROGRESS` CI)
4. Pick **oldest safe PR** only when **Lint & Format**, **Unit Tests**, and
   **Quality Gates** (TypeScript, lockfile Expo Doctor, `expo install --check`) are all
   `SUCCESS`. Actions PRs also need Action pins green.
5. **CI-first for safe PRs** (lockfile-only / non-native patch, Actions SHA bumps):
   required checks green → approve + squash-merge **one** PR. After approving,
   check `gh pr view <N> --json state,mergedBy`: if auto-merge already merged the
   PR, skip `gh pr merge`. Local `npm ci` +
   doctor is **optional**. **Risky** / native / Expo ecosystem: run local gate
   below before approve.
6. After a `GITHUB_TOKEN` auto-merge, no CI starts on `main`: dispatch `lint.yml`,
   `test.yml`, and `quality-gates.yml` there (commands below). Then wait for
   `main` CI green; rebase all remaining bots in parallel
7. Write batch notes in a PR/issue comment; land
   `docs/guides/dependabot-resolution-log.md` via a **ticketed chore PR** (never
   commit on `main`)

## Validation (risky / native / Expo — after each rebase / before merge)

```bash
npm ci
npm run doctor          # lockfile expo-doctor — Quality Gates, never @latest
npm run format:check
npm run lint
npm run architecture-guard
npm run typecheck
npm test -- --ci
```

If `npm run doctor` fails: `npx expo install --check`. If red with no change on this bot, wait for the `expo-sdk-align.yml` PR (#422), or run `/dep-bump` on a dedicated ticket when its bot secrets are not configured, then rebase. Do not run `npx expo install --fix` on a Dependabot branch; do not merge until clean.

Risky PRs (`react`, `react-native`, `@react-navigation/*`, native modules): add Android smoke test (`npm run android`).

## Skip without merge

- Expo Doctor / any required check failed
- `react` / `react-native` / navigation / `@op-engineering/op-sqlite` major groups (unless user approves a dedicated upgrade)
- Deferred majors covered by `.github/dependabot.yml` ignores (Expo/RN-coupled packages, Jest 31, Babel 8, ESLint 10, lucide v1, …): close only when the ignore will hold **or** a dedicated ticket is opened/linked — no orphan “needs ticket” comments
- `mergeable: CONFLICTING` after one rebase retry

## Useful commands

```bash
gh pr comment <N> --body "@dependabot rebase"
gh pr review <N> --approve --body "CI green. Safe bump per dependabot process."
gh pr view <N> --json state,mergedBy        # MERGED: skip the next command
gh pr merge <N> --squash --delete-branch
# Only after a GITHUB_TOKEN auto-merge:
gh workflow run lint.yml --ref main
gh workflow run test.yml --ref main
gh workflow run quality-gates.yml --ref main
gh run list --branch main --limit 3 --json workflowName,conclusion,status
```
