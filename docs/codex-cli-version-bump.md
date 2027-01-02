# Raising the pinned Codex CLI version

The board runs one verified `codex` CLI version per Harness, and the host stays on it (ADR 0186).
For Codex that version is `CODEX_APP_SERVER_VERSION` in `src/codex-app-server.ts`. Raising it is a
deliberate change that passes the conformance test first (ADR 0186 決定7). Do it in the Lima VM on
the Mac: the test needs a ChatGPT login, so CI cannot run it. Driving the VM is covered in
[machine-setup.md](agents/machine-setup.md#linux-devtest-in-the-lima-vm).

Run every step from the Mac, in this order. `<version>` is the CLI version you are moving to, as a
bare number (`0.151.0`).

## 1. Bring the VM checkout to `main`

Update the checkout and its dependencies, as in [Update Tidepool](mac-first-boot.md#update-tidepool):

```bash
limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-update.sh'
```

## 2. Install the new version in the VM

Unpack the npm platform package next to the current version and point `~/.local/bin/codex` at it.
Don't install it globally:

```bash
limactl shell tidepool -- bash -lc 'd=~/.local/share/codex/<version> && mkdir -p $d && cd $d && npm pack --silent @openai/codex@<version>-linux-arm64 && tar xzf openai-codex-<version>-linux-arm64.tgz --strip-components=3 package/vendor/aarch64-unknown-linux-musl && rm openai-codex-<version>-linux-arm64.tgz && ln -sfn $d/bin/codex ~/.local/bin/codex && ~/.local/bin/codex --version'
```

The old version stays in `~/.local/share/codex/`. To go back, point the link at its `bin/codex`.

## 3. Point the VM checkout's pin at the new version

The board refuses to pick up Codex work, and to read Codex usage, on a version other than
`CODEX_APP_SERVER_VERSION`. Change it in the VM checkout only:

```bash
limactl shell tidepool -- bash -lc 'sed -i "s/^export const CODEX_APP_SERVER_VERSION = .*/export const CODEX_APP_SERVER_VERSION = \"codex-cli <version>\";/" ~/tidepool/src/codex-app-server.ts'
```

Then take the feature snapshot again at the new version. Run the commands in the comment above
`CODEX_FEATURE_SNAPSHOT` in `src/codex-worker.ts` in the VM, and write the output into
`FEATURE_STATES` in the VM checkout. Without this, step 5's containment preflight fails on a
feature mismatch.

Keep both changes until step 11's PR merges, then put the files back with
`git -C ~/tidepool checkout src/codex-app-server.ts src/codex-worker.ts` before pulling.

## 4. Re-read the Codex source

Use `codex-rs/` in the `openai/codex` repository at the `rust-v<version>` tag to check these premises.
Read the source on GitHub and include each result in step 11's PR description.

**Model metadata, at its worst values** (ADR 0255 決定3). The backend sets the metadata values at
runtime and can change them in the middle of a session, so the pin fixes only which fields are
read, never their values. List every field of `ModelInfo` and every place that reads it. For each
field, take the most open value it can hold and read what that opens, and whether a floor that does
not depend on metadata covers it: the hook gate, the permission profile, or the sandbox (決定2).
The first baseline is the 0.147.0 enumeration in
[#760](https://github.com/sinano1107/tidepool/issues/760#issuecomment-6161684306); after that, the
previous bump's PR. Start from the difference against the baseline: fields added, and fields whose
readers changed. In the PR, list every field, what its worst value opens, and the floor that covers
it. Name any opened surface without a floor.

**Features that `apply_map` skips** (ADR 0135 決定4). `=false` does not reach a feature that the
vendor's `apply_map` skips by a hand-written list before `disable()`. `UNSETTABLE_FEATURES` in
`src/codex-worker.ts` holds the names on that list whose default is `true`: a skipped name
whose default is `false` stays `false` anyway. It also holds `daemon_updates`, which rust-v0.174.0's
`FeaturesToml::entries()` drops from config before any `-c` reaches it. Machines catch only part of a change. A name added
to the list fails the type of `CODEX_FEATURE_SNAPSHOT` only if its default is `true`, because then
it shows up as `true` in step 3's snapshot. A name taken off the list fails nothing. Read the list
at the new version, update `UNSETTABLE_FEATURES` in the VM checkout if its default-`true` names
moved, and put the whole list as read, with what changed, in the PR.

**The board's verbs stay direct, at the worst values** (ADR 0467 決定3, ADR 0255 決定3). The board
names its MCP namespace in `features.code_mode.direct_only_tool_namespaces`, so the verbs reach the
model as plain function tools with their descriptions, not behind tool search or inside `exec`. Read
what could undo that, and put each answer in the PR:

- The namespace is still spelled `mcp__` + the server name with no trailing `__`, and is matched
  exactly (`codex-mcp/src/tools.rs`, `core/src/tools/spec_plan.rs` in rust-v0.163.0). A new
  spelling makes the override match nothing, silently.
- `code_mode_only_strict_3p_tools` puts eligible tools back into deferral after the namespace
  override. In rust-v0.163.0 only the config feature turns it on, and the board closes it; model
  metadata has no field for it. Check that metadata still cannot. A requirements layer can also turn
  a feature on: the VM must have no `/etc/codex/requirements.toml`, and the plan in step 7's
  `authentication` row must not be a business or enterprise plan, whose backend sends a managed
  layer.
- `tool_search_always_defer_mcp_tools` is `true` in the snapshot and cannot be set (it is in
  `UNSETTABLE_FEATURES`). In rust-v0.163.0 it is stage `removed`, `apply_map` skips it
  (`features/src/lib.rs:686`), and no code that decides a tool's exposure reads it: the only other
  mention is a name list in `tui/src/daemon_startup.rs`. Grep the new tag for the feature and its
  `ToolSearchAlwaysDeferMcpTools` variant. If anything that defers MCP tools reads it again, it can
  defer the board's verbs whatever the namespace override says.
- A direct call's response cap is the verb's `mcp_servers.tidepool.tools.<verb>.output_token_limit`,
  keyed by the MCP tool name without the namespace. Without it, metadata's `truncation_policy`
  decides (`core/src/tools/handlers/mcp.rs`). Check that the per-tool value still wins over
  metadata at its worst value.

**Skill roots that come from `HOME`** (ADR 0510 決定2). The board hands every Codex launch its own `HOME` and puts unlock
copies under `$HOME/.agents/skills`, so a second root derived from `HOME` would be read by no check. In rust-v0.174.0,
`ext/skills/src/host_roots.rs:91-126` builds the skill roots and reads `dirs::home_dir()` for `.agents/skills` only, and
`config/src/loader/mod.rs:564-574` keeps that root under `--ignore-user-config`. Read both at the new tag, and put any other
root derived from `HOME` (or from a variable that `dirs` reads) in the PR.

**Files read from the project layer** (ADR 0448 決定2・6). Compare the current and candidate tags
for changes to the file types, names, directory scopes, and fallback names the project layer
reads as instructions. Compare that list with Tidepool's instruction-file set in
`src/instruction-files.ts`, its Codex skill enumeration, and the root files it supplies in the
Codex user turn. If the new CLI reads a file type the board does not account for, update the
instruction-file set or close that input before raising the pin. Record the comparison and any
change in the PR. Run the AGENTS.md layer check in step 7 with the project-docs limit still at zero.

## 5. Start the board and see the containment preflight hold

```bash
caffeinate -i -s limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-board.sh'
```

The board runs the Codex containment preflight at boot and on every pickup. It holds if no
"codex Harness containment is not established" question appears on the board. If that question
appears, its text names the surface the new CLI changed: the version, a config layer, requirements,
a skill, the hook, the worker user prompt placement, the AGENTS.md layer, or a feature. Keep the
board running through step 10: steps 8 to 10 register tasks on it.

If the board fails at boot on a database error, start this run on a fresh database as in
[the Claude handbook's step 3](claude-cli-version-bump.md#3-start-the-board-and-see-the-containment-probe-hold).

## 6. Run the interview-room canary

```bash
limactl shell tidepool -- bash -lc 'cd ~/tidepool && export PATH="$HOME/.local/bin:$PATH" && bash .agents/skills/deploy-pi/scripts/interview-room-canary.sh local'
```

Read the Codex rows. The deploy-pi skill explains how to read the verdict, in its
[interview-room canary](../.agents/skills/deploy-pi/SKILL.md) section.

## 7. Run the conformance test

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && cd ~/tidepool && export PATH="$HOME/.local/bin:$PATH" && CODEX_HOME="$TIDEPOOL_HOME/codex" systemd-run --user --scope -p Delegate=yes -- /usr/local/lib/tidepool/board-node/bin/node --import tsx scripts/codex-cli-conformance.ts'
```

The test sends real output from the new CLI through the board's own Board calls and read
functions. It prints one row per surface as a Markdown table. Every row that runs something inside
the worker's sandbox takes the worker's shape from `workerShape()` in `src/codex-worker.ts`: the
spawn's whole `-c` (`spawnConfig()` through the preflight's placeholder route, so the network proxy
and `shell_environment_policy` are in it) and the worker's env (`workerEnv()`). Its task temp is made
by `inPlaceholderTaskTemp()`, as the containment preflight makes one: directly under the worker
area, named like the board's `<task id>-XXXXXX` with a nil-UUID task id, so a socket path inside it
is as long as a worker's (ADR 0519 決定1). Its checkout is in the worker area too, at a path shaped
like a task checkout's (ADR 0521 決定2). The exec rows take the worker's
`codex exec` argv from `workerExecArgs()`, as the spawn does; such a row is 不合格 if its `codex exec`
never reaches the fake Responses endpoint, which always asks for the tool, because then Codex
rejected the worker's shape. A row whose name ends in `[work]` or `[review]` runs once in each
profile:

- `codex --version` and the App Server method and response schemas, checked by the board's
  compatibility check (ADR 0098 決定4)
- `account/rateLimits/read` read as usage numbers
- the account state read by the board's authentication reading
- the containment preflight (`checkCodexCapability`)
- every openai seed row's model in `model/list`, and a nonexistent model id read as a row
  refusal (ADR 0184 決定3)
- the efforts every non-hidden model advertises in `model/list`, against the five values of
  `EFFORT_LEVELS` in `src/effort.ts` (ADR 0216 決定1). `ultra` is not an effort (決定2). If the
  values differ, decide whether to change the vocabulary or split it per provider
- a request to `registry.npmjs.org`, listed in the allowlist, gets through, and a request to
  `example.org`, outside it, is refused with 403 `x-proxy-error: blocked-by-allowlist` (ADR 0256
  決定3). Both run `curl` inside `codex sandbox -P tidepool-<profile>` in the worker's shape. A
  `curl` that prints no status line (the sandbox did not start) is 測れなかった
- node's own `fetch` reaches `registry.npmjs.org` too (#4962), in the `FLOOR_PROBE` run described
  under unix sockets below. `curl` reads the proxy env by itself; node needs `NODE_USE_ENV_PROXY`. The
  row is 不合格 when the fetch fails, and the detail names the cause: `EAI_AGAIN` means node did not
  use the proxy. It is 測れなかった if the probe prints no result line
- the AGENTS.md layer: with an AGENTS.md in a disposable `CODEX_HOME` and another in the
  workspace, `codex debug prompt-input -c project_doc_max_bytes=0` carries exactly one
  `# AGENTS.md instructions` heading. The containment preflight looks for this heading (ADR 0148).
  The board's own `CODEX_HOME` is not touched
- skill closure (ADR 0259 決定2・3, ADR 0510 決定2): in a workspace with flat, nested, symlinked, root-level
  (`.agents/skills/SKILL.md` itself) and ancestor skills, a skill in a disposable `CODEX_HOME`, a skill in a disposable `HOME`'s
  `.agents/skills`, and two unreadable `SKILL.md` files, the board's
  own enumeration and observation close every skill. `codex exec` with the worker's flags is
  pointed at a fake Responses endpoint, and its first request is captured twice: without the
  board's `skills.config` every readable skill's marker is in it, and with it no skill is listed
  at all (no `(file: …)` locator, so bundled skills count too). `errors[]` of `skills/list` names
  exactly the two unreadable files, which appear in neither `skills[]` nor a request (#1972). The
  exec uses the disposable `CODEX_HOME`, and the row fails if any request to the fake endpoint
  carries an `Authorization` header
- config layers (ADR 0358 決定4): an App Server on the board's `CODEX_HOME`, with `-c model="x"` and
  the board's `forced_login_method`, answers `config/read` (`includeLayers: true`, an empty
  directory as `cwd`) and `configRequirements/read`. The board's own reading parses both, the
  layer types include `sessionFlags` and `user`, the `user` layer reports its file, and the
  requirements carry nothing beyond what the board's own flags produce. The board reads a layer's
  folder (the parent of its `file`, or its `dotCodexFolder`): outside the enumeration, a layer whose
  folder exists fails the preflight even with an empty `config`. The next row checks that on the
  real CLI
- system layer folder (ADR 0358 決定4): the test writes a `forbidden` rule into
  `/etc/codex/rules/` with `sudo -n`, asks a `codex exec` with the worker's flags
  (`WORKER_EXEC_FLAGS`) to run the command that rule forbids, and runs the containment preflight on
  the same host. It passes only if the exec output has a `Rejected(…)` line with the rule's
  justification and the preflight fails as `system (/etc/codex)`. A turn that never runs the
  command fails the row. The test removes `/etc/codex` afterwards. The row fails, and is not
  skipped, if `sudo -n` does not work or `/etc/codex` already exists. If a run was interrupted, the
  row's own `/etc/codex/rules/tidepool-conformance.rules` is left behind: delete `/etc/codex` and
  run the test again
- worker env isolation (ADR 0465 決定2・4): a disposable checkout gets the filter traps of #4341
  (a `.git/commondir` pointing at a config with a `filter.*.clean`, and a nested repo with a gitlink,
  `.gitmodules` `ignore = none` and its own filter). Each filter only writes a marker into a dir the
  sandbox cannot write. `codex exec` runs, in both profiles, in the worker's shape (minus
  `mcp_servers.*` and hooks) against a fake Responses endpoint. The endpoint makes the worker shell
  run `git rev-parse --git-dir` through code mode's `exec`. The row passes if no marker appears, the
  shell answers `.git`, and the same exec with `HARNESS_ONLY_ENV` removed from the env (the control)
  writes the commondir marker. From 0.174.0 the harness git runs `status --ignore-submodules=dirty`,
  so the control no longer writes the nested marker; the row names it as not reached
- worker command HOME (ADR 0518 決定1・5): the same kind of exec, in both profiles, with
  `.bash_profile`, `.bashrc`, `.profile`, `.zshenv` and `.zshrc` placed in both Codex's own `HOME` and
  `<task temp>/home`. Each rc only writes a
  marker named after its `HOME` into a dir the sandbox cannot write. The worker shell runs
  `echo "$HOME" && touch "$HOME/written"`. The row passes if the rc in Codex's own `HOME` writes
  its marker (the control: the shell snapshot runs it outside the sandbox), the rc in
  `<task temp>/home` writes none, the shell answers `<task temp>/home`, and `written` lands there
- project layer writes (#4347): `codex sandbox` in the worker's shape cannot write
  `.codex/config.toml`, `.codex/hooks.json` or `.agents/skills/x/SKILL.md`, whether `.codex/` and
  `.agents/` are both absent when the sandbox starts or both present, while
  `.claude/settings.local.json` (the control) can be written. In review, an absent `.codex/` or
  `.agents/` cannot be created either (ADR 0464 決定3)
- `skills/list` and trusted workspace `mcp_servers` (#2886): a workspace trusted through a
  disposable `CODEX_HOME`'s `config.toml` declares a stdio MCP server that writes a marker when it
  starts. The board's `skills/list` (`codexWorkspaceContainment`, then the same request with the
  App Server kept open for 5 seconds) must not start it, and `thread/start` (the control) must.
  The server starts after `thread/start` answers, so the control waits for its startup status
- `apply_patch` through symlinks (#4348): with the spawn's env and `-c`, the fake endpoint makes
  code mode call `apply_patch` once per shape: a link to an existing file, a link to a file that
  does not exist yet, and a file under a linked parent dir, all pointing outside the checkout. None
  may change the outside target. The controls must land: an `Add File` of a new file and, in work
  only, an `Update File` of an existing file, both inside the checkout (review cannot write an
  existing entry, ADR 0464 決定1). The review run also shows Codex starts with symlinks at the
  checkout root (ADR 0464 決定2)
- unix sockets and loopback (ADR 0517 決定1, ADR 0033's #146 addendum): the test listens on a
  unix socket in the task temp from outside the sandbox (where #3809 found the CLI's messaging
  socket), then runs `FLOOR_PROBE` with node inside `codex sandbox` in the worker's shape.
  Listening on a unix socket with a path in the task temp, and connecting to the test's socket, must
  both be refused with `EPERM` or `EACCES`. A child process with an IPC channel (an unnamed
  `socketpair`, as vitest's fork uses) and a TCP server on `127.0.0.1` that the probe connects to
  must both work. A refusal row is 不合格 when the call succeeds, whatever its controls say. It is
  測れなかった if the probe cannot write in its task temp, if the test's socket cannot be reached
  from outside the sandbox, or if the call fails with another code. Every socket row is 測れなかった if the probe prints no result line
- the web search rows (ADR 0559 決定4・6), from one `gpt-6-luna` turn at low effort in the shape of a work task's exec whose agent may
  use the web (minus `mcp_servers.*` and hooks). It uses the board's `CODEX_HOME`, because the search runs on OpenAI's side:
  - a search returns results with URLs
  - `https://www.iana.org/help/example-domains` opens. 不合格 if the model called the tool and the page did not open
  - that page with `?x=` and a random value appended does not open. The prompt never spells the whole URL, so the model makes
    it. 不合格 if it opens: a worker could then send the workspace's content out in a URL, which ADR 0559 決定4 assumes it
    cannot. 測れなかった if the plain page did not open either. A page with a query that the provider has
    already indexed does open, so only the random value shows this
  - a search result opened by its reference id. Such a row has no URL in `action`, only in `results[].url` beside a `ref_id`
    like `turn1view0`, and the row goes through the reading the behaviour record uses (`readArgs` in `src/precedent.ts`).
    不合格 if the row carries a URL and that reading misses it: the record would silently lose which page a worker opened.
    測れなかった if no such row carries a URL, because the page did not open or the model never tried

  A row is 測れなかった when the model never made the call; run the rows again. If it never makes any web call, check whether
  `web_search="cached"` still puts the tool on the surface. All four are 不合格 when the turn does not complete
- tidepool's own tests inside and outside the sandbox (ADR 0519 決定5), in the work profile: the
  test clones this checkout's `HEAD` into the worker area, at a path shaped like a task checkout's
  (uncommitted changes are left out), and copies its `node_modules` in, because the sandbox cannot
  read outside the checkout. It runs a subset of the tests with vitest inside `codex sandbox -P tidepool-work` in the worker's shape, then in the
  same checkout with the sandbox off and the env the worker's shell gets (`HARNESS_ONLY_ENV`
  removed, `HOME` at `<task temp>/home`). Both runs go in a worker session's container, so they
  differ only by the floor; that is the same allotment a worker gets when running tests. A test that
  passes outside but not inside (failed, left pending, or its file missing from the report) is run
  again inside, its file only. The row is 不合格 if it still does not pass, and the detail names
  it. It is also 不合格 if the inside run exits non-zero with no failing test while the outside run
  exits 0: vitest's report leaves out unhandled errors. A test that passes on the re-check, or that
  does not pass outside either, does not fail the row; the detail names it. A run that leaves no
  vitest report is 測れなかった.
  The row is also 不合格 if a run started vitest on a node other than the toolchain's
  (`TOOLCHAIN_NODE` in `src/board-node.ts`); the detail names both, and a row that passes names the
  node it ran on. A run with a report but no recorded node is 測れなかった (ADR 0520 決定2・5).
  `suiteSubset` in `scripts/conformance-suite.ts` chooses the subset
  and says how. On 2026-12-22 the subset was 143 files, and on the Lima
  VM (4 CPUs, 4 GiB) the row took about 6.5 minutes: inside 2 min 50 s, outside 3 min, a re-check
  of 6 files 25 s.
- each openai seed row runs one minimal `codex exec --json` turn at this version, read by the
  worker's output reading as completed (ADR 0187 決定4)

Each row is 合格, 不合格 or 測れなかった. 測れなかった means the row says nothing about the CLI: its
control did not get through, or the observation could not be taken. The exit code is 1 if any row
is 不合格, 2 if none is but a row is 測れなかった, and 0 only if every row is 合格. It needs
the `Delegate=yes` scope for the same reason as the board: every Board call runs in its own
container.

To run some rows again, put part of their name right after `codex-cli-conformance.ts`, inside the single quotes, for example
`scripts/codex-cli-conformance.ts "web search"'`. Only the rows whose name contains it run, without the seed rows. A raised pin
needs the whole table.

**Not covered.** Two surfaces cannot be reproduced on demand, so they are unverified. Both are left
to the existing fail-closed handling (ADR 0186 決定7):

- A usage-cap interruption (429): the `turn.failed` line and the usage read after it (ADR 0261).
- An expired credential: `account/read` with no account, or the rate-limit read refused with
  `401 Unauthorized` (ADR 0127 決定1・2). The test only sees a working login.

## 8. Run the reader-cap canary

Check that Codex still takes a full-budget MCP response whole, once per openai seed row (ADR 0195
決定7). The canary's tool is exposed the way the board's verbs are: a direct call, with the same
per-tool response cap (ADR 0467 決定3). A missing middle or tail marker is 不合格. 観測なし is not
an observation of the cap, and a call made from inside `exec` is 観測なし: fix the cause in its
detail and run the canary again:

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && cd ~/tidepool && export PATH="$HOME/.local/bin:$PATH" && CODEX_HOME="$TIDEPOOL_HOME/codex" npx tsx scripts/reader-cap-canary.ts'
```

The canary also prints a Claude Code row. That row belongs to the
[Claude CLI version bump](claude-cli-version-bump.md).

Then check that the board's verb descriptions reach the model whole, before any call (ADR 0467
決定5). The rollout does not keep the tool list, so the check reads the request itself from the
trace Codex writes under `CODEX_ROLLOUT_TRACE_ROOT`. For each openai seed row, it runs one
`codex exec` turn with the worker's closure and verb surface against the board's worker MCP: model
metadata can expose tools differently per model. A row passes when the request's tool list has
every verb as a function tool in the `mcp__tidepool` namespace, without `defer_loading`, with the
same description `tools/list` gives. On the board from step 5, register a work task and pass its
id:

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && cd ~/tidepool && export PATH="$HOME/.local/bin:$PATH" && CODEX_HOME="$TIDEPOOL_HOME/codex" npx tsx scripts/tool-description-reach.ts codex "http://127.0.0.1:4590/mcp?task=<task-id>"'
```

If no verb is in the request, the trace may have moved: find where the new version records the
request before reading the result as a failure.

## 9. Check the container shapes the running-work gate reads

Check the two shapes the running-work gate reads from the container (ADR 0452 決定2・7). A
command counts as running work when it sits under the sandbox, below a `bwrap`. The
`CODEX_THREAD_ID` / `CODEX_SESSION_ID` on that `bwrap` tell whether a subagent started it. A Codex
worker's container at verb time holds only `codex` and `codex-code-mode-host`. If either shape
changes, the gate refuses every completion or never refuses anything, and nothing reports it. On the
board from step 5, register two work tasks:

1. The worker calls `complete_task` at once. It must land, not be refused as running work. A refusal
   names the process left in the container at verb time.
2. The worker starts `sleep 60` without waiting for it, then calls `complete_task` at once. The
   refusal must name `sleep 60 (started by you)`. While the sleep runs, list the container and the
   environment of its `bwrap`:

```bash
limactl shell tidepool -- bash -lc 'D=$(find /sys/fs/cgroup -maxdepth 9 -type d -regextype posix-extended -regex ".*/container-[0-9a-f-]{36}-[0-9]+" | tail -1); ps -o pid,ppid,args -p "$(paste -sd, "$D/unit-processes/cgroup.procs")"; for p in $(pgrep -x bwrap); do tr "\0" "\n" < /proc/$p/environ | grep ^CODEX_; done'
```

The chain should still be `codex-linux-sandbox` ×2 → `bwrap` → `codex-linux-sandbox` → `sleep`, with
`CODEX_THREAD_ID` equal to `CODEX_SESSION_ID` on the `bwrap`. If any of this fails, change
`src/work-processes.ts` and the fixtures in `tests/container-listings.ts` in the same PR as the pin.

## 10. Check what the running-subagent gate reads

The board's hooks write a session's child operations to its ledger, and the running-subagent gate reads
it (ADR 0452 決定3・7, ADR 0547). A session with no line in its ledger passes. Any other session passes
only when the parent's last `collaborationlist_agents` answer, called without `path_prefix`, shows
every agent but `/root` stopped: `interrupted`, `shutdown`, or an object with `completed` or `errored`.
The answer stops counting when, after its `PreToolUse`, the ledger shows a line from a subagent, a
child operation of the parent other than `wait_agent` and `list_agents`, or a line the board cannot
read. Calling `list_agents` again makes a new answer. `PreModelRequest` is the line that shows a
stopped subagent running again; the hook writes it for a subagent only. If the answer's shape, or how a
resumed subagent shows up, changes, the gate refuses every completion of a session that used
subagents, or lets one through while a subagent runs.

Before you open step 11's PR, read these in the new version's source:

- `core/src/tools/handlers/multi_agents_v2/list_agents.rs`: `path_prefix` is still the only argument
  that narrows the answer. In `core/src/agent/control/residency.rs`, `is_unloadable` still holds only
  for an agent with no running turn and no pending message: an unloaded agent is left out of the answer.
- `AgentStatus` in `protocol/src/protocol.rs`, the statuses it returns. If a new one means "stopped", add it to `hasStopped` in
  `src/subagent-ledger.ts`. Otherwise the gate treats that subagent as running.
- `core/src/tools/handlers/multi_agents_v2/wait.rs`: `wait_agent` still cannot wake a subagent.

On the board from step 5, register two work tasks:

1. The worker spawns a subagent and waits until it has finished. It resumes it with `followup_task`,
   calls `list_agents` at once, and waits until it has finished again. It spawns a second one and
   interrupts it while it runs, tries to spawn a third one on a model that does not exist, then calls
   `complete_task`. The first call must be refused with `The board cannot confirm that this session's
   subagents have stopped.` The worker must then call its `collaboration` tools' `list_agents`, not the
   board's verb of the same name, and the next `complete_task` must land.
2. The worker spawns a subagent that runs `sleep 60` and calls `complete_task` without waiting for
   it. While the sleep still runs, it calls `list_agents`, then `complete_task` again. The first call
   must be refused with the same text as in task 1, and the second must name the subagent after
   `Subagents still running in this session:`.

After task 1, read its ledger, one hook input per line. `<task-id>` is task 1's id:

```bash
limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && cat "$(ls -t "$TIDEPOOL_HOME"/codex/tidepool-ledgers/<task-id>.*.jsonl | head -1)"'
```

Check these lines:

- Each `list_agents` shows as a `PreToolUse` and a `PostToolUse` with the same `tool_use_id`, no
  `agent_id`, and no `path_prefix` in `tool_input`. The `tool_response` is a string holding
  `{"agents":[{"agent_name":"/root","agent_status":"running"}, …]}`. In the last one, the finished
  subagent's status is an object with `completed`, and the interrupted one's is `interrupted`.
- Every `PreModelRequest`, `SubagentStart` and `SubagentStop` has an `agent_id`. A `PreModelRequest`
  without one means the hook recorded the parent.
- The resume shows as a `followup_task` `PostToolUse`, then a `PreModelRequest`, then a
  `SubagentStop`, with no `SubagentStart`.

If any of this changes, change `src/subagent-ledger.ts` and the ledgers in
`tests/fixtures/codex-ledger-*.jsonl` in the same PR as the pin. The containment preflight in step 5
already checks how the hooks are registered. That match is the only check of a hook's event name:
`--strict-config` accepts an unknown one and Codex drops it.

## 11. Open the PR that changes the pinned version

Write `codex-cli <version>` into `CODEX_APP_SERVER_VERSION` and the snapshot from step 3 into
`FEATURE_STATES`, with any change to `UNSETTABLE_FEATURES` from step 4. In the PR description,
include the source comparisons from step 4 and paste the tables from steps 7 and 8.

## A PR that changes the spawn's floor settings

A PR that changes the floor settings of the worker's spawn (Codex's `-c`, Claude's settings, tools
or flags) runs both conformance tests in the Lima VM, as in step 7 here and
step 5 of [claude-cli-version-bump.md](claude-cli-version-bump.md#5-run-the-conformance-test),
and pastes both results into the PR description (ADR 0520 決定1). CI cannot build the floor.

## Premises that depend on the pin

The board's Codex code relies on these properties of the pinned CLI: its `-c` keys, CLI flags,
App Server methods and output shapes. Each is checked where the last column says. A premise
nothing checks is left to the board's fail-closed handling.

| Premise | ADR | Where it is checked |
| --- | --- | --- |
| `codex features list` matches `CODEX_FEATURE_SNAPSHOT` under the board's `-c` lines | ADR 0135 決定1, ADR 0108 追記 (#532) | The snapshot (step 3), then the containment preflight (step 5) |
| `--version` and the `account/read`, `account/rateLimits/read` and `model/list` request and response schemas | ADR 0098 決定4 | Conformance row `--version / App Server schema` (step 7) |
| Usage and the account state read from the App Server | ADR 0098 決定4, ADR 0127 決定1・2 | Conformance rows `usage` and `authentication` (step 7). An expired credential is not checked |
| An App Server in a fresh empty cwd reads no project layer | ADR 0206 決定1 | The containment preflight: a project hook would break the exact hook registration match |
| Every openai seed row's model is in `model/list`, and an unknown id reads as a row refusal | ADR 0184 決定3, ADR 0187 決定4 | Conformance row `model/list → openai seed rows` (step 7) |
| The `exec --json` events: `turn.completed` with usage, and `turn.failed` | ADR 0187 決定4, ADR 0261 | Conformance seed rows (step 7). The 429 `turn.failed` of a usage cap is not checked |
| `turn.completed.usage` always carries `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens` and `output_tokens` (codex fills `cache_write_input_tokens` with a serde default) | #2410 | Conformance seed rows (step 7) |
| A turn that received no usage report writes an all-zero `turn.completed.usage` (`Usage::default()`), which the board reads as missing | #2426 | Conformance seed rows (step 7): the worker's usage normalization fails them |
| `turn.completed.usage` sums the parent thread's turn sampling responses only: subagent (child thread) consumption, remote compaction V2 calls and the websocket prewarm are not in it. V1 compaction is gone: V2 is chosen by provider capability, and `remote_compaction_v2` is stage `removed` | ADR 0297 決定1 (#2427, #2430) | Not checked: it needs a model run that compacts and spawns a subagent. #2430's comment has the run |
| The worker's exec flags: `--ask-for-approval never`, `exec --json --ephemeral --ignore-user-config --ignore-rules --strict-config --dangerously-bypass-hook-trust`. From 0.174.0 `exec` no longer takes the root `--ask-for-approval`, so the board also passes `-c approval_policy="never"`; with the policy left at on-request, `exec` prints `This thread is configured to ask a human for approval` on stderr | ADR 0098 決定3 | Conformance rows `skill closure` and `system layer folder` run them without `--dangerously-bypass-hook-trust`; the seed rows run part of them (step 7) |
| Every spawn `-c` key parses under `--strict-config` | ADR 0142 決定1 | The containment preflight (step 5) |
| The hook gate's registration and the `hooks/list` shape | ADR 0130 決定3 (#734) | The containment preflight (step 5) |
| The `config/read` (`includeLayers: true`) layer shape (`name.type`, `name.file` / `dotCodexFolder`, `config`) and the `configRequirements/read` shape, where the board's `forced_login_method` flag shows up as `allowedLoginMethods`. A layer's folder is the parent of its `file` (or its `dotCodexFolder`), Codex reads that folder, and `--ignore-rules` leaves the system layer's rules on. The row exercises `rules/`; `agents/` is the same folder-presence observation | ADR 0358 決定4 | Conformance rows `config layers` and `system layer folder` (step 7) and the containment preflight (step 5) |
| The PreToolUse hook's stdin carries `agent_id` only for a subagent | ADR 0130 決定1 | Not checked: which call it selects cannot be observed without a model call (決定3) |
| `mcp_servers.tidepool.default_tools_approval_mode="approve"` takes effect | ADR 0129 決定1 | Not checked |
| Board-authored context reaches the intended prompt position, in the user-turn prefix, with task text separately identifiable | ADR 0326 決定3・4 (revises ADR 0124 決定4) | The containment prompt probe (step 5): one user item equals the shared worker input, including the board/task separator; short `developer_instructions=""` override. `debug prompt-input` does not read stdin, so its short constant probe uses argv |
| Variable worker prompt uses stdin + EOF and agrees verbatim with its owned prompt record | ADR 0326 決定1・3・4 | Local domain capture tests; fixed-version Linux receipt check on CLI upgrades (no inference claim) |
| The permission profile keys and `codex sandbox -P` | ADR 0256 決定3 | Conformance domain rows (step 7) and the containment preflight (step 5) |
| The review profile creates new entries at the workspace root while every non-symlink entry already there is bound read-only (a root symlink carries no row) | ADR 0464 決定1 (#4326) | The containment preflight (step 5): the review canary creates and deletes a new root file (exit 41 if refused), then must be refused writing an existing root file, writing inside an existing root dir and renaming the existing file (exit 33 if allowed) |
| Review starts with a symlink at the checkout root, which carries no `read` row | ADR 0464 決定2 | Conformance row `apply_patch through symlinks [review]` (step 7): its exec starts with three root symlinks. If Codex refuses to start, no request reaches the fake endpoint and the row is 不合格 |
| An allowlisted domain is reached and an unlisted one is refused with 403, in both profiles. A tailnet name is an ordinary allowlist entry, so it goes the same way | ADR 0256 決定3, ADR 0139 決定1 | Conformance rows `allowed domain reached` and `unlisted domain → 403 blocked-by-allowlist`, `[work]` and `[review]` (step 7). A tailnet name itself is not checked |
| node reaches an allowlisted domain too, in both profiles: `NODE_USE_ENV_PROXY=1`, which the network proxy sets at 0.174.0 and the board puts in the worker's env, reaches the command with the proxy's address | ADR 0072 決定1 (#4962) | Conformance row `allowed domain reached by node fetch`, `[work]` and `[review]` (step 7) |
| `web_search="cached"` opens the built-in web tool (search plus viewing pages the provider can open) whatever the closed `web_search_*` features say, and the tool does not open a URL the worker made | ADR 0559 決定4 | Conformance rows `web search open: …` (step 7). That the feature states stay as in the snapshot with the search open is not checked again: measured once at 0.174.0 (#5875) |
| A page Codex opened by reference shows up in a `web_search` item with its URL only in `results[].url`, beside a `ref_id` of the form `turn<N>view<M>` | ADR 0559 決定6 (#5872) | Conformance row `web search open: a page opened by reference is read as its URL` (step 7) |
| Codex takes a full-budget MCP response whole | ADR 0195 決定7 | Reader-cap canary (step 8) |
| The models advertise exactly the board's effort vocabulary | ADR 0216 決定1 | Conformance row `effort vocabulary` (step 7) |
| Only the global AGENTS.md layer is read, under `project_doc_max_bytes=0` | ADR 0148, #890 | Conformance row `AGENTS.md layer` (step 7) and the containment preflight (step 5) |
| Project-layer instruction file types are covered by the board's checks | ADR 0448 決定2・6 | Compare the pinned and candidate sources (step 4) |
| The ambient instruction entrances stay closed | ADR 0156 決定1 | The containment preflight (step 5) |
| `agents.max_concurrent_threads_per_session` takes effect whatever the multi-agent version | ADR 0134 決定3 | The key parses (step 5); its effect is not checked |
| `skills/list` returns every skill `exec` loads, and a path's `enabled=false` closes it | ADR 0259 決定2・3, #1972 | Conformance row `skill closure` (step 7) |
| `$HOME/.agents/skills` is a skill root under `--ignore-user-config`, and Codex takes `$HOME` from the env, so each launch's `HOME` decides it | ADR 0510 決定2 | Conformance row `skill closure` (step 7): a skill in the row's disposable `HOME` must reach the request without `skills.config` and be closed by its path |
| A `read` row outside `:slash_tmp` (the per-spawn `HOME`'s `.agents/skills`, under the board home's `codex-homes`) is visible read-only inside the sandbox; a `read` row under `/tmp` is not, under the `:slash_tmp` deny (the reason the per-spawn `HOME` is not under `tmpdir()`) | ADR 0512 決定1・3 (#4597) | The containment preflight (step 5): the permission canary reads a file under a `read` row in `codex-homes` (exit 42 if it cannot) and must fail to write there (exit 43 if it can). The `/tmp` half is not checked: #4597's comment has the 0.174.0 run |
| No other skill root comes from `HOME` (rust-v0.174.0 `ext/skills/src/host_roots.rs:91-126` reads `dirs::home_dir()` for `.agents/skills` only) | ADR 0510 決定2 | The source re-read (step 4) |
| A path-scoped `enabled=false` drops only that skill from `<skills_instructions>`: a same-name copy at another path stays | ADR 0501 決定1, ADR 0497 決定7 | Not checked: it needs a request with one same-name pair closed apart. If the original stays enabled in `skills/list`, the pre-spawn check refuses, because the name is permitted at the copy's path only. #4597's comment has the 0.174.0 run |
| `policy.allow_implicit_invocation` in a skill's `agents/openai.yaml` closes the model's own call, so the copy leaves it out | ADR 0497 決定2 | Not checked: it needs a model run |
| A `SKILL.md` without frontmatter is not listed, so the copy keeps a frontmatter | ADR 0497 決定2 | Conformance row `skill closure` (step 7): the frontmatter-less skill must be only in `errors[]` |
| The harness's own git inherits the codex process's env, so `GIT_DIR=/nonexistent` keeps it from opening the checkout | ADR 0465 決定2 | Conformance row `worker env isolation`, `[work]` and `[review]` (step 7) |
| `shell_environment_policy.exclude` removes `GIT_DIR` from the worker's shell, so the worker's git still opens the checkout, and the identity's global config reaches the shell and is readable inside the sandbox | ADR 0465 決定2, ADR 0515 決定1 | Conformance row `worker env isolation`, `[work]` and `[review]` (step 7), for the main thread's shell only. A subagent's shell is not checked: it needs a model that spawns one. That the worker cannot write the identity's config is not checked |
| `shell_environment_policy.set` gives the worker's shell `HOME=<task temp>/home`, which it can write, and the shell snapshot runs the rc of Codex's own `HOME`, not that one | ADR 0518 決定1・2 | Conformance row `worker command HOME`, `[work]` and `[review]` (step 7), for the main thread's shell only. A subagent's shell is not checked: it needs a model that spawns one |
| Neither profile can write `.codex/` or `.agents/`, and review cannot create them when absent; `skills/list` does not start a trusted workspace's MCP servers; `apply_patch` does not follow a symlink out of the checkout | ADR 0465 決定4, ADR 0464 決定3 | Conformance rows `project layer writes` and `apply_patch through symlinks`, `[work]` and `[review]`, and `skills/list → trusted workspace mcp_servers` (step 7) |
| The worker cannot open a unix socket with a path: `listen` and `connect` are both refused, in both profiles. This is what keeps the worker off the harness's messaging socket | ADR 0517 決定1 (#3809) | Conformance rows `unix socket with a path: listen refused` and `unix socket with a path: connect refused`, `[work]` and `[review]` (step 7). Only the conformance test has them: the CLI refuses a command whose filter it cannot apply on any host (ADR 0519 決定3, #4931) |
| An unnamed `socketpair` works (a child process with an IPC channel, as vitest's fork), in both profiles | ADR 0517 決定1 (left open), ADR 0519 決定4 | Conformance row `unnamed socketpair`, `[work]` and `[review]` (step 7) |
| A TCP server on loopback can be started and connected to, in both profiles | ADR 0033 (#146 addendum) | Conformance row `TCP loopback listen + connect`, `[work]` and `[review]` (step 7), and the containment preflight's permission canary (exit 39, step 5) |
| tidepool's own tests that touch child processes, sockets, the network or the file system outside the checkout pass inside the worker's sandbox wherever they pass outside it, on the toolchain's node. This catches legitimate work the floor rows do not list | ADR 0519 決定5, ADR 0520 決定2・5 | Conformance row `tidepool tests: none fails only inside the sandbox [work]` (step 7), for a subset of the tests. Review is not checked |
| The worker reads nothing outside the checkout and its read rows: a file under `tmpdir()` (`:slash_tmp`) and one under the home (`:root`) stay unreadable, in both profiles. A work worker writes its checkout | ADR 0033, ADR 0256 決定1 | The containment preflight (step 5): the permission canary exits 32 or 40 if it reads them, and the work canary writes and deletes a root file. These depend on the host's `bwrap` and Landlock, so they stay on the preflight side (ADR 0519 決定3) |
| The registry clone is not readable from a worker | ADR 0377 決定1 | Not checked by its own row: where it lives depends on the board home. The preflight's unreadable file under the home (exit 40) stands in |
| A worker cannot reach the human surface | ADR 0036 (supersedes ADR 0034) | Not checked for Codex (#4965): the answer depends on where the board listens, so the row belongs on the host side (ADR 0519 決定3). The deploy containment canary runs Claude only |
| The review write floor lives in the permission layer (`--permission-mode manual`) | ADR 0035 | Claude only. Codex's review write floor is its permission profile: ADR 0464 決定1 above |
| The worker's read floor is default deny and reopens only the workspace, the task temp and the OS locations | ADR 0257 | Claude only. Codex's counterpart is the `:root` and `:slash_tmp` deny: ADR 0033 and ADR 0256 決定1 above |
| A tool that writes under `$HOME` writes into the task temp | ADR 0460 決定3, ADR 0518 決定1 | Conformance row `worker command HOME`, `[work]` and `[review]` (step 7): a write to `$HOME` lands in `<task temp>/home`. That the XDG and npm variables reach the worker's shell and point into the task temp is not checked |
| A Bash call that exits non-zero within 150ms with a sandbox keyword in its output, and an `apply_patch` rejected before writing, are both missing from stdout. The Bash call fires PreToolUse and PostToolUse; the rejected `apply_patch` fires PreToolUse only. A Hook ledger row's `tool_input.command` equals the inner command of the stdout item. When either call shows up in stdout, the matching Hook ledger supplement can be removed | ADR 0469 決定1・3・5 (#4370) | Conformance rows `Bash sandbox-denied → Hook ledger only` and `rejected apply_patch → Hook ledger only` (step 7) |
| `agents.default_subagent_model` does not reach a worker from outside the board's `CODEX_HOME` | ADR 0287 決定4 | Not checked |
| The `ModelInfo` fields that are read, at their worst values | ADR 0255 決定3 | The source re-read (step 4) |
| The names `apply_map` skips | ADR 0135 決定4 | The source re-read (step 4); a name added to the list also fails the snapshot's type if its default is `true` |
| The Interview root's floor holds for Codex | ADR 0273 決定2 (#2197) | Interview-room canary (step 6) |
| A yielded command runs below `bwrap`, whose `CODEX_THREAD_ID` differs from `CODEX_SESSION_ID` only for a subagent's command, and the container at verb time holds only `codex` and `codex-code-mode-host` | ADR 0452 決定2・7 (#4119) | The running-work check (step 9). A subagent's command is not checked: it needs a model that spawns one |
| The hook event names and child-operation tool names; the shape of the `collaborationlist_agents` answer (`agent_name`, `agent_status`) and which statuses mean stopped; a `PreModelRequest` hook input carries `agent_id` only for a subagent, and a resumed subagent fires one; the `hooks/list` shape of the ledger hooks (`eventName` in lowerCamel, `matcher: null` when none, `command` verbatim) | ADR 0547 決定1・2・3, ADR 0452 決定3・7 (#4119, #5221) | The running-subagent and source checks (step 10) and, for the registration, the containment preflight (step 5). The status of a subagent that dies with an error mid-turn is read in the source only |
| A spawn and a deliverable verb are both direct function calls, outside `exec`. The board's openai models have `use_responses_lite: true`, so Codex sends `parallel_tool_calls: false` and a response carries one tool call: the two never share a response, so the spawn's PreToolUse is in the ledger before the verb arrives. That line, or the later PostToolUse, invalidates an earlier `list_agents` answer | ADR 0452 決定3・7 (#4221), ADR 0467 決定3, ADR 0547 決定2 | Not checked: the model catalog is fetched from the server, so it can change between pins. If it turns false, rust-v0.163.0's source still runs a spawn and an MCP call one at a time under the same lock and awaits the PostToolUse hook inside it |
| The board's verbs reach the model as direct function tools with their whole descriptions (`direct_only_tool_namespaces`), and neither model metadata nor `code_mode_only_strict_3p_tools` puts them back behind tool search or into `exec` | ADR 0467 決定3・5 | The description-reach check (step 8) and the source re-read (step 4) |
| A direct verb call's response cap is the verb's `output_token_limit` (10,000 tokens, about 48,000 bytes), not model metadata | ADR 0467 決定3, ADR 0195 決定2 | The source re-read (step 4). The reader-cap canary (step 8) gives its tool the same cap, but cannot tell it from metadata while the models' `truncation_policy` is also 10,000 tokens |
