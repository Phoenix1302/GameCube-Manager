# Sourced from install.sh. Copy quiescent state to new volumes; the previous
# release and its volumes remain available if the candidate fails verification.
units=(gamecube.pod gamecube-web.container gamecube-torrent.container gamecube-proxy.container)
unit_dir=/etc/containers/systemd
user_unit_dir="$USER_HOME/.config/containers/systemd"
previous=none
user_env=(sudo -u "$CURRENT_USER" env "HOME=$USER_HOME" "XDG_RUNTIME_DIR=/run/user/$TARGET_UID" "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$TARGET_UID/bus")
old_podman() {
    if [[ $previous == user ]]; then "${user_env[@]}" podman "$@"; else podman "$@"; fi
}
old_systemctl() {
    if [[ $previous == user ]]; then "${user_env[@]}" systemctl --user "$@"; else systemctl "$@"; fi
}

prepare_upgrade() {
    DATA_VOLUME=gamecube-data
    PROFILE_VOLUME=gamecube-torrent-config
    CERT_VOLUME=gamecube-certs
    CREDENTIAL_VOLUME=gamecube-credentials
    WEB_ENV_FILE=
    if podman container exists gamecube-web || [[ -f $unit_dir/gamecube.pod ]]; then previous=system; fi
    if [[ $CURRENT_USER != root && -d /run/user/$TARGET_UID ]] && "${user_env[@]}" podman container exists gamecube-web; then
        if [[ $previous == system ]]; then echo 'Ambiguous system and user installations; both retained.' >&2; return 1; fi
        previous=user
    fi
    if [[ $previous == none ]]; then
        if [[ -n ${JWT_SECRET:-} && $JWT_SECRET != gamecube-super-secret-key-change-in-production ]]; then
            install -d -m 700 /etc/gamecube-manager
            (umask 077; printf 'JWT_SECRET=%s\n' "$JWT_SECRET" > /etc/gamecube-manager/web.env)
            WEB_ENV_FILE='EnvironmentFile=/etc/gamecube-manager/web.env'
        fi
        if [[ -e $user_unit_dir/gamecube.pod ]] || podman volume exists gamecube-data || { [[ $CURRENT_USER != root ]] && "${user_env[@]}" podman volume exists gamecube-data; }; then
            echo 'Found detached storage. Start the previous GameCube installation before updating.' >&2; return 1
        fi
        return 0
    fi
    local source_dir=$unit_dir
    if [[ $previous == user ]]; then source_dir=$user_unit_dir; fi
    local container unit_file old_image
    for container in gamecube-web gamecube-torrent gamecube-proxy; do
        if ! old_podman container exists "$container"; then
            echo "Missing previous container: $container ($previous Podman). Restore the previous service before updating; no services stopped." >&2
            return 1
        fi
    done
    backup=$(mktemp -d /var/backups/gamecube-update.XXXXXXXX)
    mkdir "$backup/units"
    for unit in "${units[@]}"; do
        if [[ -f $source_dir/$unit ]]; then cp -p "$source_dir/$unit" "$backup/units/"; fi
    done
    if [[ ! -f $backup/units/gamecube.pod && $previous == system ]]; then
        echo 'Existing manual system pod: use deploy/start-pod.sh. Original retained.' >&2; return 1
    fi
    for container in gamecube-web gamecube-torrent gamecube-proxy; do
        old_podman container inspect "$container" > "$backup/$container.json"
        unit_file="$backup/units/$container.container"
        if [[ -f $unit_file ]]; then
            old_image=$(old_podman container inspect --format '{{.Image}}' "$container")
            old_podman tag "$old_image" "localhost/$container:rollback-${backup##*.}"
            sed -i "s|^Image=.*|Image=localhost/$container:rollback-${backup##*.}|" "$unit_file"
        fi
    done
    # Keep explicit installation credentials. The distributed placeholder must
    # instead be replaced by the key provisioned in the new data volume.
    local saved_env="$backup/web.env"
    old_podman container inspect --format '{{range .Config.Env}}{{println .}}{{end}}' gamecube-web |
        awk '/^JWT_SECRET=/ && $0 != "JWT_SECRET=gamecube-super-secret-key-change-in-production" {print}' > "$saved_env"
    chmod 600 "$saved_env"
    if [[ -s $saved_env ]]; then
        install -d -m 700 /etc/gamecube-manager
        install -m 600 "$saved_env" /etc/gamecube-manager/web.env
        WEB_ENV_FILE='EnvironmentFile=/etc/gamecube-manager/web.env'
    fi
    local mounted_downloads
    mounted_downloads=$(old_podman container inspect --format '{{range .Mounts}}{{if eq .Destination "/downloads"}}{{.Source}}{{end}}{{end}}' gamecube-torrent)
    if [[ ! -d $mounted_downloads ]]; then echo 'Cannot identify the existing downloads directory.' >&2; return 1; fi
    DOWNLOADS_DIR=$mounted_downloads
    DATA_VOLUME="gamecube-data-${backup##*.}"
    PROFILE_VOLUME="gamecube-torrent-config-${backup##*.}"
    CERT_VOLUME="gamecube-certs-${backup##*.}"
    CREDENTIAL_VOLUME="gamecube-credentials-${backup##*.}"
    local names=(gamecube-web gamecube-torrent gamecube-proxy gamecube-web)
    local destinations=(/app/backend/data /config /etc/nginx/certs /run/gamecube)
    local targets=("$DATA_VOLUME" "$PROFILE_VOLUME" "$CERT_VOLUME" "$CREDENTIAL_VOLUME")
    local sources=() i source bytes=0 size
    for i in "${!names[@]}"; do
        source=$(old_podman container inspect --format "{{range .Mounts}}{{if eq .Destination \"${destinations[i]}\"}}{{.Name}}{{end}}{{end}}" "${names[i]}")
        if [[ -z $source && $i -ne 3 ]]; then echo "Unsupported mount: ${destinations[i]}; original retained" >&2; return 1; fi
        sources+=("$source")
        if [[ -n $source ]]; then
            size=$(du -sk "$(old_podman volume inspect --format '{{.Mountpoint}}' "$source")" | cut -f1)
            bytes=$((bytes + size))
        fi
    done
    local storage
    storage=$(podman info --format '{{.Store.GraphRoot}}')
    if (( $(df -Pk "$storage" | awk 'END{print $4}') < bytes + 65536 )); then echo 'Insufficient space for upgrade snapshots' >&2; return 1; fi
    trap 'status=$?; if (( status != 0 )); then rollback_upgrade; fi' EXIT
    if [[ -f $backup/units/gamecube.pod ]]; then
        old_systemctl stop gamecube-web.service gamecube-torrent.service gamecube-proxy.service gamecube-pod.service
    else old_podman pod stop gamecube-pod; fi
    for i in "${!targets[@]}"; do
        podman volume create "${targets[i]}" >/dev/null
        [[ -n ${sources[i]} ]] || continue
        old_podman volume export "${sources[i]}" | podman volume import "${targets[i]}" -
    done
    podman run --rm -v "$DATA_VOLUME:/saved:ro" localhost/gamecube-manager:1.2.5 node -e '
        const db = require("better-sqlite3")("/saved/gamecube.db", {readonly:true,fileMustExist:true});
        if (db.pragma("quick_check", {simple:true}) !== "ok") process.exit(1);
        db.prepare("SELECT COUNT(*) FROM users").get();'
    podman run --rm -v "$PROFILE_VOLUME:/saved:ro" localhost/gamecube-manager:1.2.5 test -s /saved/qBittorrent/config/qBittorrent.conf
    if [[ $previous == user && -f $backup/units/gamecube.pod ]]; then
        for unit in "${units[@]}"; do rm -f "$user_unit_dir/$unit"; done
        old_systemctl daemon-reload
    fi
    echo "Previous volumes retained; previous service definitions: $backup"
}

rollback_upgrade() {
    trap - EXIT
    echo "Upgrade failed; restoring previous deployment from $backup" >&2
    systemctl stop gamecube-web.service gamecube-torrent.service gamecube-proxy.service gamecube-pod.service || true
    for unit in "${units[@]}"; do rm -f "$unit_dir/$unit"; done
    systemctl daemon-reload
    local destination=$unit_dir
    if [[ $previous == user ]]; then destination=$user_unit_dir; fi
    if [[ -f $backup/units/gamecube.pod ]]; then
        cp -p "$backup/units/"* "$destination/"
        old_systemctl daemon-reload
        # daemon-reload retains start-limit counters from the failed release.
        # Starting the pod alone can succeed even when a wanted container fails.
        local services=(gamecube-pod.service) unit
        for unit in "$backup/units/"*.container; do
            [[ -f $unit ]] || continue
            unit=${unit##*/}
            services+=("${unit%.container}.service")
        done
        old_systemctl reset-failed "${services[@]}"
        old_systemctl start "${services[@]}"
        for unit in "${services[@]}"; do old_systemctl is-active --quiet "$unit" || return 1; done
    else old_podman pod start gamecube-pod; fi
}
