#!/usr/bin/env bash
# scripts/host-relay-install.sh — put the host relay on the Mac that runs a
# Tidepool board in its Lima VM (ADR 0327 決定2). The relay starts the stdio MCP
# servers that exist only on the Mac and shows them to the board over HTTP.
#
#   curl -fsSL https://raw.githubusercontent.com/sinano1107/tidepool/main/scripts/host-relay-install.sh | bash
#
# Everything it installs is rebuilt from the VM on every run and the relay is
# restarted, so a re-run also applies an edited config, an updated Tidepool and
# a rebuilt VM. The config is the owner's: written once, never overwritten.
# macOS ships bash 3.2 and `curl | bash` uses it — keep this 3.2-compatible.

set -euo pipefail

log() { printf '\033[1;34m[tidepool]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[FAIL]\033[0m %s\n' "$*" >&2; exit 1; }

VM="${TIDEPOOL_VM:-tidepool}"
# Not a port the VM listens on: Lima forwards those to the same number here
# (BOARD_RELAY_PORT in src/board-relay.ts is the VM's own relay).
PORT=4591
DIR="$HOME/.tidepool/host-relay"
CONFIG="$DIR/config.yaml"
RELAY_LOG="$DIR/relay.log"
LABEL="dev.tidepool.host-relay"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

# stdin is this script under `curl | bash`, and `limactl shell` would read the
# rest of it.
vm() { limactl shell "$VM" -- bash -lc "$*" < /dev/null; }

precheck() {
  command -v brew > /dev/null || fail "Homebrew is missing — install it from https://brew.sh and run this again."
  local status
  status="$(limactl list --format '{{.Status}}' "$VM" 2> /dev/null || true)"
  [[ -n "$status" ]] || fail "there is no VM '$VM' on this Mac — set up the board first with scripts/mac-install.sh."
  [[ "$status" == "Running" ]] || fail "the VM '$VM' is not running — start it with: limactl start $VM"
  vm 'test -f ~/tidepool/scripts/host-relay.ts' \
    || fail "the Tidepool in the VM '$VM' has no host relay yet — update it with: limactl shell $VM -- bash -lc '~/tidepool/scripts/vm-update.sh'"
}

# Homebrew's node, whatever else is on PATH: launchd needs one path that stays,
# and a version manager's changes with the version.
ensure_node() {
  NODE_BIN="$(brew --prefix)/bin"
  # The relay carries numbers through JSON.rawJSON, which node has from 21 on; `brew install` also upgrades an older one.
  if [[ ! -x "$NODE_BIN/npx" ]] || ! "$NODE_BIN/node" -e 'JSON.rawJSON("1")' > /dev/null 2>&1; then
    brew install node < /dev/null
  fi
}

# The secret goes from stdout to the file: never in an argument, never printed.
fetch_from_vm() {
  mkdir -p "$DIR"
  vm 'source ~/.tidepool/env && cd ~/tidepool && node --import tsx scripts/host-relay-secret.ts' > "$DIR/secret.new" \
    || fail "could not get the shared secret from the VM '$VM'."
  vm 'cd ~/tidepool && node_modules/.bin/esbuild scripts/host-relay.ts --bundle --platform=node --format=cjs --log-level=warning' > "$DIR/host-relay.cjs.new" \
    || fail "could not build the relay in the VM '$VM'."
  mv "$DIR/secret.new" "$DIR/secret"
  mv "$DIR/host-relay.cjs.new" "$DIR/host-relay.cjs"
}

ensure_config() {
  if [[ -e "$CONFIG" ]]; then
    log "Keeping your $CONFIG."
    return
  fi
  cat > "$CONFIG" << 'YAML'
# One stdio MCP server per line — name: the command that starts it, with its version. For example:
# context7: npx -y @upstash/context7-mcp@4.9.20
YAML
}

write_plist() {
  mkdir -p "$(dirname "$PLIST")"
  cat > "$PLIST" << XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN/node</string>
    <string>$DIR/host-relay.cjs</string>
    <string>$CONFIG</string>
    <string>$DIR/secret</string>
    <string>$PORT</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$NODE_BIN:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$RELAY_LOG</string>
  <key>StandardErrorPath</key>
  <string>$RELAY_LOG</string>
</dict>
</plist>
XML
}

restart_relay() {
  local domain i
  domain="gui/$(id -u)"
  if launchctl print "$domain/$LABEL" > /dev/null 2>&1; then
    launchctl bootout "$domain/$LABEL" || true
    # bootout returns before the relay has ended its servers, and bootstrap
    # fails while the job is still there.
    for (( i = 0; i < 40; i++ )); do
      launchctl print "$domain/$LABEL" > /dev/null 2>&1 || break
      sleep 0.5
    done
  fi
  launchctl bootstrap "$domain" "$PLIST"
}

# 401 without the secret is the running relay's answer.
check_relay() {
  local i
  for (( i = 0; i < 20; i++ )); do
    if [[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)" == "401" ]]; then return; fi
    sleep 0.5
  done
  tail -n 5 "$RELAY_LOG" >&2 2> /dev/null || true
  fail "the relay does not answer on 127.0.0.1:$PORT. Its log is $RELAY_LOG — fix what it says and run this again."
}

main() {
  precheck
  ensure_node
  # After brew, whose files are for every user: what follows holds the secret.
  umask 077
  fetch_from_vm
  ensure_config
  write_plist
  restart_relay
  check_relay
  log "The host relay is running, and starts again when you log in to this Mac."
  log "Your servers are in $CONFIG — after editing it, run this same command again."
  log "The board reaches each one at http://host.lima.internal:$PORT/<name>"
}

# Under `curl | bash` BASH_SOURCE is unset and $0 is "bash".
if [[ "${BASH_SOURCE[0]:-$0}" == "${0}" ]]; then
  main "$@"
fi
