#!/usr/bin/env bash
# ==============================================================================
# GameCube-Manager - Automated Production Installer (Fedora / Bazzite / SteamOS)
# ==============================================================================
# Deploys GameCube-Manager as a persistent systemd user service via Podman Quadlets.
# ==============================================================================

set -euo pipefail

# ANSI Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m' # No Color

echo -e "${CYAN}${BOLD}"
echo "  ██████╗  █████╗ ███╗   ███╗███████╗ ██████╗██╗   ██╗██████╗ ███████╗"
echo " ██╔════╝ ██╔══██╗████╗ ████║██╔════╝██╔════╝██║   ██║██╔══██╗██╔════╝"
echo " ██║  ███╗███████║██╔████╔██║█████╗  ██║     ██║   ██║██████╔╝█████╗  "
echo " ██║   ██║██╔══██║██║╚██╔╝██║██╔══╝  ██║     ██║   ██║██╔══██╗██╔══╝  "
echo " ╚██████╔╝██║  ██║██║ ╚═╝ ██║███████╗╚██████╗╚██████╔╝██████╔╝███████╗"
echo "  ╚═════╝ ╚═╝  ╚═╝╚═╝     ╚═╝╚══════╝ ╚═════╝ ╚═════╝ ╚═════╝ ╚══════╝"
echo -e "                   Steam Machine Control Center v1.2.5${NC}\n"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Require root privileges for system-wide systemd & Podman setup
if [ "$(id -u)" -ne 0 ]; then
    echo -e "${YELLOW}!${NC} System-wide installation requires root privileges. Elevating with sudo..."
    exec sudo bash "$0" "$@"
fi

# Detect the target non-root desktop user (Steam runs as this user, e.g. 'gamecube')
CURRENT_USER="${SUDO_USER:-}"
if [ -z "$CURRENT_USER" ] || [ "$CURRENT_USER" = "root" ]; then
    if [ -d "/home/gamecube" ]; then
        CURRENT_USER="gamecube"
    elif [ -d "/home/deck" ]; then
        CURRENT_USER="deck"
    else
        CURRENT_USER=$(who 2>/dev/null | awk '{print $1}' | head -n1 || true)
        [ -z "$CURRENT_USER" ] || [ "$CURRENT_USER" = "root" ] && CURRENT_USER=$(ls -1 /home 2>/dev/null | head -n1 || echo "gamecube")
    fi
fi

TARGET_UID="$(id -u "$CURRENT_USER" 2>/dev/null || echo "1000")"
TARGET_GID="$(id -g "$CURRENT_USER" 2>/dev/null || echo "1000")"
USER_HOME="$(eval echo "~$CURRENT_USER")"

source "$SCRIPT_DIR/deploy/scripts/upgrade-storage.sh"
exec 9>/run/gamecube-install.lock
flock -n 9 || { echo 'Another installer is running.' >&2; exit 1; }

# 1. Prerequisites Check
echo -e "${BLUE}==>${NC} ${BOLD}1. Checking prerequisites...${NC}"
if ! command -v podman >/dev/null 2>&1; then
    echo -e "${RED}[ERROR]${NC} Podman is required but not installed."
    echo "Install it via: sudo dnf install -y podman (Fedora) or use built-in Podman on Bazzite/SteamOS."
    exit 1
fi
PODMAN_VER="$(podman --version)"
echo -e "    ${GREEN}✔${NC} Found: ${PODMAN_VER}"

if ! command -v systemctl >/dev/null 2>&1; then
    echo -e "${RED}[ERROR]${NC} systemd is required for Quadlet auto-start."
    exit 1
fi
echo -e "    ${GREEN}✔${NC} systemd active (system-wide mode)"

# 2. System-wide Podman & Desktop User Info
echo -e "\n${BLUE}==>${NC} ${BOLD}2. Configuring system-wide environment (Steam user: ${CURRENT_USER}, UID: ${TARGET_UID})...${NC}"

