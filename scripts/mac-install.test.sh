#!/usr/bin/env bash
# Tests for scripts/mac-install.sh and scripts/vm-board.sh (issue #484).
# Same shape as scripts/deploy-pi.test.sh: stubs record every external
# command, each case runs the script in a fresh `bash -c` subprocess so its
# `set -e` is real, and the summary is PASS/FAIL counts. Cases source the
# script and call main; the `curl | bash` case pipes it into bash instead,
# because that invocation is the only one where BASH_SOURCE is unset.
#
# What is pinned here is external behaviour at the command boundary: which
# commands run, in what order, and which are skipped on a second run. No real
# `limactl` is ever reached — PATH inside each case is the stub dir plus
# /usr/bin:/bin only, never Homebrew's, because this Mac has a real Lima
# instance named `tidepool` that a stray call would restart.
#
# Provisioning itself is not covered: the template's scripts are exercised by
# the real acceptance run (#482), not here.
#
# Run: bash scripts/mac-install.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

DEFAULT_TEMPLATE_URL="https://raw.githubusercontent.com/sinano1107/tidepool/main/lima/tidepool.yaml"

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
# Every stub appends its invocation to $CMD_LOG (a file, not a variable: the
# installer reads stub output through `$(...)`, which runs in a subshell where
# a variable assignment would be lost). VM-side commands are only ever reached
# through `limactl shell`, so the limactl stub answers them by matching the
# inner command string against the case's state variables.

write_stubs() {
  cat > "$STUB_DIR/uname" <<'STUB'
#!/bin/bash
echo "uname $*" >> "$CMD_LOG"
if [ "${1:-}" = "-m" ]; then echo "$UNAME_M"; fi
exit 0
STUB

  cat > "$STUB_DIR/brew" <<'STUB'
#!/bin/bash
echo "brew $*" >> "$CMD_LOG"
if [ "${1:-}" = "install" ] && [ "${2:-}" = "lima" ]; then
  cp "$LIMACTL_SRC" "$STUB_DIR/limactl"
  chmod +x "$STUB_DIR/limactl"
fi
exit 0
STUB

  cat > "$STUB_DIR/sysctl" <<'STUB'
#!/bin/bash
echo "sysctl $*" >> "$CMD_LOG"
echo "$MEMSIZE"
STUB

  # Held aside rather than installed: `brew install lima` copies it into place,
  # so the fresh case can prove the installer really goes through Homebrew.
  cat > "$LIMACTL_SRC" <<'STUB'
#!/bin/bash
sub="$1"; shift
case "$sub" in
  list)
    echo "limactl list $*" >> "$CMD_LOG"
    [ "$INSTANCE_EXISTS" = "1" ] || exit 1
    echo "$INSTANCE_STATUS"
    ;;
  start)
    echo "limactl start $*" >> "$CMD_LOG"
    ;;
  shell)
    name="$1"; shift
    shift # --
    shift # bash
    shift # -lc
    cmd="$1"
    echo "vm($name) $cmd" >> "$CMD_LOG"
    case "$cmd" in
      "gh auth status")
        [ "$GH_LOGGED_IN" = "1" ] || exit 1 ;;
      "claude auth status --json")
        if [ "$CLAUDE_LOGGED_IN" = "1" ]; then
          echo '{"loggedIn": true, "account": "someone@example.com"}'
        else
          echo '{"loggedIn": false}'
        fi ;;
      "git config --global user.name && git config --global user.email")
        [ "$GIT_IDENTITY_SET" = "1" ] || exit 1
        echo "Existing Name"
        echo "existing@example.com" ;;
      "gh api user"*)
        printf 'testlogin\t4242\tTest $User\n' ;;
      "gh repo view "*)
        [ "$REGISTRY_REPO_EXISTS" = "1" ] || exit 1 ;;
      *"test -n \"\$TIDEPOOL_HOME\""*)
        [ "$HOME_ENV_SET" = "1" ] || exit 1 ;;
      *"test -d"*)
        [ "$REGISTRY_CLONED" = "1" ] || exit 1 ;;
      *"ls-remote --heads origin")
        if [ "$REGISTRY_SEEDED" = "1" ]; then echo "abc123	refs/heads/main"; fi ;;
      *) : ;;
    esac
    ;;
  *)
    echo "limactl $sub $*" >> "$CMD_LOG"
    ;;
