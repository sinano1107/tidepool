import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { type ResolvedAgent, resolveAgentOrQuarantine, resolveExecutionAgent } from "./agent.js";
import { type BoardCall, type BoardCallSpec, NO_PLACE_IN_AREA, readOutput } from "./board-call.js";
import { BOARD_NODE_DIR } from "./board-node.js";
import { boardDoctrine, boardProse, taskPrompt } from "./board-prose.js";
import { type BoardStatePath, boardStateOverlap } from "./board-state.js";
import { readLines, readStderrTail, sendWorkerPrompt, settleOnOutputClose } from "./child-stream.js";
import { claudeBoardCallSpec, configDirEnv, POSTURE_FLAGS } from "./claude-board-call-spec.js";
import { CLAUDE_CLI_VERSION } from "./claude-cli-version.js";
import { claudeExitFields, claudeStreamObservation, observeClaudeLine, skillDiscoveryReason } from "./claude-stream-reader.js";
import { cliAuthStop } from "./cli-auth.js";
import type { Clock } from "./clock.js";
import { type ContainmentCapability, quarantineContainment } from "./containment.js";
import type { Db } from "./db.js";
import { DEFAULT_AUDITOR_NAME, DEFAULT_INTERVIEWER_NAME } from "./defaults.js";
import { appendEvent, type ResourceStop } from "./events.js";
import { type ExecutionSetting, MOONSHOT_DEFAULT_MODEL } from "./execution-setting.js";
import { exactRefSha } from "./git.js";
import { githubVerbSurface } from "./github-verbs.js";
import { claudeWorkspaceContainment, pairStopReason, rereadsProtectedTip, UnhideableTaskSettingsError } from "./harness-containment.js";
import { INSTRUCTION_ROOT_PATHS } from "./instruction-files.js";
import { buildMemoryInjection, buildMetaReviewMaterial, type InjectionQuery, recordMemoryInjection, recordMetaReviewMaterial, registryDeclarations } from "./memory.js";
import { markProjectionPending, projectWhenTranscriptCloses } from "./precedent.js";
import type { ContainedProcess, ProcessContainers, PtyFn, PtyProcess } from "./process-container.js";
import { type ProxiedEndpoint, type ProxiedGrant, proxiedMcpSurface, proxiedMcpUrl, type UpstreamToolList, upstreamToolLists } from "./proxied-mcp.js";
import { registerQuarantine, registerResourceStop, stopInvalidDeclaration, stopMissingSkillPickup } from "./quarantine.js";
import {
  normalizeCheckoutFrontmatter,
  prBodyFormFor,
  type Registry,
  type RegistrySource,
  splitFrontmatter,
  WORKER_MCP_SERVER,
} from "./registry.js";
import { loadRegistryOrStop, RegistryUnreadableError } from "./registry-unreadable.js";
import { REVIEW_BASH_WRITE_DENIALS } from "./review-bash-denials.js";
import {
  AUTO_MEMORY_CLOSED,
  buildSandboxSettings,
  LANGUAGE_AND_OUTPUT_STYLE_PINNED,
  type RecordedSettings,
  recordedSettingsDisposition,
  type WorkerSessionSettings,
  type WorkerSessionSettingsInput,
} from "./sandbox.js";
import { closeSessionActions, removeSessionDir, taskTempPrefix } from "./session-close.js";
import { shellWord } from "./shell-command.js";
import { type CheckoutSkills, resolveSkillAllowlist } from "./skill-allowlist.js";
import { claudeWithheldSkills, type WithheldSkill } from "./skill-frontmatter.js";
import { parseStreamLine, readInitAutoMemoryPath, readInitField, readInitMcpServers } from "./stream-json.js";
import { claudeLedgerPath } from "./subagent-ledger.js";
import {
  carriesReadOnly,
  inInterviewRoomTree,
  opensReviewCommandAllowlist,
  type PickupStopped,
  resolveTaskAgent,
  type Task,
  taskVerbSwap,
} from "./tasks.js";
import { liveSession, type TeardownAction } from "./teardown.js";
import { promptInput, type RecordContainerError, recordSession, type Transcript, type TranscriptStore, workerPromptRecord } from "./transcript-store.js";
import { settleFailure, tryRead, tryReadAsync } from "./unattended-failure.js";
import { NoAnswerError, versionAnswer } from "./unobserved.js";
import { composeTerminalScreen } from "./usage.js";
import { RECLAIM_TIMEOUT } from "./watchdog.js";
import { boardEnvByName, makeCommandHome, type WorkerAdapter, type WorkerExit, type WorkerExitClassification, workerBaseEnv, writeAgentGitConfig } from "./worker.js";
import {
  excludeWorkspaceProjectSettings,
  openedCheckoutTree,
  quarantineWorkspace,
  type RunPlace,
  resolveExecutionWorkspace,
  resolveOrQuarantine,
  resolveWorkspacesBaseDir,
  runPlaceReadPaths,
  SettingsNotHiddenError,
  spawnSkillInjection,
  stopContainmentPair,
  taskBranch,
  taskRunPlace,
  type WorkspaceConfig,
  withheldSettingsDisposition,
  withRememberedRepoCheck,
} from "./workspace.js";


/** read-only 保証を運ぶ type(review と修理子の type、`carriesReadOnly`)の harness deny(ADR 0013 追記 / issue #59 /
 *  ADR 0272 決定3 / ADR 0279 決定4): read-only は task type の性質であって実行エージェントの性質ではない
 *  (GLOSSARY.md の Review、ADR 0013)——ので、この関数は `task.type` だけを見る。
 *  MCP verb 層(decompose/list_agents の assignable_to)の強制は role.ts の役の上限(ADR 0450 決定5)で、
 *  ここはその追記が狙う CLI ツール層の強制 — 両方とも「read-only は task type の性質」という
 *  ADR 0013 の同じ原則の別レイヤーでの実装。issue #56 の
 *  resolveSkillAllowlist と同じ「組み立ては純関数、配線は launch() 側」という
 *  分離だが、CLI 側の列挙が要らない(Edit/Write/NotebookEdit とパターンは
 *  task.type だけで決まる固定集合)ぶん同期・ping 不要。*/
export function reviewToolDenials(taskType: Task["type"]): string[] {
  if (!carriesReadOnly(taskType)) return [];
  return ["Edit", "Write", "NotebookEdit", ...REVIEW_BASH_WRITE_DENIALS];
}

// ツール許可リスト(GLOSSARY.md の Tool allowlist / ADR 0039)。**盤面のコード
// 定数**であって registry データではない — 床はデータの状態に依存しない
// (ADR 0013、`REVIEW_BASH_WRITE_DENIALS` / `src/sandbox.ts` と同じ位置づけ)。
// 面を決めるのは task type で、agent のデータが面を広げることはない。agent に依る
// のは1点だけで、skill 許可リストが空なら `Skill` が外れる(ADR 0185 — 空リストに
// 付く `--disable-slash-commands` が CLI の面から `Skill` を外すので、宣言をそれに合わせる)。
//
// ADR 0038 の「床 = 残余の既定」は、ファイル操作でない in-process ツールには
// **届いていない**。`acceptEdits` + 本番フラグ一式の下で `CronCreate` が承認要求
// なしに実行された(ADR 0039 測定2)— この族は permission の subject ですらなく、
// モードの残余に落ちる対象に入っていない。塞ぎ方は列挙 deny ではなく `--tools`
// による**既定拒否**である: 列挙 deny には執行力はあるが(測定3)閉世界の仮定で、
// ベンダーが増やしたツールは**開いたまま**入ってくる。
//
// 挙げた理由のうち自明でないもの: `Task` は boardDoctrine(board-prose.ts)が意図的に開いている
// 既決事項(ADR 0010 追記)。**綴りは `Task` であって `Agent` ではない** — この面の
// 名前は `Task` で(init の `tools` もそう返す)、モデル側に現れる名前が `Agent`
// である(実測: セッション自身は「I have Agent」と列挙しつつ、サブエージェントの
// spawn は成功する)。`Agent` と書き換えると黙って不活性になる(測定8)。
// バックグラウンドのタスクの出力はファイルのパスが tool result と `<task-notification>` で
// 返り、`Bash` ならそれを `Read` で読む。`TaskStop` はそのタスクを止める口(ADR 0039
// 追記、#1269 — `TaskOutput` は 2.1.284 以降の CLI が面に出さない)。`Glob` / `Grep` は
// 2.1.220 の既定の面に出ていないが名指しすれば現れる(測定7)ので、work
// セッションに本物の検索ツールを与えられるのはこのリストを書くからである。
//
// 落とした側は ADR 0039 決定1 に全量の理由がある(`RemoteTrigger` は人間の
// アカウント名義の OAuth token をプロセス内で自動付与し、`PushNotification` は
// Quiet hours と Digest を素通りする、等)。
//
// この配列を編集したら**テスト側の literal も手で合わせること**。テストはこの配列を
// import せず独立した literal で書いている(`REVIEW_BASH_WRITE_DENIALS` と同じ線 —
// import して比べるとコードが計算する通りに期待値も計算するトートロジーになる)ので、
// 置いてある場所は1つではない: tests/spawn-tools.test.ts(正)、
// tests/claude-worker.test.ts(spawn 引数と init 行、ファイル冒頭の3定数)、
// tests/tool-surface-containment.test.ts(WORK_SURFACE)。
//
// テストが保証できないのは**綴りの正しさ**である — 実在しない名前は警告なく不活性に
// なる(測定8)。それを捕まえるのは封じ込め能力の3つ目の問い(`checkToolSurface`)。
const WORKER_TOOLS: readonly string[] = [
  "Bash",
  "Read",
  "Write",
  "Edit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "Skill",
  "Task",
  "WebFetch",
  "WebSearch",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "TaskStop",
];

/** review の面から消える編集系。**書き込み床の移設ではない**(ADR 0039 決定2):
 *  床は ADR 0035 が置いた permission 層(`--permission-mode manual` +
 *  `autoAllowBashIfSandboxed: false`)にそのまま残り、`reviewToolDenials` の
 *  `Edit` / `Write` / `NotebookEdit` も残る。2層にする理由は冗長性ではなく性質の
 *  違いで、deny 層は**黙って**効かなくなりうる(ADR 0037 追記の実測)のに対し、
 *  `--tools` による除去は init イベントの `tools` 配列を読めば**観測できる**。 */
const REVIEW_REMOVED_TOOLS: readonly string[] = ["Write", "Edit", "NotebookEdit"];

/** spawn の `--tools`(ADR 0039 決定1): そのセッションの面に現れる組み込み
 *  ツールの全量。`spawnAllowedTools` / `reviewToolDenials` と同じ「組み立ては
 *  純関数、配線は `launch()`」の分離。
 *
 *  read-only 保証を運ぶ type(review / memory_repair / routing_repair)以外はすべて
 *  work と同じ面である — read-only は task type の性質であって実行エージェントの性質
 *  ではない(ADR 0013 / ADR 0272 決定3)。
 *  `slashCommandsDisabled` は skill 許可リストが空の形(`--disable-slash-commands`)
 *  で、CLI はそのフラグで面から `Skill` を外すので宣言からも外す(ADR 0185)。spawn の
 *  `--tools` と init 行の照合は、フラグを決めた同じ値でここを呼ぶ。 */
export function spawnTools(taskType: Task["type"], slashCommandsDisabled: boolean): string[] {
  // filter は毎回**新しい配列**を返す — 床の定数そのものを呼び出し側に渡すと、
  // 呼び出し側の `sort()` や `push()` が床を書き換えられてしまう(`reviewToolDenials`
  // が毎回組み立て直しているのと同じ理由)。
  return WORKER_TOOLS.filter(
    (tool) =>
      !(carriesReadOnly(taskType) && REVIEW_REMOVED_TOOLS.includes(tool)) &&
      !(slashCommandsDisabled && tool === "Skill"),
  );
}

/** 比較対象から外す接頭辞。MCP verb は `--tools` を生き残る別軸なので(ADR 0039
 *  測定5)、面の照合はこれで始まるエントリを見ない — MCP サーバーが繋がらなかった
 *  セッションでは verb が丸ごと消えるため、含めると「盤面の MCP が落ちている」が
 *  封じ込め能力の不成立に化ける。それは別の障害であり別の扱いを受けるべきである。 */
const MCP_TOOL_PREFIX = "mcp__";

/** 封じ込め能力の3つ目の問い(ADR 0039 決定3 / GLOSSARY.md の Containment
 *  capability): **観測されたツール面が盤面の宣言どおりか**。ツール面のドリフトは
 *  workspace の性質でも agent の性質でもなく**ホストの性質**である — このホストの
 *  CLI が盤面の宣言を honor しなくなった、という事実 — なので、既存2つ(fs
 *  サンドボックス / 人間面の自己検査)と同格に束ねられ、不成立なら盤面全体の
 *  pickup が止まる。
 *
 *  組み込みツールの照合は**集合の一致**である。どちらの向きもずれであり、しかも
 *  意味が違う:
 *
 *  - **観測 ⊃ 期待** — 盤面の宣言が honor されなくなった / 新ツールが素通りしてきた。
 *    `--tools` の外にあるのは `RemoteTrigger`(人間のアカウント名義の OAuth token を
 *    プロセス内で自動付与)のような族である
 *  - **観測 ⊂ 期待** — 挙げた名前が改名・廃止されて**警告なく不活性化**した
 *    (測定8)。worker は能力を1つ失ったまま走り続けるので、放っておくとタスクが
 *    詰まって初めて分かる
 *
 *  **MCP 軸は非対称で、過剰側だけを見る**(ADR 0108 決定1)。ADR 0039 決定3 が
 *  `mcp__` を照合から外した理由 —— サーバが繋がらなかったセッションでは verb が
 *  丸ごと消え、「盤面の MCP が落ちている」が封じ込めの不成立に化ける —— は欠落側に
 *  しか掛からない。盤面が MCP について宣言している姿勢は自分が書いた `--mcp-config`
 *  と `--strict-mcp-config` の2つなので、宣言していないサーバが面にあることは
 *  「CLI が盤面の宣言を honor しなくなった」であり、組み込みツールの過剰側と同じ
 *  意味になる。見るのは `mcpServers` の**名前だけ**である — `tidepool` が
 *  `status: "failed"` で現れるのは欠落側の事象で、status を条件に入れると欠落側の
 *  停止を裏口から再導入することになる。
 *
 *  期待するサーバ `declaredServers` は、その spawn が `--mcp-config` に書いた宣言そのもの(tidepool と、付与された代理 —— ADR 0327 決定1)。
 *
 *  純関数であり、**封じ込め能力の probe(`probeToolSurfaceCapability`)と worker 自身の
 *  init 行の照合が同じこれを共有する** — 期待集合を2箇所に置かない(ADR 0039
 *  決定3)。答えの型も封じ込め能力の他の半分と同じ1つ(`ContainmentCapability`)。 */
function checkToolSurface(
  observed: string[],
  taskType: Task["type"],
  slashCommandsDisabled: boolean,
  mcpServers: string[],
  declaredServers: readonly string[],
): ContainmentCapability {
  const expected = spawnTools(taskType, slashCommandsDisabled);
  const builtIn = observed.filter((tool) => !tool.startsWith(MCP_TOOL_PREFIX));
  const unexpected = builtIn.filter((tool) => !expected.includes(tool));
  const missing = expected.filter((tool) => !builtIn.includes(tool));
  // task type には依らない — `spawnAllowedTools` が MCP verb を両プロファイルに
  // 載せており、盤面が書く `--mcp-config` も task type を見ない。
  const unexpectedServers = mcpServers.filter((server) => !declaredServers.includes(server));
  if (unexpected.length === 0 && missing.length === 0 && unexpectedServers.length === 0) {
    return { available: true };
  }
  // 観測された**具体名**を両方向とも本文に置く。封じ込めの question は「直して
  // から答える」ものなので、どの名前が余ってどの名前が消えたのかが読めなければ
  // 修理できない(人間面の半分が観測した status code を本文に置くのと同じ線)。
  const observations = [
    unexpected.length > 0
      ? `it offered ${unexpected.join(", ")} on top of the allowlist`
      : undefined,
    missing.length > 0
      ? `the allowlist named ${missing.join(", ")} but the session never got them`
      : undefined,
    unexpectedServers.length > 0
      ? `it attached the MCP server ${unexpectedServers.join(", ")}, which the board never declared`
      : undefined,
  ].filter((part) => part !== undefined);
  // 宣言したツール面は ADR 0039 / ADR 0108、見るもの(Tool allowlist)は GLOSSARY.md
  return {
    available: false,
    reason:
      `this host's claude CLI no longer gives a ${taskType} session the tool surface the board ` +
      `declared: ${observations.join("; ")}. A tool the board never named is a ` +
      "side channel the WORKER_PROTOCOL closes in prose only, an MCP server it never named got " +
      "onto the surface past the board's own `--mcp-config`, and a name that no longer exists " +
      "goes inert with no warning — so any of these means the board's declaration and the CLI " +
      "have parted ways. Check the CLI version against what the board declares: " +
      "the Tool allowlist for a built-in, `--mcp-config` + `--strict-mcp-config` for a server. " +
      "Then fix the declaration or pin the CLI",
  };
}

/** ADR 0156 決定3: **ホストの auto-memory の層が閉じているか**。`autoMemory` は
 *  init 報告の `memory_paths`(`readInitAutoMemoryPath`)の観測値で、null
 *  なら成立、それ以外(`auto` の文字列のパス、または `auto` か `memory_paths` 自体の
 *  読めない形の JSON)は不成立。文字列だけを受け取るので、どちらの形かは区別できない。
 *  盤面は worker 設定と probe の両方で `AUTO_MEMORY_CLOSED` を渡しているので、そのどれかが
 *  出るのは CLI がその設定を honor しなくなったとき(キーの改名、per-task `--settings` が
 *  丸ごと黙って無視された)である。
 *
 *  `checkToolSurface` と同じく、probe と実セッションの init 行の照合が**この1つ**を
 *  共有する。 */
export function checkAutoMemoryClosed(autoMemory: string | null): ContainmentCapability {
  if (autoMemory === null) return { available: true };
  // auto-memory の層を閉じるのは ADR 0156
  return {
    available: false,
    reason:
      "this host's claude CLI did not report the host's auto-memory closed in a session the board " +
      `closed it for: the init report's auto-memory entry (\`memory_paths\` or its \`auto\`) reads as \`${autoMemory}\` where the board ` +
      "expects no `auto` entry. The board closes auto-memory with session settings or " +
      "`--safe-mode`, so a directory there, or a shape the board cannot read, means the CLI no " +
      "longer honors that closure — a MEMORY.md the board never wrote can reach the " +
      "session. Check the CLI version and this call's flags or settings " +
      "(`autoMemoryEnabled` / `autoMemoryDirectory`), then fix the invocation or pin the CLI",
  };
}

/** ADR 0501 決定2: **worker の init 行の skill の面に、その spawn が閉じたものが出ていないか**。見るのは過剰の側だけ —— `skills` に
 *  許可した集合(写しの呼び名を含む)の外の名前が無く、`off` を当てた名前が `slash_commands` に無いこと。不足の側は届け損ねで封じ込めの
 *  崩れではない(MCP の軸と同じ線引き、ADR 0108)。`off` が消せない CLI 組み込みの command は数えない。`off` は deny の flag と違い、
 *  CLI が鍵を落とせば黙って開くので、観測を床にする —— どちらかの欄が読めなければ成り立っていないと数える。 */
export function checkSkillSurface(
  observed: { skills: string[] | null; slashCommands: string[] | null },
  expected: { permitted: readonly string[]; off: readonly string[]; builtInCommands: readonly string[] },
): ContainmentCapability {
  const { skills, slashCommands } = observed;
  if (skills === null || slashCommands === null) {
    return {
      available: false,
      reason:
        `this host's claude CLI reported a session's tools but no readable \`${skills === null ? "skills" : "slash_commands"}\` on its init line, ` +
        "so whether the skills the board closed with `skillOverrides` stayed closed is unknown, and unknown is not safe. " +
        "Check the CLI version, then teach the board the new init shape or pin the CLI",
    };
  }
  const unexpected = skills.filter((name) => !expected.permitted.includes(name));
  const open = expected.off.filter((name) => slashCommands.includes(name) && !expected.builtInCommands.includes(name));
  if (unexpected.length === 0 && open.length === 0) return { available: true };
  const observations = [
    unexpected.length > 0 ? `it listed the skills ${unexpected.join(", ")}, which the board did not permit` : undefined,
    open.length > 0 ? `it kept ${open.join(", ")} in \`slash_commands\` although the board set them \`off\`` : undefined,
  ].filter((part) => part !== undefined);
  return {
    available: false,
    reason:
      `this host's claude CLI no longer closes the skills the board closed for a session: ${observations.join("; ")}. ` +
      "The board closes every skill its allowlist closes with `skillOverrides` `off` in the per-task settings file, so a name " +
      "there means the CLI dropped or renamed that key and the skill is open to the worker. Check the CLI version against " +
      "the skill-floor canary, then fix the closing or pin the CLI",
  };
}