# 3. Firewalld Check & Open Ports
if command -v firewall-cmd >/dev/null 2>&1 && sudo systemctl is-active --quiet firewalld; then
    echo -e "\n${BLUE}==>${NC} ${BOLD}3. Configuring Firewall (firewalld)...${NC}"
    sudo firewall-cmd --add-port=80/tcp --add-port=443/tcp --add-port=6882/tcp --add-port=6882/udp --permanent >/dev/null 2>&1 || true
    sudo firewall-cmd --reload >/dev/null 2>&1 || true
    echo -e "    ${GREEN}✔${NC} Ports 80, 443, 6882 (TCP/UDP) opened in firewall."
fi

# Build before changing services or desktop configuration. A failed build must
# leave the previous installation usable.
cd "$SCRIPT_DIR"
GIT_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
podman build --build-arg GIT_COMMIT="$GIT_COMMIT" --build-arg BUILD_DATE="$BUILD_DATE" -t localhost/gamecube-manager:1.2.5 .
if [[ $(podman run --rm --network none localhost/gamecube-manager:1.2.5 printenv GIT_COMMIT) != "$GIT_COMMIT" ]]; then
    echo 'Cached image has the wrong revision; rebuilding without the layer cache.' >&2
    podman build --no-cache --build-arg GIT_COMMIT="$GIT_COMMIT" --build-arg BUILD_DATE="$BUILD_DATE" -t localhost/gamecube-manager:1.2.5 .
    [[ $(podman run --rm --network none localhost/gamecube-manager:1.2.5 printenv GIT_COMMIT) == "$GIT_COMMIT" ]] || { echo 'Incorrect build revision; previous services retained.' >&2; exit 1; }
fi
podman build -t localhost/gamecube-torrent:1.2.5 deploy/qbittorrent
podman build -t localhost/gamecube-proxy:1.2.5 deploy/nginx

# 4. Seamless SteamOS / Gamescope Session Setup & Helper Script
echo -e "\n${BLUE}==>${NC} ${BOLD}4. Configuring Seamless SteamOS / Gamescope Session & Restart Helper...${NC}"

# Detect Gamescope session desktop file
GAMESCOPE_SESS=""
for sess in \
    "gamescope-session-steam.desktop" \
    "gamescope-wayland.desktop" \
    "gamescope-session.desktop" \
    "steam.desktop" \
    "steam-wayland.desktop" \
    "steamos.desktop" \
    "gamescope.desktop"; do
    if [ -f "/usr/share/wayland-sessions/${sess}" ] || [ -f "/usr/share/xsessions/${sess}" ]; then
        GAMESCOPE_SESS="${sess}"
        break
    fi
done
[ -z "$GAMESCOPE_SESS" ] && GAMESCOPE_SESS="gamescope-session-steam.desktop"

# Install helper script to /usr/local/bin/gamecube-restart-steam
if [ -f "${SCRIPT_DIR}/deploy/scripts/gamecube-restart-steam.sh" ]; then
    sudo install -m 755 "${SCRIPT_DIR}/deploy/scripts/gamecube-restart-steam.sh" /usr/local/bin/gamecube-restart-steam
    echo -e "    ${GREEN}✔${NC} Installed helper script: ${CYAN}/usr/local/bin/gamecube-restart-steam${NC}"
fi

# Backup legacy /usr/local/bin/steamos-session-select and symlink to our universal helper
if [ -f "/usr/local/bin/steamos-session-select" ] && [ ! -L "/usr/local/bin/steamos-session-select" ]; then
    sudo mv /usr/local/bin/steamos-session-select "/usr/local/bin/steamos-session-select.bak.$(date +%s)"
fi
sudo ln -sf /usr/local/bin/gamecube-restart-steam /usr/local/bin/steamos-session-select
echo -e "    ${GREEN}✔${NC} Linked SteamOS session switcher: ${CYAN}/usr/local/bin/steamos-session-select${NC} -> /usr/local/bin/gamecube-restart-steam"

# Clean up legacy / conflicting drop-ins that break desktop switching
sudo rm -f /etc/sddm.conf.d/zz-gamecube-session.conf /etc/plasmalogin.conf.d/zz-gamecube-session.conf /etc/sudoers.d/99-gamecube-restart 2>/dev/null || true

