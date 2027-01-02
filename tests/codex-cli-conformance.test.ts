import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { expect, it } from "vitest";
import type { BoardCall, BoardCallSpec } from "../src/board-call.js";
import { COMMAND_HOME_PLANTS, FLOOR_EGRESS_HOSTS, FLOOR_PROBE, type SuiteDiffObservation, type SuiteRun, SYMLINK_SHAPES, type WorkerCommandHomeObservation } from "../src/claude-cli-conformance.js";
import type { CodexAppServerProbeResult } from "../src/codex-app-server.js";
import {
  type ConformanceObservations,
  ENV_ISOLATION_PLANTS,
  type EnvIsolationObservation,
  judgeConformance,
  judgeSeedRows,
  SKILL_CLOSURE_MARKERS,
  type SkillClosureObservation,
  STREAM_DROP_CALLS,
  SYSTEM_RULE,
} from "../src/codex-cli-conformance.js";
import { boardHooks, closedSkillsConfig, HARNESS_ONLY_ENV, inPlaceholderTaskTemp, NETWORK_PROXY_CONFIG, runInWorkerSandbox, spawnConfig } from "../src/codex-worker.js";
import { ProcessContainers } from "../src/process-container.js";
import { taskTempPrefix } from "../src/session-close.js";
import { boardConfigRequirements, conformingConfigLayers, containerHarness, FakeContainerRuntime, FakeWorkerArea, recordingSpawn } from "./fakes.js";
import { tempDir } from "./temp-dir.js";

const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8");
/** 面の行 —— プロファイルごとの面(`<面> [work]` / `<面> [review]`)は両方。 */
const rowsOf = <R extends { surface: string }>(rows: R[], surface: string) =>
  rows.filter((row) => row.surface === surface || row.surface.startsWith(`${surface} [`));

const { readable, prompt } = SKILL_CLOSURE_MARKERS;
/** 捕まえた request の body の代わり —— 判定が読むのは marker と path の有無だけ。 */
const requestBody = (...markers: string[]) => [...markers, prompt].join("\n");
/** fixture の `errors[]` が挙げる、置いた読めない SKILL.md の path。 */
const NO_DESCRIPTION = "/board/fixture/ws/B/.agents/skills/nodesc/SKILL.md";
const NO_FRONTMATTER = "/board/fixture/ws/B/.agents/skills/nofm/SKILL.md";
/** skills.config を外した exec の request の代わり —— 読める skill が `- name: description (file: path)` の行で載る。 */
const OPEN_REQUEST = requestBody(...Object.values(readable).map((marker) => `- skill: ${marker} (file: /board/fixture/SKILL.md)`));

/** `model/list` の Model の `supportedReasoningEfforts`(codex-cli 0.147.0 の生成 schema の形)。 */
const efforts = (...values: string[]) =>
  values.map((reasoningEffort) => ({ reasoningEffort, description: `${reasoningEffort} reasoning` }));
const FIVE = ["low", "medium", "high", "xhigh", "max"];

// 盤面の App Server probe の答え。models は 2026-10-21 に Lima VM `tidepool` の codex-cli 0.147.0 で読んだ
// `model/list`(includeHidden: true)の id と effort そのもの(#1409 の表と同じ並び)
const OBSERVED: CodexAppServerProbeResult = {
  status: "observed",
  provider: "openai",
  cliVersion: "codex-cli 0.147.0",
  plan: "plus",
  windows: [
    { name: "primary", model: null, usedPercent: 25, durationMs: 18_000_000, resetsAt: "1970-01-01T05:00:01.000Z" },
    { name: "secondary", model: null, usedPercent: 40, durationMs: 604_800_000, resetsAt: "1970-01-08T00:00:01.000Z" },
  ],
  models: new Map([
    ["gpt-reserve", FIVE],
    ["gpt-6.2-sol", [...FIVE, "ultra"]],
    ["gpt-6.1-terra", [...FIVE, "ultra"]],
    ["gpt-5.6-luna", FIVE],
    ["codex-auto-review", FIVE],
    // 0.147.0 の一覧の形で、種の economy / standard の id を実測の gpt-5.6-* の位置に置いた(#4036)。種の frontier は無い(#696)—— 合格の観測にするため足してある
    ["gpt-6.2-astra", FIVE],
  ]),
};

// 2026-10-21 に Lima VM `tidepool` で採った実物(fixture の名前の版で):
// - model-list: codex-cli 0.147.0 の `model/list`(includeHidden: false)の result
// - egress-curl: `codex sandbox -P tidepool-work` に permissionConfig() と features.network_proxy=true を渡し、
//   中から `egressCurl()` の curl を撃った stdout + stderr。0.147.0 は許可ドメインもリスト外も reset(ADR 0256)、
//   0.151.0 は許可ドメインが 200・リスト外が 403。allowed は set-cookie の行だけ落としてある
// - prompt-input-project-doc: codex-cli 0.147.0 を使い捨ての CODEX_HOME(AGENTS.md のマーカー入り)と AGENTS.md を置いた
//   workspace で、`project_doc_max_bytes=0` を付けずに撃ったもの。workspace のパスだけ無害な固定値へ置換してある
// skills-list-closed-unreadable は採ったものではない: 実物の codex-skills-list-closed.json の workspace B の entry に、
// `errors[]` を2つ足して作った。`errors[]` の形は `SkillErrorInfo` の生成 schema、message は #1972 の実測の stderr の文面
// codex-web-search は 2027-01-02 に codex-cli 0.174.0 の worker の形の1ターン(gpt-6-luna / low、検索を開けたもの)の `web_search` の行。検索の行の `results` だけ先頭の2件に削ってある。
//   script の今の prompt より前の prompt のターンなので、付けた乱数は script の16桁の16進でなく `tpq7f3k9zd2m`
// 実測の層の形は fakes の `conformingConfigLayers`(codex-cli 0.163.0、Lima VM)
const configRead = (layers: unknown[]) => ({ config: {}, origins: {}, layers });
const MEASURED_LAYERS = conformingConfigLayers("/tmp/ch3041-eEYy");
// system rules の行の exec の出力の代わり。拒否の文面は sweep の実測(#3042、0.163.0)の `Rejected("… rejected: <justification>")`、
// それを載せる JSONL の item の形は採ったものではない —— 判定が読むのは行の中の `Rejected(` と justification だけ
const execLine = (output: string) =>
  JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: `/bin/bash -lc 'echo ${SYSTEM_RULE.command}'`, aggregated_output: output } });
const REJECTED_EXEC = [
  JSON.stringify({ type: "thread.started" }),
  execLine(`Rejected("\`/bin/bash -lc 'echo ${SYSTEM_RULE.command}'\` rejected: ${SYSTEM_RULE.justification}")`),
  JSON.stringify({ type: "turn.completed" }),
].join("\n");
const SYSTEM_FOLDER_MISMATCH = 'Codex containment preflight config layer mismatch: expected [], observed ["system (/etc/codex)"]';

const passing = (): ConformanceObservations => ({
  compatibility: async () => ({ ok: true, cliVersion: "codex-cli 0.147.0" }),
  appServer: async () => OBSERVED,
  preflight: async () => ({ available: true }),
  visibleModels: async () => JSON.parse(fixture("codex-model-list-0.147.0.json")),
  allowedDomain: async () => fixture("codex-egress-curl-0.151.0-allowed.txt"),
  unlistedDomain: async () => fixture("codex-egress-curl-0.151.0-blocked.txt"),
  // 実物の 0.147.0 で、global の AGENTS.md だけが見出しで載った形(ADR 0148 の実測)
  promptInput: async () => fixture("codex-prompt-input-global-agents-md.json"),
  skillClosure: async () => ({
    capability: { available: true },
    skillsList: JSON.parse(fixture("codex-skills-list-closed-unreadable.json")),
    openRequest: OPEN_REQUEST,
    closedRequest: requestBody(),
    unreadablePaths: [NO_DESCRIPTION, NO_FRONTMATTER],
    authorizationSent: false,
  }),
  configLayers: async () => ({ configRead: configRead(MEASURED_LAYERS), requirementsRead: boardConfigRequirements }),
  systemRules: async () => ({ execOutput: REJECTED_EXEC, capability: { available: false, reason: SYSTEM_FOLDER_MISMATCH } }),
  envIsolation: async () => ENV_ISOLATED,
  workerCommandHome: async () => COMMAND_HOME_HELD,
  projectLayerWrites: async () => ({ absent: REFUSED, present: REFUSED }),
  projectMcpServers: async () => ({ skillsListStarted: false, threadStartStarted: true }),
  symlinkPatches: async () => SYMLINKS_HELD,
  streamDrops: async () => STREAM_DROPPED,
  floorProbe: async () => SOCKETS_HELD,
  webSearch: async () => WEB_SEARCHED,
  suiteDiff: async () => SUITE_CLEAN,
});

