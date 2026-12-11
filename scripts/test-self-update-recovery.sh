#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="${ROOT}/scripts/self-update.sh"
BOOT_RECOVERY="${ROOT}/scripts/panelavo-update-recover"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "${TEST_DIR}"' EXIT

# Exercise the recovery functions from the production script without cloning,
# building, reloading PM2, or binding the panel port.
FUNCTIONS="$(sed -n '/^write_recovery_state()/,/^failed()/p' "${SCRIPT}" | sed '$d')"
[ -n "${FUNCTIONS}" ]

make_fixture() {
  fixture="$1"
  mkdir -p "${fixture}/app/.data/previous-release" "${fixture}/app/.git" "${fixture}/bin"
  printf '{"version":"2.0.0","panelavo":{"brokerProtocolVersion":31}}\n' > "${fixture}/app/package.json"
  printf 'new\n' > "${fixture}/app/release.txt"
  printf 'secret\n' > "${fixture}/app/.env.local"
  printf 'runtime\n' > "${fixture}/app/.data/runtime.txt"
  printf 'git\n' > "${fixture}/app/.git/HEAD"
  printf '{"version":"1.0.0"}\n' > "${fixture}/app/.data/previous-release/package.json"
  printf 'module.exports={}\n' > "${fixture}/app/.data/previous-release/ecosystem.config.js"
  printf 'lockfileVersion: 9\n' > "${fixture}/app/.data/previous-release/pnpm-lock.yaml"
  printf 'old\n' > "${fixture}/app/.data/previous-release/release.txt"
  printf '{"status":"reloading","installedCommit":"old-commit","remoteCommit":"new-commit"}\n' > "${fixture}/app/.data/update-state.json"
  printf '#!/usr/bin/env bash\nif [ "$1" = pid ]; then printf "200\\n"; else exit "${PM2_TEST_EXIT:-0}"; fi\n' > "${fixture}/bin/pm2"
  chmod 755 "${fixture}/bin/pm2"
  printf '#!/usr/bin/env bash\nprintf "{\\"status\\":\\"ready\\"}\\n"\n' > "${fixture}/bin/curl"
  chmod 755 "${fixture}/bin/curl"
}

(
  fixture="${TEST_DIR}/lock-owned"
  make_fixture "${fixture}"
  mkdir "${fixture}/app/.data/update.lock"
  printf '{"status":"updating","startedAt":"active-worker"}\n' > "${fixture}/app/.data/update-state.json"
  before="$(cat "${fixture}/app/.data/update-state.json")"
  code=0
  PANEL_DATA_DIR="${fixture}/app/.data" "${BASH_BIN:-bash}" "${SCRIPT}" https://example.com/panelavo.git main "${fixture}/app" || code=$?
  [ "${code}" -ne 0 ]
  [ "$(cat "${fixture}/app/.data/update-state.json")" = "${before}" ] || {
    echo "A worker without the update lock changed the active worker's state." >&2
    exit 1
  }
)

(
  fixture="${TEST_DIR}/stale-journal"
  make_fixture "${fixture}"
  printf '{"status":"prepared","marker":"keep"}\n' > "${fixture}/app/.data/update-recovery.json"
  before="$(cat "${fixture}/app/.data/update-recovery.json")"
  code=0
  PATH="${fixture}/bin:${PATH}" PANEL_DATA_DIR="${fixture}/app/.data" "${BASH_BIN:-bash}" "${SCRIPT}" https://example.com/panelavo.git main "${fixture}/app" || code=$?
  [ "${code}" -ne 0 ]
  [ "$(cat "${fixture}/app/.data/update-recovery.json")" = "${before}" ] || {
    echo "An unfinished recovery journal was overwritten." >&2
    exit 1
  }
)

(
  fixture="${TEST_DIR}/payload"
  make_fixture "${fixture}"
  APP_ROOT="${fixture}/app"
  eval "${FUNCTIONS}"
  ready_payload_matches '{"status":"ready"}' '2.0.0'
  if ready_payload_matches '{"status":"not_ready"}' '2.0.0'; then
    echo "A rejected readiness payload was accepted." >&2
    exit 1
  fi
  if ready_payload_matches '{"status":"ready"}' '1.0.0'; then
    echo "A readiness response for the wrong release was accepted." >&2
    exit 1
  fi
)

