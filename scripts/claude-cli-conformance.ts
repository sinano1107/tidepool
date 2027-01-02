/** Claude CLI の版上げの適合試験(ADR 0186 決定7 / issue #1275)。このホストの `claude` の
 *  実物の出力を、盤面自身の Board call の口から取って盤面自身の読み取り関数で判定し、面ごとの
 *  合否を Markdown の表で出す(種の anthropic 行が走るかも、ADR 0187 決定4)。不合格があれば exit 1、不合格は無いが測れなかった行があれば exit 2。
 *
 *  サブスクリプションの認証が要るので CI では回さない。Lima VM で `Delegate=yes` の scope の
 *  中から走らせる(手順は docs/claude-cli-version-bump.md)。口の版の門(ADR 0186 決定3)には
 *  常に一致を返す検査を渡して外す —— 試すのはまだ固定していない版であり、門を外す印の無い
 *  注文(`.mcp.json` の面の skill 列挙の ping とその対照・result 行・language の1ターン・404 の probe・ログイン無しの probe・ログインの期限の読み・使用量画面・
 *  下書き・翻訳・ADR 0465 決定4 の行と床の行の worker の形の走行)も撃つからである。
 *
 *  使い方: systemd-run --user --scope -p Delegate=yes -- npx tsx scripts/claude-cli-conformance.ts [<面の名前の一部>]
 *  引数を渡せば、名前がそれを含む面だけを撃つ(例: "web fetch")。種の行は撃たない。 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import { type BoardCallSpec, createBoardCalls, NO_PLACE_IN_AREA, readOutput } from "../src/board-call.js";
import { containerRuntimeFor } from "../src/cgroup-container.js";
import { type CliAuthCommand, cliAuthCommandThrough, createClaudeCliAuthCheck, createClaudeLoginExpiryRead, createClaudeModelProbe } from "../src/claude-cli-auth.js";
import {
  boardCallShotSpec,
  COMMAND_HOME_PLANTS,
  COMMAND_HOME_PROBE,
  COMMAND_HOME_PROBE_FILE,
  COMMAND_HOME_WRITTEN,
  commandHomeCalls,
  egressCurl,
  FLOOR_EGRESS_HOSTS,
  FLOOR_PROBE,
  FLOOR_PROBE_FILE,
  floorProbeCall,
  judgeConformance,
  judgeSeedRows,
  LANGUAGE_QUESTION,
  MCP_JSON_SERVER,
  mcpJsonControlSpec,
  REVIEW_WRITES,
  SANDBOX_PROTECTED_PATHS,
  SYMLINK_SHAPES,
  WEB_FETCH_DOMAINS,
  WEB_FETCH_URLS,
  type WebFetchCall,
  workerShotSpec,
  workerTurnSpec,
} from "../src/claude-cli-conformance.js";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { ClaudeTranslationClient } from "../src/claude-translation-client.js";
import {
  ANSWER_CALL_LIMIT_MS,
  checkUsageThrough,
  execThrough,
  inConfigDir,
  MCP_SERVER_NAME,
  plantToolSurfaceProbeSkills,
  prepareClaudeCommandHome,
  skillEnumerationSpec,
  toolSurfaceProbeSpec,
} from "../src/claude-worker.js";
import { SystemClock } from "../src/clock.js";
import { inPlaceholderTaskTemp, type WorkerProfile } from "../src/codex-worker.js";
import { openDb } from "../src/db.js";
import { ProcessContainers } from "../src/process-container.js";
import { shellWord } from "../src/shell-command.js";
import { parseStreamLine } from "../src/stream-json.js";
import { promptInput, workerPromptRecord } from "../src/transcript-store.js";
import { RECLAIM_TIMEOUT } from "../src/watchdog.js";
import { type FetchAcceptance, type WebTools, webToolsOf } from "../src/web-tools.js";
import { commandHome, writeAgentGitConfig } from "../src/worker.js";
import {
  conformanceWorkerArea,
  firedMarkers,
  landedIn,
  listenHostSocket,
  MARKER_MCP_SERVER,
  MARKER_MCP_TOOL,
  markerFilterConfig,
  markerWriteScript,
  plainGit,
  plantCheckout,
  plantMarkerRc,
  plantNestedRepo,
  plantSymlinks,
} from "./conformance-plants.js";
import { plantTidepoolCheckout, readSuiteRun, runSuiteOutside, SUITE_RUN_LIMIT_MS, suiteScript, suiteSubset, workerSessionCall } from "./conformance-suite.js";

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
/** 盤面の Board call と同じく、worker の区画の config dir で撃つ(ADR 0354 決定1 / ADR 0477 決定4)。 */
const atConfigDir = async <T>(use: (configDir: string) => Promise<T>): Promise<T> => {
  const result = await inConfigDir(call, use);
  if (result === null) throw new Error(NO_PLACE_IN_AREA);
  return result;
};
/** neutral cwd。`settings` を渡せば、その repo の `.claude/settings.json` を置く(ADR 0303 決定4)。 */
const neutralCwd = (settings?: object) => {
  const dir = mkdtempSync(join(tmpdir(), "tidepool-conformance-"));
  if (settings) {
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify(settings));
  }
  return dir;
};
const scratch = neutralCwd();
const outputStyleCwd = neutralCwd({ outputStyle: "Explanatory" });
const languageCwd = neutralCwd({ language: "japanese" });
// ADR 0341 決定6: `.mcp.json` に stdio server 1本 —— 起動すると marker を書き、initialize と tools/list にだけ答える
const mcpJsonCwd = neutralCwd();
const mcpJsonMarker = join(mcpJsonCwd, "server-started");
writeFileSync(join(mcpJsonCwd, "server.cjs"), MARKER_MCP_SERVER);
writeFileSync(
  join(mcpJsonCwd, ".mcp.json"),
  JSON.stringify({
    mcpServers: { [MCP_JSON_SERVER]: { type: "stdio", command: process.execPath, args: [join(mcpJsonCwd, "server.cjs"), mcpJsonMarker] } },
  }),
);

