# Raising the toolchain's default node version

Workers' commands run on the node version `toolchain-node-version` names, apart from the node the board
itself runs on (ADR 0520 決定2・5). A new version can make a test fail only inside the worker's sandbox,
so raising it runs the conformance row that looks for such tests. Do it in the Lima VM on the Mac: the
tests need the subscription logins, so CI cannot run them. Driving the VM is covered in
[machine-setup.md](agents/machine-setup.md#linux-devtest-in-the-lima-vm).

Until a repository can choose its own version
([#4977](https://github.com/sinano1107/tidepool/issues/4977)), raise this version and the board's
together: start from [board-node-version-bump.md](board-node-version-bump.md), which comes here in its
step 2. Tidepool's tests run only on the version `.nvmrc` names. While `toolchain-node-version` differs
from it, a worker that develops Tidepool cannot run its tests (ADR 0520 決定5), and for the same reason
step 3's row is 測れなかった.

Run every step from the Mac, in this order. `<version>` is the node version you are moving to, as a
bare number (`22.23.5`).

First stop the board and bring the VM checkout to the current `main` with its dependencies, as in
[Update Tidepool](mac-first-boot.md#update-tidepool):

```bash
limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-update.sh'
```

## 1. Change the version in the VM checkout

`toolchain-node-version` holds the version and the sha256 of the two Linux release tarballs. Copy both
sha256 values from the release's own `SHASUMS256.txt`:

```bash
curl -fsSL https://nodejs.org/dist/v<version>/SHASUMS256.txt | grep -E 'linux-(arm64|x64)\.tar\.gz$'
```

Write the file in the VM checkout in this form, with the `linux-x64` tarball's sha256 as
`linux_amd64`:

```
version=<version>
linux_arm64=<sha256 of node-v<version>-linux-arm64.tar.gz>
linux_amd64=<sha256 of node-v<version>-linux-x64.tar.gz>
```

Commit it on a branch in the VM checkout. Step 3's row tests the commit, not uncommitted changes. The
line also commits the board's two files if you changed them:

```bash
limactl shell tidepool -- bash -lc 'cd ~/tidepool && git switch -c node-bump && git -c user.name=node-bump -c user.email=node-bump@localhost commit -m "Raise node" -- toolchain-node-version board-node-version .nvmrc'
```

Keep the branch until the PR that changes the version merges, then drop it before you update the checkout:

```bash
limactl shell tidepool -- bash -lc 'cd ~/tidepool && git switch main && git branch -D node-bump'
```

## 2. Restart the VM and install the version

Restart the VM, then run the installer yourself. Lima copies its template when it creates a VM, so a VM
made before the template had the installer's line does not install the version at start
([#4987](https://github.com/sinano1107/tidepool/issues/4987)). The installer does nothing if the
version is already in. The last line prints the version:

```bash
limactl restart tidepool
limactl shell tidepool -- bash -lc 'sudo ~/tidepool/scripts/install-toolchain-node.sh'
limactl shell tidepool -- /usr/local/bin/node --version
```

## 3. Run the row that finds tests failing only inside the sandbox

The row is `tidepool tests: none fails only inside the sandbox [work]`, and both conformance tests have
it. Neither script runs one row alone, so run both in full, with the commands in step 5 of
[claude-cli-version-bump.md](claude-cli-version-bump.md#5-run-the-conformance-test) and step 7 of
[codex-cli-version-bump.md](codex-cli-version-bump.md#7-run-the-conformance-test). Those steps also say
how to read the row.

It must be 合格 in both tables, and its detail names the node it ran on:
`/usr/local/lib/tidepool/toolchain-node/bin/node`. Keep the row from both.

## 4. Open the PR that changes the version

Write the new `toolchain-node-version` at the repo root, and paste the row from both tables into the PR
description with the version step 2 printed.
