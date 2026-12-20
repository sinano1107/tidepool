# Machine setup

The workflow's skills, including ponytail, are checked in under `.agents/skills/`. Claude Code uses `.claude/skills/` symlinks to the same files. A clone includes both providers' `ponytail-implementer` definitions under `.claude/agents/` and `.codex/agents/`.

## ponytail

ponytail used to be a plugin. A machine that still has it gets the ruleset injected by the plugin's hooks into every session and sub-agent — design steps included — on top of the repo-local skill. [workflow.md](./workflow.md#ponytail) defines when the skill applies.

**Claude Code** — nothing to do: `.claude/settings.json` sets `ponytail@ponytail` to `false`, and the project value overrides a user-level `true`. To drop a user-scope install anyway: `claude plugin uninstall ponytail@ponytail`.

**Codex** — there is no project-level override, so remove it on each machine:

```sh
codex plugin remove ponytail@ponytail
codex plugin marketplace remove ponytail
```

Then delete the `[hooks.state."ponytail@ponytail:…"]` tables from `~/.codex/config.toml` by hand — the CLI leaves them behind.

## Linux dev/test in the Lima VM

Worker-facing dev/test (containers, reclaim, Containment) — the contract suite and running
the board for real — happens on the Mac in the Lima VM, not on the Pi. Creating the VM and installing
its tools is [docs/mac-first-boot.md](../mac-first-boot.md); use that, don't repeat it here. A
`tidepool` VM with less than 8 GiB of memory grows as in
[Give an existing VM more memory](../mac-first-boot.md#give-an-existing-vm-more-memory), and one made before
the worker area gets it as in [The worker area](../mac-first-boot.md#the-worker-area) — without it neither the
board nor the two CLI conformance tests run.

- Keep the checkout on the VM's own disk (`~/tidepool`) and `cd` right after `limactl shell`:
  the shell opens in the Mac's current directory, mounted read-only inside the VM.
- Anything that creates worker containers needs a `Delegate=yes` user scope; under a bare
  `limactl shell` session the board raises a cgroup EACCES question on every Harness and picks
  nothing up, and the canary stops at the preflight check.
  - Start the board with `scripts/vm-board.sh`, as in
    [Start the board](../mac-first-boot.md#start-the-board), not with a bare `npm start`. It runs in
    the foreground and stops when the `limactl shell` session ends — `setsid` / `nohup` don't keep
    it alive (ADR 0090 決定2).
  - Run the canary as
    `systemd-run --user --scope -p Delegate=yes -- npm run canary:container`.
- The VM covers what CI never runs — the contract suite, a real worker run, real CLI login — and
  `npm test` when a failure shows up on Linux but not on the Mac: CI reruns green and keeps no
  transcript, while the VM repeats it and takes instrumentation (#773).
- The Pi stays production-only: the real deploy (`docs/real-environment-trial.md`) and the contract
  suite re-run the deploy-pi skill does after a kernel / systemd / CLI update on the Pi (ADR 0099
  決定5 — that is production validation, not dev/test). Don't make checkouts there to test a change.

### Triage sweep base VM

`/triage-sweep` gives each sub-agent that needs Linux its own clone of `tidepool-sweep-base`, a
stopped copy of the `tidepool` VM. Lima cannot clone a running instance, hence the stopped base;
clones are copy-on-write on APFS, so they take no disk until they write, start in about 20 s, and
inherit the base's `claude` / `gh` / `codex` logins. The `codex` login is a ChatGPT login whose
refresh token the clones share, so it dies after the first sweep that runs `codex`;
`/triage-sweep` asks for `codex login --device-auth` in the base before a sweep that needs it.

Before a sweep, have at most one 8 GiB VM running and no other VM. The sweep adds two clones of
4 GiB; on this 32 GiB Mac, VMs totalling 16 GiB kept memory pressure normal and 20 GiB put it at warn
(#1518).

Create it — and recreate it the same way when the base's CLIs or logins have gone stale — while
nothing is running in `tidepool`:

```zsh
limactl stop tidepool
limactl delete -f tidepool-sweep-base   # recreating only
limactl clone --memory 4 tidepool tidepool-sweep-base   # the sweep runs two clones at once, sized for 4 GiB each
limactl start tidepool
```

Give `tidepool` a long-lived `claude` token before cloning, not the browser login. Clones carry one
OAuth refresh token between them, and the first clone that refreshes it leaves the base holding a
dead one, so a browser login goes stale after the first sweep that runs `claude`. Once, in
`tidepool`:

```zsh
limactl shell tidepool bash -lc 'claude setup-token'                           # prints the token
limactl shell tidepool bash -lc 'umask 077; cat > ~/.claude-oauth-token'       # paste it, Enter, Ctrl-D
limactl shell tidepool bash -lc 'echo '\''export CLAUDE_CODE_OAUTH_TOKEN="$(cat ~/.claude-oauth-token)"'\'' >> ~/.profile'
```

The export lives in `~/.profile`, which only a login shell reads, so run `claude` in the VM and its
clones through `bash -lc '…'`. Runs that route to Moonshot also need the key at the board's default
path inside the VM:

```zsh
limactl shell tidepool bash -lc 'mkdir -p -m 700 ~/.tidepool'
limactl copy ~/.tidepool/moonshot-api-key tidepool:/home/$USER.guest/.tidepool/
```
