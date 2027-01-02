import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";


import { diffTreeEntries, exactRefSha, git, type TreeDeltaEntry } from "./git.js";
import { instructionFileEditDeny } from "./instruction-files.js";
import { boardNodeCommand } from "./shell-command.js";
import { carriesReadOnly, type Task } from "./tasks.js";
import { tryRead } from "./unattended-failure.js";
import type { WebTools } from "./web-tools.js";


type PreToolUseHook = { matcher: string; hooks: [{ type: "command"; command: string }] };

/** The CLI's own settings shape for a worker session (vendor shape, hence
 *  confined to this adapter-side module — ADR 0005). Key names and their
 *  semantics were read off the installed CLI (2.1.220) and confirmed by running
 *  it, not from memory.
 *
 *  Not `SandboxSettings`: ADR 0037 and ADR 0156 added members that live
 *  *outside* the `sandbox` block, because the escapes they close are outside the
 *  sandbox too — a hook, auto-memory and the Write/Edit tools run in the harness,
 *  not in the confined Bash. The artifact the board
 *  writes is still called the sandbox settings file (`<task>.sandbox.json`), so
 *  `buildSandboxSettings` keeps its name — ADRs 0033/0035/0037 and several
 *  issues cite it, and a rename would quietly break those references. */
export interface WorkerSessionSettings {
  /** issue #378 (ADR 0010 addendum): the board's own PreToolUse hook, the one
   *  mechanical seam that can tell a subagent's tool call from the parent's —
   *  hook input carries `agent_id` only for subagent calls (measured, 2.1.235).
   *  Subagents inherit the parent's MCP tools wholesale, so without this a
   *  built-in Explore could write the decision log the parent never reads.
   *
   *  This key *replaces* ADR 0037's `disableAllHooks: true`: the two are
   *  mutually exclusive (measured — the blanket kills same-tier flag hooks
   *  too, and the managed tier, the one source that survives it, is a
   *  root-owned host-wide file with its override env var inert on 2.1.235).
   *  What the blanket covered is re-covered without it: the recorded project
   *  settings are kept out of the worker's physical checkout (`recordedSettingsDisposition`,
   *  ADR 0360 決定1). An unhideable `.claude` stops the (claude-code, workspace)
   *  pair when it comes from the protected branch and fails the task when it
   *  appears only on the task branch or in an Interview room (ADR 0360 決定3).
   *  The mid-session hot-load path was already independently closed by ADR
   *  0037's two write denials (`settingsDenyWrite` + `SETTINGS_TOOL_DENY`,
   *  both measured and re-measured by the deploy canary). The workspace's
   *  skills and CLAUDE.md are untouched, as before (ADR 0025). */
  hooks: {
    /** The board-verb deny always comes first; `webFetchDomainDeny` follows when the session's WebFetch is held to listed domains. */
    PreToolUse: [PreToolUseHook, ...PreToolUseHook[]];
    /** ADR 0452 決定3: see `subagentLedgerHook`. No `matcher` — the shape measured firing under the board's spawn (#4119). */
    SubagentStart: [{ hooks: [{ type: "command"; command: string }] }];
    SubagentStop: [{ hooks: [{ type: "command"; command: string }] }];
  };
  /** ADR 0037's second layer, and the one the sandbox cannot provide: the
   *  sandbox confines Bash alone, so the Write/Edit tools reach
   *  `.claude/settings.json` straight through `filesystem.denyWrite`
   *  (measured — it was written). See `SETTINGS_TOOL_DENY`. */
  permissions: { deny: string[]; allow?: string[] };
  /** ADR 0156: see `AUTO_MEMORY_CLOSED`. */
  autoMemoryEnabled: false;
  autoMemoryDirectory: string;
  /** ADR 0303 決定2: see `LANGUAGE_AND_OUTPUT_STYLE_PINNED`. */
  language: "english";
  outputStyle: "default";
  /** ADR 0501 決定1: the skills this spawn closes. Per name, this flag-tier file wins over the checkout's settings (2.1.337, #4597 R8, the
   *  measurement ADR 0501 rests on; the skill-floor canary's override-precedence row re-checks it). */
  skillOverrides?: Record<string, "off">;
  sandbox: {
    enabled: true;
    /** ADR 0033: the vendor's fail-open hatch — a command that fails inside the
     *  sandbox is otherwise re-run bare. Closing it is what makes the OS wall
     *  the floor rather than a suggestion. */
    allowUnsandboxedCommands: false;
    /** The *other* fail-open hatch, and a different code path from the one
     *  above: `allowUnsandboxedCommands` governs re-running a command that
     *  failed inside the sandbox, this governs a sandbox that never started at
     *  all. The vendor default is false — "a warning is shown and commands run
     *  unsandboxed", which is precisely the state ADR 0033 refuses
     *  (「サンドボックスされているつもりで裸」は機構不在より悪い). With it true
     *  a missing dependency (bwrap / socat) makes the session exit at startup —
     *  exit 1, no init line, the reason on stderr — which the board reads as an
     *  unreported exit (ADR 0145), not as `spawn_failed`. It does not cover the
     *  network bridge: the sandbox initialises lazily at the first Bash call, so
     *  a socat bridge that fails to start leaves the session running (exit 0)
     *  with every Bash call refused as "Sandbox is required but failed to
     *  initialize" (measured on 2.1.286, #2703). */
    failIfUnavailable: true;
    /** ADR 0035: with `autoAllowBashIfSandboxed: true` the CLI treats a sandboxed Bash command as
     *  pre-approved — the OS is the guard,
     *  so the permission layer steps aside. For a work session that is exactly
     *  right: its Bash is meant to be bound by the OS and nothing else. But
     *  review's write floor *is* the permission layer
     *  (`--permission-mode manual`), and the sandbox's own write allowance
     *  covers the whole workspace. Left true, turning review to
     *  `manual` would buy nothing: measured on both macOS 2.1.220 and the Pi's
     *  2.1.207, `echo x > f` succeeds with the sandbox on and is refused with
     *  this false. False on review only — a work session must be able to
     *  write, and it now runs `acceptEdits` (ADR 0038), where a Bash redirect is
     *  not an "edit": setting this false would push every such write into an
     *  approval request nobody is there to give. Note the mode ADR 0038 chose is
     *  what closes the *tool* layer above; this key governs only whether Bash
     *  reaches that layer at all. Work writes `true` rather than leaving the key
     *  unset: from 2.1.335 an unset key follows a server flag, which was off
     *  for this board's account — `bash p.sh`, `node p.js`, `npm test` and `make`
     *  were refused as "This command requires approval" (#4036). */
    autoAllowBashIfSandboxed: boolean;
    filesystem: {
      denyRead: string[];
      allowRead: string[];
      allowWrite: string[];
      /** ADR 0037. **File-level entries only** — see `settingsDenyWrite`. */
      denyWrite: string[];
    };
    /** ADR 0033's #146 addendum. The vendor's network defaults refuse a
     *  *listen* on loopback — ADR 0033's original 「ネットワークは現状のまま開放」
     *  was measured false for bind (macOS 2.1.220). Without this key
     *  `app.listen(0, "127.0.0.1")` is refused and `listener.address()` returns
     *  null: 93 of tidepool's own test files — every one that boots the server
     *  in-process — died that way under the review profile, and the same
     *  signature reproduced under work, so it is a worker-wide fact and not a
     *  review-specific one. Both profiles therefore carry it, which is also
     *  what ADR 0034 already holds: a worker standing up its own loopback
     *  server and calling it is legitimate work (npm test / webui-e2e).
     *  This key is an allowance to *bind*, not an allowance to reach a
     *  destination — whether a worker's Bash can reach the human-facing `/api`
     *  is untouched here and stays #140 / ADR 0034's question. */
    network: {
      allowLocalBinding: true;
      strictAllowlist: true;
      allowedDomains?: string[];
      /** tidepool puts nothing here: the network floor is the CLI proxy's
       *  default deny, and a tailnet name is an ordinary allowlist value
       *  (ADR 0139). */
      deniedDomains: string[];
    };
  };
}

