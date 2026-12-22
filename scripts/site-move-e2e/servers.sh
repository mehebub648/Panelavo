#!/usr/bin/env bash
#
# Creates two disposable virtual servers with CloudPanel and Panelavo for the
# end-to-end test of moving websites (see .github/workflows/site-move.yml).
# Runs as root on a throwaway Linux machine with KVM, never on a real server.
#
# Usage: servers.sh <work folder> <repository>

set -euo pipefail

WORK="$(realpath "$1")"
REPOSITORY="$(realpath "$2")"
# Moves need public addresses. This range is never announced on the internet,
# and the network exists only inside this machine.
NETWORK=11.22.33
declare -A ADDRESS=([old]="${NETWORK}.10" [new]="${NETWORK}.20")
declare -A MAC=([old]=52:54:00:11:22:10 [new]=52:54:00:11:22:20)
IMAGE_URL=https://cloud-images.ubuntu.com/minimal/releases/noble/release/ubuntu-24.04-minimal-cloudimg-amd64.img
STORE=/var/lib/libvirt/images

[ "$(id -u)" = 0 ] || { echo "Run this as root." >&2; exit 1; }
[ ! -d /home/clp ] || { echo "This is a CloudPanel server. Use a throwaway machine." >&2; exit 1; }
[ -e /dev/kvm ] || { echo "This machine has no KVM." >&2; exit 1; }

# The disks of the servers grow while CloudPanel is installed.
FREE="$(df --output=avail -BG "${STORE}" | tail -n 1 | tr -dc 0-9)"
df -h "${STORE}"
[ "${FREE}" -ge 25 ] || { echo "The two servers need 25 GB in ${STORE}, and only ${FREE} GB are free." >&2; exit 1; }

on() { ssh -i "${WORK}/key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ServerAliveInterval=15 "root@${ADDRESS[$1]}" "${@:2}"; }

ssh-keygen -q -t ed25519 -N '' -f "${WORK}/key"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj '/CN=Panelavo move test' \
  -keyout "${WORK}/ca.key" -out "${WORK}/ca.pem" 2>/dev/null
openssl rand -hex 16 > "${WORK}/password"
git -C "${REPOSITORY}" bundle create "${WORK}/source.bundle" HEAD >/dev/null 2>&1

cat > "${WORK}/network.xml" <<EOF
<network>
  <name>move</name>
  <forward mode='nat'/>
  <bridge name='virbr-move'/>
  <ip address='${NETWORK}.1' netmask='255.255.255.0'>
    <dhcp>
      <range start='${NETWORK}.100' end='${NETWORK}.150'/>
      <host mac='${MAC[old]}' ip='${ADDRESS[old]}'/>
      <host mac='${MAC[new]}' ip='${ADDRESS[new]}'/>
    </dhcp>
  </ip>
</network>
EOF
virsh net-define "${WORK}/network.xml"
virsh net-start move
curl -fsSL --retry 3 -o "${STORE}/base.img" "${IMAGE_URL}"

for name in old new; do
  qemu-img create -q -f qcow2 -F qcow2 -b "${STORE}/base.img" "${STORE}/${name}.qcow2" 30G
  cat > "${WORK}/${name}.yaml" <<EOF
#cloud-config
hostname: ${name}
disable_root: false
users:
  - name: root
    ssh_authorized_keys: ["$(cat "${WORK}/key.pub")"]
EOF
  cloud-localds "${STORE}/${name}-seed.img" "${WORK}/${name}.yaml"
  virt-install --name "${name}" --memory 6144 --vcpus 2 --cpu host-passthrough --import --noautoconsole --graphics none \
    --os-variant ubuntu24.04 --network "network=move,mac=${MAC[$name]}" \
    --disk "${STORE}/${name}.qcow2,bus=virtio" --disk "${STORE}/${name}-seed.img,device=disk,format=raw"
done

provision() {
  local name="$1" address="${ADDRESS[$1]}" domain
  domain="panel.${address}.sslip.io"
  for _ in $(seq 60); do on "${name}" true 2>/dev/null && break; sleep 5; done
  on "${name}" 'cloud-init status --wait >/dev/null || true'
  on "${name}" 'cat > /root/source.bundle' < "${WORK}/source.bundle"
  on "${name}" 'cat > /root/password' < "${WORK}/password"
  # The machine is behind NAT: without the address services, the installer and
  # the panel take the address of the network card.
  on "${name}" bash -s <<'EOF'
set -euo pipefail
echo '127.0.0.1 api.ipify.org ipv4.icanhazip.com checkip.amazonaws.com' >> /etc/hosts
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl rsync cron >/dev/null
git clone -q /root/source.bundle /root/panelavo
cd /root/panelavo
PANEL_ADDRESS_MODE=sslip PANEL_BASE_DOMAIN=sslip.io ADMIN_USER=owner ADMIN_EMAIL=owner@example.com ADMIN_PASSWORD="$(cat /root/password)" \
  bash setup.sh </dev/null
EOF
  # Let's Encrypt cannot reach this network, so both panels trust our own CA.
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=${domain}" \
    -keyout "${WORK}/${name}.key" -out "${WORK}/${name}.csr" 2>/dev/null
  openssl x509 -req -days 2 -in "${WORK}/${name}.csr" -CA "${WORK}/ca.pem" -CAkey "${WORK}/ca.key" \
    -extfile <(printf 'subjectAltName=DNS:%s' "${domain}") -out "${WORK}/${name}.pem" 2>/dev/null
  on "${name}" 'cat > /root/panel.key' < "${WORK}/${name}.key"
  on "${name}" 'cat > /root/panel.pem' < "${WORK}/${name}.pem"
  on "${name}" 'cat > /etc/ssl/move-test-ca.pem' < "${WORK}/ca.pem"
  on "${name}" bash -s <<EOF
set -euo pipefail
clpctl site:install:certificate --domainName=${domain} --privateKey=/root/panel.key --certificate=/root/panel.pem
echo SERVER_PUBLIC_IP=${address} >> /home/panelavo/htdocs/${domain}/.env.local
su - panelavo -c 'NODE_EXTRA_CA_CERTS=/etc/ssl/move-test-ca.pem pm2 restart panelavo --update-env && pm2 save' >/dev/null
for _ in \$(seq 60); do curl -fsS http://127.0.0.1:10443/api/health/ready >/dev/null 2>&1 && exit 0; sleep 2; done
echo 'The panel did not start.' >&2; exit 1
EOF
}

provision old > "${WORK}/old.log" 2>&1 & OLD=$!
provision new > "${WORK}/new.log" 2>&1 & NEW=$!
FAILED=0
wait "${OLD}" || { FAILED=1; echo "--- old server ---"; tail -n 60 "${WORK}/old.log"; }
wait "${NEW}" || { FAILED=1; echo "--- new server ---"; tail -n 60 "${WORK}/new.log"; }
[ "${FAILED}" = 0 ] || exit 1
echo "Both servers run Panelavo."
