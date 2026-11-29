#!/usr/bin/env bash
# ==============================================================================
# GameCube-Manager - Uninstaller Script
# ==============================================================================
# Stops and removes systemd Quadlets and Podman containers.
# Leaves user downloads and Steam games intact.
# ==============================================================================

set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    exec sudo bash "$0" "$@"
fi

echo "==> Stopping system-wide GameCube-Manager systemd service..."
systemctl stop gamecube-pod.service gamecube-web.service gamecube-torrent.service gamecube-proxy.service 2>/dev/null || true

echo "==> Removing system-wide Quadlets (/etc/containers/systemd)..."
rm -f /etc/containers/systemd/gamecube.pod \
      /etc/containers/systemd/gamecube-web.container \
      /etc/containers/systemd/gamecube-torrent.container \
      /etc/containers/systemd/gamecube-proxy.container

echo "==> Removing any legacy user-level Quadlets..."
for home_dir in /home/* /root; do
    if [ -d "${home_dir}/.config/containers/systemd" ]; then
        rm -f "${home_dir}/.config/containers/systemd/gamecube"* 2>/dev/null || true
    fi
done

echo "==> Reloading systemd..."
systemctl daemon-reload

echo "==> Stopping and cleaning up any remaining Podman containers..."
if command -v podman >/dev/null 2>&1; then
    podman pod stop gamecube-pod 2>/dev/null || true
    podman pod rm -f gamecube-pod 2>/dev/null || true
    podman rm -f gamecube-web gamecube-torrent gamecube-proxy 2>/dev/null || true
fi

echo ""
echo "=========================================================================="
echo "  ✔ GameCube-Manager has been uninstalled."
echo "  (Your downloaded games in /mnt/game_data/Downloads and Steam library are preserved)"
echo "=========================================================================="
