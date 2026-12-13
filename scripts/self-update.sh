#!/usr/bin/env bash
set -Eeuo pipefail

REPOSITORY="${1:-}"
BRANCH="${2:-main}"
APP_ROOT="${3:-}"
DATA_DIR="${PANEL_DATA_DIR:-${APP_ROOT}/.data}"
STATE_FILE="${DATA_DIR}/update-state.json"
LOG_FILE="${DATA_DIR}/update.log"
LOCK_DIR="${DATA_DIR}/update.lock"
RECOVERY_DIR="${DATA_DIR}/previous-release"
RECOVERY_NEXT_DIR="${DATA_DIR}/previous-release.next"
RECOVERY_JOURNAL="${DATA_DIR}/update-recovery.json"
TEMP_DIR=""
LOCK_ACQUIRED=false
ACTIVATED=false
BROKER_PATH="/usr/local/libexec/panelavo/panelavo-broker"
FAILURE_MESSAGE=""
PREVIOUS_COMMIT=""
PREVIOUS_VERSION=""
TARGET_COMMIT=""

mkdir -p "${DATA_DIR}"
# Every update appends its full build output. Keep the log bounded: past 2 MB
# the current log becomes update.log.1 (replacing the older copy).
if [ -f "${LOG_FILE}" ] && [ ! -L "${LOG_FILE}" ] && [ "$(stat -c %s "${LOG_FILE}" 2>/dev/null || echo 0)" -gt 2097152 ]; then
  mv -f "${LOG_FILE}" "${LOG_FILE}.1" || true
