#!/usr/bin/env bash
# Test branch only: one round of the move test on servers that stay installed.
# From the second round on it waits for the next push, brings both servers to
# that commit and moves a new website.
#
# Usage: round.sh <work folder> <php|node|docker> <round>
set -euo pipefail
WORK="$1"
WEBSITE="$2"
ROUND="$3"
BRANCH=site-move-test
on() { sudo ssh -i "${WORK}/key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=10 "root@$1" "${@:2}"; }
SERVERS="11.22.33.10 11.22.33.20"

update() {
  local address="$1" app="$2" root
  root="/home/panelavo/htdocs/panel.${address}.sslip.io"
  on "${address}" 'cat > /root/source.bundle' < /tmp/source.bundle
  on "${address}" "set -e; cd /root/panelavo; git fetch -q /root/source.bundle HEAD; git checkout -q --detach FETCH_HEAD; PANELAVO_BROKER_ONLY=true bash setup.sh </dev/null"
  [ "${app}" = 0 ] || on "${address}" "sudo -u panelavo -H NODE_EXTRA_CA_CERTS=/etc/ssl/move-test-ca.pem bash -c \"\$(cat /root/panelavo/scripts/self-update.sh)\" self-update.sh https://github.com/mehebub648/Panelavo.git ${BRANCH} ${root}; cat ${root}/.data/update-state.json; tail -n 5 ${root}/.data/update.log"
  on "${address}" 'for _ in $(seq 60); do curl -fsS http://127.0.0.1:10443/api/health/ready >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1'
}

if [ "${ROUND}" -gt 1 ]; then
  BEFORE="$(git rev-parse HEAD)"
  for _ in $(seq 540); do
    NOW="$(git ls-remote origin "refs/heads/${BRANCH}" | cut -f1)"
    [ -n "${NOW}" ] && [ "${NOW}" != "${BEFORE}" ] && break
    sleep 5
  done
  [ "${NOW}" != "${BEFORE}" ] || { echo "No new commit in 45 minutes."; exit 1; }
  git fetch -q origin "${BRANCH}"
  git checkout -q --detach FETCH_HEAD
  git log -1 --format='Round with %h %s'
  if git log -1 --format=%s | grep -c '\[stop\]' >/dev/null; then echo "Stopped by the commit."; exit 0; fi
  APP=0
  git diff --quiet "${BEFORE}" HEAD -- src package.json pnpm-lock.yaml next.config.ts || APP=1
  git bundle create /tmp/source.bundle HEAD >/dev/null 2>&1
  PIDS=""
  for address in ${SERVERS}; do update "${address}" "${APP}" > "/tmp/update-${address}.log" 2>&1 & PIDS="${PIDS} $!"; done
  FAILED=0
  for pid in ${PIDS}; do wait "${pid}" || FAILED=1; done
  if [ "${FAILED}" = 1 ]; then tail -n 40 /tmp/update-*.log; exit 1; fi
  echo "Both servers updated (panel: ${APP})."
fi

START="$(date -u '+%Y-%m-%d %H:%M:%S')"
CODE=0
sudo env MOVE_TAG="$([ "${ROUND}" = 1 ] || echo "-${ROUND}")" "$(command -v node)" scripts/site-move-e2e/move.mjs "${WORK}" "${WEBSITE}" 2>&1 || CODE=$?
[ "${CODE}" != 0 ] || exit 0
for address in ${SERVERS}; do
  echo "=== ${address} ==="
  on "${address}" "for log in \$(find /var/lib/panelavo/moves -name log -newermt '${START}'); do echo \"--- \$log\"; tail -n 150 \"\$log\"; done
    echo '--- journal'; journalctl --no-pager --since '${START}' -u 'panelavo-move-*' -u panelavo-broker -u nginx -u 'php*-fpm' | grep -v ' sudo\\[\\| su\\[\\|ssl_stapling\\|move-tend' | cut -c1-400 | tail -n 60
    echo '--- user services'; journalctl --no-pager --since '${START}' _SYSTEMD_USER_UNIT=docker.service | cut -c1-300 | tail -n 40
    echo '--- panel'; tail -n 60 /home/panelavo/.pm2/logs/panelavo-error.log | grep -v \"Let's Encrypt\\|    at \" | cut -c1-600
    echo '--- space'; df -h / | tail -n 1; free -m | sed -n 2p" 2>&1 || true
done
exit "${CODE}"
