#!/usr/bin/env bash
# Tests for scripts/worker-area.sh (issue #4477). Same shape as scripts/vm-update.test.sh: stubs record every
# external command, each case runs the script in a fresh subprocess so its `set -e` is real, and the summary is
# PASS/FAIL counts. The paths live under a case directory (WORKER_AREA_TEST_ROOT) and nothing real is mounted or
# formatted; the script itself is proven on a VM.
#
# Run: bash scripts/worker-area.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
GIB=$((1024 * 1024 * 1024))

PASS=0
FAIL=0

check() {
  local desc="$1"
  shift
  if "$@"; then
    PASS=$((PASS + 1))
    echo "ok - $desc"
  else
    FAIL=$((FAIL + 1))
    echo "not ok - $desc"
    sed 's/^/  /' "$CMD_LOG" "$OUT"
  fi
}
ran() { grep -qF -- "$1" "$CMD_LOG"; }
not_ran() { ! ran "$1"; }
said() { grep -qF -- "$1" "$OUT"; }
exited() { [[ "$STATUS" == "$1" ]]; }

# A host with $FREE bytes free and, when $SIZE is not empty, an image of that size with $ALLOCATED bytes taken.
reset_case() {
  CASE_DIR="$(mktemp -d "$WORK_DIR/case.XXXXXX")"
  CMD_LOG="$CASE_DIR/cmd.log"
  OUT="$CASE_DIR/out"
  IMAGE="$CASE_DIR/root/var/lib/tidepool-worker.img"
  FSTAB="$CASE_DIR/root/etc/fstab"
  mkdir -p "$CASE_DIR/bin" "$CASE_DIR/root/var/lib" "$CASE_DIR/root/etc" "$CASE_DIR/root/srv"
  : > "$CMD_LOG"
  : > "$FSTAB"
  FREE="$1" SIZE="${2:-}" ALLOCATED="${3:-0}"
  [[ -z "$SIZE" ]] || : > "$IMAGE"
  local name
  for name in fallocate mkfs.ext4 mount losetup resize2fs chown; do
    printf '#!/bin/bash\necho "%s $*" >> "$CMD_LOG"\n' "$name" > "$CASE_DIR/bin/$name"
  done
  echo '[[ "$1" == -l ]] && : > "$3"' >> "$CASE_DIR/bin/fallocate"
  printf '#!/bin/bash\necho 0\n' > "$CASE_DIR/bin/id"
  printf '#!/bin/bash\nexit 1\n' > "$CASE_DIR/bin/mountpoint"
  printf '#!/bin/bash\necho /dev/loop7\n' > "$CASE_DIR/bin/findmnt"
  printf '#!/bin/bash\n[[ "$1" == -h ]] || printf "Avail\\n%%s\\n" "$FREE"\n' > "$CASE_DIR/bin/df"
  printf '#!/bin/bash\ncase "$2" in %%s) echo "$SIZE" ;; %%b) echo $((ALLOCATED / 512)) ;; %%B) echo 512 ;; esac\n' > "$CASE_DIR/bin/stat"
  chmod +x "$CASE_DIR/bin"/*
}

run() {
  STATUS=0
  env -i PATH="$CASE_DIR/bin:/usr/bin:/bin" CMD_LOG="$CMD_LOG" FREE="$FREE" SIZE="$SIZE" ALLOCATED="$ALLOCATED" \
    SUDO_UID=501 SUDO_GID=20 WORKER_AREA_TEST_ROOT="$CASE_DIR/root" bash "$SCRIPT_DIR/worker-area.sh" "$@" > "$OUT" 2>&1 || STATUS=$?
}

reset_case $((80 * GIB))
run 20
check "first run: succeeds" exited 0
check "first run: takes the whole size before formatting" ran "fallocate -l $((20 * GIB)) $IMAGE.new"
check "first run: mkfs does not give the blocks back" ran "mkfs.ext4 -q -m 0 -E nodiscard $IMAGE.new"
check "first run: mounts the area" ran "mount $CASE_DIR/root/srv/tidepool-worker"
check "first run: the board's user owns it" ran "chown 501:20"
check "first run: fstab keeps fstrim off and mounts before the board can start" \
  grep -qxF "$IMAGE $CASE_DIR/root/srv/tidepool-worker ext4 loop,nofail,x-systemd.before=local-fs.target,X-fstrim.notrim 0 0" "$FSTAB"

reset_case $((24 * GIB))
run 20
check "too little space: refuses" exited 1
check "too little space: before any fallocate" not_ran "fallocate"
check "too little space: says nothing was changed" said "Nothing was changed"
check "too little space: leaves fstab alone" test ! -s "$FSTAB"

reset_case $((60 * GIB)) $((20 * GIB)) $((20 * GIB))
run 20
run 20
check "rerun: never formats an existing image" not_ran "mkfs"
check "rerun: takes nothing more" not_ran "fallocate"
check "rerun: writes one fstab line" test "$(grep -c . "$FSTAB")" = 1

reset_case $((60 * GIB)) $((20 * GIB)) $((20 * GIB))
run 40
check "larger: extends the image" ran "fallocate -l $((40 * GIB)) $IMAGE"
check "larger: never formats it" not_ran "mkfs"
check "larger: grows the filesystem" ran "resize2fs /dev/loop7"

reset_case $((24 * GIB)) $((20 * GIB)) $((20 * GIB))
run 40
check "larger without room: refuses" exited 1
check "larger without room: before any fallocate" not_ran "fallocate"

reset_case $((60 * GIB)) $((40 * GIB)) $((40 * GIB))
run 20
check "smaller: succeeds" exited 0
check "smaller: shrinks nothing" not_ran "fallocate"
check "smaller: never formats it" not_ran "mkfs"

reset_case $((60 * GIB)) $((40 * GIB)) $((2 * GIB))
run 20
check "lost reservation: taken again at the current size" ran "fallocate -l $((40 * GIB)) $IMAGE"
check "lost reservation: never formats it" not_ran "mkfs"

reset_case $((30 * GIB)) $((40 * GIB)) $((2 * GIB))
run 20
check "lost reservation without room: refuses before any fallocate" not_ran "fallocate"
check "lost reservation without room: exits 1" exited 1

reset_case $((80 * GIB))
run 20G
check "a size that is not a number of GiB: usage" exited 2

echo
echo "$PASS passed, $FAIL failed"
[[ "$FAIL" == 0 ]]
