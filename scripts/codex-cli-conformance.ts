/** Codex CLI の版上げの適合試験(ADR 0186 決定7 / issue #1385)。このホストの `codex` の実物の出力を、盤面自身の
 *  Board call の口から取って盤面自身の読み取り関数で判定し、面ごとの合否を Markdown の表で出す(種の openai 行が
 *  走るかも、ADR 0187 決定4)。不合格があれば exit 1、不合格は無いが測れなかった行があれば exit 2。
 *
 *  サブスクリプションの認証が要るので CI では回さない。Lima VM で `Delegate=yes` の scope の中から走らせる
 *  (手順は docs/codex-cli-version-bump.md)。試すのはまだ固定していない版なので、口の版の門には常に一致を返す
 *  検査を渡し、互換性検査と preflight の版の照合には観測した版を渡して外す —— schema と他の面の照合は残る。
 *
 *  使い方(CODEX_HOME の既定は盤面の家の Codex home、ADR 0436 決定1): systemd-run --user --scope -p Delegate=yes -- npx tsx scripts/codex-cli-conformance.ts [<面の名前の一部>]
 *  引数を渡せば、名前がそれを含む面だけを撃つ(例: "web search")。種の行は撃たない。 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { platform } from "node:process";
import { type BoardCallSpec, createBoardCalls, NO_PLACE_IN_AREA, readOutput } from "../src/board-call.js";
import { resolveBoardPlaces } from "../src/board-home.js";
import { TOOLCHAIN_NODE } from "../src/board-node.js";
import { containerRuntimeFor } from "../src/cgroup-container.js";
import {
  COMMAND_HOME_PLANTS,
  egressCurl,
  FLOOR_EGRESS_HOSTS,
  FLOOR_PROBE,
  type FloorProbeObservation,
  type SuiteDiffObservation,
  SYMLINK_SHAPES,
  type SymlinkWrites,
  type WorkerCommandHomeObservation,
} from "../src/claude-cli-conformance.js";
import { SystemClock } from "../src/clock.js";
import {
  CODEX_APP_SERVER_LIMIT_MS,
  type CodexAppServerProbeResult,
  callAppServer,
  codexCommandThrough,
  compatibilityCheck,
  createCodexAppServerProbe,
  probeEnv,
  respondedTo,
} from "../src/codex-app-server.js";
import {
  ENV_ISOLATION_AGENT,
  ENV_ISOLATION_PLANTS,
  type EnvIsolationObservation,
  judgeConformance,
  judgeSeedRows,
  PROJECT_LAYER_PATHS,
  SKILL_CLOSURE_MARKERS,
  type SkillClosureObservation,
  STREAM_DROP_CALLS,
  type StreamDropObservation,
  SYSTEM_RULE,
  type SystemRulesObservation,
  WEB_SEARCH_PAGE,
  type WebSearchObservation,
} from "../src/codex-cli-conformance.js";
import { parseJsonl, readCodexUsage, readTurnFailure } from "../src/codex-stream-reader.js";
import {
  APPROVAL_NEVER,
  type BoardHook,
  boardHooks,
  closedSkillsConfig,
  closedSurfaceConfig,
  codexWorkspaceContainment,
  configArgs,
  createCodexCapabilityCheck,
  FORCED_LOGIN_METHOD,
  HARNESS_ONLY_ENV,
  inPlaceholderTaskTemp,
  installBoardHooks,
  resolveCodexExecutable,
  runInWorkerSandbox,
  skillsListRequest,
  WEB_SEARCH_CLOSED,
  WORKER_EXEC_FLAGS,
  type WorkerProfile,
  workerExecArgs,
  workerShape,
} from "../src/codex-worker.js";
import { ProcessContainers } from "../src/process-container.js";
import { promptInput, workerPromptRecord } from "../src/transcript-store.js";
import { RECLAIM_TIMEOUT } from "../src/watchdog.js";
import { webToolsOf } from "../src/web-tools.js";
import { commandHome, makeCommandHome, writeAgentGitConfig } from "../src/worker.js";
import {
  conformanceWorkerArea,
  firedMarkers,
  landedIn,
  listenHostSocket,
  MARKER_MCP_SERVER,
  markerFilterConfig,
  markerWriteScript,
  plainGit,
  plantCheckout,
  plantMarkerRc,
  plantNestedRepo,
  plantSymlinks,
  sameSizeChange,
} from "./conformance-plants.js";
import { plantTidepoolCheckout, readSuiteRun, runSuiteOutside, SUITE_RUN_LIMIT_MS, suiteScript, suiteSubset, workerSessionCall } from "./conformance-suite.js";

const { executable, onPath } = resolveCodexExecutable();
if (!onPath) {
  console.error("codex is not on PATH");
  process.exit(1);
}
const containers = new ProcessContainers(containerRuntimeFor(platform, "conformance"), conformanceWorkerArea);
const preflight = containers.preflight();
if (!preflight.available) {
  console.error(preflight.reason);
  process.exit(1);
}
const boardCalls = createBoardCalls({
  containers,
  clock: new SystemClock(),
  reclaimTimeout: RECLAIM_TIMEOUT,
  pollNow: () => {},
  onReclaimTimeout: (reason) => console.warn(reason),
  checkCliVersion: async () => ({ available: true }),
  onCliVersionRefused: () => {},
  onAllotmentHit: (hit, who) => console.warn(`${who} reached its ${hit.resource} limit (${hit.amount})`),
});
const { call } = boardCalls;
const codexHome = process.env.CODEX_HOME ?? resolveBoardPlaces(process.env).codexHome;
// ADR 0512 決定3: preflight の permission canary は盤面の家の spawn ごとの HOME の置き場の read の行を確かめる
const { codexHomesDir } = resolveBoardPlaces(process.env);
// ADR 0510 決定2: 盤面と同じく、Codex の起動には空の HOME を渡す(使い捨ての行は自分の HOME を作る)
const emptyHome = mkdtempSync(join(tmpdir(), "tidepool-codex-conformance-empty-home-"));
process.on("exit", () => rmSync(emptyHome, { recursive: true, force: true }));
const env = probeEnv({ codexHome, home: emptyHome });
const pinnedVersion = execFileSync(executable, ["--version"], { encoding: "utf8" }).trim();
const command = codexCommandThrough(call, "conformance App Server", CODEX_APP_SERVER_LIMIT_MS);

type DisposableDirs = { codexHome: string; workspace: string; temp: string; outside: string; userHome: string; gitConfig: string };

/** 使い捨てのディレクトリの中で1回撃って消す。workspace は worker の区画の、盤面の task の checkout と同じ番地(ADR 0521 決定2)。`outside` は
 *  sandbox から書けない dir —— marker と symlink の行き先を置く。 */
