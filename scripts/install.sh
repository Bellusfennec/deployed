#!/usr/bin/env bash
set -euo pipefail

# Smart installer/updater/repair/reinstall/uninstall for deployed on Linux (Debian/Ubuntu)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Bellusfennec/deployed/main/scripts/install.sh | sudo bash
#   sudo bash scripts/install.sh [--mode=install|update|repair|fresh|uninstall] [--dry-run] [--yes]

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
  --mode=MODE                   install | update | repair | fresh | uninstall
  --repair                      Alias for --mode=repair (keep config & data)
  --reinstall, --fresh, --clean Alias for --mode=fresh (wipe and reinstall from scratch)
  --user NAME                   Service user (default: auto-detected or 'deployed')
  --dry-run                     Show planned actions without modifying anything
  -y, --yes                     Skip confirmation prompts
  -h, --help                    Show this help message

Environment variables:
  DEPLOYED_DIR         Install directory (default: auto-detected or /opt/deployed)
  DEPLOYED_CONFIG_DIR  Config directory (default: auto-detected or /etc/deployed)
  DEPLOYED_DATA_DIR    Data directory (default: auto-detected or /var/lib/deployed)
  DEPLOYED_USER        Service user (default: auto-detected or deployed)
  DEPLOYED_REPO        Git repo URL (default: https://github.com/Bellusfennec/deployed.git)
  DEPLOYED_REINSTALL   Set to 1 to behave like --mode=fresh
EOF
}

detect_existing() {
  local UNIT_FILE="/etc/systemd/system/deployed.service"
  DETECTED_DIR=""
  DETECTED_CONFIG=""
  DETECTED_USER=""
  DETECTED_DATA=""
  INSTALLED=0

  if [ -f "$UNIT_FILE" ]; then
    INSTALLED=1
    DETECTED_USER="$(sed -n 's/^User=//p' "$UNIT_FILE" | head -n 1 || true)"
    DETECTED_DIR="$(sed -n 's/^WorkingDirectory=//p' "$UNIT_FILE" | head -n 1 || true)"
    DETECTED_CONFIG="$(sed -n 's/.*--config[= ]\([^ "]*\).*/\1/p' "$UNIT_FILE" | head -n 1 || true)"
  fi

  local CFG_CHECK="${DETECTED_CONFIG:-/etc/deployed/deployed.json}"
  if [ -f "$CFG_CHECK" ]; then
    if command -v node >/dev/null 2>&1; then
      DETECTED_DATA="$(node -e "try{const c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));if(c.dataDir)console.log(c.dataDir)}catch{}" "$CFG_CHECK" 2>/dev/null || true)"
    fi
  fi
}

print_panel_url() {
  local cfg_file="$1"
  local url="http://127.0.0.1:6767/"
  if [ -f "$cfg_file" ] && command -v node >/dev/null 2>&1; then
    url="$(node -e "try{const c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));const b=(c.basePath||'').replace(/^\/+|\/+$/g,'');const bp=b?'/'+b:'';const h=Array.isArray(c.allowedHosts)&&c.allowedHosts[0];console.log(h?'https://'+h+bp+'/':'http://'+(c.listen?.host||'127.0.0.1')+':'+(c.listen?.port||6767)+bp+'/')}catch{console.log('http://127.0.0.1:6767/')}" "$cfg_file" 2>/dev/null || echo "http://127.0.0.1:6767/")"
  fi
  echo "  Panel URL    : $url"
}

