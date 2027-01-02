#!/usr/bin/env bash
# scripts/vm-update.sh — bring the Lima VM's checkout to the current main (issue #4424). Run from the Mac as
# `limactl shell <instance> -- bash -lc '~/tidepool/scripts/vm-update.sh'`; the `~` has to reach the guest
# unexpanded, as in vm-board.sh. Updating stays a command the owner runs (ADR 0101 決定4).
set -euo pipefail

main() {
  # Fail closed: only a board known to be down lets the pull through. A unit -G unloaded reads `inactive`.
  local state
  state="$(systemctl --user is-active tidepool-board || true)"
  case "$state" in
    inactive | failed) ;;
    *)
      echo "The board is not stopped (systemctl says: ${state:-nothing}). Stop it, then run this again. From the Mac:" >&2
      echo "  limactl shell <instance> -- systemctl --user stop tidepool-board" >&2
      return 1
      ;;
  esac
  cd "$HOME/tidepool"
  git pull
  # The pull may have raised either declared node: install the board's and the toolchain's, then the board's dependencies
  # on the board's (ADR 0520 決定2・3・5). npm and the install scripts find node through PATH. TIDEPOOL_BOARD_NODE exists
  # for tests. A VM made before the board sandbox also lacks the tools it needs (ADR 0556 決定4).
  local board_node_dir="${TIDEPOOL_BOARD_NODE:-/usr/local/lib/tidepool/board-node}"
  if ! sudo "$HOME/tidepool/scripts/install-node.sh" "$HOME/tidepool/board-node-version" "$board_node_dir" "$HOME/tidepool/.nvmrc" ||
    ! sudo "$HOME/tidepool/scripts/install-toolchain-node.sh" ||
    ! sudo "$HOME/tidepool/scripts/install-board-sandbox-tools.sh"; then
    echo "Installing the board's node, the toolchain's or the board sandbox's tools failed, so the dependencies were not installed." >&2
    echo "The pull is done; run ~/tidepool/scripts/vm-update.sh again (the same update line) to finish." >&2
    return 1
  fi
  # ci, not install: install rewrites package-lock.json, and the dirty lock stops the next pull.
  if ! PATH="$board_node_dir/bin:$PATH" npm ci; then
    echo "npm ci failed, and it removes node_modules first, so the board cannot start until it succeeds." >&2
    echo "The pull is done; run ~/tidepool/scripts/vm-update.sh again (the same update line) to finish." >&2
    return 1
  fi
}

# One line, so bash has read `exit` before main runs: bash reads a script as it goes, and the pull may rewrite it.
main "$@"; exit