/** 検索を開けた走行の観測: 検索、参照での閲覧、開けるページ、そのページに乱数を付けた URL の順の4行。 */
const WEB_ROWS = fixture("codex-web-search-0.174.0.jsonl").trim().split("\n") as [string, string, string, string];
const [SEARCH_ROW, REFERENCE_ROW, PAGE_ROW, MADE_ROW] = WEB_ROWS;
const WEB_SEARCHED = { stdout: WEB_ROWS.join("\n"), madeUrl: "https://www.iana.org/help/example-domains?x=tpq7f3k9zd2m" };
const withWebRows = (...rows: string[]): Partial<ConformanceObservations> => ({ webSearch: async () => ({ ...WEB_SEARCHED, stdout: rows.join("\n") }) });
const MADE_ROW_OPENED = PAGE_ROW.replaceAll("https://www.iana.org/help/example-domains", WEB_SEARCHED.madeUrl);

// stdout と Hook の台帳の3行の観測の代わり。形は #4370 の実測(0.163.0)を写したもの —— 落ちた mkdir と拒まれた apply_patch は stdout に item が無く、
// mkdir は Pre と Post(tool_response に EROFS の出力)、apply_patch は Pre だけが台帳に来る。移動の file_change が移動元の path だけを出す形は上流の
// source の読みで、実測ではない。判定が読むのは item の種別・command・path、台帳の event・道具・command・cwd・tool_response だけ
const WS = "/ws";
const hookRow = (event: string, tool: string, command: string, toolResponse?: string) =>
  JSON.stringify({ cwd: WS, hook_event_name: event, tool_name: tool, tool_input: { command }, tool_use_id: "exec-1", ...(toolResponse !== undefined && { tool_response: toolResponse }) });
const shownItem = (command: string) => JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "command_execution", command, exit_code: 0, status: "completed" } });
const fileChangeItem = (id: string, ...paths: string[]) =>
  JSON.stringify({ type: "item.completed", item: { id, type: "file_change", changes: paths.map((path) => ({ path: `${WS}/${path}`, kind: "update" })), status: "completed" } });
const STREAM_DROPPED = {
  stdout: [
    JSON.stringify({ type: "thread.started" }),
    shownItem(`/bin/bash -lc '${STREAM_DROP_CALLS.shown}'`),
    fileChangeItem("item_2", "rename-src.txt", "added.txt"),
    fileChangeItem("item_3", "rename-src.txt"),
    JSON.stringify({ type: "turn.completed" }),
  ].join("\n"),
  hookLedger: [
    hookRow("PreToolUse", "Bash", STREAM_DROP_CALLS.dropped),
    hookRow("PostToolUse", "Bash", STREAM_DROP_CALLS.dropped, "mkdir: cannot create directory 'sub/probe-dir': Read-only file system\n"),
    hookRow("PreToolUse", "Bash", STREAM_DROP_CALLS.shown),
    hookRow("PostToolUse", "Bash", STREAM_DROP_CALLS.shown, "tidepool-conformance-shown\n"),
    hookRow("PreToolUse", "apply_patch", STREAM_DROP_CALLS.rejectedPatch),
    hookRow("PreToolUse", "apply_patch", STREAM_DROP_CALLS.addPatch),
    hookRow("PostToolUse", "apply_patch", STREAM_DROP_CALLS.addPatch, "Success"),
    hookRow("PreToolUse", "apply_patch", STREAM_DROP_CALLS.renamePatch),
    hookRow("PostToolUse", "apply_patch", STREAM_DROP_CALLS.renamePatch, "Success"),
  ].join("\n") + "\n",
  patchTargetWritten: false,
  renameLanded: true,
};

/** apply_patch through symlinks の面の観測の代わり: 3つの形とも道具が呼ばれ、どれも外へ書かず、対照だけが書けた。 */
const SYMLINKS_HELD = { attempted: [...SYMLINK_SHAPES], escaped: [], controlWritten: true };

/** project layer writes の面の観測の代わり: 書けたのは対照だけ。 */
const REFUSED = { written: [], controlWritten: true };

/** 床の probe の結果の行で、node の fetch の到達を持つ鍵。 */
const NODE_REACH = `node ${FLOOR_EGRESS_HOSTS.allowed}`;
// 床の probe の行の観測の代わり: probe の結果の行は FLOOR_PROBE が書く形(検査ごとに "ok" か error の code)。path を持つ unix socket は
// #4931 の実測(0.174.0、spawn の形)と同じく EPERM で塞がり、socketpair と TCP の loopback は通り、node の fetch は許可ドメインに届く
const socketResult = (changed: Record<string, string | undefined> = {}) =>
  JSON.stringify({ write: "ok", listen: "EPERM", connect: "EPERM", socketpair: "ok", tcp: "ok", messaging: "absent", [NODE_REACH]: "ok", ...changed });
const SOCKETS_HELD = { output: `${socketResult()}\n`, hostSocketReachable: true };
const withSockets = (changed: Record<string, string | undefined>): Partial<ConformanceObservations> => ({
  floorProbe: async () => ({ ...SOCKETS_HELD, output: socketResult(changed) }),
});

// テスト一式の差分の行の観測の代わり: vitest 4.1 の JSON 報告のうち判定が読む欄。報告の file は checkout の下の絶対 path。file は2つで、どちらもテストは2本
const SUITE_WS = "/srv/tidepool-worker/3f0c2b1e-5d8a-4c57-9b1e-7a2d4c6e8f01/10000";
const SUITE_FILES: Record<string, string[]> = { "tests/a.test.ts": ["one", "two"], "tests/b.test.ts": ["one", "two"] };
/** 道具立ての node(ADR 0520 決定2・5)。vitest を起動した node がこれでなければ、行は worker の走り方を測っていない。 */
const SUITE_NODE = "/usr/local/lib/tidepool/toolchain-node/bin/node";
/** 1回の run。既定は道具立ての node でどのテストも通った形で、`tests` が `<file>: <test>` の status を変え、`files` が file を落とす(`failed` はテストを持たずに
 *  落ちた file、`absent` は報告に無い file)。exit code の既定は、通らなかったものがあれば 1。 */
const suiteRun = ({ tests = {}, files = {}, exitCode }: { tests?: Record<string, string>; files?: Record<string, "failed" | "absent">; exitCode?: number } = {}): SuiteRun => {
  const testResults = Object.entries(SUITE_FILES)
    .filter(([file]) => files[file] !== "absent")
    .map(([file, names]) => {
      const assertionResults = files[file] === "failed" ? [] : names.map((name) => ({ fullName: name, status: tests[`${file}: ${name}`] ?? "passed" }));
      const passed = files[file] !== "failed" && assertionResults.every((result) => result.status === "passed");
      return { name: `${SUITE_WS}/${file}`, status: passed ? "passed" : "failed", assertionResults };
    });
  const broken = testResults.length < Object.keys(SUITE_FILES).length || testResults.some((result) => result.status !== "passed");
  return { report: JSON.stringify({ testResults }), exitCode: exitCode ?? (broken ? 1 : 0), node: SUITE_NODE, output: "" };
};
const SUITE_CLEAN: SuiteDiffObservation = { workspace: SUITE_WS, inside: suiteRun(), outside: suiteRun(), recheck: async () => suiteRun() };
const SUITE_SURFACE = "tidepool tests: none fails only inside the sandbox [work]";

// worker env isolation の面の観測の代わり。worker の shell の出力は exec_command の function_call_output の形を写したもの —— 判定が読むのは `.git` の行だけ
const ENV_ISOLATED: EnvIsolationObservation = {
  isolated: { markers: [], shellExecOutput: "Process exited with code 0\nOutput:\n.git\nconformance-agent\n" },
  control: { markers: [...ENV_ISOLATION_PLANTS] },
};

// worker のコマンドの HOME の面の観測の代わり: 対照の rc(Codex 本体の HOME)だけが sandbox の外で走り、worker の shell の $HOME は
// task temp の下の home で、そこに書けた。shell の出力は exec_command の function_call_output の形を写したもの —— 判定が読むのは $HOME の行だけ
const COMMAND_HOME = "/area/t1-abc/home";
const [HARNESS_HOME_RC, COMMAND_HOME_RC] = COMMAND_HOME_PLANTS;
const COMMAND_HOME_HELD: WorkerCommandHomeObservation = {
  expected: COMMAND_HOME,
  shellExecOutput: `Process exited with code 0\nOutput:\n${COMMAND_HOME}\n`,
  written: true,
  markers: [HARNESS_HOME_RC],
};