# Configure Plasma Login Manager (plasmalogin) autologin
if [ -d "/etc/plasmalogin.conf.d" ] || command -v plasmalogin >/dev/null 2>&1 || systemctl is-active --quiet plasmalogin.service 2>/dev/null; then
    sudo mkdir -p /etc/plasmalogin.conf.d
    cat << EOF | sudo tee /etc/plasmalogin.conf.d/autologin.conf >/dev/null
[Autologin]
User=${CURRENT_USER}
Session=${GAMESCOPE_SESS}
EOF
    echo -e "    ${GREEN}✔${NC} Configured Plasma Login Manager autologin (${GAMESCOPE_SESS})"
fi

# Configure SDDM autologin with Relogin=true
if [ -d "/etc/sddm.conf.d" ] || command -v sddm >/dev/null 2>&1 || systemctl is-active --quiet sddm.service 2>/dev/null; then
    sudo mkdir -p /etc/sddm.conf.d
    cat << EOF | sudo tee /etc/sddm.conf.d/autologin.conf >/dev/null
[Autologin]
User=${CURRENT_USER}
Session=${GAMESCOPE_SESS}
Relogin=true
EOF
    echo -e "    ${GREEN}✔${NC} Configured SDDM autologin with Relogin=true (${GAMESCOPE_SESS})"
fi

# Ensure /var/lib/sddm/state.conf points to Gamescope
if [ -d "/var/lib/sddm" ]; then
    SESS_PATH="/usr/share/wayland-sessions/${GAMESCOPE_SESS}"
    [ ! -f "$SESS_PATH" ] && SESS_PATH="/usr/share/xsessions/${GAMESCOPE_SESS}"
    cat << EOF | sudo tee /var/lib/sddm/state.conf >/dev/null
[Last]
Session=${SESS_PATH}
User=${CURRENT_USER}
EOF
    echo -e "    ${GREEN}✔${NC} Configured SDDM Last Session to: ${CYAN}${GAMESCOPE_SESS}${NC}"
fi


# Passwordless sudo for session switcher
if [ -d "/etc/sudoers.d" ]; then
    cat << 'EOF' | sudo tee /etc/sudoers.d/99-gamecube-session >/dev/null
ALL ALL=(ALL) NOPASSWD: /usr/local/bin/gamecube-restart-steam, /usr/local/bin/steamos-session-select
EOF
    sudo chmod 440 /etc/sudoers.d/99-gamecube-session
    echo -e "    ${GREEN}✔${NC} Configured passwordless sudo for session switcher in /etc/sudoers.d/99-gamecube-session"
fi

# 5. Storage & Directory Setup
echo -e "\n${BLUE}==>${NC} ${BOLD}5. Detecting storage and configuring paths...${NC}"

# Detect Steam userdata
STEAM_USERDATA=""
for candidate in \
    "${USER_HOME}/.local/share/Steam/userdata" \
    "${USER_HOME}/.steam/steam/userdata" \
    "/home/gamecube/.local/share/Steam/userdata" \
    "/home/deck/.local/share/Steam/userdata"; do
    if [ -d "$candidate" ]; then
        STEAM_USERDATA="$candidate"
        break
    fi
done

if [ -n "$STEAM_USERDATA" ]; then
    echo -e "    ${GREEN}✔${NC} Steam userdata found: ${CYAN}${STEAM_USERDATA}${NC}"
else
    STEAM_USERDATA="${USER_HOME}/.local/share/Steam/userdata"
    mkdir -p "$STEAM_USERDATA"
    echo -e "    ${YELLOW}!${NC} Steam userdata initialized at: ${STEAM_USERDATA}"
fi

# Detect Steam Library (prefer /mnt/game_data/SteamLibrary)
STEAM_LIBRARY=""
for candidate in \
    "/mnt/game_data/SteamLibrary" \
    "${USER_HOME}/.local/share/Steam" \
    "${USER_HOME}/.steam/steam"; do
    if [ -d "$candidate" ]; then
        STEAM_LIBRARY="$candidate"
        break
    fi
done

if [ -n "$STEAM_LIBRARY" ]; then
    echo -e "    ${GREEN}✔${NC} Steam Library detected: ${CYAN}${STEAM_LIBRARY}${NC}"
fi