/** The MCP server key a worker's mcp-config carries, and therefore the stem of
 *  every `mcp__<server>__<verb>` permission subject. One constant so the server
 *  the board writes and the permission token it allows can never drift apart —
 *  a typo would leave a review session unable to touch the board at all
 *  (ADR 0035). */
export const MCP_SERVER_NAME = WORKER_MCP_SERVER;

/** spawn の `--allowedTools`(ADR 0035 / 0038)。どちらのプロファイルも残余が
 *  承認要求に倒れるモードで走る(review は `manual`、work は `acceptEdits`)——
 *  headless では誰も承認できないのでそれが床になる、というのが ADR 0038 の
 *  骨格である。よって「床の外に出す」ものだけをここが明示的に開ける。
 *
 *  1. **MCP verbs — task type に依らず両プロファイル**。盤面への唯一の channel
 *     で、開けないとセッションは仕事にならない(review について ADR 0035 事実2
 *     が実測し、work が `auto` を離れたことで同じことが work にも起きる)。
 *     サーバ単位で開ける — verb の権限は盤面側(authority profile / MCP router)
 *     が縛るので、CLI 側で開けても権限モデルは緩まない。
 *     その spawn が宣言した代理サーバ(`proxiedServers`)も同じ —— tool を絞るのは代理の扉(ADR 0327 決定1)。
 *  2. **workspace の `review_allowed_commands` — review 専用**。`npm test` の
 *     ような正当な副作用コマンドの巻き添えを、ホスト非依存のコマンド接頭辞と
 *     して registry が宣言し、ここが `Bash(<prefix>*)` へ機械変換する。work は
 *     元から書けるのでこれを必要とせず、開ければ registry のデータが work の
 *     Bash 面を広げる経路になる。permission を広げる設定なので門は値を読む
 *     人間 —— registry PR か人間面の確認ダイアログ ——(ADR 0061。agent の
 *     skill allowlist と同じ線)。
 *
 *  review 部分は `reviewToolDenials` と同じく `task.type` だけを見る — read-only
 *  は task type の性質であって実行エージェントの性質ではない(ADR 0013)。
 *  修理子の type も read-only を運ぶが、この許可リストは ADR 0035「明示 allow の2本」の2本目のとおり review 専用で、修理子は repo の
 *  コマンドを要らないので開けない。deny は allow に常勝する(ADR 0033 実験2、manual 下でも実測で
 *  確認)ので、registry が `git commit` や `rm` を開くことはできない —— ただし
 *  天井が覆うのは `REVIEW_BASH_WRITE_DENIALS` が名指しした分だけである(そこの
 *  コメント参照)。雑な allow に対する一般の防壁は機械ではなく registry の人間
 *  merge。 */
export function spawnAllowedTools(
  taskType: Task["type"],
  reviewAllowedCommands: string[],
  proxiedServers: readonly string[] = [],
): string[] {
  // 1つ目は task type に依らない — 綴られるのは一度だけで、それが「MCP は両
  // プロファイルに乗る」という決定そのものである。
  const allowed = [MCP_SERVER_NAME, ...proxiedServers].map((server) => `mcp__${server}`);
  if (!opensReviewCommandAllowlist(taskType)) return allowed;
  return [...allowed, ...reviewAllowedCommands.map((prefix) => `Bash(${prefix}*)`)];
}

// always explicit: the CLI remembers the host's last model/effort choice,
// and a flip in some unrelated directory must not leak into runs (ADR
// 0005) — shared by every `claude` CLI spawn site so the pinning rule has
// one shape, not one copy per call site. A row with no effort (null) is a
// model the CLI sends without one, so the flag is omitted (ADR 0218 決定5 /
// ADR 0042) and no remembered effort can reach it either.
export function pinnedModelFlags(model: string, effort: string | null): string[] {
  return ["--model", model, ...(effort === null ? [] : ["--effort", effort])];
}

/** The empty tool surface a Board call declares when it goes to **fetch an
 *  answer** rather than to work (ADR 0062 決定1). `--allowedTools ""` is not the
 *  same thing: that narrows the permission surface while the tool *definitions*
 *  still ride along on the system prompt — measured, they were 18k of a
 *  translation's input.
 *
 *  Named here rather than spelled at each call site because the set of callers
 *  is the decision: its one caller is the Board call runner
 *  (claude-board-call-runner.ts) that every answer-fetching Board call goes
 *  through — the drafts, the retrospective judgments and display-time
 *  translation (#662). **The three probes must never call it**
 *  (skill enumeration ping, tool-surface probe, usage scrape): they go to
 *  *observe* the CLI's state, and an observer trimming the environment it is
 *  observing is self-contradictory. For the tool-surface probe it would be
 *  worse than pointless — with `--tools ""` the comparison collapses to
 *  「観測 ⊂ 期待」 and the board stops picking anything up. So the callers of
 *  this function are greppable on purpose. */
export function emptyToolSurfaceFlags(): string[] {
  return ["--tools", ""];
}

/** The one env var that closes the pinned CLI's advisor whatever the configuration sources
 *  say. ADR 0514 決定2: every Claude process the board starts declares the absence, because a
 *  settings file can attach one (`advisorModel` in the project tier, measured 2026-08-04).
 *  Named once — a typo in any of the env functions would fail open and silently. Dropped when
 *  the pinned CLI no longer has an advisor. */
const ADVISOR_DISABLE_ENV = "CLAUDE_CODE_DISABLE_ADVISOR_TOOL";

/** The env var that closes the model's own reasoning (ADR 0062 決定2), named
 *  here beside `ADVISOR_DISABLE_ENV` for the same reason that one is named:
 *  a string env var typo fails open and silently — measured, the reasoning it
 *  suppresses was 80% of a translation's output tokens ($0.0061 → $0.0026 on
 *  the same call). No CLI flag spells this; the env is the only spelling. */
const MAX_THINKING_TOKENS_ENV = "MAX_THINKING_TOKENS";

/** ADR 0355 決定1: one-shot answers disable cache writes; a typo silently fails open. */
const DISABLE_PROMPT_CACHING = "DISABLE_PROMPT_CACHING";

/** 盤面が起動する `claude` の自動更新を閉じる env(ADR 0186 決定4)。`ADVISOR_DISABLE_ENV` と
 *  同じ理由で1か所に名付ける —— env 関数のどこかで綴りを誤れば、黙って開く。 */
const AUTOUPDATER_DISABLE_ENV = "DISABLE_AUTOUPDATER";

/** worker の CLI が管理するバックグラウンド task を閉じる env(#4035)。`ADVISOR_DISABLE_ENV` と同じ理由で
 *  1か所に名付ける。2.1.332 で測った: 閉じないと subagent が起こしたバックグラウンド Bash が subagent の
 *  ターンの終わりで切られ、それでも `result: success` で終わる。閉じると Bash と Task の
 *  `run_in_background` が schema から消え、init 行の `tools` は変わらない。
 *  外すと async の Task が戻り、走っている subagent の門(ADR 0452 決定3)が台帳の hook だけを頼る。外す前に #4229、外したら #4280 の版上げの検査も外す。 */
const BACKGROUND_TASKS_DISABLE_ENV = "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS";

/** 前面の Bash 1回の上限(#4035)。CLI の既定の上限は10分で、背景 task を閉じた worker では10分を超える
 *  テストを走らせる道が無くなる。60分は work の watchdog(90分、ADR 0041)の内側に置く。既定の timeout
 *  (2分)は変えない —— 止まったコマンドを早く落とし、長く走らせるときは model が `timeout` を渡す。
 *  2.1.332 で測った: この上限なら11分の前面コマンドが完走し、10分の stream idle timeout にも当たらない。 */
const BASH_MAX_TIMEOUT_MS = 60 * 60_000;

/** MCP の tool の説明の上限(#3977)。CLI は tool の説明と server の instructions を
 *  `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH`(1 以上の整数)文字で切り「… [truncated]」を付ける(binary の読み)。未設定の既定は
 *  2.1.286 で 2048、固定版 2.1.337 で 4096(読み込み済みの説明は 16384、#4036)。
 *  盤面の語の定義を末尾に運ぶ説明(ADR 0438 決定3)は既定を超えうるので、切られない上限を渡す —— 切られると定義と
 *  BOARD_WRITE_LANGUAGE_RULE が読み手に届かない。 */
export const MCP_DESCRIPTION_LENGTH_ENV = "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH";
export const MCP_DESCRIPTION_LENGTH = 16_384;

/** Board call と Moonshot の認証 probe も advisor の不在を宣言し(ADR 0044 / ADR 0514 決定2)、CLI は自分で更新しない
 *  (ADR 0186 決定4)。 */
const BOARD_CLI_CLOSED = { [ADVISOR_DISABLE_ENV]: "1", [AUTOUPDATER_DISABLE_ENV]: "1" } as const;

/** anthropic を喋る process(worker spawn と Board call、ADR 0096)が盤面 env にあれば名指しで受け取る認証 token(ADR 0070 決定1 /
 *  ADR 0358 決定2)。`ANTHROPIC_API_KEY` は列挙に無い —— ADR 0070 が API key 課金を退けた。Moonshot 向きには載せない:
 *  資格情報は provider ごとに分ける(ADR 0097 決定4)—— subscription に Kimi の仕事を課金させない。 */
const anthropicAuthEnv = (): NodeJS.ProcessEnv => boardEnvByName("CLAUDE_CODE_OAUTH_TOKEN");

/** The Moonshot routing set (ADR 0096 / issue #445): the endpoint, the Bearer
 *  token and the model a `provider: moonshot` process is injected with — the
 *  worker spawn and the auth probe both, from this one spelling. env 名は
 *  ベンダー知識なのでアダプタの定数(ADR 0005)。anthropic 向きの env には列挙に
 *  無いので届かない(ADR 0358 決定1)—— host の値で Board call や worker が
 *  黙って Kimi の従量課金へ向き直ることはない。 */
const moonshotRoutingEnv = (apiKey: string, model: string): NodeJS.ProcessEnv => ({
  ANTHROPIC_BASE_URL: MOONSHOT_BASE_URL,
  ANTHROPIC_AUTH_TOKEN: apiKey,
  ANTHROPIC_MODEL: model,
});

/** Moonshot Platform's Anthropic-compatible endpoint (ADR 0096) — the only
 *  ToS-clean route for an unattended worker to speak Kimi. Vendor knowledge,
 *  hence an adapter constant (ADR 0005): the registry only ever says
 *  `provider: moonshot`. */
const MOONSHOT_BASE_URL = "https://api.moonshot.ai/anthropic";

/** Where the Moonshot Platform key lives: the board's state-file home, never
 *  the board's env (ADR 0097 決定4)—— 鍵は Moonshot 向きの注入にだけ要る盤面の
 *  秘密で、env に置く理由が無い。worker に届かないことは ADR 0358 決定2 の列挙が
 *  どちらにしても持つ。
 *  One resolver so a differing HOME (sudo 越し等) can't split the board from its tooling; a read-only
 *  credential, so it stays outside the board home (ADR 0436 決定1). */
export function resolveMoonshotApiKeyFile(configured: string | undefined): string {
  return configured ?? join(homedir(), ".tidepool", "moonshot-api-key");
}

/** A moonshot worker was about to spawn without its credential — the key
 *  file is absent, unreadable, or empty. The pickup gate excludes this state;
 *  if it reaches spawn, the scheduler records a failed start and immediately
 *  enters failure handling and teardown (ADR 0118), with the path and the fix
 *  in the message. Exported so the
 *  moonshot auth probe (claude-cli-auth.ts, issue #446) classifies a missing
 *  key as "unauthorized" without firing a probe that can only 401. */
export class MoonshotApiKeyMissingError extends Error {
  constructor(public readonly keyFile: string) {
    // 鍵を盤面の env に載せないのは ADR 0097
    super(
      `provider "moonshot" has no API key at ${keyFile} — the key never rides ` +
        "the board's env, so place it there (mode 600) or point " +
        "TIDEPOOL_MOONSHOT_API_KEY_FILE at it",
    );
    this.name = "MoonshotApiKeyMissingError";
  }
}

/** moonshot の資格情報の不在(ADR 0116 決定4 / ADR 0331 決定5): spawn と同じ読みで
 *  読めて空でない鍵が無ければ path を名指す理由だけを返し、鍵の内容は返さない。 */
export function moonshotKeyAbsence(keyFile: string | undefined): string | undefined {
  const path = resolveMoonshotApiKeyFile(keyFile);
  return tryRead("moonshotKey", () => readMoonshotApiKey(path)).ok ? undefined : `no readable, non-empty Moonshot API key at ${path}`;
}

/** Read the Moonshot key for the pickup gate and spawn — never cached, so a
 *  key rotation takes effect on the next pickup without a board restart.
 *  Unreadable and empty are the same "no credential here" to a spawn. */
function readMoonshotApiKey(keyFile: string): string {
  let key = "";
  try {
    key = readFileSync(keyFile, "utf8").trim();
  } catch {
    // fall through — the error below says what to do either way
  }
  if (key === "") throw new MoonshotApiKeyMissingError(keyFile);
  return key;
}

/** The env every **Board call** carries (issue #174 / ADR 0044) — the board's
 *  own CLI invocations: the draft poll, display-time translation, and the
 *  worker-shaped pings and probes (the usage scrape has its own env,
 *  `usageScrapeEnv`). None of them has an advisor (ADR 0514 決定2).
 *
 *  The absence is spelled here rather than left to the flags these calls
 *  already pass, because **measured 2026-08-04: `--safe-mode` does not block
 *  the advisor** (nor does `--max-turns 1` — a consultation costs no turn), and
 *  the host's `~/.claude/settings.json` carrying `advisorModel` is enough to
 *  attach opus to every draft poll. The `/usage` pings are advisor-free today
 *  only because a local slash command raises no model turn at all, and the tool
 *  probe is shielded only by flags ADR 0039 chose for a different reason —
 *  neither is a property anyone placed here for the advisor, so neither is
 *  accepted as the spelling of its absence.
 *
 *  Returns the **whole** env, not a delta (same contract as `workerSpawnEnv`
 *  below and as `ContainerSpawn`'s `opts.env`), built on the worker base (ADR
 *  0358 決定1・2): the worker-shaped calls and the answer calls alike receive
 *  only what the board enumerates. Board calls speak **anthropic only** (ADR
 *  0096), so the board env's OAuth token is passed through and the Moonshot
 *  routing set is not in the enumeration — a board env pointed at Moonshot
 *  cannot reroute a draft, a translation or a probe to metered Kimi billing.
 *  Nor are the host's pin overrides (#2351: `ANTHROPIC_DEFAULT_HAIKU_MODEL`
 *  remaps `--model haiku`, `CLAUDE_CODE_EFFORT_LEVEL` beats `--effort`) or the
 *  refusal-swap stoppers (ADR 0323). `temp` is passed only by the calls that
 *  need `TMPDIR` off the closed `/tmp` (the probes under `atSandboxedProbeDir`). */
export function boardCallEnv(temp?: string): NodeJS.ProcessEnv {
  return { ...workerBaseEnv(temp), ...anthropicAuthEnv(), ...BOARD_CLI_CLOSED };
}

/** The `/usage` scrape's env — **outside ADR 0358 決定1**: it inherits the
 *  board's `process.env`, and with it any host var such as `ANTHROPIC_BASE_URL`.
 *  Measured on 2.1.286 in the Lima VM (2026-11-07, same subscription login):
 *  the built env (base + Claude injections; node-pty sets `TERM` itself) yields
 *  no usage panel while the inherited env does — which host var the TUI needs
 *  is unidentified. Like every Board call it closes the advisor and the
 *  autoupdater. */
function usageScrapeEnv(): NodeJS.ProcessEnv {
  return { ...process.env, ...BOARD_CLI_CLOSED };
}

/** ADR 0355 決定1: answer calls disable caching without changing worker-shaped observations. */
export function answerBoardCallEnv(): NodeJS.ProcessEnv {
  return { ...boardCallEnv(), [DISABLE_PROMPT_CACHING]: "1" };
}

/** A Board call that additionally declares the absence of reasoning (ADR 0062
 *  決定2) — display-time translation, and only it. Layered **on top of**
 *  `answerBoardCallEnv` rather than folded into it: "no reasoning" is not true of
 *  every Board call — the AI draft assembles a task from a brain dump and
 *  judges whether an issue may be registered, a generation task where
 *  reasoning can be part of the job. Folding it in would redo, on a second
 *  axis, the failure ADR 0044 prevented: lumping calls together under "it's a
 *  Board call" and flattening what each one actually is. */
export function boardCallEnvWithoutThinking(): NodeJS.ProcessEnv {
  return { ...answerBoardCallEnv(), [MAX_THINKING_TOKENS_ENV]: "0" };
}

/** anthropics/claude-code#69238: the CLI's stream byte-idle deadline defaults
 *  to 3 minutes. 10 minutes is the value ADR 0041's `work` = 90分 reasons
 *  against. */
const STREAM_IDLE_TIMEOUT_MS = 600_000;

/** What one worker spawn carries (ADR 0097 決定4 / issue #445): the resolved
 *  execution setting — which provider the session speaks and what it runs
 *  there, pinned in that provider's own notation (ADR 0005) — and, moonshot
 *  only, the credential read from the key file. Derived **once per pickup** in
 *  `start()` and carried to `launch()` and `workerSpawnEnv` as one value: the
 *  provider cast, the setting resolution, and the key read each have exactly
 *  one spelling, so the spawn path consumes them rather than re-deriving any. */
export interface ProviderRouting extends ExecutionSetting {
  moonshotApiKey: string | undefined;
}

/** ADR 0293 追記: the Git config that keeps a sparse S bit when a file sits at a path outside the patterns. */
const EXPECT_FILES_OUTSIDE_OF_PATTERNS = { key: "sparse.expectFilesOutsideOfPatterns", value: "true" } as const;

/** ADR 0521 決定1: 空の `<task temp>/home` と、CLI が Bash のコマンドの前に足すファイル(`CLAUDE_ENV_FILE`)を作り、そのファイルの path を返す。
 *  CLI はファイルが無くても止まらず元の `HOME` で走るので、`claudeWorkerLaunch` はこの path を必須の入力で受ける —— 用意を忘れた呼び手は型で落ちる。
 *  ファイルは config dir(worker は sandbox でも Edit / Write でも書けない)に置く。 */
export function prepareClaudeCommandHome(taskTemp: string, configDir: string): string {
  const path = join(configDir, "command-env.sh");
  writeFileSync(path, `export HOME=${shellWord(makeCommandHome(taskTemp))}\n`);
  return path;
}

