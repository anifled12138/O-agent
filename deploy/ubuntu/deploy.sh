#!/usr/bin/env bash
set -euo pipefail

# One-click Ubuntu 26.04 LTS Cloud Runtime Setup for O-Agent Harness V2
# Optimized for 4 vCPU / 3.6 GiB RAM VPS (avoids ports 21115-21119)

APP_DIR="/opt/agent-harness-v2"
DATA_DIR="/var/lib/agent-harness-v2"
SERVICE_PORT="${HARNESS_PORT:-8787}"

echo "[1/5] Checking Node.js 22+ ..."
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node -v

echo "[2/5] Preparing directories..."
sudo mkdir -p "$APP_DIR" "$DATA_DIR"
sudo chown -R "$USER:$USER" "$APP_DIR" "$DATA_DIR"

echo "[3/5] Installing & building Monorepo..."
cd "$APP_DIR"
npm install --no-audit --no-fund
npm run build

echo "[4/5] Writing systemd service unit..."
ENV_FILE="/etc/agent-harness-v2.env"
if [ ! -f "$ENV_FILE" ]; then
  GENERATED_SECRET="$(openssl rand -hex 24)"
  sudo tee "$ENV_FILE" >/dev/null <<EOF
HARNESS_PORT=${SERVICE_PORT}
HARNESS_HOST=0.0.0.0
HARNESS_RUNTIME_KIND=cloud
HARNESS_RUNTIME_ID=node_cloud_ubuntu
HARNESS_RUNTIME_NAME=Cloud Server (1.15.153.41)
HARNESS_DATA_DIR=${DATA_DIR}
HARNESS_MASTER_SECRET=${GENERATED_SECRET}
# Uncomment to require Bearer Token login on public Web UI & Local Daemon WSS:
# HARNESS_AUTH_TOKEN=change-me-strong-token
EOF
  sudo chmod 600 "$ENV_FILE"
fi

sudo tee /etc/systemd/system/agent-harness-v2.service >/dev/null <<EOF
[Unit]
Description=O-Agent Harness V2 Cloud Control Plane & Runtime
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${USER}
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/bin/node --no-warnings ${APP_DIR}/apps/server/dist/index.js
Restart=always
RestartSec=3
MemoryMax=2G

[Install]
WantedBy=multi-user.target
EOF

echo "[5/5] Enabling & starting service..."
sudo systemctl daemon-reload
sudo systemctl enable --now agent-harness-v2
sleep 2
curl -fsS "http://127.0.0.1:${SERVICE_PORT}/api/v2/health"
echo ""
echo "Deployment complete! Open http://$(hostname -I | awk '{print $1}'):${SERVICE_PORT}"