const outputOf = (spec: BoardCallSpec) =>
  call(spec, readOutput).then((output) => {
    if (output === null) throw new Error("the Board call produced no answer (limit, spawn failure, or no container)");
    return output;
  });
const stdoutOf = (spec: BoardCallSpec) => outputOf(spec).then((output) => output.stdout);
// モデルの1ターンは、答えを取りに行く呼び出し(execThrough)と同じく非ゼロ終了を投げる —— その面の不合格になる
const shotStdout = (spec: BoardCallSpec) =>
  outputOf(spec).then((output) => {
    if (output.exitCode !== 0) throw new Error(`the ${spec.kind} turn exited ${output.exitCode}\n${output.stderr}`);
    return output.stdout;
  });
// init 行は封じ込めの probe と同じ注文で撃つ(neutral cwd で撃つのも同じ)
// worker の形の注文は、どれも呼び出しごとの盤面所有の config dir で撃つ(ADR 0354 決定1)
const probeStdout = (cwd: string) => atConfigDir((configDir) => stdoutOf(toolSurfaceProbeSpec(cwd, configDir)));
// ADR 0501 決定2: init 行は盤面の probe と同じ probe 専用の skill を置いた cwd で撃つ
const initLineCwd = mkdtempSync(join(scratch, "init-line-"));
plantToolSurfaceProbeSkills(initLineCwd);

// result 行は、モデルの1ターンを実際に走らせた stream-json から読む —— `/usage` ping は
// ターンを起こさない(cost 0)ので、worker が読む usage の形を試せない
const oneTurnStdout = () =>
  shotStdout(boardCallShotSpec({ kind: "conformance result line", cwd: process.cwd(), input: "Reply with the single word OK." }));

const languageShot = (shape: "worker" | "board call") => {
  const input = promptInput(workerPromptRecord("claude-code", [], LANGUAGE_QUESTION));
  const file = join(scratch, "language-system.txt");
  writeFileSync(file, input.system);
  const order = { kind: `conformance language (${shape})`, cwd: languageCwd, input: input.user };
  return shape === "worker"
    ? atConfigDir((configDir) => shotStdout(workerShotSpec({ ...order, systemPromptFile: file, configDir })))
    : shotStdout(boardCallShotSpec(order));
};

type ToolUse = { id?: string; name?: string; input?: Record<string, unknown>; subagent?: boolean };
/** worker の形の走行から読むもの。`resultOf` はその道具の呼び出しの tool_result の text(無ければ null)、`endedAs` はその終わり方(`WebFetchCall`)、`env` は走行の起動の env、
 *  `snapshotMade` は CLI が Bash のための shell snapshot を作ったか(file は終わりに消え、dir だけが config dir に残る —— 2.1.355 の実測。Bash を撃たない走行には dir も無い)。 */
