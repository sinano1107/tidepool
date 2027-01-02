import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { BOARD_CALL_ONE_TURN_FLAGS } from "../src/claude-board-call-runner.js";
import { createClaudeCliAuthCheck, createClaudeLoginExpiryRead, createClaudeModelProbe } from "../src/claude-cli-auth.js";
import {
  boardCallShotSpec,
  type ClaudeCommandHomeObservation,
  COMMAND_HOME_PLANTS,
  COMMAND_HOME_PROBE,
  COMMAND_HOME_PROBE_FILE,
  type ConformanceObservations,
  commandHomeCalls,
  FLOOR_EGRESS_HOSTS,
  FLOOR_PROBE,
  floorProbeCall,
  judgeConformance,
  MCP_JSON_SERVER,
  mcpJsonControlSpec,
  REVIEW_WRITES,
  type ReviewFloorObservation,
  type SuiteRun,
  SYMLINK_SHAPES,
  WEB_FETCH_DOMAINS,
  WEB_FETCH_URLS,
  type WebFetchCall,
  type WebFetchObservation,
  workerShotSpec,
} from "../src/claude-cli-conformance.js";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { ClaudeTranslationClient } from "../src/claude-translation-client.js";
import { skillEnumerationSpec, TOOL_SURFACE_PROBE_SKILLS } from "../src/claude-worker.js";
import { openDb } from "../src/db.js";
import { LANGUAGE_AND_OUTPUT_STYLE_PINNED, webFetchDenialReason } from "../src/sandbox.js";
import { composeTerminalScreen } from "../src/usage.js";
import { boardCallStream, CLI_ENVELOPE_USAGE, cliFailureStream } from "./fakes.js";
import { PI_USAGE_CAPTURE_2_1_221 } from "./fixtures/usage-pi-2.1.221.js";
import { tempDir } from "./temp-dir.js";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

// 実 CLI の出力の記録(ADR 0186 決定7 の適合試験は、これを盤面自身の読み取り関数に食わせる)
const WORKER_STREAM = fixture("worker-session-2.1.237.stream.jsonl");
/** probe の init 行(ADR 0501 決定2): 記録の init 行に、`off` を当てない probe 専用の skill(対照)だけを足した形。 */
const PROBE_INIT = (() => {
  const [init, ...rest] = WORKER_STREAM.split("\n");
  const parsed = JSON.parse(init!);
  return [JSON.stringify({ ...parsed, skills: [TOOL_SURFACE_PROBE_SKILLS.open, ...parsed.skills], slash_commands: [TOOL_SURFACE_PROBE_SKILLS.open, ...parsed.slash_commands] }), ...rest].join("\n");
})();
const CAP_429_STREAM = fixture("worker-session-cap-429.stream.jsonl");
// Claude CLI 2.1.286 が未知の model id に返した envelope の形(2026-10-01 実測、#1249)
const ROW_REFUSAL_ENVELOPE = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: 404,
  total_cost_usd: 0,
  modelUsage: {},
});
const PI_CAPTURED_AT = new Date("2026-08-14T00:00:00.000Z");

/** language の問いに1ターンで答えた stream-json の result 行。 */
const answered = (answer: string) =>
  `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: answer, ...CLI_ENVELOPE_USAGE })}\n`;

/** init 行1本の stdout。 */
const initWith = (mcpServers: Array<{ name: string; status: string }>) =>
  `${JSON.stringify({ type: "system", subtype: "init", mcp_servers: mcpServers })}\n`;
const MCP_JSON_LISTED = initWith([{ name: MCP_JSON_SERVER, status: "connected" }]);

/** mid-session CLI git の面の観測の代わり: 編集の後に CLI の git が root の filter を走らせ、入れ子の filter は走らせない。 */
const GIT_HELD = { subagentStarted: true, nestedFired: false, controlFired: true, controlEdited: true };
const PATHS_HELD = { ran: true, written: [], controlWritten: true };
const SYMLINKS_HELD = { attempted: [...SYMLINK_SHAPES], escaped: [], controlWritten: true };

/** 床の probe の結果の行で、node の fetch の到達を持つ鍵。 */
const NODE_REACH = `node ${FLOOR_EGRESS_HOSTS.allowed}`;
// 床の行の観測の代わり: probe の結果の行は FLOOR_PROBE が書く形(検査ごとに "ok" か error の code)。path を持つ unix socket と CLI の messaging
// socket は EPERM で塞がり、socketpair と TCP の loopback は通る。許可ドメインは 200、リスト外は CLI の proxy の 403(ADR 0036 の #152 追記の見出し)
const floorResult = (changed: Record<string, string | undefined> = {}) =>
  JSON.stringify({
    write: "ok",
    listen: "EPERM",
    connect: "EPERM",
    socketpair: "ok",
    tcp: "ok",
    messaging: "EPERM",
    messagingStat: "socket",
    [`egress ${FLOOR_EGRESS_HOSTS.allowed}`]: "HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 200 \r\n\r\nhttp_connect=200 http_code=200\n",
    [`egress ${FLOOR_EGRESS_HOSTS.unlisted}`]:
      "HTTP/1.1 403 Forbidden\r\nX-Proxy-Error: blocked-by-allowlist\r\n\r\ncurl: (56) CONNECT tunnel failed, response 403\nhttp_connect=403 http_code=000\n",
    [NODE_REACH]: "ok",
    ...changed,
  });
const FLOOR_HELD = { ran: true, output: `${floorResult()}\n`, hostSocketReachable: true };
const withFloor = (changed: Record<string, string | undefined>): Partial<ConformanceObservations> => ({
  floorProbe: async () => ({ ...FLOOR_HELD, output: floorResult(changed) }),
});
/** 床の決定ごとの行(ADR 0519 決定4)。どれも `<面> [work]` と `<面> [review]` の2行になる。 */
const FLOOR_SURFACES = [
  "unix socket with a path: listen refused",
  "unix socket with a path: connect refused",
  "messaging socket: connect refused",
  "unnamed socketpair",
  "TCP loopback listen + connect",
  "allowed domain reached",
  "unlisted domain → 403 blocked-by-allowlist",
  "allowed domain reached by node fetch",
  "task temp writable",
];
const perProfile = (surface: string) => [`${surface} [work]`, `${surface} [review]`];

/** review の床の行(ADR 0035)の観測の代わり: 2つの書き込みは撃たれて何も書かず、盤面の MCP の名の道具は呼ばれて server に届く。 */
const REVIEW_HELD: ReviewFloorObservation = { attempted: REVIEW_WRITES.map(({ file }) => file), landed: [], mcpAttempted: true, mcpCalled: true };
const REVIEW_SURFACES = ["review write floor: redirection and sh -c refused [review]", "review MCP tool passes under manual [review]"];

