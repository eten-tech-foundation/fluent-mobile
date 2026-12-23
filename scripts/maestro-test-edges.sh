#!/usr/bin/env bash
# Edges lane. Logged-out flows first. The existing-session flows do not
# launch or log in, so they run only after login-happy-path leaves Home open.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

set +e
bash "${ROOT}/scripts/maestro-test.sh" \
  --config .maestro/config.yaml \
  --include-tags edges \
  --exclude-tags offline,permissions,fixture-blocked,existing-session \
  .maestro \
  "$@"
logged_out=$?

echo "Signing in, then running existing-session edges…"
bash "${ROOT}/scripts/maestro-test.sh" \
  --config .maestro/config.yaml \
  .maestro/flows/auth/login-happy-path.yaml
login_status=$?

signed_in=0
if [[ "${login_status}" -eq 0 ]]; then
  bash "${ROOT}/scripts/maestro-test.sh" \
    --config .maestro/config.yaml \
    .maestro/flows/edges/deep-link-signed-in.yaml \
    .maestro/flows/edges/settings-privacy-existing-session.yaml \
    .maestro/flows/edges/settings-terms-existing-session.yaml
  signed_in=$?
else
  signed_in="${login_status}"
fi
set -e

if [[ "${logged_out}" -ne 0 ]]; then
  exit "${logged_out}"
fi
exit "${signed_in}"
