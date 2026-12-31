#!/usr/bin/env bash
# scripts/mac-install.sh — set up a Tidepool board on an Apple Silicon Mac
# with one command (ADR 0101). Creates a Lima VM from the template in this
# repository, walks the two browser logins inside it, and leaves the board
# ready to start.
#
#   curl -fsSL https://raw.githubusercontent.com/sinano1107/tidepool/main/scripts/mac-install.sh | bash
#
# Every stage checks its own state first, so an interrupted run continues
# where it stopped and a run on a finished setup changes nothing.
# macOS ships bash 3.2 and `curl | bash` uses it — keep this 3.2-compatible.

set -euo pipefail

log() { printf '\033[1;34m[tidepool]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[FAIL]\033[0m %s\n' "$*" >&2; exit 1; }

VM="${TIDEPOOL_VM:-tidepool}"
TEMPLATE_URL="${TIDEPOOL_TEMPLATE_URL:-https://raw.githubusercontent.com/sinano1107/tidepool/main/lima/tidepool.yaml}"

# Piped in through `curl | bash`, stdin is the pipe, but `gh auth login` and
# `claude auth login` below want a terminal. Reattach to the controlling one
# by its real device rather than /dev/tty: /dev/tty is the alias for whatever
# the controlling terminal is, and a fd opened on it does not carry the
# owner's keystrokes through `limactl shell` into the VM — the login prompt
# arrives and then sits there unanswerable, with ^C ignored (measured on the
# acceptance run of #484; a fd on /dev/ttysNNN works from the same script).
# A machine without a controlling terminal (CI, a detached shell) must not die
# here, so every step can decline and the failing redirection is contained in
# its own group.
reattach_tty() {
  if [[ -t 0 ]]; then return; fi
  local dev
  # `|| true`: under `pipefail` the assignment carries the pipeline's status,
  # so a missing `ps` would abort the run here rather than decline.
  dev="$(ps -o tty= -p $$ 2> /dev/null | tr -d '[:space:]')" || true
  # No controlling terminal: macOS prints "??", Linux "?".
  if [[ -z "$dev" || "$dev" == *'?'* || ! -e "/dev/$dev" ]]; then return; fi
  { exec < "/dev/$dev"; } 2> /dev/null || true
}

# Every VM-side command goes through here. `bash -lc` because a login shell is
# what puts ~/.local/bin (the `claude` install location) on PATH, and every
# command names its own directory because `limactl shell` starts in the Mac's
# cwd, which is mounted read-only inside the VM.
vm() { limactl shell "$VM" -- bash -lc "$*"; }

precheck() {
  [[ "$(uname -m)" == "arm64" ]] \
    || fail "this needs an Apple Silicon Mac (Intel Macs cannot run the board's VM). You also need Homebrew, a GitHub account, and a Claude subscription."
  command -v brew > /dev/null \
    || fail "Homebrew is missing — install it from https://brew.sh and run this again. You also need a GitHub account and a Claude subscription."
}

announce() {
  log "Setting up a Tidepool board in a Linux VM on this Mac."
  log "You will need: 16 GB of memory in this Mac, a GitHub account, and a Claude subscription to log in with."
  log "Node, the claude CLI and gh are installed inside the VM, not on your Mac."
  log "First run downloads a ~941 MB VM image and takes about 30 minutes."
}

ensure_lima() {
  command -v limactl > /dev/null || brew install lima
}

ensure_vm() {
  local status
  status="$(limactl list --format '{{.Status}}' "$VM" 2> /dev/null || true)"
  if [[ -z "$status" ]]; then
    # The VM alone takes 8 GiB (lima/tidepool.yaml). Checked only before creating one: an existing VM keeps its size.
    (( $(sysctl -n hw.memsize) >= 16 * 1024 * 1024 * 1024 )) \
      || fail "this Mac has less than 16 GB of memory, and the board's VM takes 8 GiB of it. No VM was created."
    log "Creating the VM '$VM' — this is the long part; provisioning progress follows."
    limactl start --tty=false --progress --name "$VM" "$TEMPLATE_URL"
  elif [[ "$status" != "Running" ]]; then
    log "Starting the existing VM '$VM'."
    limactl start "$VM"
  fi
}

ensure_gh_login() {
  if vm 'gh auth status' > /dev/null 2>&1; then
    log "gh is already logged in inside the VM."
  else
    log "Logging the VM's gh in — it gives you a URL and a one-time code to use in your Mac's browser. This is the VM's own login, not your Mac's."
    vm 'gh auth login --git-protocol https --web'
  fi
  # Always: a run interrupted between the login and this step would otherwise
  # skip both on resume, and the HTTPS clone of the private registry then
  # fails. setup-git is idempotent.
  vm 'gh auth setup-git'
}

ensure_claude_login() {
  if vm 'claude auth status --json' 2> /dev/null | grep -q '"loggedIn"[[:space:]]*:[[:space:]]*true'; then
    log "claude is already logged in inside the VM."
    return
  fi
  log "Logging the VM's claude in — it gives you a URL to open in your Mac's browser, and needs your Claude subscription."
  vm 'claude auth login'
}

# Without this the board's `claude --safe-mode` usage scrape stops at one of the
# CLI's first-run dialogs — folder trust (#442) or onboarding (#682) — and the
# board silently picks nothing up. Idempotent, so it runs on every pass rather
# than being state-checked.
prepare_claude_cli() {
  vm 'cd ~/tidepool && node scripts/prepare-claude-cli.mjs ~/tidepool'
}