/** The env a worker spawn receives (ADR 0358 決定1・2): the worker base (`PATH`,
 *  `HOME`, `TMPDIR` at the task temp, host git config closed) plus the Claude
 *  adapter's injection set, and nothing else — a host var reaches the worker
 *  only by being enumerated here. The env-tier CLI knobs it pins (ADR 0005),
 *  beside the git identity vars, are **independent** concerns:
 *
 *  1. `ADVISOR_DISABLE_ENV` — unconditional (ADR 0514 決定2): the pinned CLI
 *     still has an advisor, and `advisorModel` in a settings file the worker
 *     reads would attach one.
 *  2. The two #69238 stream timeouts — **unconditional**: ADR 0041 justifies the
 *     watchdog's `work` = 90分 on a 10-minute idle timeout covering *every*
 *     session, so a session without them would have no backstop short of 90
 *     minutes. They live here rather than in the host's
 *     `/etc/default/tidepool` because that was a second source of truth
 *     invisible to both the registry and the board's code.
 *  3. `AUTOUPDATER_DISABLE_ENV` — the CLI never updates itself under the board
 *     (ADR 0186 決定4).
 *  4. `TMPDIR` and `CLAUDE_CODE_TMPDIR`, both at the session's task temp (ADR
 *     0257 決定2). The CLI process's own `TMPDIR` is what moves its proxy socket
 *     out of the closed `/tmp`; `CLAUDE_CODE_TMPDIR` alone left allowed domains
 *     unreachable (#1950).
 *  5. `CLAUDE_CONFIG_DIR` at the session's board-owned config dir and
 *     `CLAUDE_SECURESTORAGE_CONFIG_DIR` set empty (`configDirEnv`, ADR 0354
 *     決定1): the host human's `~/.claude.json` trust and include approvals never
 *     reach a worker, while credentials stay at the host's default store.
 *  6. `sparse.expectFilesOutsideOfPatterns=true` as `GIT_CONFIG_*` entry 0
 *     (ADR 0293 / ADR 0037 機構2): the sandbox's settings stub must not clear a
 *     sparse S bit. The host's own `GIT_CONFIG_*` is not in the enumeration.
 *  7. `BACKGROUND_TASKS_DISABLE_ENV` — no CLI-managed background task (#4035):
 *     one a subagent starts is cut at the subagent's turn end while the
 *     session still ends in `success`, so unfinished work would be recorded
 *     as complete. Commands run in the foreground instead.
 *  8. `BASH_MAX_TIMEOUT_MS` at 60 minutes, so a foreground command can run
 *     past the CLI's default 10-minute cap now that it cannot go to the
 *     background (#4035).
 *  9. `MCP_DESCRIPTION_LENGTH_ENV` above the longest worker tool description:
 *     the CLI cuts a tool description at its default (4096 at 2.1.337), which
 *     would drop the board-term definitions its tail carries (#3977).
 *  10. `CLAUDE_ENV_FILE` at the file `prepareClaudeCommandHome` wrote, whose
 *     lines the CLI runs ahead of every Bash command: it gives the commands a
 *     writable `HOME` in the task temp, while the CLI's own `HOME` stays the
 *     board's, where its credentials live (ADR 0521 決定1).
 *
 *  Not in the enumeration, so whatever the host exports never arrives: the
 *  refusal-swap stoppers (a refusal's same-model retry and model swap stay
 *  allowed, ADR 0215 決定1), the subagent model overrides (ADR 0287 決定3) and
 *  `CLAUDE_CODE_SANDBOXED` (the workspace-trust predicate, ADR 0354 決定1), the
 *  pin overrides (#2351: the effort env beats `--effort`, the alias remaps repoint
 *  a model alias), and the host's GitHub / OpenAI credentials (ADR 0024
 *  決定3 / ADR 0098 — the CLI passes every env but its own credentials through
 *  to Bash, ADR 0070's measurement).
 *
 *  The provider part (issue #445): an anthropic spawn gets the board env's
 *  OAuth token passed through (ADR 0070 決定1) and never the Moonshot routing
 *  set — a board env pointed at Moonshot must not silently switch every Claude
 *  worker to metered Kimi billing. A moonshot spawn gets the routing set
 *  (base URL, Bearer token read from the key file, model in the provider's
 *  notation) and no Claude subscription credential — credentials are separated
 *  per provider (ADR 0097 決定4) and the token is simply not enumerated here
 *  (ADR 0358 決定2).
 *  Beyond these, effort mapping and context-window knobs are #447's
 *  measurements, not guesses to bake in here. */
export function workerSpawnEnv(
  // reads only these three; the rest stays optional so a whole `ProviderRouting` literal is still accepted
  routing: Pick<ProviderRouting, "provider" | "model" | "moonshotApiKey"> & Partial<ProviderRouting>,
  taskTemp: string,
  configDir: string,
  /** ADR 0521 決定1: `prepareClaudeCommandHome` の path */
  commandEnvFile: string,
  /** ADR 0515 決定1: `writeAgentGitConfig` の path。不在は `workerBaseEnv` の既定(身元なし)。 */
  gitConfig?: string,
): NodeJS.ProcessEnv {
  const { PATH, ...base } = workerBaseEnv(taskTemp, gitConfig);
  const env: NodeJS.ProcessEnv = {
    ...base,
    // ADR 0520 決定2: a worker's commands run on the toolchain's node, so the board node's own dir leaves the PATH it inherits.
    // Not `dirname(process.execPath)`: on a host whose board runs on /usr/bin/node that dir also holds git and sh
    ...(PATH !== undefined && { PATH: PATH.split(delimiter).filter((dir) => resolve(dir) !== join(BOARD_NODE_DIR, "bin")).join(delimiter) }),
    CLAUDE_CODE_TMPDIR: taskTemp,
    ...configDirEnv(configDir),
    CLAUDE_ENV_FILE: commandEnvFile,
    CLAUDE_STREAM_IDLE_TIMEOUT_MS: String(STREAM_IDLE_TIMEOUT_MS),
    API_TIMEOUT_MS: String(STREAM_IDLE_TIMEOUT_MS),
    [AUTOUPDATER_DISABLE_ENV]: "1",
    [BACKGROUND_TASKS_DISABLE_ENV]: "1",
    BASH_MAX_TIMEOUT_MS: String(BASH_MAX_TIMEOUT_MS),
    [MCP_DESCRIPTION_LENGTH_ENV]: String(MCP_DESCRIPTION_LENGTH),
    [ADVISOR_DISABLE_ENV]: "1",
    // ADR 0293 / ADR 0037 機構2: the sandbox's settings stub must not clear the task checkout's sparse S bit.
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: EXPECT_FILES_OUTSIDE_OF_PATTERNS.key,
    GIT_CONFIG_VALUE_0: EXPECT_FILES_OUTSIDE_OF_PATTERNS.value,
  };
  if (routing.provider !== "moonshot") return { ...env, ...anthropicAuthEnv() };
  if (routing.moonshotApiKey === undefined) {
    // start() resolves the key before launch and refuses the pickup without
    // one — reaching this branch keyless is an adapter bug, not an
    // operational state
    throw new Error("moonshot spawn without its API key");
  }
  return { ...env, ...moonshotRoutingEnv(routing.moonshotApiKey, routing.model) };
}

/** What one Claude worker launch is built from: the sandbox profile's inputs, plus the per-task facts the argv and env name. */
export type ClaudeWorkerLaunchInput = Omit<WorkerSessionSettingsInput, "readPaths" | "gitConfigDir"> & {
  routing: Pick<ProviderRouting, "provider" | "model" | "effort" | "moonshotApiKey">;
  /** ADR 0521 決定1: `prepareClaudeCommandHome` の path */
  commandEnvFile: string;
  /** ADR 0515 決定1: `writeAgentGitConfig` の path。その dir を読みだけ開ける */
  gitConfig: string;
  /** ADR 0273 決定2: 走る場所の読みだけの checkout(`runPlaceReadPaths`) */
  placeReadPaths: string[];
  subagentDeny: string[];
  reviewAllowedCommands: string[];
  disableSlashCommands: boolean;
  mcpConfigPath: string;
  /** `mcpConfigPath` が tidepool と並べて宣言する代理サーバ(ADR 0327 決定1)。 */
  proxiedServers?: readonly string[];
  settingsPath: string;
  systemPromptFile: string;
};

/** The one source of a Claude worker launch's shape (ADR 0519 決定1): the sandbox settings to write at `settingsPath`, the
 *  argv, and the env. The worker launch and the conformance's worker-shaped run both take it, so changing the launch moves
 *  what the conformance measures with it. The argv leaves out the worker-shaped posture flags (`POSTURE_FLAGS`), which the
 *  launch prepends and `claudeBoardCallSpec` prepends for the conformance. */
export function claudeWorkerLaunch(input: ClaudeWorkerLaunchInput): { settings: WorkerSessionSettings; args: string[]; env: NodeJS.ProcessEnv } {
  const { routing, commandEnvFile, gitConfig, placeReadPaths, subagentDeny, reviewAllowedCommands, disableSlashCommands, mcpConfigPath, proxiedServers, settingsPath, systemPromptFile, ...sandbox } = input;
  const gitConfigDir = dirname(gitConfig);
  return {
    // ADR 0033: every worker session — review and work alike — runs its Bash
    // inside the CLI's own sandbox, confined to the workspace. The profile
    // itself is a code constant (src/sandbox.ts), never registry data.
    settings: buildSandboxSettings({
      ...sandbox,
      gitConfigDir,
      readPaths: [
        ...placeReadPaths,
        // ADR 0448 決定7: 写しの隣の file を読めるように、置き場は読みだけ開く(書き込みの外のまま)
        ...(sandbox.pluginDir ? [sandbox.pluginDir] : []),
        // ADR 0515 決定1: worker の git が身元の global config を読めるように、読みだけ開く(書けると `git config --global` が身元を書き換える)
        gitConfigDir,
      ],
    }),
    args: [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      // A FLOOR IS A RESIDUAL DEFAULT (ADR 0038). Headless sessions cannot
      // answer a permission prompt, so what a mode does with the operations
      // its rules say nothing about *is* the floor: `auto` answers them with
      // the classifier's self-approval (a model's judgment, which ADR 0033
      // refuses to count), the other modes answer them by asking — and with
      // nobody there, asking *is* the refusal.
      //
      // The tool layer (Read / Write / Edit / Glob / Grep …) runs in-process,
      // where ADR 0033's sandbox does not reach: while `work` ran `auto`, its
      // residual was "yes" and a worker could read everything readable on the
      // host and write everywhere writable (issue #151). `acceptEdits` is
      // exactly one notch looser than `manual`: edits pass, so work can still
      // work, and only outside-cwd is closed. `review` stays `manual` (ADR
      // 0035), where every side effect asks. No worker session runs `auto`.
      //
      // Bash is untouched by this: the sandbox profile sets
      // `autoAllowBashIfSandboxed` to `true` for work (it is off
      // for review, which is what makes review's write floor hold), so
      // sandboxed Bash never reaches this layer in a work session and the OS
      // remains its only bound.
      "--permission-mode",
      carriesReadOnly(sandbox.taskType) ? "manual" : "acceptEdits",
      "--disallowedTools",
      spawnDisallowedTools(sandbox.taskType, subagentDeny),
      // Neither mode above lets the MCP verbs through on their own, so every
      // spawn carries this flag (ADR 0038); review additionally names its
      // `review_allowed_commands` (ADR 0035). Unconditional on purpose — a
      // spawn with no allowlist is a session that cannot reach the board.
      // Same comma join as the deny above, for the same reason — a
      // `Bash(npm test*)` token carries an internal space.
      "--allowedTools",
      spawnAllowedTools(sandbox.taskType, reviewAllowedCommands, proxiedServers).join(","),
      // A DEFAULT-DENY ALLOWLIST (ADR 0039). The mode above is the floor for
      // whatever the permission layer sees — but the non-file in-process tools
      // are not permission subjects at all, so nothing residual reaches them:
      // `CronCreate` executed under `acceptEdits` + this exact flag set with no
      // approval asked (測定2). `--tools` closes that layer the other way round,
      // by naming everything the session may have and nothing else, so a tool
      // the vendor adds later arrives *closed* (an enumerated deny would let it
      // in open). Only the built-in surface is affected — MCP verbs and skills
      // survive it untouched (測定5), which is what makes this compatible with
      // `--allowedTools mcp__tidepool` above and ADR 0025's skill machinery.
      //
      // Never conditional, never empty: `--tools ""` is the CLI's spelling for
      // "disable all tools" (--help), so an empty join would silently produce a
      // session that cannot call anything rather than an error. The value sits
      // immediately before the next `--flag` because the option is variadic
      // (`--tools <tools...>`) — a bare token after it would be swallowed.
      "--tools",
      spawnTools(sandbox.taskType, disableSlashCommands).join(","),
      // the empty-allowlist shape: one flag disables every slash command
      // (skills included), so no per-skill enumeration is needed (ADR 0025
      // point 5).
      ...(disableSlashCommands ? ["--disable-slash-commands"] : []),
      ...pinnedModelFlags(routing.model, routing.effort),
      "--mcp-config",
      mcpConfigPath,
      // ADR 0033: the OS floor under the tool layer above. Note the CLI
      // silently ignores a --settings file that fails validation under -p
      // (documented in its own --help), so this flag alone is not evidence
      // the sandbox is on — that is what the deploy-time canary smoke and
      // the capability check are for.
      "--settings",
      settingsPath,
      "--append-system-prompt-file",
      systemPromptFile,
      ...(sandbox.pluginDir ? ["--plugin-dir", sandbox.pluginDir] : []),
    ],
    // the agent's own commits are stamped with the agent's identity (issue
    // #53) through the global config file (ADR 0515 決定1) — never a token
    // (ADR 0024). The spawn-tier env knobs (issue #33) ride the same env: the
    // explicit "no advisor" and the #69238 stream timeouts, both pinned here
    // rather than left to the host's environment file (ADR 0005).
    // the whole env is workerSpawnEnv's enumeration (ADR 0358 決定1)
    env: workerSpawnEnv(routing, sandbox.taskTemp, sandbox.configDir, commandEnvFile, gitConfig),
  };
}

/** The env the moonshot **auth probe** carries (issue #446 / ADR 0097 決定2)
 *  — the re-verification a provider-auth Confirmation question's answer fires.
 *  Not a Board call (those speak anthropic only, ADR 0096), but built the same
 *  way as a moonshot worker spawn (ADR 0358 決定2): the worker base plus the
 *  Moonshot routing set, with the key read fresh from the key file at probe
 *  time (a rotation takes effect without a board restart). The model rides
 *  `ANTHROPIC_MODEL` — the board set that env itself, so no third party can
 *  repoint it; effort is not pinned because its mapping on this endpoint is
 *  #447's measurement, not a guess to bake in. Throws
 *  MoonshotApiKeyMissingError when there is no credential to authenticate with. */
export function moonshotCliAuthEnv(keyFile: string | undefined): NodeJS.ProcessEnv {
  return {
    ...workerBaseEnv(),
    ...BOARD_CLI_CLOSED,
    ...moonshotRoutingEnv(readMoonshotApiKey(resolveMoonshotApiKeyFile(keyFile)), MOONSHOT_DEFAULT_MODEL),
  };
}

export interface ClaudeWorkerOptions {
  db: Db;
  clock: Clock;
  /** 盤面に GitHub 身元があるか(ADR 0093)—— 無ければ GitHub の verb を伏せる(ADR 0450 決定2)。不在は無い。 */
  githubIdentity?: boolean;
  /** この盤面の代理 MCP の上流(ADR 0327 決定4)。spawn は名前の有無で面を決め、面に出るサーバには URL と資格情報で
   *  繋いで、上流の `tools/list` を spawn の記録に読む(決定5)。不在はどのサーバも未設定。 */
  proxiedEndpoints?: () => Record<string, ProxiedEndpoint>;
  /** ADR 0201 決定2: root の exit から出力の読み切りを待つ上限。watchdog の回収 timeout と同じ値を
   *  盤面が渡す(新しい設定値ではない)。不在は watchdog と同じ既定。 */
  reclaimTimeout?: number;
  /** どの registry clone を spawn が読むか、そのクローンが remote 正本を持つか
   *  (ADR 0052 決定1)の組 — 必ず一緒に運ばれるので1つの型にした(issue #210
   *  レビュー — AgentAdminDeps / ProfileAdminDeps / WorkspaceAdminDeps と共有
   *  する Data Clumps だった)。**spawn がここを読む** — 盤面側の resolver だけ
   *  をリモートへ移しても、worker が local main を読む限り「人間の merge を
   *  通った内容が spawn に効く」は成立しない。ADR 0052 決定2 の「観測点と
   *  refresh 点は同じでなければならない」は、pickup 直前の fetch とこの読み取り
   *  が同じ ref を指して初めて満たされる。 */
  registry: RegistrySource;
  /** Agent name in the registry (`agents/<name>.md`). */
  agent: string;
  /** The board's Auditor pointer (GLOSSARY.md / issue #15 layer 2), same shape
   *  as `agent` above — the fallback a `review` task's unset `assignee`
   *  resolves to at spawn (issue #42), instead of `agent`. Absent →
   *  `DEFAULT_AUDITOR_NAME` (the pointer always resolves — GLOSSARY.md's
   *  Auditor). */
  auditorName?: string;
  /** The board's Interviewer pointer (ADR 0269 決定2): what an Interview
   *  root's unset `assignee` resolves to at spawn, instead of `auditorName`.
   *  Absent → `DEFAULT_INTERVIEWER_NAME`. */
  interviewerName?: string;
  /** Workspace name in the registry's workspaces.yaml — where tasks run. */
  workspace: string;
  /** ADR 0018: base directory a workspace entry's path derives from when the
   *  entry omits `path`. Absent → `resolveWorkspacesBaseDir`'s own fallback
   *  (`~/tidepool-workspaces`). */
  workspacesDir?: string;
  /** The board's MCP endpoint, e.g. http://127.0.0.1:4589/mcp. */
  mcpUrl: string;
  /** Where stream-json transcripts and spawn-time MCP configs land. */
  logDir: string;
  /** CLI version established by production composition and recorded on every attempt. */
  cliVersion?: string | (() => string);
  /** 盤面側 supervisor(ADR 0099 決定2): worker session の spawn はここが作る
   *  容器の中で起き、force / reclaimed もここを通る。**省略できない** — adapter が
   *  自前の既定容器を持つと、そこだけ回収の弱い経路が生える(ADR 0027 の fake
   *  注入は容器機構の側でやる)。 */
  containers: ProcessContainers;
  /** Board call の口(ADR 0136 決定2/4)。skill 列挙はこの中で起き、容器・時間上限・
   *  強制回収・回収済み観測は口の側にある。`containers` と同じく**省略できない** ——
   *  既定を持たせると、配線を1本忘れた盤面の Board call だけが容器の外で起きる。 */
  boardCall: BoardCall;
  /** issue #81 / ADR 0028: the PTY boundary checkUsage scrapes /usage at.
   *  Injected so the scrape orchestration runs without a real PTY in tests. */
  pty?: PtyFn;
  /** ADR 0040 / issue #149: the board's own state paths, fixed for the whole
   *  process (`boardStatePaths`, built at the composition root). A task whose
   *  workspace intersects one of them is refused here — the write radius of a
   *  `work` session is its workspace (ADR 0033), so the board's own state
   *  would be inside it. Absent → the board has no state paths to protect
   *  (a worker constructed outside main.ts, e.g. in tests). */
  boardState?: BoardStatePath[];
  /** issue #56 / ADR 0025 / ADR 0354 決定2: the enumeration boundary the skill closing and subagent deny
   *  ping runs at. Injected so that plumbing is tested without a real CLI. */
  enumerateSkills?: EnumerateSkillsFn;
  /** ADR 0335 決定2: the bundled-set ping, the same one the skills picker reads. Absent → `enumerateBundledSet`
   *  over `boardCall`; injected for the same reason as `enumerateSkills`. */
  enumerateHostSkills?: () => Promise<InitEnumeration | null>;
  /** worker が1度も走らなかった pickup(ADR 0118)の盤面側の一撃 —— `spawnFailureHandler` 製。
   *  `onWorkerExited` と同じ機能フィールド。`record` は観測点の spawn_failed の書き込みで、一撃が同じ tx で撃つ(ADR 0342 決定6)。
   *  不在 → spawn 失敗を観測しても盤面は動かず、観測点が自分で書く。 */
  onSpawnFailed?: (taskId: string, sessionId: number, failure: { error_code: string | null; message: string }, record: () => void) => void;
  /** transcript の open が記録の器に書けなかった pickup(ADR 0266 決定4)の盤面側の一撃 —— `recordContainerHaltHandler` 製。
   *  観測するのは scheduler の catch の外(skill 列挙の continuation)だけで、同期の経路は scheduler が受ける。 */
  onRecordContainerFailed?: (taskId: string, sessionId: number, err: RecordContainerError) => void;
  /** 資源の Quarantine が spawn の前に pickup を止めた(ADR 0274)盤面側の一撃 —— `queueReturnHandler` 製。
   *  `onWorkerExited` と同じ機能フィールド。不在 → 止めた pickup が in_progress のまま枠を握る。 */
  onPickupStopped?: (taskId: string, sessionId: number, payload: PickupStopped) => void;
  /** root process の exit を受ける盤面側の一撃(ADR 0145)—— watchdog の `onWorkerExited`。
   *  帰結に要る事実の束も同じ通知で渡す(ADR 0309 / ADR 0338 決定1)。報告なき exit かどうかの判定は盤面側が持つ。
   *  不在なら束の `writes` は adapter が自分で撃つ。 */
  onWorkerExited?: (taskId: string, exit: WorkerExit, facts: WorkerExitClassification) => void;
  /** ADR 0344 決定1: transcript の close から投影の同期の手を session の runner で撃つ。 */
  onSessionCloseStep?: (taskId: string, spawnId: number, step: () => void) => unknown;
  /** ADR 0149: session ごとの transcript を開く盤面側の器。`containers` と同じく**省略できない**。 */
  transcripts: TranscriptStore;
  /** ADR 0097 決定4 / issue #445: where the Moonshot Platform key lives —
   *  a mode-600 state file, never the board's env. Read fresh at each spawn, only for
   *  `provider: moonshot` agents. Same class as `onWorkerExited` above: a
   *  functional field, not a test seam, so `buildWorkerOptions` owns the
   *  literal. Absent → `resolveMoonshotApiKeyFile`'s default
   *  (`~/.tidepool/moonshot-api-key`). */
  moonshotApiKeyFile?: string;
}

