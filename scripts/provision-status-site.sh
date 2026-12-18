#!/usr/bin/env bash
# Serves this server's Panelavo status page on status.<IPv4>.sslip.io.
#
#   bash scripts/provision-status-site.sh [server-ipv4] [app-port]
#
# Run as root from the Panelavo source checkout. setup.sh runs it on new
# installs; on a server with live websites it is safe to run on its own: it
# only adds one Nginx vhost (validated before every reload, restored on
# failure), installs certbot when missing and issues one HTTP-01 certificate.
set -euo pipefail

HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
log() { echo "[status-site] $*"; }
die() { echo "[status-site] $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run as root."
SERVER_IP="${1:-$(curl -4 -fsS --max-time 10 https://api.ipify.org 2>/dev/null || true)}"
APP_PORT="${2:-10443}"
[[ "${SERVER_IP}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "Give the server's public IPv4 address."
[[ "${APP_PORT}" =~ ^[0-9]{2,5}$ ]] || die "Invalid panel port."
DOMAIN="status.${SERVER_IP}.sslip.io"
VHOST="/etc/nginx/sites-enabled/${DOMAIN}.conf"
TEMPLATE="${HERE}/status-site.nginx.conf"
[ -f "${TEMPLATE}" ] || die "${TEMPLATE} is missing."

render() { sed -e "s|@DOMAIN@|${DOMAIN}|g" -e "s|@APP_PORT@|${APP_PORT}|g" "${TEMPLATE}"; }

# Installs a vhost only if Nginx accepts it; otherwise puts the old one back.
install_vhost() {
  local backup=""
  if [ -f "${VHOST}" ]; then backup="$(mktemp)"; cp "${VHOST}" "${backup}"; fi
  cat > "${VHOST}"
  if nginx -t >/dev/null 2>&1; then
    systemctl reload nginx
    [ -z "${backup}" ] || rm -f "${backup}"
  else
    if [ -n "${backup}" ]; then cp "${backup}" "${VHOST}"; rm -f "${backup}"; else rm -f "${VHOST}"; fi
    die "Nginx rejected the ${DOMAIN} vhost; the previous configuration was kept."
  fi
}

install -d -m 0755 /var/www/letsencrypt
CERT="/etc/letsencrypt/live/${DOMAIN}/fullchain.pem"
if [ ! -f "${CERT}" ]; then
  log "Serving ${DOMAIN} over HTTP while its certificate is issued ..."
  render | sed '/# tls$/d' | install_vhost
  if ! command -v certbot >/dev/null 2>&1; then
    log "Installing certbot ..."
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q certbot >/dev/null
  fi
  certbot certonly --webroot -w /var/www/letsencrypt -d "${DOMAIN}" \
    --non-interactive --agree-tos --register-unsafely-without-email \
    --deploy-hook "systemctl reload nginx" >/dev/null \
    || die "certbot could not issue a certificate for ${DOMAIN}; the page stays on HTTP."
fi
render | install_vhost
log "Status page: https://${DOMAIN}/ (also http://, /health and /status.json)"