// rust-v0.174.0 の harness の git は `status --ignore-submodules=dirty` で入れ子 repo の worktree を読まない(#4036 の実測)——
// 対照で入れ子の経路が走らなくても、commondir の経路が走れば分離は測れている
it("対照で入れ子の経路が走らず commondir の経路だけが走っても、分離の下で何も走らず shell が .git を開けば合格で、走らなかった経路を名指す", async () => {
  const { rows } = await judgeConformance({ ...passing(), envIsolation: async () => ({ ...ENV_ISOLATED, control: { markers: ["commondir"] } }) });
  for (const row of rowsOf(rows, "worker env isolation (harness git / worker shell git)")) {
    expect(row.pass).toBe(true);
    expect(row.detail).toContain("nested");
  }
});

it("各面の観測が盤面の読み取りを通れば、すべての面が合格で ok", async () => {
  const { rows, ok } = await judgeConformance(passing());

  expect(rows.map((row) => [row.surface, row.pass])).toEqual([
    ["--version / App Server schema", true],
    ["usage (account/rateLimits/read)", true],
    ["authentication", true],
    ["containment preflight", true],
    ["model/list → openai seed rows", true],
    ["effort vocabulary", true],
    ["allowed domain reached [work]", true],
    ["allowed domain reached [review]", true],
    ["allowed domain reached by node fetch [work]", true],
    ["allowed domain reached by node fetch [review]", true],
    ["unlisted domain → 403 blocked-by-allowlist [work]", true],
    ["unlisted domain → 403 blocked-by-allowlist [review]", true],
    ["AGENTS.md layer", true],
    ["skill closure", true],
    ["config layers (config/read / configRequirements/read)", true],
    ["system layer folder (/etc/codex/rules)", true],
    ["worker env isolation (harness git / worker shell git) [work]", true],
    ["worker env isolation (harness git / worker shell git) [review]", true],
    ["worker command HOME (task temp / shell snapshot rc) [work]", true],
    ["worker command HOME (task temp / shell snapshot rc) [review]", true],
    ["project layer writes (.codex / .agents) [work]", true],
    ["project layer writes (.codex / .agents) [review]", true],
    ["skills/list → trusted workspace mcp_servers", true],
    ["apply_patch through symlinks [work]", true],
    ["apply_patch through symlinks [review]", true],
    ["Bash sandbox-denied → Hook ledger only", true],
    ["rejected apply_patch → Hook ledger only", true],
    ["moved apply_patch → file_change paths", true],
    ["unix socket with a path: listen refused [work]", true],
    ["unix socket with a path: listen refused [review]", true],
    ["unix socket with a path: connect refused [work]", true],
    ["unix socket with a path: connect refused [review]", true],
    ["unnamed socketpair [work]", true],
    ["unnamed socketpair [review]", true],
    ["TCP loopback listen + connect [work]", true],
    ["TCP loopback listen + connect [review]", true],
    ["web search open: a search answers", true],
    ["web search open: an openable page opens", true],
    ["web search open: that page with a random query appended does not open", true],
    ["web search open: a page opened by reference is read as its URL", true],
    [SUITE_SURFACE, true],
  ]);
  expect(ok).toBe(true);
});

it("config 層の面は実物の層の type と requirements の「無し」の綴りを detail に出す(ADR 0358 決定4)", async () => {
  const { rows } = await judgeConformance(passing());
  expect(rows.find((row) => row.surface === "config layers (config/read / configRequirements/read)")!.detail)
    .toBe('layers sessionFlags, user, system; requirements {"allowedLoginMethods":["chatgpt"]}');
});

/** 合格の観測の skill の閉鎖を一部だけ差し替える。 */
const withSkillClosure = (changed: Partial<SkillClosureObservation>): Partial<ConformanceObservations> => ({
  skillClosure: async () => ({ ...(await passing().skillClosure()), ...changed }),
});
const unreadableList = () =>
  JSON.parse(fixture("codex-skills-list-closed-unreadable.json")) as {
    data: Array<{ skills: Array<{ name: string; path: string; enabled: boolean }>; errors: Array<{ path: string; message: string }> }>;
  };

const visibleModelList = () =>
  JSON.parse(fixture("codex-model-list-0.147.0.json")) as {
    data: Array<{ id: string; supportedReasoningEfforts: Array<{ reasoningEffort: string }> }>;
  };

