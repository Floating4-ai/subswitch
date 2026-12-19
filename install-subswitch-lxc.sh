#!/usr/bin/env bash
# Proxmox LXC (Debian/Ubuntu) installer for SUB/SWITCH (zero Docker).
# Run as root inside the target LXC container.
set -euo pipefail

REPO_URL="${SUBSWITCH_REPO_URL:-https://github.com/Floating4-ai/subswitch}"
INSTALL_DIR="${SUBSWITCH_INSTALL_DIR:-/opt/subswitch}"
SERVICE_USER="${SUBSWITCH_USER:-subswitch}"
SERVICE_NAME="subswitch"

apt-get update -y
apt-get install -y curl git ca-certificates

# Verify Node.js >= 20 is installed (install Node.js 22.x via NodeSource first if needed)
if ! command -v node >/dev/null 2>&1; then
  echo "[subswitch] Node.js >= 20 is required but not installed." >&2
  echo "[subswitch] Install Node.js 22.x via NodeSource, then re-run this script." >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[subswitch] Found Node.js $(node -v), but Node.js >= 20 is required." >&2
  exit 1
fi

# Dedicated unprivileged system account
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi

# Fetch or update repository (zero npm install needed)
if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" pull --ff-only
else
  git clone "$REPO_URL" "$INSTALL_DIR"
fi

mkdir -p "$INSTALL_DIR/data"
if [ ! -f "$INSTALL_DIR/.env" ] && [ -f "$INSTALL_DIR/.env.example" ]; then
  cp "$INSTALL_DIR/.env.example" "$INSTALL_DIR/.env"
  chmod 600 "$INSTALL_DIR/.env"
fi

chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"

cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=SUB/SWITCH OpenAI-compatible LLM failover proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}
ExecStart=$(command -v node) src/server.mjs
Restart=always
RestartSec=5
Environment=NODE_ENV=production
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=${INSTALL_DIR}/data ${INSTALL_DIR}/.env

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now "$SERVICE_NAME"
echo "[subswitch] Running. Check status: systemctl status ${SERVICE_NAME}"
echo "[subswitch] Follow logs:          journalctl -u ${SERVICE_NAME} -f"