# Direct high-speed NVMe/SSD storage mount
GAME_DATA_VOL=""
if [ -d "/mnt/game_data" ]; then
    GAME_DATA_VOL="Volume=/mnt/game_data:/mnt/game_data:rw"
    echo -e "    ${GREEN}✔${NC} Direct high-speed SSD mount configured: ${CYAN}/mnt/game_data${NC}"
fi

# Detect Downloads Directory (prefer high-capacity mount /mnt/game_data if present)
DOWNLOADS_DIR=""
if [ -d "/mnt/game_data" ] && [ -w "/mnt/game_data" ]; then
    DOWNLOADS_DIR="/mnt/game_data/Downloads"
elif [ -d "/mnt/game_data" ]; then
    sudo mkdir -p "/mnt/game_data/Downloads"
    sudo chown -R "${CURRENT_USER}:${CURRENT_USER}" "/mnt/game_data/Downloads"
    DOWNLOADS_DIR="/mnt/game_data/Downloads"
else
    DOWNLOADS_DIR="${USER_HOME}/Downloads/GameCube"
fi

if [[ ! -d $DOWNLOADS_DIR ]]; then
    install -d -o "$TARGET_UID" -g "$TARGET_GID" "$DOWNLOADS_DIR"
fi
echo -e "    ${GREEN}✔${NC} Torrent Downloads folder: ${CYAN}${DOWNLOADS_DIR}${NC}"

# Detect Third-Party Games Directory (/mnt/game_data/Games)
GAMES_DIR=""
if [ -d "/mnt/game_data" ] && [ -w "/mnt/game_data" ]; then
    GAMES_DIR="/mnt/game_data/Games"
elif [ -d "/mnt/game_data" ]; then
    sudo mkdir -p "/mnt/game_data/Games"
    sudo chown -R "${CURRENT_USER}:${CURRENT_USER}" "/mnt/game_data/Games"
    GAMES_DIR="/mnt/game_data/Games"
else
    GAMES_DIR="${USER_HOME}/Games"
fi

if [[ ! -d $GAMES_DIR ]]; then
    install -d -o "$TARGET_UID" -g "$TARGET_GID" "$GAMES_DIR"
fi
# /mnt/game_data already exposes Games in the torrent container. Quadlet
# treats Volume= as one value and handles systemd argument quoting itself.
TORRENT_GAMES_VOL=
if [[ -z $GAME_DATA_VOL ]]; then
    TORRENT_GAMES_VOL="Volume=${GAMES_DIR}:${GAMES_DIR}:rw"
fi
echo -e "    ${GREEN}✔${NC} Third-party Games folder: ${CYAN}${GAMES_DIR}${NC}"


# 6. Install Systemd Quadlets (System-wide: /etc/containers/systemd)
mkdir -p /var/backups
prepare_upgrade
echo -e "\n${BLUE}==>${NC} ${BOLD}6. Installing system-wide systemd Quadlets...${NC}"
QUADLET_DIR="/etc/containers/systemd"
mkdir -p "$QUADLET_DIR"

# Pod definition
cat << EOF > "${QUADLET_DIR}/gamecube.pod"
[Unit]
Description=GameCube-Manager Podman Pod (DIY Steam Machine)
After=network-online.target
Wants=gamecube-web.service gamecube-proxy.service gamecube-torrent.service

[Pod]
PodName=gamecube-pod
PublishPort=80:80
PublishPort=443:443
PublishPort=6882:6882
PublishPort=6882:6882/udp

[Install]
WantedBy=multi-user.target
EOF

# Web application container
cat << EOF > "${QUADLET_DIR}/gamecube-web.container"
[Unit]
Description=GameCube-Manager Web Application Container
After=gamecube-pod.service
Requires=gamecube-pod.service

[Container]
ContainerName=gamecube-web
Pod=gamecube.pod
Image=localhost/gamecube-manager:1.2.5
PodmanArgs=--pid=host
Volume=/:/host_root:rslave
Volume=${DATA_VOLUME}:/app/backend/data:rw
Volume=${CREDENTIAL_VOLUME}:/run/gamecube:ro
Volume=${DOWNLOADS_DIR}:/downloads:rw
${GAME_DATA_VOL}
Environment=PORT=3000
Environment=HOST=127.0.0.1
Environment=NODE_ENV=production
Environment=HOST_ROOT=/host_root
Environment=STEAM_USERDATA_PATH=/host_root${STEAM_USERDATA}
Environment=STEAM_LIBRARY_PATH=/host_root${STEAM_LIBRARY}
Environment=CUSTOM_GAMES_PATH=${GAMES_DIR}
Environment=STEAM_UID=${TARGET_UID}
Environment=STEAM_GID=${TARGET_GID}
${WEB_ENV_FILE}
Environment=QBITTORRENT_URL=http://127.0.0.1:8085
SecurityLabelDisable=true

