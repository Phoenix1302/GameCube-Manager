#!/usr/bin/env bash
set -euo pipefail

POD_NAME="gamecube-pod"

if podman pod exists "${POD_NAME}"; then
    echo "Stopping '${POD_NAME}'..."
    podman pod stop "${POD_NAME}"
    echo "Pod '${POD_NAME}' stopped; mounts retained."
else
    echo "Pod '${POD_NAME}' is not running."
fi
