#!/usr/bin/env bash
set -euo pipefail

# Uninstall deployed completely from Linux (Debian/Ubuntu)
# Usage: sudo bash /opt/deployed/scripts/uninstall.sh [--remove-user] [--yes]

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
  --remove-user   Also remove the service user (never removes root / UID 0)
  -y, --yes       Skip confirmation prompt
  -h, --help      Show this help message

Environment variables:
  DEPLOYED_DIR         Install directory (default: /opt/deployed)
  DEPLOYED_CONFIG_DIR  Config directory (default: /etc/deployed)
  DEPLOYED_DATA_DIR    Data directory (default: /var/lib/deployed)
  DEPLOYED_USER        Service user (default: deployed)
EOF
}

main() {
  local INSTALL_DIR="${DEPLOYED_DIR:-/opt/deployed}"
  local CONFIG_DIR="${DEPLOYED_CONFIG_DIR:-/etc/deployed}"
  local DATA_DIR="${DEPLOYED_DATA_DIR:-/var/lib/deployed}"
  local SERVICE_USER="${DEPLOYED_USER:-deployed}"
  local REMOVE_USER=0
  local ASSUME_YES=0

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --remove-user)
        REMOVE_USER=1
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
    echo "Error: please run as root (e.g. sudo bash uninstall.sh)." >&2
    exit 1
  fi

  assert_safe_dir "$INSTALL_DIR" "DEPLOYED_DIR"
  assert_safe_dir "$CONFIG_DIR" "DEPLOYED_CONFIG_DIR"
  assert_safe_dir "$DATA_DIR" "DEPLOYED_DATA_DIR"

  echo "This will completely remove deployed:"
  echo "  - systemd service : /etc/systemd/system/deployed.service"
  echo "  - CLI symlink     : /usr/local/bin/deployed"
  echo "  - sudoers rules   : /etc/sudoers.d/deployed, /etc/sudoers.d/deployed-*"
  echo "  - install dir     : $INSTALL_DIR"
  echo "  - config dir      : $CONFIG_DIR"
  echo "  - data dir        : $DATA_DIR"
  if [ "$REMOVE_USER" -eq 1 ]; then
    echo "  - service user    : $SERVICE_USER (if not root)"
  fi
  echo ""
  echo "Your project directories and nginx configs will NOT be touched."

  if [ "$ASSUME_YES" -ne 1 ]; then
    if [ ! -r /dev/tty ]; then
      echo "Error: no interactive TTY found; re-run with --yes to confirm." >&2
      exit 1
    fi
    local REPLY=""
    read -r -p "Continue? [y/N] " REPLY </dev/tty
    case "$REPLY" in
      [yY]|[yY][eE][sS])
        ;;
      *)
        echo "Aborted."
        exit 0
        ;;
    esac
  fi

  echo "==> Stopping and removing systemd service..."
  systemctl disable --now deployed 2>/dev/null || true
  rm -f /etc/systemd/system/deployed.service
  systemctl daemon-reload 2>/dev/null || true
  systemctl reset-failed deployed 2>/dev/null || true

  echo "==> Removing files and sudoers rules..."
  rm -f /usr/local/bin/deployed
  rm -f /etc/sudoers.d/deployed /etc/sudoers.d/deployed-*
  rm -rf "$INSTALL_DIR" "$CONFIG_DIR" "$DATA_DIR"

  if [ "$REMOVE_USER" -eq 1 ]; then
    if id "$SERVICE_USER" >/dev/null 2>&1; then
      local USER_UID
      USER_UID="$(id -u "$SERVICE_USER")"
      if [ "$SERVICE_USER" = "root" ] || [ "$USER_UID" -eq 0 ]; then
        echo "==> Skipping user removal for root ($SERVICE_USER)."
      else
        echo "==> Removing system user $SERVICE_USER..."
        userdel -r "$SERVICE_USER" 2>/dev/null || userdel "$SERVICE_USER" 2>/dev/null || true
      fi
    fi
  fi

  echo ""
  echo "deployed has been uninstalled."
  if [ -d /etc/nginx/deployed ]; then
    echo "Note: /etc/nginx/deployed was left untouched. Remove it manually if no longer needed."
  fi
}

main "$@"
