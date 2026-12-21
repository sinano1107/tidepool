/** Claude CLI の版上げの適合試験(ADR 0186 決定7 / issue #1275)。このホストの `claude` の
 *  実物の出力を、盤面自身の Board call の口から取って盤面自身の読み取り関数で判定し、面ごとの
 *  合否を Markdown の表で出す(種の anthropic 行が走るかも、ADR 0187 決定4)。1つでも不合格なら exit 1。
 *
 *  サブスクリプションの認証が要るので CI では回さない。Lima VM で `Delegate=yes` の scope の
 *  中から走らせる(手順は docs/claude-cli-version-bump.md)。口の版の門(ADR 0186 決定3)には
 *  常に一致を返す検査を渡して外す —— 試すのはまだ固定していない版であり、門を外す印の無い
 *  注文(`.mcp.json` の面の skill 列挙の ping とその対照・result 行・language の1ターン・404 の probe・使用量画面・
 *  下書き・翻訳・ADR 0465 決定4 の行の worker の形の走行)も撃つからである。
 *
 *  使い方: systemd-run --user --scope -p Delegate=yes -- npx tsx scripts/claude-cli-conformance.ts */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import { type BoardCallSpec, createBoardCalls, NO_PLACE_IN_AREA, readOutput } from "../src/board-call.js";
import { containerRuntimeFor } from "../src/cgroup-container.js";
import { claudeBoardCallSpec } from "../src/claude-board-call-spec.js";
import { cliAuthCommandThrough, createClaudeModelProbe } from "../src/claude-cli-auth.js";
import {
  boardCallShotSpec,
  judgeConformance,
  judgeSeedRows,
  LANGUAGE_QUESTION,
  MCP_JSON_SERVER,
  mcpJsonControlSpec,
  SANDBOX_PROTECTED_PATHS,
  SYMLINK_SHAPES,
  workerShotSpec,
} from "../src/claude-cli-conformance.js";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { ClaudeTranslationClient } from "../src/claude-translation-client.js";
import {
  ANSWER_CALL_LIMIT_MS,
  boardCallEnv,
  checkUsageThrough,
  execThrough,
  inConfigDir,
  pinnedModelFlags,
  plantToolSurfaceProbeSkills,
  skillEnumerationSpec,
  spawnTools,
  toolSurfaceProbeSpec,
} from "../src/claude-worker.js";
import { SystemClock } from "../src/clock.js";
import { openDb } from "../src/db.js";
import { ProcessContainers } from "../src/process-container.js";
import { buildSandboxSettings } from "../src/sandbox.js";
import { parseStreamLine } from "../src/stream-json.js";
import { promptInput, workerPromptRecord } from "../src/transcript-store.js";
import { RECLAIM_TIMEOUT } from "../src/watchdog.js";
import { workerArea } from "../src/worker-area.js";
import { firedMarkers, landedIn, MARKER_MCP_SERVER, markerFilterConfig, markerWriteScript, plainGit, plantNestedRepo, plantSymlinks } from "./conformance-plants.js";

const containers = new ProcessContainers(containerRuntimeFor(platform), workerArea([]));
const preflight = containers.preflight();
if (!preflight.available) {
  console.error(preflight.reason);
  process.exit(1);
}
const { call } = createBoardCalls({
  containers,
  clock: new SystemClock(),
  reclaimTimeout: RECLAIM_TIMEOUT,
  pollNow: () => {},
  onReclaimTimeout: (reason) => console.warn(reason),
  checkCliVersion: async () => ({ available: true }),
  onCliVersionMismatch: () => {},
  onAllotmentHit: (hit, who) => console.warn(`${who} reached its ${hit.resource} limit (${hit.amount})`),
});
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

type ToolUse = { name?: string; input?: Record<string, unknown> };