esac
exit 0
STUB
}

# --- case setup ------------------------------------------------------------

CASE_N=0
reset_case() {
  CASE_N=$((CASE_N + 1))
  CASE_DIR="$WORK_DIR/case$CASE_N"
  STUB_DIR="$CASE_DIR/bin"
  LIMACTL_SRC="$CASE_DIR/limactl.src"
  CMD_LOG="$CASE_DIR/cmd.log"
  mkdir -p "$STUB_DIR"
  : > "$CMD_LOG"

  UNAME_M="arm64"
  MEMSIZE=17179869184
  BREW_INSTALLED=1
  LIMA_INSTALLED=0
  INSTANCE_EXISTS=0
  INSTANCE_STATUS="Running"
  GH_LOGGED_IN=0
  CLAUDE_LOGGED_IN=0
  GIT_IDENTITY_SET=0
  REGISTRY_REPO_EXISTS=0
  REGISTRY_CLONED=0
  REGISTRY_SEEDED=0
  HOME_ENV_SET=1
  EXTRA_ENV=""
  STDIN_PIPE=0
  PIPE_TRAILER=""
}

# run_install sets $rc, $output and $log. main() runs as a bare top-level
# command in a separate subprocess (deploy-pi.test.sh's run_verify pattern) so
# a `set -e` abort inside it is not suspended by this script's own `||` capture.
run_install() {
  write_stubs
  chmod +x "$STUB_DIR"/*
  if [ "$BREW_INSTALLED" != "1" ]; then rm -f "$STUB_DIR/brew"; fi
  if [ "$LIMA_INSTALLED" = "1" ]; then
    cp "$LIMACTL_SRC" "$STUB_DIR/limactl"
    chmod +x "$STUB_DIR/limactl"
  fi

  if [ "$STDIN_PIPE" = "1" ]; then
    output=$(run_main '{ cat "$SCRIPT_DIR/mac-install.sh"; printf "%s\n" "$PIPE_TRAILER"; } | bash' 2>&1) \
      && rc=0 || rc=$?
  else
    output=$(run_main 'set -euo pipefail; source "$SCRIPT_DIR/mac-install.sh"; main' < /dev/null 2>&1) \
      && rc=0 || rc=$?
  fi
  log="$(cat "$CMD_LOG")"
}

# run_main is split out so the caller can choose the invocation: sourcing the
# script (every case but one) or piping it into bash the way `curl | bash`
# does. An unquoted "< /dev/null" in a variable would be words, not a
# redirection, so stdin is the caller's to pick too.
run_main() {
  env \
    PATH="$STUB_DIR:/usr/bin:/bin" \
    HOME="$CASE_DIR" \
    CMD_LOG="$CMD_LOG" \
    STUB_DIR="$STUB_DIR" \
    LIMACTL_SRC="$LIMACTL_SRC" \
    UNAME_M="$UNAME_M" \
    MEMSIZE="$MEMSIZE" \
    INSTANCE_EXISTS="$INSTANCE_EXISTS" \
    INSTANCE_STATUS="$INSTANCE_STATUS" \
    GH_LOGGED_IN="$GH_LOGGED_IN" \
    CLAUDE_LOGGED_IN="$CLAUDE_LOGGED_IN" \
    GIT_IDENTITY_SET="$GIT_IDENTITY_SET" \
    REGISTRY_REPO_EXISTS="$REGISTRY_REPO_EXISTS" \
    REGISTRY_CLONED="$REGISTRY_CLONED" \
    REGISTRY_SEEDED="$REGISTRY_SEEDED" \
    HOME_ENV_SET="$HOME_ENV_SET" \
    SCRIPT_DIR="$SCRIPT_DIR" \
    PIPE_TRAILER="$PIPE_TRAILER" \
    ${EXTRA_ENV} \
    bash -c "$1"
}

# --- precheck ---------------------------------------------------------------

reset_case
UNAME_M="x86_64"
run_install
assert_eq "precheck: non-arm64 Mac exits non-zero" "1" "$rc"
assert_contains "precheck: names Apple Silicon" "Apple Silicon" "$output"
assert_eq "precheck: stops before brew and limactl" "uname -m" "$log"

reset_case
BREW_INSTALLED=0
run_install
assert_eq "precheck: missing Homebrew exits non-zero" "1" "$rc"
assert_contains "precheck: names Homebrew" "Homebrew" "$output"
assert_eq "precheck: no limactl call without Homebrew" "uname -m" "$log"

reset_case
BREW_INSTALLED=0
run_install
assert_contains "precheck: names the GitHub account it will need" "GitHub" "$output"
assert_contains "precheck: names the Claude subscription it will need" "Claude" "$output"

# --- fresh Mac --------------------------------------------------------------
# The full order of operations, pinned as one exact log: this is the sequence
# ADR 0101 決定1 describes, and the only place it is written down as machine
# -checkable text.

reset_case
run_install
assert_eq "fresh: exits 0" "0" "$rc"
assert_eq "fresh: runs the whole sequence in order" "uname -m
brew install lima
limactl list --format {{.Status}} tidepool
sysctl -n hw.memsize
limactl start --tty=false --progress --name tidepool $DEFAULT_TEMPLATE_URL
vm(tidepool) gh auth status
vm(tidepool) gh auth login --git-protocol https --web
vm(tidepool) gh auth setup-git
vm(tidepool) claude auth status --json
vm(tidepool) claude auth login
vm(tidepool) cd ~/tidepool && node scripts/prepare-claude-cli.mjs ~/tidepool
vm(tidepool) gh api user --jq '[.login, .id, (.name // \"\")] | @tsv'
vm(tidepool) git config --global user.name && git config --global user.email
vm(tidepool) git config --global user.name Test\\ \\\$User
vm(tidepool) git config --global user.email 4242+testlogin@users.noreply.github.com
vm(tidepool) source ~/.tidepool/env && test -n \"\$TIDEPOOL_HOME\"
vm(tidepool) source ~/.tidepool/env && cd ~/tidepool && npm run create-home
vm(tidepool) gh repo view testlogin/tidepool-registry
vm(tidepool) gh repo create testlogin/tidepool-registry --private
vm(tidepool) source ~/.tidepool/env && test -d \"\$TIDEPOOL_HOME/registry/.git\"
vm(tidepool) source ~/.tidepool/env && git clone https://github.com/testlogin/tidepool-registry.git \"\$TIDEPOOL_HOME/registry\"
vm(tidepool) source ~/.tidepool/env && git -C \"\$TIDEPOOL_HOME/registry\" ls-remote --heads origin
vm(tidepool) source ~/.tidepool/env && cd ~/tidepool && npm run init-registry" "$log"
assert_not_contains "fresh: the seed places the belonging mark, so no re-marking is asked for" "mark-belonging" "$output"
assert_contains "fresh: prints the start line" \
  "caffeinate -i -s limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-board.sh'" "$output"
assert_contains "fresh: prints the update line" \
  "limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-update.sh'" "$output"
assert_contains "fresh: prints the stop line" \
  "limactl shell tidepool -- systemctl --user stop tidepool-board" "$output"
assert_not_contains "fresh: the board is no longer a scope" "tidepool-board.scope" "$output"
assert_contains "fresh: points at the first-boot bootstrap URL" "bootstrap" "$output"

# --- a Mac too small for the VM ------------------------------------------------

reset_case
MEMSIZE=8589934592
run_install
assert_eq "8 GB Mac: exits non-zero" "1" "$rc"
assert_contains "8 GB Mac: names the memory it needs" "less than 16 GB of memory" "$output"
assert_not_contains "8 GB Mac: creates no VM" "limactl start" "$log"

reset_case
MEMSIZE=8589934592
LIMA_INSTALLED=1
INSTANCE_EXISTS=1
run_install
assert_eq "8 GB Mac with a VM already: keeps going" "0" "$rc"

# --- resume after an interruption -------------------------------------------

reset_case
LIMA_INSTALLED=1
INSTANCE_EXISTS=1
GH_LOGGED_IN=1
CLAUDE_LOGGED_IN=1
GIT_IDENTITY_SET=1
REGISTRY_REPO_EXISTS=1
REGISTRY_CLONED=1
run_install
assert_eq "resume: exits 0" "0" "$rc"
assert_not_contains "resume: does not reinstall Lima" "brew install" "$log"
assert_not_contains "resume: does not touch the existing VM" "limactl start" "$log"
assert_not_contains "resume: skips the gh login" "gh auth login" "$log"
assert_not_contains "resume: skips the claude login" "claude auth login" "$log"
assert_not_contains "resume: skips creating the registry repository" "gh repo create" "$log"
assert_not_contains "resume: skips cloning the registry" "git clone" "$log"
assert_contains "resume: still sets up git credentials (a run may have stopped between login and setup-git)" "gh auth setup-git" "$log"
assert_not_contains "resume: leaves the existing git identity alone" "user.name Test" "$log"
assert_contains "resume: still prepares the Claude CLI config" "node scripts/prepare-claude-cli.mjs" "$log"
assert_contains "resume: still seeds the unseeded registry" "npm run init-registry" "$log"

reset_case
LIMA_INSTALLED=1
INSTANCE_EXISTS=1
INSTANCE_STATUS="Stopped"
GH_LOGGED_IN=1
CLAUDE_LOGGED_IN=1
GIT_IDENTITY_SET=1
REGISTRY_REPO_EXISTS=1
REGISTRY_CLONED=1
REGISTRY_SEEDED=1
run_install
assert_contains "resume: restarts a stopped VM by name only" "limactl start tidepool" "$log"

# --- re-run on a finished setup ---------------------------------------------
# Usable as a "check my setup" command: nothing that creates or changes state
# runs. Preparing the Claude CLI config and creating the board home are the
# deliberate exceptions — both are idempotent and cheap, so they are not
# state-checked (#442 / #682, ADR 0436 決定5).

reset_case
LIMA_INSTALLED=1
INSTANCE_EXISTS=1
GH_LOGGED_IN=1
CLAUDE_LOGGED_IN=1
GIT_IDENTITY_SET=1
REGISTRY_REPO_EXISTS=1
REGISTRY_CLONED=1
REGISTRY_SEEDED=1
run_install
assert_eq "re-run: exits 0" "0" "$rc"
for mutating in "brew install" "limactl start" "gh auth login" "claude auth login" \
  "user.name Test" "gh repo create" "git clone" "npm run init-registry"; do
  assert_not_contains "re-run: does not run [$mutating]" "$mutating" "$log"
done
assert_contains "re-run: still prints the start line" \
  "caffeinate -i -s limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-board.sh'" "$output"
assert_contains "re-run: still makes sure the board home exists" "npm run create-home" "$log"
# A rebuilt VM has a new board home, and an existing registry carries the old
# home's mark (or none): the board stops until a human re-marks and merges
# (ADR 0436 決定3・4). The installer only says how — each run of the mark
# command would push another branch.
assert_contains "re-run: an already seeded registry is re-marked by the human" \
  "limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && cd ~/tidepool && npm run mark-belonging -- --registry'" "$output"
assert_contains "re-run: names the merge that makes the mark take effect" "merge the branch" "$output"

# --- a VM from before the board home ----------------------------------------
# Its ~/.tidepool/env predates TIDEPOOL_HOME (the template writes it once), so
# "$TIDEPOOL_HOME/registry" would be /registry. Boards are rebuilt, not
# migrated (ADR 0436): stop and say so.

reset_case
LIMA_INSTALLED=1
INSTANCE_EXISTS=1
GH_LOGGED_IN=1
CLAUDE_LOGGED_IN=1
GIT_IDENTITY_SET=1
HOME_ENV_SET=0
run_install
assert_eq "old VM env: exits non-zero" "1" "$rc"
assert_contains "old VM env: names the missing TIDEPOOL_HOME" "TIDEPOOL_HOME" "$output"
assert_contains "old VM env: says to rebuild the VM" "limactl delete -f tidepool" "$output"
assert_not_contains "old VM env: creates no home" "create-home" "$log"
assert_not_contains "old VM env: clones nothing" "git clone" "$log"

# --- instance name and template overrides -----------------------------------

reset_case
EXTRA_ENV="TIDEPOOL_VM=other TIDEPOOL_TEMPLATE_URL=file:///tmp/branch.yaml"
run_install
assert_eq "override: exits 0" "0" "$rc"
assert_not_contains "override: never names the default instance" "tidepool)" "$log"
assert_not_contains "override: never names the default instance in limactl args" "--name tidepool" "$log"
assert_contains "override: starts the named instance from the given template" \
  "limactl start --tty=false --progress --name other file:///tmp/branch.yaml" "$log"
assert_contains "override: prints the start line for the named instance" \
  "caffeinate -i -s limactl shell other -- bash -lc '~/tidepool/scripts/vm-board.sh'" "$output"

# --- curl | bash ------------------------------------------------------------
# The documented invocation, and the only one bash reads from stdin. Two things
# follow from that, and both are pinned here:
#
#   1. BASH_SOURCE is unset, so the guard around main has to survive `set -u`.
#   2. bash goes on reading fd 0 after main returns, so main has to end the
#      script itself. Where a controlling terminal exists, fd 0 by then is the
#      terminal and what the owner types next would run as the rest of the
#      script; here there is none, so fd 0 is still the pipe and the leak shows
#      as the appended line running.
#
# reattach_tty declines without a controlling terminal (CI, this test) and
# `set -e` must not take the run down with it — the exit code below covers it.

reset_case
STDIN_PIPE=1
run_install
assert_eq "piped stdin: the run survives a declined reattach" "0" "$rc"
assert_contains "piped stdin: still reaches the end" "npm run init-registry" "$log"

# Whatever follows the script on fd 0 must not be read as more script.
reset_case
STDIN_PIPE=1
PIPE_TRAILER='echo LEAKED-TRAILER'
run_install
assert_eq "piped stdin: trailing input does not abort the run" "0" "$rc"
assert_not_contains "piped stdin: stops reading fd 0 once main is done" "LEAKED-TRAILER" "$output"

# --- vm-board.sh ------------------------------------------------------------
# The board runs as a transient service: the user manager starts it, so it
# inherits neither vm-board.sh's environment nor its directory. The stub
# systemd-run models that by running the command after `--` in a scrubbed
# environment with only HOME, the way the manager does, with the board's node
# swapped for a stub that reports what the board would start with. macOS's
# `script` takes other arguments than util-linux's, so it is a stub too: it runs
# the -c command and copies its output to the file. What reaches board.log is
# pinned in tests/mac-first-boot.test.ts, which CI runs.

reset_case
mkdir -p "$CASE_DIR/tidepool" "$CASE_DIR/.tidepool" "$CASE_DIR/.local/bin" "$STUB_DIR"
cat > "$CASE_DIR/.tidepool/env" <<'ENV'
export TIDEPOOL_HOME="$HOME/.tidepool/board"
ENV
cat > "$STUB_DIR/systemd-run" <<'STUB'
#!/bin/bash
echo "systemd-run $*"
while [ "$1" != "--" ]; do shift; done
shift
cd /
node=/usr/local/lib/tidepool/board-node/bin/node
exec env -i HOME="$HOME" PATH=/usr/bin:/bin "${@/$node/$HOME/board-node}"
STUB
cat > "$STUB_DIR/script" <<'STUB'
#!/bin/bash
set -o pipefail
while [ "$1" != "-c" ]; do shift; done
bash -c "$2" 2>&1 | tee "$3"
STUB
cat > "$CASE_DIR/board-node" <<'STUB'
#!/bin/bash
echo "board-node $*"
echo "TIDEPOOL_HOME=$TIDEPOOL_HOME"
echo "cwd=$PWD"
echo "PATH=$PATH"
STUB
chmod +x "$STUB_DIR/systemd-run" "$STUB_DIR/script" "$CASE_DIR/board-node"
board_out=$(env PATH="$STUB_DIR:/usr/bin:/bin" HOME="$CASE_DIR" \
  bash "$SCRIPT_DIR/vm-board.sh" 2>&1) && rc=0 || rc=$?
assert_eq "vm-board: exits 0" "0" "$rc"
assert_contains "vm-board: runs the board as a foreground transient service with a delegated cgroup" \
  "systemd-run --user --unit tidepool-board -p Delegate=yes --pty --pipe --wait -G -- bash -lc" "$board_out"
assert_contains "vm-board: the service starts the board" "board-node --import tsx src/main.ts" "$board_out"
assert_contains "vm-board: exports the environment file to the board" \
  "TIDEPOOL_HOME=$CASE_DIR/.tidepool/board" "$board_out"
assert_contains "vm-board: starts from the checkout" "cwd=$CASE_DIR/tidepool" "$board_out"
assert_contains "vm-board: puts the claude install location on PATH" \
  "PATH=$CASE_DIR/.local/bin:" "$board_out"

# --- summary ---------------------------------------------------------------

echo
echo "$PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