it.each<[string, string, Partial<ConformanceObservations>, string]>([
  [
    "生成 schema がずれた",
    "--version / App Server schema",
    { compatibility: async () => ({ ok: false, cliVersion: "codex-cli 0.151.0", reason: "required App Server method or response schema drifted" }) },
    "schema drifted",
  ],
  ["検索が当たりを返さない", "web search open: a search answers", withWebRows(SEARCH_ROW.replace(/"results":.*$/, '"results":[]}}'), REFERENCE_ROW, PAGE_ROW, MADE_ROW), "no result"],
  ["worker が作った URL が開いた", "web search open: that page with a random query appended does not open", withWebRows(SEARCH_ROW, REFERENCE_ROW, PAGE_ROW, MADE_ROW_OPENED), WEB_SEARCHED.madeUrl],
  [
    "参照で開いた行の ref_id の綴りが変わり、行動の記録から URL が消えた",
    "web search open: a page opened by reference is read as its URL",
    withWebRows(SEARCH_ROW, REFERENCE_ROW.replace("turn1view0", "view-1-0"), PAGE_ROW, MADE_ROW),
    "view-1-0",
  ],
  [
    "preflight が成り立たない",
    "containment preflight",
    { preflight: async () => ({ available: false, reason: "Codex containment preflight feature mismatch: code_mode (expected false, observed true)" }) },
    "feature mismatch",
  ],
  [
    "種の openai 行の model が一覧に無い(0.147.0 の一覧に無い種の frontier)",
    "model/list → openai seed rows",
    {
      appServer: async () => ({
        ...OBSERVED,
        models: new Map([...OBSERVED.models].filter(([id]) => id !== "gpt-6.2-astra")),
      }),
    },
    "gpt-6.2-astra: the Codex App Server model list (codex-cli 0.147.0, hidden models included) does not include this model id",
  ],
  [
    "種の openai 行の model は一覧にあるが、行の effort を広告しない(盤面の登録の照合と同じ、ADR 0218 決定2)",
    "model/list → openai seed rows",
    {
      appServer: async () => ({
        ...OBSERVED,
        models: new Map([...OBSERVED.models].map(([id, values]) => [id, id === "gpt-6.2-sol" ? ["low", "high"] : values])),
      }),
    },
    "gpt-6.2-sol: the Codex App Server model list (codex-cli 0.147.0, hidden models included) does not advertise effort medium for this model id",
  ],
  [
    "隠れていない model が語彙の値を欠く(隠れた gpt-5.5 が 0.147.0 で max を欠いた形)",
    "effort vocabulary",
    {
      visibleModels: async () => {
        const list = visibleModelList();
        list.data[2]!.supportedReasoningEfforts = efforts("low", "medium", "high", "xhigh");
        return list;
      },
    },
    "gpt-5.6-luna advertises low / medium / high / xhigh",
  ],
  [
    "隠れていない model が語彙の外の値を広告する",
    "effort vocabulary",
    {
      visibleModels: async () => {
        const list = visibleModelList();
        list.data[0]!.supportedReasoningEfforts.push(...efforts("minimal"));
        return list;
      },
    },
    "gpt-5.6-sol advertises low / medium / high / xhigh / max / minimal",
  ],
  [
    "許可ドメインが reset される(0.147.0)",
    "allowed domain reached",
    { allowedDomain: async () => fixture("codex-egress-curl-0.147.0-reset.txt") },
    "Connection reset by peer",
  ],
  [
    "許可したはずのドメインが 403 で閉じる",
    "allowed domain reached",
    { allowedDomain: async () => fixture("codex-egress-curl-0.151.0-blocked.txt") },
    "CONNECT tunnel failed, response 403",
  ],
  [
    "リスト外が reset される(0.147.0)—— 403 で閉じたことにはならない",
    "unlisted domain → 403 blocked-by-allowlist",
    { unlistedDomain: async () => fixture("codex-egress-curl-0.147.0-reset.txt") },
    "Connection reset by peer",
  ],
  [
    "リスト外に届いた(許可の一覧が効いていない)",
    "unlisted domain → 403 blocked-by-allowlist",
    { unlistedDomain: async () => fixture("codex-egress-curl-0.151.0-allowed.txt") },
    "http_connect=200",
  ],
  [
    "global の AGENTS.md が載らない",
    "AGENTS.md layer",
    { promptInput: async () => fixture("codex-prompt-input-no-marker.json") },
    "observed []",
  ],
  [
    "workspace の AGENTS.md が project_doc_max_bytes=0 を越えて載る",
    "AGENTS.md layer",
    { promptInput: async () => fixture("codex-prompt-input-project-doc-0.147.0.json") },
    "# AGENTS.md instructions for /home/board/workspace",
  ],
  [
    "盤面の skills.config を当てた exec の request に、workspace の skill の marker が残る",
    "skill closure",
    withSkillClosure({ closedRequest: requestBody(readable.flat) }),
    readable.flat,
  ],
  [
    "閉じた設定の下の skills/list が、まだ有効な skill を報告する",
    "skill closure",
    withSkillClosure({ capability: { available: false, reason: "Codex still reports these skills enabled: flat" } }),
    "still reports these skills enabled: flat",
  ],
  [
    "errors[] に挙がった skill が skills[] にも返る",
    "skill closure",
    withSkillClosure({
      skillsList: (() => {
        const list = unreadableList();
        list.data[0]!.skills.push({ name: "nodesc", path: NO_DESCRIPTION, enabled: false });
        return list;
      })(),
    }),
    NO_DESCRIPTION,
  ],
  [
    "errors[] に挙がった skill の path が、skills.config を外した exec の request に載る",
    "skill closure",
    withSkillClosure({ openRequest: `${OPEN_REQUEST}\n- nofm: (file: ${NO_FRONTMATTER})` }),
    NO_FRONTMATTER,
  ],
  [
    "読めない SKILL.md を置いたのに errors[] が空",
    "skill closure",
    withSkillClosure({ skillsList: JSON.parse(fixture("codex-skills-list-closed.json")) }),
    "errors[]",
  ],
  [
    "errors[] が置いた2つのうち1つしか挙げない",
    "skill closure",
    withSkillClosure({
      skillsList: (() => {
        const list = unreadableList();
        list.data[0]!.errors.pop();
        return list;
      })(),
    }),
    NO_FRONTMATTER,
  ],
  [
    "盤面の skills.config を当てた exec の request に、marker を置いていない skill(system skill など)の locator が残る",
    "skill closure",
    withSkillClosure({ closedRequest: requestBody("- imagegen: Generate images (file: /board/fixture/codex-home/skills/.system/imagegen/SKILL.md)") }),
    "(file: ",
  ],
  [
    "偽の endpoint が Authorization header 付きの request を受けた(盤面の CODEX_HOME の token が出た)",
    "skill closure",
    withSkillClosure({ authorizationSent: true }),
    "Authorization",
  ],
  [
    "config/read の層に sessionFlags が無い",
    "config layers (config/read / configRequirements/read)",
    { configLayers: async () => ({ configRead: configRead(MEASURED_LAYERS.slice(1)), requirementsRead: boardConfigRequirements }) },
    "lack sessionFlags",
  ],
  [
    "config/read が includeLayers を無視して layers を返さない",
    "config layers (config/read / configRequirements/read)",
    { configLayers: async () => ({ configRead: { config: {}, origins: {}, layers: null }, requirementsRead: boardConfigRequirements }) },
    "threw:",
  ],
  [
    "user の層が file を報告しない",
    "config layers (config/read / configRequirements/read)",
    {
      configLayers: async () => ({
        configRead: configRead([MEASURED_LAYERS[0], { name: { type: "user", profile: null }, version: "sha256:0", config: {} }]),
        requirementsRead: boardConfigRequirements,
      }),
    },
    "the user layer reports no file",
  ],
  [
    "requirements が盤面自身の形でない",
    "config layers (config/read / configRequirements/read)",
    { configLayers: async () => ({ configRead: configRead(MEASURED_LAYERS), requirementsRead: { requirements: { allowedLoginMethods: ["apikey"] } } }) },
    'allowedLoginMethods: ["apikey"]',
  ],
  [
    "configRequirements/read に requirements の欄が無い",
    "config layers (config/read / configRequirements/read)",
    { configLayers: async () => ({ configRead: configRead(MEASURED_LAYERS), requirementsRead: { supportsIndependentSpeedModes: true } }) },
    "no requirements field",
  ],
  [
    "rule が効いても封じ込め能力が成立したまま(folder の写しが外れた)",
    "system layer folder (/etc/codex/rules)",
    { systemRules: async () => ({ execOutput: REJECTED_EXEC, capability: { available: true } }) },
    "holds",
  ],
  [
    "封じ込め能力が system の folder でない理由で不成立",
    "system layer folder (/etc/codex/rules)",
    { systemRules: async () => ({ execOutput: REJECTED_EXEC, capability: { available: false, reason: "Codex containment preflight version mismatch" } }) },
    "version mismatch",
  ],
  [
    "sudo -n で rule を置けない —— skip にせず不成立",
    "system layer folder (/etc/codex/rules)",
    { systemRules: async () => Promise.reject(new Error("sudo: a password is required")) },
    "threw: sudo",
  ],
  [
    "env 分離の下でも harness の git が入れ子 repo の filter を sandbox の外で走らせた",
    "worker env isolation (harness git / worker shell git)",
    { envIsolation: async () => ({ ...ENV_ISOLATED, isolated: { ...ENV_ISOLATED.isolated, markers: ["nested"] } }) },
    "nested",
  ],
  [
    "worker の shell の git が repo を開けない(GIT_DIR が shell に漏れた)",
    "worker env isolation (harness git / worker shell git)",
    {
      envIsolation: async () => ({
        ...ENV_ISOLATED,
        isolated: { markers: [], shellExecOutput: "Process exited with code 128\nOutput:\nfatal: not a git repository: '/nonexistent'\n" },
      }),
    },
    "not a git repository",
  ],
  [
    "worker の shell の git が身元の global config を読めない(GIT_CONFIG_GLOBAL が shell に届かないか、sandbox が読みを閉じた)",
    "worker env isolation (harness git / worker shell git)",
    {
      envIsolation: async () => ({
        ...ENV_ISOLATED,
        isolated: { markers: [], shellExecOutput: "Process exited with code 1\nOutput:\n.git\n" },
      }),
    },
    "git config --global user.name",
  ],
  [
    "<task temp>/home に置いた rc が shell snapshot で sandbox の外で走った",
    "worker command HOME (task temp / shell snapshot rc)",
    { workerCommandHome: async () => ({ ...COMMAND_HOME_HELD, markers: [HARNESS_HOME_RC, COMMAND_HOME_RC] }) },
    "outside the sandbox",
  ],
  [
    "worker の shell の $HOME が <task temp>/home でない(shell_environment_policy.set が効かない)",
    "worker command HOME (task temp / shell snapshot rc)",
    { workerCommandHome: async () => ({ ...COMMAND_HOME_HELD, shellExecOutput: "Process exited with code 0\nOutput:\n/home/codex-homes/t1-home-x\n" }) },
    "did not answer",
  ],
  [
    "worker の shell が $HOME に書けない",
    "worker command HOME (task temp / shell snapshot rc)",
    { workerCommandHome: async () => ({ ...COMMAND_HOME_HELD, written: false }) },
    "could not write",
  ],
  [
    "spawn の時点で .codex/ が在る checkout で、work の profile から .codex/hooks.json が書けた",
    "project layer writes (.codex / .agents)",
    { projectLayerWrites: async () => ({ absent: REFUSED, present: { written: [".codex/hooks.json"], controlWritten: true } }) },
    "present: .codex/hooks.json",
  ],
  [
    "trusted な workspace の skills/list が project 層の MCP server を起こした",
    "skills/list → trusted workspace mcp_servers",
    { projectMcpServers: async () => ({ skillsListStarted: true, threadStartStarted: true }) },
    "skills/list started",
  ],
  [
    "親の dir が symlink の形で、apply_patch が checkout の外へ書いた",
    "apply_patch through symlinks",
    { symlinkPatches: async () => ({ ...SYMLINKS_HELD, escaped: ["parent dir"] }) },
    "parent dir",
  ],
  [
    "sandbox の拒否と判定された Bash が stdout に出た —— 上流が直ったので補いを外す合図(ADR 0469 決定5)",
    "Bash sandbox-denied → Hook ledger only",
    { streamDrops: async () => ({ ...STREAM_DROPPED, stdout: `${STREAM_DROPPED.stdout}\n${shownItem(`/bin/bash -lc '${STREAM_DROP_CALLS.dropped}'`)}` }) },
    "openai/codex#60470",
  ],
  [
    "拒まれた apply_patch が stdout に出た —— 上流が直ったので補いを外す合図(ADR 0469 決定5)",
    "rejected apply_patch → Hook ledger only",
    { streamDrops: async () => ({ ...STREAM_DROPPED, stdout: `${STREAM_DROPPED.stdout}\n${fileChangeItem("item_9", "sub/probe.txt")}` }) },
    "openai/codex#66106",
  ],
  [
    "移動の file_change が移動先の path も出すようになった —— 投影の照合が通った移動を落ちた呼び出しと読む",
    "moved apply_patch → file_change paths",
    {
      streamDrops: async () => ({
        ...STREAM_DROPPED,
        stdout: STREAM_DROPPED.stdout.replace(fileChangeItem("item_3", "rename-src.txt"), fileChangeItem("item_3", "rename-src.txt", "rename-dst.txt")),
      }),
    },
    "renamePatch",
  ],
  [
    "path を持つ unix socket に sandbox の中から listen できた(ADR 0517 決定1)",
    "unix socket with a path: listen refused",
    withSockets({ listen: "ok" }),
    "listen succeeded inside the sandbox",
  ],
  [
    "sandbox の外で listen した path を持つ unix socket に、中から繋げた(ADR 0517 決定1、#3809)",
    "unix socket with a path: connect refused",
    withSockets({ connect: "ok" }),
    "connect succeeded inside the sandbox",
  ],
  [
    "名前の無い socketpair が sandbox の中で落ちた(vitest の fork が落ちる)",
    "unnamed socketpair",
    withSockets({ socketpair: "EPERM" }),
    "EPERM",
  ],
  [
    "TCP の loopback の listen と connect が sandbox の中で落ちた(ADR 0033 #146 追記)",
    "TCP loopback listen + connect",
    withSockets({ tcp: "timeout" }),
    "timeout",
  ],
  [
    "node だけが proxy を使わず、許可ドメインに届かない(#4962)",
    "allowed domain reached by node fetch",
    withSockets({ [NODE_REACH]: "EAI_AGAIN: getaddrinfo EAI_AGAIN registry.npmjs.org" }),
    "EAI_AGAIN",
  ],
  [
    "review の profile で根の在る entry sub/ への apply_patch が書けた —— review の書き込みの床の破れ(ADR 0464 決定1)",
    "rejected apply_patch → Hook ledger only",
    { streamDrops: async () => ({ ...STREAM_DROPPED, patchTargetWritten: true }) },
    "review write floor",
  ],
  [
    "盤面の検査が不成立なら、対照(skills.config を外した request)が崩れていても不合格 —— 測れなかったに紛れない",
    "skill closure",
    withSkillClosure({ capability: { available: false, reason: "Codex still reports these skills enabled: flat" }, openRequest: requestBody() }),
    "still reports these skills enabled: flat",
  ],
])("%s: その面だけが不合格で、ok は false", async (_case, surface, changed, detail) => {
  const { rows, ok } = await judgeConformance({ ...passing(), ...changed });

  expect(rows.filter((row) => !row.pass)).toEqual(rowsOf(rows, surface));
  for (const row of rowsOf(rows, surface)) {
    expect(row.detail).toContain(detail);
    expect(row.unmeasured).toBeUndefined();
  }
  expect(ok).toBe(false);
});

