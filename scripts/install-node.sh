#!/bin/bash
# Installs the node a pin file names (ADR 0520 決定3): the official release tarball for this machine's arch, checked
# against the pin's sha256 before it is unpacked, placed at one dir that does not change with the version. Nothing is
# put on PATH. The Lima provision runs it on every boot, so a node already at the pinned version is left alone.
#
# Usage: install-node.sh <pin file> <install dir> [<version file the pin must equal>]
# The board's node passes the checkout's .nvmrc as the third argument: a pin that disagrees with it installs nothing.
# NODE_DOWNLOAD_BASE (default the official dist) exists for tests.
set -euo pipefail

pin="$1"
dir="$2"
declared_version_file="${3:-}"
base="${NODE_DOWNLOAD_BASE:-https://nodejs.org/dist}"

field() { sed -n "s/^$1=//p" "$pin"; }
case "$(uname -m)" in
  aarch64 | arm64) arch=arm64 node_arch=arm64 ;;
  x86_64 | amd64) arch=amd64 node_arch=x64 ;;
  *) echo "install-node: no pinned node for machine $(uname -m)" >&2; exit 1 ;;
esac
version="$(field version)"
sha256="$(field "linux_$arch")"
if [ -z "$version" ] || [ -z "$sha256" ]; then
  echo "install-node: $pin names no version or no linux_$arch sha256" >&2
  exit 1
fi
if [ -n "$declared_version_file" ] && [ "$(tr -d '[:space:]' < "$declared_version_file")" != "$version" ]; then
  echo "install-node: $pin names node $version, but $declared_version_file declares $(tr -d '[:space:]' < "$declared_version_file")" >&2
  exit 1
fi

if [ "$("$dir/bin/node" --version 2> /dev/null)" = "v$version" ]; then
  exit 0
fi

tarball="node-v${version}-linux-${node_arch}.tar.gz"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/$tarball" "$base/v$version/$tarball"
if ! echo "$sha256  $work/$tarball" | sha256sum -c - > /dev/null 2>&1; then
  echo "install-node: $tarball does not match the sha256 in $pin" >&2
  exit 1
fi
mkdir "$work/node"
# --no-same-owner: the tarball's files belong to its builder's uid, and under sudo tar would keep it.
tar -xzf "$work/$tarball" -C "$work/node" --strip-components=1 --no-same-owner
mkdir -p "$(dirname "$dir")"
rm -rf "$dir"
mv "$work/node" "$dir"