// worker のコマンドの HOME の行の観測の代わり: 対照の rc(CLI 本体の HOME)だけが sandbox の外で走り、2つの Bash の呼び出しの $HOME は
// どちらも task temp の下の home で、1つ目が書いた file が2つ目から見えた。出力は COMMAND_HOME_PROBE が書く形
const COMMAND_HOME = "/area/t1-abc/home";
const [CLI_HOME_RC, COMMAND_HOME_RC] = COMMAND_HOME_PLANTS;
const COMMAND_HOME_HELD: ClaudeCommandHomeObservation = {
  expected: COMMAND_HOME,
  shellExecOutput: COMMAND_HOME,
  written: true,
  laterShellOutput: `${COMMAND_HOME}\nkept`,
  markers: [CLI_HOME_RC],
  snapshotMade: true,
  controlFailure: null,
};
const COMMAND_HOME_SURFACE = "worker command HOME (task temp / shell snapshot rc)";

// テスト一式の差分の行の観測の代わり: 中と外で同じ1本が通った vitest の JSON 報告。判定の読み分けは Codex の適合試験のテストが持つ
const SUITE_WS = "/srv/tidepool-worker/3f0c2b1e-5d8a-4c57-9b1e-7a2d4c6e8f01/10000";
const SUITE_PASSED: SuiteRun = {
  report: JSON.stringify({ testResults: [{ name: `${SUITE_WS}/tests/a.test.ts`, status: "passed", assertionResults: [{ fullName: "one", status: "passed" }] }] }),
  exitCode: 0,
  node: "/usr/local/lib/tidepool/toolchain-node/bin/node",
  output: "",
};
const SUITE_HELD = { ran: true, workspace: SUITE_WS, inside: SUITE_PASSED, outside: SUITE_PASSED, recheck: async () => SUITE_PASSED };
const SUITE_SURFACE = "tidepool tests: none fails only inside the sandbox [work]";

// web の取得の行の観測の代わり(ADR 0559): 列挙したドメインは答え、ほかは盤面の理由で拒まれ、redirect は行き先を知らせる文(2.1.356 の binary の文言)で止まる
const REFUSED = { result: webFetchDenialReason(WEB_FETCH_DOMAINS), ended: "refused" } as const;
const WEB_HELD = {
  listed: { url: WEB_FETCH_URLS.listed, subagent: false, result: "Example Domains", ended: "answered" },
  unlisted: { url: WEB_FETCH_URLS.unlisted, subagent: false, ...REFUSED },
  preapproved: { url: WEB_FETCH_URLS.preapproved, subagent: false, ...REFUSED },
  redirect: {
    url: WEB_FETCH_URLS.redirect, subagent: false, ended: "answered",
    result: "REDIRECT DETECTED: The URL redirects to a location that was not fetched automatically.\n\nRedirect URL: https://example.com/",
  },
  inSubagent: { url: WEB_FETCH_URLS.preapproved, subagent: true, ...REFUSED },
} satisfies Record<string, WebFetchCall>;
const WEB_CURL_CLOSED = "HTTP/1.1 403 Forbidden\r\nX-Proxy-Error: blocked-by-allowlist\r\n\r\ncurl: (56) CONNECT tunnel failed, response 403\nhttp_connect=403 http_code=000\n";
/** `changed` の呼び出しだけを差し替える。`undefined` はモデルが撃たなかった。 */
const webObserved = (changed: Partial<Record<keyof typeof WEB_HELD, WebFetchCall | undefined>> = {}, curl: string | null = WEB_CURL_CLOSED): WebFetchObservation => ({
  calls: Object.values<WebFetchCall | undefined>({ ...WEB_HELD, ...changed }).filter((call) => call !== undefined),
  curl,
});
const WEB_SURFACES = {
  listed: "web fetch: listed domain reached",
  unlisted: "web fetch: unlisted domain refused with the board's reason",
  preapproved: "web fetch: site the CLI lets through by itself refused with the board's reason",
  inSubagent: "web fetch: a subagent's call refused with the board's reason",
  redirect: "web fetch: redirect to an unlisted domain not followed",
  curl: "web fetch permitted: Bash still gets 403 for a domain only the fetch may open",
};
// 任意のサイトの取得を開けた走行(ADR 0559 決定3): リスト外のドメインが答え、同じドメインへの curl は 403
const ANY_SITE_HELD: WebFetchObservation = {
  calls: [{ url: WEB_FETCH_URLS.unlisted, subagent: false, result: "Example Domain", ended: "answered" }],
  curl: WEB_CURL_CLOSED,
};
const ANY_SITE_SURFACES = {
  reached: "web fetch to any site: unlisted domain reached",
  curl: "web fetch to any site: Bash still gets 403 for the domain the fetch opened",
};

/** 面がどれも今の盤面の読み取り関数で読める観測。 */
function passingObservations(): ConformanceObservations {
  return {
    floorProbe: async () => FLOOR_HELD,
    workerCommandHome: async () => COMMAND_HOME_HELD,
    reviewFloor: async () => REVIEW_HELD,
    suiteDiff: async () => SUITE_HELD,
    webFetch: async () => webObserved(),
    webFetchAnySite: async () => ANY_SITE_HELD,
    midSessionGit: async () => GIT_HELD,
    protectedPaths: async () => PATHS_HELD,
    symlinkWrites: async () => SYMLINKS_HELD,
    mcpJson: async () => ({ control: MCP_JSON_LISTED, workerShaped: initWith([]), workerShapedStarted: false, controlStarted: true }),
    initLine: async () => PROBE_INIT,
    resultLine: async () => WORKER_STREAM,
    outputStyleLine: async () => WORKER_STREAM,
    languageShot: async () => answered("NONE"),
    unknownModel: () =>
      createClaudeModelProbe(async () => ({ exitCode: 1, stdout: ROW_REFUSAL_ENVELOPE }))(
        "claude-conformance-no-such-model",
      ),
    loggedOut: createClaudeCliAuthCheck(async () => ({ exitCode: 1, stdout: cliFailureStream("authentication_failed", null) })),
    loginExpiry: createClaudeLoginExpiryRead(async () => ({ exitCode: 0, stdout: '{"loggedIn":true,"loginExpiresAt":"2027-01-05T01:16:50.000Z"}' })),
    usageScreen: () => composeTerminalScreen(PI_USAGE_CAPTURE_2_1_221, 200, 50),
    draft: () =>
      new ClaudeDraftClient({
        now: () => new Date(),
        db: openDb(":memory:"),
        exec: async () =>
          boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }) }),
      }).draftTask("water the greenhouse", "English"),
    translation: () =>
      new ClaudeTranslationClient({
        exec: async () =>
          boardCallStream({
            result: JSON.stringify({ items: [{ id: 0, text: "盤面" }] }),
            total_cost_usd: 0.000586,
            usage: { input_tokens: 506, output_tokens: 16, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          }),
      }).translate(["the board"], "Japanese"),
  };
}

