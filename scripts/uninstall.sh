#!/usr/bin/env bash
set -euo pipefail

# Uninstall deployed safely from Linux (Debian/Ubuntu)
# Usage: sudo bash /opt/deployed/scripts/uninstall.sh [--keep-config] [--remove-nginx] [--remove-user] [--dry-run] [--yes]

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
Usage: sudo bash uninstall.sh [options]

Options:
  --keep-config   Remove service and code, keep config and data directories
  --remove-nginx  Also remove /etc/nginx/deployed configs and matching sites-enabled symlinks
  --remove-user   Also remove the service user (never removes root / UID >= 1000 without --yes)
  --dry-run       Show planned actions without modifying anything
  -y, --yes       Skip confirmation prompts
  -h, --help      Show this help message

Environment variables:
  DEPLOYED_DIR         Install directory (default: auto-detected or /opt/deployed)
  DEPLOYED_CONFIG_DIR  Config directory (default: auto-detected or /etc/deployed)
  DEPLOYED_DATA_DIR    Data directory (default: auto-detected or /var/lib/deployed)
  DEPLOYED_USER        Service user (default: auto-detected or deployed)
EOF
}

detect_existing() {
  local UNIT_FILE="/etc/systemd/system/deployed.service"
  DETECTED_DIR=""
  DETECTED_CONFIG=""
  DETECTED_USER=""
  DETECTED_DATA=""

  if [ -f "$UNIT_FILE" ]; then
    DETECTED_USER="$(sed -n 's/^User=//p' "$UNIT_FILE" | head -n 1 || true)"
    DETECTED_DIR="$(sed -n 's/^WorkingDirectory=//p' "$UNIT_FILE" | head -n 1 || true)"
    DETECTED_CONFIG="$(sed -n 's/.*--config[= ]\([^ "]*\).*/\1/p' "$UNIT_FILE" | head -n 1 || true)"
  fi
  local CFG_CHECK="${DETECTED_CONFIG:-/etc/deployed/deployed.json}"
  if [ -f "$CFG_CHECK" ] && command -v node >/dev/null 2>&1; then
    DETECTED_DATA="$(node -e "try{const c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));if(c.dataDir)console.log(c.dataDir)}catch{}" "$CFG_CHECK" 2>/dev/null || true)"
  fi
}