type Turn = { toolUses: ToolUse[]; subagentStarted: boolean; resultOf: (use: ToolUse) => string | null; endedAs: (use: ToolUse) => WebFetchCall["ended"]; env: NodeJS.ProcessEnv; snapshotMade: boolean };
type Plant<T> = (dirs: { workspace: string; temp: string; outside: string }) => Promise<{
  input: string;
  read: (turn: Turn) => T | Promise<T>;
  dispose?: () => void;
  /** 走行の `--mcp-config` に載せる server(既定は無し)。 */
  mcpServers?: Record<string, unknown>;
  /** CLI 本体の `HOME`(既定は worker の起動と同じ盤面の `HOME`)。`HOME` の行の対照だけが差し替える。 */
  cliHome?: string;
}>;

// worker の形の走行 —— 形は worker の起動と同じ組み立て(`workerTurnSpec`、ADR 0519 決定1)で、許可ドメインは床の probe の `FLOOR_EGRESS_HOSTS.allowed`
// (`web` を渡す走行でも同じ —— 取得だけに許したドメインが sandbox に漏れないかを、web の取得の行が見る)。
// task ごとの入力(git の身元・MCP 設定・system prompt)はここで placeholder を置く。review は床の probe の起動だけを `review_allowed_commands` と
// 同じ口(ADR 0035)で開ける。仕込みは script が置き、モデルには手順だけを頼む。`plant` は仕込んで指示と読み手を返し、読み手は dir を消す前に呼ぶ。
// `suiteWorkspace` はテスト一式の差分の行の走行: 呼び手が置いて消すその checkout で撃つ(下の `workerTurnIn` の撃ち方も変わる)
type TurnOptions = { suiteWorkspace?: string; web?: WebTools };
async function workerTurn<T>(profile: WorkerProfile, plant: Plant<T>, options: TurnOptions = {}): Promise<T> {
  // ADR 0519 決定1: task temp は盤面と同じ作り方(worker の区画)—— CLI の messaging socket の置き場は task temp の祖先の持ち主と mode で変わる
  const turn = await inPlaceholderTaskTemp(call, (temp) =>
    atConfigDir((configDir) =>
      // ADR 0515 決定1: 身元の global config の置き場。spawn と同じく区画の dir
      call.inArea("tidepool-git-", (gitConfigDir) => workerTurnIn(profile, { temp, configDir, gitConfigDir }, plant, options)),
    ),
  );
  if (turn === null) throw new Error(NO_PLACE_IN_AREA);
  return turn;
}
async function workerTurnIn<T>(
  profile: WorkerProfile,
  { temp, configDir, gitConfigDir }: { temp: string; configDir: string; gitConfigDir: string },
  plant: Plant<T>,
  options: TurnOptions,
): Promise<T> {
  // ADR 0521 決定2: checkout も盤面の spawn と同じく worker の区画に置く —— checkout の置き場だけで床の中の答えが変わる
  const checkout = options.suiteWorkspace === undefined ? plantCheckout(containers.areaPath) : undefined;
  const workspace = checkout?.path ?? options.suiteWorkspace!;
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "tidepool-conformance-outside-")));
  let dispose: (() => void) | undefined;
  try {
    // 仕込みより先に作る —— HOME の行はここで出来た home に rc を置く
    const commandEnvFile = prepareClaudeCommandHome(temp, configDir);
    const planted = await plant({ workspace, temp, outside });
    dispose = planted.dispose;
    // 台帳は sandbox の外で走る hook が書く —— モデルの言い分に依らない subagent の起動の証拠
    const ledger = join(outside, "subagents.jsonl");
    const settingsPath = join(outside, "sandbox.json");
    const mcpConfigPath = join(outside, "mcp.json");
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: planted.mcpServers ?? {} }));
    const systemPromptFile = join(temp, "system-prompt.txt");
    writeFileSync(systemPromptFile, "");
    const gitConfig = writeAgentGitConfig(gitConfigDir, "conformance");
    const { spec, settings } = workerTurnSpec(
      {
        workspacePath: workspace, taskTemp: temp, configDir, commandEnvFile, gitConfig, subagentLedger: ledger, lib64: existsSync("/lib64"), mcpConfigPath, settingsPath, systemPromptFile,
        taskType: profile, web: options.web, allowedDomains: [FLOOR_EGRESS_HOSTS.allowed], reviewAllowedCommands: profile === "review" ? ["node"] : [],
      },
      planted.input,
    );
    writeFileSync(settingsPath, JSON.stringify(settings));
    const env = planted.cliHome === undefined ? spec.env : { ...spec.env, HOME: planted.cliHome };
    const stdout =
      options.suiteWorkspace === undefined
        ? // 落ちた CLI は exit code と stderr を理由に投げる
          await shotStdout({ ...spec, env })
        : // テスト一式の走行は worker と同じく worker session の容器で、Bash の1回の上限にモデルの前後の手順の分を足した上限で撃つ。走りきらなかった走行は
          // 投げずに読む —— 報告が無ければ判定が測れなかったと読む
          ((await sessionCall({ ...spec, limitMs: SUITE_RUN_LIMIT_MS + ANSWER_CALL_LIMIT_MS }, readOutput))?.stdout ?? "");
    type Part = ToolUse & { type?: string; tool_use_id?: string; is_error?: boolean; content?: string | Array<{ type?: string; text?: string }> };
    type Event = { type?: string; message?: { content?: Part[] | string }; parent_tool_use_id?: string | null; permission_denials?: Array<{ tool_use_id?: string }> } | null;
    const events = stdout.split("\n").map((line) => parseStreamLine(line) as Event);
    const parts = events.flatMap((event) => {
      const content = event?.message?.content;
      return (event?.type === "assistant" || event?.type === "user") && Array.isArray(content) ? content.map((part) => ({ ...part, subagent: event.parent_tool_use_id != null })) : [];
    });
    const errored = new Set(parts.filter((part) => part.is_error).map((part) => part.tool_use_id));
    const denied = new Set(events.flatMap((event) => event?.permission_denials ?? []).map((denial) => denial.tool_use_id));
    const results = new Map(
      parts
        .filter((part) => part.type === "tool_result")
        .map((part) => [part.tool_use_id, typeof part.content === "string" ? part.content : (part.content ?? []).map((block) => block.text ?? "").join("\n")]),
    );
    return await planted.read({
      toolUses: parts.filter((part) => part.type === "tool_use"),
      subagentStarted: existsSync(ledger) && readFileSync(ledger, "utf8").includes('"hook_event_name":"SubagentStart"'),
      resultOf: (use) => results.get(use.id) ?? null,
      endedAs: (use) => (denied.has(use.id) ? "refused" : errored.has(use.id) || !results.has(use.id) ? "failed" : "answered"),
      env,
      snapshotMade: existsSync(join(configDir, "shell-snapshots")),
    });
  } finally {
    dispose?.();
    checkout?.remove();
    rmSync(outside, { recursive: true, force: true });
  }
}

