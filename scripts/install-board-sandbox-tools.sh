#!/bin/bash
# Installs the OS tools sandbox-runtime needs to make the board sandbox (ADR 0556 決定4): ripgrep, bubblewrap and socat. sandbox-runtime itself is
# a dependency of the checkout, so `npm ci` brings it. The Lima provision runs this on every boot and scripts/vm-update.sh on every update, so a
# host that has them all is left alone, without the network.
#
# Usage: sudo install-board-sandbox-tools.sh
set -euo pipefail

missing=()
command -v rg > /dev/null || missing+=(ripgrep)
command -v bwrap > /dev/null || missing+=(bubblewrap)
command -v socat > /dev/null || missing+=(socat)
[ "${#missing[@]}" -eq 0 ] && exit 0

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y "${missing[@]}"