fi
exec >>"${LOG_FILE}" 2>&1
write_state() {
  STATUS="$1" ERROR_TEXT="${2:-}" REPOSITORY="${REPOSITORY}" BRANCH="${BRANCH}" APP_ROOT="${APP_ROOT}" STATE_FILE="${STATE_FILE}" node <<'NODE'
const fs = require('node:fs');
let old = {}; try { old = JSON.parse(fs.readFileSync(process.env.STATE_FILE, 'utf8')); } catch {}
let version = 'unknown'; try { version = JSON.parse(fs.readFileSync(process.env.APP_ROOT + '/package.json', 'utf8')).version; } catch {}
const next = { ...old, status: process.env.STATUS, currentVersion: version, repository: process.env.REPOSITORY, branch: process.env.BRANCH, logFile: process.env.APP_ROOT + '/.data/update.log' };
if (process.env.ERROR_TEXT) next.error = process.env.ERROR_TEXT; else delete next.error;
if (process.env.STATUS === 'updating') {
  // Keep the time only when the panel just queued this run: it identifies the
  // run by it. A run started by hand must not inherit an old run's time, or
  // the panel's one-hour stall check marks it failed at once.
  if (old.status !== 'queued' || !old.startedAt) next.startedAt = new Date().toISOString();
  delete next.completedAt; delete next.recoveryStatus; delete next.recoveryError;
}
if (process.env.STATUS === 'complete' || process.env.STATUS === 'failed') next.completedAt = new Date().toISOString();
fs.writeFileSync(process.env.STATE_FILE + '.tmp', JSON.stringify(next), { mode: 0o600 });
fs.renameSync(process.env.STATE_FILE + '.tmp', process.env.STATE_FILE);
NODE
}
cleanup() { [ -n "${TEMP_DIR}" ] && rm -rf "${TEMP_DIR}"; [ "${LOCK_ACQUIRED}" = true ] && { rm -f "${LOCK_DIR}/owner"; rmdir "${LOCK_DIR}" 2>/dev/null; } || true; }
# The lock records its worker's PID and boot. A worker killed by a reboot, an
# OOM kill or a power loss leaves the folder behind; it is reclaimed only when
# that worker is provably gone, never while it may still run.
lock_owner_gone() {
  local owner pid boot
  owner="$(cat "${LOCK_DIR}/owner" 2>/dev/null || true)"
  pid="${owner%% *}"; boot="${owner#* }"
  if [ -z "${owner}" ] || ! [[ "${pid}" =~ ^[0-9]+$ ]]; then
    # Older workers wrote no owner file, and v0.1.300-0.1.304 wrote no PID:
    # treat such a lock as stale after an hour.
    [ -n "$(find "${LOCK_DIR}" -maxdepth 0 -mmin +60 2>/dev/null)" ]
    return
  fi
  [ "${boot}" != "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" ] && return 0
  ! kill -0 "${pid}" 2>/dev/null
}
write_recovery_state() {
  STATUS="$1" ERROR_TEXT="$2" RECOVERY_STATUS="$3" RECOVERY_ERROR="${4:-}" INSTALLED_COMMIT="${5:-}" STATE_FILE="${STATE_FILE}" APP_ROOT="${APP_ROOT}" node <<'NODE'
const fs = require('node:fs');
let state = {}; try { state = JSON.parse(fs.readFileSync(process.env.STATE_FILE, 'utf8')); } catch {}
state.status = process.env.STATUS;
state.completedAt = new Date().toISOString();
state.error = process.env.ERROR_TEXT;
state.recoveryStatus = process.env.RECOVERY_STATUS;
if (process.env.RECOVERY_ERROR) state.recoveryError = process.env.RECOVERY_ERROR; else delete state.recoveryError;
if (process.env.INSTALLED_COMMIT) state.installedCommit = process.env.INSTALLED_COMMIT;
try { state.currentVersion = JSON.parse(fs.readFileSync(process.env.APP_ROOT + '/package.json', 'utf8')).version; } catch {}
delete state.previousPid;
fs.writeFileSync(process.env.STATE_FILE + '.tmp', JSON.stringify(state), { mode: 0o600 });
fs.renameSync(process.env.STATE_FILE + '.tmp', process.env.STATE_FILE);
NODE
}
write_journal() {
  JOURNAL_STATUS="$1" JOURNAL_ERROR="${2:-}" RECOVERY_JOURNAL="${RECOVERY_JOURNAL}" RECOVERY_DIR="${RECOVERY_DIR}" TARGET_COMMIT="${TARGET_COMMIT}" PREVIOUS_COMMIT="${PREVIOUS_COMMIT}" PREVIOUS_VERSION="${PREVIOUS_VERSION}" node <<'NODE'
const fs = require('node:fs');
const value = { status: process.env.JOURNAL_STATUS, recoveryPath: process.env.RECOVERY_DIR, targetCommit: process.env.TARGET_COMMIT || undefined, previousCommit: process.env.PREVIOUS_COMMIT || undefined, previousVersion: process.env.PREVIOUS_VERSION || undefined, updatedAt: new Date().toISOString() };
if (process.env.JOURNAL_ERROR) value.error = process.env.JOURNAL_ERROR;
fs.writeFileSync(process.env.RECOVERY_JOURNAL + '.tmp', JSON.stringify(value), { mode: 0o600 });
fs.renameSync(process.env.RECOVERY_JOURNAL + '.tmp', process.env.RECOVERY_JOURNAL);
NODE
}
panel_pid() { "${PM2_BIN}" pid panelavo 2>/dev/null | tail -n 1 | tr -d '[:space:]'; }
ready_payload_matches() {
  PAYLOAD="$1" EXPECTED_VERSION="$2" APP_ROOT="${APP_ROOT}" node <<'NODE'
const fs = require('node:fs');
const response = JSON.parse(process.env.PAYLOAD || '{}');
const version = JSON.parse(fs.readFileSync(process.env.APP_ROOT + '/package.json', 'utf8')).version;
if (response.status !== 'ready' || version !== process.env.EXPECTED_VERSION) process.exit(1);
NODE
}
wait_for_panel() {
  expected_version="$1" old_pid="$2" attempts="${3:-45}"
  for _attempt in $(seq 1 "${attempts}"); do
    current_pid="$(panel_pid || true)"
    if [[ "${current_pid}" =~ ^[1-9][0-9]*$ ]] && [ "${current_pid}" != "${old_pid}" ]; then
      if payload="$(/usr/bin/curl --silent --show-error --fail --max-time 3 http://127.0.0.1:10443/api/health/ready 2>/dev/null)"; then
        if ready_payload_matches "${payload}" "${expected_version}"; then
          return 0
        fi
      fi
    fi
    sleep 2
  done
  return 1
}
mark_update_complete() {
  INSTALLED_COMMIT="$1" STATE_FILE="${STATE_FILE}" APP_ROOT="${APP_ROOT}" node <<'NODE'
const fs = require('node:fs'); const state = JSON.parse(fs.readFileSync(process.env.STATE_FILE, 'utf8'));
state.installedCommit = process.env.INSTALLED_COMMIT; state.remoteCommit = process.env.INSTALLED_COMMIT;
state.status = 'complete'; state.completedAt = new Date().toISOString();
try {
  const installed = JSON.parse(fs.readFileSync(process.env.APP_ROOT + '/package.json', 'utf8'));
  state.currentVersion = installed.version;
  state.remoteVersion = installed.version;
  state.requiredBrokerProtocol = installed.panelavo?.brokerProtocolVersion;
} catch {}
delete state.error; delete state.notice; delete state.previousPid; delete state.recoveryStatus; delete state.recoveryError;
fs.writeFileSync(process.env.STATE_FILE + '.tmp', JSON.stringify(state), { mode: 0o600 });
fs.renameSync(process.env.STATE_FILE + '.tmp', process.env.STATE_FILE);
NODE
}
recover_previous_release() {
  original_error="${FAILURE_MESSAGE:-Update failed. Review ${LOG_FILE}.}"
  failed_pid="$(panel_pid || true)"
  trap - ERR TERM INT
  set +e
  echo "[$(date -Is)] Update activation failed; restoring the previous release"
  /usr/bin/rsync -a --checksum --no-owner --no-group --delete --exclude .git --exclude .data --exclude .env.local "${RECOVERY_DIR}/" "${APP_ROOT}/"
  restore_code=$?
  if [ "${restore_code}" -eq 0 ]; then
    "${PM2_BIN}" startOrReload "${APP_ROOT}/ecosystem.config.js" --only panelavo
    restore_code=$?
  fi
  if [ "${restore_code}" -eq 0 ]; then
    wait_for_panel "${PREVIOUS_VERSION}" "${failed_pid}"
    restore_code=$?
  fi
  if [ "${restore_code}" -eq 0 ]; then
    recovered_error="${original_error} The previous release was restored and is ready."
    write_journal recovered "${original_error}" || true
    write_recovery_state failed "${recovered_error}" recovered "" "${PREVIOUS_COMMIT}" || true
    return 0
  fi
  recovery_error="Automatic recovery failed. The preserved release remains at ${RECOVERY_DIR}. Review ${LOG_FILE} before changing the application files."
  write_journal recovery_failed "${recovery_error}" || true
  write_recovery_state failed "${original_error} ${recovery_error}" recovery_failed "${recovery_error}" "${PREVIOUS_COMMIT}" || true
  return 1
}
failed() { code=$?; if [ "${ACTIVATED}" = true ]; then recover_previous_release || true; else write_state failed "${FAILURE_MESSAGE:-Update failed. Review ${LOG_FILE}.}" || true; fi; cleanup; exit "$code"; }
abort() { FAILURE_MESSAGE="$1"; echo "$1"; return 1; }
trap failed ERR
trap cleanup EXIT
trap 'FAILURE_MESSAGE="The update worker was interrupted."; false' TERM INT