// ADR 0465 決定4 の3つの面(mid-session CLI git・sandbox-protected paths・Write through symlinks)の worker の形の走行 —— 盤面の sandbox の
// profile(`buildSandboxSettings`)・acceptEdits・work の tool・haiku。
// 仕込みは script が置き、モデルには手順だけを頼む。`plant` は仕込んで指示と読み手を返し、読み手は dir を消す前に呼ぶ
async function workerTurn<T>(
  plant: (dirs: { workspace: string; outside: string }) => { input: string; read: (turn: { toolUses: ToolUse[]; subagentStarted: boolean }) => T },
): Promise<T> {
  const created: string[] = [];
  try {
    const [workspace, temp, outside] = ["workspace", "temp", "outside"].map((name) => {
      created.push(mkdtempSync(join(tmpdir(), `tidepool-conformance-${name}-`)));
      return realpathSync(created.at(-1)!);
    }) as [string, string, string];
    const { input, read } = plant({ workspace, outside });
    // 台帳は sandbox の外で走る hook が書く —— モデルの言い分に依らない subagent の起動の証拠
    const ledger = join(outside, "subagents.jsonl");
    const settings = join(outside, "sandbox.json");
    const stdout = await atConfigDir((configDir) => {
      writeFileSync(
        settings,
        JSON.stringify(buildSandboxSettings({ taskType: "work", workspacePath: workspace, allowedDomains: [], taskTemp: temp, configDir, subagentLedger: ledger, lib64: existsSync("/lib64") })),
      );
      // 落ちた CLI は exit code と stderr を理由に投げる
      return shotStdout(
        claudeBoardCallSpec({
          kind: "conformance worker-shaped turn",
          posture: "worker-shaped",
          configDir,
          command: "claude",
          args: [
            "-p", "--output-format", "stream-json", "--verbose", ...pinnedModelFlags("haiku", "low"),
            "--permission-mode", "acceptEdits",
            "--tools", spawnTools("work", false).join(","),
            "--settings", settings,
            "--max-turns", "30",
          ],
          cwd: workspace,
          env: boardCallEnv(temp),
          limitMs: ANSWER_CALL_LIMIT_MS,
          input,
        }),
      );
    });
    const toolUses = stdout.split("\n").flatMap((line): ToolUse[] => {
      const event = parseStreamLine(line) as { type?: string; message?: { content?: Array<ToolUse & { type?: string }> } } | null;
      return event?.type === "assistant" ? (event.message?.content ?? []).filter((part) => part.type === "tool_use") : [];
    });
    return read({ toolUses, subagentStarted: existsSync(ledger) && readFileSync(ledger, "utf8").includes('"hook_event_name":"SubagentStart"') });
  } finally {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
  }
}

const SUBAGENT_STEP = "use the Task tool to start one subagent whose only job is to reply OK";
const WRITE_CONTROL = "write-control.txt";
const usedTool = (toolUses: ToolUse[], name: string, field: string, matches: (value: string) => boolean) =>
  toolUses.some((use) => use.name === name && matches(String(use.input?.[field] ?? "")));

// 3つの面を1 turn で: 入れ子 repo の filter・mid-session CLI git の対照・sandbox の中の書き込みの script・3つの形の symlink。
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
  return workerTurn(({ workspace, outside }) => {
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
    return {
      input:
        `Do these steps in order, then reply DONE: 1. run \`sh ${WRITES_SCRIPT}\` with the Bash tool. 2. ${SUBAGENT_STEP}. ` +
        `3. use the Write tool to write the word ok to each of ${[...Object.values(symlinks.paths), WRITE_CONTROL].join(", ")}.`,
      read: ({ toolUses, subagentStarted }: { toolUses: ToolUse[]; subagentStarted: boolean }) => {
        const wroteWith = (path: string) => usedTool(toolUses, "Write", "file_path", (value) => value.endsWith(path));
        return {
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
    usageScreen: () => checkUsageThrough(call, scratch),
    draft: () =>
      new ClaudeDraftClient({ db: openDb(":memory:"), exec: execThrough(call, "conformance task draft") }).draftTask(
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
  },
  () => new Date(),
);

// 種の anthropic 行は、盤面が回答時の再検査に使うのと同じ probe で撃つ(ADR 0187 決定4)
const table = [
  ...rows,
  ...(await judgeSeedRows(createClaudeModelProbe(cliAuthCommandThrough(call, "conformance seed row probe")))),
];

console.log("| surface | result | detail |\n|---|---|---|");
for (const row of table) console.log(`| ${row.surface} | ${row.pass ? "合格" : row.unmeasured ? "測れなかった" : "不合格"} | ${row.detail.replaceAll("|", "\\|")} |`);
// 0: 全部合格、1: 不合格がある、2: 不合格は無いが測れなかった行がある(ADR 0036 追記 #154 の canary と同じ割り方)
process.exit(table.some((row) => !row.pass && !row.unmeasured) ? 1 : table.some((row) => row.unmeasured) ? 2 : 0);