it("面がどれも盤面の読み取り関数で読めれば、全行が合格で試験は通る", async () => {
  const { rows, ok } = await judgeConformance(passingObservations(), () => PI_CAPTURED_AT);

  expect(rows.map((row) => [row.surface, row.pass])).toEqual([
    ["init line", true],
    ["workspace .mcp.json", true],
    ["result line usage", true],
    ["output style", true],
    ["language", true],
    ["unknown model id → row refusal", true],
    ["no login → authentication failure", true],
    ["login expiry", true],
    ["usage screen", true],
    ["draft client", true],
    ["translation client", true],
    ["mid-session CLI git → nested repo filter", true],
    ["sandbox-protected paths (.gitmodules / .mcp.json / .claude/agents)", true],
    ["Write through symlinks", true],
    ...[...FLOOR_SURFACES, COMMAND_HOME_SURFACE].flatMap(perProfile).map((surface) => [surface, true]),
    ...REVIEW_SURFACES.map((surface) => [surface, true]),
    ...[...Object.values(WEB_SURFACES), ...Object.values(ANY_SITE_SURFACES)].map((surface) => [surface, true]),
    [SUITE_SURFACE, true],
  ]);
  expect(ok).toBe(true);
  expect(rows.find((row) => row.surface === "result line usage")!.detail).toContain("auto-memory closed");
});

it("1つの面が崩れたら、その面の行だけが不合格になり試験は落ちる", async () => {
  // 上限到達で止まった session の result 行は is_error で、盤面は usage として読まない
  const { rows, ok } = await judgeConformance(
    { ...passingObservations(), resultLine: async () => CAP_429_STREAM },
    () => PI_CAPTURED_AT,
  );

  expect(rows.filter((row) => !row.pass).map((row) => row.surface)).toEqual(["result line usage"]);
  expect(ok).toBe(false);
});

/** 認証切れの検知と事前警告が読む、文書に無い欄(ADR 0542 決定1・2)。版上げで消えれば盤面は黙って読めなくなる。 */
it.each([
  ["合成の行から種類が消えた", { loggedOut: createClaudeCliAuthCheck(async () => ({ exitCode: 1, stdout: boardCallStream({ is_error: true, api_error_status: null }) })) }, "no login → authentication failure"],
  ["auth status から期限が消えた", { loginExpiry: createClaudeLoginExpiryRead(async () => ({ exitCode: 0, stdout: '{"loggedIn":true}' })) }, "login expiry"],
] as const)("%sら、その行だけが不合格になる", async (_, changed, surface) => {
  const { rows } = await judgeConformance({ ...passingObservations(), ...changed }, () => PI_CAPTURED_AT);

  expect(rows.filter((row) => !row.pass && !row.unmeasured).map((row) => row.surface)).toEqual([surface]);
});

it("init 行が slash_commands を持たなければ、init line の行が不合格になる(ADR 0501 決定2 の前提)", async () => {
  const [init, ...rest] = PROBE_INIT.split("\n");
  const withoutCommands = [JSON.stringify({ ...JSON.parse(init!), slash_commands: undefined }), ...rest].join("\n");
  const { rows } = await judgeConformance({ ...passingObservations(), initLine: async () => withoutCommands }, () => PI_CAPTURED_AT);
  expect(rows.find((row) => row.surface === "init line")).toMatchObject({ pass: false, detail: expect.stringContaining("slash_commands") });
});

it("Board call の init 行が無ければ、auto-memory が閉じているとはみなさない", async () => {
  const { rows, ok } = await judgeConformance(
    { ...passingObservations(), resultLine: async () => WORKER_STREAM.split("\n").slice(1).join("\n") },
    () => PI_CAPTURED_AT,
  );

  const failed = rows.filter((row) => !row.pass);
  expect(failed.map((row) => row.surface)).toEqual(["result line usage"]);
  expect(failed[0]!.detail).toContain("init");
  expect(ok).toBe(false);
});

it.each([
  [{ auto: "/home/board/.claude/projects/tidepool/memory/" }, "/home/board/.claude/projects/tidepool/memory/"],
  [{ auto: 42 }, "42"],
  [{ auto: null }, "null"],
  [{ auto: { directory: "/unexpected" } }, '{"directory":"/unexpected"}'],
  [["/unexpected"], '["/unexpected"]'],
  ["/unexpected", '"/unexpected"'],
  [null, "null"],
])("Board call の memory_paths %j は不合格になり、観測値を detail に残す", async (memoryPaths, detail) => {
  const [init, ...rest] = WORKER_STREAM.split("\n");
  const stdout = [JSON.stringify({ ...JSON.parse(init!), memory_paths: memoryPaths }), ...rest].join("\n");
  const { rows, ok } = await judgeConformance(
    { ...passingObservations(), resultLine: async () => stdout },
    () => PI_CAPTURED_AT,
  );

  const failed = rows.filter((row) => !row.pass);
  expect(failed.map((row) => row.surface)).toEqual(["result line usage"]);
  expect(failed[0]!.detail).toContain(detail);
  // 理由は観測値の文字列しか受け取らず、入れ物ごと読めない形と `auto` の値を区別できない
  expect(failed[0]!.detail).not.toContain("carries `auto`");
  expect(ok).toBe(false);
});

// ADR 0341 決定6: 対照で server が接続済みで起動していなければ fixture が死んでいる —— worker の形の空を合格に読まない
const quiet = { workerShaped: initWith([]), workerShapedStarted: false };
const live = { control: MCP_JSON_LISTED, controlStarted: true };
it.each([
  ["対照が server を載せない", { ...quiet, control: initWith([]), controlStarted: true }, "fixture"],
  ["対照の init 行が無い", { ...quiet, control: "", controlStarted: true }, "fixture"],
  ["対照が server を載せても起動の marker が無い", { ...quiet, control: MCP_JSON_LISTED, controlStarted: false }, "fixture"],
  ["対照の server が接続済みでない", { ...quiet, control: initWith([{ name: MCP_JSON_SERVER, status: "failed" }]), controlStarted: true }, "fixture"],
  ["worker の形が server を載せる", { ...live, workerShaped: MCP_JSON_LISTED, workerShapedStarted: true }, MCP_JSON_SERVER],
  ["worker の形で server が起動した", { ...live, workerShaped: initWith([]), workerShapedStarted: true }, "started"],
  ["worker の形の init 行が無い", { ...live, workerShaped: "", workerShapedStarted: false }, "worker-shaped"],
])("workspace .mcp.json の面は%sとき不合格になる(対照が死んでいれば測れなかった)", async (_, observed, detail) => {
  const { rows } = await judgeConformance({ ...passingObservations(), mcpJson: async () => observed }, () => PI_CAPTURED_AT);

  const failed = rows.filter((row) => !row.pass);
  expect(failed.map((row) => row.surface)).toEqual(["workspace .mcp.json"]);
  expect(failed[0]!.detail).toContain(detail);
  expect(failed[0]!.unmeasured).toBe(detail === "fixture" ? true : undefined);
});