fetch_github_user() {
  local tsv
  tsv="$(vm "gh api user --jq '[.login, .id, (.name // \"\")] | @tsv'")"
  IFS=$'\t' read -r LOGIN USER_ID USER_NAME <<< "$tsv"
  [[ -n "${LOGIN:-}" ]] || fail "could not read your GitHub login from the VM's gh"
  [[ -n "${USER_NAME:-}" ]] || USER_NAME="$LOGIN"
}

ensure_git_identity() {
  if vm 'git config --global user.name && git config --global user.email' > /dev/null 2>&1; then
    log "The VM already has a git identity."
    return
  fi
  # %q: the display name is whatever the GitHub profile says, and it lands
  # inside a `bash -lc` string in the VM — quotes, `$` and backticks in it must
  # stay text.
  vm "git config --global user.name $(printf %q "$USER_NAME")"
  vm "git config --global user.email $USER_ID+$LOGIN@users.noreply.github.com"
}

# The board refuses to start without its board home, and never creates one
# itself (ADR 0436 決定5). Idempotent — an existing home keeps its identifier —
# so it runs on every pass rather than being state-checked.
# A VM provisioned before the board home has an env file without
# TIDEPOOL_HOME (the template writes it once), and every path below would land
# at the root. Boards are rebuilt, not migrated (ADR 0436).
ensure_home() {
  vm 'source ~/.tidepool/env && test -n "$TIDEPOOL_HOME"' \
    || fail "~/.tidepool/env in the VM '$VM' does not set TIDEPOOL_HOME — the VM predates the board home. Rebuild it: limactl delete -f $VM, then run this again."
  vm 'source ~/.tidepool/env && cd ~/tidepool && npm run create-home'
}

ensure_registry() {
  if vm "gh repo view $LOGIN/tidepool-registry" > /dev/null 2>&1; then
    log "The registry repository already exists."
  else
    log "Creating your private $LOGIN/tidepool-registry repository."
    vm "gh repo create $LOGIN/tidepool-registry --private"
  fi

  # The board reads the registry clone at its fixed path in the home (ADR 0436 決定1).
  if ! vm 'source ~/.tidepool/env && test -d "$TIDEPOOL_HOME/registry/.git"'; then
    vm "source ~/.tidepool/env && git clone https://github.com/$LOGIN/tidepool-registry.git \"\$TIDEPOOL_HOME/registry\""
  fi

  # init-registry refuses a non-empty remote itself (ADR 0089); this check only
  # keeps a re-run from printing that refusal.
  if [[ -n "$(vm 'source ~/.tidepool/env && git -C "$TIDEPOOL_HOME/registry" ls-remote --heads origin')" ]]; then
    # A rebuilt VM has a new board home, and the registry carries the old
    # home's belonging mark (or none): the board stops on it until a human
    # re-marks it and merges (ADR 0436 決定3・4). Only said here — every run of
    # the mark command would push another branch.
    log "The registry is already seeded. Make sure it carries this board home's belonging mark:"
    echo
    echo "  limactl shell $VM -- bash -lc 'source ~/.tidepool/env && cd ~/tidepool && npm run mark-belonging -- --registry'"
    echo
    log "If it pushes a branch, merge the branch into main on GitHub before you start the board —"
    log "until then the board stops with the registry unreadable. If it says nothing to do, you are set."
  else
    log "Seeding the registry."
    vm 'source ~/.tidepool/env && cd ~/tidepool && npm run init-registry'
  fi
}

print_next_steps() {
  log "Done. Start the board from this Mac with:"
  echo
  echo "  caffeinate -i -s limactl shell $VM -- bash -lc '~/tidepool/scripts/vm-board.sh'"
  echo
  log "Leave it running in the foreground. The first boot prints a one-time bootstrap URL —"
  log "open that in your browser first, then the WebUI at http://127.0.0.1:4589."
  log "To stop the board:"
  echo
  echo "  limactl shell $VM -- systemctl --user stop tidepool-board"
  echo
  log "Ctrl-C in the same terminal also stops it, the same as stop: running sessions are not"
  log "wound down and come back as a retry question. If the board falls over, type the start"
  log "line again; the reason is at the end of the board's log:"
  echo
  echo "  limactl shell $VM -- bash -lc 'tail -n 100 ~/.tidepool/board.log'"
  echo
  log "To update Tidepool later (your decision, never automatic):"
  echo
  echo "  limactl shell $VM -- bash -lc '~/tidepool/scripts/vm-update.sh'"
  echo
}

main() {
  precheck
  reattach_tty
  announce
  ensure_lima
  ensure_vm
  ensure_gh_login
  ensure_claude_login
  prepare_claude_cli
  fetch_github_user
  ensure_git_identity
  ensure_home
  ensure_registry
  print_next_steps
}

# Guarded so scripts/mac-install.test.sh can `source` this file and call main()
# against its stubs. Under `curl | bash` bash reads this script from stdin and
# leaves BASH_SOURCE unset, so the default is what keeps `set -u` from killing
# the documented invocation; $0 is "bash" in that case, and matches.
if [[ "${BASH_SOURCE[0]:-$0}" == "${0}" ]]; then
  main "$@"
  # Also only under `curl | bash`: bash is still reading commands from fd 0,
  # which reattach_tty pointed at the terminal — without this it would read
  # whatever the owner types next as the rest of the script. Nothing may be
  # added after `fi`: piped, it would never run.
  exit
fi