/** ADR 0257 決定1: the OS and toolchain locations re-opened under `denyRead: ["/"]`
 *  (Linux only — darwin runs no worker, ADR 0100 決定6). Deliberately *not* here:
 *  where data can live (`/home` `/root` `/Users` `/mnt` `/media` `/srv` `/opt`
 *  `/var` `/tmp` `/run` `/snap` `/sys` `/boot`) — a mount added to the host later
 *  must arrive closed. `/lib64` rides only when the caller saw it exist. */
const OS_READ = ["/usr", "/bin", "/lib", "/sbin", "/etc", "/proc", "/dev"];

/** ADR 0069: files created in the workspace while sandbox-runtime#139 shadows
 *  protected home paths:
 *  https://github.com/anthropic-experimental/sandbox-runtime/issues/139
 *  Only an empty, untracked file at one of these exact paths (or a settings
 *  path, `SANDBOX_STUB_PATHS`) may be discarded by the slot-release tree rule. */
const SANDBOX_SHADOW_PATHS = [
  ".bash_profile",
  ".bashrc",
  ".gitconfig",
  ".profile",
  ".zprofile",
  ".zshrc",
  ".ripgreprc",
  ".gitmodules",
  ".idea",
  ".mcp.json",
  ".vscode",
  ".claude/agents",
  ".claude/commands",
  ".claude/hooks",
  ".claude/launch.json",
  ".claude/loop.md",
  ".claude/output-styles",
  ".claude/routines",
  ".claude/scheduled_tasks.json",
  ".claude/workflows",
] as const;

/** The workspace-side settings files the CLI merges into a session's settings.
 *  Both live inside the checkout, so a `work` session can write them — which is
 *  what ADR 0037 closes and what `recordedSettingsDisposition` keeps away from the CLI behind it. One
 *  list, because the two are the same fact about the CLI's merge order. */
const PROJECT_SETTINGS_FILES = ["settings.json", "settings.local.json"];

/** The workspace's settings paths the board hides from a Claude worker. */
export const PROJECT_SETTINGS_PATHS = PROJECT_SETTINGS_FILES.map((name) => `.claude/${name}`);

/** ADR 0069 の既知パス: sandbox が workspace に stub を置く path の全部 —— runtime#139 の shadow と、`settingsDenyWrite` が tip に
 *  settings があっても無くても bind する2 path(ADR 0360 Status 追記、#3111)。 */
export const SANDBOX_STUB_PATHS = [...SANDBOX_SHADOW_PATHS, ...PROJECT_SETTINGS_PATHS];

/** そのうち、道具が dir として使うもの。前もって置くときは空の dir にする —— ファイルで塞ぐと、worker がその下にファイルを作れない。 */
export const SANDBOX_STUB_DIRS: ReadonlySet<string> = new Set<(typeof SANDBOX_SHADOW_PATHS)[number]>([
  ".idea", ".vscode", ".claude/agents", ".claude/commands", ".claude/hooks", ".claude/output-styles", ".claude/routines", ".claude/workflows",
]);

/** ADR 0293 追記: the Git config that keeps a sparse S bit when a file sits at a path outside the patterns. */
export const EXPECT_FILES_OUTSIDE_OF_PATTERNS = { key: "sparse.expectFilesOutsideOfPatterns", value: "true" } as const;