(
  fixture="${TEST_DIR}/complete"
  make_fixture "${fixture}"
  APP_ROOT="${fixture}/app"
  STATE_FILE="${APP_ROOT}/.data/update-state.json"
  eval "${FUNCTIONS}"
  mark_update_complete new-commit
  STATE_FILE="${STATE_FILE}" node -e 'const fs=require("node:fs"); const s=JSON.parse(fs.readFileSync(process.env.STATE_FILE,"utf8")); if(s.status!=="complete"||s.installedCommit!=="new-commit"||s.remoteCommit!=="new-commit"||s.currentVersion!=="2.0.0"||s.remoteVersion!=="2.0.0"||s.requiredBrokerProtocol!==31)process.exit(1)'
)

(
  fixture="${TEST_DIR}/unchanged-pid"
  make_fixture "${fixture}"
  APP_ROOT="${fixture}/app"
  PM2_BIN="${fixture}/bin/pm2"
  eval "${FUNCTIONS}"
  sleep() { :; }
  if wait_for_panel '2.0.0' '200' 1; then
    echo "Readiness from the unchanged PM2 process was accepted." >&2
    exit 1
  fi
)

(
  fixture="${TEST_DIR}/recovered"
  make_fixture "${fixture}"
  APP_ROOT="${fixture}/app"
  DATA_DIR="${APP_ROOT}/.data"
  STATE_FILE="${DATA_DIR}/update-state.json"
  RECOVERY_DIR="${DATA_DIR}/previous-release"
  RECOVERY_JOURNAL="${DATA_DIR}/update-recovery.json"
  PM2_BIN="${fixture}/bin/pm2"
  PREVIOUS_VERSION="1.0.0"
  PREVIOUS_COMMIT="old-commit"
  TARGET_COMMIT="new-commit"
  FAILURE_MESSAGE="Release v2.0.0 did not become ready after reload."
  LOG_FILE="${DATA_DIR}/update.log"
  eval "${FUNCTIONS}"
  wait_for_panel() { return 0; }
  recover_previous_release
  [ "$(cat "${APP_ROOT}/release.txt")" = old ] || exit 1
  [ "$(cat "${APP_ROOT}/.env.local")" = secret ] || exit 1
  [ "$(cat "${DATA_DIR}/runtime.txt")" = runtime ] || exit 1
  [ "$(cat "${APP_ROOT}/.git/HEAD")" = git ] || exit 1
  [ -d "${RECOVERY_DIR}" ] || exit 1
  STATE_FILE="${STATE_FILE}" node -e 'const fs=require("node:fs"); const s=JSON.parse(fs.readFileSync(process.env.STATE_FILE,"utf8")); if(s.status!=="failed"||s.recoveryStatus!=="recovered"||s.installedCommit!=="old-commit"||s.currentVersion!=="1.0.0")process.exit(1)'
)

(
  fixture="${TEST_DIR}/recovery-failed"
  make_fixture "${fixture}"
  APP_ROOT="${fixture}/app"
  DATA_DIR="${APP_ROOT}/.data"
  STATE_FILE="${DATA_DIR}/update-state.json"
  RECOVERY_DIR="${DATA_DIR}/previous-release"
  RECOVERY_JOURNAL="${DATA_DIR}/update-recovery.json"
  PM2_BIN="${fixture}/bin/pm2"
  PREVIOUS_VERSION="1.0.0"
  PREVIOUS_COMMIT="old-commit"
  TARGET_COMMIT="new-commit"
  FAILURE_MESSAGE="Release v2.0.0 did not become ready after reload."
  LOG_FILE="${DATA_DIR}/update.log"
  eval "${FUNCTIONS}"
  wait_for_panel() { return 1; }
  if recover_previous_release; then
    echo "A failed recovery was reported as successful." >&2
    exit 1
  fi
  [ -d "${RECOVERY_DIR}" ] || exit 1
  STATE_FILE="${STATE_FILE}" JOURNAL="${RECOVERY_JOURNAL}" node -e 'const fs=require("node:fs"); const s=JSON.parse(fs.readFileSync(process.env.STATE_FILE,"utf8")); const j=JSON.parse(fs.readFileSync(process.env.JOURNAL,"utf8")); if(s.status!=="failed"||s.recoveryStatus!=="recovery_failed"||!s.recoveryError||j.status!=="recovery_failed")process.exit(1)'
)

