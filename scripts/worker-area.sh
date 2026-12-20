#!/usr/bin/env bash
# scripts/worker-area.sh — make the worker area, or make it larger: the filesystem of its own that everything worker
# sessions and Board calls write goes to, so that filling it cannot stop the board (ADR 0477 決定4). Its size is the
# worker's share of the disk. The Lima provision runs it on every boot, and docs/mac-first-boot.md has the owner run
# it on a VM made before it.
#
# Usage: sudo worker-area.sh <size in GiB>   (as the user the board runs as)
#
# The area is an image file mounted from /etc/fstab, so it comes back after a reboot whether or not this runs again.
# Nothing is ever shrunk or remade: a size below the current one leaves the area as it is. Growing works while the
# board runs. Without room on the disk it refuses before it changes anything.
set -euo pipefail

# The prefix exists for tests (sudo does not pass it on). AREA is WORKER_AREA_PATH in src/worker-area.ts.
ROOT="${WORKER_AREA_TEST_ROOT:-}"
AREA="$ROOT/srv/tidepool-worker"
IMAGE="$ROOT/var/lib/tidepool-worker.img"
FSTAB="$ROOT/etc/fstab"
# What stays free on the board's own disk after the area has taken its size.
KEEP_FREE_GIB=5

if [[ $# -ne 1 || ! "$1" =~ ^[1-9][0-9]*$ || "$(id -u)" -ne 0 || -z "${SUDO_UID:-}" ]]; then
  echo "usage: sudo $0 <size in GiB>   (with sudo, as the user the board runs as)" >&2
  exit 2
fi
bytes=$(($1 * 1024 ** 3))
size=0
allocated=0
if [[ -e "$IMAGE" ]]; then
  size="$(stat -c %s "$IMAGE")"
  allocated=$(($(stat -c %b "$IMAGE") * $(stat -c %B "$IMAGE")))
fi
target=$((bytes > size ? bytes : size))

# The whole size is taken from the board's disk now, with fallocate, so a worker that fills the area later takes
# nothing more from the board. `allocated` below the size means something punched the reservation out; taking it
# again needs the same room as growing does.
if ((allocated < target)); then
  free="$(df --output=avail -B1 "$(dirname "$IMAGE")" | tail -n 1)"
  if ((free - (target - allocated) < KEEP_FREE_GIB * 1024 ** 3)); then
    echo "worker-area: not enough disk: a worker area of $((target / 1024 ** 3)) GiB needs $(((target - allocated) / 1024 ** 3)) GiB more," \
      "$((free / 1024 ** 3)) GiB are free, and $KEEP_FREE_GIB GiB stay free for the board. Nothing was changed." >&2
    exit 1
  fi
  if ((size > 0)); then
    fallocate -l "$target" "$IMAGE"
  else
    # The finished image is moved into place, so a run that stopped halfway starts over. nodiscard: mkfs would hand
    # the blocks fallocate just took back to the disk.
    trap 'rm -f "$IMAGE.new"' EXIT
    fallocate -l "$target" "$IMAGE.new"
    mkfs.ext4 -q -m 0 -E nodiscard "$IMAGE.new"
    mv "$IMAGE.new" "$IMAGE"
  fi
fi

mkdir -p "$AREA"
# nofail: a broken image must not stop the host's boot. before=local-fs.target: without it nofail also drops the
# ordering, and a board that starts at boot could look before the area is there. X-fstrim.notrim: the weekly
# fstrim would punch the free blocks out of the image.
grep -q "^$IMAGE " "$FSTAB" \
  || echo "$IMAGE $AREA ext4 loop,nofail,x-systemd.before=local-fs.target,X-fstrim.notrim 0 0" >> "$FSTAB"
mountpoint -q "$AREA" || mount "$AREA"
# Both do nothing when the filesystem already has the image's size.
device="$(findmnt -n -o SOURCE "$AREA")"
losetup -c "$device"
resize2fs "$device"
chown "$SUDO_UID:$SUDO_GID" "$AREA"
chmod 700 "$AREA"
df -h "$AREA"