[Service]
Restart=always

[Install]
WantedBy=multi-user.target
EOF

# Torrent container (runs qbittorrent-nox as ${CURRENT_USER} UID/GID so downloads stay owned by Steam user)
cat << EOF > "${QUADLET_DIR}/gamecube-torrent.container"
[Unit]
Description=GameCube-Manager Headless qBittorrent Container
After=gamecube-pod.service
Requires=gamecube-pod.service

[Container]
ContainerName=gamecube-torrent
Pod=gamecube.pod
Image=localhost/gamecube-torrent:1.2.5
Volume=${DOWNLOADS_DIR}:/downloads:rw
Volume=${PROFILE_VOLUME}:/config:rw
Volume=${CREDENTIAL_VOLUME}:/run/gamecube:rw
${TORRENT_GAMES_VOL}
${GAME_DATA_VOL}
Environment=PUID=${TARGET_UID}
Environment=PGID=${TARGET_GID}
SecurityLabelDisable=true

[Service]
Restart=always

[Install]
WantedBy=multi-user.target
EOF

# Nginx SSL Proxy container
cat << EOF > "${QUADLET_DIR}/gamecube-proxy.container"
[Unit]
Description=GameCube-Manager Nginx SSL Proxy Container
After=gamecube-pod.service gamecube-web.service gamecube-torrent.service
Requires=gamecube-pod.service

[Container]
ContainerName=gamecube-proxy
Pod=gamecube.pod
Image=localhost/gamecube-proxy:1.2.5
Volume=${CERT_VOLUME}:/etc/nginx/certs:rw

[Service]
Restart=always

[Install]
WantedBy=multi-user.target
EOF

echo -e "    ${GREEN}✔${NC} System-wide Quadlets installed to: ${CYAN}${QUADLET_DIR}${NC}"

# 7. Clean Stop, Reload and Start Service
echo -e "\n${BLUE}==>${NC} ${BOLD}7. Recreating GameCube-Manager pod with fresh images...${NC}"
systemctl stop gamecube-web.service gamecube-torrent.service gamecube-proxy.service gamecube-pod.service >/dev/null 2>&1 || true
podman rm -f gamecube-web gamecube-proxy gamecube-torrent >/dev/null 2>&1 || true
podman pod rm -f gamecube-pod >/dev/null 2>&1 || true
systemctl reset-failed gamecube-pod.service gamecube-web.service gamecube-torrent.service gamecube-proxy.service >/dev/null 2>&1 || true
sleep 1

if ! systemctl daemon-reload; then
    echo -e "${RED}[ERROR]${NC} Failed to run 'systemctl daemon-reload'."
    exit 1
fi

if ! systemctl start gamecube-pod.service; then
    # Quadlet podman --replace can occasionally race with systemd; give it a moment and check/retry once
    sleep 2
    if ! systemctl is-active --quiet gamecube-pod.service; then
        systemctl start gamecube-pod.service || {
            echo -e "${RED}[ERROR]${NC} Failed to start gamecube-pod.service."
            systemctl status gamecube-pod.service --no-pager || true
            exit 1
        }
    fi
fi

# 8. Health & Build Verification
echo -e "    Waiting for services to initialize..."
HEALTHY=false
HEALTH_JSON=""
for i in {1..30}; do
    HEALTH_JSON="$(curl -skL --fail "http://127.0.0.1/api/health" 2>/dev/null || curl -skL --fail "https://127.0.0.1/api/health" 2>/dev/null || true)"
    if [[ $HEALTH_JSON == *'"version":"1.2.5"'* && $HEALTH_JSON == *"\"commit\":\"${GIT_COMMIT}\""* ]]; then
        HEALTHY=true
        break
    fi
    sleep 1