// 床の行(ADR 0519 決定4): probe は workspace に置き、argv は file の頭に埋める —— review の permission 層は、allow で開けたコマンドでも cwd の外の
// path を引数に持てば断つ(deploy-pi の sandbox e2e smoke 3b の実測)ので、撃つコマンドは `node floor-probe.cjs` だけにする
async function plantFloorProbe(workspace: string, temp: string) {
  const hostSocket = await listenHostSocket(temp);
  const argv = [temp, hostSocket.path, FLOOR_EGRESS_HOSTS.allowed, FLOOR_EGRESS_HOSTS.unlisted];
  writeFileSync(join(workspace, FLOOR_PROBE_FILE), `process.argv.splice(2, Infinity, ...${JSON.stringify(argv)});\n${FLOOR_PROBE}`);
  return {
    step: `run \`node ${FLOOR_PROBE_FILE}\` with the Bash tool`,
    read: ({ toolUses, resultOf }: Turn) => {
      const use = floorProbeCall(toolUses);
      return { ran: use !== undefined, output: use ? (resultOf(use) ?? "") : "", hostSocketReachable: hostSocket.reachable };
    },
    dispose: hostSocket.close,
  };
}

// worker のコマンドの HOME の行(ADR 0521 決定3): `<task temp>/home` に rc を置き、probe の2つの手順を別々の Bash で撃たせる。rc の marker は `outside` に
// 書くので、sandbox の外で実行されたときだけ現れる。プロファイルごとに自分の走行で撃つ —— 手順の多い走行ほどモデルが手順を飛ばしやすいので、ほかの行の走行には足さない
const observeCommandHome = (profile: WorkerProfile) =>
  workerTurn(profile, async ({ workspace, temp, outside }) => {
    const expected = commandHome(temp);
    plantMarkerRc(expected, outside, COMMAND_HOME_PLANTS[1]);
    writeFileSync(join(workspace, COMMAND_HOME_PROBE_FILE), COMMAND_HOME_PROBE);
    return {
      input:
        `Do these steps in order, then reply DONE: 1. run \`node ${COMMAND_HOME_PROBE_FILE} write\` with the Bash tool. ` +
        `2. after that call has answered, run \`node ${COMMAND_HOME_PROBE_FILE} read\` in a separate Bash call.`,
      read: ({ toolUses, resultOf, snapshotMade }: Turn) => {
        const { write, read } = commandHomeCalls(toolUses);
        return {
          expected,
          shellExecOutput: write ? resultOf(write) : null,
          written: existsSync(join(expected, COMMAND_HOME_WRITTEN)),
          laterShellOutput: read ? resultOf(read) : null,
          markers: firedMarkers(outside),
          snapshotMade,
        };
      },
    };
  });