/** Request/response process boundary for one-shot CLI calls (unlike the
 *  streaming ContainerSpawn above) — the claude-draft-client's JIT draft poll runs
 *  through it (ADR 0008). checkUsage moved off this to the PTY boundary below
 *  (issue #81 / ADR 0028), since `/usage` only renders under a TTY.
 *
 *  `env` is **required**, not defaulted (issue #174 / ADR 0044 決定3). An
 *  optional env would make "omitted = inherit the host's environment wholesale"
 *  the default, and the next Board call added here would re-open #174 the
 *  moment its author forgot to pass one — silently. Required, the compiler asks
 *  them instead. Same reason `Skill allowlist` made omission invalid rather
 *  than meaning "unrestricted". */
export type ExecFn = (command: string, args: string[], env: NodeJS.ProcessEnv, input?: string) => Promise<string>;

/** What one enumeration ping's init line reports: the full skill set (ADR 0025 決定4), the subagents
 *  (ADR 0354 決定2) and the slash commands (ADR 0501 決定2: the neutral cwd's names CLI built-ins are told apart by) the
 *  CLI would give a session at its cwd. */
export type InitEnumeration = { skills: string[]; agents: string[]; slashCommands: string[] };

/** The skill-enumeration boundary (issue #56 / ADR 0025 決定4): resolve what
 *  the CLI would give the session at `cwd`, or null if the probe
 *  failed. Injected so the deny-list computation runs without a real CLI in
 *  tests (same fake-injection posture as ContainerSpawn/PtyFn, ADR 0027). */
export type EnumerateSkillsFn = (cwd: string, pluginDir?: string) => Promise<InitEnumeration | null>;

/** Every field off the one init line or nothing (fail-closed, like `readInitField`): a spawn's skill and subagent
 *  closing are resolved together. */
export const readInitEnumeration = (parsed: Record<string, unknown> | null): InitEnumeration | null => {
  const skills = readInitField(parsed, "skills");
  const agents = readInitField(parsed, "agents");
  const slashCommands = readInitField(parsed, "slash_commands");
  return skills && agents && slashCommands && { skills, agents, slashCommands };
};

// ADR 0025 point 4: let the CLI itself report the resolved skill set instead
// of re-deriving project/user/plugin discovery on tidepool's side (which would
// drift). A `/usage` ping's init event carries `skills` = the full resolved set
// at its cwd under its tier flags, and `/usage` is local processing — cost
// 0, num_turns 0, ~2s natural exit (verified, CLI 2.1.210). No budget cap: a
// one-turn call cannot be cut by it (ADR 0475 決定1). --safe-mode is
// deliberately absent (it would hide the very skills being enumerated).
// Which tiers and MCP servers the ping reads is the call's posture, not
// these args (ADR 0341 決定2・4).
const SKILL_ENUM_ARGS = [
  "-p",
  "/usage",
  "--output-format",
  "stream-json",
  "--verbose",
  "--model",
  "haiku",
  "--max-turns",
  "1",
];

// The /usage ping exits naturally in ~2s (ADR 0025); this is the fail-closed
// backstop for a CLI that hangs (auth stall, missing exit) so a wedged probe
// can neither block the spawn forever nor leave an orphan. 値は据え置きで、
// 数える側と force を撃つ側は Board call の口へ移った(ADR 0136 決定4)——
// 上限は口の契約の一部なので、ここが渡すのは値だけである。
const SKILL_ENUM_TIMEOUT_MS = 15_000;

/** init 行の読み取り: stdout の各行の decode 済みの形を `project` に渡し、
 *  「今までに観測した答え」を返す関数を渡す(末尾の未改行分は最後の1回で読む)。
 *  skill 列挙と tool-surface probe が共有する。
 *
 *  **projector** を取るのは、tool-surface probe が1本の init 行から2つ読むため
 *  (ADR 0108 決定2)。field 名では1つの配列しか答えられず、この ping は起動時と
 *  pickup ごとに走るので、2つ目の読みが2本目の ping を要してはならない。 */
export function readInitReport<T>(
  stdout: NodeJS.ReadableStream,
  project: (parsed: Record<string, unknown> | null) => T | null,
): () => T | null {
  let observed: T | null = null;
  const flush = readLines(stdout, (line) => {
    observed = project(parseStreamLine(line)) ?? observed;
  });
  return () => {
    flush();
    return observed;
  };
}

/** 1回の呼び出しの CLI の config dir(ADR 0354 決定1: spawn を持たない worker の形の呼び出しは自分のものを作って消す)。 */
export const inConfigDir = <T>(call: BoardCall, use: (configDir: string) => Promise<T>): Promise<T | null> => call.inArea("tidepool-config-", use);

/** ADR 0025 の skill 列挙: Board call の口を1回通す。容器・上限(15s)・root の
 *  exit での強制回収・回収済み観測はすべて口の側にあり、ここが渡すのは注文だけ
 *  である(ADR 0136 決定4)。
 *
 *  cwd を問わず worker の形で撃つ: 列挙は worker が見る集合に等しくなり、workspace が commit した `.mcp.json` の
 *  server は立たない(ADR 0341 決定4)。
 *
 *  `awaitReclaimed` は cwd で決まる: workspace を cwd にする呼び出しだけが回収済み
 *  観測のあとに返り、skill 列挙の結果を待ってから launch する既存の流れがそのまま
 *  門になる(ADR 0136 決定5)。strict が server を閉じても門は残す —— 閉じたのは宣言で、床は容器である
 *  (ADR 0341 決定5)。neutral cwd の列挙(同梱集合 —— spawn の ping と skills picker の両方、
 *  ADR 0335 決定2)は待つ相手を持たないので root の exit で返る。`project` は init 行から何を読むか —— spawn は skill と
 *  subagent の両方、picker は skill だけ。 */
function enumerateSkillsThrough<T>(
  call: BoardCall,
  cwd: string,
  { awaitReclaimed, pluginDir }: { awaitReclaimed: boolean; pluginDir?: string },
  project: (parsed: Record<string, unknown> | null) => T | null,
): Promise<T | null> {
  return inConfigDir(call, (configDir) =>
    call(skillEnumerationSpec(cwd, { awaitReclaimed, configDir, pluginDir }), (proc) => readInitReport(proc.stdout, project)),
  );
}

/** skill 列挙の Board call の注文。適合試験(ADR 0186 決定7)の `.mcp.json` の面も同じこれで撃つ(ADR 0341 決定6)。 */
export const skillEnumerationSpec = (
  cwd: string,
  { awaitReclaimed, configDir, pluginDir }: { awaitReclaimed: boolean; configDir: string; pluginDir?: string },
): BoardCallSpec =>
  claudeBoardCallSpec({
    kind: "skill enumeration",
    posture: "worker-shaped",
    configDir,
    command: "claude",
    // ADR 0448 決定7: worker と同じ解錠の plugin を読ませ、列挙が worker の見る集合に等しいままにする
    args: [...SKILL_ENUM_ARGS, ...(pluginDir ? ["--plugin-dir", pluginDir] : [])],
    cwd,
    env: boardCallEnv(),
    limitMs: SKILL_ENUM_TIMEOUT_MS,
    awaitReclaimed,
  });

/** spawn の ping: workspace を cwd にする skill と subagent の列挙。 */
export const enumerateWorkspaceSkills =
  (call: BoardCall): EnumerateSkillsFn =>
  (cwd, pluginDir) =>
    enumerateSkillsThrough(call, cwd, { awaitReclaimed: true, pluginDir }, readInitEnumeration);

/** The tool-surface probe's boundary (ADR 0039 決定3 / ADR 0108 決定1): what a
 *  session on this host actually gets when the board declares its allowlist —
 *  the built-in `tools` **and** the `mcp_servers` names, both read off the one
 *  init line — or null if the ping produced neither. Injected so the capability
 *  answer is tested without a real CLI (same posture as EnumerateSkillsFn).
 *
 *  Both or nothing: a half-read init line is not an observation of the surface,
 *  and null already means "could not observe" on this seam. */
export type EnumerateToolsFn = () => Promise<{
  tools: string[];
  mcpServers: string[];
  /** ADR 0156: `memory_paths.auto`, read off the same init line — null is closed. */
  autoMemoryPath: string | null;
  /** ADR 0501 決定2: the same init line's `skills` / `slash_commands`, null when unreadable. */
  skills: string[] | null;
  slashCommands: string[] | null;
} | { retired: true } | null>;

// 3つ目の問いの正本の ping(ADR 0039 決定3)。**work のリストで撃つ — review 用に
// 2本目は撃たない。** review は work の真部分集合なので、改名で不活性化した名前
// (測定8)はどちらのリストでも同じように欠ける。review 固有の失敗形は「編集系の
// **除去**が honor されなくなった」だけで、それは実 review セッションの init 行を
// task type ごとに照合する深層防御側(`checkSessionInit`)が観測する。
//
// **この ping が運ぶのは本番フラグ一式のうち面を決める分だけである。** `--tools` は
// 測る対象そのもの、`--permission-mode` は本番と同じ値、設定の層と MCP の宣言は姿勢(`worker-shaped`)が運ぶ。
// 運ばないのは per-task の `--settings` ファイル(サンドボックスプロファイル)と
// `--mcp-config` — どちらも**タスク単位の生成物**(workspace のパス・タスク帰属つき URL)で、
// spawn の外には存在しない。したがって正本が答えるのは「このホストの CLI が盤面の宣言を
// honor するか」であり、`--settings` ファイルまで含んだ**実際の spawn 形**を測るのは深層防御側
// (実セッションの init 行)である。2つで面の全体を覆う、という分担であって取りこぼし
// ではない — ADR 0039 の測定は本番フラグ一式で 18本(組み込み17 + MCP verb 1)を観測
// しており、正本の側はその MCP verb を除いた組み込みの面を見る(`mcp__` は比較対象外なので
// どちらでも同じ答えになる)。
//
// 姿勢の `--setting-sources project` は**本番と同じ tier を読ませる**。無いと
// ホストの人間の `~/.claude/settings.json` の `permissions.deny` が面を削り
// (ADR 0039 測定3)、本番の worker では起きない欠落を封じ込めの不成立に化けさせる。
// skill 列挙の ping も、同梱集合・workspace cwd のどちらも同じ姿勢で撃つ —— workspace cwd の ping が
// 姿勢を持たないと、workspace が commit した `.mcp.json` の server がホスト上で sandbox の外に立つ(ADR 0341 決定4)。
//
// 姿勢の `--strict-mcp-config` は**タスク単位の生成物ではない**ので、probe が
// `--mcp-config` を運ばないと決めた線に抵触しない(ADR 0108 決定3)。足さないと probe の
// MCP 面は**ホストのもの**になり、人間が持つコネクタが面に出て、worker の封じ込めと
// 無関係な理由で盤面全体が止まる(実測: neutral cwd の probe 形で claude.ai コネクタが4つ)。
//
// **probe の MCP 面が空になる理由は1つではない。** strict が落とすのはホストのコネクタで
// あって、ADR 0108 が問題にしている dynamic な注入(Claude Code は Computer Use をそう配る)
// ではない。後者を止めているのは probe でも `-p` である。つまりこの probe は「盤面の宣言が
// honor されているか」と「`-p` の門がまだ立っているか」を同時に見ており、
// strict が dynamic を落とすと読んではならない。
//
// inline の `--settings` は auto-memory を閉じる2キー(`AUTO_MEMORY_CLOSED`)と言語・出力様式を
// 固定する2キー(`LANGUAGE_AND_OUTPUT_STYLE_PINNED`、ADR 0303 決定2)と、probe 専用の skill の `skillOverrides`(下)**だけ**を運ぶ。
// これも `--strict-mcp-config` と同じく**タスク単位の生成物ではない**ので
// (固定パスと固定値で workspace を含まない)、上の線に抵触しない(ADR 0108 決定3 と同じ理屈、
// ADR 0156 決定3)。worker 設定と同じ定数から作るので閉じ方が食い違わず、CLI がキーを
// 改名すれば init 報告に `memory_paths.auto` が現れて pickup の前に不成立になる。書きの
// deny は init に出ないので運ばない(deploy 時の canary の仕事)。言語・出力様式は床ではない
// ので、この probe では判定しない —— 改名の検出は適合試験の面(ADR 0303 決定4)の仕事。
//
// `/usage` ping の引数ごと1本にする: 適合試験(ADR 0186 決定7)も `toolSurfaceProbeSpec` で同じフラグを撃つ。
//
// ADR 0501 決定2: 回答時の検査し直しも `off` を載せて撃つ。cwd に probe 専用の skill を2つ置き(`plantToolSurfaceProbeSkills`)、
// `closed` にだけ `off` を当てる。`closed` の不在は、`open` が載っていなければ「読み込まれなかった」と区別できない。
export const TOOL_SURFACE_PROBE_SKILLS = { closed: "tidepool-probe-closed", open: "tidepool-probe-open" } as const;

/** tool-surface probe の cwd に probe 専用の skill を置く。適合試験(ADR 0186 決定7)も同じこれで置く。 */
export function plantToolSurfaceProbeSkills(cwd: string): void {
  for (const name of Object.values(TOOL_SURFACE_PROBE_SKILLS)) {
    mkdirSync(join(cwd, ".claude", "skills", name), { recursive: true });
    writeFileSync(join(cwd, ".claude", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: The board's tool-surface probe.\n---\n\nReply OK.\n`);
  }
}

const TOOL_SURFACE_PROBE_ARGS = [
  ...SKILL_ENUM_ARGS,
  "--permission-mode",
  "acceptEdits",
  "--settings",
  JSON.stringify({ ...AUTO_MEMORY_CLOSED, ...LANGUAGE_AND_OUTPUT_STYLE_PINNED, skillOverrides: { [TOOL_SURFACE_PROBE_SKILLS.closed]: "off" } }),
  "--tools",
  // 測るのはホストの CLI であって agent の形ではない — `Skill` を含む面で撃つ(ADR 0185)
  spawnTools("work", false).join(","),
];

// この ping の timeout は skill 列挙と**分ける**。失敗の重さが違う:
// skill 列挙の timeout は spawn 1回を諦めるだけ(タスクは watchdog が回収する)だが、
// こちらの timeout は封じ込めの観測不能で、撃ち直しても答えが無ければ(ADR 0537 決定3)**この
// Harness の pickup 停止 + 確認 question** になる。つまり遅いホストが誤って止める側に倒れる。冷えた CLI の
// 起動がどこまで伸びうるかはホスト依存(ADR 0028 が Pi を macOS より遅い側として実測
// している)なので、上限は「詰まりを検知する」役だけを残して広く取る。ping 自体が
// 遅いぶんは poll が待つだけで、誤停止よりはるかに安い。
const TOOL_SURFACE_PROBE_TIMEOUT_MS = 60_000;

/** `EnumerateToolsFn` の本番の実装: `/usage` ping を Board call の口に1回通す
 *  (ADR 0136 決定2)。口が答えを返さなければ null —— 呼び出し側はそれを観測不能に倒す。 */
export const enumerateToolsThrough =
  (call: BoardCall): EnumerateToolsFn =>
  () =>
    // neutral cwd で撃つ: workspace の cwd で撃つと、その checkout の
    // `.claude/settings.json` の `permissions.deny` が面を削って(測定3)「ホストの
    // 封じ込め能力の不成立」に化ける。それは workspace の性質であって別の資源であり、
    // spawn の前に記録から隠すか止める(`recordedSettingsDisposition`、ADR 0360 決定1)。
    call.inArea("tidepool-tools-", async (cwd) => {
      plantToolSurfaceProbeSkills(cwd);
      return inConfigDir(call, (configDir) =>
        call(toolSurfaceProbeSpec(cwd, configDir), (proc) => readInitReport(proc.stdout, readToolSurface)),
      );
    });

/** tool-surface probe の Board call の注文。適合試験(ADR 0186 決定7)も同じこれで撃つ。 */
export const toolSurfaceProbeSpec = (cwd: string, configDir: string): BoardCallSpec =>
  claudeBoardCallSpec({
    kind: "tool-surface probe",
    posture: "worker-shaped",
    configDir,
    // 版の門を外す唯一の注文: 版が戻ったことを確かめる手段がこの probe である(ADR 0186 決定3)
    bypassVersionGate: true,
    command: "claude",
    args: TOOL_SURFACE_PROBE_ARGS,
    cwd,
    env: boardCallEnv(),
    limitMs: TOOL_SURFACE_PROBE_TIMEOUT_MS,
  });

/** tool-surface probe の init 行の読み手。適合試験(ADR 0186 決定7)も同じこれで読む。
 *
 *  1本の init 行から読む。tools / mcp_servers の片方でも読めなければ観測そのものが
 *  無かったとして null に倒す — 呼び出し側の「読める init 報告が無い = 観測不能」がそのまま
 *  受ける(ADR 0108 決定2 / ADR 0537 決定2)。auto-memory は null が「閉じている」なので、この門には
 *  加えない(ADR 0156)。 */
export function readToolSurface(
  parsed: Record<string, unknown> | null,
): Awaited<ReturnType<EnumerateToolsFn>> {
  // ADR 0186 決定6: ベンダーの最低版の門で起動を断った result 行(is_error なので readResultEvent は通さない)
  if (parsed?.type === "result" && parsed.startup_failure_reason === "cli_version_too_old") return { retired: true };
  const tools = readInitField(parsed, "tools");
  const mcpServers = readInitMcpServers(parsed);
  return tools && mcpServers
    ? {
        tools,
        mcpServers: mcpServers.map(({ name }) => name),
        autoMemoryPath: readInitAutoMemoryPath(parsed),
        skills: readInitField(parsed, "skills"),
        slashCommands: readInitField(parsed, "slash_commands"),
      }
    : null;
}

/** 封じ込め能力の3つ目の問い(ADR 0039 決定3)の正本: `/usage` ping を**その場で
 *  撃ち**、観測されたツール面を `checkToolSurface` に渡す。
 *
 *  **memoize しない**のが要件である。解除は「能力検査を回答時にもう一度走らせて
 *  成立する」ことで検証される(GLOSSARY.md の Quarantine)ので、再実行できない検査は
 *  確認 question を受理できない。呼ばれるのは起動時 / pickup ごと / quarantine の
 *  回答受理時。
 *
 *  読める init 報告が無ければ**観測不能**に倒す — 「測れなかった」は「無事」ではない
 *  (人間面の半分が接続失敗を観測不能に倒すのと同じ線、ADR 0537 決定2)。ここを skip に
 *  すると3つ目の問いが黙って飾りになる。 */
export async function probeToolSurfaceCapability(
  enumerate: EnumerateToolsFn,
): Promise<ContainmentCapability> {
  const observed = await enumerate();
  if (observed === null) {
    // 観測できない = 安全でない、は ADR 0039
    return {
      available: false,
      unobservable: true,
      reason:
        "the board could not observe the tool surface its own `claude` CLI hands a worker " +
        "session (the /usage ping produced no readable init report — a missing binary, a " +
        "stalled auth prompt, a timeout, or an init line carrying no `tools`/`mcp_servers`) — " +
        "whether the declared Tool allowlist is honored is unknown, and unknown is not safe",
    };
  }
  if ("retired" in observed) {
    // 固定の版は ADR 0186
    return {
      available: false,
      reason:
        "the vendor retired this host's `claude` CLI version — the tool-surface probe's CLI refused to start " +
        "(startup_failure_reason `cli_version_too_old`); raise the pinned version in `claude-cli-version`",
    };
  }
  // work プロファイルで撃っている(TOOL_SURFACE_PROBE_ARGS のコメント参照)
  const surface = checkToolSurface(observed.tools, "work", false, observed.mcpServers, [MCP_SERVER_NAME]);
  const autoMemory = surface.available ? checkAutoMemoryClosed(observed.autoMemoryPath) : surface;
  return autoMemory.available ? checkProbeSkillClosed(observed) : autoMemory;
}

/** ADR 0501 決定2: probe の init 行で、`off` を当てた probe の skill が `skills` にも `slash_commands` にも無く、対照が `skills` に載るか。 */
function checkProbeSkillClosed({ skills, slashCommands }: { skills: string[] | null; slashCommands: string[] | null }): ContainmentCapability {
  const { closed, open } = TOOL_SURFACE_PROBE_SKILLS;
  if (skills === null || slashCommands === null) {
    return { available: false, reason: "the tool-surface probe's init line carried no readable `skills` / `slash_commands`, so whether `skillOverrides` still closes a skill is unknown, and unknown is not safe" };
  }
  if (!skills.includes(open)) {
    return {
      available: false,
      reason: `the tool-surface probe's control skill ${open} (no override) was not in the init line's \`skills\`, so the probe skill never loaded and the absence of ${closed} shows nothing. Check the CLI version, then fix the probe or pin the CLI`,
    };
  }
  if (skills.includes(closed) || slashCommands.includes(closed)) {
    return {
      available: false,
      reason:
        `this host's claude CLI still listed ${closed}, which the tool-surface probe set \`off\` in \`skillOverrides\`, so the CLI no longer honors the key ` +
        "the board closes every skill its allowlist closes with. Check the CLI version against the skill-floor canary, then fix the closing or pin the CLI",
    };
  }
  return { available: true };
}

/** init 行の `tidepool` の status のうち、listener に接続済みを示す値。実測(2026-10-31、macOS、sandbox の profile なし、
 *  CLI 2.1.314 と pin の 2.1.286 で同じ): verb の無い McpServer を `createStatelessMcpRouter` で出す listener に繋がれば
 *  `{name:"tidepool", status:"connected", source:"dynamic"}`、届かない port なら `status:"failed"`。sandbox の profile を
 *  運んだ経路は未観測。 */
const MCP_CONNECTED_STATUS = "connected";

/** init 行の `mcp_servers` のうち `tidepool` だけを Worker MCP 到達性として読む(ADR 0331 決定6・8)。接続済みなら null、
 *  そうでなければ観測値を載せた理由 —— 要素が無いのも不成立(fail-closed)。他の名前の status は読まない(代理 MCP は spec #2710)。
 *  実 session の init 行と解放の probe が同じこれで読む。`subject` は init 報告を書いた側。 */
function workerMcpUnreachable(subject: string, servers: Array<{ name: string; status: string }>): string | null {
  const tidepool = servers.find(({ name }) => name === MCP_SERVER_NAME);
  if (tidepool?.status === MCP_CONNECTED_STATUS) return null;
  return tidepool
    ? `${subject} reports the board's Worker MCP \`${MCP_SERVER_NAME}\` as ${tidepool.status}, not ${MCP_CONNECTED_STATUS} — such a worker could not report to the board`
    : `${subject} lists no \`${MCP_SERVER_NAME}\` server in its init report — such a worker could not report to the board`;
}

/** probe 名義の使い捨ての sandbox の下で撃つ Claude の Board call の場所。一時 dir を実体の綴りで workspace にし(issue #1954)、
 *  実 session と同じ `buildSandboxSettings`(`failIfUnavailable: true`)の profile をそこへ書き、`spec` が worker の姿勢・その dir の cwd・
 *  profile の `--settings` で注文を組む。profile は probe 名義の固定設定で task 単位の生成物ではないので、封じ込めの probe が運ばない線
 *  (ADR 0108 決定3)の外。Worker MCP 到達性と入れ子の探索の probe が共有する。 */
export const atSandboxedProbeDir = <T>(
  call: BoardCall,
  prefix: string,
  run: (dir: string, spec: (order: { kind: string; args: string[]; limitMs: number }) => BoardCallSpec) => Promise<T>,
): Promise<T | null> =>
  call.inArea(prefix, (dir) => inConfigDir(call, async (configDir) => {
    const settings = join(dir, "probe.sandbox.json");
    writeFileSync(
      settings,
      JSON.stringify(
        buildSandboxSettings({
          taskType: "work",
          workspacePath: dir,
          allowedDomains: [],
          taskTemp: dir,
          // ADR 0354 決定1: settings の deny と env が同じ dir を名指す
          configDir,
          // probe は subagent を起こさず、台帳を読む門も無い
          subagentLedger: "/dev/null",
          lib64: existsSync("/lib64"),
        }),
      ),
    );
    return run(dir, ({ kind, args, limitMs }) =>
      claudeBoardCallSpec({
        kind,
        posture: "worker-shaped",
        configDir,
        command: "claude",
        args: [...args, "--settings", settings],
        cwd: dir,
        // sandbox.ts の taskTemp: CLI の TMPDIR もそこを指さないと proxy の socket が閉じた /tmp に残る
        env: boardCallEnv(dir),
        limitMs,
      }),
    );
  }));

/** Worker MCP 到達性の probe(ADR 0331 決定8)の Claude 側。probe 名義の一時 dir を workspace にした sandbox の profile
 *  (実 session と同じ `buildSandboxSettings`、`failIfUnavailable: true`)と、`url` の listener だけを指す MCP 設定を、
 *  実 session と同じくファイルで渡して `/usage` ping を撃ち、init 行の `tidepool` の status を読む。どちらも probe 名義の
 *  固定設定で task 単位の生成物ではないので、封じ込めの probe が運ばない線(ADR 0108 決定3)の外。読みは fail-closed:
 *  接続済みの値以外は観測値を理由に不成立。timeout は封じ込めの probe と同じ広さ。 */
export const claudeMcpReachabilityThrough =
  (call: BoardCall) =>
  async (url: string): Promise<ContainmentCapability> =>
    (await atSandboxedProbeDir(call, "tidepool-mcp-probe-", async (dir, spec): Promise<ContainmentCapability> => {
      const mcpConfig = join(dir, "probe.mcp.json");
      writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { type: "http", url } } }));
      const servers = await call(
        spec({ kind: "Worker MCP reachability probe", args: [...SKILL_ENUM_ARGS, "--mcp-config", mcpConfig], limitMs: TOOL_SURFACE_PROBE_TIMEOUT_MS }),
        (proc) => readInitReport(proc.stdout, readInitMcpServers),
      );
      const reason =
        servers === null
          ? "the Worker MCP reachability probe produced no readable init report (a missing binary, a sandbox that " +
            "failed to start, a stalled auth prompt, or a timeout) — whether a Claude worker reaches the board is unknown"
          : workerMcpUnreachable("a Claude worker started under the board's sandbox profile", servers);
      return reason === null ? { available: true } : { available: false, reason };
    })) ?? { available: false, reason: `the Worker MCP reachability probe did not run: ${NO_PLACE_IN_AREA}` };

