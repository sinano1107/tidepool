#!/usr/bin/env bash
# scripts/vm-board.sh — start the board inside the Lima VM. Launched from the
# Mac as `caffeinate -i -s limactl shell <instance> -- bash -lc '~/tidepool/scripts/vm-board.sh'`
# (ADR 0090 決定2: foreground, no launchd). The `~` has to reach the guest
# unexpanded — bare, the Mac's shell would expand it to /Users/<mac-user>, the
# read-only mount of the Mac home, which on a friend's Mac has no checkout.
#
# The board runs as a transient systemd service, not a scope (ADR 0318): when
# the board dies, systemd kills its worker containers with it, and the same
# start line works again right after a crash. --pty --pipe --wait keeps it in
# the foreground of this terminal; -G unloads the unit when it ends. Delegate=yes
# gives the board the cgroup subtree it puts the containers in; without a
# service and Delegate the board refuses to pick anything up.
#
# A service is started by the user manager, not by this shell, so it inherits
# neither this environment nor this directory: its own login shell sets PATH
# (the board spawns `claude` from ~/.local/bin), sources the state pointers in
# ~/.tidepool/env (ADR 0090 決定3) and enters the checkout. It runs package.json's
# `start` on the board's node by path, not PATH's npm and node (ADR 0520 決定2).
#
# With --pty the board's output goes only to this terminal: the unit's journal
# holds nothing but systemd's own lines. So util-linux's `script` runs the start
# line and appends what the terminal shows to ~/.tidepool/board.log, mode 600,
# with CRs and CSI sequences (colours, cursor moves) stripped — terminal title
# sequences (OSC) stay — and the board token redacted (the terminal still shows
# the token). The log is outside the board home so that a failure
# before the env is read or the home's lock is taken is kept too. ADR 0436 決定1
# does not cover it: this script writes it, not the board, and the fixed unit
# name keeps two boards in one VM from writing it at once.
set -euo pipefail

if [[ "${1:-}" != --inner ]]; then
  umask 077
  rc=0
  # Not `exec script`: with it, `script` did not end when the board did.
  script -q -e -f -c "bash $(printf %q "$0") --inner" \
    >(sed -uE $'s/\r//g; s/\x1b\\[[0-9;?!]*[a-zA-Z]//g; s/(token[=:] *|Bearer )[A-Za-z0-9_-]+/\\1<redacted>/g' >> "$HOME/.tidepool/board.log") || rc=$?
  # The last lines say why the board fell over: let sed write them before the terminal closes.
  wait
  exit "$rc"
fi

exec systemd-run --user --unit tidepool-board -p Delegate=yes --pty --pipe --wait -G -- \
  bash -lc 'export PATH="$HOME/.local/bin:$PATH" && source "$HOME/.tidepool/env" && cd "$HOME/tidepool" && exec /usr/local/lib/tidepool/board-node/bin/node --import tsx src/main.ts'