[[ "${REPOSITORY}" =~ ^https://[^[:space:]]+\.git$ ]] || abort "The configured update repository is invalid."
[[ "${BRANCH}" =~ ^[A-Za-z0-9._/-]+$ ]] || abort "The configured update branch is invalid."
[ -d "${APP_ROOT}/.data" ] && [ -f "${APP_ROOT}/package.json" ] || abort "The Panelavo application root is invalid."
if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
  if lock_owner_gone; then
    echo "[$(date -Is)] Reclaiming the lock of an update worker that no longer runs."
    rm -f "${LOCK_DIR}/owner"; rmdir "${LOCK_DIR}" 2>/dev/null || true
  fi
  if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
    # Another worker owns both the lock and the shared state. Do not replace its
    # status with a failure from this redundant worker.
    echo "An update is already running."
    exit 1
  fi
fi
LOCK_ACQUIRED=true
echo "$$ $(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" > "${LOCK_DIR}/owner"
write_state updating
PM2_BIN="$(command -v pm2)" \
  || abort "PM2 is unavailable to the panel site user. Run 'sudo bash setup.sh' from a trusted checkout before updating."
[ -x "${PM2_BIN}" ] \
  || abort "PM2 is not executable by the panel site user. Run 'sudo bash setup.sh' from a trusted checkout before updating."
UNWRITABLE_DIR="$(find "${APP_ROOT}" -path "${APP_ROOT}/.data" -prune -o -type d ! -writable -print -quit 2>/dev/null)" \
  || abort "Panelavo could not verify application directory permissions. Run 'sudo bash setup.sh' from a trusted checkout before updating."
[ -z "${UNWRITABLE_DIR}" ] \
  || abort "Panelavo application files are not writable by the panel site user. Run 'sudo bash setup.sh' from a trusted checkout before updating."
[ -x /usr/bin/setsid ] || abort "The update worker cannot detach safely because /usr/bin/setsid is unavailable."
[ -x /usr/bin/curl ] || abort "The update worker cannot verify readiness because /usr/bin/curl is unavailable."
if [ -f "${RECOVERY_JOURNAL}" ]; then
  RECOVERY_JOURNAL_STATUS="$(RECOVERY_JOURNAL="${RECOVERY_JOURNAL}" node -e 'const fs=require("node:fs"); try { process.stdout.write(JSON.parse(fs.readFileSync(process.env.RECOVERY_JOURNAL,"utf8")).status || "invalid") } catch { process.stdout.write("invalid") }')"
  if [ "${RECOVERY_JOURNAL_STATUS}" != complete ] && [ "${RECOVERY_JOURNAL_STATUS}" != recovered ]; then
    abort "A previous update left recovery status '${RECOVERY_JOURNAL_STATUS}'. Preserve ${RECOVERY_DIR} and inspect ${RECOVERY_JOURNAL} before retrying."
  fi
fi
TEMP_DIR="$(mktemp -d "${DATA_DIR}/update.XXXXXX")"
SOURCE="${TEMP_DIR}/source"
echo "[$(date -Is)] Fetching ${REPOSITORY} (${BRANCH})"
/usr/bin/git clone --depth 1 --single-branch --branch "${BRANCH}" -- "${REPOSITORY}" "${SOURCE}"
[ "$(node -p "require('${SOURCE}/package.json').name")" = "panelavo" ] || abort "The configured repository is not a Panelavo release."
[ -f "${SOURCE}/ecosystem.config.js" ] && [ -f "${SOURCE}/pnpm-lock.yaml" ] || abort "The release is missing required Panelavo application files."
COMMIT="$(/usr/bin/git -C "${SOURCE}" rev-parse HEAD)"
TARGET_COMMIT="${COMMIT}"
CURRENT_VERSION="$(node -p "require('${APP_ROOT}/package.json').version ?? ''")"
PREVIOUS_VERSION="${CURRENT_VERSION}"
PREVIOUS_COMMIT="$(STATE_FILE="${STATE_FILE}" node -e 'const fs=require("node:fs"); try { process.stdout.write(JSON.parse(fs.readFileSync(process.env.STATE_FILE,"utf8")).installedCommit || "") } catch {}')"
RELEASE_VERSION="$(node -p "require('${SOURCE}/package.json').version ?? ''")"
VERSION_RELATION="$(CURRENT_VERSION="${CURRENT_VERSION}" RELEASE_VERSION="${RELEASE_VERSION}" node <<'NODE'
const pattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const current = pattern.exec(process.env.CURRENT_VERSION || '');
const release = pattern.exec(process.env.RELEASE_VERSION || '');
if (!current || !release) process.exit(1);
for (let index = 1; index <= 3; index += 1) {
  const difference = Number(current[index]) - Number(release[index]);
  if (difference !== 0) {
    process.stdout.write(difference < 0 ? 'newer' : 'older');
    process.exit(0);
  }
}
process.stdout.write('same');
NODE
)" || abort "Panelavo could not compare the installed and repository release versions."
if [ "${VERSION_RELATION}" = "older" ]; then
  abort "The configured update repository offers v${RELEASE_VERSION}, older than installed v${CURRENT_VERSION}. Install latest will not downgrade Panelavo."
fi
if [ "${VERSION_RELATION}" = "same" ]; then
  abort "The repository commit differs but still declares installed version v${CURRENT_VERSION}. Publish it with a higher version before updating."
fi

# Host migrations are root-owned and never run from a configurable update
# repository. Refuse the release before build/deploy unless its required
# broker protocol is already installed and healthy.
EXPECTED_BROKER_PROTOCOL="$(node -p "require('${SOURCE}/package.json').panelavo?.brokerProtocolVersion ?? ''")"
CURRENT_BROKER_PROTOCOL="$(node -p "require('${APP_ROOT}/package.json').panelavo?.brokerProtocolVersion ?? ''")"
[[ "${EXPECTED_BROKER_PROTOCOL}" =~ ^[0-9]+$ ]] || abort "The release does not declare a valid broker protocol version."
[ -x "${BROKER_PATH}" ] || abort "This update requires the root-owned Panelavo broker. Run 'sudo bash setup.sh' from a trusted checkout before updating."
if ! BROKER_HEALTH="$(printf '{\"protocolVersion\":%s,\"action\":\"broker-health\"}' "${EXPECTED_BROKER_PROTOCOL}" | /usr/bin/sudo -n "${BROKER_PATH}")"; then
  if [[ "${BROKER_HEALTH}" == *'"code":"BROKER_PROTOCOL_MISMATCH"'* ]]; then
    INSTALLED_BROKER_PROTOCOL="$(BROKER_HEALTH="${BROKER_HEALTH}" node -e 'try { const value = JSON.parse(process.env.BROKER_HEALTH || "{}").data?.protocolVersion; if (Number.isInteger(value)) process.stdout.write(String(value)); } catch {}')"
    if [ -z "${INSTALLED_BROKER_PROTOCOL}" ] && [[ "${CURRENT_BROKER_PROTOCOL}" =~ ^[0-9]+$ ]] && [ "${CURRENT_BROKER_PROTOCOL}" != "${EXPECTED_BROKER_PROTOCOL}" ]; then
      if CURRENT_BROKER_HEALTH="$(printf '{\"protocolVersion\":%s,\"action\":\"broker-health\"}' "${CURRENT_BROKER_PROTOCOL}" | /usr/bin/sudo -n "${BROKER_PATH}")"; then
        INSTALLED_BROKER_PROTOCOL="$(BROKER_HEALTH="${CURRENT_BROKER_HEALTH}" node -e 'try { const value = JSON.parse(process.env.BROKER_HEALTH || "{}").data?.protocolVersion; if (Number.isInteger(value)) process.stdout.write(String(value)); } catch {}')"
      fi
    fi
    if [ -n "${INSTALLED_BROKER_PROTOCOL}" ]; then
      abort "Release v${RELEASE_VERSION} requires broker protocol ${EXPECTED_BROKER_PROTOCOL}, but protocol ${INSTALLED_BROKER_PROTOCOL} is installed. Run trusted 'sudo bash setup.sh' for this release first."
    fi
    abort "Release v${RELEASE_VERSION} requires broker protocol ${EXPECTED_BROKER_PROTOCOL}, but the installed broker could not be verified. Run trusted 'sudo bash setup.sh' for this release first."
  fi
  abort "The installed Panelavo broker is unavailable. Run 'sudo bash setup.sh' from a trusted checkout."
fi
FAILURE_MESSAGE="Release v${RELEASE_VERSION} requires a healthy broker protocol ${EXPECTED_BROKER_PROTOCOL}. Run trusted 'sudo bash setup.sh' for this release first."
BROKER_HEALTH="${BROKER_HEALTH}" EXPECTED_BROKER_PROTOCOL="${EXPECTED_BROKER_PROTOCOL}" RELEASE_VERSION="${RELEASE_VERSION}" node <<'NODE'
const result = JSON.parse(process.env.BROKER_HEALTH || '{}');
const data = result.data || {};
if (!result.ok || data.protocolVersion !== Number(process.env.EXPECTED_BROKER_PROTOCOL) || data.privileged !== true || data.cloudPanelAvailable !== true) {
  console.error(`Release v${process.env.RELEASE_VERSION} requires a healthy broker protocol ${process.env.EXPECTED_BROKER_PROTOCOL}. Run trusted sudo bash setup.sh for this release first.`);
  process.exit(1);
}
NODE
FAILURE_MESSAGE=""

echo "[$(date -Is)] Installing and building ${COMMIT}"
(cd "${SOURCE}" && npx -y pnpm@10.12.1 install --frozen-lockfile && npx -y pnpm@10.12.1 build)
echo "[$(date -Is)] Saving the previous working release"
rm -rf "${RECOVERY_NEXT_DIR}"
mkdir -m 700 "${RECOVERY_NEXT_DIR}"
# Next's build cache (.next/cache, about 1.5 GB) is not needed to run or roll
# back a release, so neither the rollback copy nor the live tree keeps it.
/usr/bin/rsync -a --no-owner --no-group --delete --exclude .git --exclude .data --exclude .env.local --exclude .next/cache "${APP_ROOT}/" "${RECOVERY_NEXT_DIR}/"
rm -rf "${RECOVERY_DIR}"
mv "${RECOVERY_NEXT_DIR}" "${RECOVERY_DIR}"
chmod 700 "${RECOVERY_DIR}"
write_journal prepared
OLD_PID="$(panel_pid)"
[[ "${OLD_PID}" =~ ^[1-9][0-9]*$ ]] || abort "Panelavo's running PM2 process could not be identified before activation."
echo "[$(date -Is)] Deploying staged build"
write_journal activating
ACTIVATED=true
rm -rf "${SOURCE}/.next/cache"
/usr/bin/rsync -a --no-owner --no-group --delete --exclude .git --exclude .data --exclude .env.local "${SOURCE}/" "${APP_ROOT}/"
STATE_FILE="${STATE_FILE}" APP_ROOT="${APP_ROOT}" node <<'NODE'
const fs = require('node:fs'); const state = JSON.parse(fs.readFileSync(process.env.STATE_FILE, 'utf8'));
state.status = 'reloading';
try { state.currentVersion = JSON.parse(fs.readFileSync(process.env.APP_ROOT + '/package.json', 'utf8')).version; } catch {}
delete state.recoveryStatus; delete state.recoveryError;
fs.writeFileSync(process.env.STATE_FILE + '.tmp', JSON.stringify(state), { mode: 0o600 });
fs.renameSync(process.env.STATE_FILE + '.tmp', process.env.STATE_FILE);
NODE
echo "[$(date -Is)] Reloading Panelavo"
"${PM2_BIN}" startOrReload "${APP_ROOT}/ecosystem.config.js" --only panelavo
FAILURE_MESSAGE="Release v${RELEASE_VERSION} did not become ready after reload."
wait_for_panel "${RELEASE_VERSION}" "${OLD_PID}"
# The new release is serving. Bookkeeping below must not roll it back.
ACTIVATED=false
FAILURE_MESSAGE=""
"${PM2_BIN}" save || echo "[$(date -Is)] pm2 save failed; the release is running but may not survive a reboot."
mark_update_complete "${COMMIT}"
write_journal complete
# Servers installed before log rotation existed, or refreshed only with the
# broker-only setup, never got it; PM2 logs then grow without bound.
if ! "${PM2_BIN}" describe pm2-logrotate >/dev/null 2>&1; then
  echo "[$(date -Is)] Installing PM2 log rotation"
  if "${PM2_BIN}" install pm2-logrotate >/dev/null 2>&1; then
    "${PM2_BIN}" set pm2-logrotate:max_size 20M >/dev/null 2>&1 || true
    "${PM2_BIN}" set pm2-logrotate:retain 14 >/dev/null 2>&1 || true
    "${PM2_BIN}" set pm2-logrotate:compress true >/dev/null 2>&1 || true
    "${PM2_BIN}" save >/dev/null 2>&1 || true
  else
    echo "[$(date -Is)] PM2 log rotation could not be installed; continuing."
  fi
fi
echo "[$(date -Is)] Panelavo v${RELEASE_VERSION} is ready"
