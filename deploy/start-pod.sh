#!/usr/bin/env bash
# ==============================================================================
# GameCube-Manager - Podman Pod Deployment Script (Fedora / Bazzite / SteamOS)
# ==============================================================================
# Deploys GameCube-Manager, Headless qBittorrent, and Nginx SSL Reverse Proxy
# inside a shared, isolated Podman Pod.
# ==============================================================================

set -euo pipefail

POD_NAME="gamecube-pod"
WEB_CONTAINER="gamecube-web"
PROXY_CONTAINER="gamecube-proxy"
TORRENT_CONTAINER="gamecube-torrent"

# Ports
HTTP_PORT="${HTTP_PORT:-80}"
HTTPS_PORT="${HTTPS_PORT:-443}"
TORRENT_PORT="${TORRENT_PORT:-6882}"

# Auto-detect Steam userdata path on host
STEAM_USERDATA_PATH="${STEAM_USERDATA_PATH:-}"
if [ -z "$STEAM_USERDATA_PATH" ]; then
    if [ -d "${HOME}/.local/share/Steam/userdata" ]; then
        STEAM_USERDATA_PATH="/host_root${HOME}/.local/share/Steam/userdata"
    elif [ -d "/home/gamecube/.local/share/Steam/userdata" ]; then
        STEAM_USERDATA_PATH="/host_root/home/gamecube/.local/share/Steam/userdata"
    elif [ -d "/home/deck/.local/share/Steam/userdata" ]; then
        STEAM_USERDATA_PATH="/host_root/home/deck/.local/share/Steam/userdata"
    else
        STEAM_USERDATA_PATH="/host_root${HOME}/.local/share/Steam/userdata"
    fi
fi

# Auto-detect game downloads path on host (prefers fast secondary disk if mounted)
DOWNLOADS_DIR="${DOWNLOADS_DIR:-}"
if [ -z "$DOWNLOADS_DIR" ]; then
    if [ -d "/mnt/game_data" ] && [ -w "/mnt/game_data" ]; then
        mkdir -p "/mnt/game_data/Downloads"
        DOWNLOADS_DIR="/mnt/game_data/Downloads"
    else
        mkdir -p "${HOME}/Downloads"
        DOWNLOADS_DIR="${HOME}/Downloads"
    fi
fi

echo "==> Deploying GameCube-Manager Podman Pod..."
echo "    - HTTP Port:      ${HTTP_PORT}"
echo "    - HTTPS Port:     ${HTTPS_PORT}"
echo "    - Torrent Port:   ${TORRENT_PORT} (TCP/UDP)"
echo "    - Steam Userdata: ${STEAM_USERDATA_PATH}"
echo "    - Downloads Dir:  ${DOWNLOADS_DIR}"

# Stop and remove existing pod if running
data_volume=gamecube-data
cert_volume=gamecube-certs
profile_volume=gamecube-torrent-config
credential_volume=gamecube-credentials
for image in manager proxy torrent; do
    if ! podman image exists "localhost/gamecube-${image}:1.2.5"; then
        root=$(cd "$(dirname "$0")/.." && pwd)
        case "$image" in
            manager) context=$root ;;
            proxy) context="$root/deploy/nginx" ;;
            torrent) context="$root/deploy/qbittorrent" ;;
        esac
        podman build -t "localhost/gamecube-${image}:1.2.5" "$context"
    fi
done
if podman pod exists "${POD_NAME}"; then
    for spec in 'gamecube-web /app/backend/data data_volume' 'gamecube-torrent /config profile_volume' 'gamecube-proxy /etc/nginx/certs cert_volume' 'gamecube-web /run/gamecube credential_volume'; do
        read -r name target variable <<< "$spec"
        current=$(podman container inspect --format "{{range .Mounts}}{{if eq .Destination \"$target\"}}{{.Name}}{{end}}{{end}}" "$name")
        if [[ -z $current && $variable == credential_volume ]]; then continue; fi
        [[ -n $current ]] || { echo "Unexpected $target storage; previous pod retained." >&2; exit 1; }
        printf -v "$variable" '%s' "$current"
    done
    DOWNLOADS_DIR=$(podman container inspect --format '{{range .Mounts}}{{if eq .Destination "/downloads"}}{{.Source}}{{end}}{{end}}' "$TORRENT_CONTAINER")
    [[ -d $DOWNLOADS_DIR ]] || { echo 'Missing previous downloads directory' >&2; exit 1; }
    backup=$(mktemp -d "${HOME}/gamecube-rollback.XXXXXXXX")
    rollback_pod="gamecube-rollback-${backup##*.}"
    echo "==> Preparing rollback in $backup"
    podman pod stop "${POD_NAME}"
    original_removed=false
    rollback() {
        trap - EXIT
        if [[ $original_removed == true ]]; then
            if podman pod exists "$POD_NAME"; then podman pod rm -f "$POD_NAME"; fi
            podman pod start "$rollback_pod"
        else podman pod start "$POD_NAME"; fi
    }
    trap 'status=$?; if ((status)); then rollback; fi' EXIT
    for variable in data_volume cert_volume profile_volume credential_volume; do
        old_volume=${!variable}
        next_volume="gamecube-${variable}-${backup##*.}"
        podman volume create "$next_volume" >/dev/null
        if podman volume exists "$old_volume"; then podman volume export "$old_volume" | podman volume import "$next_volume" -; fi
        printf -v "$variable" '%s' "$next_volume"
    done
    # Keep old configuration and image IDs independently of mutable release tags.
    podman pod clone --name "$rollback_pod" "$POD_NAME"
    podman pod rm "${POD_NAME}"
    original_removed=true
