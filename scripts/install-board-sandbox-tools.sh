#!/bin/bash
# Installs what the board sandbox needs from the host (ADR 0556 決定4・5・8): the OS tools sandbox-runtime runs on (ripgrep, bubblewrap and socat),
# and the browser of the browser verbs —— Playwright's Chromium with the shared libraries and fonts (Japanese included) Playwright names for it, and the
# agent-browser executable. The sandbox cannot read the checkout, so these two are not used from node_modules, and this runs before `npm ci`; their
# versions are the ones package-lock.json pins. sandbox-runtime itself comes with `npm ci`. The Lima provision runs this on every boot and
# scripts/vm-update.sh on every update, so a host that has it all is left alone, without the network.
#
# Usage: sudo install-board-sandbox-tools.sh
set -euo pipefail

# The prefix exists for tests (sudo does not pass it on). DIR is BROWSER_DIR in src/browser-verbs.ts.
ROOT="${BOARD_SANDBOX_TOOLS_TEST_ROOT:-}"
DIR="$ROOT/usr/local/lib/tidepool/board-sandbox-browser"
# Whoever runs this has installed the board's node before it; PATH may have none (ADR 0520 決定2)
node="$ROOT/usr/local/lib/tidepool/board-node/bin/node"
checkout="$(dirname "$0")/.."

missing=()
command -v rg > /dev/null || missing+=(ripgrep)
command -v bwrap > /dev/null || missing+=(bubblewrap)
command -v socat > /dev/null || missing+=(socat)
if [ "${#missing[@]}" -gt 0 ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y "${missing[@]}"
fi

case "$(uname -m)" in
  aarch64 | arm64) engine=@agent-browser/cli-linux-arm64-gnu ;;
  x86_64 | amd64) engine=@agent-browser/cli-linux-x64-gnu ;;
  *) echo "install-board-sandbox-tools: no browser for machine $(uname -m)" >&2; exit 1 ;;
esac
# "<url> <integrity>" of a package in the lock. The two lines are also what an install is known by: pinned.txt holds those of the one that is there.
locked() {
  "$node" -p 'const p = JSON.parse(fs.readFileSync(process.argv[1])).packages[`node_modules/${process.argv[2]}`]; `${p.resolved} ${p.integrity}`' "$checkout/package-lock.json" "$1"
}
playwright_pin="$(locked playwright-core)"
engine_pin="$(locked "$engine")"
pinned="$playwright_pin
$engine_pin"
if [ "$(cat "$DIR/pinned.txt" 2> /dev/null)" = "$pinned" ]; then
  exit 0
fi

# Everything is made beside the place it goes to and moved there last, so an install that was cut off is made again. What one that was killed left goes
# first.
mkdir -p "$(dirname "$DIR")"
rm -rf "$DIR".??????
work="$(mktemp -d "$DIR.XXXXXX")"
trap 'rm -rf "$work"' EXIT
fetch() {
  local url="${1% *}" integrity="${1##* }"
  curl -fsSL -o "$work/package.tgz" "$url"
  if [ "$("$node" -p '"sha512-" + crypto.createHash("sha512").update(fs.readFileSync(process.argv[1])).digest("base64")' "$work/package.tgz")" != "$integrity" ]; then
    echo "install-board-sandbox-tools: $url does not match the integrity in package-lock.json" >&2
    exit 1
  fi
  mkdir "$work/$2"
  tar -xzf "$work/package.tgz" -C "$work/$2" --strip-components=1 --no-same-owner
}
fetch "$playwright_pin" playwright-core
fetch "$engine_pin" engine
mkdir "$work/made"
export PLAYWRIGHT_BROWSERS_PATH="$work/made/browsers"
"$node" "$work/playwright-core/cli.js" install --with-deps --only-shell --no-progress chromium
# Its name is not the same on every architecture
chromium="$(cd "$work/made" && find browsers -type f \( -name headless_shell -o -name chrome-headless-shell \))"
ln -s "$chromium" "$work/made/chromium"
install -m 755 "$work/engine/bin/agent-browser" "$work/made/agent-browser"
# The engine reads this instead of a config file it would find in its cwd or HOME, where a worker's program can write one
echo '{}' > "$work/made/agent-browser.json"
echo "$pinned" > "$work/made/pinned.txt"
rm -rf "$DIR"
mv "$work/made" "$DIR"