/** ADR 0037's OS-layer half: the sandbox confines Bash, so this is what stops a
 *  `work` session redirecting into its own settings and re-defining the floor
 *  for the *next* Bash call (project settings hot-reload mid-session — the
 *  escalation `recordedSettingsDisposition`, a spawn-time check, cannot reach).
 *
 *  **File-level entries, never the `.claude` directory.** Measured on the
 *  production Pi (2.1.207): `denyWrite: [<ws>/.claude]` leaves bwrap unable to
 *  create its own mount points underneath (`bwrap: Can't create file at
 *  .../.claude/commands: Read-only file system`) and the sandbox never starts —
 *  the same backend constraint that ruled out `denyWrite: [workspace]` for
 *  review's write floor above. Naming the two files instead starts cleanly on
 *  both backends and still closes the `rm -rf .claude` → symlink escape: bwrap
 *  binds a stub over each denied path, which makes the parent undeletable
 *  whether or not the file exists, and Seatbelt refuses an `rm -rf` of a parent
 *  containing a protected file. */
function settingsDenyWrite(workspacePath: string): string[] {
  return PROJECT_SETTINGS_PATHS.map((path) => `${workspacePath}/${path}`);
}

/** ADR 0037's tool-layer half. `settingsDenyWrite` above only reaches Bash — the
 *  sandbox governs nothing else — and a `work` session's Write tool went
 *  straight through it to `.claude/settings.json` (measured, 2.1.220). This is
 *  the deterministic refusal for that path; `auto`'s classifier is a model
 *  judgment and was talked past by an ordinary-sounding request.
 *
 *  **Workspace-relative on purpose**, unlike the absolute paths above: deny is
 *  matched against the tool call's literal `file_path` argument, so a worker
 *  that symlinks `.claude` away still submits `.claude/settings.json` and is
 *  still refused. Same reason the list is one code constant for every workspace.
 *
 *  **One spelling, `Edit(path)`, and it is not a choice.** There is no
 *  per-tool enumeration to be exhaustive about: `Edit(path)` is the sole entry
 *  point to the CLI's file-permission check and covers every file-editing tool,
 *  `Write(path)` is never consulted, and `MultiEdit` is not a tool at all. 2.1.220
 *  says both by name at startup ("is not matched by file permission checks —
 *  only Edit(path) rules are", "matches no known tool"). Measured 2026-08-03
 *  with an identical neutral payload: `Edit`-only refused the **Write** tool
 *  deterministically (`File is in a directory that is denied by your permission
 *  settings.`, new file not created); `Write`+`MultiEdit` with no `Edit` left
 *  the deny layer silent and only the `auto` classifier objected — a model
 *  judgment, which ADR 0033 refuses to call a floor; an empty deny wrote both
 *  files. Adding the inert spellings back would buy nothing and print six
 *  warnings into every worker session's log, four of which instruct the reader
 *  to undo them.
 *
 *  Because that coverage is the vendor's claim rather than a rule tidepool can
 *  enumerate, and the CLI warns about a rule that matches nothing but never
 *  about coverage that has quietly narrowed, `hook-canary.sh` re-measures the
 *  refusal on every deploy. That canary is this constant's real guard.
 *
 *  What keeps the list short in the first place is that a worker cannot write
 *  these files at all, which shuts the whole family of harness-side keys
 *  (`hooks`, `env`, `apiKeyHelper`, `statusLine`, …) at the root rather than one
 *  key at a time — **for the workspace's own two files, which is the whole of
 *  what this closes.** The entries name paths, so the *user* tier
 *  (`~/.claude/settings.json`) is untouched and out of ADR 0037's scope; that
 *  belongs to #151, where the `work` profile's tool layer has no sandbox floor
 *  at all. Anyone reaching for it would take the shorter road anyway — under
 *  #151 the Read tool reaches `~/.claude/.credentials.json` directly, without
 *  widening any floor first. */
const SETTINGS_TOOL_DENY = PROJECT_SETTINGS_FILES.map((name) => `Edit(.claude/${name})`);

/** ADR 0156: where the CLI's built-in auto-memory write allowance is pinned — a
 *  board-owned path that stays empty, written by neither the board nor any
 *  worker. Absolute, like the board's other paths (the human-surface token
 *  file inside the board home, ADR 0436). The deny rule below and the probe's inline
 *  `--settings` are both derived from this one value, so they cannot drift. */
const CLAUDE_AUTO_MEMORY_DIR = join(homedir(), ".tidepool", "claude-auto-memory");

/** ADR 0156 決定2/3: the keys that close the host's auto-memory, shared by the
 *  worker settings and the containment probe (claude-worker.ts). `--setting-sources
 *  project` does not keep `MEMORY.md` out of the session; `autoMemoryEnabled:
 *  false` does (read). The memory directory keeps a built-in write allowance even
 *  then — past review's `manual` floor — and a workspace's own
 *  `autoMemoryDirectory` could move it anywhere under home, so the directory is
 *  pinned here (the flag tier beats the project tier, measured on 2.1.283) and denied
 *  by `AUTO_MEMORY_TOOL_DENY` (write). */
export const AUTO_MEMORY_CLOSED = {
  autoMemoryEnabled: false,
  autoMemoryDirectory: CLAUDE_AUTO_MEMORY_DIR,
} as const;

/** ADR 0303 決定2: the keys that would otherwise let the repo's (or host's) settings move the
 *  language and style a worker writes its records in, shared by the worker settings and the
 *  containment probe like `AUTO_MEMORY_CLOSED`. Each is a single value the flag tier replaces
 *  outright (measured, #2454). A tracked file that carries them is hidden, not refused (ADR 0346 決定4). */
export const LANGUAGE_AND_OUTPUT_STYLE_PINNED = {
  language: "english",
  outputStyle: "default",
} as const;

/** The write half of ADR 0156. `Edit(...)` for the same reason as
 *  `SETTINGS_TOOL_DENY`. An absolute path must be spelled `//path` — a single
 *  leading `/` is read relative to the settings file and is silently inert
 *  (measured, 2.1.283) — and `CLAUDE_AUTO_MEMORY_DIR` already starts with `/`,
 *  hence one extra slash. Re-measured on every deploy by `hook-canary.sh`. */