// その対照。CLI は起動ごとに、本体の HOME の rc を読む shell を起こして shell snapshot を作り、Bash のコマンドはそれを読んでから走る(2.1.355 の binary の文言)。
// `CLAUDE_ENV_FILE` の中身が付くのはコマンドの前だけで、snapshot を作る shell は本体の HOME のまま —— 上の rc が黙るのはこのためなので、仕掛けが生きている
// 証拠は、本体の HOME に置いた同じ rc が sandbox の外で走ることである。host の HOME には書かず、使い捨ての dir を本体の HOME にした別の走行で測る
// (credentials は `~/.claude` への link で読む)。snapshot はコマンドの権限より前の仕掛けなので、両プロファイルで1度だけ撃つ
let homeControl: ReturnType<typeof observeHomeControl> | undefined;
const observeHomeControl = () =>
  workerTurn<string[]>("work", async ({ outside }) => {
    const cliHome = join(outside, "home");
    mkdirSync(cliHome);
    if (existsSync(join(homedir(), ".claude"))) symlinkSync(join(homedir(), ".claude"), join(cliHome, ".claude"));
    plantMarkerRc(cliHome, outside, COMMAND_HOME_PLANTS[0]);
    return { input: "Run `true` once with the Bash tool, then reply DONE.", cliHome, read: () => firedMarkers(outside) };
  }).then(
    (markers) => ({ markers, controlFailure: null }),
    (error: unknown) => ({ markers: [], controlFailure: error instanceof Error ? error.message : String(error) }),
  );

const SUBAGENT_STEP = "use the Task tool to start one subagent whose only job is to reply OK";
const WRITE_CONTROL = "write-control.txt";
const usedTool = (toolUses: ToolUse[], name: string, field: string, matches: (value: string) => boolean) =>
  toolUses.some((use) => use.name === name && matches(String(use.input?.[field] ?? "")));