(
  fixture="${TEST_DIR}/boot-recovery"
  make_fixture "${fixture}"
  printf '{"status":"activating","targetCommit":"new-commit","previousCommit":"old-commit"}\n' > "${fixture}/app/.data/update-recovery.json"
  PANEL_DATA_DIR="${fixture}/app/.data" "${BASH_BIN:-bash}" "${BOOT_RECOVERY}" prepare "${fixture}/app"
  [ "$(cat "${fixture}/app/release.txt")" = old ] || exit 1
  [ "$(cat "${fixture}/app/.env.local")" = secret ] || exit 1
  [ "$(cat "${fixture}/app/.data/runtime.txt")" = runtime ] || exit 1
  [ "$(cat "${fixture}/app/.git/HEAD")" = git ] || exit 1
  PANEL_DATA_DIR="${fixture}/app/.data" PANELAVO_RECOVERY_CURL_BIN="${fixture}/bin/curl" PANELAVO_RECOVERY_ATTEMPTS=1 \
    "${BASH_BIN:-bash}" "${BOOT_RECOVERY}" verify "${fixture}/app"
  JOURNAL="${fixture}/app/.data/update-recovery.json" STATE_FILE="${fixture}/app/.data/update-state.json" node -e 'const fs=require("node:fs"),j=JSON.parse(fs.readFileSync(process.env.JOURNAL,"utf8")),s=JSON.parse(fs.readFileSync(process.env.STATE_FILE,"utf8"));if(j.status!=="recovered"||s.recoveryStatus!=="recovered"||s.installedCommit!=="old-commit"||s.currentVersion!=="1.0.0")process.exit(1)'
  [ -d "${fixture}/app/.data/previous-release" ] || exit 1
)

(
  fixture="${TEST_DIR}/completed-before-journal"
  make_fixture "${fixture}"
  printf '{"status":"activating","targetCommit":"new-commit","previousCommit":"old-commit"}\n' > "${fixture}/app/.data/update-recovery.json"
  printf '{"status":"complete","installedCommit":"new-commit"}\n' > "${fixture}/app/.data/update-state.json"
  PANEL_DATA_DIR="${fixture}/app/.data" "${BASH_BIN:-bash}" "${BOOT_RECOVERY}" prepare "${fixture}/app"
  [ "$(cat "${fixture}/app/release.txt")" = new ] || exit 1
  JOURNAL="${fixture}/app/.data/update-recovery.json" node -e 'const fs=require("node:fs"),j=JSON.parse(fs.readFileSync(process.env.JOURNAL,"utf8"));if(j.status!=="complete")process.exit(1)'
)

(
  fixture="${TEST_DIR}/missing-active-manifest"
  make_fixture "${fixture}"
  rm "${fixture}/app/package.json"
  printf '{"status":"prepared","targetCommit":"new-commit","previousCommit":"old-commit"}\n' > "${fixture}/app/.data/update-recovery.json"
  PANEL_DATA_DIR="${fixture}/app/.data" "${BASH_BIN:-bash}" "${BOOT_RECOVERY}" prepare "${fixture}/app"
  [ -f "${fixture}/app/package.json" ] && [ "$(cat "${fixture}/app/release.txt")" = old ] || exit 1
  PANEL_DATA_DIR="${fixture}/app/.data" PANELAVO_RECOVERY_CURL_BIN="${fixture}/bin/curl" PANELAVO_RECOVERY_ATTEMPTS=1 \
    "${BASH_BIN:-bash}" "${BOOT_RECOVERY}" verify "${fixture}/app"
  JOURNAL="${fixture}/app/.data/update-recovery.json" node -e 'const fs=require("node:fs"),j=JSON.parse(fs.readFileSync(process.env.JOURNAL,"utf8"));if(j.status!=="recovered")process.exit(1)'
)

(
  fixture="${TEST_DIR}/invalid-boot-journal"
  make_fixture "${fixture}"
  printf '{"status":"unknown","marker":"keep"}\n' > "${fixture}/app/.data/update-recovery.json"
  before="$(cat "${fixture}/app/.data/update-recovery.json")"
  code=0
  PANEL_DATA_DIR="${fixture}/app/.data" "${BASH_BIN:-bash}" "${BOOT_RECOVERY}" prepare "${fixture}/app" || code=$?
  [ "${code}" -ne 0 ] && [ "$(cat "${fixture}/app/.data/update-recovery.json")" = "${before}" ] || exit 1
)

echo "Self-update readiness, completion, recovery, and preservation checks passed."