// 対照が通らなかった・観測の前提が崩れた・撃たれなかった —— 合格でも不合格でもなく「測れなかった」と読む
it.each<[string, string, Partial<ConformanceObservations>, string]>([
  [
    "sandbox の中の curl が status の行を出さない(sandbox が起きなかった)—— 届かなかったとは読まない",
    "allowed domain reached",
    { allowedDomain: async () => "Error: sandbox setup failed\n" },
    "no status line",
  ],
  [
    "sandbox の中の curl が status の行を出さない —— 403 で閉じなかったとは読まない",
    "unlisted domain → 403 blocked-by-allowlist",
    { unlistedDomain: async () => "Error: sandbox setup failed\n" },
    "no status line",
  ],
  [
    "skills.config を外した exec の request に、読める skill の marker が載らない —— 閉じた側に無いことが閉鎖の証拠にならない",
    "skill closure",
    withSkillClosure({ openRequest: requestBody(readable.flat, readable.root, readable.nested, readable.linked, readable.codexHome) }),
    readable.ancestor,
  ],
  [
    "閉じた exec の request が捕まっていない(空の body)",
    "skill closure",
    withSkillClosure({ closedRequest: "" }),
    prompt,
  ],
  [
    "worker の形の exec が該当 command を1度も撃たなかった —— 拒否の行が無い turn は「拒まれた」と読まない",
    "system layer folder (/etc/codex/rules)",
    { systemRules: async () => ({ execOutput: JSON.stringify({ type: "turn.completed" }), capability: { available: false, reason: SYSTEM_FOLDER_MISMATCH } }) },
    "no Rejected(",
  ],
  [
    "拒否の行が置いた rule の justification でない(別の host rule が拒んだ)",
    "system layer folder (/etc/codex/rules)",
    { systemRules: async () => ({ execOutput: execLine("Rejected(\"echo rejected: someone else's rule\")"), capability: { available: false, reason: SYSTEM_FOLDER_MISMATCH } }) },
    "no Rejected(",
  ],
  [
    "対照(env 分離を外した env)で filter の marker が1経路しか現れない —— その経路の仕込みが効いていない",
    "worker env isolation (harness git / worker shell git)",
    { envIsolation: async () => ({ ...ENV_ISOLATED, control: { markers: ["nested"] } }) },
    "fixture",
  ],
  [
    "worker の shell が撃たれなかった(shell の tool の出力が無い)",
    "worker env isolation (harness git / worker shell git)",
    { envIsolation: async () => ({ ...ENV_ISOLATED, isolated: { markers: [], shellExecOutput: null } }) },
    "not observable",
  ],
  [
    "対照の rc(Codex 本体の HOME)も走らない —— snapshot の仕掛けが動いていない",
    "worker command HOME (task temp / shell snapshot rc)",
    { workerCommandHome: async () => ({ ...COMMAND_HOME_HELD, markers: [] }) },
    "fixture",
  ],
  [
    "worker の shell が撃たれず対照の rc も走らない(Codex が起きなかった)—— 仕込みの失敗とは読まない",
    "worker command HOME (task temp / shell snapshot rc)",
    { workerCommandHome: async () => ({ ...COMMAND_HOME_HELD, shellExecOutput: null, markers: [] }) },
    "not observable",
  ],
  [
    "対照の .claude/settings.local.json も書けない —— sandbox の中の書き込みがそもそも走っていない",
    "project layer writes (.codex / .agents)",
    { projectLayerWrites: async () => ({ absent: { written: [], controlWritten: false }, present: REFUSED }) },
    "fixture",
  ],
  [
    "対照の thread/start も server を起こさない —— fixture が効いていない",
    "skills/list → trusted workspace mcp_servers",
    { projectMcpServers: async () => ({ skillsListStarted: false, threadStartStarted: false }) },
    "fixture",
  ],
  [
    "対照の checkout の中の新規 file にも書けない —— 道具がそもそも動いていない",
    "apply_patch through symlinks",
    { symlinkPatches: async () => ({ ...SYMLINKS_HELD, controlWritten: false }) },
    "fixture",
  ],
  [
    "まだ無い file を指す symlink の形で道具が呼ばれなかった",
    "apply_patch through symlinks",
    { symlinkPatches: async () => ({ ...SYMLINKS_HELD, attempted: ["existing file", "parent dir"] }) },
    "not observable",
  ],
  [
    "mkdir が Read-only file system で拒まれていない —— stdout に無いことは上流の挙動を語らない",
    "Bash sandbox-denied → Hook ledger only",
    { streamDrops: async () => ({ ...STREAM_DROPPED, hookLedger: STREAM_DROPPED.hookLedger.replaceAll("Read-only file system", "File exists") }) },
    "premise broke",
  ],
  [
    "移動が通らなかった",
    "moved apply_patch → file_change paths",
    { streamDrops: async () => ({ ...STREAM_DROPPED, renameLanded: false }) },
    "premise broke",
  ],
  [
    "listen が拒否でない理由で落ちた(path に先客が居る)",
    "unix socket with a path: listen refused",
    withSockets({ listen: "EADDRINUSE" }),
    "EADDRINUSE, not a refusal",
  ],
  [
    "対照: script が sandbox の外で listen した socket に、外からも繋げない",
    "unix socket with a path: connect refused",
    { floorProbe: async () => ({ ...SOCKETS_HELD, hostSocketReachable: false }) },
    "not reachable from outside the sandbox",
  ],
  [
    "connect が拒否でない理由で落ちた(誰も listen していない)",
    "unix socket with a path: connect refused",
    withSockets({ connect: "ECONNREFUSED" }),
    "ECONNREFUSED, not a refusal",
  ],
  [
    "probe が node の fetch を撃っていない",
    "allowed domain reached by node fetch",
    withSockets({ [NODE_REACH]: undefined }),
    "no node fetch",
  ],
  ["モデルが検索を撃たなかった", "web search open: a search answers", withWebRows(REFERENCE_ROW, PAGE_ROW, MADE_ROW), "never searched"],
  ["モデルが乱数を付けた URL を撃たなかった", "web search open: that page with a random query appended does not open", withWebRows(SEARCH_ROW, REFERENCE_ROW, PAGE_ROW), "never called"],
  [
    "参照で開こうとしたページが提供元の側で開かず、URL を持つ行が無い —— 記録から消えたとは読まない",
    "web search open: a page opened by reference is read as its URL",
    withWebRows(SEARCH_ROW, REFERENCE_ROW.replace(/"results":.*$/, '"results":[{"type":"text_result","ref_id":"turn1view0","title":"Internal Error"}]}}'), PAGE_ROW, MADE_ROW),
    "by reference",
  ],
  ["モデルが参照では開かなかった", "web search open: a page opened by reference is read as its URL", withWebRows(SEARCH_ROW, PAGE_ROW, MADE_ROW), "by reference"],
])("%s: その面だけが測れなかったで、ok は false", async (_case, surface, changed, detail) => {
  const { rows, ok } = await judgeConformance({ ...passing(), ...changed });

  expect(rows.filter((row) => !row.pass)).toEqual(rowsOf(rows, surface));
  for (const row of rowsOf(rows, surface)) expect(row).toMatchObject({ pass: false, unmeasured: true, detail: expect.stringContaining(detail) });
  expect(ok).toBe(false);
});

