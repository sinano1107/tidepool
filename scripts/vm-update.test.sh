#!/usr/bin/env bash
# Tests for scripts/vm-update.sh (issue #4424). Same shape as scripts/mac-install.test.sh: stubs record every
# external command, each case runs the script in a fresh subprocess so its `set -e` is real, and the summary is
# PASS/FAIL counts. PATH inside each case is the stub dir plus /usr/bin:/bin, so no real `systemctl` or `npm` is
# ever reached. `git` is the real one: each case builds a bare remote and a clone at $HOME/tidepool, so HEAD and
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
# systemctl answers "active" only to the exact query the script must send, so a wrong unit name or a missing
# --user reads as a stopped board and the active case goes red. npm models the bug the script exists to avoid:
# `npm install` rewrites the lock, `npm ci` only rebuilds node_modules.

write_stubs() {
  cat > "$STUB_DIR/systemctl" << 'STUB'
#!/bin/bash
echo "systemctl $*" >> "$CMD_LOG"
case "$*" in
  "--user is-active --quiet tidepool-board" | "--user is-active tidepool-board")
    [ "$BOARD_STATE" = active ] && exit 0 || exit 3 ;;
esac
exit 3
STUB

  cat > "$STUB_DIR/npm" << 'STUB'
#!/bin/bash
echo "npm $*" >> "$CMD_LOG"
case "$1" in
  install) echo "rewritten" >> package-lock.json ;;
  ci)
    rm -rf node_modules
    [ "$NPM_CI_FAILS" = 1 ] && { echo "npm ERR! network" >&2; exit 1; }
    mkdir -p node_modules && touch node_modules/fresh ;;
esac
exit 0
STUB
  chmod +x "$STUB_DIR"/*
}

# --- case setup ------------------------------------------------------------

G=(git -c user.name=test -c user.email=test@example.com -c init.defaultBranch=main)

CASE_N=0
reset_case() {
  CASE_N=$((CASE_N + 1))
  CASE_DIR="$WORK_DIR/case$CASE_N"
  STUB_DIR="$CASE_DIR/bin"
  CMD_LOG="$CASE_DIR/cmd.log"
  REMOTE="$CASE_DIR/remote.git"
  UPSTREAM="$CASE_DIR/upstream"
  CHECKOUT="$CASE_DIR/tidepool"
  mkdir -p "$STUB_DIR"
  : > "$CMD_LOG"
  BOARD_STATE=inactive
  NPM_CI_FAILS=0

  "${G[@]}" init -q --bare "$REMOTE"
  "${G[@]}" init -q "$UPSTREAM"
  mkdir -p "$UPSTREAM/scripts"
  cp "$SCRIPT_DIR/vm-update.sh" "$UPSTREAM/scripts/vm-update.sh"
  echo '{"lockfileVersion": 3}' > "$UPSTREAM/package-lock.json"
  echo 'node_modules/' > "$UPSTREAM/.gitignore"
  "${G[@]}" -C "$UPSTREAM" add -A
  "${G[@]}" -C "$UPSTREAM" commit -qm initial
  "${G[@]}" -C "$UPSTREAM" push -q "$REMOTE" HEAD:main
  "${G[@]}" clone -q "$REMOTE" "$CHECKOUT"
  mkdir -p "$CHECKOUT/node_modules" && touch "$CHECKOUT/node_modules/old"
}

# A new commit on the remote, for the checkout to pull. $1 is the file to change, $2 its new content.
remote_commit() {
  mkdir -p "$(dirname "$UPSTREAM/$1")"
  printf '%s\n' "$2" > "$UPSTREAM/$1"
  "${G[@]}" -C "$UPSTREAM" add -A
  "${G[@]}" -C "$UPSTREAM" commit -qm "change $1"
  "${G[@]}" -C "$UPSTREAM" push -q "$REMOTE" HEAD:main
}

# run_update sets $rc, $output and $log.
run_update() {
  write_stubs
  output=$(env PATH="$STUB_DIR:/usr/bin:/bin" HOME="$CASE_DIR" CMD_LOG="$CMD_LOG" \
    BOARD_STATE="$BOARD_STATE" NPM_CI_FAILS="$NPM_CI_FAILS" \
    "$CHECKOUT/scripts/vm-update.sh" 2>&1) && rc=0 || rc=$?
  log="$(cat "$CMD_LOG")"
}

head_of() { git -C "$1" rev-parse HEAD; }

# --- the board is running ----------------------------------------------------

reset_case
remote_commit README.md "new"
BOARD_STATE=active
before="$(head_of "$CHECKOUT")"
run_update
assert_eq "active: exits non-zero" "1" "$rc"
assert_contains "active: says to stop the board" "systemctl --user stop tidepool-board" "$output"
assert_eq "active: leaves HEAD where it was" "$before" "$(head_of "$CHECKOUT")"
assert_eq "active: leaves node_modules alone" "old" "$(ls "$CHECKOUT/node_modules")"
assert_not_contains "active: does not run npm" "npm" "$log"

# --- the board is stopped ----------------------------------------------------

reset_case
remote_commit README.md "new"
run_update
assert_eq "inactive: exits 0" "0" "$rc"
assert_eq "inactive: asks about the board, then installs from the lock" \
  "systemctl --user is-active --quiet tidepool-board
npm ci" "$log"
assert_eq "inactive: pulls the remote's main" "$(head_of "$REMOTE")" "$(head_of "$CHECKOUT")"
assert_eq "inactive: leaves the checkout clean" "" "$(git -C "$CHECKOUT" status --porcelain)"
assert_eq "inactive: rebuilds node_modules" "fresh" "$(ls "$CHECKOUT/node_modules")"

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

# --- npm ci fails ------------------------------------------------------------
# npm ci deletes node_modules before it installs, so a failure leaves a board that cannot start.

reset_case
remote_commit README.md "new"
NPM_CI_FAILS=1
run_update
assert_eq "npm ci fails: exits non-zero" "1" "$rc"
assert_contains "npm ci fails: says running the script again recovers" \
  "run ~/tidepool/scripts/vm-update.sh again" "$output"

# --- the pull rewrites the script itself -----------------------------------------
# bash reads a script as it runs it. The new version is every line a marker that fails the run, so wherever bash
# resumed reading in it, the run would show it.

reset_case
rewritten="#!/usr/bin/env bash"
for _ in $(seq 1 300); do rewritten="$rewritten
echo REWRITTEN-RAN; exit 7"; done
remote_commit scripts/vm-update.sh "$rewritten"
run_update
assert_eq "self-rewrite: exits 0" "0" "$rc"
assert_eq "self-rewrite: runs npm ci once" "1" "$(grep -c '^npm ci$' "$CMD_LOG")"
assert_not_contains "self-rewrite: runs none of the new version" "REWRITTEN-RAN" "$output"
assert_eq "self-rewrite: the checkout now holds the new version" "$rewritten" "$(cat "$CHECKOUT/scripts/vm-update.sh")"

# --- summary ---------------------------------------------------------------

echo
echo "$PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