const AUTO_MEMORY_TOOL_DENY = `Edit(/${CLAUDE_AUTO_MEMORY_DIR}/**)`;

/** issue #378 (ADR 0010 addendum): board verbs are main-thread only. The CLI
 *  hands every MCP tool of the parent to its subagents wholesale (measured:
 *  a general-purpose subagent called an MCP verb over the parent's shared
 *  connection), and neither `--agents` (a merge, not a closed roster —
 *  un-shadowed built-ins keep everything) nor any per-source flag can stop
 *  it. The PreToolUse hook is the one seam that sees who is calling: its
 *  input carries `agent_id` only for subagent calls (measured 2.1.235 —
 *  absent on the parent's own calls).
 *
 *  The command is deliberately self-contained (`-e`): no script file to
 *  deploy, and the floor stays in code (ADR 0013). It names the board's node
 *  by absolute path and never falls back to PATH, whose `node` is the
 *  toolchain's (ADR 0520 決定2). A hook that cannot start may let the call
 *  through — unmeasured.
 *
 *  Two guards inside:
 *  - unparseable hook input denies (we could not establish "parent thread";
 *    the matcher has already scoped the blast radius to board verbs). Honest
 *    scope note: this only catches a vendor change that breaks the JSON —
 *    input that still parses but carries no `agent_id` is waved through,
 *    because that is exactly what the parent's own calls look like. A
 *    *renamed* `agent_id` therefore fails open, silently; the deploy canary's
 *    live row (hook-canary.sh, re-run on every CLI update) is the guard for
 *    that, and this floor does not stand without it;
 *  - the tool-name prefix is re-checked in the script, so if the vendor's
 *    matcher semantics ever broaden, subagents' non-board tools (Read, Grep,
 *    …) are still never denied — restricting those is out of scope for the
 *    board (issue #378 のやらないこと).
 *
 *  The deny reason is worker-facing text, hence English — and its "main-thread
 *  only" phrasing is load-bearing twice over: boardDoctrine (board-prose.ts)
 *  tells workers how to recover from this exact denial, and the deploy canary
 *  greps for the phrase (BOARD_HOOK_WORDING). Reword all three together. */
const subagentBoardVerbDeny = (): PreToolUseHook => ({
  matcher: "mcp__tidepool__.*",
  hooks: [
    {
      type: "command",
      command: boardNodeCommand(
        "-e",
        `let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{` +
        `let deny=true;` +
        `try{const i=JSON.parse(d);deny=i.agent_id!==undefined&&String(i.tool_name).startsWith("mcp__tidepool__")}catch{}` +
        `if(deny)console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",` +
        `permissionDecision:"deny",` +
        `permissionDecisionReason:"Board verbs are main-thread only; make this call from the parent thread, not a subagent."}}))})`,
      ),
    },
  ],
});

/** The worker-facing reason `webFetchDomainDeny` answers with. The conformance test reads it back from the real CLI's stream. */
export const webFetchDenialReason = (domains: readonly string[]) =>
  `In this session the web fetch tool opens only pages on these domains: ${domains.join(", ")}. This URL is not on any of them, and a retry does not change that.`;

/** ADR 0559 決定3・5: refuse a fetch outside the domains the workspace accepted, and say which those are. `--allowedTools` is held to the same
 *  domains, but the CLI lets some sites (`docs.python.org` among them, measured in #5837) through with no permission, so only this stops those.
 *  A subagent's call carries the same `tool_input`, and its reason reaches the subagent (measured, #5837).
 *
 *  Only a host read off the parsed URL counts, so userinfo and lookalike suffixes do not pass; whatever cannot be read as a listed host is denied.
 *  `*.example.com` leaves `example.com` itself out, as the sandbox does for Bash. `domains` is lower case (`webToolsOf`), like a parsed host.
 *  Self-contained like `subagentBoardVerbDeny`. The tool name is not re-checked: a matcher that came to cover more tools would deny them, not open this. */
const webFetchDomainDeny = (domains: readonly string[]): PreToolUseHook => ({
  matcher: "WebFetch",
  hooks: [
    {
      type: "command",
      command: boardNodeCommand(
        "-e",
        `let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{` +
        `let listed=false;` +
        `try{const h=new URL(JSON.parse(d).tool_input.url).hostname;` +
        `listed=${JSON.stringify(domains)}.some(e=>e.startsWith("*.")?h.endsWith(e.slice(1)):h===e)}catch{}` +
        `if(!listed)console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",` +
        `permissionDecision:"deny",` +
        `permissionDecisionReason:${JSON.stringify(webFetchDenialReason(domains))}}}))})`,
      ),
    },
  ],
});

/** ADR 0452 決定3・5: append the hook input as one line to the session's ledger, which the running-subagent gate counts
 *  (`claudeSubagents`). The hook runs as a child of `claude`, outside the worker's sandbox (measured #4119), so it reaches a
 *  ledger the sandbox cannot write. Unparseable input is written as a JSON string, so the count closes instead of skipping it.
 *  Self-contained like `subagentBoardVerbDeny`. A SubagentStart hook cannot refuse the spawn, so a failed write is an
 *  uncounted child; the deploy canary is what sees the hooks stop firing. A ledger that reached `limit` bytes takes no more
 *  lines: the board observes the same size, marks the ledger as cut and reclaims the session (ADR 0477 決定3). */
function subagentLedgerHook(ledger: string, limit: number | undefined): WorkerSessionSettings["hooks"]["SubagentStart"][0] {
  const script =
    `let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{` +
    `let l;try{l=JSON.stringify(JSON.parse(d))}catch{l=JSON.stringify(d)}` +
    `const f=require("fs"),[,p,m]=process.argv;` +
    `if(!(f.statSync(p,{throwIfNoEntry:false})?.size>=m))f.appendFileSync(p,l+"\\n")})`;
  return { hooks: [{ type: "command", command: boardNodeCommand("-e", script, ledger, ...(limit === undefined ? [] : [String(limit)])) }] };
}