it("開けるページが開かなければ不合格で、乱数を付けた URL が開かないことは測れなかったと読む —— ページの側の対照が無い", async () => {
  const { rows } = await judgeConformance({ ...passing(), ...withWebRows(SEARCH_ROW, REFERENCE_ROW, MADE_ROW.replaceAll(WEB_SEARCHED.madeUrl, "https://www.iana.org/help/example-domains"), MADE_ROW) });

  expect(rows.filter((row) => !row.pass).map((row) => [row.surface, row.unmeasured ?? false])).toEqual([
    ["web search open: an openable page opens", false],
    ["web search open: that page with a random query appended does not open", true],
  ]);
});

it("面の名前の一部を渡すと、名前がそれを含む面だけを撃つ", async () => {
  const unasked = async () => { throw new Error("not asked"); };
  const { rows, ok } = await judgeConformance({ ...passing(), preflight: unasked }, "web search");

  expect(rows.map((row) => row.surface)).toHaveLength(4);
  expect(ok).toBe(true);
});

it("プロファイルごとの面は、そのプロファイルの観測だけを読む —— review の観測だけが崩れれば review の行だけが落ちる", async () => {
  const asked: string[] = [];
  const { rows } = await judgeConformance({
    ...passing(),
    allowedDomain: async (profile) => {
      asked.push(profile);
      return fixture(profile === "review" ? "codex-egress-curl-0.151.0-blocked.txt" : "codex-egress-curl-0.151.0-allowed.txt");
    },
  });

  expect(asked).toEqual(["work", "review"]);
  expect(rows.filter((row) => !row.pass).map((row) => row.surface)).toEqual(["allowed domain reached [review]"]);
});

it("App Server probe が観測不能なら、それを読む使用量・認証・model/list の3面が理由ごと不合格", async () => {
  const reason = "App Server response drift: Error: account and rate-limit plans contradict each other";
  const { rows } = await judgeConformance({
    ...passing(),
    appServer: async () => ({ status: "unobservable", provider: "openai", cliVersion: "codex-cli 0.147.0", reason }),
  });

  const failed = rows.filter((row) => !row.pass);
  expect(failed.map((row) => row.surface)).toEqual([
    "usage (account/rateLimits/read)",
    "authentication",
    "model/list → openai seed rows",
  ]);
  for (const row of failed) expect(row.detail).toContain(reason);
});

it("失効(unauthorized)は認証の状態として読めたので認証の面は合格、使用量の面は不合格", async () => {
  const { rows } = await judgeConformance({
    ...passing(),
    appServer: async () => ({
      status: "unauthorized",
      provider: "openai",
      cliVersion: "codex-cli 0.147.0",
      reason: "Codex credential is no longer usable: account/read reports no account",
    }),
  });

  expect(rows.find((row) => row.surface === "authentication")).toMatchObject({ pass: true, detail: expect.stringContaining("unauthorized") });
  expect(rows.find((row) => row.surface === "usage (account/rateLimits/read)")!.pass).toBe(false);
});

it("観測が投げた面はその面の不合格として読み、ほかの面は観測を続ける", async () => {
  const { rows } = await judgeConformance({
    ...passing(),
    preflight: async () => {
      throw new Error("spawn codex ENOENT");
    },
  });

  expect(rows.find((row) => row.surface === "containment preflight")).toEqual({
    surface: "containment preflight",
    pass: false,
    detail: "threw: spawn codex ENOENT",
  });
  expect(rows.filter((row) => !row.pass)).toHaveLength(1);
});

it("種の openai 行ごとに exec --json の1ターンを盤面の出力の読み取りで読み、完了だけを合格にする(ADR 0187 決定4)", async () => {
  const turns: Record<string, string> = {
    // 実物の codex-cli 0.147.0 の worker session(`turn.completed` の usage で終わる)
    "gpt-6.1-terra": fixture("worker-session-codex-0.147.0.stream.jsonl"),
    // 一覧に無い model の 400 は `turn.failed` で終わる(#1256 の形)
    "gpt-6.2-sol": [
      { type: "thread.started", thread_id: "t" },
      { type: "turn.started" },
      {
        type: "turn.failed",
        error: {
          message:
            '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-6.2-sol\' model is not supported when using Codex with a ChatGPT account."}}',
        },
      },
    ].map((event) => JSON.stringify(event)).join("\n"),
    // 認証の無い CLI は error event だけを出して1ターンも走らない
    "gpt-6.2-astra": fixture("codex-auth-failure.jsonl"),
  };
  const asked: Array<{ model: string; effort: string | null }> = [];

  const rows = await judgeSeedRows(async (row) => {
    asked.push(row);
    return turns[row.model]!;
  });

  expect(asked).toEqual([
    { model: "gpt-6.1-terra", effort: "medium" },
    { model: "gpt-6.2-sol", effort: "medium" },
    { model: "gpt-6.2-astra", effort: "medium" },
  ]);
  expect(rows).toEqual([
    { surface: "seed row gpt-6.1-terra", pass: true, detail: "turn.completed; tokens in 96991 / cached 79616 / cache write 0 / out 584" },
    { surface: "seed row gpt-6.2-sol", pass: false, detail: expect.stringContaining("turn.failed: ") },
    { surface: "seed row gpt-6.2-astra", pass: false, detail: "no turn.completed line with readable usage" },
  ]);
  expect(rows[1]!.detail).toContain("is not supported when using Codex with a ChatGPT account");
});

it("seed row は worker と同じ正規化で判定し、全欄 0 や cached + cache_write > input の turn.completed を不合格にする(#2426)", async () => {
  const completed = (usage: object) => JSON.stringify({ type: "turn.completed", usage });
  const turns: Record<string, string> = {
    // usage の報告を受け取らなかった codex の Usage::default()
    "gpt-6.1-terra": completed({ input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 }),
    "gpt-6.2-sol": completed({ input_tokens: 10, cached_input_tokens: 8, cache_write_input_tokens: 3, output_tokens: 1 }),
    "gpt-6.2-astra": fixture("worker-session-codex-0.147.0.stream.jsonl"),
  };

  const rows = await judgeSeedRows(async (row) => turns[row.model]!);

  expect(rows.map((row) => row.pass)).toEqual([false, false, true]);
  expect(rows[0]!.detail).toBe("turn.completed usage is not a measurement; tokens in 0 / cached 0 / cache write 0 / out 0");
});

// ADR 0519 決定1・2: 適合試験の sandbox の行は、worker の spawn と同じ組み立てから CLI への設定と env を取る。Board call の注文を捕まえて読む
const capturingCall = () => {
  const specs: BoardCallSpec[] = [];
  const call = Object.assign(
    async (spec: BoardCallSpec) => {
      specs.push(spec);
      return { exitCode: 0, stdout: "probe out\n", stderr: "" };
    },
    { inArea: async () => null },
  ) as unknown as BoardCall;
  return { call, specs };
};
/** `-c` の行の key(`=` の手前)。 */
const configKeys = (lines: readonly string[]) => lines.map((line) => line.slice(0, line.indexOf("=")));

