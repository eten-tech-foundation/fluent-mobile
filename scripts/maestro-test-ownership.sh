#!/usr/bin/env bash
# Ownership / claim Maestro suite (#574). Fail-fast on missing fixture env.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# shellcheck source=maestro-env.sh
source "${ROOT}/scripts/maestro-env.sh"

export PATH="${HOME}/.maestro/bin:${PATH}"

if [[ -f "${ROOT}/.env.maestro" ]]; then
  load_maestro_env_literal "${ROOT}/.env.maestro"
fi

missing=()
[[ -z "${MAESTRO_EMAIL:-}" ]] && missing+=("MAESTRO_EMAIL")
[[ -z "${MAESTRO_PASSWORD:-}" ]] && missing+=("MAESTRO_PASSWORD")
[[ -z "${MAESTRO_EMAIL_2:-}" ]] && missing+=("MAESTRO_EMAIL_2")
[[ -z "${MAESTRO_PASSWORD_2:-}" ]] && missing+=("MAESTRO_PASSWORD_2")
[[ -z "${MAESTRO_PM_EMAIL:-}" ]] && missing+=("MAESTRO_PM_EMAIL")
[[ -z "${MAESTRO_PM_PASSWORD:-}" ]] && missing+=("MAESTRO_PM_PASSWORD")
[[ -z "${MAESTRO_FIXTURE_PROJECT_NAME:-}" ]] && missing+=("MAESTRO_FIXTURE_PROJECT_NAME")
[[ -z "${MAESTRO_FIXTURE_MINE_LABEL:-}" ]] && missing+=("MAESTRO_FIXTURE_MINE_LABEL")
[[ -z "${MAESTRO_FIXTURE_OTHER_LABEL:-}" ]] && missing+=("MAESTRO_FIXTURE_OTHER_LABEL")
[[ -z "${MAESTRO_FIXTURE_UNASSIGNED_LABEL:-}" ]] && missing+=("MAESTRO_FIXTURE_UNASSIGNED_LABEL")
[[ -z "${MAESTRO_FIXTURE_CLAIM_LABEL:-}" ]] && missing+=("MAESTRO_FIXTURE_CLAIM_LABEL")
[[ -z "${MAESTRO_FIXTURE_CONFLICT_LABEL:-}" ]] && missing+=("MAESTRO_FIXTURE_CONFLICT_LABEL")
[[ -z "${MAESTRO_FIXTURE_OPEN_PEER_CHECK_LABEL:-}" ]] && missing+=("MAESTRO_FIXTURE_OPEN_PEER_CHECK_LABEL")

if ((${#missing[@]} > 0)); then
  echo "error: ownership suite requires credentials + fixture labels in env / .env.maestro:" >&2
  printf '  - %s\n' "${missing[@]}" >&2
  echo "See .env.maestro.example and docs/guides/maestro.md (#574 / #607)." >&2
  echo "Seed first: npm run maestro:fixtures:seed" >&2
  exit 1
fi

if [[ "${MAESTRO_EMAIL_2}" == "${MAESTRO_PM_EMAIL}" ]]; then
  echo "error: MAESTRO_EMAIL_2 must be a second Project Translator, not the PM." >&2
  echo "Do not alias EMAIL_2 to MAESTRO_PM_EMAIL for ownership fixtures (#607)." >&2
  exit 1
fi

echo "Seeding ownership fixtures against API…"
# Prefer fluent-api#464 reset-selected to restore the claim chapter.
# ALLOW_CLAIM_ROTATE remains a local fallback when that endpoint 404s.
# --yes / MAESTRO_FIXTURE_CONFIRM=1 required so seed cannot silently rewrite
# a live project when someone points env at the wrong id.
MAESTRO_FIXTURE_ALLOW_CLAIM_ROTATE=1 \
MAESTRO_FIXTURE_CONFIRM=1 \
  node "${ROOT}/scripts/maestro-ownership-fixtures.mjs" seed --yes

STATE_FILE="${ROOT}/.maestro/fixtures/ownership-claim.state.json"
if [[ ! -f "${STATE_FILE}" ]]; then
  echo "error: ownership seed did not write ${STATE_FILE}" >&2
  exit 1
fi
# Seed is the source of the claim label and every role's chapter id.
# A stale id in .env.maestro must not outlive the chapter the seed just wrote.
STATE_EXPORTS="$(mktemp)"
node - "${STATE_FILE}" >"${STATE_EXPORTS}" <<'NODE'
const fs = require('fs');
const state = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const ids = state.chapterIds || {};
const pairs = [
  ['MAESTRO_FIXTURE_CLAIM_LABEL', state.roles && state.roles.claim],
  ['MAESTRO_FIXTURE_MINE_CHAPTER_ID', ids.mine],
  ['MAESTRO_FIXTURE_OTHER_CHAPTER_ID', ids.other],
  ['MAESTRO_FIXTURE_UNASSIGNED_CHAPTER_ID', ids.unassigned],
  ['MAESTRO_FIXTURE_CLAIM_CHAPTER_ID', ids.claim],
  ['MAESTRO_FIXTURE_CONFLICT_CHAPTER_ID', ids.conflict],
  ['MAESTRO_FIXTURE_OPEN_PEER_CHECK_CHAPTER_ID', ids.openPeerCheck],
];
const quote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";
for (const [key, value] of pairs) {
  const text = String(value ?? '').trim();
  const idKey = key.endsWith('_CHAPTER_ID');
  if (idKey ? !/^[1-9][0-9]*$/.test(text) : text.length === 0) {
    console.error('error: ownership seed state is missing ' + key);
    process.exit(1);
  }
  process.stdout.write('export ' + key + '=' + quote(text) + '\n');
}
NODE
# shellcheck source=/dev/null
source "${STATE_EXPORTS}"
rm -f "${STATE_EXPORTS}"
echo "Using seeded claim label: ${MAESTRO_FIXTURE_CLAIM_LABEL}"
echo "Using seeded claim chapter: ${MAESTRO_FIXTURE_CLAIM_CHAPTER_ID}"

echo "Verifying ownership fixtures against API…"
node "${ROOT}/scripts/maestro-ownership-fixtures.mjs" verify

# ownership-status-existing-session does not launch or log in. Run it after
# the other ownership flows so the app is already open and signed in.
# --flow-list cannot own this suite: the other flows launch with clearState,
# which ordered journeys reject.
set +e
bash "${ROOT}/scripts/maestro-test.sh" \
  --config .maestro/config.yaml \
  --include-tags ownership \
  --exclude-tags existing-session \
  .maestro \
  "$@"
suite_status=$?

echo "Running ownership-status-existing-session last…"
bash "${ROOT}/scripts/maestro-test.sh" \
  --config .maestro/config.yaml \
  .maestro/flows/ownership/ownership-status-existing-session.yaml \
  "$@"
status_flow=$?
set -e

if [[ "${suite_status}" -ne 0 ]]; then
  exit "${suite_status}"
fi
exit "${status_flow}"
