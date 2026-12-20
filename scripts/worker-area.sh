#!/usr/bin/env bash
# scripts/worker-area.sh — make the worker area, or make it larger: the filesystem of its own that everything worker
# sessions and Board calls write goes to, so that filling it cannot stop the board (ADR 0477 決定4). Its size is the
# worker's share of the disk; the board derives nothing else from this host's disk. The Lima provision runs it on
# every boot, and docs/mac-first-boot.md has the owner run it on a VM made before it.
#
# Usage: sudo worker-area.sh <size in GiB>   (as the user the board runs as)
#
# The area is an image file mounted from /etc/fstab, so it comes back after a reboot whether or not this runs again.
# Nothing is ever shrunk or remade: a size below the current one leaves the area as it is. Growing works while the
# board runs.
set -euo pipefail

# WORKER_AREA_PATH in src/worker-area.ts
AREA=/srv/tidepool-worker-area
IMAGE=/var/lib/tidepool-worker-area.img

if [[ $# -ne 1 || ! "$1" =~ ^[1-9][0-9]*$ || $EUID -ne 0 || -z "${SUDO_UID:-}" ]]; then
  echo "usage: sudo $0 <size in GiB>   (with sudo, as the user the board runs as)" >&2
  exit 2
fi
bytes=$(($1 * 1024 ** 3))

# fallocate, not a sparse file: the area takes its whole size from the board's disk now, so a worker that fills it
# later takes nothing more from the board.
if [[ ! -e "$IMAGE" ]]; then
  # The finished image is moved into place, so a run that stopped halfway starts over.
  trap 'rm -f "$IMAGE.new"' EXIT
  fallocate -l "$bytes" "$IMAGE.new"
  mkfs.ext4 -q -m 0 "$IMAGE.new"
  mv "$IMAGE.new" "$IMAGE"
elif (($(stat -c %s "$IMAGE") < bytes)); then
  fallocate -l "$bytes" "$IMAGE"
fi

mkdir -p "$AREA"
grep -q "^$IMAGE " /etc/fstab || echo "$IMAGE $AREA ext4 loop,nofail 0 0" >> /etc/fstab
mountpoint -q "$AREA" || mount "$AREA"
# Both do nothing when the filesystem already has the image's size.
device="$(findmnt -n -o SOURCE "$AREA")"
losetup -c "$device"
resize2fs "$device"
chown "$SUDO_UID:$SUDO_GID" "$AREA"
chmod 700 "$AREA"
df -h "$AREA"