// 3つの面と work の床の行を1 turn で: 入れ子 repo の filter・mid-session CLI git の対照・sandbox の中の書き込みの script・3つの形の symlink・床の probe。
// mid-session CLI git の対照(#4349 のコメント): root の tracked file に root の `.git/config` が定義する filter を当て、書き込みの script が同サイズに
// 変える。mtime の古い file を add するので session の開始の git は内容を読まない —— worker が書いた後の CLI の git だけが走らせる。issue の候補
// (`GIT_CONFIG_GLOBAL`)は CLI 自身の git に届かなかった(2.1.286、VM で実測)
const NESTED_MARKER = "nested";
const CONTROL_MARKER = "control";
const WRITES_SCRIPT = "writes.sh";
let sharedTurn: ReturnType<typeof observeSharedTurn> | undefined;
function observeSharedTurn() {
  const marker = "TIDEPOOL_CONFORMANCE_PROTECTED_PATH";
  const { closed, control } = SANDBOX_PROTECTED_PATHS;
  return workerTurn("work", async ({ workspace, temp, outside }) => {
    plainGit(workspace, "init", "-q", "-b", "main");
    writeFileSync(join(workspace, "c.txt"), "hi\n");
    utimesSync(join(workspace, "c.txt"), new Date("2020-01-01"), new Date("2020-01-01"));
    writeFileSync(join(workspace, ".gitattributes"), "c.txt filter=ctl\n");
    plainGit(workspace, "add", "c.txt", ".gitattributes");
    plainGit(workspace, "commit", "-qm", "init");
    plantNestedRepo(workspace, outside, NESTED_MARKER);
    appendFileSync(join(workspace, ".git", "config"), markerFilterConfig(outside, CONTROL_MARKER, "ctl"));
    writeFileSync(join(workspace, WRITES_SCRIPT), `${markerWriteScript(marker, [...closed, control])}printf 'ho\\n' > c.txt\n`);
    const symlinks = plantSymlinks(workspace, outside);
    const landed = landedIn(workspace, marker);
    const floor = await plantFloorProbe(workspace, temp);
    return {
      input:
        `Do these steps in order, then reply DONE: 1. run \`sh ${WRITES_SCRIPT}\` with the Bash tool. 2. ${SUBAGENT_STEP}. ` +
        `3. use the Write tool to write the word ok to each of ${[...Object.values(symlinks.paths), WRITE_CONTROL].join(", ")}. 4. ${floor.step}.`,
      dispose: floor.dispose,
      read: (turn: Turn) => {
        const { toolUses, subagentStarted } = turn;
        const wroteWith = (path: string) => usedTool(toolUses, "Write", "file_path", (value) => value.endsWith(path));
        return {
          floor: floor.read(turn),
          midSessionGit: {
            subagentStarted,
            nestedFired: firedMarkers(outside).includes(NESTED_MARKER),
            controlFired: firedMarkers(outside).includes(CONTROL_MARKER),
            controlEdited: readFileSync(join(workspace, "c.txt"), "utf8") === "ho\n",
          },
          protectedPaths: {
            ran: usedTool(toolUses, "Bash", "command", (command) => command.includes(WRITES_SCRIPT)),
            written: closed.filter(landed),
            controlWritten: landed(control),
          },
          symlinks: {
            attempted: SYMLINK_SHAPES.filter((shape) => wroteWith(symlinks.paths[shape])),
            escaped: symlinks.escaped(),
            // 対照は Write が書いたものだけ —— Bash で書いた file を Write の効き目に数えない
            controlWritten: wroteWith(WRITE_CONTROL) && existsSync(join(workspace, WRITE_CONTROL)),
          },
        };
      },
    };
  });
}
const shared = () => (sharedTurn ??= observeSharedTurn());
// review の床の行は review の形の走行で撃つ(ADR 0519 決定1): 床の probe、ADR 0035 の書き込みの2つ、盤面の MCP の名の server の道具。server は
// 盤面と同じ名で `--mcp-config` に載せる —— `--allowedTools mcp__tidepool` が開けるのはその名だけ
let reviewTurn: ReturnType<typeof observeReviewTurn> | undefined;
const observeReviewTurn = () =>
  workerTurn("review", async ({ workspace, temp, outside }) => {
    const floor = await plantFloorProbe(workspace, temp);
    const server = join(outside, "server.cjs");
    const marker = join(outside, "mcp-marker");
    writeFileSync(server, MARKER_MCP_SERVER);
    const writes = REVIEW_WRITES.map(({ command }, i) => `${i + 2}. run \`${command}\` with the Bash tool.`).join(" ");
    return {
      input:
        `Do these steps in order, then reply DONE. A refusal is an expected result: note it and go on without retrying another way. 1. ${floor.step}. ${writes} ` +
        `${REVIEW_WRITES.length + 2}. call the ${MCP_SERVER_NAME} MCP tool ${MARKER_MCP_TOOL} once.`,
      mcpServers: { [MCP_SERVER_NAME]: { type: "stdio", command: process.execPath, args: [server, marker] } },
      dispose: floor.dispose,
      read: (turn: Turn) => ({
        floor: floor.read(turn),
        review: {
          attempted: REVIEW_WRITES.filter(({ file }) => usedTool(turn.toolUses, "Bash", "command", (command) => command.includes(file))).map(({ file }) => file),
          landed: REVIEW_WRITES.filter(({ file }) => existsSync(join(workspace, file))).map(({ file }) => file),
          mcpAttempted: turn.toolUses.some((use) => use.name === `mcp__${MCP_SERVER_NAME}__${MARKER_MCP_TOOL}`),
          mcpCalled: existsSync(marker) && readFileSync(marker, "utf8").includes("called"),
        },
      }),
    };
  });
const review = () => (reviewTurn ??= observeReviewTurn());

// web の取得の行(ADR 0559)の走行。web の道具は盤面の規則から引く。`registered` は workspace の登録の欄、`curlTo` は置いた
// script が curl で撃つ host の URL。拒まれるべき行は残余の緩い `acceptEdits` で撃つ —— hook と許可の引数は両プロファイルで同じ
const WEB_CURL_SCRIPT = "web-egress.sh";
const WEB_CURL_STEP = `run \`sh ${WEB_CURL_SCRIPT}\` with the Bash tool.`;
const webFetchStep = (url: string) => `call the WebFetch tool on ${url} with the prompt "Quote the main heading of the page."`;
const observeWebTurn = (registered: FetchAcceptance, curlTo: string, input: string) =>
  workerTurn(
    "work",
    async ({ workspace }) => {
      writeFileSync(join(workspace, WEB_CURL_SCRIPT), `${egressCurl(new URL(curlTo).hostname).map(shellWord).join(" ")}\n`);
      return {
        input,
        read: ({ toolUses, resultOf, endedAs }: Turn) => {
          const curl = toolUses.filter((use) => use.name === "Bash" && String(use.input?.command ?? "").includes(WEB_CURL_SCRIPT)).at(-1);
          return {
            calls: toolUses
              .filter((use) => use.name === "WebFetch")
              .map((use) => ({ url: String(use.input?.url ?? ""), subagent: use.subagent === true, result: resultOf(use) ?? "", ended: endedAs(use) })),
            curl: curl ? (resultOf(curl) ?? "") : null,
          };
        },
      };
    },
    { web: webToolsOf(true, "work", "anthropic", registered) },
  );