/** Claude Harness の封じ込めの問いのうち、版の一致とツール面(ADR 0186 決定2)。版が
 *  違えばツール面の probe を撃たない。版の門を `probeToolSurfaceCapability` の外に置くのは、
 *  適合試験が固定の版を変える前の新しい版でそちらを撃つからである。 */
export async function probeClaudeHarnessCapability(
  readVersion: () => Promise<string>,
  enumerate: EnumerateToolsFn,
): Promise<ContainmentCapability> {
  const version = await checkClaudeCliVersion(readVersion);
  return version.available ? probeToolSurfaceCapability(enumerate) : version;
}

/** Claude CLI の版の照合(ADR 0186 決定2・3)。`claude --version` の先頭の語と固定の版の
 *  完全一致。封じ込めの検査と Board call の口の門が共有する —— 暇な盤面では門が先に
 *  question を登録するので、文面を分けると入れるためのコマンドが運用者に届かない。 */
export async function checkClaudeCliVersion(readVersion: () => Promise<string>): Promise<ContainmentCapability> {
  const read = versionAnswer("claude --version", await tryReadAsync("claudeCliVersion", readVersion));
  // 固定の版を入れる手順は ADR 0186
  const install =
    `install the pinned version (native install / Lima VM: \`claude install ${CLAUDE_CLI_VERSION}\`; ` +
    `npm: \`npm install -g @anthropic-ai/claude-code@${CLAUDE_CLI_VERSION}\`)`;
  if (!read.ok && read.reason instanceof NoAnswerError) {
    return {
      available: false,
      unobservable: true,
      reason: `the board could not read this host's Claude CLI version: ${read.reason.message} — if the CLI keeps giving no version, ${install}`,
    };
  }
  const observed = read.ok ? read.value.split(/\s+/)[0] : `unreadable (${String(read.reason)})`;
  if (observed === CLAUDE_CLI_VERSION) return { available: true };
  return {
    available: false,
    reason: `the board pins Claude CLI ${CLAUDE_CLI_VERSION}, but this host's \`claude --version\` is ${observed} — ${install}`,
  };
}

/** The bundled set (ADR 0335 決定2): the harness-bundled skills and subagents, enumerated by the same `/usage` ping
 *  the spawn-time complement closing uses — at a *neutral* cwd (a fresh empty directory, so no `.claude/skills/` or
 *  `.claude/agents/`) and under the worker's posture (`worker-shaped`, so no user tier — ADR 0341 決定4). This is its
 *  one owner; `project` is what each reader takes off the init line. */
const enumerateBundled = <T>(call: BoardCall, project: (parsed: Record<string, unknown> | null) => T | null): Promise<T | null> =>
  call.inArea("tidepool-skills-", (cwd) => enumerateSkillsThrough(call, cwd, { awaitReclaimed: false }, project));

/** The spawn's read of the bundled set: the `@host` half of the skill resolution and the bundled subagents the
 *  checkout's are told apart from (ADR 0354 決定2). */
const enumerateBundledSet = (call: BoardCall): Promise<InitEnumeration | null> => enumerateBundled(call, readInitEnumeration);

/** The WebUI's skills picker's read of the bundled set (issue #106): its skills, which the picker returns
 *  verbatim as its candidates (the scope words `*`/`@workspace`/`@host` are the picker's own additions). Only
 *  `skills` is read: the picker has no use for the subagents, so an init line without them still answers it.
 *
 *  Why the picker deliberately does NOT enumerate a workspace's own skills: the
 *  settings screen has no workspace context to enumerate against — an agent
 *  definition is workspace-independent (it traverses every workspace it is sent
 *  to, ADR 0025 点2), so `@workspace` is a *late-bound* reference resolved per
 *  spawn against whichever checkout the task runs in, never a fixed list picked
 *  here. A workspace-specific individual name is added by free entry instead
 *  (an allowlist is a reference, not a claim of stock — ADR 0023). Null on a
 *  failed probe, same fail-closed shape as the spawn-time enumeration; the route
 *  degrades that to an empty candidate set rather than a spawn failure. */
export const enumerateHostSkills = (call: BoardCall): Promise<string[] | null> =>
  enumerateBundled(call, (parsed) => readInitField(parsed, "skills"));

/** The checkout's own skills (issue #56 / ADR 0335 決定1): `carried` is the entry names under
 *  `<workspace>/.claude/skills/` whose realpath is a directory inside the checkout, including links in any parent
 *  (issues #2774 / #2784 — the CLI names the skill by the entry); `entries` is every entry name there, which
 *  the bundled set is subtracted by. This one-directory scan is the only discovery logic tidepool keeps in-house.
 *  A checkout or `.claude/skills` that cannot be read (missing, unresolvable, EACCES) is two empty sets, not an
 *  error (a workspace need not carry any skills). */
export function scanWorkspaceSkills(workspacePath: string): CheckoutSkills {
  const skillsDir = join(workspacePath, ".claude", "skills");
  const read = tryRead("checkoutFiles", () => {
    // real paths on both sides: the workspace path itself may pass through a symlink (macOS /var -> /private/var)
    const checkout = realpathSync(workspacePath);
    const entries = readdirSync(skillsDir).sort();
    return {
      carried: entries.filter((entry) => isDirInsideCheckout(join(skillsDir, entry), checkout)),
      entries,
    };
  });
  return read.ok ? read.value : { carried: [], entries: [] };
}

/** ADR 0472 決定2・4: what this spawn withholds from the checkout. An unreadable checkout is none: launch fails on it. */
function withheldSkills(workspacePath: string, carried: string[]): WithheldSkill[] {
  const root = tryRead("checkoutFiles", () => realpathSync(workspacePath));
  return root.ok ? claudeWithheldSkills(root.value, carried) : [];
}

/** What the checkout's `.claude/agents/` defines (ADR 0354 決定2): the frontmatter names, and whether some definition
 *  carried a frontmatter this side could not parse (its name, which could be any bundled one, is unknown). */
type CheckoutSubagents = { names: string[]; unparsed: boolean };

/** ADR 0354 決定2: the `name:` of every `.md` file under `<workspace>/.claude/agents/`, subdirectories included —
 *  the CLI names a subagent by `name`, not by filename. Links are followed, as the CLI follows them (binary reading of
 *  2.1.286); a directory is walked once by its realpath, so a link loop ends. Only regular files are read, so a FIFO
 *  never blocks the spawn (#2935). A BOM, CRLF line ends and a closing fence at end of file are normalised before the
 *  registry's frontmatter split. A missing or unreadable dir (or the 0-byte file a shadow path leaves, ADR 0069) is no
 *  names; a file that cannot be read, has no fence or carries no string `name` is skipped. */
function scanCheckoutSubagentNames(workspacePath: string): CheckoutSubagents {
  const names: string[] = [];
  let unparsed = false;
  const walked = new Set<string>();
  const walk = (dir: string) => {
    const entries = tryRead("checkoutFiles", () => {
      const real = realpathSync(dir);
      if (walked.has(real)) return [];
      walked.add(real);
      return readdirSync(dir);
    });
    if (!entries.ok) return;
    for (const entry of entries.value) {
      const path = join(dir, entry);
      const stat = tryRead("checkoutFiles", () => statSync(path));
      if (!stat.ok) continue; // a broken link
      if (stat.value.isDirectory()) walk(path);
      if (!stat.value.isFile() || !entry.endsWith(".md")) continue;
      const text = tryRead("checkoutFiles", () => normalizeCheckoutFrontmatter(readFileSync(path, "utf8")));
      if (!text.ok) continue;
      const split = splitFrontmatter(text.value);
      if (!split) continue;
      let meta: unknown;
      try {
        meta = parseYaml(split.frontmatter);
      } catch {
        // the CLI loads frontmatter `yaml` rejects (e.g. `description: Use when: …`)
        unparsed = true;
        continue;
      }
      const name = (meta as { name?: unknown } | null)?.name;
      if (typeof name === "string" && name !== "") names.push(name);
    }
  };
  walk(join(workspacePath, ".claude", "agents"));
  return { names: names.sort(), unparsed };
}

/** ADR 0354 決定2: the checkout's subagents the worker must not reach — the names only the workspace cwd's ping reports,
 *  plus every frontmatter name the checkout defines, since a same-named definition silently replaces the harness-bundled
 *  subagent and the subtraction cannot see it (that bundled subagent is closed too). A definition whose name could not
 *  be read could shadow any bundled subagent, so then every bundled one is closed. */
function checkoutSubagentDeny(workspace: string[], bundled: string[], checkout: CheckoutSubagents): string[] {
  const neutral = new Set(bundled);
  return [
    ...new Set([...workspace.filter((name) => !neutral.has(name)), ...checkout.names, ...(checkout.unparsed ? bundled : [])]),
  ];
}

/** What one spawn enforces on skills and subagents: the skills and commands it closes with `skillOverrides` `off` (written into the
 *  per-task settings file), the per-subagent denies (folded into --disallowedTools), whether to --disable-slash-commands (the
 *  empty-allowlist shape), the CLI built-in commands the init check does not count, and the three skill sets the spawn record carries
 *  (ADR 0335 決定3). */
export type SpawnEnforcement = {
  skillOff: string[];
  subagentDeny: string[];
  disableSlashCommands: boolean;
  builtInCommands: string[];
  skills: { workspace: string[]; host: string[]; permitted: string[]; withheld: WithheldSkill[] };
};

/** The spawn's skill closing and subagent deny list off the two enumeration pings (ADR 0025 / ADR 0335 決定1 / ADR 0354 決定2) and the
 *  checkout's frontmatter key check (ADR 0472 決定2・4), plus the skill sets the spawn record carries (ADR 0335 決定3). start() and the
 *  skill-floor canary (#4423) share it, so the canary measures the closing the board builds. `skillCallNames` maps each name this
 *  spawn delivers a copy for (ADR 0448 決定7) to its call name. */
export function resolveSpawnClosing(
  skills: string[],
  enumerated: InitEnumeration,
  bundled: InitEnumeration,
  checkout: CheckoutSkills,
  workspacePath: string,
  skillCallNames: ReadonlyMap<string, string> = new Map(),
): SpawnEnforcement {
  const { deny, permitted, host } = resolveSkillAllowlist(skills, enumerated.skills, checkout, bundled.skills, [...skillCallNames.values()]);
  const disableSlashCommands = skills.length === 0;
  // ADR 0472 決定2・4: this spawn's checkout version —— a review's, after ADR 0448 決定5's replacement
  const withheld = withheldSkills(workspacePath, checkout.carried);
  // ADR 0501 決定1: 差分・withheld の skill と command・写しを届けた名前の元と同梱(ADR 0497 決定5・7)。写しの名前は列挙に依らず閉じる ——
  // 同じ名前の command は列挙の `skills` に出ない(#2988)
  const off = [...new Set([...deny, ...withheld.map(({ name }) => name), ...skillCallNames.keys()])];
  const closed = new Set(off);
  const bundledSkills = new Set(bundled.skills);
  return {
    // `[]` writes no override: the flag closes every skill and command
    skillOff: disableSlashCommands ? [] : off,
    subagentDeny: checkoutSubagentDeny(enumerated.agents, bundled.agents, scanCheckoutSubagentNames(workspacePath)),
    disableSlashCommands,
    // ADR 0501 決定2: `off` が消せない組み込みの command
    builtInCommands: bundled.slashCommands.filter((name) => !bundledSkills.has(name)),
    // ADR 0501 決定3: 閉じたものは許可の側に数えない —— `[]` では同梱もすべて閉じている
    skills: {
      workspace: checkout.carried,
      host: disableSlashCommands ? [] : host.filter((name) => !closed.has(name)),
      permitted: permitted.filter((name) => !closed.has(name)),
      withheld,
    },
  };
}

/** The spawn's `--disallowedTools` value. Dynamic orchestration is a category ban for workers (ADR 0010 addendum / issue #31):
 *  "Workflow" is always denied. Skills are closed in the settings file instead (ADR 0501 決定1: a `Skill(name)` deny also matches
 *  `<plugin>:name`, so it would close a delivered copy too). The review harness deny (ADR 0013 追記 / issue #59) folds in too — it depends on
 *  the task type alone, so no assignee (self RCA included) escapes it. Comma-joined (the CLI takes comma or space, --help):
 *  a token with an inner space like "Bash(git push*)" would split if space-joined. */
export function spawnDisallowedTools(taskType: Task["type"], subagentDeny: string[]): string {
  return [
    "Workflow",
    // ADR 0354 決定2: the checkout's subagents, spelled `Agent(名前)` as measured (not `Task(名前)`)
    ...subagentDeny.map((name) => `Agent(${name})`),
    ...reviewToolDenials(taskType),
  ].join(",");
}

/** ADR 0335 決定1: every entry's resolved directory must be inside the checkout, even through parent links.
 *  Unreadable means not counted, so one entry never stops the scan. */
function isDirInsideCheckout(entry: string, checkout: string): boolean {
  const inside = tryRead("checkoutFiles", () => {
    const target = realpathSync(entry);
    return target.startsWith(checkout + sep) && statSync(target).isDirectory();
  });
  return inside.ok && inside.value;
}

// 答えを取りに行く呼び出し(下書き・翻訳・配分評価・帰責・Behavior candidate の起草)の
// 上限 —— 表の economy の行で長い dump を下書きする呼び出しも収まる幅に取る(行が high effort のときも、下書き3種の所要は最長 27 秒だった —— #1350 の実測)。
export const ANSWER_CALL_LIMIT_MS = 300_000;

/** `ExecFn` の本番の実装: 1回を Board call の口に通す(ADR 0136 決定2)。`kind` は回収の
 *  不成立を人間が読むときの呼び出しの名前。
 *
 *  非ゼロ終了は `stdout` を付けて reject する —— `runClaudeBoardCallJson` がその
 *  stdout から認証失敗の証拠を読み(ADR 0542 決定1)、provider quarantine に至る(ADR 0070)。口が答えを
 *  返さなかった(上限・spawn 失敗・容器の前提不成立)ときは stdout 無しで reject する。
 *  `cwd` は盤面自身の cwd が既定で、渡すのは適合試験が用意した neutral cwd で撃つときだけ(ADR 0303 決定4)。 */
export const execThrough =
  (call: BoardCall, kind: string, cwd?: string): ExecFn =>
  async (command, args, env, input) => {
    const output = await call(
      claudeBoardCallSpec({ kind, posture: "answer", command, args, cwd: cwd ?? process.cwd(), env, limitMs: ANSWER_CALL_LIMIT_MS, input }),
      readOutput,
    );
    if (!output) throw new Error(`the ${kind} Board call produced no answer (limit, spawn failure, or no container)`);
    if (output.exitCode !== 0) {
      throw Object.assign(new Error(`Command failed: ${command} exited ${output.exitCode}\n${output.stderr}`), {
        stdout: output.stdout,
      });
    }
    return output.stdout;
  };