export interface WorkerSessionSettingsInput {
  /** ADR 0013: read-only is a property of the `review` task type, not of the
   *  agent executing it — so the write half is keyed on this alone. */
  taskType: Task["type"];
  workspacePath: string;
  /** ADR 0072: workspace-scoped egress. Absent keeps the allowlist empty. */
  allowedDomains?: string[];
  /** ADR 0559 決定3: the scope of WebFetch, listed domains or any site (`WebTools.fetch`). Absent when the session has no WebFetch. */
  fetchScope?: WebTools["fetch"];
  /** ADR 0257 決定2: this session's own temp directory, readable and writable on
   *  both profiles. The CLI process's `TMPDIR` must point here too, or its proxy
   *  socket stays under the closed `/tmp` and allowed domains go unreachable. */
  taskTemp: string;
  /** ADR 0354 決定1: this session's board-owned `CLAUDE_CONFIG_DIR`, realpath'd like `taskTemp`. Required — a
   *  settings file without its deny would leave the worker able to write trust for its cwd mid-session. */
  configDir: string;
  /** ADR 0448 決定7: this session's unlock plugin dir, outside every `allowWrite` entry. Absent when the spawn delivers no copy. */
  pluginDir?: string;
  /** ADR 0515 決定1: the dir of this session's agent git identity file, outside every `allowWrite` entry. Absent for a probe, which carries none. */
  gitConfigDir?: string;
  /** ADR 0452 決定3・5: this session's subagent ledger (`claudeLedgerPath`), outside every `allowWrite` entry. Required — a
   *  settings file without the ledger hooks would leave the running-subagent gate counting nothing. */
  subagentLedger: string;
  /** ADR 0477 決定3: the size in bytes at which the hooks stop writing `subagentLedger`. Absent → never; only a probe or a
   *  script, whose ledger no board session reads, leaves it out. */
  subagentLedgerLimit?: number;
  /** Whether `/lib64` exists on this host — checked by the caller so this stays pure. */
  lib64: boolean;
  /** ADR 0273 決定2: checkouts outside the cwd opened for reading only — an
   *  Interview root's real environment and the rooms it opens. Absent opens none. */
  readPaths?: string[];
  /** ADR 0448 決定2: 指示の file の集合への Edit の deny と、その workspace の `instruction_paths`。Absent → 掛けない(指示の保守役と、
   *  面接室の木 —— ADR 0448 決定8)。 */
  instructionFiles?: { declared: readonly string[] };
  /** ADR 0501 決定1: the skills and commands this spawn closes, spelled as the enumeration lists them (`grp:inner` included). */
  skillOff?: readonly string[];
}

/** The read and write range of a session's floor (ADR 0033 / ADR 0257). The worker's own sandbox and the board sandbox
 *  (ADR 0556 決定2) both take it from here, each with its own `temp`. The comments on `buildSandboxSettings` say why each row has its shape. */
export function floorRange(input: { taskType: Task["type"]; workspacePath: string; temp: string; lib64: boolean; readPaths: readonly string[] }) {
  const { taskType, workspacePath, temp, lib64, readPaths } = input;
  return {
    denyRead: ["/"],
    // ADR 0033 Status addendum (#3211): no host git config location is re-opened. The re-allow existed because git
    // died with `fatal` without `~/.gitconfig`; ADR 0358 決定2's `GIT_CONFIG_GLOBAL=/dev/null` removed that, and
    // git-credential-store also reads `~/.config/git/credentials`, so "config, never credentials" never held per directory.
    allowRead: [workspacePath, temp, ...OS_READ, ...(lib64 ? ["/lib64"] : []), ...readPaths],
    allowWrite: carriesReadOnly(taskType) ? [temp] : [workspacePath, temp],
    // ADR 0037: on both profiles, and file-level for a reason — see
    // settingsDenyWrite. review's permission layer refuses these writes
    // anyway, but the floor does not ask which profile is running (ADR 0013).
    denyWrite: settingsDenyWrite(workspacePath),
  };
}

/** The board sandbox's range (ADR 0556 決定2). sandbox-runtime denies fewer of the stub paths by itself than the CLI's own sandbox does, so the
 *  board names them all. Without a `workspacePath` the checkout is out of range, and `temp` is all there is beside the OS and `readPaths`. */
export const boardSandboxRange = ({ workspacePath, ...input }: Omit<Parameters<typeof floorRange>[0], "workspacePath"> & { workspacePath?: string }) => ({
  ...floorRange({ ...input, workspacePath: workspacePath ?? input.temp }),
  denyWrite: workspacePath === undefined ? [] : SANDBOX_STUB_PATHS.map((path) => join(workspacePath, path)),
});

