#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="${ROOT}/scripts/self-update.sh"
BASH_BIN="$(command -v bash)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "${TEST_DIR}"' EXIT

# Execute the actual preflight in isolated PATHs, without running an update.
PREFLIGHT="$(sed -n '/^PM2_BIN=/,/^UNWRITABLE_DIR=/{ /^UNWRITABLE_DIR=/d; p; }' "${SCRIPT}")"
[ -n "${PREFLIGHT}" ]
for location in shared distribution; do
  mkdir "${TEST_DIR}/${location}"
  printf '#!/bin/sh\nexit 0\n' > "${TEST_DIR}/${location}/pm2"
  chmod 755 "${TEST_DIR}/${location}/pm2"
  resolved="$(PATH="${TEST_DIR}/${location}" "${BASH_BIN}" -c 'set -e; abort() { echo "$1" >&2; exit 42; }; eval "$1"; printf "%s" "$PM2_BIN"' test "${PREFLIGHT}")"
  [ "${resolved}" = "${TEST_DIR}/${location}/pm2" ]
done

mkdir "${TEST_DIR}/missing"
code=0
PATH="${TEST_DIR}/missing" "${BASH_BIN}" -c 'set -e; abort() { echo "$1" >&2; exit 42; }; eval "$1"' test "${PREFLIGHT}" 2>"${TEST_DIR}/error" || code=$?
[ "${code}" -eq 42 ]
grep -Fq 'PM2 is unavailable' "${TEST_DIR}/error"
# A run started by hand gets a fresh start time; a run the panel queued keeps
# the time the panel identifies it by.
WRITE_STATE="$(sed -n '/^write_state() {/,/^NODE$/p' "${SCRIPT}")"$'\n}'
[ -n "${WRITE_STATE}" ]
mkdir -p "${TEST_DIR}/state-app/.data"
printf '{"version":"9.9.9"}' > "${TEST_DIR}/state-app/package.json"
state_after() {
  printf '%s' "$1" > "${TEST_DIR}/state-app/.data/update-state.json"
  REPOSITORY=r BRANCH=b APP_ROOT="${TEST_DIR}/state-app" STATE_FILE="${TEST_DIR}/state-app/.data/update-state.json" \
    "${BASH_BIN}" -c 'eval "$1"; write_state updating' test "${WRITE_STATE}"
  node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).startedAt)' "${TEST_DIR}/state-app/.data/update-state.json"
}
stale="$(state_after '{"status":"complete","startedAt":"2020-01-01T00:00:00.000Z"}')"
[ "${stale}" != "2020-01-01T00:00:00.000Z" ]
node -e 'if (Date.now() - Date.parse(process.argv[1]) > 60000) process.exit(1)' "${stale}"
[ "$(state_after '{"status":"queued","startedAt":"2020-01-01T00:00:00.000Z"}')" = "2020-01-01T00:00:00.000Z" ]
grep -Fq '"${PM2_BIN}" save' "${SCRIPT}"
grep -Fq '"${PM2_BIN}" startOrReload "${APP_ROOT}/ecosystem.config.js" --only panelavo' "${SCRIPT}"
grep -Fq '/usr/bin/setsid' "${ROOT}/src/server/updates/panel-updater.ts"
grep -Fq 'http://127.0.0.1:10443/api/health/ready' "${SCRIPT}"
grep -Fq -- '--exclude .data --exclude .env.local' "${SCRIPT}"
grep -Fq 'write_journal activating' "${SCRIPT}"
grep -Fq 'panelavo-update-recover' "${ROOT}/setup.sh"
grep -Fq 'ExecStartPre=${UPDATE_RECOVERY_HELPER} prepare ${SITE_ROOT}' "${ROOT}/setup.sh"
grep -Fq 'ExecStartPost=${UPDATE_RECOVERY_HELPER} verify ${SITE_ROOT}' "${ROOT}/setup.sh"
grep -Fq 'TimeoutStartSec=300' "${ROOT}/setup.sh"
"${BASH_BIN}" -n "${ROOT}/scripts/panelavo-update-recover"
preflight_line="$(grep -n '^PM2_BIN=' "${SCRIPT}" | cut -d: -f1)"
clone_line="$(grep -n '^/usr/bin/git clone' "${SCRIPT}" | cut -d: -f1)"
[ "${preflight_line}" -lt "${clone_line}" ]
"${BASH_BIN}" "${ROOT}/scripts/test-self-update-recovery.sh"
echo 'Self-update PM2 preflight and reload checks passed.'