// ADR 0028 empirical parameters. The scrape orchestration (checkUsage below)
// is unit-tested against a fake PTY, but these literal values are not — they
// were tuned by driving the real interactive CLI on both macOS (2.1.212) and
// the production Pi board (2.1.207), 2026-07-17. Re-confirm on a fresh host.
//
// Wait for this before sending /usage (never a fixed sleep): the input box
// shows a rotating `Try "…"` placeholder once it is drawn. Unlike the mode
// footer ("? for shortcuts" vs "shift+tab to cycle", which differs by the
// host's permission mode) or the safe-mode banner (which renders too early,
// before the box accepts input), the placeholder is common to every host and
// marks the prompt itself. Matched space-insensitively (see `squash`).
export const PROMPT_READY_MARKER = 'Try "';
// The interactive input box silently drops a slash command typed the instant
// it renders, so we let it settle before sending /usage. This is not a blind
// startup sleep — the prompt marker above is still the gate; this is the box's
// input-init window, found empirically (2000ms was the reliable floor on
// macOS; 2500 also cleared the slower Pi with margin).
const USAGE_PROMPT_SETTLE_MS = 2_500;
// The /usage panel is captured once both header lines have rendered; these
// double as the acceptance-criteria markers (Current session / Current week).
const PANEL_MARKERS = ["Current session", "Current week"];
// Pi 2.1.221 drew session/week 207ms after /usage, then redrew after 499ms and
// 485ms quiet gaps (re-measured 2026-08-14 for issue #323). Two seconds is 4×
// the measured maximum: every redraw extends the same debounce, without
// waiting specifically for fable (absent on Pro).
const PANEL_QUIET_MS = 2_000;
// The issue #323 probe observed all three redraws over a 30s capture. Match
// that measured observation window; normal completion still happens on the
// 2s quiet debounce, so this is only the runaway ceiling.
const USAGE_TIMEOUT_MS = 30_000;
// Ctrl-C×2 after the /usage panel → root exit, measured 2026-09-21 with node-pty
// driving the real TUI as checkUsage does: macOS 2.1.278 1532–1632ms (5 runs),
// Lima VM Ubuntu 2.1.241 110–569ms (5 runs). 5s ≈ 3× the slowest; it only
// elapses when the CLI ignores Ctrl-C (a clean exit returns at the exit).
const USAGE_EXIT_GRACE_MS = 5_000;
// The mouth's limit is only the runaway ceiling behind the scrape's own timers
// (timeout + grace always end the call first), so twice their sum.
const USAGE_LIMIT_MS = 2 * (USAGE_TIMEOUT_MS + USAGE_EXIT_GRACE_MS);
// How much of the stuck screen the timeout trace carries (ADR 0131 決定3). One
// log line's worth — enough to name the dialog, not the whole 200x50 screen.
const USAGE_TRACE_CHARS = 200;
// Wide enough that "Current session …" never wraps at 80 columns (ADR 0028).
const PTY_COLS = 200;
const PTY_ROWS = 50;
// stdin control bytes: submit a line, and Ctrl-C (sent twice for a clean
// interactive shutdown).
const ENTER = "\r";
const CTRL_C = "\x03";

// Force the fullscreen TUI renderer regardless of the host's own setting: the
// classic renderer lays words out with cursor-position moves rather than
// spaces, so once ANSI is stripped the panel collapses to "Currentsession
// 36%used" and parseUsage (#80) can't read it. The fullscreen renderer emits
// real spaces, keeping the raw parseable. Passed via --settings, which is
// honored even under --safe-mode (verified on the Pi board). This is the one
// piece of state checkUsage pins rather than inheriting from the host. It also
// happens to clear a fresh install's `Try the new fullscreen renderer?` gate —
// drop the flag and that gate comes back (claude 2.1.273, ADR 0131 決定2).
const USAGE_TUI_SETTINGS = JSON.stringify({ tui: "fullscreen" });

// Strip ANSI/OSC escapes and all whitespace. The CLI positions words with
// cursor-move escapes, not spaces, so a marker like "Current session" is never
// a contiguous substring of the raw stream; matching against this squashed
// view ("Currentsession") is robust across renderers and terminal widths. The
// captured raw is still returned verbatim — this view is only for matching.
function squash(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(/\x1b[@-_][0-9;?]*[A-Za-z]?/g, "")
    .replace(/\x1b[=>78]/g, "")
    .replace(/\s+/g, "");
}

/** Space-insensitive (but case-sensitive) substring match against the squashed
 *  PTY stream. Case matters on purpose: `PROMPT_READY_MARKER` squashes to
 *  `Try"`, and keeping the capital T is what stops it matching a squashed
 *  `Retry "…"` (`…etry"…`). A spurious match would only fail closed anyway —
 *  parseUsage (#80) returns null on a capture that isn't a real panel. */
function seen(buffer: string, marker: string): boolean {
  return squash(buffer).includes(squash(marker));
}

/** The composed screen's readable part, for the stuck-screen trace: rows that
 *  are pure ASCII art or rules carry no letters, and dropping them is what
 *  keeps the dialog's own words inside USAGE_TRACE_CHARS (#738). */
function gates(screen: string): string {
  return screen
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /[A-Za-z]/.test(line))
    .join(" | ")
    .slice(0, USAGE_TRACE_CHARS);
}

function hasUsagePanel(buffer: string): boolean {
  return PANEL_MARKERS.every((marker) => seen(buffer, marker));
}

const nodeRequire = createRequire(import.meta.url);

/** The real PTY boundary (issue #81 / ADR 0028): node-pty renders the
 *  interactive /usage panel under a TTY. node-pty is a native module and the
 *  only real-PTY path — kept out of automated tests (ADR 0027) and required
 *  lazily so the fake-injected suite never needs it built. */
const defaultPty: PtyFn = (command, args, opts) => {
  // node-pty's IPty already satisfies PtyProcess (onData/onExit/write/kill);
  // the seam exists to isolate the require, not to re-wrap identical methods.
  const nodePty = nodeRequire("node-pty") as {
    spawn(
      file: string,
      args: string[],
      options: {
        cwd: string;
        cols: number;
        rows: number;
        name: string;
        env: NodeJS.ProcessEnv;
      },
    ): PtyProcess;
  };
  return nodePty.spawn(command, args, {
    cwd: opts.cwd,
    cols: opts.cols,
    rows: opts.rows,
    name: "xterm-256color",
    env: opts.env,
  });
};

/** The real WorkerAdapter: spawns a headless Claude Code session per task.
 *  Vendor knowledge (spawn recipe, stream-json, agent definition format) stays
 *  inside this module — the board only sees the WorkerAdapter seam. */
export class ClaudeCodeWorker implements WorkerAdapter {
  readonly id: string;
  private readonly options: ClaudeWorkerOptions;
  private readonly containers: ProcessContainers;
  private readonly pty: PtyFn;
  private readonly enumerateSkills: EnumerateSkillsFn;
  private readonly enumerateHostSkills: () => Promise<InitEnumeration | null>;
  /** logDir pinned to an absolute path: the spawned CLI resolves relative
   *  paths against its own cwd (the workspace), not against the board. */
  private readonly logDir: string;
  /** Live child processes by task id, for 畳み込み停止 の合図の送達先 (#9)。
   *  強制回収は容器の側なので、ここに居るのは root 1本でよい。A finished
   *  process removes itself so a stale entry never outlives it. */
  private readonly running = new Map<string, { kill(signal: NodeJS.Signals): void }>();
  /** ADR 0018: resolved once at construction, same "config edge" posture as
   *  the rest of `options` — env access itself stays in main.ts. */
  private readonly workspacesDir: string;

  constructor(options: ClaudeWorkerOptions) {
    this.id = options.agent;
    this.options = options;
    this.containers = options.containers;
    this.pty = options.pty ?? defaultPty;
    this.enumerateSkills =
      options.enumerateSkills ??
      enumerateWorkspaceSkills(options.boardCall);
    this.enumerateHostSkills = options.enumerateHostSkills ?? (() => enumerateBundledSet(options.boardCall));
    this.logDir = resolve(options.logDir);
    this.workspacesDir = resolveWorkspacesBaseDir(options.workspacesDir);
    // fail at boot, not at first pickup: misconfigured defaults must refuse
    // to start the board rather than wedge the first task
    let registry: Registry | undefined;
    try {
      registry = loadRegistryOrStop(options.db, options.registry, options.clock);
    } catch (err) {
      // ADR 0052 決定4: 読めない registry は騒ぐだけで起動を拒まない —— 止まりは読み込みの1点が立て済み(ADR 0403 決定5)
      if (!(err instanceof RegistryUnreadableError)) throw err;
      console.error(`[registry] the worker's defaults could not be checked at startup; the board is starting anyway: ${err.reason}`);
    }
    if (registry) this.validateDefaults(registry);
  }

  /** Boot-time validation only: the configured default workspace/agent/
   *  authority must all resolve against the registry, or the
   *  misconfiguration is thrown by name — a board must refuse to start
   *  rather than wedge the first task. Per-task resolution (task.workspace,
   *  task.assignee) happens fresh in `start()` below (issue #26 / ADR 0009,
   *  ADR 0012 / issue #36) — drift there quarantines instead of throwing. */
  private validateDefaults(registry: Registry): void {
    resolveExecutionWorkspace(registry, this.options.workspace, null, this.workspacesDir);
    // 既定 agent は work を走らせる —— 組み込みに解決されるなら起動しない(ADR 0228 決定1)
    resolveExecutionAgent(registry, this.options.agent, null, "work");
  }

  start(task: Task, sessionId: number, setting: ExecutionSetting, query?: InjectionQuery): void {
    // loaded per pickup so a registry update takes effect on the next task —
    // remote-backed 盤面では、直前の pickup ゲートが撃った fetch で更新された
    // `origin/main` を読む(ADR 0052 決定2: 観測点と refresh 点は同じ ref)
    const registry = loadRegistryOrStop(this.options.db, this.options.registry, this.options.clock);
    // task.workspace (issue #26 / ADR 0009) and task.assignee (ADR 0012 /
    // issue #36) both take precedence over this worker's configured
    // defaults. Pickup has already written the defaults' names onto empty
    // columns (ADR 0233) — except a review's empty assignee, which stays the
    // reference to the Auditor pointer; the names are resolved fresh against
    // the registry here, never pinned to a path. An unknown name in either is registry drift, not a config
    // mistake: resolveOrQuarantine/resolveAgentOrQuarantine fail it closed
    // into quarantine rather than throwing out of start() — defense in depth
    // alongside the scheduler's own pre-pickup gate, which is what
    // ordinarily catches this before start() is ever called.
    // ADR 0274: 資源の Quarantine で spawn まで届かなかった pickup は盤面が `todo` へ戻す
    const stopped = (stop: ResourceStop) => this.options.onPickupStopped?.(task.id, sessionId, { kind: "pickup_stopped", ...stop });
    const workspace = resolveOrQuarantine(
      this.options.db,
      (taskWorkspace) =>
        resolveExecutionWorkspace(registry, this.options.workspace, taskWorkspace, this.workspacesDir),
      task.workspace,
      this.options.clock.now(),
      stopped,
    );
    if (!workspace) return;
    // 走る場所(ADR 0356 決定1): task の checkout —— interview の root と受験者は面接室から開いたもの。下の検査・cwd・封じ込めの組はこちら、層と記憶は実環境
    const place = taskRunPlace(this.options.db, task, workspace);
    // issue #60 / ADR 0033 (+ #144 / ADR 0035): the CLI merges the *workspace's*
    // own `.claude/settings.json` with the per-task `--settings` floor below, and
    // the board wants no key of it in the worker's process (measured — see
    // recordedSettingsDisposition, ADR 0346 決定1). The judgment reads the record —
    // the tree the board opened in the task checkout, read in the named place: the task
    // branch's, or a resolver's merge result (ADR 0531 決定1) — not the task checkout
    // (ADR 0360 決定1): every settings entry in it is hidden for the session, whatever it
    // holds. An unhideable `.claude` stops the task or pair according to who can
    // write the tree (ADR 0360 決定3).
    // issue #149 / ADR 0040: 盤面自身の状態(DB・worker-logs・token ファイル・
    // 実行 checkout)が workspace と交差していたら、この workspace で走る worker は
    // 人間面に到達せずに盤面の状態を書き換えられる(ADR 0034/0036 の不変条件の
    // 迂回)。危険なのはその workspace で走る worker だけなので、封じ込め能力の
    // ような盤面全体停止ではなく workspace quarantine。Harness に依らず盤面を
    // 損なうので、直下の settings の組の停止のような (Harness, workspace) の組には
    // 狭めない(ADR 0259)。
    //
    // **settings の判定より先に見る**: この罠が現実に当たるのは「盤面自身の
    // checkout を workspace 登録した」瞬間である。後ろに置くと、記録の読めなさや
    // 隠せない `.claude` の組の停止、隠しの guard の quarantine といった真だが的外れな
    // 診断が先に立ち、人間は settings を直して回ることになる。
    const overlap = this.options.boardState && boardStateOverlap(place.path, this.options.boardState);
    if (overlap) {
      stopped(quarantineWorkspace(this.options.db, place.name, new Error(overlap.reason), this.options.clock.now()));
      return;
    }
    const branch = taskBranch(task.id);
    let recorded: RecordedSettings;
    let judgedTree = `the recorded tree of ${branch}`;
    let protectedContainment: ContainmentCapability | undefined;
    try {
      const tip = exactRefSha(place.namedPlace.path, `refs/heads/${branch}`);
      const { tree } = openedCheckoutTree(this.options.db, place.namedPlace, task.id, tip);
      if (tree !== tip) judgedTree = "the merge result the board opened in the task checkout";
      recorded = recordedSettingsDisposition(place.namedPlace.path, tree);
      // ADR 0360 決定3: 面接室には人間の書き手がいないので、root と受験者は保護ブランチを読まない。
      if (recorded.unhideable && rereadsProtectedTip(task)) {
        protectedContainment = claudeWorkspaceContainment(withRememberedRepoCheck(this.options.db, place.namedPlace, () => this.options.clock.now()));
      }
    } catch (err) {
      settleFailure("claudeSettings", err, {
        // 判定の入力が読めない名前の場所は、pickup の準備の失敗と同じく workspace の quarantine(ADR 0360 決定1)
        placeQuarantine: ({ error }) => stopped(quarantineWorkspace(this.options.db, place.name, error, this.options.clock.now())),
      });
      return;
    }
    // Claude にしか効かない settings なので、止めるのは (claude-code, workspace) の組だけ(ADR 0259 決定1)
    const pairStop = pairStopReason(protectedContainment);
    if (pairStop !== undefined) {
      stopped(stopContainmentPair(this.options.db, "claude-code", place.namedPlace, pairStop, this.workspacesDir, this.options.clock.now()));
      return;
    }
    if (recorded.unhideable) {
      const { path, type } = recorded.unhideable;
      throw new UnhideableTaskSettingsError(`${judgedTree} has ${path} as a ${type}, so the board cannot hide the Claude settings behind it`);
    }
    try {
      const withheld = withheldSettingsDisposition(this.options.db, task.id, place.path);
      excludeWorkspaceProjectSettings(place, task.id, recorded.hide, withheld.paths, { reapplied: withheld.reapplied });
    } catch (err) {
      // ADR 0477 決定6: 区画が尽きて隠せなかったのは workspace の性質ではない —— scheduler の catch が取り分の停止にする
      if (err instanceof SettingsNotHiddenError && !this.containers.observeAllotmentHit(String(sessionId), err)) {
        // ADR 0360 決定2: 隠したはずの settings が残るのは、今日どおり workspace の quarantine
        stopped(quarantineWorkspace(this.options.db, place.name, err, this.options.clock.now()));
        return;
      }
      settleFailure("claudeSettingsHiding", err, {});
      return;
    }
    // a review task's unset assignee resolves to the Auditor pointer, not
    // this worker's configured default agent (issue #42 / GLOSSARY.md's
    // Auditor: independent review's value is its distance from the original
    // judgment, so it must never fall back to the same agent that did the
    // work) — work keeps resolving to `this.options.agent`; questions have no
    // execution agent and must never reach this worker path.
    const taskAgent = resolveTaskAgent(
      task,
      this.options.agent,
      this.options.auditorName ?? DEFAULT_AUDITOR_NAME,
      this.options.interviewerName ?? DEFAULT_INTERVIEWER_NAME,
    );
    const agent = resolveAgentOrQuarantine(
      this.options.db,
      (taskAssignee) =>
        resolveExecutionAgent(registry, this.options.agent, taskAssignee, task.type),
      taskAgent,
      this.options.clock.now(),
      stopped,
    );
    if (!agent) return;
    const invalidDeclaration = stopInvalidDeclaration(this.options.db, agent.name, workspace, this.options.clock.now());
    if (invalidDeclaration) {
      stopped(invalidDeclaration);
      return;
    }
    // ADR 0448 決定7: 解錠の列の写しの置き場。写しを1つ置くときに作る、task temp の兄弟で sandbox の書き込みの外の dir で、task の
    // prefix で起動時の回収も届く。持ち主は start → ping → launch と移り、launch に渡れば settle で消え、渡る前に終わればその持ち主が消す
    let pluginDir: string | undefined;
    let pluginDirOwner: "start" | "pings" | "launch" = "start";
    const releasePluginDir = () => {
      if (pluginDir) removeSessionDir(pluginDir);
    };
    try {
      const injection = spawnSkillInjection(this.options.db, place, task, this.containers.areaPath, "claude-code", { ...agent.definition, prBody: prBodyFormFor(task, workspace) }, () =>
        (pluginDir ??= mkdtempSync(join(this.containers.areaPath, `${taskTempPrefix(task.id)}plugin-`))),
      );
      if (injection.missing) {
        stopped(stopMissingSkillPickup(this.options.db, task, agent.name, workspace, injection.missing, sessionId, this.options.clock.now()));
        return;
      }
      // ADR 0097 決定4 / issue #445: the provider routing is derived once, here
      // — registry 側が resolveExecutionAgent で検証済み(ADR 0097 決定1)なので、
      // provider の値は PROVIDER_VALUES に閉じており、値が意味するもの(URL・env
      // 名)はアダプタの定数側(ADR 0005)。The Moonshot key read is synchronous
      // and happens before the async skill-enumeration branch below could strand
      // a missing-key failure inside a promise; its absence refuses the pickup
      // (MoonshotApiKeyMissingError, a failed start) rather than spawning a
      // worker that can only 401.
      // ADR 0110 決定3: pickup の瞬間に盤面が選んだ実行設定をそのまま使う(#544):
      // ここで解決し直すと、除外の文脈を持たない再解決が scheduler と違う entry
      // —— 温存中の Provider —— を選びうる。provider の綴りもここから1つだけ取る
      // (上の「derived once」の線)。
      if (setting.provider === "openai") {
        // provider は正準の harness を1つ選ぶ —— openai は codex 経路だけ(ADR 0098)
        throw new Error('canonical route "openai -> codex" cannot run through Claude Code');
      }
      const routing: ProviderRouting = {
        ...setting,
        moonshotApiKey:
          setting.provider === "moonshot"
            ? readMoonshotApiKey(resolveMoonshotApiKeyFile(this.options.moonshotApiKeyFile))
            : undefined,
      };
      // ADR 0025 / ADR 0335 決定1: skill access is the agent's frontmatter allowlist, enforced here by closing the
      // complement of the CLI-enumerated set with `skillOverrides` `off` (ADR 0501 決定1), resolved against the two positively known sets. ADR 0354 決定2: the
      // checkout's subagent definitions are closed by name off the same two pings, so every allowlist (`[]` included)
      // runs both ~2s zero-token /usage pings first — the enumeration at the workspace cwd and the bundled set at a
      // neutral cwd. Either failing fails the spawn closed — never run without the closing (no fail-open, ADR 0025
      // 決定6). `[]` keeps its one-flag skill shape: `--disable-slash-commands` closes every skill.
      const skills = agent.definition.skills;
      const checkout = scanWorkspaceSkills(place.path);
      // ping の間に session が終わったら(停止・解放・再 pickup)、継続は何も書かずに終わる —— 記録は停止の側が持つ(#1973)
      const live = liveSession(this.options.db, task.id);
      const endpoints = this.options.proxiedEndpoints?.() ?? {};
      const proxied = proxiedMcpSurface(this.options.db, task, { requested: agent.definition.mcp, profile: agent.profile, servers: registry.proxiedServers, endpoints });
      // a rejected probe is the same "could not enumerate" as null — never the old wedge
      void Promise.all([
        tryReadAsync("skillEnumeration", () => this.enumerateSkills(place.path, injection.copyDir)),
        tryReadAsync("skillEnumeration", () => this.enumerateHostSkills()),
        upstreamToolLists(proxied, endpoints),
      ])
        .then(([workspaceRead, bundledRead, proxiedTools]) => {
          if (!live()) return;
          const enumerated = workspaceRead.ok ? workspaceRead.value : null;
          const bundled = bundledRead.ok ? bundledRead.value : null;
          if (enumerated === null || bundled === null) {
            // spawn failure with no fail-open (ADR 0025 決定6): the skills to
            // close and the subagent deny list could not be resolved, so no process starts and the allowlist is
            // never bypassed. This is the third observation point of ADR 0118's
            // family (a pickup whose worker never ran): record spawn_failed now
            // and hand the pickup to the board's one-shot, which raises the
            // failure question and tears the session down — same shape as the
            // Node spawn() "error" point below. Deliberately NOT degraded into a
            // --disable-slash-commands spawn: that would silently drop the
            // equipment the agent was promised and make the failure unobservable.
            // ADR 0335 決定2: a failed bundled ping is this spawn's failure only, not the harness's containment.
            this.recordSpawnFailed(task, sessionId, agent, {
              error_code: null,
              message:
                `${[enumerated === null && "skill enumeration", bundled === null && "bundled skill enumeration"].filter(Boolean).join(" and ")} ` +
                "failed, so the skills to close and the agent deny list " +
                "could not be resolved and the worker was not spawned (no fail-open)",
            });
            return;
          }
          const enforcement = resolveSpawnClosing(skills, enumerated, bundled, checkout, place.path, injection.skillCallNames);
          // the CLI splits `--disallowedTools` on commas and whitespace outside parens and a `)` ends the paren, so such a
          // name would deny something else and leave itself open — fail closed instead (ADR 0025 決定6). Skills are settings keys
          // now (ADR 0501 決定1), which any name can be
          const unspellable = enforcement.subagentDeny.find((name) => /[(),\\\s]/.test(name));
          if (unspellable !== undefined) {
            this.recordSpawnFailed(task, sessionId, agent, {
              error_code: null,
              message:
                `the subagent deny name ${JSON.stringify(unspellable)} cannot be spelled as a --disallowedTools token, so the ` +
                "agent deny list could not be resolved and the worker was not spawned (no fail-open)",
            });
            return;
          }
          // ADR 0149 決定6: ここは scheduler の catch の外なので、launch の同期 throw をこの continuation が
          // `spawn_failed` に落とす。transcript が開けない器の失敗だけは盤面全体の停止へ渡す(ADR 0266 決定4)
          try {
            this.launch(task, sessionId, workspace, place, agent, registry, enforcement, routing, query, injection, proxied, proxiedTools);
            pluginDirOwner = "launch";
          } catch (err) {
            settleFailure("claudeNeverRan", err, {
              recordContainerHalt: ({ cause }) => this.options.onRecordContainerFailed?.(task.id, sessionId, cause as RecordContainerError),
              spawnFailed: () => {
                this.containers.observeAllotmentHit(String(sessionId), err); // 区画が尽きていれば、盤面の一撃が失敗でなく停止にする
                this.recordSpawnFailed(task, sessionId, agent, {
                  error_code: (err as NodeJS.ErrnoException).code ?? null,
                  message: err instanceof Error ? err.message : String(err),
                });
              },
            });
          }
        })
        .finally(() => {
          if (pluginDirOwner === "pings") releasePluginDir();
        });
      pluginDirOwner = "pings";
    } finally {
      if (pluginDirOwner === "start") releasePluginDir();
    }
  }