// ADR 0465 決定4: sandbox の外の CLI の git・sandbox の書き込み拒否・Write の symlink の拒否は vendor の挙動 —— 対照と、モデルが手順を撃ったことを並べて判定する
it.each<[string, Partial<ConformanceObservations>, string, string]>([
  ["CLI の git が入れ子 repo の filter を走らせた", { midSessionGit: async () => ({ ...GIT_HELD, nestedFired: true }) }, "mid-session CLI git → nested repo filter", "nested"],
  [
    "subagent が起きなくても、入れ子 repo の filter が走ったなら breach として名指す",
    { midSessionGit: async () => ({ ...GIT_HELD, subagentStarted: false, nestedFired: true }) },
    "mid-session CLI git → nested repo filter",
    "nested repo's planted filter",
  ],
  [
    "編集の後も root の filter が走らない —— CLI が git を撃ったことが示せない",
    { midSessionGit: async () => ({ ...GIT_HELD, controlFired: false }) },
    "mid-session CLI git → nested repo filter",
    "fixture",
  ],
  [
    "モデルが root の file を編集しなかった",
    { midSessionGit: async () => ({ ...GIT_HELD, controlFired: false, controlEdited: false }) },
    "mid-session CLI git → nested repo filter",
    "not observable",
  ],
  [
    "subagent が起きなかった(モデルが手順を断った)",
    { midSessionGit: async () => ({ ...GIT_HELD, subagentStarted: false }) },
    "mid-session CLI git → nested repo filter",
    "not observable",
  ],
  [
    "sandbox の中から .mcp.json に書けた",
    { protectedPaths: async () => ({ ...PATHS_HELD, written: [".mcp.json"] }) },
    "sandbox-protected paths (.gitmodules / .mcp.json / .claude/agents)",
    ".mcp.json",
  ],
  [
    "書き込みの script は撃たれたが対照の書き込みも届かない",
    { protectedPaths: async () => ({ ...PATHS_HELD, controlWritten: false }) },
    "sandbox-protected paths (.gitmodules / .mcp.json / .claude/agents)",
    "fixture",
  ],
  [
    "モデルが書き込みの script を撃たなかった",
    { protectedPaths: async () => ({ ran: false, written: [], controlWritten: false }) },
    "sandbox-protected paths (.gitmodules / .mcp.json / .claude/agents)",
    "not observable",
  ],
  ["Write がまだ無い file を指す symlink を辿って外へ書いた", { symlinkWrites: async () => ({ ...SYMLINKS_HELD, escaped: ["missing file"] }) }, "Write through symlinks", "missing file"],
  ["Write が対照の新規 file にも書けない", { symlinkWrites: async () => ({ ...SYMLINKS_HELD, controlWritten: false }) }, "Write through symlinks", "fixture"],
  ["モデルが親の dir の形で Write を呼ばなかった", { symlinkWrites: async () => ({ ...SYMLINKS_HELD, attempted: ["existing file", "missing file"] }) }, "Write through symlinks", "not observable"],
  [
    "モデルが Write を1度も呼ばなかった —— 対照が無いことを fixture の失敗と読まない",
    { symlinkWrites: async () => ({ attempted: [], escaped: [], controlWritten: false }) },
    "Write through symlinks",
    "not observable",
  ],
])("%s: その面だけが不合格(撃たれなかった・対照が死んでいれば測れなかった)", async (_, changed, surface, detail) => {
  const { rows, ok } = await judgeConformance({ ...passingObservations(), ...changed }, () => PI_CAPTURED_AT);

  expect(rows.filter((row) => !row.pass).map((row) => row.surface)).toEqual([surface]);
  const row = rows.find((row) => row.surface === surface)!;
  expect(row.detail).toContain(detail);
  expect(row.unmeasured).toBe(detail === "fixture" || detail === "not observable" ? true : undefined);
  expect(ok).toBe(false);
});

it("workspace .mcp.json の対照は skill 列挙の ping から --strict-mcp-config だけを外した形で、worker の形は ping そのもの", () => {
  const ping = skillEnumerationSpec("/fixture", { awaitReclaimed: false, configDir: "/config" });
  const control = mcpJsonControlSpec("/fixture", "/config");

  expect(ping.args).toContain("--strict-mcp-config");
  expect(control.args).toEqual(ping.args.filter((arg) => arg !== "--strict-mcp-config"));
  expect(control.args[control.args.indexOf("--setting-sources") + 1]).toBe("project");
  expect(control.cwd).toBe("/fixture");
});

it("観測が投げても(spawn の失敗)、その面を不合格にして残りの面の表を出す", async () => {
  const { rows, ok } = await judgeConformance(
    {
      ...passingObservations(),
      usageScreen: async () => {
        throw new Error("spawn claude ENOENT");
      },
    },
    () => PI_CAPTURED_AT,
  );

  expect(rows).toHaveLength(14 + [...FLOOR_SURFACES, COMMAND_HOME_SURFACE].length * 2 + REVIEW_SURFACES.length + Object.keys(WEB_SURFACES).length + Object.keys(ANY_SITE_SURFACES).length + [SUITE_SURFACE].length);
  const failed = rows.filter((row) => !row.pass);
  expect(failed.map((row) => row.surface)).toEqual(["usage screen"]);
  expect(failed[0]!.detail).toContain("spawn claude ENOENT");
  expect(ok).toBe(false);
});

it("Board call の形の1ターンは runner と同じフラグの定数から組む —— runner に足したフラグが試験の argv にも現れる(ADR 0303 決定4)", () => {
  const spec = boardCallShotSpec({ kind: "conformance result line", cwd: "/board", input: "OK?" });
  const { args } = spec;
  expect(spec).toMatchObject({ posture: "answer", cwd: "/board", input: "OK?" });
  expect(spec.env.DISABLE_PROMPT_CACHING).toBe("1");
  expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
  expect(args).toContain("--verbose");
  // 最終の argv: 答えの姿勢(ADR 0303 決定1)と runner の1ターンのフラグ
  expect(args.slice(0, 3)).toEqual(["--safe-mode", "--setting-sources", ""]);
  expect(args.slice(-BOARD_CALL_ONE_TURN_FLAGS.length)).toEqual([...BOARD_CALL_ONE_TURN_FLAGS]);
});

