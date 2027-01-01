#!/usr/bin/env bash
# Tests for scripts/vm-update.sh (issue #4424). Same shape as scripts/mac-install.test.sh: stubs record every
# external command, each case runs the script in a fresh subprocess so its `set -e` is real, and the summary is
# PASS/FAIL counts. PATH inside each case is the stub dir plus /usr/bin:/bin, so no real `systemctl`, `sudo` or `npm`
# is ever reached; the board's node is a stub dir the script is pointed at with TIDEPOOL_BOARD_NODE. `git` is the real one: each case builds a bare remote and a clone at $HOME/tidepool, so HEAD and
# `git status --porcelain` are observable. The script under test is the clone's own copy, run directly — that
# covers its exec bit and shebang, and lets a pulled commit rewrite it mid-run.
#
# Run: bash scripts/vm-update.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

PASS=0
FAIL=0

assert_eq() {
  local desc="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then
    PASS=$((PASS + 1))
    echo "ok - $desc"
  else
    FAIL=$((FAIL + 1))
    echo "not ok - $desc"
    echo "  --- expected ---"
    echo "$expected" | sed 's/^/  /'
    echo "  --- actual ---"
    echo "$actual" | sed 's/^/  /'
  fi
}

assert_contains() {
  local desc="$1" needle="$2" haystack="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    PASS=$((PASS + 1))
    echo "ok - $desc"
  else
    FAIL=$((FAIL + 1))
    echo "not ok - $desc (expected output to contain [$needle])"
    echo "  --- actual ---"
    echo "$haystack" | sed 's/^/  /'
  fi
}

assert_not_contains() {
  local desc="$1" needle="$2" haystack="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    PASS=$((PASS + 1))
    echo "ok - $desc"
  else
    FAIL=$((FAIL + 1))
    echo "not ok - $desc (expected output NOT to contain [$needle])"
    echo "  --- actual ---"
    echo "$haystack" | sed 's/^/  /'
  fi
}

# --- stubs -----------------------------------------------------------------
# systemctl answers only the exact query the script must send, printing $BOARD_STATE the way `is-active` does (exit 0
# for active, 3 otherwise); `nobus` stands for a login with no user bus. Any other query prints nothing, so a wrong
# unit name or a missing --user refuses every case. sudo only records the command it was given. The board's npm
# `ci` rebuilds node_modules and leaves the lock alone, and refuses unless `node` resolves to the board's node; PATH's
# npm records that it ran.

write_stubs() {
  cat > "$STUB_DIR/systemctl" << 'STUB'
#!/bin/bash
echo "systemctl $*" >> "$CMD_LOG"
[ "$*" = "--user is-active tidepool-board" ] || exit 3
case "$BOARD_STATE" in
  nobus) echo "Failed to connect to bus: No medium found" >&2; exit 1 ;;
  active) echo active; exit 0 ;;
  *) echo "$BOARD_STATE"; exit 3 ;;
esac
STUB

  cat > "$STUB_DIR/sudo" << 'STUB'
#!/bin/bash
echo "sudo $*" >> "$CMD_LOG"
case "$1" in *"/$SUDO_FAILS") echo "$SUDO_FAILS: no network" >&2; exit 1 ;; esac
exit 0
STUB

  cat > "$STUB_DIR/npm" << 'STUB'
#!/bin/bash
echo "PATH npm $*" >> "$CMD_LOG"
STUB

  mkdir -p "$BOARD_NODE/bin"
  printf '#!/bin/sh\necho v22.23.5\n' > "$BOARD_NODE/bin/node"
  cat > "$BOARD_NODE/bin/npm" << 'STUB'
#!/bin/bash
echo "npm $*" >> "$CMD_LOG"
[ "$(command -v node)" = "$(dirname "$0")/node" ] || { echo "npm ran on $(command -v node)" >&2; exit 1; }
case "$1" in
  ci)
    rm -rf node_modules
    [ "$NPM_CI_FAILS" = 1 ] && { echo "npm ERR! network" >&2; exit 1; }
    mkdir -p node_modules && touch node_modules/fresh ;;
