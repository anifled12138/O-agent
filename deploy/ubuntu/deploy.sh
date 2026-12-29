#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
app=/opt/agent-harness-v2
envfile=/etc/agent-harness-v2.env
service=agent-harness-v2
[[ "$(pwd -P)" != "$app" ]] || { echo 'Deploy from a separate checkout or extracted archive.' >&2; exit 1; }
node -e "if (typeof require('node:sqlite').backup !== 'function') throw Error('Use Node.js 22.16+');"
sudo apt-get update
sudo apt-get install -y bubblewrap rsync openssl fonts-noto-cjk
# Ubuntu's restricted user namespaces require a profile for the dedicated service executable.
if [[ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]] &&
   grep -qx 1 /proc/sys/kernel/apparmor_restrict_unprivileged_userns; then
  sudo install -m 0644 deploy/ubuntu/o-agent-node /etc/apparmor.d/o-agent-node
  sudo apparmor_parser -r /etc/apparmor.d/o-agent-node
fi
browser="${HARNESS_BROWSER_PATH:-/usr/bin/google-chrome}"
if [[ ! -x "$browser" ]]; then
  echo "Install Google Chrome or set HARNESS_BROWSER_PATH to a system Chromium executable" >&2
  exit 1
fi
if [[ "${1:-}" != --prebuilt ]]; then
  ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund
  npm run build
fi
test -f apps/server/dist/index.js
test -f apps/web/dist/index.html
id -u o-agent >/dev/null 2>&1 || sudo useradd --system --user-group --home-dir /var/lib/agent-harness-v2 --shell /usr/sbin/nologin o-agent
sudo install -d -m 0700 -o o-agent -g o-agent /var/backups/o-agent /var/lib/agent-harness-v2
if ! sudo test -e "$envfile"; then
  if sudo test -e /var/lib/agent-harness-v2/harness.db; then
    echo "Existing database found. Restore $envfile with the original master secret." >&2
    exit 1
  fi
  sudo install -m 0600 /dev/null "$envfile"
  sudo tee "$envfile" >/dev/null <<EOF
HARNESS_PORT=${HARNESS_PORT:-8787}
HARNESS_HOST=127.0.0.1
HARNESS_RUNTIME_KIND=cloud
HARNESS_DATA_DIR=/var/lib/agent-harness-v2
HARNESS_MASTER_SECRET=$(openssl rand -hex 32)
HARNESS_AUTH_TOKEN=$(openssl rand -hex 32)
HARNESS_BROWSER_PATH=$browser
EOF
fi
sudo chown root:root "$envfile"
sudo chmod 600 "$envfile"
sudo grep -q '^HARNESS_HOST=127.0.0.1$' "$envfile" || { echo "Review existing $envfile and bind to loopback first"; exit 1; }
sudo grep -q '^HARNESS_AUTH_TOKEN=.' "$envfile" || { echo "Set HARNESS_AUTH_TOKEN in $envfile"; exit 1; }
sudo grep -q '^HARNESS_BROWSER_PATH=.' "$envfile" || { echo "Set HARNESS_BROWSER_PATH in $envfile"; exit 1; }
# Stage without touching a running installation. Never copy local data, .git or environment files.
stage=$(sudo mktemp -d /opt/o-agent-build.XXXXXXXX)
sudo rsync -aR --chown=root:root --chmod=go-w,a+rX --exclude='.env*' --exclude='.git/' --exclude='*.log' --exclude='*.db*' \
  package*.json node_modules packages/*/package.json packages/*/dist apps/server/package.json \
  apps/server/dist apps/web/dist deploy "$stage/"
sudo install -m 0755 "$(command -v node)" "$stage/node"
sudo chmod 755 "$stage"
sudo install -m 0644 deploy/ubuntu/*.service deploy/ubuntu/*.timer /etc/systemd/system/
sudo systemctl daemon-reload
previous="$stage.previous"
if [[ -d "$app" ]]; then
  sudo systemctl stop "$service-backup.timer" "$service-backup.service" "$service"
  sudo mv "$app" "$previous"
fi
sudo mv "$stage" "$app"
sudo systemctl enable "$service" "$service-backup.timer"
if sudo systemctl is-failed --quiet "$service"; then sudo systemctl reset-failed "$service"; fi
if ! sudo systemctl restart "$service"; then
  sudo systemctl stop "$service"
  sudo mv "$app" "$stage.failed"
  if [[ -d "$previous" ]]; then
    sudo mv "$previous" "$app"
    sudo systemctl start "$service" "$service-backup.timer"
  fi
  echo "Startup probe failed. Inspect journalctl -u $service" >&2
  exit 1
fi
sudo systemctl start "$service-backup.service"
sudo systemctl restart "$service-backup.timer"
sudo systemctl is-active "$service" "$service-backup.timer"
echo "Verified cloud runtime and daily backup. Credentials are stored in $envfile."