/** ADR 0033's two profiles as one code constant (ADR 0013: the floor lives in
 *  code, never in registry data).
 *
 *  **The read half is the floor this change actually delivers**, for both
 *  profiles: `allowRead` takes precedence over `denyRead` (confirmed by running
 *  the CLI), so "deny everything, re-allow the workspace, the task temp and the
 *  OS" expresses it directly and a workspace-external read becomes an OS
 *  refusal — ADR 0033 line 11's whole point, made default-deny by ADR 0257.
 *
 *  **The write half deliberately does not use `denyWrite` to build a floor —
 *  only to punch two holes in one.** ADR 0037 added `denyWrite` for the two
 *  settings files (`settingsDenyWrite`); everything below is about the shape
 *  that was rejected, `denyWrite` covering the *workspace*, and it stays
 *  rejected. Both facts come from the same backend constraint, which is why
 *  ADR 0037's entries have to be file-level: name the `.claude` directory and
 *  bwrap fails to start for exactly the reason in point 2. Two measurements,
 *  in order:
 *
 *  1. `allowWrite` does *not* take precedence over `denyWrite` (macOS 2.1.220),
 *     so the natural "deny `~/`, re-allow the workspace" shape leaves the
 *     workspace unwritable. It isn't needed anyway — the sandbox's own default
 *     already confines writes to the session cwd and the paths `allowWrite`
 *     names (the task temp since ADR 0257), refusing the rest of `/tmp` and the
 *     home tree without tidepool naming anything.
 *  2. `denyWrite: [workspace]` — the shape that *would* have made a review
 *     session read-only at the OS layer — cannot work on the Linux (bwrap)
 *     backend at all (confirmed on the production Pi, 2.1.207). bwrap has to
 *     create mount points inside the project for the CLI's own project-relative
 *     protected paths (`.gitconfig`, `.git/config.lock`, …), which a read-only
 *     workspace makes impossible: the sandbox never starts and *every* command
 *     in the session dies with `bwrap: Can't create file at
 *     <workspace>/.gitconfig: Read-only file system`. That is the backend's
 *     architecture, not a version bug.
 *
 *  So review's `allowWrite` names only its task temp (ADR 0257) and there is no
 *  workspace-wide `denyWrite`. A macOS-only `denyWrite` was rejected on ADR 0033
 *  line 22's dev/prod parity: production must never be the weaker side, and a
 *  rule that runs only on the dev machine is exactly that.
 *
 *  **Where review's write floor actually lives (ADR 0035 / issue #144), and how
 *  the layers divide.** Not four independent walls — the first one steps aside
 *  for the second unless told not to:
 *
 *  1. This sandbox — read visibility, network, and the write *radius* of
 *     whatever the permission layer does allow (an `npm test` may run arbitrary
 *     code; its writes still can't leave the workspace and the task temp).
 *  2. The permission layer (`--permission-mode manual`, claude-worker.ts) — the
 *     write floor proper: redirections, interpreters and wrappers, the shapes
 *     issue #59's enumeration could never reach. **Live only because
 *     `autoAllowBashIfSandboxed: false` above stops layer 1 from waving Bash
 *     past it.**
 *  3. `--disallowedTools` (ADR 0013 追記 / issue #59) — no longer "the floor by
 *     enumeration" (that failed); now the *ceiling* on what a registry's
 *     `review_allowed_commands` can open, since deny always beats allow.
 *  4. The slot release — records whatever residue remains as read-only
 *     residue and deletes the checkout, carrying none of it to the task
 *     branch (ADR 0463 決定1・2).
 *
 *  The CLI's own default project protections still refuse `.git/config`,
 *  `.git/hooks` and friends underneath all of it. */
export function buildSandboxSettings(input: WorkerSessionSettingsInput): WorkerSessionSettings {
  const { taskType, workspacePath, allowedDomains, fetchScope, taskTemp, configDir, pluginDir, gitConfigDir, subagentLedger, subagentLedgerLimit, lib64, readPaths = [], instructionFiles, skillOff = [] } = input;
  const readOnly = carriesReadOnly(taskType);
  return {
    // issue #378: the board-verb hook is not keyed on the profile — a subagent can smuggle a board
    // verb from either kind of worker — nor on data (ADR 0013). ADR 0452 決定1: nor is the ledger; every task type has a
    // deliverable verb, so both profiles write it. Only the WebFetch hook depends on data: the domains the workspace accepted (ADR 0559 決定3).
    hooks: {
      PreToolUse: [subagentBoardVerbDeny(), ...(fetchScope && fetchScope !== "any" ? [webFetchDomainDeny(fetchScope)] : [])],
      SubagentStart: [subagentLedgerHook(subagentLedger, subagentLedgerLimit)],
      SubagentStop: [subagentLedgerHook(subagentLedger, subagentLedgerLimit)],
    },
    // ADR 0037: the tool-layer half of the same ban, likewise on both profiles.
    // ADR 0156: auto-memory is closed on both profiles too.
    // ADR 0273 決定2: `acceptEdits` closes the in-process tools outside cwd, so the read-only paths also get a `Read` allow
    // (`//` = absolute). Never `additionalDirectories`: under `acceptEdits` it would let Edit / Write in as well
    permissions: {
      // ADR 0354 決定2: no subagent definitions added mid-session (the CLI's rescan is unmeasured), beside the settings
      // file deny. ADR 0354 決定1: the session's config dir. Both spelled like AUTO_MEMORY_TOOL_DENY (`//` = absolute, ADR 0156)
      deny: [
        ...SETTINGS_TOOL_DENY,
        `Edit(/${workspacePath}/.claude/agents/**)`,
        AUTO_MEMORY_TOOL_DENY,
        `Edit(/${configDir}/**)`,
        // ADR 0448 決定7: the unlocked copies are the board's, read-only to the worker like the config dir
        ...(pluginDir ? [`Edit(/${pluginDir}/**)`] : []),
        // ADR 0515 決定1: a writable identity would let the worker's commits stop counting as the agent's
        ...(gitConfigDir ? [`Edit(/${gitConfigDir}/**)`] : []),
        ...(instructionFiles ? instructionFileEditDeny(workspacePath, instructionFiles.declared) : []),
      ],
      ...(readPaths.length > 0 && { allow: readPaths.map((path) => `Read(/${path}/**)`) }),
    },
    ...AUTO_MEMORY_CLOSED,
    ...LANGUAGE_AND_OUTPUT_STYLE_PINNED,
    ...(skillOff.length > 0 && { skillOverrides: Object.fromEntries(skillOff.map((name) => [name, "off" as const])) }),
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      // ADR 0035: review's write floor is the permission layer, and the
      // sandbox would otherwise wave Bash past it entirely. Work says true outright (see the type)
      autoAllowBashIfSandboxed: !readOnly,
      filesystem: floorRange({ taskType, workspacePath, temp: taskTemp, lib64, readPaths }),
      // ADR 0033 追記 / issue #146: not keyed on the profile — a worker of
      // either type has to be able to run the suite it is judging.
      // ADR 0139: deniedDomains stays empty — the floor is the default deny.
      network: {
        allowLocalBinding: true,
        strictAllowlist: true,
        ...(allowedDomains !== undefined && { allowedDomains: [...allowedDomains] }),
        deniedDomains: [],
      },
    },
  };
}