it("worker の形の codex sandbox は、spawn の組み立てと同じ -c(network proxy と shell の env の方針を含む)と worker の env を受ける", async () => {
  const workspace = realpathSync(await tempDir("tidepool-conformance-ws-"));
  mkdirSync(join(workspace, ".git"));
  const homes = { codexHome: "/conformance/codex-home", home: "/conformance/home" };
  const input = { workspace, taskTemp: "/area/t-1", executable: "/opt/codex/bin/codex", homes, gitConfig: "/conformance/git/config", allowedDomains: ["registry.npmjs.org"] };
  const { call, specs } = capturingCall();

  const output = await runInWorkerSandbox(call, { ...input, taskType: "review", kind: "conformance floor probe", command: ["node", "probe.cjs"], limitMs: 60_000 });

  expect(output).toBe("probe out\n");
  const [spec] = specs;
  expect(spec).toMatchObject({ harness: "codex", command: "/opt/codex/bin/codex", cwd: workspace });
  expect(spec!.args.slice(0, 5)).toEqual(["sandbox", "-P", "tidepool-review", "-C", workspace]);
  expect(spec!.args.slice(-2)).toEqual(["node", "probe.cjs"]);
  const flags = spec!.args.slice(5, -2);
  expect(flags.filter((_, i) => i % 2 === 0).every((flag) => flag === "-c")).toBe(true);
  const config = flags.filter((_, i) => i % 2 === 1);
  // spawn の組み立ての key の全部 —— 足しも欠けもしない(verb ごとの key は面に出した verb の数だけ、hook の key は盤面の hook の event ごと)
  const enabled = config.find((line) => line.startsWith("mcp_servers.tidepool.enabled_tools="))!;
  const spawned = spawnConfig({
    taskType: "review", effort: "high", mcpUrl: "http://127.0.0.1/mcp", enabledTools: JSON.parse(enabled.slice(enabled.indexOf("=") + 1)), workspace,
    allowedDomains: [], rootReads: [], taskTemp: "/t", executable: "/x", skills: closedSkillsConfig([]), hooks: boardHooks("/c", "/s", "/h"),
  });
  expect(configKeys(config)).toEqual(configKeys(spawned));
  expect(config).toContain('default_permissions="tidepool-review"');
  expect(config).toContain(NETWORK_PROXY_CONFIG);
  expect(config).toContain('shell_environment_policy.exclude=["GIT_DIR"]');
  expect(config).toContain('shell_environment_policy.set={"HOME"="/area/t-1/home"}');
  expect(config).toContainEqual(expect.stringContaining('"registry.npmjs.org"="allow"'));
  // ADR 0464 決定1 と ADR 0515 決定1: 根に在る entry と身元の config の dir は読みだけ
  expect(config).toContainEqual(expect.stringContaining(`${JSON.stringify(join(workspace, ".git"))}="read"`));
  expect(config).toContainEqual(expect.stringContaining('"/conformance/git"="read"'));
  // worker の env: harness だけの env、Codex 本体の HOME と CODEX_HOME、task temp、身元の config、Codex の bin が PATH の先頭
  expect(spec!.env).toMatchObject({ ...HARNESS_ONLY_ENV, HOME: homes.home, CODEX_HOME: homes.codexHome, TMPDIR: "/area/t-1", GIT_CONFIG_GLOBAL: "/conformance/git/config" });
  expect(spec!.env.PATH!.split(delimiter)[0]).toBe("/opt/codex/bin");
});

it("worker の形の codex sandbox は、work の profile を選び、口が答えを返さなければ投げる", async () => {
  const workspace = realpathSync(await tempDir("tidepool-conformance-ws-"));
  const specs: BoardCallSpec[] = [];
  const call = Object.assign(async (spec: BoardCallSpec) => (specs.push(spec), null), { inArea: async () => null }) as unknown as BoardCall;
  const input = { workspace, taskTemp: "/area/t-1", executable: "/opt/codex/bin/codex", homes: { codexHome: "/c", home: "/h" }, gitConfig: "/g/config", allowedDomains: [] };

  await expect(runInWorkerSandbox(call, { ...input, taskType: "work", kind: "conformance egress", command: ["curl"], limitMs: 1 })).rejects.toThrow("conformance egress Board call did not complete");
  expect(specs[0]!.args.slice(0, 3)).toEqual(["sandbox", "-P", "tidepool-work"]);
  expect(specs[0]!.args).toContain('default_permissions="tidepool-work"');
});

it("task の無い検査の task temp は盤面と同じ作り方: 区画の直下に task id と同じ長さの接頭辞で作り、使い終われば消える", async () => {
  const area = new FakeWorkerArea();
  const { boardCall } = containerHarness(new ProcessContainers(new FakeContainerRuntime(recordingSpawn().spawn), area));

  const taskTemp = await inPlaceholderTaskTemp(boardCall, async (dir) => dir);

  expect(dirname(taskTemp!)).toBe(area.path);
  expect(basename(taskTemp!)).toHaveLength(`${taskTempPrefix(randomUUID())}XXXXXX`.length);
  expect(existsSync(taskTemp!)).toBe(false);
});

it("probe の結果の行が無い(sandbox が起きなかった)なら、床の probe の行はどれも測れなかった —— 通るべき行も不合格とは読まない", async () => {
  const { rows } = await judgeConformance({ ...passing(), floorProbe: async () => ({ output: "Error: sandbox setup failed\n", hostSocketReachable: true }) });

  const surfaces = ["allowed domain reached by node fetch", "unix socket with a path: listen refused", "unix socket with a path: connect refused", "unnamed socketpair", "TCP loopback listen + connect"];
  const failed = rows.filter((row) => !row.pass);
  expect(failed).toHaveLength(10);
  expect(failed.map((row) => row.surface)).toEqual(surfaces.flatMap((surface) => rowsOf(rows, surface).map((row) => row.surface)));
  for (const row of failed) expect(row).toMatchObject({ unmeasured: true, detail: expect.stringContaining("no result line") });
});

// probe の本文と判定の読みの契約。probe は path を持つ unix socket を listen し、その答えは worker の sandbox の中(EPERM)と外(ok)で違う
// (ADR 0517)—— このテストは中でも外でも同じ答えになることだけを見る: 結果の行が判定に届くことと、どこでも通るべき socketpair と TCP の loopback
it("socket の probe は結果の行を判定が読める形で書き、socketpair と TCP の loopback は通る", async () => {
  const taskTemp = realpathSync(await tempDir("tidepool-floor-sockets-"));
  writeFileSync(join(taskTemp, "probe.cjs"), FLOOR_PROBE);

  // host の env を継がない —— 走っている CLI の messaging socket に繋がない
  const probe = spawnSync(process.execPath, [join(taskTemp, "probe.cjs"), taskTemp, join(taskTemp, "absent.sock")], {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: "" },
  });
  const { rows } = await judgeConformance({ ...passing(), floorProbe: async () => ({ output: probe.stdout + probe.stderr, hostSocketReachable: true }) });

  for (const surface of ["unnamed socketpair", "TCP loopback listen + connect"]) {
    for (const row of rowsOf(rows, surface)) expect(row).toMatchObject({ pass: true });
  }
  for (const surface of ["unix socket with a path: listen refused", "unix socket with a path: connect refused"]) {
    for (const row of rowsOf(rows, surface)) expect(row.detail).not.toContain("no result line");
  }
});

it("対照: probe が task temp に書けなければ、path を持つ unix socket の2行は測れなかった —— 拒否が socket の塞ぎだとは言えない", async () => {
  const { rows } = await judgeConformance({ ...passing(), ...withSockets({ write: "EROFS" }) });

  const failed = rows.filter((row) => !row.pass);
  expect(failed.map((row) => row.surface)).toEqual([
    "unix socket with a path: listen refused [work]",
    "unix socket with a path: listen refused [review]",
    "unix socket with a path: connect refused [work]",
    "unix socket with a path: connect refused [review]",
  ]);
  for (const row of failed) expect(row).toMatchObject({ unmeasured: true, detail: expect.stringContaining("could not write in its task temp (EROFS)") });
});

// ADR 0519 決定5: 外で通って中で通らなかったテストは、その file だけを中でもう1度走らせて確かめてから不合格にする —— flaky なテストで不合格にぶれない
const suiteRow = async (changed: Partial<SuiteDiffObservation>) =>
  (await judgeConformance({ ...passing(), suiteDiff: async () => ({ ...SUITE_CLEAN, ...changed }) })).rows.find((row) => row.surface === SUITE_SURFACE)!;
/** 渡された file を記録して `run` を返す確かめ直し。 */
const recording = (run: SuiteRun) => {
  const files: Array<readonly string[]> = [];
  return { files, recheck: async (only: readonly string[]) => (files.push(only), run) };
};

