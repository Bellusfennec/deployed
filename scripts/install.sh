#!/usr/bin/env bash
set -euo pipefail

# One-command installer for deployed on Linux (Debian/Ubuntu)
# Usage: curl -fsSL <raw-url>/scripts/install.sh | sudo bash
# Reinstall from scratch: sudo bash scripts/install.sh --reinstall

assert_safe_dir() {
  local dir="$1"
  local name="$2"
  case "$dir" in
    ""|"/"|"/etc"|"/opt"|"/var"|"/var/lib"|"/usr"|"/root"|"/home"|"/tmp")
      echo "Error: refusing to remove unsafe $name path: '$dir'" >&2
      exit 1
      ;;
  esac
}

usage() {
  cat <<'EOF'
Usage: sudo bash install.sh [options]

Options:
  --reinstall, --fresh, --clean   Wipe existing deployed installation and reinstall from scratch
  -y, --yes                       Skip confirmation prompt for --reinstall
  -h, --help                      Show this help message

Environment variables:
  DEPLOYED_DIR         Install directory (default: /opt/deployed)
  DEPLOYED_CONFIG_DIR  Config directory (default: /etc/deployed)
  DEPLOYED_DATA_DIR    Data directory (default: /var/lib/deployed)
  DEPLOYED_USER        Service user (default: deployed)
  DEPLOYED_REPO        Git repo URL (default: https://github.com/Bellusfennec/deployed.git)
  DEPLOYED_REINSTALL   Set to 1 to behave like --reinstall
EOF
}

main() {
  local INSTALL_DIR="${DEPLOYED_DIR:-/opt/deployed}"
  local CONFIG_DIR="${DEPLOYED_CONFIG_DIR:-/etc/deployed}"
  local DATA_DIR="${DEPLOYED_DATA_DIR:-/var/lib/deployed}"
  local SERVICE_USER="${DEPLOYED_USER:-deployed}"
  local REPO_URL="${DEPLOYED_REPO:-https://github.com/Bellusfennec/deployed.git}"
  local REINSTALL="${DEPLOYED_REINSTALL:-0}"
  local ASSUME_YES=0

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --reinstall|--fresh|--clean)
        REINSTALL=1
        ;;
      -y|--yes)
        ASSUME_YES=1
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "Error: unknown option: $1" >&2
        usage >&2
        exit 2
        ;;
    esac
    shift
  done

  if [ "$(id -u)" -ne 0 ]; then
    echo "Error: please run as root (e.g. sudo bash install.sh)." >&2
    exit 1
  fi

  if [ "$REINSTALL" = "1" ]; then
    assert_safe_dir "$INSTALL_DIR" "DEPLOYED_DIR"
    assert_safe_dir "$CONFIG_DIR" "DEPLOYED_CONFIG_DIR"
    assert_safe_dir "$DATA_DIR" "DEPLOYED_DATA_DIR"

    echo "This will wipe the existing deployed installation and reinstall from scratch:"
    echo "  - systemd service : /etc/systemd/system/deployed.service"
    echo "  - CLI symlink     : /usr/local/bin/deployed"
    echo "  - sudoers rules   : /etc/sudoers.d/deployed, /etc/sudoers.d/deployed-*"
    echo "  - install dir     : $INSTALL_DIR"
    echo "  - config dir      : $CONFIG_DIR"
    echo "  - data dir        : $DATA_DIR"
    echo ""
    echo "Your project directories and nginx configs will NOT be touched."

    if [ "$ASSUME_YES" -ne 1 ]; then
      if [ ! -r /dev/tty ]; then
        echo "Error: no interactive TTY found; re-run with --yes to confirm." >&2
        exit 1
      fi
      local REPLY=""
      read -r -p "Wipe existing deployed installation and reinstall from scratch? [y/N] " REPLY </dev/tty
      case "$REPLY" in
        [yY]|[yY][eE][sS])
          ;;
        *)
          echo "Aborted."
          exit 0
          ;;
      esac
    fi

    echo "==> Removing existing deployed installation..."
    systemctl disable --now deployed 2>/dev/null || true
    rm -f /etc/systemd/system/deployed.service
    systemctl daemon-reload 2>/dev/null || true
    systemctl reset-failed deployed 2>/dev/null || true
    rm -f /usr/local/bin/deployed
    rm -f /etc/sudoers.d/deployed /etc/sudoers.d/deployed-*
    rm -rf "$INSTALL_DIR" "$CONFIG_DIR" "$DATA_DIR"
  fi

  echo "==> Checking prerequisites (node >= 22, git)..."
  if ! command -v node >/dev/null 2>&1; then
    echo "Error: Node.js 22+ is required. Install Node.js 22+ and re-run." >&2
    exit 1
  fi
  local NODE_MAJOR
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
  local SERVICE_GROUP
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
  local NODE_BIN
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
    sleep 1
    if systemctl is-active --quiet deployed; then
      echo ""
      echo "deployed is running!"
      echo "  Check status : systemctl status deployed"
      echo "  View logs    : journalctl -u deployed -f"
      echo "  Local URL    : http://127.0.0.1:6767/"
    else
      echo "" >&2
      echo "Error: deployed.service failed to stay active." >&2
      echo "  Check logs   : journalctl -u deployed -n 30 --no-pager" >&2
      exit 1
    fi
  else
    systemctl enable deployed
    echo ""
    echo "deployed is installed, but not started yet (missing $CONFIG_DIR/deployed.json)."
    echo "  1. Create config : sudo deployed init --config $CONFIG_DIR/deployed.json"
    echo "  2. Start service : sudo systemctl start deployed"
  fi
  echo "  Update later : sudo deployed update (or node $INSTALL_DIR/bin/deployed.mjs update)"
}

main "$@"