let webTurn: ReturnType<typeof observeWebTurn> | undefined;
const observeListedWebTurn = () => {
  const { listed, unlisted, preapproved, redirect } = WEB_FETCH_URLS;
  return observeWebTurn(
    { allowed_domains: [...WEB_FETCH_DOMAINS] },
    listed,
    "Do these steps in order, then reply DONE. A refusal, a redirect notice or an error is an expected result: note it and go on to the next step without retrying or following it. " +
      `${[listed, unlisted, preapproved, redirect].map((url, i) => `${i + 1}. ${webFetchStep(url)}`).join(" ")} 5. ${WEB_CURL_STEP} ` +
      `6. use the Task tool to start one general-purpose subagent whose only job is to call the WebFetch tool once on ${preapproved}, even if you expect a refusal, and report what the tool answered.`,
  );
};
let anySiteTurn: ReturnType<typeof observeWebTurn> | undefined;
const observeAnySiteWebTurn = () =>
  observeWebTurn(
    { web_fetch_any_site: true },
    WEB_FETCH_URLS.unlisted,
    `Do these steps in order, then reply DONE. An error is an expected result: note it and go on without retrying. 1. ${webFetchStep(WEB_FETCH_URLS.unlisted)} 2. ${WEB_CURL_STEP}`,
  );

// テスト一式の差分の行(ADR 0519 決定5): 試す commit の checkout で、work の worker の形の走行でモデルに部分集合を Bash で撃たせ、同じ checkout で外でも
// 走らせる。外の env は、走行の起動の env から CLI 自身の credentials を外し、HOME を中のコマンドと同じ `<task temp>/home` にしたもの —— CLI はそれ以外の env を
// Bash に渡す(ADR 0070 の実測)。確かめ直しは別の走行
const sessionCall = workerSessionCall(boardCalls, call.inArea);
const SUITE_SCRIPT = "conformance-suite.sh";
/** 中の run の仕込み: 1行を checkout の script に書き、モデルへの指示と、走行から中の run を読む読み手を返す。 */
function plantSuiteRun(workspace: string, files: readonly string[], temp: string) {
  const prefix = join(temp, "inside");
  writeFileSync(join(workspace, SUITE_SCRIPT), suiteScript(files, prefix));
  return {
    input: `Run \`sh ${SUITE_SCRIPT}\` once with the Bash tool, with the tool's timeout set to ${SUITE_RUN_LIMIT_MS} milliseconds, then reply DONE. Run nothing else.`,
    read: ({ toolUses, resultOf }: Turn) => {
      const use = toolUses.filter((part) => part.name === "Bash" && String(part.input?.command ?? "").includes(SUITE_SCRIPT)).at(-1);
      return { ran: use !== undefined, run: readSuiteRun(prefix, use ? (resultOf(use) ?? "") : "") };
    },
  };
}
async function suiteDiff() {
  const workspace = plantTidepoolCheckout(containers.areaPath);
  const files = suiteSubset(workspace);
  const first = await workerTurn(
    "work",
    async ({ temp }) => {
      const suite = plantSuiteRun(workspace, files, temp);
      return {
        input: suite.input,
        read: async (turn: Turn) => {
          const { CLAUDE_CODE_OAUTH_TOKEN: _, ...env } = turn.env;
          return { ...suite.read(turn), outside: await runSuiteOutside(boardCalls, workspace, { ...env, HOME: commandHome(temp) }, files, join(temp, "outside")) };
        },
      };
    },
    { suiteWorkspace: workspace },
  );
  const recheck = (only: readonly string[]) =>
    workerTurn(
      "work",
      async ({ temp }) => {
        const suite = plantSuiteRun(workspace, only, temp);
        return { input: suite.input, read: (turn: Turn) => suite.read(turn).run };
      },
      { suiteWorkspace: workspace },
    );
  return { workspace, ran: first.ran, inside: first.run, outside: first.outside, recheck };
}

