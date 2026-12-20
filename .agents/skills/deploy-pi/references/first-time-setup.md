# First-time setup / new Pi

Only needed once per Pi (or when bootstrapping a fresh clone after wiping `/mnt/ssd`). For a routine deploy, use the main SKILL.md workflow instead.

`PI=masaki@100.78.52.97` below.

## 1. Clone repos onto `/mnt/ssd` (exFAT — fine for git, source-of-truth only)

Requires `gh` to be installed and authenticated first (step 4) — plain `git clone` over HTTPS will fail with `could not read Username for 'https://github.com'` since there's no credential helper configured yet.

```bash
ssh $PI "cd /mnt/ssd && gh repo clone sinano1107/tidepool tidepool && mkdir -p tidepool-workspaces/sandbox"
```

The registry is cloned into the board home in step 6, not here.

## 2. `sandbox` workspace must be an actual git repo

`workspaces.yaml` calls it "no repo, safe to wipe" but that's about disposability, not literal absence — `ensureTaskBranch`/`releaseTree` (branch discipline, `src/workspace.ts`) run real `git branch`/`checkout`/`commit` against it. Without an initial commit on `main`, the very first pickup fails and quarantines the workspace.

```bash
ssh $PI "cd /mnt/ssd/tidepool-workspaces/sandbox && git init -q -b main && git config user.name tidepool && git config user.email tidepool@board && echo '# sandbox' > README.md && git add README.md && git commit -q -m 'init sandbox workspace'"
```

## 3. Point `tidepool-registry`'s `workspaces.yaml` at Pi paths

`workspaces.yaml` says explicitly "paths are host-specific — adjust them in each clone (Mac for development, the Pi in production)". Edit `sandbox.path` to `/mnt/ssd/tidepool-workspaces/sandbox`, then commit and push from wherever it's easiest to edit (doesn't have to be on the Pi). The registry clone (`/opt/tidepool/data/registry`, step 6) is not a workspace: remove any entry whose path is the registry clone, because the board quarantines it. To let workers edit the registry, clone the registry's repository to another path and register that clone.

Also check `authority/*.yaml` conforms to the current `authorityProfileSchema` in `src/registry.ts` — see troubleshooting.md's first entry if this is unfamiliar; the schema has changed shape at least once (issue #41) and an out-of-date registry clone will crash the board at boot.

## 4. Install and authenticate `gh` / `claude` CLIs

```bash
ssh $PI "sudo apt-get install -y gh"
```

After step 1's clone, install the `claude` version the checkout pins (sudo required, `/usr/lib/node_modules` needs root):

```bash
ssh $PI 'sudo npm install -g @anthropic-ai/claude-code@$(cat /mnt/ssd/tidepool/claude-cli-version)'
```

Every deploy then keeps it on that version (`scripts/deploy-pi.sh`).

Both need an **interactive browser login** — cannot be done non-interactively by an agent. Two options:

- Ask the user to run `gh auth login` and `claude` (first launch) themselves over their own SSH session.
- Or drive the device-flow yourself: run `ssh $PI "gh auth login --hostname github.com --git-protocol https --web"` in the **background** (it blocks polling for authorization), read its output for the one-time code + URL, relay both to the user, and let them authorize in their browser. Check completion with `gh auth status`.

**After `gh auth login` succeeds, run `gh auth setup-git` too** — without it, `git push`/`pull` over HTTPS still fails even though `gh` itself is authenticated (the credential helper isn't wired into git's config until this runs).

Note the split since issue #50 / ADR 0024: this human `gh auth` only serves the **deploy tooling** (the `git pull` on `/mnt/ssd/tidepool` and `/opt/tidepool/data/registry`). The **board's own** GitHub operations (push / PR / merge / issue / registry push) run as the machine user via `TIDEPOOL_GITHUB_TOKEN_FILE` (step 5) and work with the human logged out.

**Also prepare the board's Claude CLI config** (issue #81 / ADR-0028, issue #442, issue #682): the hourly usage throttle scrapes `/usage` from an *interactive* `claude --safe-mode` session run in `/opt/tidepool`, and the interactive TUI blocks the input prompt behind its first-run dialogs — the folder-trust gate ("Is this a project you trust?"), and on a fresh install the onboarding flow (theme, then login method). After the `gh auth login` step above, run the script over ssh — it arrives with the deploy, so no separate copy step is needed:

```bash
ssh $PI 'node /opt/tidepool/scripts/prepare-claude-cli.mjs /opt/tidepool'
```

This merges `projects["/opt/tidepool"].hasTrustDialogAccepted: true` and `hasCompletedOnboarding: true` into `~/.claude.json` (home-side — survives redeploy, since deploy only rsyncs `/opt/tidepool`) without touching anything else in the file. Skip it and the board fails the throttle closed (`checkUsage` times out → null) and picks up nothing; the only trace is one `[usage] timed out before the CLI prompt:` line naming the dialog it stopped at — see troubleshooting.md's first entry.

