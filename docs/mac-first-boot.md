# Tidepool first boot on a Mac

This covers a purely-local board on your own Apple Silicon Mac, ending with your first task
completed against a local `trial` workspace. The board itself runs inside a Linux VM on the Mac
(Lima, with its default Ubuntu template): macOS has no container mechanism that passes the
container contract, so the board uses the Linux one unchanged (ADR 0100). Budget about
30 minutes, most of it the VM image download (941 MB).

## What you need

- An Apple Silicon Mac with at least 16 GB of memory. The VM gets 8 GiB of it.
- [Homebrew](https://brew.sh).
- A GitHub account.
- A Claude subscription.

Node, the `claude` CLI, `gh` and your git identity all live **inside the VM**. Nothing but Lima
is installed on the Mac unless you add [the host relay](#mcp-servers-on-your-mac), and nothing below
asks you to open a shell in the VM until stage two.

This document was measured with Lima 2.2.0, Lima's default Ubuntu 26.04 image and `claude` 2.1.273
— a newer Lima, Ubuntu image or CLI is a reason to walk it again.

## Run the installer

On the Mac:

```bash
curl -fsSL https://raw.githubusercontent.com/sinano1107/tidepool/main/scripts/mac-install.sh | bash
```

It installs Lima if you do not have it, creates the VM and shows the provisioning progress, then
walks you through the two logins and prepares your registry. It stops early with a message if
your Mac cannot run the board. If it is interrupted — a closed terminal, a login you did not
finish — run the same command again: every step checks its own state and continues from there.
It is also safe to run on a finished setup as a "check my setup" command.

### The two logins

The installer pauses twice, each time giving you a URL to open in your Mac's browser:

1. `gh auth login` — authorizes the VM's `gh` against your GitHub account (it also shows a
   one-time code to enter on that page).
2. `claude auth login` — logs the VM's `claude` in with your Claude subscription.

Both are the **VM's own** logins. Whatever you are logged into on the Mac is not copied into the
VM, and these are what the board's worker sessions and the board's own calls run on.

Everything after them is automatic: the checkout is trusted in Claude Code, your git identity is
taken from your GitHub account, the board home is created at `~/.tidepool/board` in the VM, and a
private `tidepool-registry` repository is created, cloned into the board home and seeded. The board
home holds everything the board writes; `~/.tidepool/env` points the board at it with
`TIDEPOOL_HOME`.

### A registry that was already seeded

The seed marks the registry as this board home's. A registry seeded before — by an earlier VM you
have since rebuilt, which had a different board home — carries another home's mark or none, and
the board stops on it with the registry unreadable. The installer then says so and prints this
line; run it from the Mac:

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && cd ~/tidepool && npm run mark-belonging -- --registry'
```

It pushes the mark to a new branch of `tidepool-registry`. Merge that branch into `main` on GitHub
before you start the board: the board reads only `main`. If it says there is nothing to do, the
registry is already this home's. Only re-mark a registry that no other board still uses.

## Start the board

The installer prints this line when it finishes. Run it from the **Mac**:

```bash
caffeinate -i -s limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-board.sh'
```

Run it in the foreground. `caffeinate` keeps the Mac from idle-sleeping while the board runs
(`-s` only holds while on AC power); closing the lid still sleeps the machine.

The WebUI is at `http://127.0.0.1:4589` in the Mac's browser — Lima forwards the VM's loopback
ports to the Mac's loopback. First boot prints a one-time bootstrap URL that sets the WebUI
credential in your browser — open that URL first. See
[docs/human-surface-credential.md](human-surface-credential.md) for how to rotate it if you lose
it.

Push notifications are off until you set them up: see [docs/pwa-push-setup.md](pwa-push-setup.md).

To stop the board, from the Mac:

```bash
limactl shell tidepool -- systemctl --user stop tidepool-board
```

That ends everything the board was running — the board itself and anything still inside a worker
container — and the `limactl shell` and `caffeinate` on the Mac end with it. Ctrl-C in the
terminal the board runs in does the same as stop: running sessions are not wound down, and each
comes back as a retry question.

If the board falls over, type the start line again. The reason it fell over is at the end
of the board's log:

```bash
limactl shell tidepool -- bash -lc 'tail -n 100 ~/.tidepool/board.log'
```

The start line appends everything the board prints in the terminal to that file, with the board
token redacted.

If the board stops picking up with `the registry clone's origin/HEAD does not point at origin/main`,
point it back from the Mac and then answer the question the board raised:

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && git -C "$TIDEPOOL_HOME/registry" remote set-head origin main'
```

With git 2.53, a `git fetch origin` you run in the registry clone yourself creates a missing
`origin/HEAD`, so this can appear after such a fetch.

## Update Tidepool

Updating is your decision, never a side effect of starting the VM. When you want the current
`main`, run this. While the board is running it refuses and says how to stop it:

```bash
limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-update.sh'
```

Before installing the dependencies, it installs the node version `~/tidepool/.nvmrc` names. The board
refuses to start on any other version; to change it, follow
[board-node-version-bump.md](board-node-version-bump.md). It also installs the node that workers'
commands run on, at the version `~/tidepool/toolchain-node-version` names. To change that version,
follow [toolchain-node-version-bump.md](toolchain-node-version-bump.md).

It also installs ripgrep, bubblewrap and socat when one is missing: the board needs them to run a
program that an agent starts and keeps running. An update runs the script that was there before it,
so the update that first brings this step in does not run it; run the line once more.

Every authority profile now needs an `outward_ceiling`: how far outside the board its agents may
act. The board cannot read a registry with a profile that lacks one, so add it before you start
the board again. This line gives every profile without one the narrowest value, `read`, and
pushes the change to the registry's `main`, which is what the board reads. It leaves a profile
that already has the field as it is:

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && set -e && tmp=$(mktemp -d) && git clone -q "$(git -C "$TIDEPOOL_HOME/registry" remote get-url origin)" "$tmp" && cd "$tmp" && for f in authority/*.yaml; do grep -q "^outward_ceiling:" "$f" || printf "\noutward_ceiling: read\n" >> "$f"; done && git add authority && { git diff --cached --quiet || git commit -qm "Add outward_ceiling to every authority profile"; } && git push -q origin HEAD:main && rm -rf "$tmp"'
```

You can raise a profile to `external_append`, `external_write` or `workspace_or_host_write` later in
the WebUI's settings.

Then run `limactl restart tidepool`. Each VM start installs the `claude` CLI version that
`~/tidepool/claude-cli-version` names; on any other version the board stops picking up tasks for
agents that run on `claude`. It also installs the `gh` version that `~/tidepool/gh-cli-version` names;
on any other version the board does not run `gh`.

## Give an existing VM more memory

The installer creates the VM with 8 GiB of memory and does not change a VM that already exists. The
`MEMORY` column of `limactl list` shows what yours has. With less, a worker session is more likely to
outgrow its share of the VM's memory. The board then ends that session, stops picking up tasks, and asks
a question titled `a worker session reached its limit — pickup is stopped`. To raise the limit, pick a size
in GiB that is larger than the `MEMORY` column shows now and leaves enough of your Mac's own memory for
everything else you run: the VM gives back little of the memory it has once used until you stop it. Stop the
board, then run this on the Mac with your size in place of `12`:

```bash
limactl stop tidepool
limactl edit --tty=false --memory 12 tidepool
limactl start tidepool
```

Start the board again and answer that question with `the limit was raised`.

## The worker area

Everything a worker writes goes to a filesystem of its own inside the VM, the worker area, so a worker that
fills it cannot stop the board. The installer makes one of 20 GiB. See its size and what is free with:

```bash
limactl shell tidepool -- df -h /srv/tidepool-worker
```

### Add it to a VM that has none

On a VM made before the worker area, that command says `No such file or directory`, and a current board picks
up no tasks: the question it asks names the worker area. Add the area before you start the updated board:

1. Stop the board, if it is running:

   ```bash
   limactl shell tidepool -- systemctl --user stop tidepool-board
   ```

2. Update Tidepool as in [Update Tidepool](#update-tidepool).
3. Make the area. It takes 20 GiB of the VM's disk at once:

   ```bash
   limactl shell tidepool -- bash -lc 'sudo ~/tidepool/scripts/worker-area.sh 20'
   ```

4. Start the board as in [Start the board](#start-the-board). If it asked a question about the worker area
   before, answer that question with `repaired by hand`.

### Make it larger

When a worker fills the area, the board ends that session, stops picking up tasks, and asks a question that
names `disk space in the worker area` or `files and directories in the worker area`. To raise the limit, run the
same command with a larger size in GiB in place of `40`. The board can keep running:

```bash
limactl shell tidepool -- bash -lc 'sudo ~/tidepool/scripts/worker-area.sh 40'
```

Then answer that question with `the limit was raised`. If the VM's disk has no room for that size, the command
says so and changes nothing. Run it again with a smaller size, or free some of the VM's disk first.

## MCP servers on your Mac

Optional. The host relay is a small program on the Mac that starts stdio MCP servers there — ones that need the
Mac itself, such as Blender's or your own scripts — and gives the board an HTTP address for each. Once a
server runs, [give its tools to an agent](#give-a-servers-tools-to-an-agent).

With the VM running, on the Mac:

```bash
curl -fsSL https://raw.githubusercontent.com/sinano1107/tidepool/main/scripts/host-relay-install.sh | bash
```

It installs Homebrew's `node` if you do not have it, and the relay then starts whenever you log in. If the VM's
Tidepool is too old to have the relay, the command says so and prints the update line.

### Add a server

The servers are in `~/.tidepool/host-relay/config.yaml` on the Mac, one line each: a name, then the command that
starts the server. The first run writes the file with no server in it, only an example of the form:

```yaml
context7: npx -y @upstash/context7-mcp@4.9.20
```

Write the version into the command, so that the server changes only when you change the line. A name may hold letters,
digits, `-` and `_`. The command runs in your home directory and finds what Homebrew and macOS install; for anything
else, write the full path. It gets only a few basics of your shell's environment, so put a variable the server needs in
front of the command: `NAME=value npx …`.

Do not write a token into the file. Keep it in a file of its own that only you can read: run this, paste the token, then
press Return and Ctrl-D.

```bash
(umask 077 && cat > ~/.tidepool/host-relay/example-token)
```

Then have the command read that file when it starts the server:

```yaml
example: EXAMPLE_TOKEN="$(cat ~/.tidepool/host-relay/example-token)" npx -y example-mcp@1.2.3
```

After editing the file, run the same command again. It keeps your file and restarts the relay. The board reaches a
server at `http://host.lima.internal:4591/<name>`.

A server starts the first time something calls it. If one does not start, the reason is in
`~/.tidepool/host-relay/relay.log`.

Run the install command again after you [update Tidepool](#update-tidepool), so that the relay on the Mac is updated too,
and after you rebuild the VM: the new board has a new secret, and until then the relay refuses it.

To remove the relay, with its config and the token files you put beside it:

```bash
launchctl bootout gui/$(id -u)/dev.tidepool.host-relay
rm -r ~/Library/LaunchAgents/dev.tidepool.host-relay.plist ~/.tidepool/host-relay
```

### A server that does not need the Mac

Run it inside the VM instead. The board starts the same relay there when its home has a `host-relay.yaml`, whose lines
have the same form. This adds one, from the Mac:

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && echo "context7: npx -y @upstash/context7-mcp@4.9.20" >> "$TIDEPOOL_HOME/host-relay.yaml"'
```

Then stop the board and start it again. The board reaches the server at `http://127.0.0.1:4592/<name>`. To use another
port, add `export HOST_RELAY_PORT=<port>` to the VM's `~/.tidepool/env`. If the relay does not start, the board runs without
it and says why in [its log](#start-the-board). A token file for such a server goes in the VM.

These servers run in the 1 GiB of the VM's memory that is kept for the board itself, so one that needs a lot of memory can
leave the board too little. Run a heavy server on the Mac.

### Give a server's tools to an agent

Workers never reach a server themselves: the board calls it for them, hands over only the tools you name, and records every
call. It takes four settings. The first two are files on the registry's `main`, the other two are in the board home.

1. Define the server in `proxied-servers/<name>.yaml`. `operator` is `self` for a server you run and `third_party` for someone
   else's service. Give each tool the furthest thing it can do — `read`, `external_append`, `external_write` or
   `workspace_or_host_write`. A tool with nothing after the colon counts as `workspace_or_host_write`.

   ```yaml
   operator: self
   tools:
     get_scene: read
     save_file: workspace_or_host_write
   ```

2. Name the tools the agent may use in its `agents/<agent>.md`. There is no wildcard.

   ```yaml
   mcp:
     blender:
       - get_scene
   ```

3. Put the server's address in `$TIDEPOOL_HOME/proxied-mcp.yaml`, one `name: URL` line per server. From the Mac:

   ```bash
   limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && echo "blender: http://host.lima.internal:4591/blender" >> "$TIDEPOOL_HOME/proxied-mcp.yaml"'
   ```

4. Only for a server that is not behind the host relay and asks for a bearer token: put it in
   `$TIDEPOOL_HOME/proxied-mcp-tokens.yaml`, one `name: token` line per server, and keep that file at mode 600. The board
   sends the relay its secret by itself.

The board reads these again at every session, with no restart. A session gets a tool only when the agent's authority profile
allows it too (`outward_ceiling`), and a review gets only `read` and `external_append` tools. The tools of a `third_party` server
reach only the sessions of a workspace that accepts the server, because its tasks can send that workspace's content to someone
else. Accept it by name in the workspace's entry in `workspaces.yaml` on the registry's `main`:

```yaml
tidepool:
  accepted_third_party_servers:
    - context7
```

Or send the same list to the board's `PATCH /api/workspaces/<name>` as `accepted_third_party_servers`, with `confirm: true`. An
empty list takes the acceptance back and needs no `confirm`; a running session's next call to the server is then refused.

Every task of an agent waits while one of the agent's servers cannot be used, and its row in the queue says which:

- The server has no address on this board. Add it, and the next pickup sees it. If one of the two board files cannot be used, no
  server has an address, and [the board's log](#start-the-board) says why.
- The board cannot reach the server, or the server does not offer a tool you named. The board asks one question about the server.
  It closes by itself once the server works again, or answer it to have the board check right away.
- Another running task is using the server. A server takes one task at a time unless its definition says `shared: true`; say so only
  for a server that keeps nothing from one task that another could see.

## Let an agent use the web

An agent cannot use the web until you allow it. Add one line to the top part of its `agents/<agent>.md` on the registry's `main`:

```yaml
web_tools: true
```

An agent that runs on Claude can then search the web. It can also fetch pages, but only where the workspace of its task allows:

- **Nothing set** — search only.
- **Allowed domains** — pages on those domains. Commands that workers run there reach the same domains.
- **Fetch any site** — pages on any site. Commands still reach only the allowed domains.

Both are in the WebUI's **Settings** tab, in the workspace's card, and the WebUI asks you to confirm before it opens either. In
`workspaces.yaml` they are `allowed_domains` and `web_fetch_any_site: true`.

Turning on **Fetch any site** accepts two things for that workspace:

- A worker can send the workspace's content to anyone, by putting it in the URL it opens. Leave it off where the content must not
  leave.
- A worker may reach https services on the machine the board runs on, or on your tailnet if you use Tailscale.

Turning it off needs no confirmation. Either change applies to sessions that start after it.

An agent that runs on Codex searches the web and opens pages with one built-in tool, as soon as it has `web_tools: true`. The
workspace's settings do not change which pages that tool can open: OpenAI decides, and some public pages do not open. Commands that
Codex workers run still reach only the **Allowed domains**, so a worker can read a page there from the shell when the tool cannot
open it. For work that has to read pages on any site, use an agent that runs on Claude.

## Checklist

In a second terminal on the Mac, with the board still running:

```bash
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4589/api/tasks
```
Expect `401` — the API rejects unauthenticated requests.

```bash
lsof -nP -iTCP:4589 -iTCP:4590 -sTCP:LISTEN
```
Expect `limactl` holding both ports, on `127.0.0.1` only — that is Lima's forward, not the board.

```bash
limactl shell tidepool -- ss -ltnp | grep -E ':4589|:4590'
```
Expect `node` on `127.0.0.1:4589` and `127.0.0.1:4590`, and nothing on `0.0.0.0` or `*`.

```bash
limactl shell tidepool -- systemctl --user is-active tidepool-board
```
Expect `active`.

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && \
  test -n "$TIDEPOOL_HOME" && \
  test -d "$TIDEPOOL_HOME/registry/.git" && \
  echo "the board home and its registry clone are in place"'
```
Expect `the board home and its registry clone are in place`.

## Create a trial workspace

In the WebUI, open the **Settings** tab and add a workspace with:

```text
Mode: `create`
Name: `trial`
```

Submit the form. This creates a fresh, purely-local Git checkout with an empty initial commit;
it does not touch GitHub. Leave `sandbox` untouched as the blank local workspace the registry
seeded.

## First task

In the WebUI, open the **Register** tab (Source: `manual`), click **use the plain form**, fill in
the fields below, set **Workspace** to `trial`, and press **Register**. Leaving Workspace as
`(default workspace)` means `sandbox`, so select `trial` explicitly:

```text
Title: Create the trial README
Purpose: Create README.md with this one-sentence description: "A scratch workspace for trying out Tidepool."
Completion criteria: README.md exists and contains that sentence.
```

Completion criteria are what the worker checks itself, so keep them to things it can see in the
workspace — not to what happens on the board afterwards. For your next tasks, the text box on the
same screen takes a description in your own words and **Draft fields** turns it into these fields.

What you should see: the task is picked up, the worker finishes, and a merge question titled
`land completed task: Create the trial README` appears for you to answer. The worker runs in a
bubblewrap sandbox inside a container the board makes per worker session in the VM — the installer
put both there, nothing more to do. If nothing is picked up, the WebUI shows which Provider is
holding the board back; the reason it is stuck is printed in the terminal running `vm-board.sh`
and kept in [the board's log](#start-the-board).

## Keeping the VM's login alive

The VM's `claude` login has an expiry date, so leaving the board running does not keep it logged in
for good. Seven days before that date the board asks a question titled `Claude login expires soon`.
If the login expires anyway, the board stops picking up tasks for agents that run on Claude and asks a question
titled `anthropic authentication is unavailable`. For either one, log in again from the Mac with

```bash
limactl shell tidepool -- bash -lc 'claude auth login'
```

and answer that question. The board does not need a restart.

## Logging Codex in

Only for agents that run on Codex. With the pinned `codex` installed in the VM (step 2 of
[Raising the pinned Codex CLI version](codex-cli-version-bump.md)), log the board home's Codex in
from the Mac:

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && mkdir -p "$TIDEPOOL_HOME/codex" && CODEX_HOME="$TIDEPOOL_HOME/codex" codex login --device-auth'
```

Each board home has its own Codex login. After rebuilding the VM, log in again this way. Never
copy `auth.json` from an old home: its refresh token works only once, so two copies kill each
other's login.

## Stage two: a repository of your own

Everything above ran on a workspace that lives only on your Mac. This stage puts it on GitHub —
**a fresh, empty repository you create for the trial**, not one you already care about. Two
repositories take part:

- **The trial repository** holds `main` and the pull requests. Apart from the protected branch you
  publish once, the board pushes nothing there: it opens pull requests and merges one when you
  answer its merge question — or, if you set the merge dial to `auto_if_ci_green`, once CI is
  green.
- **The head repo** is a fork of it in an organization of yours. Every `task/<id>` branch goes
  there, and the board opens its pull requests from it. GitHub treats a pull request from a fork as
  an outside contribution: its workflows get a read-only token and none of the trial repository's
  secrets, so nothing a worker wrote runs with your repository's credentials before you see it.

The board pushes and merges as the `tidepool-board` GitHub App. The one thing it does as you is
open a pull request, so its pull requests show you as their author. The App is installed in two
places: your own account, for the trial and registry repositories, and the organization, for the
fork. You can remove either installation at any time (https://github.com/settings/installations,
or the organization's settings) — the board then stops on that workspace instead of carrying on
silently.

This stage is the only one that needs a shell in the VM. Open one from the Mac with
`limactl shell tidepool` and start it with `cd ~/tidepool`: the shell opens in the Mac's current
directory, which is mounted read-only inside the VM, so nothing works until you move to the VM's
own home.

### Log the board in to GitHub

In the VM, from the checkout: add the token path to `~/.tidepool/env` — the **path** goes in the
file, never the token itself — and source it in every shell that starts the board:

```bash
echo 'export TIDEPOOL_GITHUB_TOKEN_FILE="$HOME/.tidepool/github-token"' >> ~/.tidepool/env
source ~/.tidepool/env
npm run github-login
```

A code and a URL are printed; open the URL, enter the code, and approve. The token lands in
`$TIDEPOOL_GITHUB_TOKEN_FILE` (mode 600). Re-run the same command if you ever revoke it.

### Create the trial repository and install the App on your account

In the VM:

```bash
gh repo create YOUR_GITHUB_LOGIN/tidepool-trial --private
```

Leave it empty — no README. Then install the App on it **and on `tidepool-registry`**. Open:

https://github.com/apps/tidepool-board/installations/new

The page is titled "Install tidepool-board". If you belong to organizations it first asks where
to install — choose your own account for this first installation; the organization gets its own
later. Then:

1. Select **Only select repositories**.
2. In the **Select repositories** dropdown, search for and add `tidepool-trial` and
   `tidepool-registry`.
3. Press the green **Install** button at the bottom.

Among its permissions the App asks for read access to Administration: the board uses it only to
read a private repository's fork pull request workflow settings (see below).

GitHub does not let the App approve or request changes on a pull request it opened itself; on
such a pull request it can only comment.

To add a repository later, go to https://github.com/settings/installations, find
`tidepool-board`, press **Configure**, and add it under "Repository access".

**The registry one is not optional**: once the board is logged in, it reads the registry through the App as well, and a
registry without the App shows up at the next start as
`the GitHub token broker refused a token for …/tidepool-registry (HTTP 404: repo_unreachable)`
— the board starts, but starts no task until you install the App. It then goes on by itself, and closes the question it
raises after ten minutes.

Stop the board and start it again with the command in "Start the board" so it picks up the new
environment file. The settings tab now shows "GitHub: logged in".

### Publish the trial

In the settings tab, open the `trial` workspace and use **Publish** with the clone URL
`https://github.com/YOUR_GITHUB_LOGIN/tidepool-trial.git`. The board pushes the protected
branch and records the repository on the workspace. If the App is not installed on the repository, the publish is
refused with the install link and nothing lands; install and retry. The task branches stay in
the VM until the head repo is declared, and until then the board lands nothing on this workspace.

### Prepare the head repo

With the board running, in the VM from the checkout:

```bash
scripts/head-repo-setup.sh trial YOUR_ORG
```

It asks for the board token — the one the first boot printed; it is not stored. If you lost it,
issue a new one as [docs/human-surface-credential.md](human-surface-credential.md) says.

`YOUR_ORG` is the organization the fork goes to. Use one that holds nothing but head repos: the
secrets of an organization you already use can reach the workflows of a fork it owns. If it does
not exist yet, the helper gives you https://github.com/account/organizations/new and waits; create
it under that name (the free plan is enough) and press Enter. A repository owned by your personal
account cannot be forked into that same account, so its fork always goes to an organization; a
repository owned by an organization may go to your own account instead.

The helper then works through these steps, waiting where it needs you:

1. Forks the trial repository into the organization with your `gh` login. If the name is taken
   there, GitHub names the fork `tidepool-trial-1`; the helper uses the name GitHub gave.
2. Gives you the App's installation page again. This time choose the organization, select the
   fork (or All repositories), install, and press Enter.
3. Disables Actions on the fork, so the fork's own workflows do not run on the board's pushes.
4. For a private repository, checks its fork pull request workflow settings and waits until they
   are as described below.
5. Warns when the trial repository's workflows use `pull_request_target`, `workflow_run` or a
   self-hosted runner, or when the repository or its organization has self-hosted runners
   registered. Those run outside what a fork pull request is limited to, and the board does not
   check them.
6. Declares the fork as the workspace's head repo. The board asks for a confirmation every time a
   head repo is set; the helper shows its reasons and confirms only when you answer `y`.
7. Checks that the board sent the existing `task/…` branches to the fork. If some were not sent,
   it shows why and sends them again when you press Enter. The board sends none while the
   repository sends write tokens or secrets to fork pull requests (below).

Run it once per workspace. A workspace that lets workers edit the registry (see
[Let workers edit the registry](#let-workers-edit-the-registry)) needs its own run, which forks
the registry repository.

It stops with the reason when the organization is the repository's own owner (GitHub cannot fork
into the same owner) or when forking is disabled. For an organization's private repository, the
organization must allow forking of private repositories (organization Settings → Member
privileges → Repository forking), and then the repository must allow forking (Settings → General
→ Allow forking). Each step checks its own state first: after a stop, run the same command again
and it continues; on a finished setup it changes nothing.

#### Fork pull request settings of a private repository

In the repository's Settings → Actions → General → "Fork pull request workflows in private
repositories":

- Turn **on** "Run workflows from fork pull requests". Without it, CI never runs on the board's
  pull requests, and each one waits for you.
- Keep **off** "Send write tokens to workflows from fork pull requests" and "Send secrets and
  variables to workflows from fork pull requests". While either is on, the board pushes nothing
  and opens no pull request for the workspace; it raises a PR promotion failure question naming
  the setting, and lands once you turn it off and answer `retry`.

For a repository owned by an organization, the organization's own Settings → Actions → General
must allow "Run workflows from fork pull requests" first; until it does, the repository cannot
turn it on. A public repository has no such settings: fork pull requests never get them.

#### CI that needs secrets

Workflows on the board's pull requests get no secrets. A job that needs one either fails, and the
pull request waits for your answer, or is skipped because you made it conditional. A skipped job
counts as passing: with the merge dial at `auto_if_ci_green`, the board merges without that job
having run.

#### Human merge paths

Once merged, a pull request's files run on `main` with your repository's credentials. The board
never merges unattended a pull request that changes `.github/workflows/**` or a `CODEOWNERS` file;
it asks you instead, even with the merge dial at `auto_if_ci_green`. In the settings tab, add to the workspace's **Human
merge paths** every file that a workflow running on `main` with secrets executes: package
manifests and lockfiles, build configuration, and the scripts it calls. A pull request that
changes only paths outside the list can be merged unattended and then run in that workflow with
your secrets.

### Second task

Register another task on `trial` the same way as the first, selecting **Workspace** `trial`, for
example:

```text
Title: Add a usage section to the README
Purpose: README.md describes this workspace in one sentence. Add a "Usage" section below it with two short bullet points on how to register a task.
Completion criteria: README.md has a "Usage" heading followed by two bullet points.
```

The worker finishes, the board pushes the task branch to the head repo and opens a pull request
from it on `tidepool-trial`. You are the PR author and its description ends with
`Opened by the tidepool board.` Answer the board's merge question to merge the pull request.
The commit's author is `tidepool` with the App's noreply address.

### Checklist

In the VM:

```bash
gh pr list --repo YOUR_GITHUB_LOGIN/tidepool-trial --state all --json author,headRepositoryOwner \
  --jq '.[] | "\(.author.login) \(.headRepositoryOwner.login)"'
```
Expect your own GitHub login followed by `YOUR_ORG` — you opened it, from the head repo.

```bash
gh api repos/YOUR_GITHUB_LOGIN/tidepool-trial/branches --jq '.[].name'
```
Expect `main` only — no `task/…` branch on the trial repository.

```bash
curl -s -H "Authorization: Bearer $(cat ~/.tidepool/github-token)" \
  https://api.github.com/user/installations | grep -o '"app_slug": *"tidepool-board"' | wc -l
```
Expect `2` — the login works and the App is installed on your account and on the organization.

## Stage three (optional): an existing repository

The same mechanics apply to a repository you already work in. Add it to the App's installation
(https://github.com/settings/installations → `tidepool-board` → **Configure**; a repository you
do not administer needs its admin to install the App from the link above), then in the settings tab add
a workspace with **clone a repository** and its clone URL. The board refuses the registration with
the install link when the App is missing or you cannot push to the repository. Run
[the head repo helper](#prepare-the-head-repo) for that workspace before landing a task; the
organization and its App installation can be the ones you already made. Read
[CI that needs secrets](#ci-that-needs-secrets) and [Human merge paths](#human-merge-paths) for
this repository's own workflows before you let anything merge unattended.

Register a checkout you do not write in yourself: the board treats a workspace's checkout as its
own from the first time it touches it, between tasks too, and a checkout you also edit by hand will
end up quarantined. Your own changes go where [Where you write](#where-you-write) says. Task
branches go to the workspace's head repo, pull requests open on your repository, and each merge
waits for your answer unless you set the merge dial otherwise.

## Where you write

Until the board first touches a workspace — no task has run there and no workbench was opened —
you may commit in its checkout directly; the board's first look takes what is there as it is.
After that, never commit, check out or stash in the checkout (its `path` in `workspaces.yaml`), and
commits from a linked worktree you made of it stop the workspace too. Where your changes go then
depends on the workspace:

- **Purely-local** (no `repo:`). Open a workbench for the workspace with the management MCP tool
  `open_workbench`, or `POST /api/workspaces/<name>/workbench`. The board opens a checkout of its
  own on the protected branch, answers with its path and raises an `intake` question. Commit on the
  protected branch there, then answer `take in`: the board checks your tip and writes it to the
  protected branch. Answer `close` to take nothing in; the workbench stays where it is. On a Mac
  the path is inside the VM — work there through `limactl shell tidepool`. This is also how a path
  only a human may write, such as `.claude/settings.json` or `.mcp.json`, enters the protected
  branch: a worker that changes one is refused.
- **Remote-backed** (with `repo:`). Put the change into origin's protected branch — a fast-forward
  push from your own clone, or a merge of your own PR. Never push from the workspace's checkout.
  Tasks that have already forked do not get it; it takes effect from the next fork.
  Resolve a conflicted PR with a merge; a rebased or force-pushed head is treated as rewritten
  outside the board. In your own clone, fetch the PR's task branch from the head repo, merge the
  protected branch into it and push it back to the head repo. Anyone who can push to the head
  repo can do this; to let someone else resolve conflicts, add them to its organization.
  When the board finds a PR head that no longer holds what it pushed, it asks a merge question
  with `hold` recommended, and the first `merge` is refused and opens a workbench. For a head
  moved back, answer `merge` again to have the board push that content back. For a rewritten
  head, keep that content with `git merge` there. To discard it in either case, run the three
  commands the refusal gives. The next `merge` takes your commit in and pushes it.

### A task assigned to you

A work task assigned to `human` gets its own task branch `task/<id>` and a workbench for it.
Start it with the management MCP tool `start_work`, or `POST /api/tasks/<id>/start-work`. The
board prepares the workspace as it does for a worker and answers with the workbench path; the
task's dialog in the WebUI shows that path and the commands to copy while the workbench is open.
Commit on `task/<id>` in the workbench, then either:

- **Take it in** with `take_in_work`, or `POST /api/tasks/<id>/take-in`, without completing. The
  board writes your tip to `task/<id>`, and children you register after that fork from it — they
  never see commits that are only in the workbench. Decomposing the task while the workbench holds
  commits not taken in still works, and the answer says how many are left behind. The workbench
  stays open.
- **Complete** the task. The board takes the workbench in, marks the task done and deletes the
  workbench, including ignored files.

When children's work has reached `task/<id>`, the board refuses a tip that lacks it and tells you
to run `git merge board/task/<id>` in the workbench first.

On a Mac the workbench path is inside the VM. Go there with `limactl shell tidepool`, then
`cd <path>`.

To write from a clone of your own instead, add the workbench as a remote of the clone. On a Mac,
Lima keeps an ssh config for the VM at `~/.lima/tidepool/ssh.config`; add
`Include ~/.lima/tidepool/ssh.config` to the top of `~/.ssh/config`, and the VM is reachable as
the ssh host `lima-tidepool`. Then:

1. `git remote add <name> lima-tidepool:<path>` (the dialog shows this command with
   `<ssh-host>` for you to fill in), and `git fetch <name>`.
2. Write on top of `task/<id>`: `git switch -c task/<id> <name>/task/<id>`. Do not write on a
   branch based on origin's protected branch — a human-only path it brings along can be refused.
3. `git push <name> task/<id>`. The push is refused while the workbench has uncommitted changes
   to tracked files.
4. Take it in or complete the task.

After a take-in, run `git fetch <name>` and `git merge --ff-only <name>/board/task/<id>` before
you write on; the board's answer says to merge instead when a push of yours arrived meanwhile. The
remote stays configured after the task is done — remove it with `git remote remove <name>`.

## Let workers edit the registry

The registry clone in the board home (`$TIDEPOOL_HOME/registry`) is not a workspace, and registering it is refused. To let
workers edit the registry, add a workspace with **clone a repository** and the registry repository's
clone URL: the board clones it to another path. Its changes always wait for your merge; you do not
need to turn on protection for it. Like any repository, it lands task branches only from a head
repo: run [the head repo helper](#prepare-the-head-repo) for that workspace too.

## When a workspace is quarantined

If the quarantine question says the checkout carries the belonging mark of another board home, a
board on another home — an earlier VM, a scratch board — used that checkout. Only you re-mark it.
Make sure no other board still uses it, then, from the Mac, with the checkout's path:

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && cd ~/tidepool && npm run mark-belonging -- <path>'
```

The board records every ref of a workspace's checkout and stops the workspace when one moves
outside the board. Answering `restore the baseline` puts every moved ref back and keeps each value
it removes under `refs/keep-around/<sha>`.

- **Picking up what a restore removed.** The content is still there under
  `refs/keep-around/<sha>`; merge or cherry-pick it in a workbench. A commit made in the
  workspace's own checkout is a moved ref again.
- **A workspace slowed by thousands of `refs/keep-around/*`.** Every fetch and comparison reads
  them. Delete the workspace (see *Deleting a workspace* below), remove the refs by hand
  (`git for-each-ref --format='delete %(refname)' refs/keep-around/ | git update-ref --stdin`),
  and register it again. The board takes its baseline anew, and the removed values can no longer
  be picked up.
- **Deleting a workspace.** Delete it in the settings tab. The delete is refused, naming the
  tasks, while the workspace has an unsettled task, a completed task that has not opened its PR
  or sits in the auto-merge queue, a completed task whose teardown has not finished, a PR the
  board still has to push to, or a landing the board is carrying out right now — wait and delete
  again. It is refused while a workbench of your own work under the name holds commits not yet
  taken in, and for the board's default workspace. It is refused while the workspace has an open
  quarantine question and the board holds a baseline for it — answer the question first; when the
  board holds no baseline, the delete closes the question. Deleting ends the landing of every
  completed task under the name that has not landed, and the confirmation lists them. The board
  no longer pushes to, merges or closes their PRs: each PR stays on GitHub as it is, for you to
  merge or close there. The confirmation also says when a PR's head lacks work the board had not
  pushed yet. A held or abandoned task cannot be resumed after the delete. When you register the
  name again, those tasks raise no question and no quarantine.
- **Renaming a workspace or pointing it at another checkout.** Delete the workspace in the settings
  tab, then register it again under the new name or with the other checkout. Do not rename the
  entry in `workspaces.yaml`: while a name the board holds a baseline for is missing from the
  registry, no new workspace takes its first baseline, and the board raises a quarantine question
  under the missing name. Moving the same checkout (its `.git` included) to another directory and
  updating `path` to match is fine — its refs are unchanged, and no landing ends.
- **Moving a workspace to another repository.** Delete the workspace in Settings, then register
  it again with a checkout of the new repository. If you edited `repo:` in `workspaces.yaml`, put
  it back and answer the workspace quarantine before deleting. The same delete and register steps
  apply after a GitHub repository rename or transfer, which changes its `owner/name`. The landing
  of completed tasks from before ends with the delete; their PRs stay in the old repository.
- **Linked worktrees.** Do not run `git worktree add` in a workspace's checkout. Without
  arguments it creates a branch; `git stash` there writes the shared `refs/stash`; a commit on a
  branch the board advanced stacks a commit that reverts the advance; and a commit there after a
  restore is a moved ref again. If you made one anyway, remove it with
  `git worktree remove --force <path>`, or keep it and run `git reset --hard` or
  `git switch --detach <sha>` inside it.