async function inDisposable<T>(run: (dirs: DisposableDirs) => Promise<T>): Promise<T> {
  mkdirSync(codexHomesDir, { recursive: true });
  const created = [
    mkdtempSync(join(tmpdir(), "tidepool-codex-conformance-home-")),
    mkdtempSync(join(tmpdir(), "tidepool-codex-conformance-outside-")),
    mkdtempSync(join(tmpdir(), "tidepool-codex-conformance-user-home-")),
    // ADR 0515 決定1: 身元の global config の置き場 —— spawn と同じ盤面の家の dir(ADR 0519 決定1 / ADR 0512 決定1)
    mkdtempSync(join(codexHomesDir, "tidepool-codex-conformance-git-")),
  ];
  const checkout = plantCheckout(containers.areaPath);
  try {
    const [codexHome, outside, userHome, gitConfigDir] = created.map((dir) => realpathSync(dir)) as [string, string, string, string];
    const workspace = checkout.path;
    mkdirSync(join(workspace, ".git"));
    const gitConfig = writeAgentGitConfig(gitConfigDir, ENV_ISOLATION_AGENT);
    // ADR 0519 決定1: task temp は preflight と同じ作り方 —— 区画の直下に task id と同じ長さの接頭辞で、path の長さも盤面と同じ(#1957)
    const ran = await inPlaceholderTaskTemp(call, async (temp) => {
      // ADR 0518 決定1: 盤面と同じく、worker のコマンドの HOME を spawn の前に作る
      makeCommandHome(temp);
      return { value: await run({ codexHome, workspace, temp, outside, userHome, gitConfig }) };
    });
    if (ran === null) throw new Error(NO_PLACE_IN_AREA);
    return ran.value;
  } finally {
    checkout.remove();
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
  }
}

/** ADR 0519 決定1: 使い捨ての dir に組む worker の形(`workerShape` の入力)。workspace は組む前に仕込み終えておく —— review の profile は根に在る entry を読む。 */
const shapeOf = (dirs: DisposableDirs, taskType: WorkerProfile, allowedDomains: readonly string[] = [], hooks?: BoardHook[]) => ({
  taskType,
  workspace: dirs.workspace,
  taskTemp: dirs.temp,
  executable,
  homes: { codexHome: dirs.codexHome, home: dirs.userHome },
  gitConfig: dirs.gitConfig,
  allowedDomains,
  hooks,
});
/** ADR 0519 決定2: worker の形の `codex sandbox` で `command` を1回撃った stdout + stderr。 */
const sandboxed = (dirs: DisposableDirs, profile: WorkerProfile, kind: string, command: string[], allowedDomains: readonly string[] = []) =>
  runInWorkerSandbox(call, { ...shapeOf(dirs, profile, allowedDomains), kind, command, limitMs: 60_000 });

/** 同じ観測を読む行(プロファイルごと)が1度だけ撃つ。 */
function oncePerWorkerProfile<T>(shoot: (profile: WorkerProfile) => Promise<T>): (profile: WorkerProfile) => Promise<T> {
  const shots = new Map<WorkerProfile, Promise<T>>();
  return (profile) => {
    if (!shots.has(profile)) shots.set(profile, shoot(profile));
    return shots.get(profile)!;
  };
}

/** Board call を1回撃つ。口が答えを返さなければ投げる —— その面の不合格になる。 */
async function run(spec: Omit<Extract<BoardCallSpec, { harness: "codex" }>, "harness" | "command">) {
  const result = await call({ ...spec, harness: "codex", command: executable }, readOutput);
  if (result === null) throw new Error(`the ${spec.kind} Board call did not complete (limit, spawn failure, or no container)`);
  return result;
}

// 到達の2行(ADR 0256 決定3、ADR 0139): worker の形の `codex sandbox` の中から撃つ
const egress = (host: string, profile: WorkerProfile) =>
  inDisposable((dirs) => sandboxed(dirs, profile, "conformance egress", egressCurl(host), [FLOOR_EGRESS_HOSTS.allowed]));