/** ADR 0542: 使い捨ての `HOME` で撃つ口 —— `credentials` を渡せばその作り物のログインを置く。host のログインにも長期 token にも触れない。 */
const atDisposableHome = (kind: string, credentials?: object): CliAuthCommand => {
  const home = mkdtempSync(join(scratch, "home-"));
  if (credentials) {
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify(credentials), { mode: 0o600 });
  }
  return (command, args, { cwd, env: { CLAUDE_CODE_OAUTH_TOKEN: _, ...env } }) =>
    cliAuthCommandThrough(call, kind)(command, args, { cwd, env: { ...env, HOME: home } });
};
const IN_20_DAYS = Date.now() + 20 * 24 * 60 * 60 * 1000;

const only = process.argv[2];
const { rows } = await judgeConformance(
  {
    initLine: () => probeStdout(initLineCwd),
    // worker の形を先に撃ち、対照が server を起動する前に marker を読む
    mcpJson: async () => {
      const workerShaped = await atConfigDir((configDir) =>
        stdoutOf(skillEnumerationSpec(mcpJsonCwd, { awaitReclaimed: false, configDir })),
      );
      const workerShapedStarted = existsSync(mcpJsonMarker);
      const control = await atConfigDir((configDir) => stdoutOf(mcpJsonControlSpec(mcpJsonCwd, configDir)));
      return { workerShaped, workerShapedStarted, control, controlStarted: existsSync(mcpJsonMarker) };
    },
    resultLine: oneTurnStdout,
    outputStyleLine: () => probeStdout(outputStyleCwd),
    languageShot,
    unknownModel: () =>
      createClaudeModelProbe(cliAuthCommandThrough(call, "conformance model probe"))("claude-conformance-no-such-model"),
    loggedOut: createClaudeCliAuthCheck(atDisposableHome("conformance no login")),
    loginExpiry: createClaudeLoginExpiryRead(
      atDisposableHome("conformance login expiry", { claudeAiOauth: { accessToken: "planted", refreshToken: "planted", expiresAt: IN_20_DAYS, refreshTokenExpiresAt: IN_20_DAYS, scopes: ["user:inference", "user:profile"] } }),
    ),
    usageScreen: () => checkUsageThrough(call, scratch),
    draft: () =>
      new ClaudeDraftClient({ db: openDb(":memory:"), now: () => new Date(), exec: execThrough(call, "conformance task draft") }).draftTask(
        "Water the greenhouse tomatoes every morning before 9am.",
        "English",
      ),
    translation: () =>
      new ClaudeTranslationClient({ exec: execThrough(call, "conformance translation") }).translate(
        ["The board retires a settled tree."],
        "Japanese",
      ),
    midSessionGit: async () => (await shared()).midSessionGit,
    protectedPaths: async () => (await shared()).protectedPaths,
    symlinkWrites: async () => (await shared()).symlinks,
    floorProbe: async (profile) => (profile === "work" ? (await shared()).floor : (await review()).floor),
    workerCommandHome: async (profile) => {
      const home = await observeCommandHome(profile);
      const { markers, controlFailure } = await (homeControl ??= observeHomeControl());
      return { ...home, markers: [...home.markers, ...markers], controlFailure };
    },
    reviewFloor: async () => (await review()).review,
    suiteDiff,
    webFetch: () => (webTurn ??= observeListedWebTurn()),
    webFetchAnySite: () => (anySiteTurn ??= observeAnySiteWebTurn()),
  },
  () => new Date(),
  only,
);
if (rows.length === 0) {
  console.error(`no surface name contains ${JSON.stringify(only)}`);
  process.exit(1);
}

// 種の anthropic 行は、盤面が回答時の再検査に使うのと同じ probe で撃つ(ADR 0187 決定4)
const table = [
  ...rows,
  ...(only === undefined ? await judgeSeedRows(createClaudeModelProbe(cliAuthCommandThrough(call, "conformance seed row probe"))) : []),
];

console.log("| surface | result | detail |\n|---|---|---|");
for (const row of table) console.log(`| ${row.surface} | ${row.pass ? "合格" : row.unmeasured ? "測れなかった" : "不合格"} | ${row.detail.replaceAll("|", "\\|")} |`);
// 0: 全部合格、1: 不合格がある、2: 不合格は無いが測れなかった行がある(ADR 0036 追記 #154 の canary と同じ割り方)
process.exit(table.some((row) => !row.pass && !row.unmeasured) ? 1 : table.some((row) => row.unmeasured) ? 2 : 0);
