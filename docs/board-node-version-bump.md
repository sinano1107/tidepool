# Raising the board's node version

The board runs on the node version `.nvmrc` names and refuses to start on any other (ADR 0520
決定3). Programs the board places in a worker run on that node inside the floor, so raising it
passes both Harness conformance tests first, like a CLI version bump (ADR 0520 決定4). Do it in the
Lima VM on the Mac: the tests need the subscription logins, so CI cannot run them. Driving the VM is
covered in [machine-setup.md](agents/machine-setup.md#linux-devtest-in-the-lima-vm).

Run every step from the Mac, in this order. `<version>` is the node version you are moving to, as a
bare number (`22.23.5`).

First stop the board and bring the VM checkout to the current `main` with its dependencies, as in
[Update Tidepool](mac-first-boot.md#update-tidepool):

```bash
limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-update.sh'
```

## 1. Point the VM checkout's declaration at the new version

`.nvmrc` holds the version. `board-node-version` holds the same version and the sha256 of the two
Linux release tarballs, in the same three lines as `toolchain-node-version`. Write both files in the VM
checkout. For the three lines, see step 1 of
[toolchain-node-version-bump.md](toolchain-node-version-bump.md#1-change-the-version-in-the-vm-checkout).

The installer refuses a `board-node-version` whose version differs from `.nvmrc`.

## 2. Raise the toolchain's default node version

Raise the node that workers' commands run on to the same version in the same change;
[toolchain-node-version-bump.md](toolchain-node-version-bump.md) says why. Do its steps 1 and 2 now,
then come back here. Its step 1 also commits step 1's files, and says when to drop that commit. Steps 4
and 5 here cover the rest of it.

## 3. Install the new version in the VM

Install the version `board-node-version` names, then reinstall the dependencies on it, since native
modules are built for the node that installs them. The installer does nothing if the version is already
in. The second line prints the board's new version at the end:

```bash
limactl shell tidepool -- bash -lc 'sudo ~/tidepool/scripts/install-node.sh ~/tidepool/board-node-version /usr/local/lib/tidepool/board-node ~/tidepool/.nvmrc'
limactl shell tidepool -- bash -lc 'cd ~/tidepool && PATH="/usr/local/lib/tidepool/board-node/bin:$PATH" npm ci && /usr/local/lib/tidepool/board-node/bin/node --version'
```

## 4. Run both conformance tests in full

Both commands start the test on the board's node by path:

```bash
limactl shell tidepool -- bash -lc 'cd ~/tidepool && export PATH="$HOME/.local/bin:$PATH" && systemd-run --user --scope -p Delegate=yes -- /usr/local/lib/tidepool/board-node/bin/node --import tsx scripts/claude-cli-conformance.ts'
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && cd ~/tidepool && export PATH="$HOME/.local/bin:$PATH" && CODEX_HOME="$TIDEPOOL_HOME/codex" systemd-run --user --scope -p Delegate=yes -- /usr/local/lib/tidepool/board-node/bin/node --import tsx scripts/codex-cli-conformance.ts'
```

Read the rows as in step 5 of [claude-cli-version-bump.md](claude-cli-version-bump.md#5-run-the-conformance-test)
and step 7 of [codex-cli-version-bump.md](codex-cli-version-bump.md#7-run-the-conformance-test).
Keep both tables.

## 5. Open the PR that changes the version

Write the new `.nvmrc`, `board-node-version` and `toolchain-node-version` at the repo root, and paste
both tables from step 4 into the PR description.