A what's-new modal after a `claude` update is a **separate** gate this script does not cover — it still needs a one-time interactive dismissal: `ssh $PI`, then `cd /opt/tidepool && claude`, dismiss the modal, and quit.

## 4a. Turn on the memory cgroup controller

Raspberry Pi OS boots with it off, and the board picks nothing up without it. Add `cgroup_enable=memory` to the end of the one line in `/boot/firmware/cmdline.txt`, reboot, and check that `memory` is listed:

```bash
ssh $PI 'cat /sys/fs/cgroup/cgroup.controllers'
```

## 4a-2. Make the worker area

Everything worker sessions and Board calls write goes to a filesystem of its own (ADR 0477 決定4), and the board picks nothing up without it. Run this as the user the service runs as; the size is in GiB and comes off the root disk at once. An existing Pi needs it **before** the first deploy of a board that has the worker area. The same command with a larger number makes it larger, while the board runs; without room on the disk it refuses and changes nothing:

```bash
ssh $PI 'sudo bash /mnt/ssd/tidepool/scripts/worker-area.sh 20'
```

## 4b. Worker sandbox dependencies (bubblewrap + socat)

Every worker session runs its Bash inside the CLI's own sandbox (issue #60 / ADR 0033), and the board **refuses to pick up any agent task** on a host where that sandbox can't start — it halts board-wide and stands a Confirmation question instead. On Linux the sandbox needs both:

```bash
ssh $PI "sudo apt-get install -y bubblewrap socat"
```

`bwrap` being installed is not sufficient — it must actually run. Unprivileged user namespaces (or an AppArmor profile restricting them) can block it on a host where the package is present. Verify with the real thing:

```bash
ssh $PI "bwrap --ro-bind / / --dev /dev -- /bin/true; echo bwrap=\$?; bwrap --ro-bind / / --dev /dev --proc /proc --unshare-pid --unshare-user --cap-drop ALL --new-session --die-with-parent -- unshare -Ur /bin/true; echo bwrap_userns=\$?; socat -V >/dev/null; echo socat=\$?"
```

All three must print `0`. The second `bwrap` form is the one the worker's own Bash takes — a nested user namespace inside the sandbox — and an AppArmor profile can block it on a host where the first form still passes. This is one half of the check the board runs at boot and before every pickup (`checkSandboxCapability`); the other half is the board probing its own human surface for a 401 (issue #154 — see §5b). A clean run here means the fs half will not halt the board; the credential half needs §5b done too. On the production Pi (aarch64, kernel 6.6.51+rpt, bubblewrap 0.8.0) all three pass out of the box (measured 2026-08-25): `max_user_namespaces` is non-zero and there is no `apparmor_restrict_unprivileged_userns` knob. If `bwrap` fails on a future host, that is the known problem from ADR 0033's investigation — an AppArmor profile is needed; **ask the user before applying one.**

## 5. systemd unit + secrets

The unit (`systemd/tidepool.service`) is committed in this repo and installed by `scripts/deploy-pi.sh`. `/etc/default/tidepool` (the `EnvironmentFile`) is **not** in git — create it by hand on first setup:

```bash
ssh $PI 'sudo tee /etc/default/tidepool > /dev/null <<EOF
PORT=4589
MCP_PORT=4590
TIDEPOOL_WORKSPACE=sandbox
TIDEPOOL_WORKSPACES_DIR=/mnt/workspaces
TIDEPOOL_AUDITOR=fugu
TIDEPOOL_INTERVIEWER=suzumedai
TIDEPOOL_HOME=/opt/tidepool/data
TIDEPOOL_VAPID_SUBJECT=mailto:<owner-email>
TIDEPOOL_VAPID_PUBLIC_KEY=<generated>
TIDEPOOL_VAPID_PRIVATE_KEY=<generated>
TIDEPOOL_GITHUB_TOKEN_FILE=/home/masaki/.tidepool/github-token
TIDEPOOL_PUBLIC_ORIGINS=https://raspberrypi.tailc0084f.ts.net:8443
EOF
sudo chmod 600 /etc/default/tidepool && sudo chown root:root /etc/default/tidepool'
```

**`TIDEPOOL_WORKSPACES_DIR` is where `clone`/`create` workspaces land** (ADR 0018 / ADR 0082). Unset, the board silently uses the development default `~/tidepool-workspaces` — on this Pi that is the SD card, not the SSD. `verify-deploy.sh` checks that this and the other three board-behaviour keys are present; `TIDEPOOL_AUDITOR` and `TIDEPOOL_INTERVIEWER` are not among them (unset means the built-ins `fugu` and `suzumedai` — neither pointer ever reads as unset), they are here only to make the pointers visible.

**`TIDEPOOL_PUBLIC_ORIGINS` must be set before the board's first boot** (issue #153 / ADR 0036). Cookies are per-origin, so the board has to know the URLs it is published at — it cannot derive them. First boot issues the token and prints one bootstrap URL per known origin, once; boot without this set and only the loopback URL is printed, and the phone's way in is gone until you rotate (which throws away the token you just issued).