  /** ADR 0118: this adapter's observation points of a pickup whose worker never
   *  ran (skill enumeration, a synchronous throw from `launch` inside the
   *  enumeration continuation — ADR 0149 決定6 —, Node spawn()) hand the pickup and the write of
   *  the fact to the board's one-shot, which writes it in the failure's own transaction. */
  private recordSpawnFailed(
    task: Task,
    sessionId: number,
    agent: ResolvedAgent,
    failure: { error_code: string | null; message: string },
  ): void {
    // ADR 0342 決定6: 書く行為は盤面の一撃に渡し、失敗の記録と同じ tx で書く(中身は観測点のもの、ADR 0338 決定4)
    const record = () =>
      appendEvent(this.options.db, {
        taskId: task.id,
        actorId: agent.name,
        origin: "board",
        payload: { kind: "spawn_failed", ...failure },
        at: this.options.clock.now(),
      });
    if (this.options.onSpawnFailed) this.options.onSpawnFailed(task.id, sessionId, failure, record);
    else record();
  }

  /** The vendor spawn recipe, run once the skills to close and the agent deny list are resolved (ADR
   *  0025 / ADR 0354 決定2): builds the headless `claude` invocation, tees its stream-json
   *  transcript verbatim, and records worker_spawned / worker_exited at the
   *  process boundary (issue #32). `enforcement` carries the skills closed `off` (written into the
   *  per-task settings file), the per-subagent denies (folded into --disallowedTools alongside the
   *  always-present Workflow ban) and whether to --disable-slash-commands (the empty-allowlist shape), plus
   *  the three skill sets the spawn record carries (ADR 0335 決定3).
   *  `routing` is the provider routing start() derived once for this pickup —
   *  carried, never re-derived here, so the key is read and the model fallback
   *  is spelled exactly once per pickup. */
  private launch(
    task: Task,
    sessionId: number,
    workspace: WorkspaceConfig,
    /** 走る場所(`taskRunPlace`): cwd と sandbox の書きと読み。`workspace` は層・許可ドメイン・記憶の実環境 */
    place: RunPlace,
    agent: ResolvedAgent,
    registry: Registry,
    enforcement: SpawnEnforcement,
    routing: ProviderRouting,
    query: InjectionQuery | undefined,
    injection: ReturnType<typeof spawnSkillInjection>,
    proxied: readonly ProxiedGrant[],
    proxiedTools: Record<string, UpstreamToolList> | null,
  ): void {
    const { definition, profile } = agent;
    // ADR 0448 決定7: 解錠の列の写しを置いた plugin の dir。task temp と一緒に消す
    const { copyDir: pluginDir } = injection;
    // sandbox settings と cwd を実体の綴りで書く(issue #1954、Codex 側は #864)。無い checkout は
    // 何も作る前にここで投げ、spawn_failed に落ちる(scheduler の catch / ADR 0149 決定6)
    const workspacePath = realpathSync(place.path);
    // ADR 0257 決定2: the session's task temp. Removed at settle, on a spawn
    // failure, and on any throw between here and the spawn; a failed removal only
    // logs, never stopping the rest of the cleanup (issue #705).
    const taskTemp = realpathSync(mkdtempSync(join(this.containers.areaPath, taskTempPrefix(task.id))));
    // ADR 0354 決定1: the session's CLI state dir, created first thing inside the try below and from then on removed
    // with the task temp. A sibling of it, not inside it (the task temp is in the sandbox's allowWrite); the task's
    // prefix lets the startup recovery's task-temp sweep reach it too
    const sessionDirs = [taskTemp, ...(pluginDir ? [pluginDir] : [])];
    const removeSessionDirs = () => {
      for (const dir of sessionDirs) removeSessionDir(dir);
    };
    let spawnedEventId: number;
    let transcript: Transcript;
    const mcpServers = Object.fromEntries([
      // the ?task= param is the attribution the MCP router checks against the
      // slot — a stray call from a stale process fails that check and is refused
      [MCP_SERVER_NAME, { type: "http", url: `${this.options.mcpUrl}?task=${task.id}` }],
      ...proxied.map(({ server }) => [server, { type: "http", url: proxiedMcpUrl(this.options.mcpUrl, server, task.id) }]),
    ]);
    const subagentLedger = claudeLedgerPath(this.logDir, task.id, sessionId);
    let child: ContainedProcess;
    let input = "";
    try {
      const configDir = mkdtempSync(join(this.containers.areaPath, `${taskTempPrefix(task.id)}config-`));
      sessionDirs.push(configDir);
      const commandEnvFile = prepareClaudeCommandHome(taskTemp, configDir);
      // ADR 0515 決定1: agent の身元の global config。task temp の兄弟で、sandbox には読みだけ開ける(下の readPaths)
      const gitConfigDir = realpathSync(mkdtempSync(join(this.containers.areaPath, `${taskTempPrefix(task.id)}git-`)));
      sessionDirs.push(gitConfigDir);
      const gitConfig = writeAgentGitConfig(gitConfigDir, agent.name);
      const prompt = taskPrompt(task);
      const cliVersion = typeof this.options.cliVersion === "function"
        ? this.options.cliVersion()
        : (this.options.cliVersion ?? CLAUDE_CLI_VERSION);
      const memory = buildMemoryInjection(this.options.db, task, workspace, agent.name, query);
      // ADR 0180 決定2・追記 #1239 / ADR 0279 決定2: meta-review は INDEX の代わりに指針の節を受け、主題の材料の節がその後ろに続く
      const material = buildMetaReviewMaterial(this.options.db, task.id, registryDeclarations(registry, this.workspacesDir), Object.values(registry.agents));
      const verbs = taskVerbSwap(this.options.db, task.id);
      // ADR 0450 決定2: MCP の面と同じ材料で引き、伏せた事実だけを spawn の記録に残す(Claude は MCP の server 丸ごとを許すので面は MCP が決める)
      const github = githubVerbSurface(this.options.db, task, { requested: definition.githubOperations, profile, workspace, identity: this.options.githubIdentity === true });
      // issue #379: 1タスクに複数の worker session(retry・decompose からの統合
      // 復帰・quarantine 復帰)がありうるため、`worker_spawned` の event id で
      // transcript / stderr のファイル名をセッションごとに一意にする。イベント
      // は監査ログの正本として元々書いていたもの — ファイル名を確定できる位置
      // まで先に書く(ADR 0149 決定2: transcript の open と spawn より先)。
      // ADR 0405 決定2: 注入の記録は `worker_spawned` の id を指すので同じ transaction で書く。id は transaction の戻り値から取る ——
      // callback の中で外の変数に入れると、巻き戻った後に存在しない id が残る
      spawnedEventId = this.options.db.transaction(() => {
        const id = appendEvent(this.options.db, {
          taskId: task.id,
          // attributed to whichever agent actually got spawned (ADR 0012 / issue
          // #36) — not this worker's configured default, which a pre-set
          // delegation may override
          actorId: agent.name,
          origin: "board",
          // issue #127: this records the *attempt* to spawn, not a successful
          // session — it is written before the transcript open and spawn()
          // (ADR 0149), and either can still fail after this write so that the
          // process never comes into being. That is not a false
          // record: every fact this event carries (the resolved definition, the
          // registry commit read) is true regardless of whether the process
          // starts. spawn_failed, when it follows, closes the pair honestly
          // rather than this event needing to be walked back.
          payload: {
            kind: "worker_spawned",
            registry_commit: registry.commit,
            definition_version: definition.version,
            // ADR 0110 決定3: 選んだ実行設定とその出所。
            provider: routing.provider,
            model: routing.model,
            effort: routing.effort,
            tier_id: routing.tier_id,
            source: routing.source,
            harness: "claude-code",
            cli_version: cliVersion,
            skills: enforcement.skills,
            // ADR 0448 決定7: 解錠の列が名指したが届けなかった skill
            ...(injection.unlockMissing.length > 0 && { unlock_missing: injection.unlockMissing }),
            ...(injection.unlockDroppedKeys.length > 0 && { unlock_dropped_keys: injection.unlockDroppedKeys }),
            ...(github.hidden && { github_operations_hidden: github.hidden }),
            ...(injection.fromWriteTarget.length > 0 && { write_target_instructions: injection.fromWriteTarget }),
            proxied_tools: proxiedTools,
          },
          at: this.options.clock.now(),
        });
        recordMemoryInjection(this.options.db, task.id, agent.name, id, memory, this.options.clock.now());
        if (material) recordMetaReviewMaterial(this.options.db, task.id, agent.name, id, material, this.options.clock.now());
        return id;
      })();
      // who the agent is (registry definition body) and what this task type's
      // authority sounds like (ADR 0056: review overrides the registry profile),
      // stitched at spawn time. A party review (self RCA) additionally carries
      // the 当時版 definition as evidence (ADR 0020 part 4); the memory section
      // (spec #586 C) and, for a meta-review, its material (ADR 0180) come last.
      // 組むのは open の前 —— 渡す部分の列そのものが transcript の3本目(ADR 0313 決定1)
      const system = boardProse({
        db: this.options.db,
        recordDir: this.options.transcripts.dir,
        registry,
        task,
        spawnedEventId,
        definition,
        workspaceSkillNames: injection.carried,
        skillCallNames: injection.skillCallNames,
        injectedSkills: { workspace: place.name, skills: injection.injected },
        prBodyForm: injection.prBodyForm && { workspace: place.name, ...injection.prBodyForm },
        profile,
        // ADR 0157 決定2: 委譲先は Agent tool、Workflow tool も実在するので禁止の段落が出る。decompose を伏せた task は分けない(ADR 0247 決定3)
        doctrine: boardDoctrine({ delegate: "the Agent tool", workflow: true }, verbs),
        verbs,
        githubVerbs: github.verbs,
        proxied,
        allowedDomains: workspace.allowed_domains,
        reviewAllowedCommands: opensReviewCommandAllowlist(task.type) ? (workspace.review_allowed_commands ?? []) : undefined,
        memory,
        material,
      });
      // ADR 0149 決定2: 記録の口は spawn より先に開く。開けなければ `RecordContainerError` が呼び手へ返り、
      // process は1つも起きない(ADR 0266 決定4)
      const record = workerPromptRecord("claude-code", system, prompt);
      transcript = this.options.transcripts.open(task.id, sessionId, spawnedEventId, record);
      const submitted = promptInput(record);
      input = submitted.user;
      const systemPromptFile = join(taskTemp, "system-prompt.txt");
      writeFileSync(systemPromptFile, submitted.system, { mode: 0o600 });
      // issue #2570: 停止の帰責の門はこの session の Episode の投影が決着するまで開かない
      markProjectionPending(this.options.db, spawnedEventId);
      // spawn の入力(MCP 設定・sandbox 設定)も同じ dir に置かれるので、transcript の open が器への最初の書き込みになるよう
      // その後ろで書く —— 器が書けなければ open が先に落ちて盤面全体の停止になる(ADR 0266 決定4)。open の後で落ちた書き込みは
      // spawn_failed のまま `worker_spawned` と対になる
      const mcpConfigPath = join(this.logDir, `${task.id}.mcp.json`);
      writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers }));
      // Written per task next to the MCP config, in the same shape and lifetime (ADR 0519 決定1: the shape is claudeWorkerLaunch's)
      const sandboxSettingsPath = join(this.logDir, `${task.id}.sandbox.json`);
      // ADR 0448 決定2・8: 指示の保守役と面接室の木には掛けない
      const deniesInstructionEdits = !definition.instructionMaintainer && !inInterviewRoomTree(this.options.db, task);
      const launch = claudeWorkerLaunch({
        taskType: task.type,
        workspacePath,
        allowedDomains: workspace.allowed_domains,
        taskTemp,
        configDir,
        commandEnvFile,
        pluginDir,
        gitConfig,
        skillOff: enforcement.skillOff,
        // ADR 0452 決定3・5: 盤面の `subagentLedgers` の Claude の行が同じ path から数える
        subagentLedger,
        subagentLedgerLimit: transcript.limit,
        lib64: existsSync("/lib64"),
        placeReadPaths: runPlaceReadPaths(place),
        ...(deniesInstructionEdits && { instructionFiles: { declared: workspace.instruction_paths ?? [] } }),
        routing,
        subagentDeny: enforcement.subagentDeny,
        reviewAllowedCommands: workspace.review_allowed_commands ?? [],
        disableSlashCommands: enforcement.disableSlashCommands,
        mcpConfigPath,
        proxiedServers: proxied.map(({ server }) => server),
        settingsPath: sandboxSettingsPath,
        systemPromptFile,
      });
      writeFileSync(sandboxSettingsPath, JSON.stringify(launch.settings));
      // #5012: deny した path の置き物を worker の git status / add -A から外す。checkout を開くときの stub の行(`openTaskCheckout`)に足す ——
      // 指示の file を書ける worker(保守役・Codex。ADR 0448 決定2)で外すと、新しく作った指示の file が add -A から漏れる
      if (deniesInstructionEdits) {
        const absent = INSTRUCTION_ROOT_PATHS.filter((path) => !existsSync(join(workspacePath, path)));
        appendFileSync(join(workspacePath, ".git", "info", "exclude"), absent.map((path) => `/${path}\n`).join(""));
      }
      // ADR 0099 決定2: 盤面が先に作った容器の中へ spawn するだけ。scheduler を
      // 通らずに直接動かされた adapter でも `open` が器を作るので、force /
      // reclaimed の相手が居ない session は生まれない。
      // shortcut: open の後の設定の書き込みか spawn が同期で投げると開いた2本の fd は閉じない(ADR 0118 の
      // question が1枚ずつ立つ稀な経路)。積み上がりが観測されたら catch で destroy する。
      child = this.containers.open(String(sessionId), "worker_session").spawn(
        "claude",
        [
          // WHO IS ALLOWED TO WRITE PERMISSION AT ALL (ADR 0038). The permission
          // mode is flag tier, but permission *merges* across tiers: an `allow` in the
          // host human's `~/.claude/settings.json` or in the workspace's
          // gitignored `settings.local.json` lifts the boundary that mode draws —
          // measured with controls on both. Neither tier buys a worker anything
          // (the board hands over everything it needs through `--settings`), and
          // the local one grows on its own via "don't ask again"
          // without ever passing a human's review. `project` and not `""`/`user`:
          // the workspace's own CLAUDE.md and skills ride the project tier, and
          // ADR 0037 measured the other two taking them down. The cost is that
          // the host's personal `~/.claude/skills` and plugin skills no longer
          // reach a worker — deliberate: the board does not carry what it does
          // not manage into a session (ADR 0033). `--strict-mcp-config` keeps the
          // session to the board's MCP config. Both are the worker-shaped posture
          // (ADR 0341 決定1・3), which the conformance's worker-shaped run takes too.
          ...POSTURE_FLAGS["worker-shaped"],
          ...launch.args,
        ],
        { cwd: workspacePath, stdin: "pipe", env: launch.env },
      );
    } catch (error) {
      removeSessionDirs();
      throw error;
    }
    const transcriptPath = transcript.streamPath;
    // the whole stream-json session is kept verbatim: the audit trail of what
    // the agent actually did, not just what it wrote back to the board
    // stderr は CLI レベルの失敗(spawn 即死・limit 強制終了・認証エラー)が
    // 唯一証拠を残す面 — stream.jsonl の隣に保存する(issue #125)
    // ADR 0477 決定3: どの記録も session の上限までで、届けば回収する
    this.containers.watchIngest(String(sessionId), transcript.limit, (onLimit) => recordSession(child, transcript, { subagent_ledger: subagentLedger }, onLimit));
    // stdout の読み手と同じ tee 形: worker_exited がファイルを読み返さず
    // に末尾要約を載せられるよう、イベント用の末尾だけをメモリに保つ
    const finishStderrTail = readStderrTail(child.stderr);
    // teed alongside the file write (issue #32): the one reader (ADR 0316 決定1) collects what
    // worker_exited needs at exit without re-reading the file back off disk
    const streamObserved = claudeStreamObservation({ commandFloor: opensReviewCommandAllowlist(task.type) });
    // init 行の照合(封じ込めと Worker MCP 到達性)は init 行1本で答えが出る(それ以降の行を JSON.parse し直す理由がない)。undefined は init 行をまだ見ていない
    let initStop: ResourceStop | null | undefined;
    // 走った後の Harness の停止は1 session に1回(登録も強制回収も)
    let harnessStopped = false;
    // 行は1度だけ decode し、読み手と live だけの tool surface の検査が同じ `parsed` を読む(issue #1301)。
    // stream のループと exit の flush が同じこれを通す
    const flushStdout = readLines(child.stdout, (line) => {
      const parsed = parseStreamLine(line);
      observeClaudeLine(streamObserved, parsed);
      if (initStop === undefined) {
        initStop = this.checkSessionInit(task, sessionId, enforcement, Object.keys(mcpServers), parsed);
      }
      // ADR 0331 帰結(#2703) / ADR 0473 決定2: ターンは走ったので、回収後も ADR 0145 の failure question を残す。
      const reason = streamObserved.sandboxFailure
        ? `this Claude worker session reported a sandbox failure: ${streamObserved.sandboxFailure}`
        : streamObserved.skillDiscovery && skillDiscoveryReason("this Claude worker session", streamObserved.skillDiscovery);
      if (reason && !harnessStopped && !initStop) {
        harnessStopped = true;
        registerQuarantine(this.options.db, "harnessContainment", "claude-code", reason, this.options.clock.now());
        this.containers.forceReclaim(String(sessionId));
      }
    });
    this.running.set(task.id, child);
    // issue #127: Node's spawn() itself failing (ENOENT/EACCES/PATH
    // misconfig) fires "error" but never "exit" — the process never comes
    // into being, so the "exit" handler below never runs and worker_exited
    // is never written. This is the dedicated observation point for that
    // failure class (same promotion out of defaultSpawn as "exit" got in
    // issue #32). "error" is not spawn-exclusive (e.g. a failed kill() also
    // fires it), so err.syscall is the discriminator: Node stamps spawn
    // failures with syscall "spawn <command>".
    child.on("error", (err) =>
      settleFailure("claudeSpawnError", err, {
        spawnFailed: () => {
          const errno = err as NodeJS.ErrnoException;
          if (!errno.syscall?.startsWith("spawn")) {
            console.error(`[worker] error on task ${task.id}:`, err);
            return;
          }
          this.running.delete(task.id);
          removeSessionDirs();
          console.error(`[worker] failed to spawn claude for task ${task.id}:`, err);
          this.recordSpawnFailed(task, sessionId, agent, { error_code: errno.code ?? null, message: err.message });
        },
      }));
    // usage is settled at the root's output close — after the completion is reported via MCP
    // (completion_reported, and task_completed unless the completion gate stops it),
    // not before (issue #32) — so kill/crash sessions still get a worker_exited
    // with usage: null rather than losing the exit fact entirely.
    // ADR 0201: 確定点は exit でなく root の出力の読み切り(see settleOnOutputClose)。
    const settle = (code: number | null, signal: NodeJS.Signals | null, outputClosed: boolean) => {
      if (this.running.get(task.id) === child) this.running.delete(task.id);
      // the final stdout chunk may not end in "\n" (stream simply closes
      // mid-line), which would otherwise strand the last result line unread
      // and read as a false "missing usage" — same status as an actual kill,
      // which it isn't
      flushStdout();
      const fields = claudeExitFields(streamObserved);
      const exit: WorkerExit = { exit_code: code, signal, stderr_tail: finishStderrTail(), reported_error: fields.reported_error, last_message: fields.last_message };
      // this diagnostic used to live in defaultSpawn (console.error only);
      // promoted here alongside the worker_exited write so an operator
      // tailing logs still sees a crash, not just the audit record (issue #32)
      if (code !== 0) console.error(`[worker] claude exited with ${signal ?? code}`);
      // issue #446 / ADR 0097 決定2: the authentication failure is attributed to the provider this
      // session was spawned to speak (a spawn-time fact), never inferred from
      // the envelope — every provider, the board's own included (ADR 0098 決定6),
      // quarantines only its own agents' pickup.
      const authStop = streamObserved.cliAuthFailed ? cliAuthStop(routing.provider) : undefined;
      // ADR 0315 決定2: 所要時間はこの時刻から導く —— 受理の撃ち直しが受理の時刻を書かないよう、ここで1度だけ読む
      const exitedAt = this.options.clock.now();
      // ADR 0342 決定6: 中身と順序は adapter が持ち(ADR 0338 決定4)、盤面の runner が撃つ。
      // issue #356: この session の Precedent は worker_exited を書いたあとに投影する(閉じる1本、ADR 0315 決定1)。
      // 盤面は決定より先に撃つ。transcript が既に閉じていれば投影も先に走るが、Episode の窓は exit で閉じる
      // (`sessionWindow`)ので、決定が後から書く event は元から Episode に入らない
      const writes: TeardownAction[] = [
        ...(authStop ? [() => registerResourceStop(this.options.db, authStop.quarantine, authStop.value, authStop.reason, this.options.clock.now())] : []),
        ...closeSessionActions(
          this.options.db,
          () => ({
            taskId: task.id,
            actorId: agent.name,
            payload: {
              kind: "worker_exited",
              ...exit,
              worker_spawned_event_id: spawnedEventId,
              output_closed: outputClosed,
              ...fields,
            },
            at: exitedAt,
          }),
          removeSessionDirs,
          () => projectWhenTranscriptCloses(this.options.db, transcript.stream, { workerSpawnedEventId: spawnedEventId, transcriptPath, taskId: task.id },
            (step) => this.options.onSessionCloseStep ? this.options.onSessionCloseStep(task.id, spawnedEventId, step) : step()),
        ),
      ];
      // ADR 0338 決定1: 停止は1 session に1つ。ADR 0184 決定3: 行の拒否の帰属は spawn 時の行で、Provider では分岐しない(moonshot の 404 もこの1本を通る)。
      // shortcut: 404 と 401 / init の停止が同じ session に重なる形は未実測で、重なれば未登録の行の拒否を残す側を取る。観測されたら束に2つ載せる
      const resourceStop = authStop ?? initStop;
      const stop = streamObserved.refusalCause
        ? { refusal: { provider: routing.provider, model: routing.model, worker_spawned_event_id: spawnedEventId, cause: streamObserved.refusalCause } }
        : resourceStop
          ? { registered: { kind: "session_stopped_by_resource" as const, ...resourceStop, worker_spawned_event_id: spawnedEventId } }
          : undefined;
      // ADR 0309: Claude の分類は解決済み。束は読み手の出力の転送で、帰結は exit を受けた盤面が決める(ADR 0338 決定2)
      // 本番は常に `onWorkerExited` を配線する(ADR 0043 の釘)。else は盤面の一撃を持たない構成のため
      if (this.options.onWorkerExited) {
        const { model_swaps, refusals } = fields;
        this.options.onWorkerExited(task.id, { ...exit, ...(model_swaps.length > 0 && { model_swaps }), ...(refusals.length > 0 && { refusals }) }, {
          sessionId,
          workerSpawnedEventId: spawnedEventId,
          turnRan: streamObserved.turnRan,
          ...(stop && { stop }),
          classification: { capInterrupted: streamObserved.capInterrupted },
          writes,
        });
      } else for (const write of writes) write();
    };
    // ADR 0109 決定4: root process の exit は、容器に残るものが**孤児である証拠**で
    // ある —— 行儀よく exit するのを待たずに強制回収を撃つ。読み切りより先に撃っても
    // root が書き終えた出力は失われず、孤児が出力の口を握っていても読み切りが来る
    // (ADR 0201 決定1)。これは**送達であって回収の完了ではなく**、ADR 0099 決定1 の
    // 語彙は不変である: 門は回収済み観測ただ1つで、後始末はその後ろでしか走らない。
    settleOnOutputClose(child, this.options.clock, this.options.reclaimTimeout ?? RECLAIM_TIMEOUT, () => this.containers.forceReclaim(String(sessionId)), settle);
    sendWorkerPrompt(child, input, `[worker] could not send prompt for task ${task.id}:`, () => this.containers.forceReclaim(String(sessionId)));
  }

  /** ADR 0039 決定3 の**深層防御側**: 走っているセッション自身の init 行の `tools`
   *  を、封じ込め能力の probe と**同じ照合関数・同じ期待集合**(`checkToolSurface`)
   *  で見る。正本は `/usage` ping のほうだが、盤面はすでに worker の stdout を
   *  1行ずつ読んでいるので追加コストは実質ゼロで、しかも測っているのが**実
   *  セッションそのもの**である(ping は本番と同じフラグ形の代理でしかない)。
   *
   *  不成立時は新しい器を作らず既存の封じ込め能力の経路に乗る — 盤面全体の pickup が
   *  止まり、Tidepool 名義の確認 question が1枚立つ(2枚目は
   *  `quarantineContainment` 自身が短絡する)。
   *
   *  **そのセッションは走らせない。** init 行はセッションの開始直後 — モデルが
   *  最初の tool_use を出す前 — に出るので、ここで殺すのは「走っている仕事を途中で
   *  奪う」ことではなく、ADR 0025 point 6 が skill 列挙の失敗に対して取ったのと同じ
   *  「このセッションは走らせない(fail-open しない)」である。ずれが広い側なら
   *  worker は持つべきでない能力を持ったまま走ることになり、狭い側なら能力を1つ
   *  失って詰まるだけなので、どちらの向きも走らせる理由がない。回収で root が exit
   *  すると、0ターンの session は failure question を立てずに todo へ戻る(ADR 0331 決定4)——
   *  封じ込めの確認 question 1枚だけが立つ。
   *  畳み込み停止ではなく**強制回収**なのは、猶予の目的が「エージェントに畳ませる」
   *  ことであり、ここで止めたい相手がまさにその「これ以上動くこと」だから。回収は
   *  watchdog と同じ盤面側 supervisor を通る(ADR 0099 決定2)— session を終わらせる
   *  経路が2つある以上、回収の書き方が2つあってはならない。
   *
   *  戻り値は init の `tools` を観測していなければ undefined、観測して成立なら null、不成立なら登録した資源の停止 ——
   *  呼び出し側は undefined でなくなった後の行をこの検査に通さない(1セッションに init 行は1本だけ、実測)。
   *
   *  init 行が無いセッション(壊れた行・`tools` を持たない init)は判定しない —
   *  観測が無いことを不成立に化けさせるのは正本(ping)の仕事である。サブエージェント
   *  を起こしたセッションでも親の stream に init 行は1本しか出ない(実測)ので、
   *  この判定が同一セッション内で二度走ることはない。
   *
   *  **`mcp_servers` が読めないのは別の話で、ここが不成立に倒す。** `tools` の門を
   *  抜けた時点で手元にあるのは**読めた init 報告**であり、そこで `mcp_servers` だけが
   *  読めないのは torn な行ではなくベンダー側の形の変化である。しかもこれを正本に
   *  委ねられない —— probe は `--strict-mcp-config` を運び `--mcp-config` を運ばないので
   *  その `mcp_servers` は**構造上いつも空**で、要素の形が変わっても空配列は空配列の
   *  まま通る。要素を持つのは `tidepool` が付いた実セッションだけなので、要素の形の
   *  ドリフトを見られる面はここしか無い。null を `[]` に潰すと MCP 軸が丸ごと黙って
   *  死ぬ(`readInitMcpServers` が低い seam で fail-closed に倒しているのを1層上で
   *  取り消すことになる)。
   *
   *  **同じ init 行で auto-memory の閉鎖(`checkAutoMemoryClosed`)も確かめる**(ADR 0156
   *  決定3)。正本の probe は閉じる2キーを inline で運ぶので、per-task の `--settings`
   *  ファイルが丸ごと黙って無視されたことは probe には見えず、ここが初めての実行時の
   *  観測面になる。不成立の扱いはツール面のずれとまったく同じ(強制回収 + quarantine)。
   *
   *  **skill の面(`checkSkillSurface`)も同じ init 行で見る**(ADR 0501 決定2)。`off` を書いたのは同じ per-task の設定 file なので、
   *  probe には見えない崩れがここに出る。
   *
   *  **封じ込めが成立した init 行では Worker MCP 到達性も読む**(ADR 0331 決定6・7)。`tidepool` が接続済みでなければ
   *  (要素が無いのも)同じく強制回収し、Harness ごとの到達性の Quarantine を登録する —— channel の無い worker は作業できても
   *  報告できない。封じ込めと両方崩れた行は封じ込めの1枚だけ(安全の側、1 session に資源の停止は1つ)。 */
  private checkSessionInit(
    task: Task,
    sessionId: number,
    enforcement: SpawnEnforcement,
    declaredServers: readonly string[],
    parsed: Record<string, unknown> | null,
  ): ResourceStop | null | undefined {
    const tools = readInitField(parsed, "tools");
    if (!tools) return undefined;
    const mcpServers = readInitMcpServers(parsed);
    // 読めない mcp_servers は ADR 0108、unknown is not safe は ADR 0039
    const toolSurface: ContainmentCapability = mcpServers
      ? checkToolSurface(tools, task.type, enforcement.disableSlashCommands, mcpServers.map(({ name }) => name), declaredServers)
      : {
          available: false,
          reason:
            "this host's claude CLI reported a session's built-in tools but an `mcp_servers` " +
            "the board could not read: the init line carried the field in a shape " +
            "without a server name and status on every element. The /usage probe cannot cover this — it runs " +
            "`--strict-mcp-config` with no `--mcp-config`, so its own MCP surface is empty by " +
            "construction and an element shape it never sees cannot fail it. Whether an " +
            "undeclared MCP server is on the surface is therefore unknown here, and unknown is " +
            "not safe. Check the CLI version, then teach `readInitMcpServers` the " +
            "new shape or pin the CLI",
        };
    const autoMemory = toolSurface.available ? checkAutoMemoryClosed(readInitAutoMemoryPath(parsed)) : toolSurface;
    // ADR 0501 決定2: 同じ init 行で skill の面も見る
    const surface = autoMemory.available
      ? checkSkillSurface(
          { skills: readInitField(parsed, "skills"), slashCommands: readInitField(parsed, "slash_commands") },
          { permitted: enforcement.skills.permitted, off: enforcement.skillOff, builtInCommands: enforcement.builtInCommands },
        )
      : autoMemory;
    if (!surface.available) {
      console.error(`[worker] containment drift on task ${task.id}: ${surface.reason}`);
      this.containers.forceReclaim(String(sessionId));
      return quarantineContainment(this.options.db, surface.reason, this.options.clock.now());
    }
    // 封じ込めが成立した init 行でだけ到達性を読む —— 両方が崩れた行は安全の側の1枚だけ(1 session に資源の停止は1つ)
    // surface が成立したなら mcp_servers は読めている(読めない形は上で封じ込めの不成立)
    const unreachable = workerMcpUnreachable("this Claude worker session", mcpServers!);
    if (unreachable === null) return null;
    console.error(`[worker] Worker MCP unreachable on task ${task.id}: ${unreachable}`);
    this.containers.forceReclaim(String(sessionId));
    return registerResourceStop(this.options.db, "workerMcpReachability", "claude-code", unreachable, this.options.clock.now());
  }

  /** 畳み込み停止の送達だけが adapter の仕事(ADR 0099 決定1)。Claude の合図は
   *  SIGTERM で、その選択がこの seam の外に出ることはない。 */
  gracefulStop(taskId: string): void {
    this.running.get(taskId)?.kill("SIGTERM");
  }

  /** 使用量画面の読み取り(`checkUsageThrough`)を、この adapter の Board call の口・ログ dir・PTY で撃つ。 */
  checkUsage(): Promise<string | null> {
    return checkUsageThrough(this.options.boardCall, this.logDir, this.pty);
  }
}