fi

# Podman creates missing named volumes on the first run.

# 1. Create shared Pod with published external ports
echo "==> Creating Podman Pod '${POD_NAME}'..."
podman pod create \
    --name "${POD_NAME}" \
    -p "${HTTP_PORT}:80" \
    -p "${HTTPS_PORT}:443" \
    -p "${TORRENT_PORT}:6882" \
    -p "${TORRENT_PORT}:6882/udp"

# 2. Run GameCube-Manager Web Application inside the Pod
# Note: NO direct port publishing! Only accessible on localhost:3000 inside the pod.
echo "==> Starting web application container '${WEB_CONTAINER}'..."
podman run -d \
    --name "${WEB_CONTAINER}" \
    --pod "${POD_NAME}" \
    --restart=always \
    --security-opt label=disable \
    -v "/:/host_root:rslave" \
    -v "${data_volume}:/app/backend/data:rw" \
    -v "${credential_volume}:/run/gamecube:ro" \
    -v "${DOWNLOADS_DIR}:/downloads:rw" \
    -e PORT=3000 \
    -e HOST=127.0.0.1 \
    -e NODE_ENV=production \
    -e HOST_ROOT=/host_root \
    -e STEAM_USERDATA_PATH="${STEAM_USERDATA_PATH}" \
    -e QBITTORRENT_URL=http://127.0.0.1:8085 \
    localhost/gamecube-manager:1.2.5

# 3. Run Headless qBittorrent inside the Pod
echo "==> Starting Headless qBittorrent container '${TORRENT_CONTAINER}'..."
podman run -d \
    --name "${TORRENT_CONTAINER}" \
    --pod "${POD_NAME}" \
    --restart=always \
    --security-opt label=disable \
    -v "${DOWNLOADS_DIR}:/downloads:rw" \
    -v "${profile_volume}:/config:rw" \
    -v "${credential_volume}:/run/gamecube:rw" \
    localhost/gamecube-torrent:1.2.5

# 4. Run Nginx Reverse Proxy with SSL inside the Pod
echo "==> Starting Nginx SSL proxy container '${PROXY_CONTAINER}'..."
podman run -d \
    --name "${PROXY_CONTAINER}" \
    --pod "${POD_NAME}" \
    --restart=always \
    -v "${cert_volume}:/etc/nginx/certs:rw" \
    localhost/gamecube-proxy:1.2.5

health=$(curl --retry 15 --retry-all-errors --retry-delay 1 --fail --silent --show-error "http://127.0.0.1:${HTTP_PORT}/api/health")
[[ $health == *'"version":"1.2.5"'* ]] || { echo 'Unexpected release from proxy' >&2; exit 1; }
trap - EXIT

LAN_IP=$(hostname -I 2>/dev/null | awk '{print $1}' || echo "localhost")

echo ""
echo "=========================================================================="
echo "  🎮 GameCube-Manager Pod is up and running!"
echo "=========================================================================="
echo "  Web UI (HTTPS): https://${LAN_IP}:${HTTPS_PORT} (or https://localhost:${HTTPS_PORT})"
echo "  Web UI (HTTP):  http://${LAN_IP}:${HTTP_PORT} (auto-redirects to HTTPS)"
echo "  qBittorrent:    Managed internally via Web UI (proxied at /qbittorrent/)"
echo "  Downloads:      ${DOWNLOADS_DIR}"
echo "=========================================================================="