esac
exit 0
STUB
  chmod +x "$STUB_DIR"/* "$BOARD_NODE"/bin/*
}

# --- case setup ------------------------------------------------------------

GIT=(git -c user.name=test -c user.email=test@example.com -c init.defaultBranch=main)

CASE_N=0
reset_case() {
  CASE_N=$((CASE_N + 1))
  CASE_DIR="$WORK_DIR/case$CASE_N"
  STUB_DIR="$CASE_DIR/bin"
  CMD_LOG="$CASE_DIR/cmd.log"
  REMOTE="$CASE_DIR/remote.git"
  UPSTREAM="$CASE_DIR/upstream"
  CHECKOUT="$CASE_DIR/tidepool"
  BOARD_NODE="$CASE_DIR/board-node"
  mkdir -p "$STUB_DIR"
  : > "$CMD_LOG"
  BOARD_STATE=inactive
  NPM_CI_FAILS=0
  SUDO_FAILS=none

  "${GIT[@]}" init -q --bare "$REMOTE"
  "${GIT[@]}" init -q "$UPSTREAM"
  mkdir -p "$UPSTREAM/scripts"
  cp "$SCRIPT_DIR/vm-update.sh" "$UPSTREAM/scripts/vm-update.sh"
  echo '{"lockfileVersion": 3}' > "$UPSTREAM/package-lock.json"
  echo 'node_modules/' > "$UPSTREAM/.gitignore"
  "${GIT[@]}" -C "$UPSTREAM" add -A
  "${GIT[@]}" -C "$UPSTREAM" commit -qm initial
  "${GIT[@]}" -C "$UPSTREAM" push -q "$REMOTE" HEAD:main
  "${GIT[@]}" clone -q "$REMOTE" "$CHECKOUT"
  mkdir -p "$CHECKOUT/node_modules" && touch "$CHECKOUT/node_modules/old"
}

# A new commit on the remote, for the checkout to pull. $1 is the file to change, $2 its new content.
remote_commit() {
  mkdir -p "$(dirname "$UPSTREAM/$1")"
  printf '%s\n' "$2" > "$UPSTREAM/$1"
  "${GIT[@]}" -C "$UPSTREAM" add -A
  "${GIT[@]}" -C "$UPSTREAM" commit -qm "change $1"
  "${GIT[@]}" -C "$UPSTREAM" push -q "$REMOTE" HEAD:main
}

# run_update sets $rc, $output and $log.
run_update() {
  write_stubs
  output=$(env PATH="$STUB_DIR:/usr/bin:/bin" HOME="$CASE_DIR" CMD_LOG="$CMD_LOG" \
    BOARD_STATE="$BOARD_STATE" NPM_CI_FAILS="$NPM_CI_FAILS" SUDO_FAILS="$SUDO_FAILS" TIDEPOOL_BOARD_NODE="$BOARD_NODE" \
    "$CHECKOUT/scripts/vm-update.sh" 2>&1) && rc=0 || rc=$?
  log="$(cat "$CMD_LOG")"
}

head_of() { git -C "$1" rev-parse HEAD; }

# --- the board is running, or its state is unknown ----------------------------
# Only `inactive` and `failed` let the update through: a board still starting, or a login with no user bus, could
# be running npm from the checkout the update would rebuild.

for state in active activating deactivating nobus; do
  reset_case
  remote_commit README.md "new"
  BOARD_STATE=$state
  before="$(head_of "$CHECKOUT")"
  run_update
  assert_eq "$state: exits non-zero" "1" "$rc"
  assert_contains "$state: says how to stop the board" "systemctl --user stop tidepool-board" "$output"
  assert_eq "$state: leaves HEAD where it was" "$before" "$(head_of "$CHECKOUT")"
  assert_eq "$state: leaves node_modules alone" "old" "$(ls "$CHECKOUT/node_modules")"
  assert_not_contains "$state: does not run npm" "npm" "$log"
done
assert_contains "nobus: shows why the state could not be read" "Failed to connect to bus" "$output"

reset_case
BOARD_STATE=activating
run_update
assert_contains "activating: names the state it saw" "activating" "$output"

# --- the board is stopped ----------------------------------------------------

reset_case
remote_commit README.md "new"
run_update
assert_eq "inactive: exits 0" "0" "$rc"
assert_eq "inactive: asks about the board, installs the declared board and toolchain nodes and the board sandbox's tools, then installs from the lock on the board's" \
  "systemctl --user is-active tidepool-board
sudo $CHECKOUT/scripts/install-node.sh $CHECKOUT/board-node-version $BOARD_NODE $CHECKOUT/.nvmrc
sudo $CHECKOUT/scripts/install-toolchain-node.sh
sudo $CHECKOUT/scripts/install-board-sandbox-tools.sh
npm ci" "$log"
assert_eq "inactive: pulls the remote's main" "$(head_of "$REMOTE")" "$(head_of "$CHECKOUT")"
assert_eq "inactive: leaves the checkout clean" "" "$(git -C "$CHECKOUT" status --porcelain)"
assert_eq "inactive: rebuilds node_modules" "fresh" "$(ls "$CHECKOUT/node_modules")"

# A unit that exited non-zero reads `failed` until it is unloaded; it is not running either.

reset_case
remote_commit README.md "new"
BOARD_STATE=failed
run_update
assert_eq "failed: exits 0" "0" "$rc"
assert_contains "failed: installs from the lock" "npm ci" "$log"

# --- the pull fails ------------------------------------------------------------
# The VM state the issue observed: a lock rewritten in place, and an upstream commit that changes it.

reset_case
remote_commit package-lock.json '{"lockfileVersion": 3, "upstream": true}'
echo "rewritten" >> "$CHECKOUT/package-lock.json"
before="$(head_of "$CHECKOUT")"
run_update
assert_eq "pull fails: exits non-zero" "1" "$rc"
assert_not_contains "pull fails: does not run npm" "npm" "$log"
assert_eq "pull fails: leaves HEAD where it was" "$before" "$(head_of "$CHECKOUT")"
assert_eq "pull fails: leaves node_modules alone" "old" "$(ls "$CHECKOUT/node_modules")"

# --- installing a node or the board sandbox's tools fails --------------------------
# The pull may have raised .nvmrc; node_modules built for the old node stays until both installs succeed.

for installer in install-node.sh install-toolchain-node.sh install-board-sandbox-tools.sh; do
  reset_case
  remote_commit README.md "new"
  SUDO_FAILS=$installer
  run_update
  assert_eq "$installer fails: exits non-zero" "1" "$rc"
  assert_contains "$installer fails: shows the installer's reason" "$installer: no network" "$output"
  assert_contains "$installer fails: says running the script again recovers" \
    "run ~/tidepool/scripts/vm-update.sh again" "$output"
  assert_not_contains "$installer fails: does not run npm" "npm" "$log"
  assert_eq "$installer fails: leaves node_modules alone" "old" "$(ls "$CHECKOUT/node_modules")"
done

# --- npm ci fails ------------------------------------------------------------
# npm ci deletes node_modules before it installs, so a failure leaves a board that cannot start.

reset_case
remote_commit README.md "new"
NPM_CI_FAILS=1
run_update
assert_eq "npm ci fails: exits non-zero" "1" "$rc"
assert_contains "npm ci fails: says running the script again recovers" \
  "run ~/tidepool/scripts/vm-update.sh again" "$output"

# --- the pull rewrites the script in place ---------------------------------------
# bash reads a script as it runs it. git swaps in a new file, which bash would never see, so a post-merge hook
# writes the new version into the very file bash has open (through a hard link to it). Every line of the new
# version is a marker that fails the run, so wherever bash resumed reading in it, the run would show it.

reset_case
rewritten="#!/usr/bin/env bash"
for _ in $(seq 1 300); do rewritten="$rewritten
echo REWRITTEN-RAN; exit 7"; done
remote_commit scripts/vm-update.sh "$rewritten"
ln "$CHECKOUT/scripts/vm-update.sh" "$CASE_DIR/running"
printf '#!/bin/sh\ngit show HEAD:scripts/vm-update.sh > "%s"\n' "$CASE_DIR/running" > "$CHECKOUT/.git/hooks/post-merge"
chmod +x "$CHECKOUT/.git/hooks/post-merge"
run_update
assert_eq "self-rewrite: exits 0" "0" "$rc"
assert_eq "self-rewrite: runs npm ci once" "1" "$(grep -c '^npm ci$' "$CMD_LOG")"
assert_not_contains "self-rewrite: runs none of the new version" "REWRITTEN-RAN" "$output"
assert_eq "self-rewrite: the file bash ran now holds the new version" "$rewritten" "$(cat "$CASE_DIR/running")"

# --- summary ---------------------------------------------------------------

echo
echo "$PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