done

BUILT_IMG_ID="$(podman image inspect --format '{{.Id}}' localhost/gamecube-manager:1.2.5 2>/dev/null || true)"
RUNNING_IMG_ID="$(podman container inspect --format '{{.Image}}' gamecube-web 2>/dev/null || true)"

if [ -n "$BUILT_IMG_ID" ] && [ -n "$RUNNING_IMG_ID" ] && [ "$BUILT_IMG_ID" != "$RUNNING_IMG_ID" ]; then
    echo -e "${RED}[ERROR]${NC} Running container image (${RUNNING_IMG_ID}) does not match built image (${BUILT_IMG_ID})!"
    exit 1
fi

if [ "$HEALTHY" = true ] && [ "$GIT_COMMIT" != "unknown" ]; then
    if echo "$HEALTH_JSON" | grep -q "\"commit\":\"${GIT_COMMIT}\""; then
        echo -e "    ${GREEN}✔${NC} Verified running build commit: ${CYAN}${GIT_COMMIT}${NC}"
    else
        echo -e "${YELLOW}[WARN]${NC} Health response commit mismatch! Response: ${HEALTH_JSON}"
    fi
fi

if [[ $HEALTHY != true ]]; then echo 'New build did not pass health verification.' >&2; exit 1; fi
podman exec gamecube-web node --input-type=module -e 'import {db} from "./dist/db/index.js"; if(db.pragma("quick_check",{simple:true})!=="ok") process.exit(1)'
TORRENT_READY=false
for i in {1..30}; do
    if podman exec gamecube-torrent test -s /config/qBittorrent/config/qBittorrent.conf 2>/dev/null &&
       podman exec gamecube-torrent curl --max-time 2 -fsS -o /dev/null http://127.0.0.1:8085/ 2>/dev/null; then
        TORRENT_READY=true
        break
    fi
    if systemctl is-failed --quiet gamecube-torrent.service; then break; fi
    sleep 1
done
if [[ $TORRENT_READY != true ]]; then
    echo 'qBittorrent did not become ready. Recent service messages before rollback:' >&2
    journalctl -b -u gamecube-torrent.service -n 30 --no-pager >&2 || true
    exit 1
fi
trap - EXIT

LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo "localhost")"

echo ""
echo -e "${GREEN}==========================================================================${NC}"
if [ "$HEALTHY" = true ]; then
    echo -e "  🎮 ${BOLD}${GREEN}GameCube-Manager is ONLINE and running!${NC}"
else
    echo -e "  🎮 ${BOLD}${YELLOW}GameCube-Manager started (initializing)...${NC}"
fi
echo -e "${GREEN}==========================================================================${NC}"
echo -e "  • Web Portal (Локальная сеть / LAN): ${BOLD}${CYAN}http://${LAN_IP}${NC}  (HTTP порт 80, без предупреждений SSL)"
echo -e "  • Web Portal (Внешний доступ / WAN):  ${BOLD}https://${LAN_IP}${NC} (HTTPS порт 443, авторедирект извне)"
echo -e "  • Torrent Downloads:  ${BOLD}${DOWNLOADS_DIR}${NC} (UID/GID: ${TARGET_UID}:${TARGET_GID})"
echo -e "  • Steam Userdata:     ${BOLD}${STEAM_USERDATA}${NC} (User: ${CURRENT_USER})"
echo ""
echo -e "  ${BOLD}Управление сервисом (системный systemd):${NC}"
echo -e "    - Статус:     ${CYAN}sudo systemctl status gamecube-pod.service${NC}"
echo -e "    - Перезапуск: ${CYAN}sudo systemctl restart gamecube-pod.service${NC}"
echo -e "    - Остановка:  ${CYAN}sudo systemctl stop gamecube-pod.service${NC}"
echo -e "    - Логи:       ${CYAN}sudo journalctl -u gamecube-web.service -f${NC}"
echo -e "${GREEN}==========================================================================${NC}"
echo -e "  👉 Откройте в браузере: ${BOLD}${CYAN}https://${LAN_IP}/setup${NC} для создания администратора."
echo -e "${GREEN}==========================================================================${NC}\n"