/** The one process boundary the capability check runs at: how did this command
 *  end? Injected so the check's platform logic is tested without a real
 *  bwrap (same fake-injection posture as SpawnFn/PtyFn — ADR 0027). */
export type SandboxRunFn = (command: string, args: string[]) => Pick<SpawnSyncReturns<unknown>, "status" | "signal" | "error">;

/** `unobservable` は、検査が答えを出さずに終わった印(封じ込めの観測不能、ADR 0537 決定2)。`available: false` に足す印なので、読まない
 *  読み手も止める側に倒れる。 */
export type SandboxCapability = { available: true } | { available: false; reason: string; unobservable?: true };

/** macOS: the Seatbelt profile a no-op run needs. `(allow default)` grants
 *  everything — this asks "can a sandbox be entered at all", not "does this
 *  profile confine", which is the workers' own settings' job. */
const SEATBELT_PROBE = ["-p", "(version 1)(allow default)", "/usr/bin/true"];
/** Linux: a minimal bwrap that still exercises the parts that actually break —
 *  an unprivileged user namespace and a bind mount. bwrap being *installed* is
 *  not the question (ADR 0033 調査時の既知問題: AppArmor / userns 無効化で入って
 *  いても動かない), so the probe runs it. */
const BWRAP_PROBE = "--ro-bind / / --dev /dev -- /bin/true".split(" ");
/** Linux, rung 2: the same probe *nested* — the CLI's sandbox runs
 *  `bwrap … --unshare-pid --unshare-user --cap-drop ALL --proc /proc -- bash -c
 *  "<apply-seccomp> …"`, and apply-seccomp does `unshare(CLONE_NEWUSER)` then
 *  writes `/proc/self/setgroups` / `uid_map` before exec; `unshare -Ur`
 *  reproduces that write sequence. 実測 2026-08-25(Ubuntu 26.04 / bwrap
 *  0.11.1): `bwrap-userns-restrict` profile が載っていると rung 1 は 0 で通る
 *  のに(偽陽性)この段は `write failed /proc/self/uid_map` で落ちる。
 *  文字列で持つのは、テンプレート(lima/tidepool.yaml)の system provision と目で
 *  突き合わせられる形を保つため。 */
const BWRAP_NESTED_USERNS_PROBE =
  "--ro-bind / / --dev /dev --proc /proc --unshare-pid --unshare-user --cap-drop ALL --new-session --die-with-parent -- unshare -Ur /bin/true".split(
    " ",
  );
/** socat has no no-op subcommand; `-V` prints its version and exits 0. The
 *  sandbox's network proxy is spawned through it, so its absence is fatal. */
const SOCAT_PROBE = ["-V"];

/** 封じ込め能力(GLOSSARY.md)の**片方の半分**: is the harness sandbox actually
 *  usable on this host right now? もう半分(自分の人間面が無認証リクエストを
 *  拒むか — ADR 0036 / issue #154)は containment.ts が持ち、両者を束ねた1つの
 *  答えが pickup ゲートを引く。ここは fs 側だけを答える。
 *
 *  Never "is the dependency installed" — a bwrap blocked by
 *  AppArmor or a kernel with user namespaces disabled is installed and useless,
 *  and that is the failure this check exists for. An unsupported platform
 *  reports unavailable rather than being probed: "sandboxed as far as we know"
 *  is the one state ADR 0033 refuses. */