main() {
  detect_existing
  local KEEP_CONFIG=0
  local REMOVE_NGINX=0
  local REMOVE_USER=0
  local ASSUME_YES=0
  local DRY_RUN=0

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --keep-config) KEEP_CONFIG=1 ;;
      --remove-nginx) REMOVE_NGINX=1 ;;
      --remove-user) REMOVE_USER=1 ;;
      --dry-run) DRY_RUN=1 ;;
      -y|--yes) ASSUME_YES=1 ;;
      -h|--help) usage; exit 0 ;;
      *) echo "Error: unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
    shift
  done

  local INSTALL_DIR="${DEPLOYED_DIR:-${DETECTED_DIR:-/opt/deployed}}"
  local CONFIG_DIR="${DEPLOYED_CONFIG_DIR:-$(dirname "${DETECTED_CONFIG:-/etc/deployed/deployed.json}")}"
  local DATA_DIR="${DEPLOYED_DATA_DIR:-${DETECTED_DATA:-/var/lib/deployed}}"
  local SERVICE_USER="${DEPLOYED_USER:-${DETECTED_USER:-deployed}}"

  if [ "$DRY_RUN" -ne 1 ] && [ "$(id -u)" -ne 0 ]; then
    echo "Error: please run as root (e.g. sudo bash uninstall.sh)." >&2
    exit 1
  fi

  assert_safe_dir "$INSTALL_DIR" "DEPLOYED_DIR"
  if [ "$KEEP_CONFIG" -ne 1 ]; then
    assert_safe_dir "$CONFIG_DIR" "DEPLOYED_CONFIG_DIR"
    assert_safe_dir "$DATA_DIR" "DEPLOYED_DATA_DIR"
  fi

  local NGINX_LINKS=()
  if [ -d /etc/nginx/sites-enabled ]; then
    for link in /etc/nginx/sites-enabled/*; do
      [ -L "$link" ] || continue
      local target
      target="$(readlink -f "$link" 2>/dev/null || readlink "$link" || true)"
      case "$target" in
        /etc/nginx/deployed/*) NGINX_LINKS+=("$link") ;;
      esac
    done
  fi

  echo "This will remove deployed:"
  echo "  - systemd service : /etc/systemd/system/deployed.service"
  echo "  - CLI symlink     : /usr/local/bin/deployed"
  echo "  - sudoers rules   : /etc/sudoers.d/deployed, /etc/sudoers.d/deployed-*"
  echo "  - install dir     : $INSTALL_DIR"
  if [ "$KEEP_CONFIG" -eq 1 ]; then
    echo "  - keep config     : $CONFIG_DIR"
    echo "  - keep data       : $DATA_DIR"
  else
    echo "  - config dir      : $CONFIG_DIR"
    echo "  - data dir        : $DATA_DIR"
  fi
  if [ -d /etc/nginx/deployed ] || [ "${#NGINX_LINKS[@]}" -gt 0 ]; then
    echo "  - nginx configs   : /etc/nginx/deployed ${NGINX_LINKS[*]:-} $([ "$REMOVE_NGINX" -eq 1 ] && echo '(will remove)' || echo '(optional)')"
  fi
  if [ "$REMOVE_USER" -eq 1 ]; then
    echo "  - service user    : $SERVICE_USER"
  fi
  echo ""
  echo "Your project directories will NOT be touched."

  if [ "$DRY_RUN" -eq 1 ]; then
    echo ""
    echo "[dry-run] No changes were made."
    exit 0
  fi

  if [ -d "$DATA_DIR/projects" ] && grep -rqs '"status"[[:space:]]*:[[:space:]]*"running"' "$DATA_DIR/projects"/*/runs/*.json 2>/dev/null; then
    echo "Warning: one or more deploys appear to be currently running!"
    if [ "$ASSUME_YES" -ne 1 ] && [ -r /dev/tty ]; then
      local ACT=""
      read -r -p "Action: [w]ait until finished, [f]orce stop, [a]bort [w]: " ACT </dev/tty
      case "${ACT:-w}" in
        [aA]*) echo "Aborted."; exit 0 ;;
        [fF]*) ;;
        *)
          echo "Waiting for active deploy(s) to finish..."
          while grep -rqs '"status"[[:space:]]*:[[:space:]]*"running"' "$DATA_DIR/projects"/*/runs/*.json 2>/dev/null; do sleep 2; done
          ;;
      esac
    fi
  fi

  if [ "$ASSUME_YES" -ne 1 ]; then
    if [ ! -r /dev/tty ]; then
      echo "Error: no interactive TTY found; re-run with --yes to confirm." >&2
      exit 1
    fi
    if [ "$KEEP_CONFIG" -eq 1 ]; then
      local REPLY=""
      read -r -p "Remove service and code while keeping config/data? [y/N] " REPLY </dev/tty
      case "$REPLY" in [yY]|[yY][eE][sS]) ;; *) echo "Aborted."; exit 0 ;; esac
    else
      local CONFIRM=""
      read -r -p 'Type "delete" to confirm permanent removal of deployed, its config, and data: ' CONFIRM </dev/tty
      if [ "$CONFIRM" != "delete" ]; then echo "Aborted."; exit 0; fi
    fi
  fi

  if [ "$REMOVE_NGINX" -ne 1 ] && [ "$ASSUME_YES" -ne 1 ] && [ -r /dev/tty ] && { [ -d /etc/nginx/deployed ] || [ "${#NGINX_LINKS[@]}" -gt 0 ]; }; then
    local NG_ANS=""
    read -r -p "Also remove detected deployed nginx configs and reload nginx? [y/N] " NG_ANS </dev/tty
    case "$NG_ANS" in [yY]|[yY][eE][sS]) REMOVE_NGINX=1 ;; esac
  fi

  echo "==> Stopping and removing systemd service..."
  systemctl disable --now deployed 2>/dev/null || true
  rm -f /etc/systemd/system/deployed.service
  systemctl daemon-reload 2>/dev/null || true
  systemctl reset-failed deployed 2>/dev/null || true

  echo "==> Removing files and sudoers rules..."
  rm -f /usr/local/bin/deployed
  rm -f /etc/sudoers.d/deployed /etc/sudoers.d/deployed-*
  rm -rf "$INSTALL_DIR"
  if [ "$KEEP_CONFIG" -ne 1 ]; then
    rm -rf "$CONFIG_DIR" "$DATA_DIR"
  fi

  if [ "$REMOVE_NGINX" -eq 1 ]; then
    if [ "${#NGINX_LINKS[@]}" -gt 0 ]; then
      for link in "${NGINX_LINKS[@]}"; do
        [ -n "$link" ] && rm -f "$link"
      done
    fi
    rm -rf /etc/nginx/deployed
    if command -v nginx >/dev/null 2>&1; then
      if nginx -t; then
        systemctl reload nginx 2>/dev/null || true
      else
        echo "Warning: nginx -t failed after removing configs. Run 'sudo nginx -t' to inspect."
      fi
    fi
  fi

  if [ "$REMOVE_USER" -eq 1 ] && id "$SERVICE_USER" >/dev/null 2>&1; then
    local USER_UID
    USER_UID="$(id -u "$SERVICE_USER")"
    local OTHER_UNITS=""
    if [ -d /etc/systemd/system ]; then
      OTHER_UNITS="$(grep -l "^[[:space:]]*User=$SERVICE_USER[[:space:]]*$" /etc/systemd/system/*.service 2>/dev/null | grep -v '/deployed.service$' || true)"
    fi
    if [ "$SERVICE_USER" = "root" ] || [ "$USER_UID" -eq 0 ]; then
      echo "==> Skipping user removal for root ($SERVICE_USER)."
    elif [ "$ASSUME_YES" -ne 1 ] && { [ "$USER_UID" -ge 1000 ] || [ -n "$OTHER_UNITS" ]; }; then
      echo "==> Skipping user removal for '$SERVICE_USER' (UID=$USER_UID, other units: ${OTHER_UNITS:-none})."
    else
      echo "==> Removing system user $SERVICE_USER..."
      userdel -r "$SERVICE_USER" 2>/dev/null || userdel "$SERVICE_USER" 2>/dev/null || true
    fi
  fi

  echo ""
  echo "deployed has been uninstalled."
}

main "$@"