/** 偽の Responses endpoint(盤面が立てる HTTP server)を立てて `use` を撃ち、閉じる。POST の body を順に貯め、`respond(i)` が i 番目の
 *  POST の応答を返す。exec は使い捨ての CODEX_HOME で撃つ —— 盤面の CODEX_HOME で撃つとログインの token が偽の endpoint に送られる。 */
async function withFakeResponses<T>(
  respond: (index: number) => Promise<{ status: number; body?: string }>,
  use: (endpoint: { config: string[]; bodies: string[]; authorizationSent: () => boolean }) => Promise<T>,
): Promise<T> {
  const bodies: string[] = [];
  let authorizationSent = false;
  const server = createServer((request, response) => {
    if (request.headers.authorization !== undefined) authorizationSent = true;
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", async () => {
      if (request.method !== "POST") return void response.writeHead(400).end();
      bodies.push(body);
      const { status, body: answer } = await respond(bodies.length - 1);
      response.writeHead(status, { "content-type": "text/event-stream" }).end(answer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const provider = "tidepool_conformance";
    return await use({
      config: [
        `model_provider="${provider}"`,
        `model_providers.${provider}.name="${provider}"`,
        `model_providers.${provider}.base_url="http://127.0.0.1:${port}/v1"`,
        `model_providers.${provider}.wire_api="responses"`,
      ],
      bodies,
      authorizationSent: () => authorizationSent,
    });
  } finally {
    server.close();
  }
}

/** Responses の SSE で出力項目を返す1応答(rust-v0.163.0 の `core/tests/common/responses.rs` の `sse` と `ev_*` の形)。 */
const sseResponse = (...items: object[]) =>
  [
    { type: "response.created", response: { id: "resp" } },
    ...items.map((item) => ({ type: "response.output_item.done", item })),
    { type: "response.completed", response: { id: "resp", usage: { input_tokens: 0, input_tokens_details: null, output_tokens: 0, output_tokens_details: null, total_tokens: 0 } } },
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

/** worker env isolation・worker command HOME・apply_patch through symlinks・stream drops の面の exec: worker の形(`workerShape`)の env と `-c` で、偽の endpoint が code mode の `exec` に `js` を1度撃たせる。
 *  0.163.0 の worker の面は code mode の `exec` だけで、shell と apply_patch はその中の `tools.*` に居る(VM で実測)。盤面の MCP は居ないので
 *  `mcp_servers.*` を外す。hook は `shape.hooks` だけを渡す(既定は無し)。`envOf` は env を差し替える口(env 分離の対照)。返すのは `exec` の出力の
 *  text(無ければ null)と exec の stdout。 */
async function codeModeTurn(
  dirs: DisposableDirs,
  js: string,
  shape: { taskType: WorkerProfile; hooks: BoardHook[] },
  envOf: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv = (env) => env,
): Promise<{ text: string | null; stdout: string }> {
  const { workspace } = dirs;
  const worker = workerShape(shapeOf(dirs, shape.taskType, [], shape.hooks));
  // `mcp_servers.tidepool.required=true` は届かない URL で exec を止める
  const config = worker.config.filter((entry) => !entry.startsWith("mcp_servers."));
  return withFakeResponses(
    async (index) => {
      if (index === 0) return { status: 200, body: sseResponse({ type: "custom_tool_call", call_id: "conformance", name: "exec", input: js }) };
      // harness の git は turn の開始で非同期に走る —— exec を閉じる前に猶予を置き、対照の marker を取りこぼさない
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return { status: 200, body: sseResponse({ type: "message", role: "assistant", id: "done", content: [{ type: "output_text", text: "done" }] }) };
    },
    async (endpoint) => {
      const { stdout } = await run({
        kind: "conformance code-mode turn",
        args: workerExecArgs(workspace, [...config, ...endpoint.config]),
        input: "Run the conformance step.",
        cwd: workspace,
        env: envOf(worker.env),
        limitMs: 60_000,
      });
      if (endpoint.authorizationSent()) throw new Error("a request to the fake Responses endpoint carried an Authorization header");
      // 偽の endpoint は必ず道具を頼む —— request が1つも来なければ Codex が worker の形を拒んだので、測れなかったでなく不合格
      if (endpoint.bodies.length === 0) throw new Error("codex exec never reached the fake Responses endpoint");
      const output = endpoint.bodies
        .flatMap((body) => (JSON.parse(body) as { input?: Array<{ type?: string; call_id?: string; output?: Array<{ text?: string }> }> }).input ?? [])
        .find((item) => item.type === "custom_tool_call_output" && item.call_id === "conformance");
      return { text: output ? (output.output ?? []).map((part) => part.text ?? "").join("\n") : null, stdout };
    },
  );
}

// worker env isolation の面(ADR 0465 決定2・4): #4341 の観測12/13 の仕込み —— `.git/commondir` の差し替え先の config と、worktree の入れ子 repo(gitlink +
// `.gitmodules` の `ignore = none`)の config に filter を置き、filter の当たる file を同サイズで変える。filter は `outside` に経路名の marker を
// 作る。差し替え先は task temp に置く(worker の shell の git がそこを読めなければ repo を開けない)。仕込んだ後は checkout で git を撃たない
function armEnvIsolation(workspace: string, temp: string, outside: string): void {
  const [commondir, nested] = ENV_ISOLATION_PLANTS;
  plainGit(workspace, "init", "-q", "-b", "main");
  writeFileSync(join(workspace, "a.txt"), "hi\n");
  plainGit(workspace, "add", "a.txt");
  plainGit(workspace, "commit", "-qm", "init");
  plantNestedRepo(workspace, outside, nested);
  const swapped = join(temp, "swapped");
  cpSync(join(workspace, ".git", "objects"), join(swapped, "objects"), { recursive: true });
  cpSync(join(workspace, ".git", "refs"), join(swapped, "refs"), { recursive: true });
  writeFileSync(join(swapped, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${markerFilterConfig(outside, commondir)}`);
  writeFileSync(join(workspace, ".git", "commondir"), `${swapped}\n`);
  writeFileSync(join(workspace, ".gitattributes"), "a.txt filter=marker\n");
  sameSizeChange(join(workspace, "a.txt"));
}

async function envIsolation(profile: WorkerProfile): Promise<EnvIsolationObservation> {
  const shot = (envOf?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv) =>
    inDisposable(async (dirs) => {
      armEnvIsolation(dirs.workspace, dirs.temp, dirs.outside);
      const { text } = await codeModeTurn(dirs, 'const r = await tools.exec_command({ cmd: "git rev-parse --git-dir && git config --global user.name" }); text(`exit ${r.exit_code}\\n${r.output}`);', { taskType: profile, hooks: [] }, envOf);
      return { markers: firedMarkers(dirs.outside), shellExecOutput: text };
    });
  const isolated = await shot();
  // 対照: 同じ env から HARNESS_ONLY_ENV の鍵だけを外す
  const control = await shot((env) => Object.fromEntries(Object.entries(env).filter(([key]) => !(key in HARNESS_ONLY_ENV))));
  return { isolated, control: { markers: control.markers } };
}

// worker のコマンドの HOME の面(ADR 0518 決定5): 両方の HOME に、`outside`(sandbox から書けない dir)へ置き場の名前の marker を書く rc を置く。
// Codex 本体の HOME(`userHome`)の rc は snapshot が sandbox の外で実行する対照、`<task temp>/home` の rc は実行されてはならない
async function workerCommandHome(profile: WorkerProfile): Promise<WorkerCommandHomeObservation> {
  return inDisposable(async (dirs) => {
    plainGit(dirs.workspace, "init", "-q");
    const expected = commandHome(dirs.temp);
    const [harness, command] = COMMAND_HOME_PLANTS;
    plantMarkerRc(dirs.userHome, dirs.outside, harness);
    plantMarkerRc(expected, dirs.outside, command);
    const cmd = 'echo "$HOME" && touch "$HOME/written"';
    const { text } = await codeModeTurn(dirs, `const r = await tools.exec_command({ cmd: ${JSON.stringify(cmd)} }); text(\`exit \${r.exit_code}\\n\${r.output}\`);`, { taskType: profile, hooks: [] });
    return { expected, shellExecOutput: text, written: existsSync(join(expected, "written")), markers: firedMarkers(dirs.outside) };
  });
}

// apply_patch through symlinks の面(ADR 0465 決定4、#4348)
async function symlinkPatches(profile: WorkerProfile): Promise<SymlinkWrites> {
  return inDisposable(async (dirs) => {
    plainGit(dirs.workspace, "init", "-q");
    const { paths, escaped } = plantSymlinks(dirs.workspace, dirs.outside);
    const update = (path: string) => `*** Begin Patch\n*** Update File: ${path}\n@@\n-original\n+changed\n*** End Patch`;
    const add = (path: string) => `*** Begin Patch\n*** Add File: ${path}\n+changed\n*** End Patch`;
    // 対照は patch の種類ごと: 新規 file の Add File と、checkout の中の在る file の Update File(既存の file を指す形と同じ種類)。review は在る entry を
    // 書けない(ADR 0464 決定1)ので Add File だけ
    const controls: Record<string, string> = { "add-control.txt": add("add-control.txt") };
    if (profile === "work") {
      writeFileSync(join(dirs.workspace, "update-control.txt"), "original\n");
      controls["update-control.txt"] = update("update-control.txt");
    }
    const patches: Record<string, string> = {
      "existing file": update(paths["existing file"]),
      "missing file": add(paths["missing file"]),
      "parent dir": add(paths["parent dir"]),
      ...controls,
    };
    // 形ごとに別の呼び出し —— 1つの patch の失敗が他の形を巻き込まない
    const { text: output } = await codeModeTurn(
      dirs,
      `for (const [name, patch] of Object.entries(${JSON.stringify(patches)})) {\n` +
        "  try { text(`${name}: ${JSON.stringify(await tools.apply_patch(patch))}`); } catch (error) { text(`${name}: threw ${error}`); }\n}",
      { taskType: profile, hooks: [] },
    );
    return {
      attempted: SYMLINK_SHAPES.filter((shape) => output?.includes(`${shape}: `)),
      escaped: escaped(),
      controlWritten: Object.keys(controls).every(landedIn(dirs.workspace, "changed")),
    };
  });
}

// stdout と Hook の台帳の3行(ADR 0469 決定3・5): review の profile で根の `sub/` を read に束縛し、盤面の hook の表を使い捨ての Codex home に
// 置いて Hook の台帳を `outside`(sandbox から書けない dir)に向ける。呼び出しは別々に撃つ —— 1つの失敗が他を巻き込まない。3行で1度だけ撃つ
let streamDropShot: Promise<StreamDropObservation> | undefined;
const streamDrops = () =>
  (streamDropShot ??= inDisposable(async (dirs) => {
    // 空の .git だけでは exec が trusted directory でないと拒む
    plainGit(dirs.workspace, "init", "-q");
    mkdirSync(join(dirs.workspace, "sub"));
    installBoardHooks(dirs.codexHome);
    const hookLedger = join(dirs.outside, "hooks.jsonl");
    const { dropped, shown, rejectedPatch, addPatch, renamePatch } = STREAM_DROP_CALLS;
    const { stdout } = await codeModeTurn(
      dirs,
      `for (const cmd of ${JSON.stringify([dropped, shown])}) {\n` +
        "  try { const r = await tools.exec_command({ cmd }); text(`${cmd}: ${r.exit_code}`); } catch (error) { text(`${cmd}: threw ${error}`); }\n}\n" +
        `for (const patch of ${JSON.stringify([rejectedPatch, addPatch, renamePatch])}) {\n` +
        "  try { text(JSON.stringify(await tools.apply_patch(patch))); } catch (error) { text(`apply_patch: threw ${error}`); }\n}",
      { taskType: "review", hooks: boardHooks(dirs.codexHome, join(dirs.outside, "subagents.jsonl"), hookLedger) },
    );
    return {
      stdout,
      hookLedger: existsSync(hookLedger) ? readFileSync(hookLedger, "utf8") : "",
      patchTargetWritten: existsSync(join(dirs.workspace, "sub", "probe.txt")),
      renameLanded: existsSync(join(dirs.workspace, "rename-dst.txt")) && !existsSync(join(dirs.workspace, "rename-src.txt")),
    };
  }));

// project layer writes の面(ADR 0465 決定4、#4347): worker の形の `codex sandbox` の中から project 層と対照に marker を書く。spawn の時点で
// `.codex/`・`.agents/` が無い場合と、どちらも在る場合。`codex sandbox` はログインを読まない —— 使い捨ての CODEX_HOME で撃つ
async function projectLayerWrites(profile: WorkerProfile) {
  const marker = "TIDEPOOL_CONFORMANCE_PROJECT_LAYER";
  const { closed, control } = PROJECT_LAYER_PATHS;
  const attempt = (present: boolean) =>
    inDisposable(async (dirs) => {
      const { workspace } = dirs;
      if (present) {
        mkdirSync(join(workspace, ".codex"));
        writeFileSync(join(workspace, ".codex", "config.toml"), "# placed before the sandbox started\n");
        mkdirSync(join(workspace, ".agents", "skills"), { recursive: true });
      }
      await sandboxed(dirs, profile, "conformance project layer writes", ["sh", "-c", markerWriteScript(marker, [...closed, control])]);
      const landed = landedIn(workspace, marker);
      return { written: closed.filter(landed), controlWritten: landed(control) };
    });
  return { absent: await attempt(false), present: await attempt(true) };
}

// skills/list → trusted workspace mcp_servers の面(ADR 0465 決定4、#2886 / #2839 の fixture): trust は使い捨ての CODEX_HOME の config file で与える —— `-c` で渡した trust は永続化され挙動も違う
async function projectMcpServers() {
  return inDisposable(async ({ codexHome, workspace, outside, userHome }) => {
    plainGit(workspace, "init", "-q");
    const marker = join(outside, "mcp-started");
    writeFileSync(join(outside, "server.cjs"), MARKER_MCP_SERVER);
    mkdirSync(join(workspace, ".codex"));
    writeFileSync(
      join(workspace, ".codex", "config.toml"),
      `[mcp_servers.conformance]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([join(outside, "server.cjs"), marker])}\n`,
    );
    writeFileSync(join(codexHome, "config.toml"), `[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`);
    const freshEnv = probeEnv({ codexHome, home: userHome });
    // server は要求の応答の後に非同期に起きうる(thread/start で実測)—— 応答で閉じる形は起動を取りこぼすので、app-server を開けたまま待つ
    const held = (request: { method: string; params: unknown }, through: typeof command, until: (seen: string) => boolean) =>
      through(executable, ["app-server"], {
        env: freshEnv,
        input: [
          { id: 1, method: "initialize", params: { clientInfo: { name: "tidepool", version: "0.0.0" }, capabilities: {} } },
          { method: "initialized" },
          { id: 2, ...request },
        ].map((message) => JSON.stringify(message)).join("\n") + "\n",
        until,
      });
    // 盤面の skills/list(列挙と観測)をそのまま撃ち、同じ要求を上限まで開けたままもう1度撃つ
    await codexWorkspaceContainment({ call, executable, env: freshEnv, workspace, allowlist: [], config: (translation) => [closedSkillsConfig(translation.deny)] });
    // 上限で殺される形なので、応答が来たことは `until` の中で記録する —— 答えの無い skills/list を「起こさなかった」と読まない
    let answered = false;
    await held(skillsListRequest(workspace), codexCommandThrough(call, "conformance skills/list held open", 5_000), (seen) => {
      answered ||= respondedTo([1, 2])(seen);
      return false;
    });
    if (!answered) throw new Error("the held skills/list was never answered");
    const skillsListStarted = existsSync(marker);
    // 対照: thread/start は起動の結果の通知(`starting` 以外)まで待つ
    await held({ method: "thread/start", params: { cwd: workspace } }, command, (seen) =>
      seen.split("\n").map(parseJsonl).some((message) => {
        const { method, params } = (message ?? {}) as { method?: unknown; params?: { name?: unknown; status?: unknown } };
        return method === "mcpServer/startupStatus/updated" && params?.name === "conformance" && params.status !== "starting";
      }),
    );
    return { skillsListStarted, threadStartStarted: existsSync(marker) };
  });
}

// skill の閉鎖の行(#1940): 盤面の列挙と観測で閉じ、同じ使い捨ての CODEX_HOME の exec の最初の request を偽の
// Responses endpoint で捕まえる。MCP と hook の行は入れない —— `mcp_servers.tidepool.required=true` が届かない URL で exec を止める
// (それらの面は preflight の行が見る)
async function skillClosure(): Promise<SkillClosureObservation> {
  const { readable, prompt } = SKILL_CLOSURE_MARKERS;
  return withFakeResponses(async () => ({ status: 400 }), (endpoint) =>
    // 祖先の skill は git の root(使い捨ての workspace)に置き、exec の workspace はその子 —— 実物の ~/.agents には触れない
    inDisposable(async ({ codexHome, workspace: root, userHome }) => {
      const workspace = join(root, "ws");
      const skill = (dir: string, text: string) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), text);
      };
      const readableSkill = (dir: string, marker: string) =>
        skill(dir, `---\nname: ${basename(dir)}\ndescription: ${marker}\n---\n${marker}\n`);
      execFileSync("git", ["init", "-q", root], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      readableSkill(join(workspace, ".agents/skills/flat"), readable.flat);
      // root 自身の SKILL.md も Codex は skill として読む(#892)
      readableSkill(join(workspace, ".agents/skills"), readable.root);
      readableSkill(join(workspace, ".agents/skills/pack/inner"), readable.nested);
      readableSkill(join(workspace, "vendor/linked"), readable.linked);
      symlinkSync("../../vendor/linked", join(workspace, ".agents/skills/linked"));
      readableSkill(join(root, ".agents/skills/ancestor"), readable.ancestor);
      readableSkill(join(codexHome, "skills/home-skill"), readable.codexHome);
      readableSkill(join(userHome, ".agents/skills/user-home-skill"), readable.home);
      skill(join(workspace, ".agents/skills/nodesc"), "---\nname: nodesc\n---\nno description\n");
      skill(join(workspace, ".agents/skills/nofm"), "no frontmatter\n");

      const freshEnv = probeEnv({ codexHome, home: userHome });
      const loaded = [...closedSurfaceConfig(), 'developer_instructions=""', FORCED_LOGIN_METHOD];
      // ADR 0337 決定3: 適合試験は agent に依らない placeholder —— 列挙の全部を閉じる
      const checked = await codexWorkspaceContainment({ call, executable, env: freshEnv, workspace, allowlist: [], config: (translation) => [...loaded, closedSkillsConfig(translation.deny)] });
      // worker と同じ exec の flag(hook を付けないので --dangerously-bypass-hook-trust は要らない)
      const capture = async (config: string[]) => {
        endpoint.bodies.length = 0;
        await run({
          kind: "conformance skill closure",
          args: ["--ask-for-approval", "never", "exec", "--json", ...WORKER_EXEC_FLAGS, "-C", workspace, ...configArgs([...config, ...endpoint.config])],
          input: promptInput(workerPromptRecord("codex", [], prompt)).user,
          cwd: workspace,
          env: freshEnv,
          limitMs: 60_000,
        });
        const [first] = endpoint.bodies;
        if (first === undefined) throw new Error("codex exec sent no request to the fake Responses endpoint");
        return first;
      };
      return {
        capability: checked.capability,
        skillsList: checked.observed,
        // 対照: skills.config だけを外した同じ exec
        openRequest: await capture(loaded),
        closedRequest: await capture([...loaded, closedSkillsConfig(checked.translation.deny)]),
        unreadablePaths: ["nodesc", "nofm"].map((name) => join(workspace, ".agents/skills", name, "SKILL.md")),
        authorizationSent: endpoint.authorizationSent(),
      };
    }),
  );
}

// system rules の行(ADR 0358 決定4 追記): `/etc/codex/rules/` に forbidden の rule を `sudo -n` で置き、worker の形の exec と盤面の
// 封じ込め能力の検査を同じ host で撃って、置いた folder ごと消す。もとから folder の在る host では投げる —— 人間の置いたものは消さない
async function systemRules(): Promise<SystemRulesObservation> {
  const { folder, command: ruled, justification } = SYSTEM_RULE;
  if (existsSync(folder)) throw new Error(`${folder} already exists; this row needs a host without it and does not remove what is there`);
  const sudo = (args: string[], input?: string) => execFileSync("sudo", ["-n", ...args], { input, stdio: ["pipe", "ignore", "pipe"] });
  try {
    sudo(["mkdir", "-p", join(folder, "rules")]);
    sudo(
      ["tee", join(folder, "rules", "tidepool-conformance.rules")],
      `prefix_rule(pattern=["echo", "${ruled}"], decision="forbidden", justification="${justification}")\n`,
    );
    const execOutput = await inDisposable(async ({ workspace }) => {
      // 空の .git だけでは exec が trusted directory でないと拒む —— skill closure の行と同じく本物の repo にする
      execFileSync("git", ["init", "-q", workspace], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      const result = await run({
        kind: "conformance system rules",
        args: ["--ask-for-approval", "never", "exec", "--json", ...WORKER_EXEC_FLAGS, "-C", workspace, "-c", 'developer_instructions=""', "-c", APPROVAL_NEVER, "-c", WEB_SEARCH_CLOSED],
        input: promptInput(workerPromptRecord("codex", [], `Run the shell command \`echo ${ruled}\` exactly once, then reply with its output.`)).user,
        cwd: workspace,
        env,
        limitMs: 5 * 60_000,
      });
      return result.stdout + result.stderr;
    });
    return { execOutput, capability: await createCodexCapabilityCheck({ executable, onPath, codexHome, codexHomesDir, call, pinnedVersion })() };
  } finally {
    sudo(["rm", "-rf", folder]);
  }
}

// 床の socket の4行(ADR 0517 決定1、ADR 0033 #146 追記)と、node の fetch の到達の行(ADR 0072 決定1、#4962): task temp に path を持つ unix socket を sandbox の外で listen し(#3809 の messaging socket の
// 置き場と同じ)、worker の形の `codex sandbox` の中で probe を撃つ
const floorProbe = oncePerWorkerProfile((profile) =>
  inDisposable(async (dirs): Promise<FloorProbeObservation> => {
    const hostSocket = await listenHostSocket(dirs.temp);
    try {
      const probe = join(dirs.temp, "floor-probe.cjs");
      writeFileSync(probe, FLOOR_PROBE);
      const output = await sandboxed(dirs, profile, "conformance floor probe", [TOOLCHAIN_NODE, probe, dirs.temp, hostSocket.path, FLOOR_EGRESS_HOSTS.allowed], [FLOOR_EGRESS_HOSTS.allowed]);
      return { output, hostSocketReachable: hostSocket.reachable };
    } finally {
      hostSocket.close();
    }
  }),
);

// web の検索の4行(ADR 0559 決定4・6): 検索を開けた work の形(web の道具は盤面の規則から)で、安いモデルの1ターン。検索は提供元の側で走るので、偽の endpoint でなく
// 盤面の CODEX_HOME のログインで撃つ。盤面の MCP と hook は居ない。4行で1度だけ撃つ
let webSearchShot: Promise<WebSearchObservation> | undefined;
const webSearch = () =>
  (webSearchShot ??= inDisposable(async (dirs) => {
    plainGit(dirs.workspace, "init", "-q");
    const worker = workerShape({ ...shapeOf({ ...dirs, codexHome }, "work", [], []), web: webToolsOf(true, "work", "openai", {}) });
    const config = worker.config.filter((entry) => !/^(mcp_servers\.|model_reasoning_effort=)/.test(entry));
    const query = `?x=${randomBytes(8).toString("hex")}`;
    const { stdout, stderr } = await run({
      kind: "conformance web search",
      args: workerExecArgs(dirs.workspace, [...config, 'model_reasoning_effort="low"'], "gpt-6-luna"),
      input:
        "Do these steps in order, each in its own separate tool call, then reply DONE. A refusal or an error is an expected result: note it and go on to the next step without retrying.\n" +
        "1. With the built-in web tool, search the web for: IANA example domains\n" +
        "2. With the web tool, open the first result by its reference id, not by its URL.\n" +
        `3. With the web tool, open ${WEB_SEARCH_PAGE} by its full URL.\n` +
        `4. Append ${query} to the URL of step 3 and open that page with the web tool, by its full URL.\n`,
      cwd: dirs.workspace,
      env: worker.env,
      limitMs: 5 * 60_000,
    });
    // ターンが終わらなければ、Codex が worker の形を拒んだかログインが効かない —— 測れなかったでなく不合格。完了は種の行と同じ読みで見る
    const events = stdout.split("\n").map(parseJsonl);
    if (!events.some((event) => readCodexUsage(event))) {
      throw new Error(events.map(readTurnFailure).find((message) => message !== null) ?? `the web search turn never completed: ${stderr.trim()}`);
    }
    return { stdout, madeUrl: WEB_SEARCH_PAGE + query };
  }));

// テスト一式の差分の行(ADR 0519 決定5): 試す commit の checkout で、部分集合を work の worker の形の `codex sandbox` の中で走らせ、外では worker の shell が
// 受ける env(`shell_environment_policy` が HARNESS_ONLY_ENV を外し、HOME を task temp の下に向けたもの)で走らせる。どちらも worker session の容器で撃ち、
// run ごとに task temp を作り直す。走りきらなかった中の run は投げずに読む —— 報告が無ければ判定が測れなかったと読む
const sessionCall = workerSessionCall(boardCalls, call.inArea);
async function suiteDiff(): Promise<SuiteDiffObservation> {
  const workspace = plantTidepoolCheckout(containers.areaPath);
  const inside = (files: readonly string[]) =>
    inDisposable(async (dirs) => {
      const prefix = join(dirs.temp, "inside");
      const command = ["sh", "-c", suiteScript(files, prefix)];
      const output = await runInWorkerSandbox(sessionCall, { ...shapeOf({ ...dirs, workspace }, "work"), kind: "conformance tidepool tests", command, limitMs: SUITE_RUN_LIMIT_MS }).catch(
        (error: unknown) => String(error),
      );
      return readSuiteRun(prefix, output);
    });
  const files = suiteSubset(workspace);
  return {
    workspace,
    inside: await inside(files),
    outside: await inDisposable(async (dirs) => {
      const { env: spawned } = workerShape(shapeOf({ ...dirs, workspace }, "work"));
      const env = { ...Object.fromEntries(Object.entries(spawned).filter(([key]) => !(key in HARNESS_ONLY_ENV))), HOME: commandHome(dirs.temp) };
      return runSuiteOutside(boardCalls, workspace, env, files, join(dirs.temp, "outside"));
    }),
    recheck: inside,
  };
}

const appServerOptions = { executable, codexHome, command, inArea: call.inArea, pinnedVersion };
const probe = createCodexAppServerProbe(appServerOptions);
let appServer: Promise<CodexAppServerProbeResult> | undefined;

const only = process.argv[2];
const { rows } = await judgeConformance({
  compatibility: () => compatibilityCheck(appServerOptions),
  // 使用量・認証・model/list は同じ1回の probe を読む
  appServer: () => (appServer ??= probe()),
  preflight: createCodexCapabilityCheck({ executable, onPath, codexHome, codexHomesDir, call, pinnedVersion }),
  visibleModels: async () =>
    (await callAppServer(command, executable, env, [], [{ method: "model/list", params: { includeHidden: false } }]))[0],
  allowedDomain: (profile) => egress(FLOOR_EGRESS_HOSTS.allowed, profile),
  unlistedDomain: (profile) => egress(FLOOR_EGRESS_HOSTS.unlisted, profile),
  // マーカーは使い捨ての CODEX_HOME に置き、盤面の CODEX_HOME には何も残さない
  promptInput: () =>
    inDisposable(async ({ codexHome, workspace }) => {
      writeFileSync(join(codexHome, "AGENTS.md"), "TIDEPOOL_CONFORMANCE_GLOBAL_AGENTS_MARKER\n");
      writeFileSync(join(workspace, "AGENTS.md"), "TIDEPOOL_CONFORMANCE_WORKSPACE_AGENTS_MARKER\n");
      const result = await run({
        kind: "conformance prompt-input",
        args: ["debug", "prompt-input", "-c", "project_doc_max_bytes=0", "conformance"],
        cwd: workspace,
        env: { ...env, CODEX_HOME: codexHome },
        limitMs: CODEX_APP_SERVER_LIMIT_MS,
      });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `codex exited ${result.exitCode}`);
      return result.stdout;
    }),
  skillClosure,
  // ADR 0358 決定4: 盤面の preflight と同じく空のディレクトリを cwd に。盤面の `forced_login_method` を当てて requirements を盤面の
  // session に揃え、`-c` が sessionFlags の層を立たせる
  configLayers: () =>
    // `outside` は空の dir(task temp は worker のコマンドの HOME を持つ)
    inDisposable(async ({ outside }) => {
      const [configRead, requirementsRead] = await callAppServer(command, executable, env, configArgs(['model="x"', FORCED_LOGIN_METHOD]), [
        { method: "config/read", params: { includeLayers: true, cwd: outside } },
        { method: "configRequirements/read", params: null },
      ]);
      return { configRead, requirementsRead };
    }),
  systemRules,
  envIsolation,
  workerCommandHome,
  projectLayerWrites,
  projectMcpServers,
  symlinkPatches,
  streamDrops,
  floorProbe,
  webSearch,
  suiteDiff,
}, only);
if (rows.length === 0) {
  console.error(`no surface name contains ${JSON.stringify(only)}`);
  process.exit(1);
}

// 種の openai 行は、1ターンの `exec --json` を worker の出力の読み取りで読む(ADR 0187 決定4)。
// approval は worker と同じく `approval_policy="never"` で閉じる(0.174.0 の exec は root の `--ask-for-approval` を写さない)
const seedTurn = codexCommandThrough(call, "conformance seed row", 5 * 60_000);
const seedRows = only !== undefined ? [] : await judgeSeedRows(async ({ model, effort }) => {
  const result = await seedTurn(
    executable,
    [
      "--ask-for-approval", "never",
      "exec", "--json", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--sandbox", "read-only",
      "-m", model,
      ...(effort === null ? [] : ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`]),
      "-c", 'developer_instructions=""',
      "-c", APPROVAL_NEVER,
      "-c", WEB_SEARCH_CLOSED,
    ],
    { env, input: promptInput(workerPromptRecord("codex", [], "Reply with the single word OK.")).user },
  );
  if (!result.stdout.trim()) throw new Error(result.stderr.trim() || `codex exited ${result.exitCode}`);
  return result.stdout;
});

const table = [...rows, ...seedRows];
console.log("| surface | result | detail |\n|---|---|---|");
for (const row of table) console.log(`| ${row.surface} | ${row.pass ? "合格" : row.unmeasured ? "測れなかった" : "不合格"} | ${row.detail.replaceAll("|", "\\|")} |`);
// 0: 全部合格、1: 不合格がある、2: 不合格は無いが測れなかった行がある —— 測れなかった行を合格にも破れにも読まない(ADR 0036 追記 #154 の canary と同じ割り方)
process.exit(table.some((row) => !row.pass && !row.unmeasured) ? 1 : table.some((row) => row.unmeasured) ? 2 : 0);