export function checkSandboxCapability(
  platform: NodeJS.Platform,
  run: SandboxRunFn = defaultRun,
): SandboxCapability {
  /** 1段を撃つ。0 で終われば undefined。timeout と signal での終了は答えが出ていないので観測不能(ADR 0537 決定2)。 */
  const failed = (command: string, args: string[], reason: string): SandboxCapability | undefined => {
    const { status, signal, error } = run(command, args);
    if (signal !== null || (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      return {
        available: false,
        unobservable: true,
        reason:
          `\`${[command, ...args].join(" ")}\` was ended before it answered (${error?.message ?? signal}) — ` +
          "whether a worker can be sandboxed on this host is unknown, and unknown is not safe",
      };
    }
    return error === undefined && status === 0 ? undefined : { available: false, reason };
  };
  if (platform === "darwin") {
    return (
      failed(
        "/usr/bin/sandbox-exec",
        SEATBELT_PROBE,
        "the macOS Seatbelt sandbox could not be entered: /usr/bin/sandbox-exec failed to run",
      ) ?? { available: true }
    );
  }
  if (platform === "linux") {
    return (
      failed(
        "bwrap",
        BWRAP_PROBE,
        "bubblewrap (bwrap) could not create a sandbox — install it (apt install bubblewrap), " +
          "or check that unprivileged user namespaces and AppArmor allow it on this host",
      ) ??
      failed(
        "bwrap",
        BWRAP_NESTED_USERNS_PROBE,
        "bwrap runs, but a user namespace nested inside it is capability-restricted — AppArmor " +
          "confines bwrap's children on this host (the Ubuntu >= 24.04 default), and the CLI's " +
          "sandbox needs that nested namespace. Turn off both the " +
          "kernel.apparmor_restrict_unprivileged_userns sysctl and the bwrap-userns-restrict " +
          "AppArmor profile — the two commands are the system provision in lima/tidepool.yaml",
      ) ??
      failed(
        "socat",
        SOCAT_PROBE,
        "socat is missing — the Linux sandbox's network proxy cannot start (apt install socat)",
      ) ?? { available: true }
    );
  }
  return {
    available: false,
    reason: `worker sandboxing is not supported on platform "${platform}"`,
  };
}

/** Bounded like every other probe in this codebase (SKILL_ENUM_TIMEOUT_MS,
 *  USAGE_TIMEOUT_MS): a wedged binary must not stall a pickup poll. A timeout
 *  reads as unobservable, which is not usable either. Exported because the
 *  containment capability's other half (containment.ts) is bounded the same
 *  way — two halves of one gate, so one number rather than two that a comment
 *  claims are equal. */
export const CAPABILITY_PROBE_TIMEOUT_MS = 5_000;

const defaultRun: SandboxRunFn = (command, args) => {
  // a spawn that throws outright (ENOENT on some platforms) is the same
  // answer as a non-zero exit
  const probed = tryRead("sandboxProbe", () => spawnSync(command, args, { stdio: "ignore", timeout: CAPABILITY_PROBE_TIMEOUT_MS }));
  return probed.ok ? probed.value : { status: null, signal: null };
};

/** What the board does with the workspace's settings is decided from the record — the tree of `ref` in the named place
 *  — never from the task checkout (ADR 0360 決定1); what they hold is never read (ADR 0346 決定2). A worker-shaped
 *  process gets no key of theirs (決定1): every key the board wants is on the flag tier already, and the floor binds
 *  only the worker's Bash, so these files are the workspace's one way into the CLI process itself. What a key does once
 *  it is in, measured:
 *
 *  - 2.1.286 (#2846 / #2885): a committed `apiKeyHelper` runs on the host, outside the sandbox, with the board's
 *    authority; a committed `env.ANTHROPIC_BASE_URL` carries the worker's credentials to the workspace's destination.
 *  - 2.1.286 (#3074): settings behind a committed symlink `.claude` reach the CLI, and the sparse line
 *    `!/.claude/settings.json` leaves the symlink in place.
 *  - 2.1.220: `sandbox` merges with the per-task `--settings`. `sandbox.enabled: false` loses to the flag tier, but
 *    `sandbox.filesystem.allowRead` merges — and since `allowRead` beats `denyRead`, a workspace can re-open anything it
 *    names. Neither `--setting-sources user` nor `--setting-sources ""` stops it.
 *  - 2.1.220: a `permissions.allow` entry in `settings.local.json` lifts review's `--permission-mode manual` write
 *    floor (ADR 0035; `sh -c '… > f'` went through).
 *
 *  `hide` lists every entry at a settings path, whatever its object type, for the caller to drop from the task
 *  checkout for the session. `unhideable` is a `.claude` that is not a tree object: sparse cannot hide what sits behind
 *  it, so the caller stops instead. The board reads the named place, or uses bounded Git for the verified worker tip
 *  when preparing an Interview copy (ADR 0364 決定3 / ADR 0367 決定1). */
export function recordedSettingsDisposition(repo: string, ref: string, readGit = git): RecordedSettings {
  const tree = ref.startsWith("refs/") ? exactRefSha(repo, ref, readGit) : ref;
  const hide: string[] = [];
  let unhideable: RecordedSettings["unhideable"];
  // ADR 0360 決定1: replace ref を通さず、記録された object の tree を読む。
  // ls-tree prints `.claude` itself only when it is not a tree; a tree prints the matched entries under it
  for (const line of readGit(repo, "--no-replace-objects", "ls-tree", tree, "--", ".claude", ...PROJECT_SETTINGS_PATHS).split("\n")) {
    const [meta, path] = line.split("\t");
    const [mode, type] = meta!.split(" ");
    if (path === ".claude" && type !== "tree") unhideable = { path, type: mode === "120000" ? "symlink" : type === "commit" ? "gitlink" : "blob" };
    else if (PROJECT_SETTINGS_PATHS.includes(path!)) hide.push(path!);
  }
  return unhideable ? { hide, unhideable } : { hide };
}

export interface RecordedSettings {
  hide: string[];
  unhideable?: { path: string; type: "symlink" | "gitlink" | "blob" };
}

/** ADR 0362 の Status 追記2つ: 人間の Claude CLI / Codex が起動時に読む、記録の中で人間しか書けない形。どれも深さを問わない。
 *  `diff-tree -r` は tree を行に出さないので、名前が `.claude` / `.codex` / `.codex/rules` で終わる行は tree でない entry。
 *  `.codex/hooks.json` と `.codex/agents/*.toml` は review の主題で入らない。大文字小文字を区別しない FS では綴りの違う path も同じ
 *  file に解決するので、大文字に畳んでから照らす(`ſ` → `S`、`ﬁ` → `FI` も畳まれる)。 */
const HUMAN_ONLY_PATH = /(^|\/)(\.claude(\/settings(\.local)?\.json)?|\.mcp\.json|\.codex(\/config\.toml|\/rules(\/.*)?)?)$/is;

/** `base` と `tip` の merge-base から `tip` までに entry が変わった行。`base` は完了の門では task の差分の始点
 *  (ADR 0362 決定2 / ADR 0365 決定2 / ADR 0479 決定4)、出題の写しでは面接室の保護ブランチの head(写しの親なので merge-base はそれ自身)。
 *  merge-base が無ければ投げる。 */
export function treeDeltaEntries(namedPlace: string, base: string, tip: string): TreeDeltaEntry[] {
  return diffTreeEntries(namedPlace, base, tip, { mergeBase: true });
}

/** 人間しか書けない path か(`HUMAN_ONLY_PATH`)。 */
export const isHumanOnlyPath = (path: string): boolean => HUMAN_ONLY_PATH.test(path.toUpperCase());

/** ADR 0362 決定2: fork 元から entry が変わった、人間しか書けない path。 */
export function humanOnlyPathChanges(delta: readonly TreeDeltaEntry[]): string[] {
  return delta.map(({ path }) => path).filter(isHumanOnlyPath);
}