## 5b. The board's credential (issue #153 / ADR 0036)

The human surface — WebUI, `/api`, and the management MCP mounted there — is guarded by one board secret. There is nothing to create here: the **first boot issues it and prints it to the journal once**, and the board keeps only the hash (`api-token` in the board home, `/opt/tidepool/data/api-token`, mode 600). It cannot be shown again.

```bash
ssh $PI 'journalctl -u tidepool.service --no-pager | grep -A6 "a board token was issued"'
```

Save the token where you keep secrets, then open the printed bootstrap URL once per origin per device. Issue, rotation, recovery ordering, and **the management MCP's re-registration** all live in one place — [docs/human-surface-credential.md](../../../../docs/human-surface-credential.md). That doc is the canonical procedure; it is deliberately not copied here, because rotation happens independently of deploys and two copies would drift.

One operational constraint from ADR 0036 worth repeating: **do not configure the management MCP on a host that runs workers.** Its bearer header lives in plaintext in that host's `~/.claude.json`, and until #151 lands a `work`-profile worker's `Read` tool has no path floor to stop it being read.

**The GitHub machine-user token file** (issue #50 / ADR 0024) is a second, separate secrets file — the board's `tidepool-bot` PAT, read by the node process at runtime and injected per call into `gh`/`git` child envs. Unlike `/etc/default/tidepool`, it is read by the **service user** (`masaki`), not by PID1 — `root:root` would fail closed (unreadable → GitHub features off), and permissions wider than `600` are refused by `loadGitHubAuth` for the same fail-closed result. Create it as masaki:

```bash
ssh $PI 'mkdir -p ~/.tidepool && umask 077 && printf "%s\n" "<the PAT>" > ~/.tidepool/github-token'
```

Same terminal discipline as the VAPID key above: write it straight in, verify with `test -f` / `stat -c %a`, never print it back.

Generate the VAPID pair with `npx --yes web-push generate-vapid-keys` (run once on the Pi, `/opt/tidepool` must already exist — run this after the first `scripts/deploy-pi.sh`). `600 root:root` is correct and sufficient even though the service runs as `User=masaki` — systemd (PID1, root) reads `EnvironmentFile` before dropping privileges to spawn the process, so the running user never needs read access to the file itself.

**Never `cat`/echo the private key to a terminal you don't control** — write it straight into the heredoc above and confirm success with `wc -l` / `test -f`, not by printing the file back.

## 6. First deploy + service start

```bash
ssh $PI "sudo bash /mnt/ssd/tidepool/scripts/deploy-pi.sh"
```

This first run's own check fails: the board refuses to start without its board home, and never creates one itself (ADR 0436 決定5). Create the home with the deployed checkout, as the service user, and clone the registry into it:

```bash
ssh $PI 'cd /opt/tidepool && export TIDEPOOL_HOME=/opt/tidepool/data && npm run create-home && gh repo clone sinano1107/tidepool-registry "$TIDEPOOL_HOME/registry"'
```

The board stops with the registry unreadable until the registry carries this home's belonging mark (ADR 0436 決定3). An empty registry repository gets it from the seed: `cd /opt/tidepool && TIDEPOOL_HOME=/opt/tidepool/data TIDEPOOL_WORKSPACES_DIR=/mnt/workspaces npm run init-registry`. An already seeded one is re-marked: the command pushes the mark to a new branch, which you merge into `main` on GitHub before starting the board. Only re-mark a registry no other board still uses:

```bash
ssh $PI 'cd /opt/tidepool && TIDEPOOL_HOME=/opt/tidepool/data npm run mark-belonging -- --registry'
```

A named place (a workspace's checkout) carries a belonging mark too. One marked for another home quarantines its workspace; once you have made sure no other board uses it, re-mark it with the place's path. Only a human re-marks (ADR 0436 決定3・4):

```bash
ssh $PI 'cd /opt/tidepool && TIDEPOOL_HOME=/opt/tidepool/data npm run mark-belonging -- <path>'
```

To run Codex workers, log the home's Codex in as the service user. Never copy `auth.json` from another host or home:

```bash
ssh -t $PI 'mkdir -p /opt/tidepool/data/codex && CODEX_HOME=/opt/tidepool/data/codex codex login --device-auth'
```

Then start the service:

```bash
ssh $PI "sudo systemctl daemon-reload && sudo systemctl enable --now tidepool.service"
```

## 7. tailscale serve (tailnet-only, no Funnel)

```bash
ssh $PI "sudo tailscale serve --bg --https=8443 http://127.0.0.1:4589"
```

Pick a port that doesn't collide with whatever else is already served (check `sudo tailscale serve status` first). Confirm the existing Funnel entry for other services (e.g. context-vault) is untouched afterward.

## 8. Run the verify + smoke-test scripts

See the main SKILL.md — same scripts as a routine deploy, just more informative the first time since nothing has been proven to work yet.
