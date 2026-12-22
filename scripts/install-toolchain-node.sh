#!/bin/bash
# Installs the toolchain's default node, which workers' commands run on, at the version toolchain-node-version pins
# (ADR 0520 決定2・5): points /usr/local/bin at it, then takes the nodesource node off the machine, so that no worker
# finds that one on PATH. The Lima provision runs it on every boot and vm-update.sh on every update, so what is already
# done is left alone. To change the version, follow docs/toolchain-node-version-bump.md.
#
# Usage: sudo install-toolchain-node.sh
set -euo pipefail

# The prefix exists for tests (sudo does not pass it on). DIR is TOOLCHAIN_NODE_DIR in src/board-node.ts.
ROOT="${TOOLCHAIN_NODE_TEST_ROOT:-}"
DIR="$ROOT/usr/local/lib/tidepool/toolchain-node"
checkout="$(dirname "$0")/.."

# Installing comes first: a failed download leaves the machine the node it had.
"$checkout/scripts/install-node.sh" "$checkout/toolchain-node-version" "$DIR"
mkdir -p "$ROOT/usr/local/bin"
for name in node npm npx corepack; do
  ln -sfn "$DIR/bin/$name" "$ROOT/usr/local/bin/$name"
done

# The wait: Ubuntu's own updates hold the dpkg lock for a while after boot.
case "$(dpkg-query -W -f='${db:Status-Status} ${Version}' nodejs 2> /dev/null)" in
  "installed "*nodesource*) DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 purge -y nodejs ;;
esac
rm -f "$ROOT"/etc/apt/sources.list.d/nodesource.{list,sources} "$ROOT"/{etc/apt,usr/share}/keyrings/nodesource.gpg