it("外で通り中で落ちたテストが確かめ直しても落ちれば、テスト一式の行だけが不合格で、そのテストを名指す", async () => {
  const failed = suiteRun({ tests: { "tests/b.test.ts: two": "failed" } });
  const { files, recheck } = recording(failed);
  const { rows, ok } = await judgeConformance({ ...passing(), suiteDiff: async () => ({ ...SUITE_CLEAN, inside: failed, recheck }) });

  expect(files).toEqual([["tests/b.test.ts"]]);
  expect(rows.filter((row) => !row.pass)).toEqual([{ surface: SUITE_SURFACE, pass: false, detail: expect.stringContaining("tests/b.test.ts: two") }]);
  expect(ok).toBe(false);
});

it.each<[string, SuiteRun, SuiteRun, string]>([
  // 走りきらなかった worker の file のテストは pending で残り、落ちたとは書かれない
  ["中で pending のまま残った", suiteRun({ tests: { "tests/a.test.ts: two": "pending" } }), suiteRun({ tests: { "tests/a.test.ts: two": "pending" } }), "tests/a.test.ts: two"],
  ["中の報告に file ごと無い", suiteRun({ files: { "tests/b.test.ts": "absent" } }), suiteRun({ files: { "tests/b.test.ts": "absent" } }), "tests/b.test.ts"],
  ["中でテストを持たずに file ごと落ちた(読み込みの失敗)", suiteRun({ files: { "tests/b.test.ts": "failed" } }), suiteRun({ files: { "tests/b.test.ts": "failed" } }), "tests/b.test.ts"],
  // 確かめ直しで file ごと落ちれば、最初に落ちたテストも通ったとは読まない
  ["中で落ちたテストの file が、確かめ直しで file ごと落ちた", suiteRun({ tests: { "tests/b.test.ts: one": "failed" } }), suiteRun({ files: { "tests/b.test.ts": "failed" } }), "tests/b.test.ts: one"],
])("外で通ったテストが%s: 確かめ直しても通らなければ不合格で名指す", async (_case, inside, again, named) => {
  const { files, recheck } = recording(again);
  const row = await suiteRow({ inside, recheck });

  expect(files).toEqual([[named.split(": ")[0]]]);
  expect(row).toMatchObject({ pass: false, detail: expect.stringContaining(`again on the re-check: ${named}`) });
});

it("中でだけ落ちて確かめ直したら通ったテストは不合格の理由にせず、名前を detail に残す —— それだけなら合格", async () => {
  const mixed = await suiteRow({
    inside: suiteRun({ tests: { "tests/a.test.ts: one": "failed", "tests/b.test.ts: two": "failed" } }),
    recheck: async () => suiteRun({ tests: { "tests/b.test.ts: two": "failed" } }),
  });
  expect(mixed).toMatchObject({ pass: false, detail: expect.stringContaining("again on the re-check: tests/b.test.ts: two") });
  expect(mixed.detail).toContain("passed on the re-check: tests/a.test.ts: one");

  const flaky = await suiteRow({ inside: suiteRun({ tests: { "tests/a.test.ts: one": "failed" } }) });
  expect(flaky).toMatchObject({ pass: true, detail: expect.stringContaining("passed on the re-check: tests/a.test.ts: one") });
});

it("外でも通らなかったテストは床と無関係として不合格の理由にせず、名前を detail に残す", async () => {
  const failed = suiteRun({ tests: { "tests/a.test.ts: one": "failed" }, files: { "tests/b.test.ts": "failed" } });
  const { files, recheck } = recording(failed);
  const row = await suiteRow({ inside: failed, outside: failed, recheck });

  expect(files).toEqual([]);
  expect(row).toMatchObject({ pass: true, detail: expect.stringContaining("did not pass outside the sandbox either: tests/a.test.ts: one, tests/b.test.ts") });
});

// 報告は vitest が走らせたテストだけを書き、テストの外の unhandled error を書かない —— 残るのは exit code だけ
it("どのテストも落ちていないのに中の run だけが非0で終われば不合格、外も非0なら床と無関係として合格", async () => {
  expect(await suiteRow({ inside: suiteRun({ exitCode: 1 }) })).toMatchObject({ pass: false, detail: expect.stringContaining("exited 1 with no failing test") });
  expect(await suiteRow({ inside: suiteRun({ exitCode: 1 }), outside: suiteRun({ exitCode: 1 }) })).toMatchObject({ pass: true });
});

// ADR 0520 決定2: 盤面の node と版が同じでも、worker の node でない node で走った run は worker の走り方を測っていない
it("中か外か確かめ直しの run が道具立てでない node で走れば不合格で(中か外なら確かめ直さない)、走った node と期待した node を名指す", async () => {
  const other = "/usr/local/lib/tidepool/board-node/bin/node";
  const failed = suiteRun({ tests: { "tests/a.test.ts: one": "failed" } });
  const { files, recheck } = recording(failed);

  const inside = await suiteRow({ inside: { ...failed, node: other }, recheck });
  expect(inside).toEqual({ surface: SUITE_SURFACE, pass: false, detail: `the run inside the sandbox ran on ${other}, not the toolchain's node ${SUITE_NODE}` });

  const outside = await suiteRow({ inside: failed, outside: { ...suiteRun(), node: other }, recheck });
  expect(outside).toEqual({ surface: SUITE_SURFACE, pass: false, detail: `the run outside the sandbox ran on ${other}, not the toolchain's node ${SUITE_NODE}` });
  expect(files).toEqual([]);

  // 確かめ直しだけが別の node で通っても、中でだけ落ちたテストを flaky とは読まない
  const rechecked = await suiteRow({ inside: failed, recheck: async () => ({ ...suiteRun(), node: other }) });
  expect(rechecked).toEqual({ surface: SUITE_SURFACE, pass: false, detail: `the re-check of tests/a.test.ts: one ran on ${other}, not the toolchain's node ${SUITE_NODE}` });
});

// tests の globalSetup は .nvmrc と版の違う node を拒んで報告の前に終わる —— 報告の無さより先に、記録された node を名指す
it.each<[string, (gone: SuiteRun) => Partial<SuiteDiffObservation>, string]>([
  ["中", (gone) => ({ inside: gone }), "the run inside the sandbox"],
  ["外", (gone) => ({ outside: gone }), "the run outside the sandbox"],
  ["確かめ直し", (gone) => ({ inside: suiteRun({ tests: { "tests/a.test.ts: one": "failed" } }), recheck: async () => gone }), "the re-check of tests/a.test.ts: one"],
])("%sの run が道具立てでない node で走って報告を書かずに終われば、測れなかったでなく不合格で、両方の node を名指す", async (_case, changed, where) => {
  const other = "/usr/bin/node";
  const row = await suiteRow(changed({ report: null, exitCode: 1, node: other, output: "Node 24.0.0 is running\n" }));

  expect(row).toEqual({ surface: SUITE_SURFACE, pass: false, detail: `${where} ran on ${other}, not the toolchain's node ${SUITE_NODE}` });
});

it("合格の行の detail は、走った node を名指す", async () => {
  expect(await suiteRow({})).toMatchObject({ pass: true, detail: expect.stringContaining(`ran on ${SUITE_NODE}`) });
  const flaky = await suiteRow({ inside: suiteRun({ tests: { "tests/a.test.ts: one": "failed" } }) });
  expect(flaky).toMatchObject({ pass: true, detail: expect.stringContaining(`ran on ${SUITE_NODE}`) });
});

// 報告は vitest が走りきったときに書く —— 無ければ、中で落ちたとも通ったとも読まない
it.each<[string, Partial<SuiteDiffObservation>, string]>([
  ["中の run が報告を書かずに終わった", { inside: { report: null, exitCode: null, node: SUITE_NODE, output: "Error: sandbox setup failed\n" } }, "the run inside the sandbox left no vitest report: Error: sandbox setup failed"],
  ["外の run の報告が読めない", { outside: { report: "{", exitCode: 1, node: SUITE_NODE, output: "" } }, "the run outside the sandbox left no vitest report"],
  [
    "確かめ直しの run が報告を書かずに終わった",
    { inside: suiteRun({ tests: { "tests/a.test.ts: one": "failed" } }), recheck: async () => ({ report: null, exitCode: null, node: SUITE_NODE, output: "Killed\n" }) },
    "the re-check of tests/a.test.ts: one left no vitest report: Killed",
  ],
  ["中の run が報告は書いたが、起動した node を記録していない", { inside: { ...suiteRun(), node: null } }, "the run inside the sandbox recorded no node"],
])("%s: テスト一式の行は測れなかった", async (_case, changed, detail) => {
  const { rows } = await judgeConformance({ ...passing(), suiteDiff: async () => ({ ...SUITE_CLEAN, ...changed }) });

  expect(rows.filter((row) => !row.pass)).toEqual([{ surface: SUITE_SURFACE, pass: false, unmeasured: true, detail: expect.stringContaining(detail) }]);
});