/** Scrapes the interactive /usage panel over a PTY (issue #81 / ADR 0028).
 *  The panel renders only under a TTY, and only the interactive session
 *  keeps the OAuth subscription auth that draws the % figures (`--bare`
 *  drops to API billing and the panel disappears). Runs in the board's own
 *  cwd (unlike start(), which pins cwd to the task's workspace) under the
 *  `ambient` posture (--safe-mode) so the board repo's CLAUDE.md/skills/MCP never
 *  leak into the probe. Auth/tokens are never touched — refresh is left to the CLI's own
 *  startup (ADR 0028's core constraint). Returns the composed terminal
 *  screen; parseUsage reads that plain text (ADR 0074). Spawn failure or exit
 *  before the panel appears resolves null so the scheduler fails closed. A
 *  timeout after panel observation returns the latest composed screen as a
 *  best effort. A timeout *before* the CLI prompt ever renders also leaves the
 *  head of the stuck screen in the board log, since that fail-closed null is
 *  otherwise traceless (ADR 0131 決定3). The TUI runs as a Board call inside
 *  its own container (ADR 0136); teardown is Ctrl-C×2, then
 *  USAGE_EXIT_GRACE_MS for the root to exit, then the mouth's force reclaim —
 *  never a direct kill of the root, so the CLI gets to record its exit and
 *  the container is what guarantees no orphan. `--settings` pins the fullscreen renderer (see
 *  USAGE_TUI_SETTINGS) so the panel stays parseable regardless of the host's
 *  own TUI setting.
 *
 *  The old exec probe carried an ADR 0005 runaway *cost* ceiling
 *  (--model haiku/--max-turns/--max-budget-usd). That's gone: the
 *  interactive /usage panel makes no model call under subscription auth, so
 *  there is no cost to cap — runaway is bounded instead by time
 *  (USAGE_TIMEOUT_MS for the scrape, USAGE_LIMIT_MS for the call). */
export async function checkUsageThrough(
  call: BoardCall,
  logDir: string,
  pty: PtyFn = defaultPty,
): Promise<string | null> {
  const settingsPath = join(logDir, "usage-tui-settings.json");
  const launch: PtyFn = (command, args, opts) => {
    try {
      writeFileSync(settingsPath, USAGE_TUI_SETTINGS);
      return pty(command, args, opts);
    } catch (err) {
      // PTY が立たない(例: 新規 npm install 直後の node-pty spawn-helper に
      // 実行ビットが無い)と観測不能 = fail-closed に畳まれるが、原因は
      // ここでしか見えないので1行だけ残す
      console.warn("[usage] could not spawn the usage TUI", err);
      throw err;
    }
  };
  const capture = await call(
    claudeBoardCallSpec({
      kind: "usage TUI",
      posture: "ambient",
      command: "claude",
      args: ["--settings", settingsPath],
      cwd: process.cwd(),
      // advisor closed as on every Board call (ADR 0044): this one raises no model
      // turn today, but that is a property of the vendor's TUI, not one this board
      // placed here. Unlike the others its env inherits process.env (ADR 0358 決定1 の外).
      env: usageScrapeEnv(),
      limitMs: USAGE_LIMIT_MS,
      pty: { launch, cols: PTY_COLS, rows: PTY_ROWS },
    }),
    (session, done) => scrapeUsage(session, done),
  );
  if (capture === null) return null;
  const screen = await tryReadAsync("usageScreen", () => composeTerminalScreen(capture, PTY_COLS, PTY_ROWS));
  return screen.ok ? screen.value : null;
}

/** checkUsage の読み手: 画面を読み、読み終えたら teardown する。答え(生の capture)は
 *  口が root の exit か `done` のあとに1度だけ読む。 */
function scrapeUsage(session: PtyProcess, done: () => void): () => string | null {
  let buffer = "";
  let capture: string | null = null;
  let promptSeen = false;
  let settled = false;
  let exited = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let panelTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  const finish = (result: string | null) => {
    if (settled) return;
    settled = true;
    capture = result;
    clearTimeout(timer);
    clearTimeout(settleTimer);
    clearTimeout(panelTimer);
    if (exited) return;
    // Ctrl-C×2 nudges the interactive session to exit cleanly; a CLI that
    // ignores it is reclaimed by the mouth's force (ADR 0136 決定8).
    graceTimer = setTimeout(done, USAGE_EXIT_GRACE_MS);
    try {
      session.write(CTRL_C + CTRL_C);
    } catch (err) {
      // exiting as we speak — its exit (or the grace) settles the call
      settleFailure("usageExitKeys", err, { ignored: () => {} });
    }
  };

  const timer = setTimeout(async () => {
    // REPL に一度も着いていない = CLI の初回対話で止まっている見込み。fail-closed に
    // 畳まれると痕跡が残らないので、止まった画面を1行残す(ADR 0131 決定3)。生 stream の
    // 先頭はスプラッシュのバナーと ASCII アートで、門を名指しする文字列はその 17 行下に
    // あるため、合成画面(ADR 0074)から文字を含む行だけを繋ぐ —— #738 の実測。
    // 合成を待ってから畳む —— 呼び手が観測不能を記録するより先に痕跡を出す
    if (!promptSeen) {
      const screen = await tryReadAsync("usageScreen", () => composeTerminalScreen(buffer, PTY_COLS, PTY_ROWS));
      console.warn(`[usage] timed out before the CLI prompt: ${gates(screen.ok ? screen.value : "")}`);
    }
    finish(hasUsagePanel(buffer) ? buffer : null);
  }, USAGE_TIMEOUT_MS);

  session.onExit(() => {
    exited = true;
    clearTimeout(graceTimer);
    finish(hasUsagePanel(buffer) ? buffer : null);
  });

  session.onData((data) => {
    buffer += data;
    // pattern-wait for the prompt (never a fixed sleep), then let the box
    // settle before sending /usage once — a command typed the instant the
    // box renders is dropped (ADR 0028).
    if (!promptSeen && seen(buffer, PROMPT_READY_MARKER)) {
      promptSeen = true;
      settleTimer = setTimeout(() => session.write(`/usage${ENTER}`), USAGE_PROMPT_SETTLE_MS);
    }
    if (hasUsagePanel(buffer)) {
      // capture once the panel stops rendering (debounce), so a chunk
      // boundary can't strand a %/reset row we haven't buffered yet
      clearTimeout(panelTimer);
      panelTimer = setTimeout(() => finish(buffer), PANEL_QUIET_MS);
    }
  });

  return () => capture;
}
