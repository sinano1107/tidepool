import { execFile, execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import { promisify } from "node:util";
import { resolveExecutionAgent } from "./agent.js";
import {
  type AgentAdmin,
  agentViews,
  createAgent,
  deleteAgent,
  listAgentViews,
  updateAgent,
} from "./agent-create.js";
import type { HumanCredential } from "./auth.js";
import type { BoardCall } from "./board-call.js";
import type { BoardHomePlaces } from "./board-home.js";
import { sandboxRuntimeBoardSandbox } from "./board-sandbox-runtime.js";
import type { BoardStatePath } from "./board-state.js";
import { boardContainerRuntimeFor } from "./cgroup-container.js";
import { ClaudeAllocationClient } from "./claude-allocation-client.js";
import { ClaudeAttributionClient } from "./claude-attribution-client.js";
import { ClaudeBehaviorDraftClient } from "./claude-behavior-draft-client.js";
import {
  cliAuthCommandThrough,
  createClaudeCliAuthCheck,
  createClaudeLoginExpiryRead,
  createClaudeModelProbe,
  createMoonshotCliAuthCheck,
  createMoonshotModelProbe,
} from "./claude-cli-auth.js";
import { ClaudeConversationTextClient } from "./claude-conversation-text-client.js";
import { ClaudeDraftClient } from "./claude-draft-client.js";
import { claudeNestedDiscoveryProbeThrough } from "./claude-nested-discovery-probe.js";
import {
  ClaudeCodeWorker,
  type ClaudeWorkerOptions,
  checkClaudeCliVersion,
  claudeMcpReachabilityThrough,
  enumerateHostSkills,
  enumerateToolsThrough,
  execThrough,
  moonshotKeyAbsence,
  probeClaudeHarnessCapability,
} from "./claude-worker.js";
import type { Clock } from "./clock.js";
import {
  CODEX_APP_SERVER_LIMIT_MS,
  checkCodexCliVersion,
  codexCommandThrough,
  codexLoginAbsence,
  createCodexAppServerProbe,
} from "./codex-app-server.js";
import {
  CODEX_CLI_VERSION,
  CodexWorker,
  type CodexWorkerOptions,
  codexMcpReachabilityThrough,
  createCodexCapabilityCheck,
  createCodexWorkspaceCheck,
} from "./codex-worker.js";
import type { ContainmentCapability } from "./containment.js";
import type { Db } from "./db.js";
import type { DraftClient } from "./draft.js";
import { executionSettingsFor } from "./execution-setting.js";
import { withGhVersionQuarantine } from "./gh-version-signal.js";
import { GhCliClient } from "./github.js";
import type { GitHubAuth } from "./github-auth.js";
import {
  createProfile,
  deleteProfile,
  listProfileViews,
  type ProfileAdmin,
  updateProfile,
} from "./profile-create.js";
import type { Provider } from "./provider.js";
import { agentsGrantedServers, type ProxiedEndpoint } from "./proxied-mcp.js";
import { type VapidConfig, WebPushClient } from "./push.js";
import {
  type AuthorityProfile,
  assertValidAgentDefinition,
  canonicalHarness,
  checkRegistryAvailability,
  type Harness,
  InvalidAgentDefinitionError,
  ownEntry,
  type Registry,
  type RegistryAvailability,
  type RegistryCandidates,
  type RegistryMode,
  type RegistrySource,
  type RosterAgent,
  workspaceEntryAt,
} from "./registry.js";
import { loadRegistryForVerb, loadRegistryOrStop, RegistryUnreadableError } from "./registry-unreadable.js";
import { createRegistryRemote } from "./registry-wait.js";
import { checkSandboxCapability } from "./sandbox.js";
import type { TaskExecutionCandidates } from "./scheduler.js";
import type { BoardCallers, ServerOptions, WorkerFactory } from "./server.js";
import { claudeSubagents, codexSubagents } from "./subagent-ledger.js";
import { resolveTaskAgent, type Task, type TaskType } from "./tasks.js";
import { TranscriptStore } from "./transcript-store.js";
import type { TranslationClient } from "./translate.js";
import { tryRead } from "./unattended-failure.js";
import type { WatchdogConfig } from "./watchdog.js";
import type { WorkerAdapter } from "./worker.js";
import { workerArea } from "./worker-area.js";
import { type WorkerSessionOptions, WorkerSessions } from "./worker-session.js";
import {
  entryCheckoutPath,
  listRegisteredWorkspaces,
  resolveExecutionWorkspace,
  resolveWorkspacesBaseDir,
  type WorkspaceConfig,
  type WorkspacesBaseDirSource,
  withRememberedRepoCheck,
  workspaceProtectionReader,
} from "./workspace.js";
import {
  createWorkspace,
  deleteWorkspace,
  listWorkspaceViews,
  openWorkspaceWorkbench,
  publishWorkspace,
  updateWorkspace,
  type WorkspaceAdmin,
} from "./workspace-create.js";

// `--version` の読みの上限。CLI が詰まっても盤面を塞がない(#1277)
const VERSION_READ_TIMEOUT_MS = 10_000;

/** このホストの `claude --version`。worker_spawned の記録が読む。 */
const claudeCliVersion = () =>
  execFileSync("claude", ["--version"], { encoding: "utf8", timeout: VERSION_READ_TIMEOUT_MS }).trim();

/** `<command> --version` の非同期の読み。封じ込めの検査と Board call の口の版の門(ADR 0186 決定2・3)が読む ——
 *  門は呼び出しのたびに読むので、event loop を塞がない。 */
const readCliVersion = (command: string) => async () =>
  (await promisify(execFile)(command, ["--version"], { encoding: "utf8", timeout: VERSION_READ_TIMEOUT_MS })).stdout;

/** 盤面の watchdog(#9 / GLOSSARY.md の Watchdog)を本番で成立させる時間リミット。
 *  **コード定数であってホストごとの設定ではない** — ADR 0037 と同じ軸で、盤面の
 *  不変条件(唯一の slot が誰にも回収されずに握られたままにならない)を
 *  `/etc/default/tidepool` の綴りに委ねない。
 *
 *  すべての値は分単位に量子化される: WATCHDOG_TICK が 60秒なので、それ未満の差は
 *  1 tick に丸められる。
 *
 *  - `work` = 90分。adapter が spawn 時に立てる `CLAUDE_STREAM_IDLE_TIMEOUT_MS` が
 *    10分(#33 / anthropics/claude-code#69238 の回避 —— 以前はホストの
 *    `/etc/default/tidepool` にあり、#33 で adapter へ移した。値も適用範囲も
 *    変えていない: **全セッション**に掛かる)なので、byte-idle 由来の
 *    ストールは CLI 側が拾う。拾えないのはループに入ったセッション —— バイトを
 *    出し続けるので idle 検知が効かず、watchdog だけが backstop になる。kill は
 *    失敗 question(retry / abandon)+ push に落ちる回復可能な事象なので、夜の
 *    8時間のうち最大90分の損失に抑える側へ倒す。
 *  - `review` = 45分。読んで判断する仕事で、work のような長い実装ループを持たない。
 *  - `memory_repair` / `routing_repair` = work と同じ90分。実行の設定は work の修理子と同じ(ADR 0272 決定4 / ADR 0279 決定4)。
 *  - `interview` = review と同じ45分。root は実環境を読んで出題し、答案を採点する(ADR 0273 決定2)。
 *  - `question` は**意図的に無い**。watchdog が見るのは slot のタスクだけだが
 *    (watchdog.ts の tick は `slot.currentTaskId` と `in_progress` で門番する)、
 *    pickup の抽出そのものが `t.type <> 'question'` で question を外している
 *    (tasks.ts の `nextSlotTask`)。`in_progress` を立てるのは `pickupTask`
 *    だけなので、**watchdog が question 型のタスクを見ることは起こり得ない**。
 *    したがってここに値を書いても死んだ設定にしかならず、しかも「watchdog が
 *    question も governs する」という誤った含意を残す。question は人間タスクと
 *    して slot の外で回答される(GLOSSARY.md の Held)。
 *  - `grace` = 60秒 = 1 tick。畳み込み停止から強制回収までの猶予で、watchdog.ts の
 *    比較は `>=` なので次の tick で回収が出る。
 *  - `reclaimTimeout` は既定のまま(watchdog.ts の `RECLAIM_TIMEOUT`)。ここに
 *    書かないのは判断が1つも無いからであり、置き場所が無いからではない。 */
export const WATCHDOG: WatchdogConfig = {
  timeLimits: { work: 90 * 60_000, review: 45 * 60_000, memory_repair: 90 * 60_000, routing_repair: 90 * 60_000, interview: 45 * 60_000 },
  grace: 60_000,
};

/** 盤面1台を組み立てるための入力。**ServerOptions のキーではない** — env から
 *  解決したスカラと、合成 root(main.ts)でしか作れない副作用込みの部品だけを
 *  受け取り、ServerOptions の口の一覧はこのモジュールが単独で持つ(ADR 0041)。
 *
 *  registry 由来の口がすべて `registryDir` 1つに掛かっているのがこの盤面の形で、
 *  未設定なら「registry という概念自体が無い盤面」— 各口が個別に既定へ落ちる。 */
export interface BoardComposition {
  port: number;
  /** `/mcp` 自身のポート(issue #37)。worker が叩く MCP URL もここから作る。 */
  mcpPort: number;
  /** ADR 0036 / issue #153: 人間面の credential。平文は main.ts が一度表示する
   *  だけで、盤面はハッシュしか持たない。 */
  credential: HumanCredential;
  clock: Clock;
  /** agent registry のローカルクローン。未設定 → registry 由来の口はすべて不在。 */
  registryDir: string | undefined;
  /** ADR 0052: declares the registry source without inspecting the clone. */
  registryMode: RegistryMode;
  /** worker の stream-json トランスクリプトと spawn 時 MCP config の置き場。
   *  ディレクトリの作成そのものはホストの副作用なので合成 root 側に残る。 */
  logDir: string;
  /** この盤面が実行に使う workspace 名。 */
  workspaceName: string;
  /** ADR 0018: path を省いた workspace エントリが解決される基底ディレクトリ。 */
  workspacesDir: string;
  /** ADR 0082 決定2: 上の値が `TIDEPOOL_WORKSPACES_DIR` 由来か既定か。登録の門が
   *  着地先に添えて見せるので、env を読む合成 root から届く。 */
  workspacesDirSource: WorkspacesBaseDirSource;
  /** ADR 0012 / issue #36: assignee 未設定のタスクが解決される既定 agent。 */
  defaultAgentName: string;
  /** issue #15 layer 2 / GLOSSARY.md の Auditor。 */
  auditorName: string;
  /** ADR 0269 決定2 / GLOSSARY.md の Interviewer。 */
  interviewerName: string;
  /** ADR 0040 / issue #149: 盤面の固定点(状態パスの5点と、ADR 0377 決定3 の registry clone)。 */
  boardState: BoardStatePath[];
  /** 盤面の家の識別子(ADR 0436 決定3): 登録の扉と pickup が名前の場所の所属の印に照らす。合成 root は家を開いた口から必ず渡す。 */
  boardHomeId: string;
  /** ADR 0097 決定4 / issue #445: Moonshot Platform キーの置き場(mode 600 の
   *  状態ファイル、平文は盤面の env に載せない)。アダプタが spawn 時にだけ読む。 */
  moonshotApiKeyFile: string;
  /** ADR 0098: isolated Board-owned Codex login/cache/config root. */
  codexHome: string;
  /** ADR 0512 決定1: Codex の spawn ごとの `HOME` を作る盤面の家の中の dir。 */
  codexHomesDir: string;
  /** ADR 0098: absolute Codex executable, synthetic when `codexOnPath` is false. */
  codexExecutable: string;
  /** false: codex was not on PATH and `codexExecutable` is synthetic (#683). */
  codexOnPath: boolean;
  /** 盤面の家の中の資格情報の file。 */
  homeCredentials: Pick<BoardHomePlaces, "apiTokenFile" | "hostRelaySecretFile" | "proxiedMcpTokensFile">;
  /** ADR 0024 / issue #50: 盤面の GitHub 識別情報。ファイルの読み取りは合成 root
   *  側の I/O なので、ここには解決済みの値だけが来る。未設定 → GitHub 機能は
   *  すべて fail-closed で off。 */
  githubAuth: GitHubAuth | undefined;
  /** `TIDEPOOL_GITHUB_TOKEN_FILE` そのもの(ADR 0093 決定5)。`githubAuth` は
   *  起動時に解決した結果なので、起動後のログインを映せない —— settings の
   *  「ログイン済みか」は毎回このパスを検査し直す。 */
  githubTokenFile: string | undefined;
  /** この盤面の代理 MCP の上流(ADR 0327 決定4)。家の設定を呼ぶたびに読み直す。 */
  proxiedEndpoints: () => Record<string, ProxiedEndpoint>;
  /** issue #14: VAPID の3点セット。「3つ揃うか、1つも無いか」のゲートは env を
   *  読む合成 root 側にあり、ここは push クライアントと公開鍵の**両方**をこの
   *  1つから導く — 2つの口が別々の判定を持つと黙ってずれる。 */
  vapid: VapidConfig | undefined;
  /** issue #47 / ADR 0015: 表示時翻訳。盤面自身の GLOSSARY.md を読んで作るので
   *  合成 root 側で組む。Board call の口を受け取って組む(ADR 0136 決定2)。 */
  translationClient: (call: BoardCall) => TranslationClient;
  /** ADR 0075: optional token expiry; absent disables only advance warning. */
  cliAuthExpiresAt: Date | undefined;
}

/** Fallback when no registry clone is configured: logs the pickup so a human
 *  can drive the MCP verbs by hand. */
export class LoggingWorker implements WorkerAdapter {
  readonly id = "logging-worker";
  start(task: Task): void {
    console.log(`[worker] picked up ${task.id}: ${task.title}`);
  }
  gracefulStop(taskId: string): void {
    console.log(`[worker] would ask ${taskId} to stop and fold its work up`);
  }
  /** No registry means no real adapter behind this — report a well-under-
   *  threshold reading so pickup logging is never fail-closed by a check
   *  this placeholder cannot actually perform. */
  async checkUsage(): Promise<string | null> {
    return (
      "Current session\n0% used\nResets 12:00am (UTC)\n" +
      "Current week (all models)\n0% used\nResets Jan 1 at 12:00am (UTC)\n"
    );
  }
}

/** worker session の module の `WorkerSessionOptions`。盤面へ戻す5つの口の配線はここ1か所(ADR 0544 決定1・2)。
 *
 *  口の一覧を持つ場所は、この関数と下の adapter 2つぶんの関数だけで、`buildServerOptions` と同じ理由でここに在る(ADR 0043 / issue #33)。
 *  ADR 0041 はこの層を「#172 の類ではない」と除外していた。その根拠は当時の任意
 *  フィールドが `spawn` / `pty` / `enumerateSkills` —— **不在 = 実物を使う**という
 *  テスト用の注入 seam —— だけだったことにある。`boardState` や adapter の `moonshotApiKeyFile` などはその類では
 *  ない: 機能そのものであり、例えば鍵の path を渡し忘れても盤面の検査は設定された path の鍵を見て
 *  健康と答え、spawn だけが既定の path を読む。したがって網羅の観測をこの層まで
 *  伸ばす —— 一覧をここへ出さなければ、テストが見るのはテスト自身が書いた複製に
 *  しかならない(ADR 0041 §1 / §4)。
 *
 *  `session` は盤面の起動が `WorkerFactory` に渡す実行時の依存なので合成の入力とは別に取る。 */
export function buildWorkerSessionOptions(
  board: BoardComposition & { registryDir: string },
  session: Parameters<WorkerFactory>[0],
): WorkerSessionOptions {
  return {
    db: session.db,
    clock: session.clock,
    // ADR 0052 決定1: spawn がどの ref を読むか。ここに載っていなければ worker は
    // 既定へ落ちるしかなく、盤面側の resolver だけをリモートへ移しても
    // 「人間の merge を通った内容が spawn に効く」は成立しない。
    // 組を書き下す2箇所目にして最後(理由は `registrySource` の doc comment)
    registry: { dir: board.registryDir, mode: board.registryMode, homeId: board.boardHomeId },
    agent: board.defaultAgentName,
    auditorName: board.auditorName,
    interviewerName: board.interviewerName,
    workspace: board.workspaceName,
    workspacesDir: resolveWorkspacesBaseDir(board.workspacesDir),
    // ADR 0450 決定2: 盤面の GitHub 身元(MCP と同じ client の有無)
    githubIdentity: session.githubIdentity,
    checkBoardSandbox: session.checkBoardSandbox,
    takeBoardSandboxRefusals: session.takeBoardSandboxRefusals,
    proxiedEndpoints: board.proxiedEndpoints,
    // ADR 0040: 床そのもの — 重なっている workspace では spawn せず quarantine
    boardState: board.boardState,
    // ADR 0099 決定2: 盤面が1つだけ持つ容器の supervisor。`WorkerSessions` は
    // その中へ spawn し、watchdog は同じ帳簿へ force / reclaimed を撃つ。
    containers: session.containers,
    // ADR 0149: transcript は盤面側の器が開く
    transcripts: session.transcripts,
    // ADR 0201 決定2: 読み切りの上限は watchdog の回収 timeout と同じ値
    reclaimTimeout: session.reclaimTimeout,
    onSpawnFailed: session.onSpawnFailed,
    onRecordContainerFailed: session.onRecordContainerFailed,
    onPickupStopped: session.onPickupStopped,
    // ADR 0338 決定1: 行の拒否と0ターンの資源の停止もこの束に乗る
    onWorkerExited: session.onWorkerExited,
    onSessionCloseStep: session.onSessionCloseStep,
  };
}

/** Claude の adapter の `ClaudeWorkerOptions`(`buildWorkerSessionOptions`)。 */
export function buildWorkerOptions(board: BoardComposition, session: Parameters<WorkerFactory>[0]): ClaudeWorkerOptions {
  return {
    db: session.db,
    clock: session.clock,
    // ADR 0136: skill 列挙が通る Board call の口。容器・上限・force・回収済み観測は
    // 口の側にあり、adapter は注文するだけである。
    boardCall: session.boardCall,
    mcpUrl: `http://127.0.0.1:${board.mcpPort}/mcp`,
    logDir: board.logDir,
    cliVersion: claudeCliVersion,
    // ADR 0097 決定4: Moonshot キーの置き場。アダプタが spawn 時にだけ読む
    moonshotApiKeyFile: board.moonshotApiKeyFile,
  };
}

/** Codex の adapter の `CodexWorkerOptions`(`buildWorkerSessionOptions`)。 */
export function buildCodexWorkerOptions(board: BoardComposition, session: Parameters<WorkerFactory>[0]): CodexWorkerOptions {
  return {
    db: session.db,
    clock: session.clock,
    mcpUrl: `http://127.0.0.1:${board.mcpPort}/mcp`,
    transcripts: session.transcripts,
    codexHome: board.codexHome,
    codexHomesDir: board.codexHomesDir,
    executable: board.codexExecutable,
    cliVersion: CODEX_CLI_VERSION,
    // ADR 0259 決定2・3: 起動時の skill の列挙と観測が通る口
    boardCall: session.boardCall,
    // ADR 0261 決定1・3: 渡し忘れは「Codex の上限到達による exit が報告なき exit の failure question になる」形で静かに fail する。
    // pickup の観測と同じ instance —— 互換の検査の済みを共有し、exit のたびに検査し直さない
    usageProbe: session.openaiUsage,
  };
}

/** registry が無ければ LoggingWorker、あれば実 CLI worker(issue #33 / ADR 0043
 *  でこの分岐ごと合成側へ移した)。`ServerOptions.worker` はこれで埋まるので、
 *  合成 root から渡されるのは env 由来のスカラだけになる。 */
export function buildWorkerFactory(board: BoardComposition): WorkerFactory {
  const { registryDir } = board;
  if (!registryDir) return () => new LoggingWorker();
  return (session) =>
    new WorkerSessions(buildWorkerSessionOptions({ ...board, registryDir }, session), () => ({
      "claude-code": new ClaudeCodeWorker(buildWorkerOptions(board, session)),
      codex: new CodexWorker(buildCodexWorkerOptions(board, session)),
    }));
}

/** pickup の除外判定と queue の skipped 表示が共有する口。ここで選ばれた設定が
 *  そのまま spawn に渡る(ADR 0110 決定3)—— ここに「agent の model」を別に持てば、
 *  モデル窓の除外は全テスト緑のまま黙って効かなくなる。task の要求を必ず渡すのが
 *  この口の要点である(#543 の申し送り): 渡し忘れれば要求ティアで走る task が
 *  モデル窓をすり抜け、表示と実際の判定がずれる。 */
function taskExecutionCandidatesResolver(board: BoardComposition, db: Db, load: LoadRegistry): TaskExecutionCandidates {
  if (!board.registryDir) return implicitTaskExecutionCandidates(db);
  return (task, leaveOut) => {
    const registry = load();
    const name = resolveTaskAgent(task, board.defaultAgentName, board.auditorName, board.interviewerName);
    const agent = resolveExecutionAgent(registry, board.defaultAgentName, name, task.type);
    return executionSettingsFor(db, agent.definition, task, leaveOut);
  };
}

/** registry なしの盤面の暗黙の agent(ADR 0140 決定3): 合成の agent 定義1つ
 *  (Provider は anthropic だけ、tier は書かない)を、registry ありと同じ
 *  `executionSettingsFor` に通す —— ティアは盤面既定、モデルは Selector の表から決まる。 */
export function implicitTaskExecutionCandidates(db: Db): TaskExecutionCandidates {
  return (task, leaveOut) =>
    executionSettingsFor(db, { provider: ["anthropic"] }, task, leaveOut);
}

function agentsUsingHarnessesResolver(
  board: BoardComposition,
  db: Db,
): ((harnesses: readonly string[]) => string[]) | undefined {
  if (!board.registryDir) return undefined;
  return (harnesses) => {
    const registry = loadBoardRegistry(board, db);
    return Object.values(registry.agents)
      .filter((agent) => {
        const uses = tryRead("agentHarnesses", () => {
          assertValidAgentDefinition(agent.name, agent, registry.proxiedServers);
          // Provider のどれか1つでもその Harness なら該当する(ADR 0110 決定1)
          return agent.provider.some((name) => harnesses.includes(canonicalHarness(name as Provider)));
        });
        return uses.ok && uses.value;
      })
      .map((agent) => agent.name);
  };
}

/** One spelling for every registry-derived composition seam: mode is resolved
 *  once at the root and no resolver is allowed to fall back to local main.
 *  呼び出し側はどれも先に `registryDir` を検査しているが、その絞り込みはここまで
 *  流れてこないので、型を閉じるためだけの throw を置く。
 *
 *  読めなければ `registryUnreadable` を立ててから `RegistryUnreadableError` を投げる(ADR 0403 決定5)。起動時の読みも同じで、
 *  呼び手が騒ぐだけにして起動は拒まない(ADR 0052 決定4)。 */
function loadBoardRegistry(board: BoardComposition, db: Db) {
  const source = registrySource(board);
  if (!source) throw new Error("no registry configured");
  return loadRegistryOrStop(db, source, board.clock);
}

type LoadRegistry = () => Registry;

/** registry から組む読み口のうち、盤面と人間の要求も agent の verb も使うもの。読めないときに止まりを立てるかは `load` が決める(ADR 0442 決定1)。 */
function sharedRegistryReads(board: BoardComposition, db: Db, load: LoadRegistry) {
  return {
    resolveWorkspace: workspaceResolver(board, db, load),
    resolveAuthority: authorityResolver(board, load),
    agentRegistered: agentRegisteredChecker(board, load),
    resolvesToBuiltIn: builtInResolutionChecker(board, load),
    isProtectedWorkspace: protectedWorkspaceChecker(board, load),
    listAgents: listAgentsResolver(board, load),
    taskExecutionCandidates: taskExecutionCandidatesResolver(board, db, load),
    proxiedServers: board.registryDir ? () => load().proxiedServers : undefined,
  };
}

/** ADR 0442 決定1: agent の verb に渡す読み口 —— どれも止まりを立てない読みを通る。registry の無い盤面には無い。 */
function verbRegistryReads(board: BoardComposition, db: Db): ServerOptions["verbRegistryReads"] {
  const source = registrySource(board);
  if (!source) return undefined;
  const load = () => loadRegistryForVerb(source);
  return { ...sharedRegistryReads(board, db, load), agentAdmin: { list: () => agentViews(load()) } };
}

/** ADR 0052 決定3 の宣言そのもの: registry clone を指す盤面(運用する盤面は常に家の中の clone を指す、ADR 0436 決定1)は
 *  remote 正本を持つ。**clone の中を覗かない** — remote の有無を見て切り替えると、remote が
 *  失われた瞬間に「merge が spawn に効かない」旧挙動へ静かに戻り、どこも赤く
 *  ならない(ADR 0052 が名指しで却下した道)。
 *
 *  `purely-local` を env で選ばせないのは意図的である。それは盤面を静かに壊せる
 *  スイッチになり、Pi で誤って立てれば ADR 0052 が直した穴がそのまま戻る —— 却下
 *  した推測と同じ形の footgun を、今度は設定として作ることになる。純ローカル盤面は、テストが
 *  `BoardComposition` を直接組んで宣言する経路で表現できており、そちらが要ると
 *  分かるまで本番の口は開けない。 */
export function declaredRegistryMode(registryDir: string | undefined): RegistryMode {
  return registryDir ? "remote-backed" : "purely-local";
}

/** この盤面が読み書きする registry を1つの `RegistrySource` として。**組を組み立てる
 *  唯一の場所**である —— `RegistrySource` 自身の doc comment が「必ず一緒に運ばれる
 *  ので1つの型にまとめる」と言っているのに、合成 root が `{ dir, mode }` を各所で
 *  書き下すと型を作った意味が薄れる(/code-review Standards 軸の指摘)。registry が
 *  無ければ registry という概念自体が無い盤面なので undefined —— 呼び出し側の
 *  `registryDir` ゲートはこの不在の検査そのものに置き換わる。
 *
 *  `buildWorkerSessionOptions` だけはここを通らない: あちらの `board` は型で
 *  `registryDir: string` に絞られており、module の `registry` は任意では
 *  ない口なので、undefined を許す面と噛み合わない。 */
function registrySource(board: BoardComposition, refreshed?: () => void): RegistrySource | undefined {
  return board.registryDir ? { dir: board.registryDir, mode: board.registryMode, homeId: board.boardHomeId, refreshed } : undefined;
}

/** ADR 0052 決定2 の**起動時**の refresh 点で、レジストリ可用性の検査を丸ごと撃つ。`buildServerOptions` の先頭で、
 *  registry を1文字も読む前に撃つ。
 *
 *  順序がこの関数の本体である。合成 root は `workspace`(workspaceConfig)を
 *  **その場で**読むので、refresh を後ろに置くと —— 例えば
 *  `startServer` の中に置くと —— remote-tracking ref が欠けた盤面では読みのほうが
 *  先に落ち、fail-open が働く前に起動が終わる。`git remote remove` は tracking ref
 *  も一緒に消すため、これは机上の話ではない: quarantine question 自身が人間に促す
 *  修理(remote の張り直し)の直後がまさにその状態であり、そこで起動を拒むと
 *  ADR 0036 が復旧経路と定めた人間面ごと開かなくなる。
 *
 *  決定4 の fail-open: 失敗しても騒ぐだけで、起動は拒まず quarantine も立てない
 *  (床は pickup ゲートの1枚)。fetch が失敗し**かつ** ref も無ければ直後の起動時の読みも
 *  落ちる —— そこも起動は拒まず(`bootWorkspace`、ADR 0052 決定4)、止まりは読み込みの1点が立てる
 *  (ADR 0403 決定5)。この関数が変えるのは「諦める前に1回 fetch を試す」ことと、git の生のエラーより先に理由が journal に
 *  出ることである。registry clone の default branch の食い違い(ADR 0377 決定7)も同じ検査なので、ここでは騒ぐだけ。 */
async function bootRegistryCheck(board: BoardComposition): Promise<void> {
  const registryDir = remoteBackedRegistryDir(board);
  if (!registryDir) return;
  const reachability = await checkRegistryAvailability(registryDir, board.githubAuth);
  if (reachability.available) return;
  console.error(
    // ADR 0553 決定2: 届かないだけなら次の pickup は盤面を止めず待つので、起動の時点で停止を予告しない
    "[registry] startup registry check failed; the board is starting anyway and reads the registry again " +
      `before it starts a task: ${reachability.reason ?? "registry check failed"}`,
  );
}

/** fetch する先を持つ盤面の registry clone、無ければ undefined。**宣言だけで
 *  決まる** —— clone を覗かないのが ADR 0052 決定3 の線であり、3つの refresh 点が
 *  同じ1つの判定を共有するための場所でもある。 */
function remoteBackedRegistryDir(board: BoardComposition): string | undefined {
  return board.registryMode === "remote-backed" ? board.registryDir : undefined;
}

/** `registryUnreadable` の判定 —— pickup の門と回答の受理が撃つ(ADR 0403 決定5)。remote 正本を宣言した盤面は先に ADR 0052 決定2 の
 *  refresh 点(ADR 0377 決定7 の default branch の検査も載る)を撃ち、どの盤面でも読み込みの1点で読み込みと検査が通るかを見る。
 *  registry の無い盤面には読むものが無いので、口ごと不在になる(ADR 0041)。 */
function registryAvailabilityCheck(board: BoardComposition, db: Db, refreshed?: () => void): (() => Promise<RegistryAvailability>) | undefined {
  if (!board.registryDir) return undefined;
  const remote = remoteBackedRegistryDir(board);
  return async () => {
    if (remote) {
      const reachability = await checkRegistryAvailability(remote, board.githubAuth, refreshed);
      if (!reachability.available) return reachability;
    }
    const loaded = tryRead("registryAvailability", () => loadBoardRegistry(board, db));
    return loaded.ok ? { available: true } : { available: false, reason: (loaded.reason as RegistryUnreadableError).reason };
  };
}

/** Resolves any task's execution workspace against the registry (issue #26 /
 *  ADR 0009): read fresh every call, never pinned to a path at pickup (pickup
 *  writes only the default's name, ADR 0233). Absent
 *  → every task runs against the single `workspaceConfig()` above (no
 *  registry configured at all). */
function workspaceResolver(
  board: BoardComposition,
  db: Db,
  load: LoadRegistry,
): ((taskWorkspace: string | null) => WorkspaceConfig) | undefined {
  const { registryDir, workspaceName, workspacesDir } = board;
  if (!registryDir) return undefined;
  const resolve = (taskWorkspace: string | null) =>
    resolveExecutionWorkspace(load(), workspaceName, taskWorkspace, workspacesDir);
  return (taskWorkspace) => withRememberedRepoCheck(db, resolve(taskWorkspace), () => board.clock.now(), resolve);
}

/** 盤面自身の workspace は起動時に1度だけ読む。registry が読めなければ騒ぐだけで起動を拒まない(ADR 0052 決定4)。
 *  shortcut: 読めなかった起動は registry を直しても盤面自身の workspace を持たないので、判定が再起動まで不成立を返す
 *  (`withoutBootWorkspace`)、起動の読みを遅延にするのは `ServerOptions.workspace` を値で受ける server.ts の口を読み直す形に替えるとき。 */
function bootWorkspace(resolve: ((taskWorkspace: string | null) => WorkspaceConfig) | undefined): WorkspaceConfig | undefined {
  try {
    return resolve?.(null);
  } catch (err) {
    if (!(err instanceof RegistryUnreadableError)) throw err;
    console.error(`[registry] the board's own workspace could not be read at startup; the board is starting without it, so restart it after repairing the registry: ${err.reason}`);
    return undefined;
  }
}

/** 盤面自身の workspace を持たずに起動した盤面は、既定の workspace 名を持たない —— 盤面自身の workspace の Quarantine が
 *  workspace を名指さない task を守らなくなるので、registry を直しても再起動までは pickup も回答の受理も通さない。 */
function withoutBootWorkspace(
  check: (() => Promise<RegistryAvailability>) | undefined,
  workspace: WorkspaceConfig | undefined,
): (() => Promise<RegistryAvailability>) | undefined {
  if (!check || workspace) return check;
  return async () => ({
    available: false,
    reason: "the board started without its own workspace because the registry could not be read at startup; restart the board, then answer",
  });
}

/** ADR 0040 の boot 一斉検査の対象: 登録済み workspace 全件。他の resolver たちと
 *  同じく registry から fresh に読み直す(ADR 0009)。registry なし → workspace と
 *  いう概念自体が無い。 */
function registeredWorkspaces(board: BoardComposition, db: Db): WorkspaceConfig[] {
  if (!board.registryDir) return [];
  return listRegisteredWorkspaces(loadBoardRegistry(board, db), board.workspacesDir);
}

/** 指定された provider を喋ると宣言された agent 名の集合 (ADR 0097 決定2 /
 *  issue #446)、毎 poll registry から読み直す — 認証が失効した provider の
 *  agent だけが scheduler の資源単位 skip に落ちる。default agent が該当
 *  provider なら assignee 未設定のタスクもその名前へ解決される(SQL 側の
 *  COALESCE)。registry なし → provider は分からず skip
 *  なし。 */
function agentsSpeakingProvidersResolver(
  board: BoardComposition,
  db: Db,
): ((providers: readonly string[]) => string[]) | undefined {
  const { registryDir } = board;
  if (!registryDir) return undefined;
  return (providers) =>
    Object.values(loadBoardRegistry(board, db).agents)
      // registry 側の provider は自由文字列のまま(ADR 0097 決定3 — 読み込みを
      // 倒さない)なので、ここでは文字列として突き合わせる。どれか1つでも
      // その Provider を喋れば該当する(ADR 0110 決定1)
      .filter((agent) => agent.provider.some((name) => providers.includes(name)))
      .map((agent) => agent.name);
}

/** Resolves the executing task's own agent's authority profile (ADR 0012 /
 *  issue #36), read fresh against the registry every call from the task's own
 *  `assignee` (null → the board's default agent, `TIDEPOOL_AGENT`) — the
 *  delegation-aware successor to a single board-wide fixed profile, which
 *  every task shared regardless of who it was actually assigned to. An
 *  assignee the registry no longer knows (UnknownAgentError) or whose
 *  definition no longer stands (InvalidAgentDefinitionError, ADR 0097 — and a
 *  work task resolving to the built-in, ADR 0228 / ADR 0275 決定1) throws,
 *  and each consumer quarantines the agent name: landing (ADR 0217 決定3) and
 *  the worker verbs that read authority, which are refused (ADR 0224).
 *  Without a registry, no agent's authority is knowable at all — unrestricted. */
function authorityResolver(
  board: BoardComposition,
  load: LoadRegistry,
): ((assignee: string | null, taskType: TaskType) => AuthorityProfile | undefined) | undefined {
  const { registryDir, defaultAgentName } = board;
  if (!registryDir) return undefined;
  return (assignee, taskType) =>
    resolveExecutionAgent(load(), defaultAgentName, assignee, taskType).profile;
}

/** Whether an agent name is currently registered (ADR 0012 / issue #36), read
 *  fresh against the registry — one half of an agent quarantine Confirmation
 *  question's clearance check (api.ts). Without a registry, no name is ever
 *  "back" — only "no more unsettled tasks depend on it" can clear it. */
function agentRegisteredChecker(board: BoardComposition, load: LoadRegistry): ((name: string) => boolean) | undefined {
  const { registryDir } = board;
  if (!registryDir) return undefined;
  // ownEntry, not `in`: `in` walks the prototype chain, so a name like
  // "toString" would clear an agent quarantine without any repair (issue #69)
  return (name) => ownEntry(load().agents, name) !== undefined;
}

/** Why a name fails pickup's resolution right now (the same resolution as
 *  `authorityResolver`, as a work task), or undefined when it resolves — the
 *  agent quarantine clearance check counts only a resolving name as "back"
 *  (issue #1745). Without a registry nothing resolves; the check never asks. */
function agentDefinitionFailureChecker(
  board: BoardComposition,
  db: Db,
): ((name: string) => string | undefined) | undefined {
  const resolve = authorityResolver(board, () => loadBoardRegistry(board, db));
  if (!resolve) return undefined;
  return (name) => {
    try {
      resolve(name, "work");
      return undefined;
    } catch (err) {
      if (err instanceof InvalidAgentDefinitionError) return err.reason;
      throw err;
    }
  };
}

/** Whether a name resolves to the built-in agent right now — no registry entry
 *  shadows it (ADR 0228). Without a registry there is no built-in. */
function builtInResolutionChecker(board: BoardComposition, load: LoadRegistry): ((name: string) => boolean) | undefined {
  if (!board.registryDir) return undefined;
  return (name) => ownEntry(load().agents, name)?.builtin === true;
}

/** Whether a workspace is protected (ADR 0013), read fresh against the registry.
 *  Agent placement names a protected destination in its approval question (ADR 0384 決定3)
 *  and a task executing there always asks before merging its
 *  PR (tasks.ts's recordPrOpened), regardless of the registering/executing
 *  worker's authority profile. Without a registry, no workspace is ever
 *  protected. */
function protectedWorkspaceChecker(
  board: BoardComposition,
  load: LoadRegistry,
): ((name: string) => boolean) | undefined {
  const { registryDir } = board;
  if (!registryDir) return undefined;
  return (name) => {
    const entry = ownEntry(load().workspaces, name);
    if (!entry) return false;
    const path = entryCheckoutPath(entry, name, board.workspacesDir);
    return workspaceProtectionReader(registryDir)(entry, path) !== undefined;
  };
}

/** The pull half of the roster (issue #43 / ADR 0014), read fresh against the
 *  registry — same pattern as agentRegisteredChecker. Names resolving to the
 *  built-in agent are left out, as in the push half (ADR 0235). Without a registry
 *  there's nothing to list beyond list_agents's own fixed `human` line. */
function listAgentsResolver(board: BoardComposition, load: LoadRegistry): (() => RosterAgent[]) | undefined {
  const { registryDir } = board;
  if (!registryDir) return undefined;
  return () =>
    Object.values(load().agents)
      .filter((agent) => agent.builtin !== true)
      .map((agent) => ({ name: agent.name, description: agent.description }));
}

/** Assignee/workspace candidates for the registration screen and the task draft (issue #12).
 *  Without a registry there's nothing to suggest from. */
function registryCandidates(board: BoardComposition, db: Db): RegistryCandidates | undefined {
  if (!board.registryDir) return undefined;
  const registry = loadBoardRegistry(board, db);
  const icons: Record<string, string> = {};
  for (const agent of Object.values(registry.agents)) {
    if (agent.icon !== undefined) icons[agent.name] = agent.icon;
  }
  return {
    assignees: [...Object.keys(registry.agents), "human"],
    builtIns: Object.values(registry.agents).filter((agent) => agent.builtin === true).map((agent) => agent.name),
    workspaces: Object.keys(registry.workspaces),
    icons,
  };
}

/** DraftClient (issue #12's brain-dump-to-fields LLM draft), wired to the
 *  real Claude CLI (issue #25) only when a registry is configured — same
 *  registryDir gate as the worker factory. Without it there's no worker
 *  either, so the board runs the LoggingWorker with drafting off too. */
function draftClientFactory(board: BoardComposition, call: BoardCall, db: Db): DraftClient | undefined {
  if (!board.registryDir) return undefined;
  return new ClaudeDraftClient({ candidates: () => registryCandidates(board, db), db, now: () => board.clock.now(), exec: execThrough(call, "task draft") });
}

/** The settings surface's workspace verbs (issue #57), bound to this board's
 *  registry clone, base dir (ADR 0018) and GitHub client — the API layer only
 *  ever sees the finished callbacks. Without a registry there is nowhere to
 *  administer workspaces at all. */
function workspaceAdmin(
  board: BoardComposition,
  github: ServerOptions["github"],
  db: Db,
  registry: RegistrySource | undefined,
): WorkspaceAdmin | undefined {
  if (!registry) return undefined;
  // ADR 0040: 登録の門。床は pickup 側にあるが、正確な検査なので門で弾いてよい
  const deps = {
    registry,
    db,
    clock: board.clock,
    workspacesBaseDir: board.workspacesDir,
    githubAuth: board.githubAuth,
    boardState: { fixedPoints: board.boardState, homeId: board.boardHomeId },
  };
  return {
    create: (input) => createWorkspace(input, { ...deps, github }),
    list: () => listWorkspaceViews(deps, board.workspacesDirSource),
    update: (input) => updateWorkspace(input, { ...deps, github }),
    // ADR 0066 決定2 / ADR 0067 決定8: push は `githubAuth` で撃ち、宛先への到達性
    // probe は `github` があるときだけ撃つ —— どちらも上の deps と同じ組である
    publish: (input) => publishWorkspace(input, { ...deps, github }),
    // ADR 0087 決定2・3 / ADR 0421 決定4 追記: 参照検査の読み口と既定名は API 層が渡し、扉が読み口を呼ぶ。
    delete: (input, refs) => deleteWorkspace(input, { ...deps, ...refs }),
    openWorkbench: (input, origin) => openWorkspaceWorkbench(input, origin, deps),
  };
}

/** The settings surface's agent verbs (issue #71), workspaceAdmin's twin:
 *  bound to this board's registry clone — the API layer only ever sees the
 *  finished callbacks. Without a registry there is nowhere to administer
 *  agents at all. */
function agentAdmin(board: BoardComposition, db: Db, registry: RegistrySource | undefined): AgentAdmin | undefined {
  if (!registry) return undefined;
  const deps = { registry, db, clock: board.clock, githubAuth: board.githubAuth };
  return {
    create: (input) => createAgent(input, deps),
    list: () => listAgentViews(deps),
    update: (input) => updateAgent(input, deps),
    delete: (input, refs) => deleteAgent(input, { ...deps, ...refs }),
    // registry-global, not per-agent (issue #71) — read directly here, same
    // posture as registryCandidates()/agentRegisteredChecker() above
    authorityProfiles: () => Object.keys(loadBoardRegistry(board, db).authority),
  };
}

/** The settings surface's profile verbs (issue #77), agentAdmin's twin: bound
 *  to this board's registry clone. The API layer runs the confirmation gate;
 *  these verbs only persist. Without a registry there is nowhere to administer
 *  profiles at all. */
function profileAdmin(board: BoardComposition, db: Db, registry: RegistrySource | undefined): ProfileAdmin | undefined {
  if (!registry) return undefined;
  const deps = { registry, db, clock: board.clock, githubAuth: board.githubAuth };
  return {
    create: (input) => createProfile(input, deps),
    list: () => listProfileViews(deps),
    update: (input) => updateProfile(input, deps),
    delete: (input) => deleteProfile(input, deps),
  };
}

/** Board call を撃つ口たち(ADR 0136 決定2)。どれも口 `call` を通るので、口ができる
 *  `startServer` がここを呼ぶ。 */
function boardCallers(board: BoardComposition, call: BoardCall, db: Db): BoardCallers {
  const codexContainment = createCodexCapabilityCheck({
    executable: board.codexExecutable,
    onPath: board.codexOnPath,
    codexHome: board.codexHome,
    codexHomesDir: board.codexHomesDir,
    call,
  });
  const claudeContainment = async (): Promise<ContainmentCapability> => {
    const sandbox = checkSandboxCapability(platform);
    return sandbox.available ? probeClaudeHarnessCapability(readCliVersion("claude"), enumerateToolsThrough(call)) : sandbox;
  };
  return {
    draftClient: draftClientFactory(board, call, db),
    translationClient: board.translationClient(call),
    // ADR 0552 決定5: 会話の文。registry にも GLOSSARY.md にも依らず `claude` CLI だけで組める
    conversationTextClient: new ClaudeConversationTextClient({ exec: execThrough(call, "conversation text") }),
    // ADR 0111 決定4: 配分評価の Board call。registry にも GLOSSARY.md にも依らず
    // `claude` CLI だけで組めるので、翻訳と同じく常に配線する
    allocationClient: new ClaudeAllocationClient({ exec: execThrough(call, "allocation review") }),
    // ADR 0115 決定2: 帰責の Board call。同じ理由で常に配線する
    attributionClient: new ClaudeAttributionClient({ exec: execThrough(call, "attribution") }),
    // ADR 0120 決定1(b)(c): Behavior candidate 起草の Board call。同じ理由で常に配線する
    behaviorDraftClient: new ClaudeBehaviorDraftClient({ exec: execThrough(call, "Behavior candidate draft") }),
    openaiUsage: createCodexAppServerProbe({
      executable: board.codexExecutable,
      codexHome: board.codexHome,
      command: codexCommandThrough(call, "Codex App Server probe", CODEX_APP_SERVER_LIMIT_MS),
      inArea: call.inArea,
    }),
    // ADR 0259 決定5: (codex, workspace) の組の question への回答時の検査
    codexWorkspaceContainment: createCodexWorkspaceCheck({
      executable: board.codexExecutable,
      codexHome: board.codexHome,
      call,
    }),
    harnessContainment: board.registryDir
      ? (harness: Harness) => (harness === "codex" ? codexContainment() : claudeContainment())
      : undefined,
    // ADR 0331 決定8: Worker MCP 到達性の解放の probe。封じ込めの probe と同じく Board call の口から組む
    workerMcpReachability: (harness, url) =>
      harness === "codex"
        ? codexMcpReachabilityThrough({ executable: board.codexExecutable, codexHome: board.codexHome, call })(url)
        : claudeMcpReachabilityThrough(call)(url),
    // ADR 0473 決定3: Claude の Harness の封じ込めの回答時にだけ撃つ入れ子の探索の probe
    nestedDiscoveryProbe: claudeNestedDiscoveryProbeThrough(call),
    cliAuth: createClaudeCliAuthCheck(cliAuthCommandThrough(call, "Claude authentication probe")),
    claudeLoginExpiry: createClaudeLoginExpiryRead(cliAuthCommandThrough(call, "Claude login expiry read")),
    // OpenAI is derived from the same App Server probe in server.ts; this
    // record supplies the Claude-harness Provider probes.
    providerCliAuth: {
      moonshot: createMoonshotCliAuthCheck(
        board.moonshotApiKeyFile,
        cliAuthCommandThrough(call, "Moonshot authentication probe"),
      ),
    },
    // ADR 0184 決定5: 行の Quarantine の回答時の probe。openai の行は model 一覧の読み直し(#1260)で、ここには無い
    modelProbes: {
      anthropic: createClaudeModelProbe(cliAuthCommandThrough(call, "Claude model probe")),
      moonshot: createMoonshotModelProbe(board.moonshotApiKeyFile, cliAuthCommandThrough(call, "Moonshot model probe")),
    },
  };
}

/** 盤面と Harness と、盤面を入れた人の資格情報の file(ADR 0556 決定3)。file の置き場を足したら、ここにも足す —— 無い path は黙って飛ばされる。 */
const credentialFiles = (board: BoardComposition): Record<string, string> => ({
  "the human surface's token file": board.homeCredentials.apiTokenFile,
  "the host relay's secret": board.homeCredentials.hostRelaySecretFile,
  "the proxied MCP servers' tokens": board.homeCredentials.proxiedMcpTokensFile,
  ...(board.githubTokenFile !== undefined && { "the GitHub token": board.githubTokenFile }),
  "the Moonshot API key": board.moonshotApiKeyFile,
  "the Codex login": join(board.codexHome, "auth.json"),
  "the Claude login": join(homedir(), ".claude", ".credentials.json"),
  // 盤面の env になる file。push の秘密鍵と Claude の token を持ちうる: VM の起動は前を source し、Pi の systemd の unit は後を読む
  "the board's env file": join(homedir(), ".tidepool", "env"),
  "the board service's env file": "/etc/default/tidepool",
  // 盤面は使わない。mac-install と Pi の手順が `gh auth login` で作る
  "the gh login": join(homedir(), ".config", "gh", "hosts.yml"),
});

/** 盤面1台ぶんの ServerOptions を組み立てる。**口の一覧を持つ唯一の場所**であり、
 *  そのために存在する(ADR 0041 / issue #172): main.ts は top-level await の
 *  スクリプトで、import した瞬間に盤面が起動する — 組み立てが向こうにある限り、
 *  本番がどの口を配線しているかをテストから観測する手段が無い。
 *
 *  ADR 0027 の線には触れない: server 境界の**上**にある合成の検査であって、
 *  境界の下に新しいテスト層を作る話ではない。 */
export async function buildServerOptions(board: BoardComposition, db: Db): Promise<ServerOptions> {
  // ADR 0052 決定2: **registry を読む前に**起動時 refresh を撃つ。下の resolver
  // 群のうち `workspace` はその場で読むので、順序が要件。
  const remoteDir = remoteBackedRegistryDir(board);
  const registryRemote = remoteDir === undefined ? undefined : createRegistryRemote(remoteDir, board.githubAuth);
  const registry = registrySource(board, registryRemote?.refreshed);
  await bootRegistryCheck(board);
  // ADR 0024 / issue #50: token が無ければ識別情報も無く、GitHub 機能は
  // すべて fail-closed で off(以下の `github` が undefined になる)。
  const github = board.githubAuth && new GhCliClient(board.githubAuth);
  const reads = sharedRegistryReads(board, db, () => loadBoardRegistry(board, db));
  const workspace = bootWorkspace(reads.resolveWorkspace);
  const agents = agentAdmin(board, db, registry);
  return {
    db,
    credential: board.credential,
    port: board.port,
    mcpPort: board.mcpPort,
    clock: board.clock,
    worker: buildWorkerFactory(board),
    workspace,
    ...reads,
    workspaceEntryAt: registry && ((commit, name) => workspaceEntryAt(registry.dir, commit, name)),
    verbRegistryReads: verbRegistryReads(board, db),
    workspacesDir: board.workspacesDir,
    github,
    // ADR 0402 決定3: 設定の扉の gh も「gh の版」の信号を通す(scheduler・着地・人間の verb の分は startServer が包む)
    workspaceAdmin: workspaceAdmin(board, github && withGhVersionQuarantine(github, db, board.clock), db, registry),
    agentAdmin: agents,
    profileAdmin: profileAdmin(board, db, registry),
    agentDefinitionFailure: agentDefinitionFailureChecker(board, db),
    // pass the provider itself, not a boot-time snapshot: the register screen's
    // candidates must reflect agents/workspaces created live through settings
    registryCandidates: () => registryCandidates(board, db),
    // ADR 0136 決定2: Board call を撃つ口はどれも Board call の口から組む
    boardCallers: (call) => boardCallers(board, call, db),
    // ADR 0186 決定3: 口が呼び出しのたびに読む版の検査。Codex は App Server の互換性検査と同じ固定の版と比べる
    checkHarnessCliVersion: (harness) =>
      harness === "codex"
        ? checkCodexCliVersion(readCliVersion(board.codexExecutable))
        : checkClaudeCliVersion(readCliVersion("claude")),
    // issue #14: 3点セットが揃わなければ push は off。公開鍵も同じ1つから導く
    // ので、「送れないのに購読だけできる」状態が構造的に作れない。
    push: board.vapid && new WebPushClient(board.vapid),
    vapidPublicKey: board.vapid?.publicKey,
    auditorName: board.auditorName,
    interviewerName: board.interviewerName,
    // the skills picker's candidate source (issue #106): the real `claude` CLI's
    // neutral-cwd enumeration — always available on a real host, faked in tests
    hostSkills: enumerateHostSkills,
    // ADR 0137 決定6: 資源単位の quarantine の値 → agent 名(直接 cancel の門が読む)。
    // registry を読む写像を要るのは provider / Harness の行だけ(agent 名の行は表が自分で持つ)
    quarantineResolvers: {
      providerAuth: agentsSpeakingProvidersResolver(board, db),
      harnessContainment: agentsUsingHarnessesResolver(board, db),
      harnessContainmentUnobservable: agentsUsingHarnessesResolver(board, db),
      workerMcpReachability: agentsUsingHarnessesResolver(board, db),
      proxiedServer: agentsGrantedServers({ agentAdmin: agents, proxiedServers: reads.proxiedServers }),
    },
    credentialAbsence: {
      moonshot: () => moonshotKeyAbsence(board.moonshotApiKeyFile),
      openai: () => codexLoginAbsence(board.codexHome),
    },
    // ADR 0331 決定8: Worker MCP の probe の帰属の扉が引く、開いている probe の id
    probeIds: new Set(),
    proxiedEndpoints: board.proxiedEndpoints,
    // ADR 0452 決定3・5: 台帳は hook が盤面の Codex home と worker-logs の下に書く —— spawn が宣言する場所と同じ path から読む
    subagentLedgers: { codex: codexSubagents(board.codexHome), "claude-code": claudeSubagents(board.logDir) },
    registryAvailability: withoutBootWorkspace(registryAvailabilityCheck(board, db, registryRemote?.refreshed), workspace),
    registryRemote,
    // ADR 0402 決定3: 「gh の版」の回答の受理は版の門と同じ読み(本体と同じ env と上限)で読み直す
    readGhVersion: github?.readGhVersion,
    cliAuthExpiresAt: board.cliAuthExpiresAt,
    // ADR 0093 / issue #211: remote 正本を宣言した workspace の pickup 直前の fetch は
    // `tidepool-board[bot]` 名義で撃つ。落とすと private な remote の workspace が黙って
    // quarantine に落ち続ける(fail-closed だが理由が「認証が無い」になる)。
    githubAuth: board.githubAuth,
    // ADR 0093 決定5: settings が「ログイン済みか」を毎回読み直す先。
    githubTokenFile: board.githubTokenFile,
    // ADR 0040 / issue #149: boot 時の一斉検査(該当を最初から needs-human に
    // するだけで、起動は拒まない)と、quarantine 解除の検証が撃ち直す先。
    // registryDir が無ければ workspace という概念自体が無いので列挙も無い。
    boardState: { paths: board.boardState, listWorkspaces: () => registeredWorkspaces(board, db) },
    boardHomeId: board.boardHomeId,
    codexHomesDir: board.codexHomesDir,
    // ADR 0099 決定2/5: どの容器機構でこのホストの worker を封じるか。選ぶ場所が
    // 合成 root なのは、platform の判定が env の判定と同じ層だから。実測した機構が
    // 無い platform は fail-closed な機構を受け取り、boot 時の前提検査が pickup を
    // 止める(macOS の実測は #465)。盤面が死んだとき容器を殺す platform supervisor の
    // 検査はここでだけ足す(ADR 0318 決定1)。
    containerRuntime: boardContainerRuntimeFor(platform, board.boardHomeId),
    boardSandbox: sandboxRuntimeBoardSandbox,
    credentialFiles: credentialFiles(board),
    // ADR 0477 決定4: worker の形の process の置き場。盤面のどの置き場とも別の filesystem であることを前提検査が確かめる
    workerArea: workerArea([...board.boardState, { label: "workspaces base directory (TIDEPOOL_WORKSPACES_DIR)", path: board.workspacesDir }]),
    // ADR 0149: worker session の transcript の器。置き場は worker ログの dir
    transcripts: new TranscriptStore(board.logDir),
    watchdog: WATCHDOG,
  };
}
