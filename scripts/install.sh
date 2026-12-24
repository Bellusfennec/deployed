#!/usr/bin/env bash
set -euo pipefail

# One-command installer for deployed on Linux (Debian/Ubuntu)
# Usage: curl -fsSL <raw-url>/scripts/install.sh | sudo bash

INSTALL_DIR="${DEPLOYED_DIR:-/opt/deployed}"
CONFIG_DIR="${DEPLOYED_CONFIG_DIR:-/etc/deployed}"
DATA_DIR="${DEPLOYED_DATA_DIR:-/var/lib/deployed}"
SERVICE_USER="${DEPLOYED_USER:-deployed}"
REPO_URL="${DEPLOYED_REPO:-https://github.com/Bellusfennec/deployed.git}"

echo "==> Checking prerequisites (node >= 22, git)..."
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 22+ is required. Install Node.js 22+ and re-run." >&2
  exit 1
fi
NODE_MAJOR=$(node -e "console.log(process.versions.node.split('.')[0])")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Node.js 22+ is required (found $(node -v))." >&2
  exit 1
fi
command -v git >/dev/null 2>&1 || { echo "Error: git is required." >&2; exit 1; }

if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  echo "==> Creating system user $SERVICE_USER..."
  useradd --system --create-home --shell /bin/bash "$SERVICE_USER"
fi
SERVICE_GROUP="$(id -gn "$SERVICE_USER")"

if getent group systemd-journal >/dev/null 2>&1; then
  usermod -aG systemd-journal "$SERVICE_USER" || true
fi

echo "==> Installing deployed into $INSTALL_DIR..."
install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$INSTALL_DIR" "$DATA_DIR"
install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 750 "$CONFIG_DIR"

if [ -d "$INSTALL_DIR/.git" ]; then
  sudo -u "$SERVICE_USER" git -C "$INSTALL_DIR" pull --ff-only
else
  sudo -u "$SERVICE_USER" git clone "$REPO_URL" "$INSTALL_DIR"
fi

ln -sf "$INSTALL_DIR/bin/deployed.mjs" /usr/local/bin/deployed

if [ ! -f "$CONFIG_DIR/deployed.json" ]; then
  if [ -r /dev/tty ]; then
    echo "==> Running interactive setup wizard..."
    node "$INSTALL_DIR/bin/deployed.mjs" init --config "$CONFIG_DIR/deployed.json" </dev/tty
    chown "$SERVICE_USER:$SERVICE_GROUP" "$CONFIG_DIR/deployed.json"
    chmod 600 "$CONFIG_DIR/deployed.json"
  else
    echo "==> No interactive TTY found; skipping wizard."
    echo "    Run: sudo deployed init --config $CONFIG_DIR/deployed.json"
  fi
fi

echo "==> Installing systemd unit..."
NODE_BIN="$(command -v node)"
sed \
  -e "s|^User=.*|User=$SERVICE_USER|" \
  -e "s|^Group=.*|Group=$SERVICE_GROUP|" \
  -e "s|^WorkingDirectory=.*|WorkingDirectory=$INSTALL_DIR|" \
  -e "s|^ExecStart=.*|ExecStart=$NODE_BIN $INSTALL_DIR/bin/deployed.mjs serve --config $CONFIG_DIR/deployed.json|" \
  "$INSTALL_DIR/deploy/deployed.service" > /etc/systemd/system/deployed.service
systemctl daemon-reload

if [ -f "$CONFIG_DIR/deployed.json" ]; then
  systemctl enable --now deployed
  echo ""
  echo "deployed is running!"
  echo "  Check status : systemctl status deployed"
  echo "  View logs    : journalctl -u deployed -f"
  echo "  Local URL    : http://127.0.0.1:6767/"
else
  systemctl enable deployed
  echo ""
  echo "deployed is installed, but not started yet (missing $CONFIG_DIR/deployed.json)."
  echo "  1. Create config : sudo deployed init --config $CONFIG_DIR/deployed.json"
  echo "  2. Start service : sudo systemctl start deployed"
fi
echo "  Update later : sudo deployed update (or node $INSTALL_DIR/bin/deployed.mjs update)"