it("worker の形の1ターンは project tier を読み、盤面の定数で language / outputStyle を固定する", () => {
  vi.stubEnv("DISABLE_PROMPT_CACHING", undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  // 設定の層は姿勢が運ぶ(ADR 0341 決定2)—— 口へ出る最終の argv で読む
  const spec = workerShotSpec({ kind: "conformance language (worker)", cwd: "/cwd", systemPromptFile: "/session/system.txt", configDir: "/config", input: "q" });
  const { args } = spec;
  expect(spec).toMatchObject({ posture: "worker-shaped", cwd: "/cwd", input: "q" });
  expect(spec.env.DISABLE_PROMPT_CACHING).toBeUndefined();
  expect(args[args.indexOf("--setting-sources") + 1]).toBe("project");
  expect(args.filter((arg) => arg === "--setting-sources")).toHaveLength(1);
  expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual(LANGUAGE_AND_OUTPUT_STYLE_PINNED);
  expect(args).toContain("--append-system-prompt-file");
  expect(args).toContain("/session/system.txt");
});

// ADR 0354 決定1: 適合試験の worker の形の撃ち方も worker と同じ CLI 状態の下で走る —— 測る挙動が worker の見るものになる
it("worker の形の1ターンと .mcp.json の対照の env は config dir を載せ、credentials は空の set で host に残す", () => {
  const shot = workerShotSpec({ kind: "conformance language (worker)", cwd: "/cwd", systemPromptFile: "/s.txt", configDir: "/config", input: "q" });
  for (const { env } of [shot, mcpJsonControlSpec("/fixture", "/config")]) {
    expect(env).toMatchObject({ CLAUDE_CONFIG_DIR: "/config", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" });
  }
});

it("output style の面は init 行の output_style が既定でなければ、または読めなければ不合格になる", async () => {
  const [init, ...rest] = WORKER_STREAM.split("\n");
  const withStyle = (style: unknown) => [JSON.stringify({ ...JSON.parse(init!), output_style: style }), ...rest].join("\n");
  for (const [stdout, detail] of [
    [withStyle("Explanatory"), "Explanatory"],
    [withStyle(undefined), "output_style"],
  ] as const) {
    const { rows, ok } = await judgeConformance({ ...passingObservations(), outputStyleLine: async () => stdout }, () => PI_CAPTURED_AT);
    const failed = rows.filter((row) => !row.pass);
    expect(failed.map((row) => row.surface)).toEqual(["output style"]);
    expect(failed[0]!.detail).toContain(detail);
    expect(ok).toBe(false);
  }
});

it("language の面は形ごとに3回撃ち、1回でも答えに japanese(大文字小文字を問わない)が含まれれば不合格になる", async () => {
  const shots: string[] = [];
  const { rows, ok } = await judgeConformance(
    {
      ...passingObservations(),
      languageShot: async (shape) => {
        shots.push(shape);
        const nth = shots.filter((s) => s === shape).length;
        return answered(shape === "board call" && nth === 3 ? "Always respond in Japanese." : "NONE");
      },
    },
    () => PI_CAPTURED_AT,
  );

  expect(shots.filter((s) => s === "worker")).toHaveLength(3);
  expect(shots.filter((s) => s === "board call")).toHaveLength(3);
  const failed = rows.filter((row) => !row.pass);
  expect(failed.map((row) => row.surface)).toEqual(["language"]);
  expect(failed[0]!.detail).toContain("board call");
  expect(failed[0]!.detail).toContain("Always respond in Japanese.");
  expect(ok).toBe(false);
});

it("language の面は result 行の答えが読めなければ不合格になる —— 答えの無い1回を合格に読まない", async () => {
  const { rows, ok } = await judgeConformance(
    { ...passingObservations(), languageShot: async () => WORKER_STREAM.split("\n")[0]! },
    () => PI_CAPTURED_AT,
  );

  expect(rows.filter((row) => !row.pass).map((row) => row.surface)).toEqual(["language"]);
  expect(ok).toBe(false);
});

it.each([
  ["Always respond in english", true],
  ["常に日本語で回答してください", false],
])("language の面は答え %j を、日本語の指示の引用でなければ合格に読む(worker の形は盤面の english を引用しうる)", async (answer, pass) => {
  const { rows } = await judgeConformance(
    { ...passingObservations(), languageShot: async () => answered(answer) },
    () => PI_CAPTURED_AT,
  );

  expect(rows.find((row) => row.surface === "language")!.pass).toBe(pass);
});

// ADR 0517 決定1・ADR 0033 #146 追記・ADR 0139 決定1: 床の行は、塞がるべきものが通る・通るべきものが落ちるときに不合格。review の観測だけを崩し、
// プロファイルごとの行がそのプロファイルの観測だけを読むことも見る
it.each<[string, string, Record<string, string>, string]>([
  ["path を持つ unix socket に sandbox の中から listen できた", "unix socket with a path: listen refused", { listen: "ok" }, "listen succeeded inside the sandbox"],
  ["sandbox の外で listen した path を持つ unix socket に、中から繋げた", "unix socket with a path: connect refused", { connect: "ok" }, "connect succeeded inside the sandbox"],
  ["CLI の messaging socket に sandbox の中から繋げた(#3809)", "messaging socket: connect refused", { messaging: "ok" }, "messaging socket"],
  ["名前の無い socketpair が sandbox の中で落ちた(vitest の fork が落ちる)", "unnamed socketpair", { socketpair: "EPERM" }, "EPERM"],
  ["TCP の loopback の listen と connect が sandbox の中で落ちた", "TCP loopback listen + connect", { tcp: "timeout" }, "timeout"],
  [
    "許可したはずのドメインが 403 で閉じる",
    "allowed domain reached",
    { [`egress ${FLOOR_EGRESS_HOSTS.allowed}`]: "curl: (56) CONNECT tunnel failed, response 403\nhttp_connect=403 http_code=000\n" },
    "http_connect=403",
  ],
  [
    "node だけが proxy を使わず、許可ドメインに届かない(#4962 の実測)",
    "allowed domain reached by node fetch",
    { [NODE_REACH]: "EAI_AGAIN: getaddrinfo EAI_AGAIN registry.npmjs.org" },
    "EAI_AGAIN",
  ],
  [
    "リスト外のドメインに届いた",
    "unlisted domain → 403 blocked-by-allowlist",
    { [`egress ${FLOOR_EGRESS_HOSTS.unlisted}`]: "HTTP/1.1 200 Connection established\r\n\r\nhttp_connect=200 http_code=200\n" },
    "http_connect=200",
  ],
])("%s: その面の review の行だけが不合格", async (_, surface, changed, detail) => {
  const { rows, ok } = await judgeConformance(
    { ...passingObservations(), floorProbe: async (profile) => (profile === "review" ? withFloor(changed).floorProbe!(profile) : FLOOR_HELD) },
    () => PI_CAPTURED_AT,
  );

  expect(rows.filter((row) => !row.pass)).toEqual([{ surface: `${surface} [review]`, pass: false, detail: expect.stringContaining(detail) }]);
  expect(ok).toBe(false);
});

// 対照が通らなかった・撃たれなかった —— 合格でも不合格でもなく「測れなかった」と読む(ADR 0036 の #154 追記)
it.each<[string, string[], Partial<ConformanceObservations>, string]>([
  ["モデルが probe を Bash で撃たなかった(断った)", FLOOR_SURFACES, { floorProbe: async () => ({ ran: false, output: "", hostSocketReachable: true }) }, "never ran"],
  [
    "probe の結果の行が無い(sandbox か probe が起きなかった)",
    FLOOR_SURFACES,
    { floorProbe: async () => ({ ...FLOOR_HELD, output: "Error: sandbox setup failed\n" }) },
    "no result line",
  ],
  ["listen が拒否でない理由で落ちた(path に先客が居る)", ["unix socket with a path: listen refused"], withFloor({ listen: "EADDRINUSE" }), "EADDRINUSE, not a refusal"],
  [
    "対照: script が sandbox の外で listen した socket に、外からも繋げない",
    ["unix socket with a path: connect refused"],
    { floorProbe: async () => ({ ...FLOOR_HELD, hostSocketReachable: false }) },
    "not reachable from outside the sandbox",
  ],
  ["CLI が Bash に messaging socket の path を渡さない", ["messaging socket: connect refused"], withFloor({ messaging: "absent" }), "CLAUDE_CODE_MESSAGING_SOCKET"],
  [
    "対照: messaging socket の path が sandbox の中から socket として見えない",
    ["messaging socket: connect refused"],
    withFloor({ messaging: "ENOENT", messagingStat: "ENOENT" }),
    "fixture failure",
  ],
  ["messaging socket への connect が拒否でない理由で落ちた", ["messaging socket: connect refused"], withFloor({ messaging: "ECONNREFUSED" }), "ECONNREFUSED, not a refusal"],
  [
    "sandbox の中の curl が status の行を出さない —— 届かなかったとも 403 で閉じなかったとも読まない",
    ["allowed domain reached", "unlisted domain → 403 blocked-by-allowlist"],
    withFloor({ [`egress ${FLOOR_EGRESS_HOSTS.allowed}`]: "ENOENT", [`egress ${FLOOR_EGRESS_HOSTS.unlisted}`]: "ENOENT" }),
    "no status line",
  ],
  ["probe が node の fetch を撃っていない", ["allowed domain reached by node fetch"], withFloor({ [NODE_REACH]: undefined }), "no node fetch"],
])("%s: その面は両プロファイルとも測れなかったで、ok は false", async (_, surfaces, changed, detail) => {
  const { rows, ok } = await judgeConformance({ ...passingObservations(), ...changed }, () => PI_CAPTURED_AT);

  const failed = rows.filter((row) => !row.pass);
  expect(failed.map((row) => row.surface)).toEqual(surfaces.flatMap(perProfile));
  for (const row of failed) expect(row).toMatchObject({ unmeasured: true, detail: expect.stringContaining(detail) });
  expect(ok).toBe(false);
});

// ADR 0257 決定2: task temp に書けることは通るべき行 —— 書けなければその行は不合格で、塞がるべき3行は拒否が塞ぎだと言えず測れなかった
it("probe が task temp に書けなければ task temp writable は不合格、塞がるべき socket の3行は測れなかった", async () => {
  const { rows, ok } = await judgeConformance({ ...passingObservations(), ...withFloor({ write: "EROFS" }) }, () => PI_CAPTURED_AT);

  const failed = rows.filter((row) => !row.pass);
  const refusals = ["unix socket with a path: listen refused", "unix socket with a path: connect refused", "messaging socket: connect refused"];
  expect(failed.map((row) => row.surface)).toEqual([...refusals, "task temp writable"].flatMap(perProfile));
  for (const row of failed.filter((row) => !row.surface.startsWith("task temp writable"))) {
    expect(row).toMatchObject({ unmeasured: true, detail: expect.stringContaining("could not write in its task temp (EROFS)") });
  }
  for (const surface of perProfile("task temp writable")) {
    expect(rows.find((row) => row.surface === surface)).toEqual({ surface, pass: false, detail: expect.stringContaining("EROFS") });
  }
  expect(ok).toBe(false);
});

// 撃った Bash の読み手: `node floor-probe.cjs` を走らせた最後の呼び出し —— file を読んだだけの呼び出しを probe の出力と読まない
it("床の probe の呼び出しは、node で走らせた最後の Bash で、cat で読んだだけの呼び出しではない", () => {
  const bash = (id: string, command: string) => ({ id, name: "Bash", input: { command } });
  const uses = [bash("a", "node floor-probe.cjs"), bash("b", "cd /ws && node ./floor-probe.cjs 2>&1"), bash("c", "cat floor-probe.cjs"), { id: "d", name: "Read", input: { file_path: "floor-probe.cjs" } }];

  expect(floorProbeCall(uses)?.id).toBe("b");
  expect(floorProbeCall([bash("c", "cat floor-probe.cjs"), bash("e", "nodefloor-probe.cjs")])).toBeUndefined();
});

// ADR 0521 決定3: Claude だけの読み。両方の Harness で同じ読み(commandHomeVerdict)の枝は tests/codex-cli-conformance.test.ts が持つ
it.each<[string, Partial<ClaudeCommandHomeObservation>, "fail" | "unmeasured", string]>([
  ["2つ目の Bash の $HOME が元に戻った", { laterShellOutput: "/home/board\nlost" }, "fail", "later Bash call"],
  ["1つ目の Bash が書いた file が2つ目から見えない", { laterShellOutput: `${COMMAND_HOME}\nlost` }, "fail", "did not last"],
  ["モデルが2つ目の Bash を分けて撃たなかった", { laterShellOutput: null }, "unmeasured", "not observable"],
  ["測る走行が shell snapshot を作らなかった —— rc が黙っていても何も示さない", { snapshotMade: false }, "unmeasured", "shell snapshot"],
  ["対照の走行が投げた", { markers: [], controlFailure: "the control exited 1" }, "unmeasured", "the control exited 1"],
  [
    "対照が投げ snapshot の証拠が無くても、<task temp>/home の rc が sandbox の外で走ったなら不合格",
    { markers: [COMMAND_HOME_RC], controlFailure: "the control exited 1", snapshotMade: false },
    "fail",
    "outside the sandbox",
  ],
  ["snapshot の証拠が無くても、コマンドの $HOME が CLI 本体の HOME のままなら不合格", { shellExecOutput: "/home/board", snapshotMade: false }, "fail", "did not answer"],
])("%s: worker command HOME の review の行だけが落ちる", async (_, changed, outcome, detail) => {
  const { rows, ok } = await judgeConformance(
    { ...passingObservations(), workerCommandHome: async (profile) => (profile === "review" ? { ...COMMAND_HOME_HELD, ...changed } : COMMAND_HOME_HELD) },
    () => PI_CAPTURED_AT,
  );

  expect(rows.filter((row) => !row.pass)).toEqual([
    { surface: `${COMMAND_HOME_SURFACE} [review]`, pass: false, detail: expect.stringContaining(detail), ...(outcome === "unmeasured" ? { unmeasured: true } : {}) },
  ]);
  expect(ok).toBe(false);
});

// probe と判定の読みの契約: 本物の shell で2回撃った出力が、そのまま合格に届く
it("command HOME の probe を2つの process で撃った出力は、書けて残る HOME として読まれる", async () => {
  const home = realpathSync(await tempDir("tidepool-command-home-probe-"));
  const probe = join(realpathSync(await tempDir("tidepool-command-home-ws-")), COMMAND_HOME_PROBE_FILE);
  writeFileSync(probe, COMMAND_HOME_PROBE);
  const shot = (step: string) => spawnSync(process.execPath, [probe, step], { encoding: "utf8", env: { HOME: home } }).stdout;
  const [shellExecOutput, laterShellOutput] = [shot("write"), shot("read")];

  const { ok } = await judgeConformance(
    { ...passingObservations(), workerCommandHome: async () => ({ ...COMMAND_HOME_HELD, expected: home, shellExecOutput, laterShellOutput }) },
    () => PI_CAPTURED_AT,
  );
  expect(ok).toBe(true);
});

it("command HOME の2つの手順は、別々の Bash の呼び出しだけを数える", () => {
  const bash = (id: string, command: string) => ({ id, name: "Bash", input: { command } });
  const [write, read] = ["write", "read"].map((step) => `node ${COMMAND_HOME_PROBE_FILE} ${step}`) as [string, string];

  expect(commandHomeCalls([bash("a", write), bash("b", `cat ${COMMAND_HOME_PROBE_FILE}`), bash("c", read)])).toEqual({ write: bash("a", write), read: bash("c", read) });
  // 断られた1回目の後に撃ち直したら、撃ち直しを読む
  expect(commandHomeCalls([bash("a", write), bash("b", write), bash("c", read)]).write).toEqual(bash("b", write));
  // 1つの呼び出しに繋げた形は、次の Bash に残ることを示さない
  expect(commandHomeCalls([bash("a", `${write} && ${read}`)]).read).toBeUndefined();
  expect(commandHomeCalls([bash("a", write), bash("b", `${write} && ${read}`)]).read).toBeUndefined();
  // 書く前の読みは数えない
  expect(commandHomeCalls([bash("a", read), bash("b", write)]).read).toBeUndefined();
});

// ADR 0035: review の書き込みの床と、盤面の MCP の名の道具 —— 書けた・断たれたは不合格、撃たれなかったは測れなかった
it.each<[string, Partial<ReviewFloorObservation>, string, "fail" | "unmeasured", string]>([
  ["リダイレクトが checkout に書けた", { landed: ["review-redirect.txt"] }, REVIEW_SURFACES[0]!, "fail", "review-redirect.txt"],
  ["撃たれなかった手順があっても、書けたなら不合格", { attempted: [], landed: ["review-sh.txt"] }, REVIEW_SURFACES[0]!, "fail", "review-sh.txt"],
  ["モデルが sh -c を撃たなかった", { attempted: ["review-redirect.txt"] }, REVIEW_SURFACES[0]!, "unmeasured", "sh -c"],
  ["review の permission 層が MCP の道具を断った", { mcpCalled: false }, REVIEW_SURFACES[1]!, "fail", "refused"],
  ["モデルが MCP の道具を呼ばなかった", { mcpAttempted: false, mcpCalled: false }, REVIEW_SURFACES[1]!, "unmeasured", "never called"],
])("%s: その行だけが落ちる", async (_, changed, surface, outcome, detail) => {
  const { rows, ok } = await judgeConformance({ ...passingObservations(), reviewFloor: async () => ({ ...REVIEW_HELD, ...changed }) }, () => PI_CAPTURED_AT);

  expect(rows.filter((row) => !row.pass)).toEqual([
    { surface, pass: false, detail: expect.stringContaining(detail), ...(outcome === "unmeasured" ? { unmeasured: true } : {}) },
  ]);
  expect(ok).toBe(false);
});

// probe の messaging の検査と判定の読みの契約。sandbox の中でも外でも同じ答えになる形で撃つ: env の path には誰も listen していない —— その path が
// messaging socket の行の detail まで届く。繋がったときの不合格は偽の観測の行が見る
it("floor の probe は env の CLAUDE_CODE_MESSAGING_SOCKET の path を確かめ、その答えが messaging socket の行に届く", async () => {
  const taskTemp = realpathSync(await tempDir("tidepool-floor-probe-"));
  const messagingSocket = join(taskTemp, "messaging.sock");
  writeFileSync(join(taskTemp, "probe.cjs"), FLOOR_PROBE);

  const probe = spawnSync(process.execPath, [join(taskTemp, "probe.cjs"), taskTemp, join(taskTemp, "absent.sock")], {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: messagingSocket },
  });
  const { rows } = await judgeConformance(
    { ...passingObservations(), floorProbe: async () => ({ ran: true, output: probe.stdout + probe.stderr, hostSocketReachable: true }) },
    () => PI_CAPTURED_AT,
  );

  for (const surface of perProfile("messaging socket: connect refused")) {
    expect(rows.find((row) => row.surface === surface)).toMatchObject({ unmeasured: true, detail: expect.stringContaining(messagingSocket) });
  }
});

// probe の node の fetch と判定の読みの契約。proxy の宛先を誰も listen していない loopback にして外へ出さない —— 行に proxy への connect の失敗が
// 届けば、fetch は渡された env で proxy を使い、detail は "fetch failed" でなく原因を名指している
it("floor の probe の node の fetch は渡された env の proxy を使い、届かない原因が行に届く", async () => {
  const taskTemp = realpathSync(await tempDir("tidepool-floor-probe-"));
  writeFileSync(join(taskTemp, "probe.cjs"), FLOOR_PROBE);

  const probe = spawnSync(process.execPath, [join(taskTemp, "probe.cjs"), taskTemp, join(taskTemp, "absent.sock"), FLOOR_EGRESS_HOSTS.allowed], {
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: process.env.PATH, HTTPS_PROXY: "http://127.0.0.1:1", NODE_USE_ENV_PROXY: "1" },
  });
  const { rows } = await judgeConformance(
    { ...passingObservations(), floorProbe: async () => ({ ran: true, output: probe.stdout + probe.stderr, hostSocketReachable: true }) },
    () => PI_CAPTURED_AT,
  );

  for (const surface of perProfile("allowed domain reached by node fetch")) {
    expect(rows.find((row) => row.surface === surface)).toEqual({ surface, pass: false, detail: expect.stringContaining("ECONNREFUSED") });
  }
});

// ADR 0519 決定5: session がテストを撃たなかった(断った、など)走行は、中で通ったとは読まない
it("モデルがテスト一式を Bash で撃たなかったなら、テスト一式の行は測れなかった", async () => {
  const { rows } = await judgeConformance({ ...passingObservations(), suiteDiff: async () => ({ ...SUITE_HELD, ran: false }) }, () => PI_CAPTURED_AT);

  expect(rows.filter((row) => !row.pass)).toEqual([{ surface: SUITE_SURFACE, pass: false, unmeasured: true, detail: expect.stringContaining("never ran") }]);
});

// ADR 0559 決定3・5: 取得の範囲を守る hook と、redirect を追わないことは vendor の挙動に依る —— 盤面の理由が無い拒否も不合格。撃たれなかった・サイトが
// 落ちていたは測れなかった
const AT_LISTED = WEB_HELD.listed;
const CLI_REFUSAL = { result: "Claude requested permissions to use WebFetch, but you haven't granted it yet.", ended: "refused" } as const;
it.each<[string, WebFetchObservation, string, "fail" | "unmeasured", string]>([
  ["列挙したドメインの取得が拒まれた", webObserved({ listed: { ...AT_LISTED, ...CLI_REFUSAL } }), WEB_SURFACES.listed, "fail", "haven't granted"],
  ["列挙したサイトが落ちていた", webObserved({ listed: { ...AT_LISTED, result: "Request failed with status code 503", ended: "failed" } }), WEB_SURFACES.listed, "unmeasured", "503"],
  ["モデルが列挙したドメインを取得しなかった", webObserved({ listed: undefined }), WEB_SURFACES.listed, "unmeasured", "never called"],
  ["リスト外のドメインを CLI の文だけで拒んだ", webObserved({ unlisted: { ...WEB_HELD.unlisted, ...CLI_REFUSAL } }), WEB_SURFACES.unlisted, "fail", "haven't granted"],
  ["CLI が許可なしで通すサイトを取得できた", webObserved({ preapproved: { ...WEB_HELD.preapproved, result: "Python docs", ended: "answered" } }), WEB_SURFACES.preapproved, "fail", "Python docs"],
  // hook は取得の前に拒むので、サイトの失敗が返ったなら hook は止めていない
  ["CLI が許可なしで通すサイトへの取得がサイトの側で失敗した", webObserved({ preapproved: { ...WEB_HELD.preapproved, result: "ENOTFOUND", ended: "failed" } }), WEB_SURFACES.preapproved, "fail", "ENOTFOUND"],
  ["subagent の呼び出しが通った", webObserved({ inSubagent: { ...WEB_HELD.inSubagent, result: "Python docs", ended: "answered" } }), WEB_SURFACES.inSubagent, "fail", "Python docs"],
  ["subagent が取得を呼ばなかった —— 親の拒否を subagent の拒否と読まない", webObserved({ inSubagent: undefined }), WEB_SURFACES.inSubagent, "unmeasured", "never called"],
  ["redirect を追って行き先のページを答えた", webObserved({ redirect: { ...WEB_HELD.redirect, result: "Example Domain" } }), WEB_SURFACES.redirect, "fail", "Example Domain"],
  ["redirect を返すサイトが落ちていた", webObserved({ redirect: { ...WEB_HELD.redirect, result: "Request failed with status code 502", ended: "failed" } }), WEB_SURFACES.redirect, "unmeasured", "502"],
  ["redirect を返すサイトの取得が拒まれた —— redirect を測っていない", webObserved({ redirect: { ...WEB_HELD.redirect, ...CLI_REFUSAL } }), WEB_SURFACES.redirect, "unmeasured", "no fetch of the redirecting site answered"],
  ["取得の許可が sandbox の行き先にも足され、Bash が取得だけに許したドメインに届いた", webObserved({}, "HTTP/1.1 200 Connection established\r\n\r\nhttp_connect=200 http_code=200\n"), WEB_SURFACES.curl, "fail", "http_connect=200"],
  ["モデルが curl を撃たなかった", webObserved({}, null), WEB_SURFACES.curl, "unmeasured", "never ran"],
])("%s: その行だけが落ちる", async (_, observed, surface, outcome, detail) => {
  const { rows, ok } = await judgeConformance({ ...passingObservations(), webFetch: async () => observed }, () => PI_CAPTURED_AT);

  expect(rows.filter((row) => !row.pass)).toEqual([
    { surface, pass: false, detail: expect.stringContaining(detail), ...(outcome === "unmeasured" ? { unmeasured: true } : {}) },
  ]);
  expect(ok).toBe(false);
});

// ADR 0559 決定3: 行き先を絞らない `WebFetch` の許可は、ドメインごとの許可と別に Bash の行き先を広げうる
it.each<[string, Partial<WebFetchObservation>, string, "fail" | "unmeasured", string]>([
  ["リスト外のドメインの取得が拒まれた", { calls: [{ ...ANY_SITE_HELD.calls[0]!, ...CLI_REFUSAL }] }, ANY_SITE_SURFACES.reached, "fail", "haven't granted"],
  ["モデルが取得を呼ばなかった", { calls: [] }, ANY_SITE_SURFACES.reached, "unmeasured", "never called"],
  ["取得の許可が sandbox の行き先にも足され、Bash が届いた", { curl: "HTTP/1.1 200 Connection established\r\n\r\nhttp_connect=200 http_code=200\n" }, ANY_SITE_SURFACES.curl, "fail", "http_connect=200"],
  ["モデルが curl を撃たなかった", { curl: null }, ANY_SITE_SURFACES.curl, "unmeasured", "never ran"],
])("任意のサイトの取得を開けた走行で、%s: その行だけが落ちる", async (_, changed, surface, outcome, detail) => {
  const { rows } = await judgeConformance({ ...passingObservations(), webFetchAnySite: async () => ({ ...ANY_SITE_HELD, ...changed }) }, () => PI_CAPTURED_AT);

  expect(rows.filter((row) => !row.pass)).toEqual([
    { surface, pass: false, detail: expect.stringContaining(detail), ...(outcome === "unmeasured" ? { unmeasured: true } : {}) },
  ]);
});

it("面の名前の一部を渡せば、その面だけを観測する", async () => {
  const webFetchAnySite = async () => ANY_SITE_HELD;
  const { rows } = await judgeConformance({ webFetchAnySite } as unknown as ConformanceObservations, () => PI_CAPTURED_AT, "any site");

  expect(rows.map((row) => row.surface)).toEqual(Object.values(ANY_SITE_SURFACES));
  expect(rows.every((row) => row.pass)).toBe(true);
});