check_active_runs() {
  local data_dir="$1"
  local assume_yes="$2"
  local found=0
  if [ -d "$data_dir/projects" ]; then
    if grep -rqs '"status"[[:space:]]*:[[:space:]]*"running"' "$data_dir/projects"/*/runs/*.json 2>/dev/null; then
      found=1
    fi
  fi
  if [ "$found" -eq 0 ]; then
    return 0
  fi

  echo "Warning: one or more deploys appear to be currently running!"
  echo "Stopping mid-deploy can leave an application half-switched."
  if [ "$assume_yes" -eq 1 ] || [ ! -r /dev/tty ]; then
    return 0
  fi
  local ACT=""
  read -r -p "Action: [w]ait until finished, [f]orce stop, [a]bort [w]: " ACT </dev/tty
  case "${ACT:-w}" in
    [aA]*)
      echo "Aborted."
      exit 0
      ;;
    [fF]*)
      return 0
      ;;
    *)
      echo "Waiting for active deploy(s) to finish..."
      while grep -rqs '"status"[[:space:]]*:[[:space:]]*"running"' "$data_dir/projects"/*/runs/*.json 2>/dev/null; do
        sleep 2
      done
      echo "Active deploy(s) finished."
      ;;
  esac
}

ensure_prerequisites() {
  local assume_yes="$1"
  local dry_run="$2"
  local need_git=0
  local need_node=0

  command -v git >/dev/null 2>&1 || need_git=1
  if ! command -v node >/dev/null 2>&1; then
    need_node=1
  else
    local NODE_MAJOR
    NODE_MAJOR="$(node -e "console.log(process.versions.node.split('.')[0])")"
    if [ "$NODE_MAJOR" -lt 22 ]; then
      need_node=1
    fi
  fi

  if [ "$need_git" -eq 0 ] && [ "$need_node" -eq 0 ]; then
    return 0
  fi

  if [ "$dry_run" -eq 1 ]; then
    [ "$need_git" -eq 1 ] && echo "  [dry-run] Would prompt to install git"
    [ "$need_node" -eq 1 ] && echo "  [dry-run] Would prompt to install Node.js 22+"
    return 0
  fi

  if command -v apt-get >/dev/null 2>&1; then
    local MISSING=""
    [ "$need_git" -eq 1 ] && MISSING="git"
    [ "$need_node" -eq 1 ] && MISSING="${MISSING:+$MISSING, }Node.js 22"
    echo "Missing prerequisites: $MISSING"
    local DO_INSTALL=0
    if [ "$assume_yes" -eq 1 ]; then
      DO_INSTALL=1
    elif [ -r /dev/tty ]; then
      local ANS=""
      read -r -p "Install $MISSING automatically via apt-get? [Y/n] " ANS </dev/tty
      case "${ANS:-y}" in
        [yY]|[yY][eE][sS]) DO_INSTALL=1 ;;
      esac
    fi
    if [ "$DO_INSTALL" -eq 1 ]; then
      apt-get update
      apt-get install -y ca-certificates curl git
      if [ "$need_node" -eq 1 ]; then
        curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
        apt-get install -y nodejs
      fi
      return 0
    fi
  fi

  echo "Error: Node.js 22+ and git are required." >&2
  echo "  Debian/Ubuntu: sudo apt-get update && sudo apt-get install -y git curl && curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt-get install -y nodejs" >&2
  exit 1
}

write_systemd_unit() {
  local install_dir="$1"
  local config_file="$2"
  local service_user="$3"
  local service_group="$4"
  local node_bin
  node_bin="$(command -v node)"
  sed \
    -e "s|^User=.*|User=$service_user|" \
    -e "s|^Group=.*|Group=$service_group|" \
    -e "s|^WorkingDirectory=.*|WorkingDirectory=$install_dir|" \
    -e "s|^ExecStart=.*|ExecStart=$node_bin $install_dir/bin/deployed.mjs serve --config $config_file|" \
    "$install_dir/deploy/deployed.service" > /etc/systemd/system/deployed.service
  systemctl daemon-reload
}

main() {
  detect_existing

  local MODE=""
  local ASSUME_YES=0
  local DRY_RUN=0
  local CLI_USER=""
  local REPO_URL="${DEPLOYED_REPO:-https://github.com/Bellusfennec/deployed.git}"

  if [ "${DEPLOYED_REINSTALL:-0}" = "1" ]; then
    MODE="fresh"
  fi

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --mode=*)
        MODE="${1#--mode=}"
        ;;
      --repair)
        MODE="repair"
        ;;
      --reinstall|--fresh|--clean)
        MODE="fresh"
        ;;
      --user)
        shift
        CLI_USER="${1:-}"
        ;;
      --user=*)
        CLI_USER="${1#--user=}"
        ;;
      --dry-run)
        DRY_RUN=1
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

  local INSTALL_DIR="${DEPLOYED_DIR:-${DETECTED_DIR:-/opt/deployed}}"
  local CONFIG_FILE="${DETECTED_CONFIG:-/etc/deployed/deployed.json}"
  if [ -n "${DEPLOYED_CONFIG_DIR:-}" ]; then
    CONFIG_FILE="$DEPLOYED_CONFIG_DIR/deployed.json"
  fi
  local CONFIG_DIR
  CONFIG_DIR="$(dirname "$CONFIG_FILE")"
  local DATA_DIR="${DEPLOYED_DATA_DIR:-${DETECTED_DATA:-/var/lib/deployed}}"
  local SERVICE_USER="${CLI_USER:-${DEPLOYED_USER:-${DETECTED_USER:-deployed}}}"

  if [ "$MODE" != "uninstall" ] && [ -z "$CLI_USER" ] && [ -z "${DEPLOYED_USER:-}" ] && [ "$INSTALLED" -eq 0 ] && [ "$DRY_RUN" -ne 1 ] && [ "$ASSUME_YES" -ne 1 ] && [ -r /dev/tty ]; then
    local USER_ANS=""
    read -r -p "Service user [$SERVICE_USER]: " USER_ANS </dev/tty
    [ -n "$USER_ANS" ] && SERVICE_USER="$USER_ANS"
  fi

  case "$SERVICE_USER" in
    ''|*[!a-z0-9_-]*|[0-9-]*)
      if ! printf '%s' "$SERVICE_USER" | grep -Eq '^[a-z_][a-z0-9_-]*$'; then
        echo "Error: invalid service user name '$SERVICE_USER' (use lowercase letters, digits, '_' or '-')." >&2
        exit 2
      fi
      ;;
  esac

  if [ -f "$INSTALL_DIR/bin/deployed.mjs" ]; then
    INSTALLED=1
  fi

  if [ "$DRY_RUN" -ne 1 ] && [ "$(id -u)" -ne 0 ]; then
    echo "Error: please run as root (e.g. sudo bash install.sh)." >&2
    exit 1
  fi

  if [ -z "$MODE" ]; then
    if [ "$INSTALLED" -eq 1 ]; then
      if [ -r /dev/tty ] && [ "$ASSUME_YES" -ne 1 ]; then
        local STATE="inactive"
        systemctl is-active --quiet deployed 2>/dev/null && STATE="active"
        echo "Existing deployed installation detected:"
        echo "  - status       : $STATE"
        echo "  - install dir  : $INSTALL_DIR"
        echo "  - config file  : $CONFIG_FILE"
        echo "  - data dir     : $DATA_DIR"
        echo "  - service user : $SERVICE_USER"
        echo ""
        echo "Choose action:"
        echo "  1) Update (pull latest code, syntax-check, restart)"
        echo "  2) Repair (reinstall unit/symlink & fix permissions; keep config & data)"
        echo "  3) Reinstall from scratch (wipe all & fresh setup)"
        echo "  4) Uninstall deployed"
        echo "  5) Cancel"
        local CHOICE=""
        read -r -p "Choose [1-5] [1]: " CHOICE </dev/tty
        case "${CHOICE:-1}" in
          1) MODE="update" ;;
          2) MODE="repair" ;;
          3) MODE="fresh" ;;
          4) MODE="uninstall" ;;
          5) echo "Cancelled."; exit 0 ;;
          *) echo "Invalid choice." >&2; exit 2 ;;
        esac
      else
        MODE="update"
        echo "==> Existing installation detected; defaulting to --mode=update (use --mode=repair|fresh|uninstall to change)."
      fi
    else
      MODE="install"
    fi
  fi

  case "$MODE" in
    install|update|repair|fresh|uninstall) ;;
    *) echo "Error: unknown mode '$MODE'. Use install, update, repair, fresh, or uninstall." >&2; exit 2 ;;
  esac

  if [ "$MODE" = "uninstall" ]; then
    local UNINSTALL_ARGS=()
    [ "$ASSUME_YES" -eq 1 ] && UNINSTALL_ARGS+=("--yes")
    [ "$DRY_RUN" -eq 1 ] && UNINSTALL_ARGS+=("--dry-run")
    if [ -f "$INSTALL_DIR/bin/deployed.mjs" ] && command -v node >/dev/null 2>&1; then
      if [ -r /dev/tty ]; then
        exec node "$INSTALL_DIR/bin/deployed.mjs" uninstall "${UNINSTALL_ARGS[@]}" </dev/tty
      fi
      exec node "$INSTALL_DIR/bin/deployed.mjs" uninstall "${UNINSTALL_ARGS[@]}"
    elif [ -f "$INSTALL_DIR/scripts/uninstall.sh" ]; then
      if [ -r /dev/tty ]; then
        exec bash "$INSTALL_DIR/scripts/uninstall.sh" "${UNINSTALL_ARGS[@]}" </dev/tty
      fi
      exec bash "$INSTALL_DIR/scripts/uninstall.sh" "${UNINSTALL_ARGS[@]}"
    else
      echo "Error: cannot find deployed uninstall entry point." >&2
      exit 1
    fi
  fi

  echo "Plan (mode: $MODE):"
  echo "  - install dir  : $INSTALL_DIR"
  echo "  - config file  : $CONFIG_FILE"
  echo "  - data dir     : $DATA_DIR"
  echo "  - service user : $SERVICE_USER"
  if [ "$MODE" = "fresh" ]; then
    echo "  - WARNING      : wipes install/config/data/unit/sudoers before reinstalling"
    echo "  - preserved    : your project directories and nginx configs"
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    ensure_prerequisites "$ASSUME_YES" 1
    echo ""
    echo "[dry-run] No changes were made."
    exit 0
  fi

  if [ "$MODE" = "fresh" ]; then
    assert_safe_dir "$INSTALL_DIR" "DEPLOYED_DIR"
    assert_safe_dir "$CONFIG_DIR" "DEPLOYED_CONFIG_DIR"
    assert_safe_dir "$DATA_DIR" "DEPLOYED_DATA_DIR"
    check_active_runs "$DATA_DIR" "$ASSUME_YES"
    if [ "$ASSUME_YES" -ne 1 ]; then
      if [ ! -r /dev/tty ]; then
        echo "Error: no interactive TTY found; re-run with --yes to confirm." >&2
        exit 1
      fi
      local CONFIRM=""
      read -r -p 'Type "delete" to wipe existing deployed installation and reinstall from scratch: ' CONFIRM </dev/tty
      if [ "$CONFIRM" != "delete" ]; then
        echo "Aborted."
        exit 0
      fi
    fi
    echo "==> Removing existing deployed installation..."
    systemctl disable --now deployed 2>/dev/null || true
    rm -f /etc/systemd/system/deployed.service
    systemctl daemon-reload 2>/dev/null || true
    systemctl reset-failed deployed 2>/dev/null || true
    rm -f /usr/local/bin/deployed
    rm -f /etc/sudoers.d/deployed /etc/sudoers.d/deployed-*
    rm -rf "$INSTALL_DIR" "$CONFIG_DIR" "$DATA_DIR"
  elif [ "$MODE" = "install" ] && [ -f "$CONFIG_FILE" ] && [ "$ASSUME_YES" -ne 1 ] && [ -r /dev/tty ]; then
    local PROCEED=""
    read -r -p "Proceed? [Y/n] " PROCEED </dev/tty
    case "${PROCEED:-y}" in
      [yY]|[yY][eE][sS]) ;;
      *) echo "Aborted."; exit 0 ;;
    esac
  fi

  ensure_prerequisites "$ASSUME_YES" 0

  if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    echo "==> Creating system user $SERVICE_USER..."
    useradd --system --create-home --shell /bin/bash "$SERVICE_USER"
  fi
  local SERVICE_GROUP
  SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
  if getent group systemd-journal >/dev/null 2>&1; then
    usermod -aG systemd-journal "$SERVICE_USER" || true
  fi

  if [ "$MODE" = "update" ] && [ -d "$INSTALL_DIR/.git" ]; then
    echo "==> Updating deployed in $INSTALL_DIR..."
    node "$INSTALL_DIR/bin/deployed.mjs" update
    node "$INSTALL_DIR/bin/deployed.mjs" doctor --fix --config "$CONFIG_FILE" --user "$SERVICE_USER" 2>/dev/null || true
    echo "deployed updated!"
    print_panel_url "$CONFIG_FILE"
    exit 0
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

  if [ ! -f "$CONFIG_FILE" ]; then
    if [ -r /dev/tty ]; then
      echo "==> Running interactive setup wizard..."
      local INIT_ARGS=("--config" "$CONFIG_FILE")
      [ "$ASSUME_YES" -eq 1 ] && INIT_ARGS+=("--yes")
      DEPLOYED_USER="$SERVICE_USER" node "$INSTALL_DIR/bin/deployed.mjs" init "${INIT_ARGS[@]}" </dev/tty
      chown "$SERVICE_USER:$SERVICE_GROUP" "$CONFIG_FILE" 2>/dev/null || true
      chmod 600 "$CONFIG_FILE" 2>/dev/null || true
    else
      echo "==> No interactive TTY found; skipping wizard."
      echo "    Run: sudo deployed init --config $CONFIG_FILE"
    fi
  fi

  echo "==> Installing systemd unit..."
  write_systemd_unit "$INSTALL_DIR" "$CONFIG_FILE" "$SERVICE_USER" "$SERVICE_GROUP"

  if [ -f "$CONFIG_FILE" ]; then
    echo "==> Running doctor permission repair..."
    node "$INSTALL_DIR/bin/deployed.mjs" doctor --fix --config "$CONFIG_FILE" --user "$SERVICE_USER" || echo "Warning: doctor reported issues; run 'sudo deployed doctor --config $CONFIG_FILE' to inspect."
    systemctl enable --now deployed
    sleep 1
    if systemctl is-active --quiet deployed; then
      echo ""
      echo "deployed is running!"
      print_panel_url "$CONFIG_FILE"
      echo "  Check status : systemctl status deployed"
      echo "  View logs    : journalctl -u deployed -f"
    else
      echo "" >&2
      echo "Error: deployed.service failed to stay active." >&2
      echo "  Check logs   : journalctl -u deployed -n 30 --no-pager" >&2
      exit 1
    fi
  else
    systemctl enable deployed
    echo ""
    echo "deployed is installed, but not started yet (missing $CONFIG_FILE)."
    echo "  1. Create config : sudo deployed init --config $CONFIG_FILE"
    echo "  2. Start service : sudo systemctl start deployed"
  fi
  echo "  Manage later : sudo deployed reinstall | sudo deployed uninstall | sudo deployed update"
}

main "$@"
