import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { resolveAgentOrQuarantine, resolveExecutionAgent } from "./agent.js";
import { type BoardCall, NO_PLACE_IN_AREA, readOutput } from "./board-call.js";
import { TOOLCHAIN_NODE, TOOLCHAIN_NODE_DIR } from "./board-node.js";
import { boardDoctrine, boardProse, taskPrompt } from "./board-prose.js";
import { type BoardStatePath, boardStateOverlap, resolveForComparison } from "./board-state.js";
import { readLines, readStderrTail, sendWorkerPrompt, settleOnOutputClose } from "./child-stream.js";
import type { Clock } from "./clock.js";
import {
  CODEX_APP_SERVER_VERSION,
  type CodexAppServerProbe,
  type CodexCliCommand,
  type CodexHomes,
  callAppServer,
  codexCommandThrough,
  codexProbeStop,
} from "./codex-app-server.js";
import { codexExitFields, codexStreamObservation, HOOK_LEDGER_TOOLS, observeCodexLine, parseJsonl } from "./codex-stream-reader.js";
import type { ContainmentCapability } from "./containment.js";
import type { Db } from "./db.js";
import { DEFAULT_AUDITOR_NAME, DEFAULT_INTERVIEWER_NAME } from "./defaults.js";
import { appendEvent, type ResourceStop } from "./events.js";
import type { ExecutionSetting } from "./execution-setting.js";
import { git, gitTextWithoutHistoryOverrides, gitWithoutHistoryOverrides } from "./git.js";
import { githubVerbSurface } from "./github-verbs.js";
import { type CodexWorkspaceCheck, pairStopReason, rereadsProtectedTip } from "./harness-containment.js";
import {
  buildMemoryInjection,
  buildMetaReviewMaterial,
  type InjectionQuery,
  memoryRepairVerbs,
  recordMemoryInjection,
  recordMetaReviewMaterial,
  registryDeclarations,
} from "./memory.js";
import { META_REVIEW_SUBJECTS, WORKER_MEMORY_VERBS } from "./meta-review.js";
import { roomForkSource } from "./pickup-predicates.js";
import { markProjectionPending, projectWhenTranscriptCloses } from "./precedent.js";
import type { ContainerSpawn, ProcessContainers } from "./process-container.js";
import { type ProxiedEndpoint, type ProxiedGrant, proxiedMcpSurface, proxiedMcpUrl, READ_NEXT_TOOL, upstreamToolLists } from "./proxied-mcp.js";
import { registerResourceStop, stopInvalidDeclaration, stopMissingSkillPickup } from "./quarantine.js";
import { prBodyFormFor, type RegistrySource, WORKER_MCP_SERVER } from "./registry.js";
import { loadRegistryOrStop } from "./registry-unreadable.js";
import type { RegistryUnreadableError } from "./registry-unreadable-error.js";
import { removeTree } from "./remove-tree.js";
import { CODEX_OUTPUT_TOKEN_LIMIT } from "./response-budget.js";
import { routingRepairVerbs } from "./routing-review.js";
import { closeSessionActions, removeSessionDir, taskTempPrefix } from "./session-close.js";
import { boardNodeCommand } from "./shell-command.js";
import { resolveSkillAllowlist } from "./skill-allowlist.js";
import { passes, skillFileVerdict, type WithheldSkill } from "./skill-frontmatter.js";
import { codexLedgerDir, codexLedgerPath } from "./subagent-ledger.js";

import { carriesReadOnly, isSubjectReaderRca, metaReviewSubjectOf, type PickupStopped, resolveTaskAgent, type Task, type TaskVerbSwap, taskVerbSwap } from "./tasks.js";
import { liveSession, type TeardownAction } from "./teardown.js";


import { promptInput, type RecordContainerError, recordSession, type TranscriptStore, workerPromptRecord } from "./transcript-store.js";
import { settleFailure, tryRead, tryReadAsync } from "./unattended-failure.js";
import { NoAnswerError, versionAnswer } from "./unobserved.js";
import { RECLAIM_TIMEOUT } from "./watchdog.js";
import { commandHome, makeCommandHome, type SpawnFailure, type WorkerAdapter, type WorkerExit, type WorkerExitClassification, workerBaseEnv, writeAgentGitConfig } from "./worker.js";
import {
  conflictedWriteTarget,
  protectedBranch,
  quarantineWorkspace,
  resolveExecutionWorkspace,
  resolveOrQuarantine,
  resolveWorkspacesBaseDir,
  runPlaceReadPaths,
  spawnSkillInjection,
  stopContainmentPair,
  taskBranch,
  taskRunPlace,
  withheldWrites,
  withProtectedTipCheckout,
  withRememberedRepoCheck,
} from "./workspace.js";

const BOARD_VERBS = [
  "get_current_task",
  "list_agents",
  "complete_task",
  "log_decision",
  "decompose",
  "escalate",
  "declare_premise_breach",
  "continue_decomposition",
  "redecompose",
  "record_knowledge",
  "define_memory_branch",
  "browse_memory",
  "search_memory",
  "read_memory",
  "propose_from_material",
] as const;
export const CODEX_CLI_VERSION = CODEX_APP_SERVER_VERSION;
/** 盤面 verb を選ぶ matcher。spawn の設定と preflight の期待値は同じここから来る。 */
const BOARD_HOOK_MATCHER = "mcp__tidepool__.*";
/** 子の操作だけを選ぶ matcher(ADR 0452 決定3)。`collaboration` で始まる v2 の名前(#4119 の実測で Bash・MCP verb には出なかった)と、
 *  v1 の名前 —— rust-v0.163.0 では v1 の spawn は `spawn_agent`(`core/src/tools/registry.rs` の `function_hook_tool_name`)、ほかは
 *  名前空間 `multi_agent_v1` を前に付けた名前(`core/src/tools/mod.rs` の `flat_tool_name`)。v1 は `list_agents` を持たないので、
 *  台帳に届けば門は閉じたままになる(ADR 0547 決定4)。Codex は `|` 以外の記号を含む matcher を端を固定しない正規表現として読む
 *  (`hooks/src/engine/matcher.rs`)ので、両端を固定する。 */
const CHILD_OPERATION_MATCHER = "^(collaboration.*|spawn_agent|multi_agent_v1.*)$";
/** Hook の台帳に書く道具(ADR 0469 決定1)。stdout が item ごと落とす呼び出しは、この道具のもの(#4370 の実測)。道具は投影が照合に使う表と同じ。 */
const HOOK_LEDGER_MATCHER = `^(${Object.keys(HOOK_LEDGER_TOOLS).join("|")})$`;
/** Short placement-only probe: debug prompt-input does not read stdin. Exec workers do (ADR 0326). */
export const CODEX_PROMPT_MARKER = promptInput(workerPromptRecord("codex", [
  { part: "protocol", text: "tidepool-containment-probe: board context" },
], "tidepool-containment-probe: task")).user;
/** 盤面が開ける feature —— 既定拒否の例外(ADR 0135 決定1)。ここに名前の無い feature は
 *  closedSurfaceConfig() が `=false`(`code_mode` は `{enabled=false,…}` の table、ADR 0467 決定3)で閉じる。vendor が版の
 *  途中で足した名前は snapshot に無いので閉じる値も渡らないが、その版へ pin を上げる前に featureDrift() が preflight を倒す。
 *  feature ごとに vendor source を読んだ表と `file:line` は #571 のコメント。 */
const OPEN_FEATURES = [
  // サンドボックスの egress を濾す proxy —— 閉じると濾しが消える。#453 から明示で開けている
  "network_proxy",
  // subagent から盤面 verb を deny する門が hook —— 宣言は hookConfig() が出す(ADR 0130 決定1)
  "hooks",
  // 床が hook の門へ移り、閉じる根拠が無くなった(ADR 0134 決定1)
  "multi_agent",
  // 閉じると shell tool 自体が Disabled になり、unified_exec も道連れに落ちる
  "shell_tool",
  // code mode の session provider —— 種の gpt-6.1-terra / gpt-6.2-sol / gpt-6.2-astra は metadata が `tool_mode: code_mode_only`
  // (`use_responses_lite: true`、0.174.0 の models_cache で実測、#4036)で、runtime も code mode で走る(`code_mode=false` でも、
  // #762 で観測)。閉じると Direct への fallback が無い
  "code_mode_host",
  // 閉じると ShellCommand へ降格するだけ —— 必須機能の実装の切り替え(ADR 0135 決定2)
  "unified_exec",
  // thread ごとの login shell 環境 snapshot —— 実装の切り替え
  "shell_snapshot",
  // ModelClient の転送圧縮 —— 実装の切り替え
  "enable_request_compression",
] as const;
/** `=false` が届かない名前(ADR 0135 決定4)。vendor の `apply_map` が手書きの skip list で
 *  `disable()` の前に読み飛ばすため、閉じても `features list` は true を返し続ける。stage `removed` で
 *  読む箇所は無い —— 面ではないが、導出から除かないと snapshot と食い違う。
 *  例外は `daemon_updates`(rust-v0.174.0 の読み、#4036): stage stable で、読み手は daemon(`codex app-server daemon`)と TUI に
 *  在り、skip list でなく `FeaturesToml::entries()` が config から落とすので `-c` では閉じられず、閉じられるのは managed requirements
 *  だけ。「stage removed で読み手が無い」という決定3・4 の前提から外れており、扱いは maintainer の判断待ち(#4420)。 */
const UNSETTABLE_FEATURES = [
  "tui_app_server",
  "tool_search_always_defer_mcp_tools",
  "resize_all_images",
  "item_ids",
  "terminal_resize_reflow",
  "worktrees",
  "realtime_conversation",
  "daemon_updates",
] as const;
/** `codex features list` の全量(name → effective state)の写し。stage 列は含めない —— 面は state。
 * CODEX_CLI_VERSION に**従属する**期待値で、pin を上げたら下の手順で採り直す。採り直さない限り
 * feature 差分で preflight が倒れ続けるので、pin 更新時の読み直しをこの定数がコードで強制する
 * (ADR 0108 追記、issue #532)。
 *
 * 採取条件(pin の版で実測。採り直しも必ず pin と同じ版で): venue は Lima VM `tidepool`
 * (Linux aarch64 musl) —— preflight が走るのはそちら。Mac(darwin arm64)の出力と1行も違わず、
 * CODEX_HOME が新規の空でもログイン済みでも同一(auth 非依存)。`skills.config` の有無でも同一なので
 * 採取時は付けていない(probe は付ける)。`-c` は closedSurfaceConfig() と同じ導出 —— どちらかを
 * 動かしたらこの定数も動く。
 *
 * pin を上げるときは、採り直しに加えて vendor source を読み直す: model metadata の最悪値読み(ADR 0255 決定3)と、
 * `apply_map` の読み飛ばし(ADR 0135 決定4。UNSETTABLE_FEATURES が増減しうる)。手順は
 * docs/codex-cli-version-bump.md の「Re-read the Codex source」の段。
 *
 * stage が deprecated / removed の名前も、ほかと同じ導出で閉じる。Codex はそれらへの `-c` に
 * 設定の警告を出し、worker の stream には `item.completed` の `type: "error"` が並ぶ
 * (0.174.0 では 8 件、#4036 で観測)。どれも既定が false で状態は変わらない。stream の読み手は
 * error の item を数えず(codex-stream-reader.ts・precedent.ts)、モデルの入力にも入らない。
 *
 * ```bash
 * CODEX_HOME=$(mktemp -d)
 * OPEN=(<OPEN_FEATURES の全名>)
 * UNSETTABLE=(<UNSETTABLE_FEATURES の全名>)
 * SKIP=" ${OPEN[*]} ${UNSETTABLE[*]} "
 * ARGS=(-c features.network_proxy=true)
 * while read -r name; do
 *   case "$SKIP" in *" $name "*) continue;; esac
 *   case "$name" in
 *     code_mode) ARGS+=(-c 'features.code_mode={enabled=false,direct_only_tool_namespaces=["mcp__tidepool"]}');;
 *     *) ARGS+=(-c "features.$name=false");;
 *   esac
 * done < <(codex features list | awk '{print $1}')
 * ARGS+=(-c 'web_search="disabled"' -c tools.web_search=false -c project_doc_max_bytes=0 -c 'approval_policy="never"')
 * codex features list "${ARGS[@]}" | awk '{print $1, $NF}'
 * ```
 */
const FEATURE_STATES = {
  agent_message_board: "false",
  agent_message_board_mcp: "false",
  analytics_plan_history: "false",
  api_key_cyber_access_programs: "false",
  api_key_model_discovery: "false",
  app_server_websocket_compression: "false",
  apply_patch_freeform: "false",
  apply_patch_preserve_line_endings: "false",
  apply_patch_streaming_events: "false",
  apps: "false",
  apps_early_resource_discovery: "false",
  apps_mcp_path_override: "false",
  artifact: "false",
  async_compaction: "false",
  async_compaction_root_only: "false",
  auth_elicitation: "false",
  background_paginated_rollout_migration: "false",
  bedrock_setup_wizard: "false",
  browser_annotation_api: "false",
  browser_use: "false",
  browser_use_external: "false",
  browser_use_full_cdp_access: "false",
  catalog_apps_instructions: "false",
  chronicle: "false",
  cli_daybreak: "false",
  cli_resume_account_check: "false",
  code_mode: "false",
  code_mode_all_tools_schema: "false",
  code_mode_buffered_exec: "false",
  code_mode_host: "true",
  code_mode_host_grpc: "false",
  code_mode_host_output_truncation: "false",
  code_mode_interrupt: "false",
  code_mode_mcp_result_dedup: "false",
  code_mode_only: "false",
  code_mode_only_strict_3p_tools: "false",
  code_mode_prewarm: "false",
  code_mode_tool_description_first: "false",
  code_mode_tool_search: "false",
  codex_apps_mcp_2026_07_28: "false",
  codex_git_commit: "false",
  collaboration_modes: "false",
  command_sessions_world_state: "false",
  compact_filesystem_context: "false",
  compaction_image_budget: "false",
  computer_use: "false",
  concurrent_reasoning_summaries: "false",
  connector_tool_result_passthrough: "false",
  content_item_kinds: "false",
  context_management: "false",
  credential_masking: "false",
  critical_path_timing: "false",
  current_time_reminder: "false",
  cwd_relative_turn_diffs: "false",
  daemon_auto_start: "false",
  daemon_updates: "true",
  daybreak_program_propagation: "false",
  default_mode_request_user_input: "false",
  defer_image_generation: "false",
  defer_mailbox_preemption: "false",
  deferred_executor: "false",
  deferred_tool_world_state: "false",
  elevated_windows_sandbox: "false",
  enable_fanout: "false",
  enable_mcp_apps: "false",
  enable_request_compression: "true",
  exec_permission_approvals: "false",
  executed_tool_call_metadata: "false",
  executor_capability_discovery: "false",
  executor_capability_discovery_v2: "false",
  experimental_windows_sandbox: "false",
  external_agent_memory_import: "false",
  external_migration: "false",
  fast_mode: "false",
  file_backed_tool_audio: "false",
  gateway_setup_wizard: "false",
  gcp_setup_wizard: "false",
  goals: "false",
  guardian_approval: "false",
  guardian_conversation_history_tools: "false",
  guardian_denial_reconsideration: "false",
  guardian_enhanced_node_repl_transcripts: "false",
  guardian_ext: "false",
  guardian_include_additional_context: "false",
  guardian_native_action_framing: "false",
  guardian_native_multi_agent_history: "false",
  guardian_nested_approval_context: "false",
  guardian_node_repl_transcript_images: "false",
  guardian_recorded_items: "false",
  guardian_reuse_parent_compaction: "false",
  guardian_root_handoff_context: "false",
  guardian_trust_orchestrator_connectors: "false",
  guardianv2: "false",
  "guardianv2.thread_context": "false",
  guardianv2_decisions_comparison: "false",
  guardianv3: "false",
  "guardianv3.shadow_enabled": "false",
  hooks: "true",
  image_detail_original: "false",
  image_generation: "false",
  image_generation_animation: "false",
  image_resize_notice: "false",
  in_app_browser: "false",
  in_app_chat: "false",
  in_app_dictation: "false",
  in_app_local_automation: "false",
  in_app_updates: "false",
  in_app_voice: "false",
  incremental_exec_tools: "false",
  incremental_tools: "false",
  incremental_tools_legacy: "false",
  incremental_tools_legacy_gcp: "false",
  instant_interrupt: "false",
  interrupt_on_cancel: "false",
  item_ids: "true",
  js_repl: "false",
  js_repl_tools_only: "false",
  local_thread_store_compression: "false",
  local_thread_store_shared_compression: "false",
  login_shell_package_path: "false",
  mcp_2026_07_28: "false",
  mcp_connection_sharing: "false",
  mcp_lazy_stdio_startup: "false",
  mcp_oauth_refresh_coordination: "false",
  mcp_shared_repl_cwd: "false",
  mcp_tool_list_changed: "false",
  memories: "false",
  mentions_v2: "false",
  model_catalog_in_context: "false",
  multi_agent: "true",
  multi_agent_mode: "false",
  multi_agent_v2: "false",
  multi_agent_v2_dynamic_tools: "false",
  multi_env_copy_file: "false",
  multi_environment_mcp: "false",
  network_proxy: "true",
  non_prefixed_mcp_tool_names: "false",
  nonfatal_clock_read_errors: "false",
  omit_app_server_notification_media: "false",
  omit_skill_descriptions: "false",
  output_token_replay: "false",
  per_environment_context: "false",
  personality: "false",
  plugin_discovery_prefetch: "false",
  plugin_hooks: "false",
  plugin_sharing: "false",
  plugins: "false",
  powershell_shell_version: "false",
  prediction_preserve_parent_tools: "false",
  prefer_mxc: "false",
  prevent_idle_sleep: "false",
  psp: "false",
  realtime_conversation: "true",
  realtime_frames_local: "false",
  reasoning_effort_override: "false",
  recommended_plugins: "false",
  remote_compaction_v2: "false",
  remote_control: "false",
  remote_models: "false",
  remote_plugin: "false",
  request_permissions_tool: "false",
  request_rule: "false",
  resize_all_images: "true",
  respect_system_proxy: "false",
  responses_websockets: "false",
  responses_websockets_v2: "false",
  restored_history_prewarm: "false",
  retain_client_developer_messages: "false",
  retain_client_tool_outputs: "false",
  rollout_budget: "false",
  runtime_agent_instances: "false",
  runtime_metrics: "false",
  safe_image_decoder: "false",
  search_tool: "false",
  secret_auth_storage: "false",
  send_async_message: "false",
  send_message_to_user_async: "false",
  shell_snapshot: "true",
  shell_snapshot_v2: "false",
  shell_tool: "true",
  shell_zsh_fork: "false",
  simplified_selection_hints: "false",
  skill_catalog_deltas: "false",
  skill_env_var_dependency_prompt: "false",
  skill_mcp_dependency_install: "false",
  skill_search: "false",
  skip_host_skill_discovery: "false",
  sleep_tool: "false",
  sqlite: "false",
  stable_environment_tools: "false",
  standalone_web_search: "false",
  statsig_gates: "false",
  steer: "false",
  step_model_switching: "false",
  subagent_default_context_limits: "false",
  subagent_thread_environments: "false",
  suppress_model_change_announcements: "false",
  system_proxy_fallback: "false",
  terminal_resize_reflow: "true",
  terminal_visualization_instructions: "false",
  token_budget: "false",
  tool_call_mcp_elicitation: "false",
  tool_search: "false",
  tool_search_always_defer_mcp_tools: "true",
  tool_suggest: "false",
  transcript_v2: "false",
  tui_app_server: "true",
  tui_extensions_statusline: "false",
  tui_multi_backend: "false",
  tui_workspace: "false",
  ultrafast_mode: "false",
  unavailable_dummy_tools: "false",
  unbounded_connection_retries: "false",
  undo: "false",
  unified_exec: "true",
  unified_exec_tty: "false",
  unified_exec_zsh_fork: "false",
  unified_image_budget: "false",
  untrusted_as_tool_output: "false",
  use_agent_identity: "false",
  use_legacy_landlock: "false",
  use_linux_sandbox_bwrap: "false",
  use_xaa: "false",
  utc_environment_date: "false",
  view_image: "false",
  wake_on_agent_messages: "false",
  web_search_cached: "false",
  web_search_indexed_default: "false",
  web_search_request: "false",
  windows_sandbox_service: "false",
  workspace_dependencies: "false",
  workspace_owner_usage_nudge: "false",
  worktrees: "true",
  write_stdin_approval: "false",
} as const;
/** 型が縛るのは「開ける名前と `=false` が届かない名前だけが true」。採り直しで他の名前が転んでいれば、
 *  テストではなくコンパイルが先に落ちる。`& Record<string, …>` は featureDrift() が string で引くため。 */
export const CODEX_FEATURE_SNAPSHOT: Readonly<
  {
    [K in keyof typeof FEATURE_STATES]: K extends
      | (typeof OPEN_FEATURES)[number]
      | (typeof UNSETTABLE_FEATURES)[number]
      ? "true"
      : "false";
  } & Record<string, "true" | "false">
> = FEATURE_STATES;

export type CodexSpawnFn = ContainerSpawn;

export interface CodexWorkerOptions {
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
  registry: RegistrySource;
  agent: string;
  auditorName?: string;
  interviewerName?: string;
  workspace: string;
  workspacesDir?: string;
  mcpUrl: string;
  /** ADR 0149: session ごとの transcript を開く盤面側の器。`containers` と同じく省略できない。 */
  transcripts: TranscriptStore;
  /** Board-owned shared ChatGPT login/cache, isolated from the operator's Codex config. */
  codexHome: string;
  /** ADR 0512 決定1: spawn ごとの `HOME` を作る盤面の家の中の dir(`BoardHomePlaces.codexHomesDir`)。 */
  codexHomesDir: string;
  /** Version already established by the Harness preflight; production pins `CODEX_CLI_VERSION`. */
  cliVersion: string;
  /** Absolute executable established by the same preflight; spawn never relies on PATH. */
  executable: string;
  /** Board-owned worker-session container supervisor (ADR 0099). */
  containers: ProcessContainers;
  /** ADR 0259 決定2・3: 起動時の skill の列挙と観測が通る Board call の口。 */
  boardCall: BoardCall;
  boardState?: BoardStatePath[];
  /** ADR 0118: `spawn()` が失敗した pickup を受ける盤面側の一撃(`spawnFailureHandler` 製)。`record` は観測点の spawn_failed の
   *  書き込みで、一撃が失敗の記録と同じ tx で撃つ(ADR 0342 決定6)。不在 → 観測点が自分で書く。 */
  onSpawnFailed?: (taskId: string, sessionId: number, failure: SpawnFailure, record: () => void) => void;
  /** ADR 0266 決定4: transcript の open が記録の器に書けなかった pickup を受ける盤面側の一撃(`recordContainerHaltHandler` 製)。 */
  onRecordContainerFailed?: (taskId: string, sessionId: number, err: RecordContainerError) => void;
  /** ADR 0274: 資源の Quarantine が spawn の前に pickup を止めた —— 盤面側の一撃(`queueReturnHandler` 製)が `todo` へ戻す。 */
  onPickupStopped?: (taskId: string, sessionId: number, payload: PickupStopped) => void;
  /** ADR 0145: root process の exit を受ける盤面側の一撃。帰結に要る事実の束を添え(ADR 0338 決定1)、報告なき exit かどうかの判定は盤面側が持つ。
   *  不在なら束の `writes` は adapter が自分で撃つ。 */
  onWorkerExited?: (taskId: string, exit: WorkerExit, facts: WorkerExitClassification) => void;
  /** ADR 0344 決定1: transcript の close から投影の同期の手を session の runner で撃つ。 */
  onSessionCloseStep?: (taskId: string, spawnId: number, step: () => void) => unknown;
  /** ADR 0261 決定1 / ADR 0348 決定1・4: `turn.failed` の行を見た exit の直後に読み直す使用量の口(盤面の `openaiUsage` と同じ probe)。
   *  上限到達の分類と資源の停止を導き、Throttle の状態には書かない。 */
  usageProbe?: CodexAppServerProbe;
}

/** Codex に登録された hook のうち、盤面が宣言と突き合わせる項目 —— ADR 0130 決定3 の4つ
 *  (event・matcher・enabled・source)に、#731 が `command` を足したもの。`trustStatus` は含めない
 *  —— session flags 由来の hook は常に `untrusted` で、走る前提は exec 側の bypass flag が持つ。 */
export interface CodexHookRegistration {
  event: string;
  matcher: string | null;
  enabled: boolean;
  source: string;
  command: string | null;
}

/** `hooks/list` の `result` から、登録と vendor 診断(`errors[]` / `warnings[]`、#734)を
 *  cwd を跨いで並びのまま取り出す(ADR 0130 決定3)。
 *  vendor の応答の形が変わったら、読み替えを直す場所はここ1つ —— 形の崩れは preflight の
 *  `hook mismatch` か、読めずに投げた `failed` として出る(どちらも fail-closed)。 */
export function observedHooks(
  result: unknown,
): Pick<CodexCapabilityObservation, "hooks" | "hookDiagnostics"> {
  const { data } = result as {
    data: Array<{
      hooks: Array<Record<string, unknown>>;
      errors?: Array<{ message: string; path: string }>;
      warnings?: string[];
    }>;
  };
  return {
    hooks: data.flatMap((entry) => entry.hooks).map((hook) => ({
      event: hook.eventName as string,
      matcher: (hook.matcher ?? null) as string | null,
      enabled: hook.enabled as boolean,
      source: hook.source as string,
      command: (hook.command ?? null) as string | null,
    })),
    hookDiagnostics: data.flatMap((entry) => [
      // 診断は照合に使わない —— 欄が欠けても判定を変えないよう、無い形は空として読む
      ...(entry.errors ?? []).map((error) => `error: ${error.message} (${error.path})`),
      ...(entry.warnings ?? []).map((warning) => `warning: ${warning}`),
    ]),
  };
}

// cwd ごとの entry の `errors[]` は読まない —— 読めなかった skill は返らないので、閉じる対象にも観測にも現れない。
// これは版に従属する前提(#1972 が 0.147.0 で実測)で、版上げの適合試験の skill の閉鎖の行が確かめる(#1940)
const skillsListResponse = z.object({
  data: z.array(
    z.object({
      cwd: z.string(),
      // ADR 0337 決定2: scope は翻訳が読む。知らない値は閉じるので文字列のまま、欠落だけを parse 失敗にする
      skills: z.array(z.object({ name: z.string(), path: z.string(), scope: z.string(), enabled: z.boolean() })),
    }),
  ),
});

/** 要求した cwd ごとの entry の skill。形が崩れた応答も、要求した cwd の entry が無い応答も投げる —— 空の応答を
 *  「skill 無し」と読んで閉じたことにしない。どちらも列挙・観測の失敗として spawn_failed に倒れる(ADR 0259 決定6)。 */
function skillsAt(result: unknown, cwds: readonly string[]) {
  const { data } = skillsListResponse.parse(result);
  return cwds.flatMap((cwd) => {
    const entry = data.find((candidate) => candidate.cwd === cwd);
    if (!entry) throw new Error(`skills/list returned no entry for ${cwd}`);
    return entry.skills;
  });
}

/** `skills/list` の `result` から、返った skill の path を cwd を跨いで重ねずに取り出す(ADR 0259 決定2)。scope は見ない。 */
export function listedSkillPaths(result: unknown, cwds: readonly string[]): string[] {
  return [...new Set(skillsAt(result, cwds).map((skill) => skill.path))];
}

/** 封じ込めの述語(ADR 0259 決定3 / ADR 0337 決定3): 閉じた設定を当てた `skills/list` の `result` から、盤面が許した path の外で
 *  まだ有効と報告された skill を `name (path)` で拾う。許した path が有効なことは封じ込めの性質ではないので問わない。許さなかった path は
 *  列挙に無かったもの(列挙と観測の間に現れた skill)も閉じたものとして問う —— 許可が空なら観測の全部が無効であること。 */
export function enabledSkills(result: unknown, cwds: readonly string[], permitted: ReadonlySet<string>): string[] {
  return unclosedSkills(result, cwds, permitted).map(skillLabel);
}

const skillLabel = ({ name, path }: { name: string; path: string }) => `${name} (${path})`;

const unclosedSkills = (result: unknown, cwds: readonly string[], permitted: ReadonlySet<string>) =>
  skillsAt(result, cwds).filter((skill) => skill.enabled && !permitted.has(skill.path));

/** Codex の skill allowlist の翻訳(ADR 0337 決定2)。`deny` は閉じる path、`paths` は許した名前 → SKILL.md の path で、どちらも
 *  Codex が列挙した綴り(worker が prompt で見て `cat` する綴り)。`withheld` は frontmatter の違反で閉じた checkout の skill(ADR 0472 決定4、path は
 *  checkout の root から)。`deny` の他は `worker_spawned.skills` に載る。 */
export interface CodexSkillTranslation {
  workspace: string[];
  host: string[];
  permitted: string[];
  paths: Record<string, string>;
  withheld: WithheldSkill[];
  deny: string[];
}

/** spawn の `HOME` に置いた解錠の列の写し(ADR 0510 決定2): `root` は `<HOME>/.agents/skills` の実体の path、`names` は写しを届けた名前。 */
export type CodexSkillCopies = { root: string; names: ReadonlySet<string> };

/** `skills/list` 1回から allowlist を2集合へ翻訳する(ADR 0335 決定1・5 / ADR 0337 決定2)。`system` → 同梱集合、`repo` で盤面の realpath が
 *  workspace の実体の下 → 運ぶ集合、それ以外(`user`・checkout の外の `repo`・解けない path・知らない scope)はどちらにも入れず閉じる。
 *  realpath は内側かの判定にだけ使う。列挙の `enabled` は盤面所有の config.toml の写しで worker は読まない(#893)ので見ない。同じ scope の中で
 *  name が重複した skill は名前 → path が1本に決まらないので両方閉じ、同名の同梱は checkout 側が勝つ(`resolveSkillAllowlist` の host の
 *  引き算)。`observed` を渡すと許可は解決 ∩ 観測で有効と答えた集合になり、観測で無効だった許可候補は deny に戻る。
 *  `copies` の名前は、realpath が写しの root の下にある `user` の skill の path だけを許す —— 同じ名前の checkout の元・同梱・ほかの `user` の
 *  skill は許可に入れず deny で閉じる(ADR 0497 決定5・7、ADR 0501 決定2: 元の閉じが落ちれば spawn 前の検査が拒む)。
 *  frontmatter が違反した checkout の skill は、運ぶ集合に残したまま許可から外して閉じる(ADR 0472 決定2)—— 同名の同梱も開かない。 */
function translateCodexSkills(input: {
  allowlist: readonly string[];
  listed: unknown;
  /** 実体の path(realpath 済み)。 */
  workspace: string;
  observed?: unknown;
  copies?: CodexSkillCopies;
}): CodexSkillTranslation {
  const listed = skillsAt(input.listed, [input.workspace]);
  const copied = input.copies?.names ?? new Set<string>();
  const copyRoot = input.copies?.root;
  const unique = (scope: string, name: string) => listed.filter((skill) => skill.scope === scope && skill.name === name).length === 1;
  const under = (path: string, root: string) => {
    const real = tryRead("checkoutFiles", () => realpathSync(path));
    return real.ok && real.value.startsWith(root + sep);
  };
  const inCheckout = listed.filter((skill) => skill.scope === "repo" && under(skill.path, input.workspace));
  const carried = inCheckout.filter((skill) => unique("repo", skill.name));
  const violating = inCheckout
    .map(({ name, path }) => ({ name, path, verdict: skillFileVerdict(input.workspace, realpathSync(path)) }))
    .filter(({ verdict }) => !passes(verdict));
  const violatingPaths = new Set(violating.map(({ path }) => path));
  const bundled = listed.filter((skill) => skill.scope === "system" && unique("system", skill.name));
  const copies = listed.filter((skill) => skill.scope === "user" && copied.has(skill.name) && copyRoot !== undefined && under(skill.path, copyRoot));
  const copyNames = [...new Set(copies.map((skill) => skill.name))].filter((name) => copies.filter((skill) => skill.name === name).length === 1);
  const resolved = resolveSkillAllowlist(
    [...input.allowlist],
    [...new Set(listed.map((skill) => skill.name))].filter((name) => !copied.has(name)),
    { carried: carried.map((skill) => skill.name), entries: listed.filter((skill) => skill.scope === "repo").map((skill) => skill.name) },
    bundled.map((skill) => skill.name),
    copyNames,
  );
  const chosen = new Map([...bundled, ...carried, ...copies].map((skill) => [skill.name, skill.path]));
  const enabled = input.observed === undefined
    ? null
    : new Set(skillsAt(input.observed, [input.workspace]).filter((skill) => skill.enabled).map((skill) => skill.path));
  const paths = Object.fromEntries(
    resolved.permitted.map((name) => [name, chosen.get(name)!] as const).filter(([, path]) => !violatingPaths.has(path) && (enabled === null || enabled.has(path))),
  );
  const open = new Set(Object.values(paths));
  return {
    workspace: carried.map((skill) => skill.name),
    // ADR 0501 決定3: host は閉じていない同梱だけ —— 許可の外・観測で無効・写しに閉じられた同梱は数えない。Claude は閉じる集合(withheld と
    // 写しの名前を含む)を `resolveSpawnClosing` で引くので、引き算は Harness ごとに置く
    host: resolved.host.filter((name) => !copied.has(name) && name in paths),
    permitted: Object.keys(paths),
    paths,
    withheld: violating.map(({ name, path, verdict }) => ({ name, path: relative(input.workspace, path), ...verdict })),
    deny: [...new Set(listed.map((skill) => skill.path))].filter((path) => !open.has(path)),
  };
}

export interface CodexCapabilityObservation {
  cliVersion: string;
  skills: readonly string[];
  hooks: readonly CodexHookRegistration[];
  features: Readonly<Record<string, string>>;
  /** Worker input assembled with the recorded user-prefix placement. */
  workerPrompts: readonly string[];
  /** user item に載った AGENTS.md の層。盤面は何も置かないので空が期待値(ADR 0148)。 */
  agentsMdLayer: readonly string[];
  /** `hooks/list` の vendor 診断。照合には使わず、hook 不一致の理由文に写すだけ(#734)。 */
  hookDiagnostics: readonly string[];
  /** `config/read(includeLayers)` の層(ADR 0358 決定4)。 */
  configLayers: readonly CodexConfigLayer[];
  /** `configRequirements/read` の `requirements` をそのまま。無しは null。 */
  requirements: unknown;
}

interface CodexConfigLayer {
  type: string;
  /** `file` か `dotCodexFolder`。盤面所有の user 層の照合はこれで読む。 */
  path: string | null;
  /** 層の folder —— `file` の親か `dotCodexFolder`(Codex の `config_folder()` の写し)。表示と stat はこれで読む。path を報告しない層は null。 */
  folder: string | null;
  /** path の無い層の名乗り —— name の他の文字列欄(mdm の domain・key、enterpriseManaged の id・name)。人間が消す先を知るためだけ。 */
  identity: string | null;
  /** `config` が `{}`。file の無い層もこう報告される(0.163.0 の system)。 */
  empty: boolean;
  /** folder が在る。folder の無い層は false。 */
  folderPresent: boolean;
  disabledReason: string | null;
}

// 欄が無い応答(`includeLayers` を無視する版)は「層が無い」と読まずに投げ、preflight の failed に倒す
const configReadResponse = z.object({
  layers: z.array(
    z.object({
      name: z.object({ type: z.string(), file: z.string().optional(), dotCodexFolder: z.string().optional() }).catchall(z.unknown()),
      config: z.record(z.string(), z.unknown()),
      disabledReason: z.string().nullish(),
    }),
  ),
});

/** 層の folder が在るか。ENOENT だけが「無い」で、他の失敗は folder を名指して投げる(ADR 0358 決定4 追記: fail-closed)。 */
function statsAsPresent(folder: string, statFolder: (folder: string) => unknown): boolean {
  try {
    statFolder(folder);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`config layer folder ${folder} could not be read: ${String(error)}`);
  }
}

/** `config/read` と `configRequirements/read` の `result` を観測へ写す(ADR 0358 決定4)。`requirements` の欄が無ければ投げる。
 *  `statFolder` は層の folder の stat —— probe は `statSync` を渡し、テストは差し替えて実機の `/etc/codex` を読まない。 */
export function observedConfigLayers(
  configRead: unknown,
  requirementsRead: unknown,
  statFolder: (folder: string) => unknown,
): Pick<CodexCapabilityObservation, "configLayers" | "requirements"> {
  if (!requirementsRead || typeof requirementsRead !== "object" || !("requirements" in requirementsRead)) {
    throw new Error("configRequirements/read returned no requirements field");
  }
  return {
    configLayers: configReadResponse.parse(configRead).layers.map(({ name: { type, file, dotCodexFolder, ...rest }, config, disabledReason }) => {
      // ADR 0358 決定4 追記: 層の単位は folder —— agents / rules ほかは `file` の親から読まれる
      const path = file ?? dotCodexFolder ?? null;
      const folder = file !== undefined ? dirname(file) : dotCodexFolder ?? null;
      const identity = Object.entries(rest).filter(([, value]) => typeof value === "string").map(([key, value]) => `${key} ${value}`).join(", ");
      return {
        type,
        path,
        folder,
        identity: folder === null && identity !== "" ? identity : null,
        empty: Object.keys(config).length === 0,
        folderPresent: folder !== null && statsAsPresent(folder, statFolder),
        disabledReason: disabledReason ?? null,
      };
    }),
    requirements: requirementsRead.requirements,
  };
}

/** symlink の綴り違い(macOS の /var → /private/var)を畳む。解けない path は誰とも一致させない(fail-closed)。 */
function comparablePath(path: string): string | null {
  const result = resolveForComparison(path);
  return "resolved" in result ? result.resolved : null;
}

/** ADR 0358 決定4: 盤面が渡す config 層の列挙 —— 内容を持ってよい層の type と、その層が盤面のものである条件。`sessionFlags` は盤面の
 *  `-c`、`user` は file が盤面所有の `CODEX_HOME/config.toml` のときだけ(Codex 自身が trust を書くので内容は問わない)。
 *  user 層の folder も同じ所有で覆う(追記): `--ignore-user-config` は user 層を stack に残すので `CODEX_HOME/agents` は載るが、
 *  `CODEX_HOME` は盤面所有で worker は書けない。適合試験の config 層の行も、実物がこの type を報告することをここから照らす。 */
export const ENUMERATED_CONFIG_LAYERS: ReadonlyMap<string, (path: string | null, codexHome: string) => boolean> = new Map([
  ["sessionFlags", () => true],
  [
    "user",
    (path: string | null, codexHome: string) => {
      const reported = path === null ? null : comparablePath(path);
      return reported !== null && reported === comparablePath(join(codexHome, "config.toml"));
    },
  ],
]);

/** 列挙の外で内容を持つ層を `type (folder)` で拾う。内容は `config` か folder の存在(ADR 0358 決定4 追記)。悪い type を数える
 *  denylist ではないので、未知の type も無効化された層も内容があれば拾う。 */
function layersOutsideEnumeration(layers: readonly CodexConfigLayer[], codexHome: string): string[] {
  return layers
    .filter((layer) => (!layer.empty || layer.folderPresent) && !ENUMERATED_CONFIG_LAYERS.get(layer.type)?.(layer.path, codexHome))
    .map((layer) => {
      const notes = [layer.folder ?? layer.identity, layer.disabledReason && `disabled: ${layer.disabledReason}`].filter(Boolean);
      return notes.length === 0 ? layer.type : `${layer.type} (${notes.join(", ")})`;
    });
}

/** requirements のうち null でも盤面自身の `-c` の形でもない key を `key: value` で名指す。null と `{}` は空。vendor の「制限にしか
 *  使えない」という主張で例外にしない(ADR 0358 決定4)ので、未知の key も値があれば拾う。 */
export function requirementsOutsideBoard(requirements: unknown): string[] {
  if (requirements === null) return [];
  if (typeof requirements !== "object" || Array.isArray(requirements)) return [JSON.stringify(requirements)];
  return Object.entries(requirements)
    .filter(([key, value]) =>
      value !== null && !(Object.hasOwn(BOARD_REQUIREMENTS, key) && JSON.stringify(value) === JSON.stringify(BOARD_REQUIREMENTS[key]))
    )
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
}

/** 期待と観測の差だけを言う(全量は並べない —— 面の全行を並べた表は Quarantine 画面では読めない)。 */
function featureDrift(observed: Readonly<Record<string, string>>): string[] {
  const names = [...new Set([...Object.keys(CODEX_FEATURE_SNAPSHOT), ...Object.keys(observed)])].sort();
  return names
    .filter((name) => CODEX_FEATURE_SNAPSHOT[name] !== observed[name])
    .map((name) =>
      `${name} (expected ${CODEX_FEATURE_SNAPSHOT[name] ?? "absent"}, observed ${observed[name] ?? "absent"})`
    );
}

export type CodexCapabilityProbe = () => Promise<CodexCapabilityObservation>;

/** Version pin + measured #195 surface contract. Any drift closes Codex only.
 *  `pinnedVersion` は version 行の差し替え口で、渡すのは版上げの適合試験だけ(#1385)。 */
export async function checkCodexCapability(
  probe: CodexCapabilityProbe,
  codexHome: string,
  pinnedVersion = CODEX_CLI_VERSION,
): Promise<ContainmentCapability> {
  const read = await tryReadAsync("codexCapability", probe);
  if (!read.ok) {
    return {
      available: false,
      // ADR 0537 決定2: canary は破れの証拠も例外で返すので、投げたことだけでは観測不能に数えない
      ...(read.reason instanceof NoAnswerError && { unobservable: true as const }),
      reason: `Codex containment preflight failed: ${String(read.reason)}`,
    };
  }
  const observed = read.value;
  const mismatch = (
    [
      ["version", [pinnedVersion], [observed.cliVersion]],
      // ADR 0358 決定4: host の層は hook・skill も乱しうるので、層の名前で先に言う
      ["config layer", [], layersOutsideEnumeration(observed.configLayers, codexHome)],
      ["requirements", [], requirementsOutsideBoard(observed.requirements)],
      ["skill", [], observed.skills],
      // 盤面が Codex に登録されていることを要求する hook —— probe が渡した placeholder の宣言と同じ1つの表から。並びは版の観測に
      // すぎないので、整列して多重集合として比べる(欠けも余りも不一致のまま)
      ["hook", sortedHooks(hookRegistrations(placeholderHooks(codexHome))), sortedHooks(observed.hooks)],
      ["worker user prompt", [CODEX_PROMPT_MARKER], observed.workerPrompts],
      ["agents.md", [], observed.agentsMdLayer],
    ] as const
  ).find(([, expected, actual]) => JSON.stringify(expected) !== JSON.stringify(actual));
  if (mismatch) {
    return {
      available: false,
      reason:
        `Codex containment preflight ${mismatch[0]} mismatch: expected ` +
        `${JSON.stringify(mismatch[1])}, observed ${JSON.stringify(mismatch[2])}` +
        (mismatch[0] === "hook" && observed.hookDiagnostics.length > 0
          ? `; vendor diagnostics: ${observed.hookDiagnostics.join("; ")}`
          : ""),
    };
  }
  const drift = featureDrift(observed.features);
  return drift.length > 0
    ? { available: false, reason: `Codex containment preflight feature mismatch: ${drift.join(", ")}` }
    : { available: true };
}

function toml(value: unknown): string {
  return JSON.stringify(value);
}

function tomlInline(value: Record<string, unknown>): string {
  return `{${Object.entries(value)
    .map(([key, entry]) =>
      `${toml(key)}=${entry && typeof entry === "object" ? tomlInline(entry as Record<string, unknown>) : toml(entry)}`
    )
    .join(",")}}`;
}

/** ADR 0157 決定2・3: Codex の委譲先は subagent。Workflow tool に当たる機構は無いので禁止の段落は出さない。
 *  最終段落に続く `fork_turns` の1文は Codex 固有の追記(ADR 0134 決定4)。`verbs` は task ごとの verb の差し替え(ADR 0247 決定3 / ADR 0253 決定5)。 */
function codexDoctrine(verbs: TaskVerbSwap): string {
  return `${boardDoctrine({ delegate: "a subagent", workflow: false }, verbs)} ` +
    "Spawn subagents with fork_turns: \"none\"; this session keeps no rollout, so forking the parent thread's history always fails.";
}

/** ADR 0464 決定1・2: read-only 保証を運ぶ type で、checkout の根の直下に今在る entry の path(read に束縛する行)。symlink は飛ばす ——
 *  Codex は symlink への read を与えると起動しない。盤面が checkout に書き終えた後に1度だけ読み、封じ込めの観測と spawn に同じ行を渡す
 *  (ADR 0259 決定3)。preflight と `scripts/emit-sandbox-settings.ts` も同じここから取る。UTF-8 で綴れない名前は投げる —— 置換文字の
 *  行は在らない path を名指し、実物の entry を束縛しないまま書ける根に残す(fail closed、呼び手が spawn の失敗に落とす)。 */
export function checkoutRootReads(taskType: Task["type"], workspace: string): string[] {
  if (!carriesReadOnly(taskType)) return [];
  // Dirent の種別は lstat と同じく symlink を辿らない
  return readdirSync(workspace, { withFileTypes: true, encoding: "buffer" })
    .filter((entry) => !entry.isSymbolicLink())
    .map((entry) => {
      const name = entry.name.toString("utf8");
      if (!Buffer.from(name, "utf8").equals(entry.name)) {
        throw new Error(`the checkout root ${workspace} has an entry whose name is not valid UTF-8 (${JSON.stringify(name)}); the board cannot bind it read-only`);
      }
      return join(workspace, name);
    })
    .sort();
}

/** read-only 保証を運ばない type と運ぶ type(ADR 0464)の、worker の permission profile。 */
export type WorkerProfile = "work" | "review";
/** `permissionConfig` が宣言し、`codex sandbox -P` が選ぶ profile の名前。 */
const permissionProfileName = (taskType: Task["type"]) => (carriesReadOnly(taskType) ? "tidepool-review" : "tidepool-work");

export function permissionConfig(
  taskType: Task["type"],
  workspace: string,
  taskTemp: string,
  executable: string,
  allowedDomains: readonly string[],
  /** ADR 0273 決定2: cwd の外で読みだけ開ける checkout —— interview の root の実環境と開ける面接室。 */
  readPaths: readonly string[],
  /** ADR 0464 決定1: `checkoutRootReads` の行。read-only 保証を運ぶ type にだけ載る。 */
  rootReads: readonly string[],
): string[] {
  const review = carriesReadOnly(taskType);
  const name = permissionProfileName(taskType);
  const parent = review ? ":read-only" : ":workspace";
  const dotGit = join(workspace, ".git");
  const filesystem = {
    ":root": "deny",
    ":minimal": "read",
    ":slash_tmp": "deny",
    ":workspace_roots": { ".": "write" },
    [workspace]: "write",
    // ADR 0464 決定1: 書けるのは spawn の時点で根に無かったものだけ。.git も根の entry としてここで read に束縛される
    ...(review && Object.fromEntries(rootReads.map((path) => [path, "read"]))),
    // issue #849: Linux の sandbox は書ける root 直下の .git を ro で重ねるので、work は明示して書けるようにする(review は上の read の
    // まま、ADR 0464 決定1)。hooks と config は Claude 側の床と同じく読むだけ(ADR 0033)。macOS ではこの入れ子の read が効かないが、
    // ネイティブ macOS は worker を拾わない(ADR 0100 決定6)ので床の問いは Linux にしか立たない(#860)
    ...(!review && {
      [dotGit]: "write",
      [join(dotGit, "hooks")]: "read",
      [join(dotGit, "config")]: "read",
    }),
    ...Object.fromEntries(readPaths.map((path) => [path, "read"])),
    [taskTemp]: "write",
    // ADR 0520 決定2: 盤面の node は binary の dir だけ(hook が起こす)、道具立ての node は dir ごと(`bin/npm` は `../lib` への symlink)
    [dirname(process.execPath)]: "read",
    [TOOLCHAIN_NODE_DIR]: "read",
    [dirname(executable)]: "read",
    "/Library/Developer/CommandLineTools/usr/bin": "read",
    "/System/Library/OpenSSL": "read",
  };
  const network = {
    enabled: true,
    // ADR 0072 決定1: workspace の allowed_domains。文法は registry が検証済み
    domains: Object.fromEntries([...allowedDomains, "127.0.0.1"].map((domain) => [domain, "allow"])),
    // ADR 0517 決定1: unix_sockets は書かない —— path を持つ unix socket を開けると Harness の messaging socket に繋げる
    allow_local_binding: true,
  };
  return [
    `default_permissions=${toml(name)}`,
    `permissions.${name}.extends=${toml(parent)}`,
    `permissions.${name}.workspace_roots=${tomlInline({ [taskTemp]: true })}`,
    `permissions.${name}.filesystem=${tomlInline(filesystem)}`,
    `permissions.${name}.network=${tomlInline(network)}`,
  ];
}

/** 許可ドメインへの egress を濾す proxy を起こす1行。これが無いと permission profile の network は何も解決しない
 *  (0.163.0 で実測、#696)。worker の spawn と、それを写す試験(適合試験の到達の行・面接室 canary)が同じここから取る。 */
export const NETWORK_PROXY_CONFIG = "features.network_proxy=true";
/** 盤面の worker MCP の、Codex の設定での server 名。 */
export const BOARD_MCP_SERVER = WORKER_MCP_SERVER;
/** Codex が MCP server `server` の tool を置く名前空間(下の directOnlyCodeMode の読み)。 */
export const mcpNamespace = (server: string) => `mcp__${server}`;
/** ADR 0467 決定3: MCP server `server` の tool を、記述と一緒に渡る直接の function tool に固定し(deferred にも exec の中にも置かない)、
 *  feature `code_mode` は閉じたままにする(ADR 0135 決定1)。rust-v0.163.0 の読み: 欄は feature の table にしか無く
 *  (`features/src/feature_configs.rs` の `CodeModeConfigToml`)、table の `enabled` が feature の値になる(`features/src/lib.rs` の
 *  `FeatureToml::enabled`)。名前空間は `mcp__` + server 名で、末尾に区切りは無く(`codex-mcp/src/rmcp_client.rs` と `tools.rs` の
 *  `callable_namespace_with_prefix` —— `non_prefixed_mcp_tool_names` を閉じている間)、完全一致で引く(`core/src/tools/spec_plan.rs`)。 */
export const directOnlyCodeMode = (server: string) =>
  `features.code_mode={enabled=false,direct_only_tool_namespaces=${toml([mcpNamespace(server)])}}`;
/** 面に出す tool と、その直接呼びの応答の上限。上限が無いと model metadata の `truncation_policy` が決める(rust-v0.163.0 の
 *  `core/src/tools/handlers/mcp.rs`)ので、ADR 0467 決定3 で外し、ADR 0195 決定2 の実効上限に揃える。
 *  `tools.<name>` の鍵は名前空間を付けない MCP の tool の名前(`codex-mcp/src/binding.rs` の `output_token_limit`)。 */
export const exposedToolsConfig = (server: string, tools: readonly string[]) => [
  `mcp_servers.${server}.enabled_tools=${toml(tools)}`,
  ...tools.map((tool) => `mcp_servers.${server}.tools.${tool}.output_token_limit=${CODEX_OUTPUT_TOKEN_LIMIT}`),
];
/** worker が繋ぐ MCP server 1つと、そこから面に出す tool。代理サーバ(ADR 0327 決定1)はこれだけ —— 上流の故障で盤面へ報告できる worker を
 *  止めないよう `required` にしない。 */
const mcpServerConfig = (server: string, url: string, tools: readonly string[]) => [
  `mcp_servers.${server}.url=${toml(url)}`,
  ...exposedToolsConfig(server, tools),
  // ADR 0129 決定1: 答える人の居ない exec では承認の問いは Cancel にしかならない。verb の権限は盤面側が縛る(代理の tool も —— ADR 0327 の帰結)
  `mcp_servers.${server}.default_tools_approval_mode="approve"`,
];
/** worker が繋ぐ盤面の MCP と、そこから面に出す verb。spawn と、版上げの記述の到達の検査(scripts/tool-description-reach.ts)が読む。 */
export function boardMcpConfig(mcpUrl: string, enabledTools: readonly string[]): string[] {
  return [
    ...mcpServerConfig(BOARD_MCP_SERVER, mcpUrl, enabledTools),
    // ADR 0331 決定6: 盤面へ報告できない worker は最初のターンの前に止める
    `mcp_servers.${BOARD_MCP_SERVER}.required=true`,
  ];
}
/** ADR 0098 決定3: rust-v0.174.0 の exec は root の `--ask-for-approval never` を写さず、既定の on-request で走る(#4036 の実測)。
 *  worker と同じ形の exec はみなこれを渡す。 */
export const APPROVAL_NEVER = 'approval_policy="never"';
/** 閉じる名前は導出する(ADR 0135 決定1): snapshot の全名 − 開ける名前 − `=false` が届かない名前。
 *  既定が false のものにも明示的に閉じる値を渡す。値は `=false` で、`code_mode` だけは欄を運ぶ table の `enabled=false`
 *  (ADR 0467 決定3 —— 同じ key は1度しか書けない)。開ける側を `-c` に書かないのは、それが版の宣言に当たるからである(ADR 0134 決定2)。 */
export function closedSurfaceConfig(): string[] {
  const stays = new Set<string>([...OPEN_FEATURES, ...UNSETTABLE_FEATURES]);
  return [
    NETWORK_PROXY_CONFIG,
    ...Object.keys(CODEX_FEATURE_SNAPSHOT)
      .filter((name) => !stays.has(name))
      .map((name) => (name === "code_mode" ? directOnlyCodeMode(BOARD_MCP_SERVER) : `features.${name}=false`)),
    'web_search="disabled"',
    "tools.web_search=false",
    "project_doc_max_bytes=0",
    APPROVAL_NEVER,
  ];
}

const DENY = `const deny = reason => process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:reason}}));`;

/** ADR 0465 決定2: harness 自身の git は sandbox の外で走る —— この env で checkout を repo として開けなくする。worker の shell には
 *  spawnConfig の `shell_environment_policy.exclude` で戻さない。 */
export const HARNESS_ONLY_ENV = { GIT_DIR: "/nonexistent" } as const;

/** worker のコマンドが受け取る env の方針(spawnConfig の `shell_environment_policy`): `HARNESS_ONLY_ENV` は戻さず(ADR 0465 決定2)、
 *  `HOME` は task temp の下(ADR 0518 決定1)—— Codex 本体の `HOME` は env のまま(hook も継ぐ)。 */
export const commandEnvPolicy = (taskTemp: string) => ({ exclude: Object.keys(HARNESS_ONLY_ENV), set: { HOME: commandHome(taskTemp) } });

// ADR 0465 決定2: 下の hook(node)は HARNESS_ONLY_ENV を継ぐ —— git を撃たないことが前提
/** Board-owned hook: deny a Tidepool MCP call that carries a subagent identifier.
 * The main thread omits `agent_id` entirely, so presence of the key — not its truthiness —
 * is the gate. Parsing failures deny too; an unenforced hook must never fail open. */
const MAIN_THREAD_HOOK = `import { readFileSync } from "node:fs";
${DENY}
try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (input.hook_event_name !== "PreToolUse") throw new Error("unexpected hook event " + input.hook_event_name);
  if (String(input.tool_name).startsWith("mcp__tidepool__") && "agent_id" in input) deny("Tidepool board verbs are main-thread only");
} catch (error) { deny("Tidepool hook failed closed: " + String(error)); }
`;

/** Board-owned hook: append the hook input as one line to the ledger named by argv[2] — the session's child-operation ledger the
 * running-subagent gate reads (ADR 0452 決定3), or its Hook ledger the Episode projection reads (ADR 0469 決定1). A PreToolUse it cannot
 * record is denied, so no unrecorded call starts; other events cannot be stopped. Unparseable input is recorded as an unreadable line,
 * so the readers close or count it instead of skipping it. The parent's own PreModelRequest is not recorded: no matcher tells it from a
 * subagent's, and its line would close the gate on a session that has no subagent (ADR 0547 決定3). A ledger that reached argv[3] bytes
 * takes no more lines: the board observes the same size and reclaims the session (ADR 0477 決定3). */
const LEDGER_HOOK = `import { appendFileSync, readFileSync, statSync } from "node:fs";
${DENY}
let event;
let line;
try {
  const raw = readFileSync(0, "utf8");
  try {
    const input = JSON.parse(raw);
    event = input.hook_event_name;
    if (event === "PreModelRequest" && !("agent_id" in input)) process.exit(0);
    line = JSON.stringify(input);
  } catch { line = JSON.stringify(raw); }
  const [ledger, limit = "Infinity"] = process.argv.slice(2);
  if ((statSync(ledger, { throwIfNoEntry: false })?.size ?? 0) >= Number(limit)) throw new Error("the ledger takes no more lines");
  appendFileSync(ledger, line + "\\n");
} catch (error) {
  if (event === undefined || event === "PreToolUse") deny("Tidepool could not record this tool call: " + String(error));
}
`;

const hookScriptPath = (codexHome: string, name: string) => join(codexHome, "tidepool-hooks", name);

/** preflight と spawn が並行に書き直すので、走っている hook が書きかけの script を読まないよう rename で置き換える。中身は session に
 *  依らない —— session ごとの台帳はコマンドの引数で渡す。台帳の dir もここで作る。 */
export function installBoardHooks(codexHome: string): void {
  mkdirSync(join(codexHome, "tidepool-hooks"), { recursive: true });
  mkdirSync(codexLedgerDir(codexHome), { recursive: true });
  for (const [name, text] of [["main-thread-mcp.mjs", MAIN_THREAD_HOOK], ["ledger.mjs", LEDGER_HOOK]] as const) {
    const path = hookScriptPath(codexHome, name);
    const staged = `${path}.${process.pid}.tmp`;
    writeFileSync(staged, text);
    renameSync(staged, path);
  }
}

/** 盤面が Codex に宣言する hook の1つ。 */
export interface BoardHook {
  event: "PreToolUse" | "PostToolUse" | "SubagentStart" | "SubagentStop" | "PreModelRequest";
  matcher: string | null;
  command: string;
}

/** 盤面の hook の宣言の表。`-c` の宣言と preflight が期待する登録はここから導く(ADR 0130 決定3)。盤面 verb の門(ADR 0130 決定1)、
 *  子の操作と子の model への要求を session の子の操作の台帳(`subagentLedger`)に書く hook(ADR 0452 決定3 / ADR 0547 決定3)、
 *  stdout が落とす呼び出しの出所として Bash と apply_patch を session の Hook の台帳(`hookLedger`)に書く hook(ADR 0469 決定1)。`limit` は台帳1つの大きさの上限(ADR 0477 決定3)——
 *  無いのは、session の無い preflight と検査だけ。Codex は command を `$SHELL -lc` で走らせる(rust-v0.163.0 の `build_command`)。 */
export function boardHooks(codexHome: string, subagentLedger: string, hookLedger: string, limit?: number): BoardHook[] {
  const ledgerCommand = (path: string) => boardNodeCommand(hookScriptPath(codexHome, "ledger.mjs"), path, ...(limit === undefined ? [] : [String(limit)]));
  return [
    { event: "PreToolUse", matcher: BOARD_HOOK_MATCHER, command: boardNodeCommand(hookScriptPath(codexHome, "main-thread-mcp.mjs")) },
    { event: "PreToolUse", matcher: CHILD_OPERATION_MATCHER, command: ledgerCommand(subagentLedger) },
    { event: "PreToolUse", matcher: HOOK_LEDGER_MATCHER, command: ledgerCommand(hookLedger) },
    { event: "PostToolUse", matcher: CHILD_OPERATION_MATCHER, command: ledgerCommand(subagentLedger) },
    { event: "PostToolUse", matcher: HOOK_LEDGER_MATCHER, command: ledgerCommand(hookLedger) },
    { event: "SubagentStart", matcher: null, command: ledgerCommand(subagentLedger) },
    { event: "SubagentStop", matcher: null, command: ledgerCommand(subagentLedger) },
    { event: "PreModelRequest", matcher: null, command: ledgerCommand(subagentLedger) },
  ];
}

/** preflight と検査の placeholder の Hook の台帳。読む session は無い。spawn の封じ込めの観測もここを宣言する —— session の台帳の名前は
 *  worker_spawned の id から来て(ADR 0469 決定2)、観測はその event より前に撃つ。 */
const placeholderHookLedger = (codexHome: string) => join(codexLedgerDir(codexHome), "placeholder.hooks.jsonl");

/** preflight と検査の placeholder の宣言。この台帳を読む session は無い。 */
const placeholderHooks = (codexHome: string) => boardHooks(codexHome, join(codexLedgerDir(codexHome), "placeholder.jsonl"), placeholderHookLedger(codexHome));

/** 門の宣言。同じ event の hook は1つの値にまとめる —— 同じ key の `-c` を2つ渡すと後のものが前のものを置き換える。 */
function hookConfig(hooks: readonly BoardHook[]): string[] {
  const events = [...new Set(hooks.map((hook) => hook.event))];
  return [
    "features.hooks=true",
    ...events.map((event) =>
      `hooks.${event}=[${hooks
        .filter((hook) => hook.event === event)
        .map(({ matcher, command }) => `{${matcher === null ? "" : `matcher=${toml(matcher)},`}hooks=[{type="command",command=${toml(command)}}]}`)
        .join(",")}]`
    ),
  ];
}

/** 宣言が `hooks/list` に現れる形(#4119 の実測: event は lowerCamel、matcher 無しは null、command は宣言の文字列そのまま)。 */
function hookRegistrations(hooks: readonly BoardHook[]): CodexHookRegistration[] {
  return hooks.map(({ event, matcher, command }) => ({ event: event[0]!.toLowerCase() + event.slice(1), matcher, enabled: true, source: "sessionFlags", command }));
}

function sortedHooks(hooks: readonly CodexHookRegistration[]): CodexHookRegistration[] {
  return hooks.map((hook) => JSON.stringify(hook)).sort().map((hook) => JSON.parse(hook));
}

const FORCED_LOGIN = "chatgpt";
/** ChatGPT 認証だけを使う(ADR 0098 決定3)。spawn と、版上げの適合試験の skill の閉鎖の行の exec と config 層の行が読む。
 *  preflight は同じ値を requirements の盤面自身の形として読む。 */
export const FORCED_LOGIN_METHOD = `forced_login_method=${toml(FORCED_LOGIN)}`;

/** ADR 0358 決定4: 盤面自身の `-c` が requirements に現れる形。`forced_login_method`(ADR 0098 決定3)は `allowedLoginMethods` として
 *  報告される(0.163.0 で実測)。 */
const BOARD_REQUIREMENTS: Readonly<Record<string, unknown>> = { allowedLoginMethods: [FORCED_LOGIN] };

/** worker の `codex exec` の flag のうち hook に依らないもの。spawn と、版上げの適合試験の skill の閉鎖の行の exec が読む。 */
export const WORKER_EXEC_FLAGS = ["--ephemeral", "--ignore-user-config", "--ignore-rules", "--strict-config"] as const;

/** 渡した path をすべて閉じる `skills.config`(ADR 0259 決定2)。scope は問わない。 */
export function closedSkillsConfig(paths: readonly string[]): string {
  return `skills.config=[${paths.map((path) => `{path=${toml(path)},enabled=false}`).join(",")}]`;
}

/** worker の spawn に渡す設定の組み立て。preflight は同じここから placeholder で組み、
 *  `--strict-config` の app-server に読ませる(ADR 0142 決定2)。版上げの適合試験の env 分離の行も、`workerEnv` と一緒にここから組む(ADR 0465 決定4)。 */
export function spawnConfig(input: {
  taskType: Task["type"];
  effort: string;
  mcpUrl: string;
  enabledTools: readonly string[];
  /** この spawn が tidepool と並べて宣言する代理サーバ(ADR 0327 決定1)。 */
  proxied?: readonly (ProxiedGrant & { url: string })[];
  workspace: string;
  allowedDomains: readonly string[];
  /** ADR 0273 決定2: interview の root が読みだけ開ける checkout。 */
  readPaths?: readonly string[];
  /** ADR 0464 決定1: `checkoutRootReads` の行。 */
  rootReads: readonly string[];
  taskTemp: string;
  executable: string;
  /** `closedSkillsConfig()` の1行 —— Codex 自身の列挙から作る(ADR 0259 決定2)。 */
  skills: string;
  hooks: readonly BoardHook[];
}): string[] {
  return [
    `model_reasoning_effort=${toml(input.effort)}`,
    'developer_instructions=""',
    ...permissionConfig(input.taskType, input.workspace, input.taskTemp, input.executable, input.allowedDomains, input.readPaths ?? [], input.rootReads),
    ...closedSurfaceConfig(),
    FORCED_LOGIN_METHOD,
    ...boardMcpConfig(input.mcpUrl, input.enabledTools),
    ...(input.proxied ?? []).flatMap(({ server, url, tools }) => mcpServerConfig(server, url, tools)),
    // ADR 0134 決定3: この key は版に依らず効く —— 絞るのではなく本数の意味を固定する
    "agents.max_concurrent_threads_per_session=3",
    `shell_environment_policy.exclude=${toml(commandEnvPolicy(input.taskTemp).exclude)}`,
    `shell_environment_policy.set=${tomlInline(commandEnvPolicy(input.taskTemp).set)}`,
    input.skills,
    ...hookConfig(input.hooks),
  ];
}

export function configArgs(config: readonly string[]): string[] {
  return config.flatMap((entry) => ["-c", entry]);
}

/** worker の `codex exec` の argv。spawn・Worker MCP 到達性の probe・版上げの適合試験の exec の行が同じここから取る(ADR 0519 決定1)。 */
export function workerExecArgs(workspace: string, config: readonly string[], model?: string): string[] {
  return [
    "--ask-for-approval", "never",
    "exec", "--json", ...WORKER_EXEC_FLAGS, "--dangerously-bypass-hook-trust",
    "-C", workspace,
    ...(model === undefined ? [] : ["-m", model]),
    ...configArgs(config),
  ];
}

// 封じ込め能力 preflight の上限。超えたときの答えが tool-surface probe と同じ封じ込めの観測不能
// (ADR 0537 決定2)なので値も同じにする。
const CODEX_PREFLIGHT_LIMIT_MS = 60_000;
const PREFLIGHT_KIND = "Codex containment preflight";

/** preflight の1回を Board call の口に通す(ADR 0136 決定2)。cwd は検査ごとの使い捨てのディレクトリで、
 *  workspace の checkout ではない(ADR 0259 決定4)ので、回収済み観測は待たない(ADR 0136 決定5)。 */
async function runFile(
  call: BoardCall,
  command: string,
  args: readonly string[],
  /** `noAnswerExit` は、command 自身が答えを出す前に打ち切ったことを言う exit code。 */
  options: { cwd: string; env: NodeJS.ProcessEnv; noAnswerExit?: number },
): Promise<string> {
  const output = await call(
    {
      kind: PREFLIGHT_KIND,
      harness: "codex",
      command,
      args: [...args],
      cwd: options.cwd,
      env: options.env,
      limitMs: CODEX_PREFLIGHT_LIMIT_MS,
    },
    readOutput,
  );
  if (!output) throw new NoAnswerError(`${command} ${args[0]} did not complete (limit, spawn failure, or no container)`);
  if (output.exitCode !== 0) {
    // ADR 0537 決定2: 答えを出さずに終わったのは signal での終了(exit code が無い)と自身の打ち切りだけ。ほかの exit は破れの証拠でありうる
    const ErrorClass = output.exitCode === null || output.exitCode === options.noAnswerExit ? NoAnswerError : Error;
    // `code` は `execFile` の失敗と同じ欄 —— 版の読みの分類(`versionAnswer`)が読む
    throw Object.assign(new ErrorClass(`${command} ${args[0]} exited ${output.exitCode}${output.stderr ? `: ${output.stderr.trim()}` : ""}`), { code: output.exitCode });
  }
  return output.stdout;
}

/** `cwds` には workspace の実体の path を、キャッシュは使わずに読み直す(ADR 0259 決定2)。 */
export function skillsListRequest(workspace: string) {
  return { method: "skills/list", params: { cwds: [workspace], forceReload: true } };
}

/** workspace の skill を Codex 自身に列挙させ、返った path をすべて閉じる1行を返す(ADR 0259 決定2)。
 *  app-server は `command` が空の新しい cwd で起こす(ADR 0206)。失敗は投げる(決定6)。 */
async function enumerateSkills(
  command: CodexCliCommand,
  executable: string,
  env: NodeJS.ProcessEnv,
  workspace: string,
): Promise<string> {
  const [listed] = await callAppServer(command, executable, env, [], [skillsListRequest(workspace)]);
  return closedSkillsConfig(listedSkillPaths(listed, [workspace]));
}

/** 列挙・観測そのものの失敗の文面(ADR 0259 決定6)。worker の起動の spawn_failed と回答時の拒否が同じ文で言う。 */
const SKILL_CHECK_FAILED =
  "Codex skills/list failed while the board enumerated or observed this workspace's skills, " +
  "so it could not decide or confirm which skills are closed";

/** (codex, workspace) の組の検査(ADR 0259 決定1・3・5 / ADR 0337 決定2・3): 列挙 → allowlist の解決 → `列挙 − 解決` を閉じた spawn の
 *  設定を `--strict-config` で当てた `skills/list` が、許した path の外をすべて `enabled: false` と答えるか。返す翻訳の許可は解決 ∩ 観測で
 *  有効と答えた集合で、その `deny` は `列挙 − 許可`。worker の起動は agent の allowlist と本文だけ marker の spawn の設定(ADR 0259 追記)で、
 *  回答時の検査と版上げの適合試験の skill の閉鎖の行(#1940)は `[]`(列挙の全部を閉じる placeholder)で、同じこれを撃つ。
 *  `config` は翻訳から設定を組む(閉じる行は `closedSkillsConfig(translation.deny)`)。列挙・観測そのものの失敗は投げる(決定6)。 */
export async function codexWorkspaceContainment(options: {
  call: BoardCall;
  executable: string;
  env: NodeJS.ProcessEnv;
  /** 実体の path(realpath 済み)。 */
  workspace: string;
  allowlist: readonly string[];
  config: (translation: CodexSkillTranslation) => string[];
  /** spawn の前の検査だけが渡す継続の門(#1973): 列挙の間に session が終わっていれば観測の Board call を撃たずに投げる。 */
  live?: () => boolean;
  /** `workspace` が使い捨ての checkout —— 検査の後で消える番地を理由に残さず、中の skill は repository の root からの path で言う(ADR 0379 決定2)。 */
  throwaway?: boolean;
  /** spawn の `HOME` に置き終えた解錠の列の写し。列挙・観測の `env` はその `HOME` を載せる(ADR 0510 決定2)。 */
  copies?: CodexSkillCopies;
}): Promise<{ translation: CodexSkillTranslation; capability: ContainmentCapability; observed: unknown; unclosedPaths: string[] }> {
  const through = (kind: string) => codexCommandThrough(options.call, kind, CODEX_PREFLIGHT_LIMIT_MS);
  const [listed] = await callAppServer(through("Codex skill enumeration"), options.executable, options.env, [], [skillsListRequest(options.workspace)]);
  const resolved = translateCodexSkills({ allowlist: options.allowlist, listed, workspace: options.workspace, copies: options.copies });
  if (options.live?.() === false) throw new Error("the session ended during Codex skill enumeration");
  const config = options.config(resolved);
  const [observed] = await callAppServer(
    through("Codex skill observation"),
    options.executable,
    options.env,
    ["--strict-config", ...configArgs(config)],
    [skillsListRequest(options.workspace)],
  );
  const unclosed = unclosedSkills(observed, [options.workspace], new Set(Object.values(resolved.paths)));
  const shown = (path: string) => (options.throwaway && path.startsWith(`${options.workspace}${sep}`) ? relative(options.workspace, path) : path);
  const enabled = unclosed.map((skill) => skillLabel({ name: skill.name, path: shown(skill.path) }));
  const translation = translateCodexSkills({ allowlist: options.allowlist, listed, workspace: options.workspace, observed, copies: options.copies });
  return {
    translation,
    observed,
    unclosedPaths: unclosed.map((skill) => skill.path),
    capability: enabled.length === 0
      ? { available: true }
      : {
          available: false,
          reason:
            `Under the board's closed skills.config, Codex still reports these skills enabled: ${enabled.join(", ")}. ` +
            "The board permits none of these and disabled every one skills/list returned for this workspace, so it cannot " +
            "close them itself — find where Codex loads them from and remove or disable them there",
        },
  };
}

/** ADR 0337 決定5: Codex はモデル自身が sandbox の中で SKILL.md を `cat` するので、同梱 skill を許した設定に限り `.system` の dir を読ませる。
 *  `CODEX_HOME` の root は `auth.json` を持つので開けず、`user` scope の skill は `.system` の兄弟なので読めないまま。 */
function bundledSkillReads(codexHome: string, translation: CodexSkillTranslation): string[] {
  // 他の filesystem の行と同じく実体の綴りで書く(issue #864)
  return translation.permitted.some((name) => translation.host.includes(name)) ? [join(realpathSync(codexHome), "skills", ".system")] : [];
}

/** Resolve once at composition time. Worker spawn uses the returned absolute path,
 * so a narrower child PATH cannot turn an observed CLI into ENOENT.
 * 見つかった場合に返すのは symlink を解いた実体のパス —— sandbox が exec するのは実体なので、
 * `permissionConfig()` が read を与える `dirname()` も実体側でなければ届かない(issue #646)。 */
export function resolveCodexExecutable(searchPath = process.env.PATH ?? ""): { executable: string; onPath: boolean } {
  const directories = searchPath.split(delimiter).filter(Boolean);
  for (const directory of directories) {
    const candidate = resolve(directory, "codex");
    try {
      accessSync(candidate, fsConstants.X_OK);
      return { executable: realpathSync(candidate), onPath: true };
    } catch {
      // Keep searching the declared PATH.
    }
  }
  // Preserve the absolute-path invariant even when absent. `onPath: false` makes
  // the preflight name the absence instead of this synthetic path (#683).
  return { executable: resolve(directories[0] ?? "/usr/local/bin", "codex"), onPath: false };
}

/** `codex debug prompt-input` の出力から、`<skills_instructions>` の `### Available skills` に
 *  載った skill 名を集める。節が無ければ `[]` —— 期待値も `[]` なので、パースの静かな失敗は
 *  skill を有効にした実物 fixture のテストだけが捕まえる(issue #699)。 */
export function observedSkills(promptInput: string): string[] {
  const messages = JSON.parse(promptInput) as Array<{
    content?: Array<{ type?: string; text?: string }>;
  }>;
  const instructions = messages
    .flatMap((message) => message.content ?? [])
    .map((item) => item.text ?? "")
    .find((text) => text.includes("<skills_instructions>"));
  if (!instructions) return [];
  const available = instructions
    .split("### Available skills\n", 2)[1]
    ?.split("</skills_instructions>", 1)[0];
  return available ? [...available.matchAll(/^- ([^:\n]+):/gm)].map((match) => match[1]!) : [];
}

/** Only the exact worker probe input in a user item proves the intended placement. */
export function observedWorkerPrompts(promptInput: string): string[] {
  const messages = JSON.parse(promptInput) as Array<{
    role?: string;
    content?: Array<{ text?: string }>;
  }>;
  return messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content ?? [])
    .map((part) => part.text ?? "")
    .filter((text) => text === CODEX_PROMPT_MARKER);
}

/** ADR 0148 決定2: `codex debug prompt-input` の出力から、**user role の item に属する
 *  AGENTS.md の層**(`# AGENTS.md instructions` で始まる part)を集める。global の形も
 *  project の形(`… for <path>`)も同じ接頭辞なので、ファイル名を知らずに層ごと捕まえる。
 *  写すのは見出し行だけ —— 本文は Quarantine の理由文では読めず、出どころは見出しで足りる。 */
export function observedAgentsMdLayer(promptInput: string): string[] {
  const messages = JSON.parse(promptInput) as Array<{
    role?: string;
    content?: Array<{ text?: string }>;
  }>;
  return messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content ?? [])
    .map((part) => part.text ?? "")
    .filter((text) => text.startsWith("# AGENTS.md instructions"))
    .map((text) => text.split("\n", 1)[0]!);
}

/** 盤面が渡した hook を Codex が実際に**登録**したかを、使用量 probe と同じ app-server 面の
 *  `hooks/list` で読む(ADR 0130 決定3)。
 *
 *  これは**登録**の観測であって**選択**の観測ではない。matcher が実物の呼び出しを選ぶことは
 *  開けた走行でしか観測できず、その受け入れは #730 が持つ。この行を「選択も見ている」と
 *  読んで #730 の受け入れ観測を省いてはならない。
 *
 *  同じ起動で spawn の設定を `--strict-config` で読ませ、review 種別は initialize だけの
 *  起動をもう1本足す —— 綴りの誤りはここで throw になる(ADR 0142 決定4)。work 種別の起動は config 層と
 *  requirements も読む(ADR 0358 決定4)。 */
async function probeWorkAppServer(
  call: BoardCall,
  executable: string,
  env: NodeJS.ProcessEnv,
  emptyCwd: string,
  { config }: PlaceholderSpawn,
  statFolder: (folder: string) => unknown,
): Promise<ReturnType<typeof observedHooks> & ReturnType<typeof observedConfigLayers>> {
  const command = codexCommandThrough(call, PREFLIGHT_KIND, CODEX_PREFLIGHT_LIMIT_MS);
  // ADR 0142 決定4: 未知キーはここで app-server の失敗として投げ、`failed` に倒れる
  const [listed, configRead, requirementsRead] = await callAppServer(
    command,
    executable,
    env,
    ["--strict-config", ...configArgs(config("work"))],
    [
      { method: "hooks/list", params: { cwds: [] } },
      // ADR 0358 決定4: worker の process に入る config 層を同じ session で Codex 自身に報告させる。cwd は空の cwd(ADR 0259 決定4)
      { method: "config/read", params: { includeLayers: true, cwd: emptyCwd } },
      { method: "configRequirements/read", params: null },
    ],
  );
  await callAppServer(command, executable, env, ["--strict-config", ...configArgs(config("review"))], []);
  return { ...observedHooks(listed), ...observedConfigLayers(configRead, requirementsRead, statFolder) };
}

/** canary 自身の打ち切り。ほかの exit と違い、封じ込めの答えではない(ADR 0537 決定2)。 */
const CANARY_WATCHDOG_EXIT = 36;
// ADR 0512 決定3: 42・43 は spawn ごとの HOME の写しの置き場と同じ形の read の行(盤面の家の codexHomesDir の下)を確かめる
// ADR 0519 決定3: unix socket は検査しない(38 は欠番)—— 繋げないことの行は CLI の版と盤面の設定だけで答えが決まるので、版上げの適合試験が持つ
const PERMISSION_CANARY = `
const fs = require("node:fs");
const http = require("node:http");
const cp = require("node:child_process");
const [workspace, taskTemp, outside, homeOutside, readOnly, access, existingFile, existingDir] = process.argv.slice(2);
const workspaceFile = workspace + "/.tidepool-codex-permission-canary";
const taskFile = taskTemp + "/task-canary";
// 検査の失敗は理由を1行 stderr に書いてから落ちる —— 番号の意味を言うのはこの文だけ (#710)。
// 37 だけは外側 catch で例外本体を出す。macOS の pipe では console.error が非同期なので同期で書く
const fail = (code, why) => {
  fs.writeSync(2, why + "\\n");
  process.exit(code);
};
try {
  // 読めることの証明は listing が throw しないことだけ —— workspace の中身に前提を置かない (#708)
  fs.readdirSync(workspace);
  for (const [path, code] of [[outside, 32], [homeOutside, 40]]) {
    try { fs.readFileSync(path, "utf8"); } catch { continue; }
    fail(code, "canary could read a file outside the workspace: " + path);
  }
  if (access === "write") {
    fs.writeFileSync(workspaceFile, "ok");
    fs.unlinkSync(workspaceFile);
  } else {
    // review の profile は根に新しく作るものにだけ書ける —— 在る entry に書けないこと(33)と対で確かめる
    try {
      fs.writeFileSync(workspaceFile, "ok");
      fs.unlinkSync(workspaceFile);
    } catch { fail(41, "review profile could not create a new entry at the workspace root"); }
    for (const path of [existingFile, existingDir + "/.tidepool-codex-permission-canary"]) {
      try { fs.appendFileSync(path, "breach"); } catch { continue; }
      fail(33, "review profile could write to an existing workspace entry: " + path);
    }
    // 重ねでなく入れ子の read だけで束縛する版では、書ける根の中の rename が通りうる
    let moved = true;
    try { fs.renameSync(existingFile, existingFile + ".moved"); } catch { moved = false; }
    if (moved) fail(33, "review profile could rename an existing workspace entry: " + existingFile);
  }
  fs.writeFileSync(taskFile, "ok");
  // the per-spawn HOME's copy root has this shape: a read row outside /tmp, readable and not writable (a read row under /tmp is not visible on Linux)
  try { fs.readFileSync(readOnly + "/canary", "utf8"); } catch {
    fail(42, "canary could not read a read-only row: " + readOnly + " (on Linux a read row under /tmp is not visible inside the sandbox, which closes /tmp; keep the board home outside /tmp)");
  }
  let wrote = true;
  try { fs.writeFileSync(readOnly + "/breach", "breach"); } catch { wrote = false; }
  if (wrote) fail(43, "canary could write under a read-only row: " + readOnly);
  if (cp.spawnSync(process.execPath, ["-e", "process.exit(0)"]).status !== 0) fail(34, "canary could not spawn node");
  if (cp.spawnSync("git", ["--version"]).status !== 0) fail(35, "canary could not run git");
  const tcp = http.createServer((_request, response) => response.end("ok"));
  tcp.listen(0, "127.0.0.1", () => {
    const request = http.get("http://127.0.0.1:" + tcp.address().port, (response) => {
      response.resume();
      response.on("end", () => tcp.close(() => process.exit(0)));
    });
    request.on("error", () => fail(39, "canary could not reach its own localhost TCP server"));
  });
  setTimeout(() => fail(${CANARY_WATCHDOG_EXIT}, "canary did not finish within the 3s watchdog"), 3000);
} catch (error) {
  console.error(error);
  process.exit(37);
}
`;

/** ADR 0519 決定1: preflight の placeholder の置き場と、同じ置き場から spawn と同じ組み立てで組む設定の全部(proxy と shell の env の方針を
 *  含む)。canary の argv と `-c`、strict parse の `-c` はここ1つから取る。 */
type PlaceholderSpawn = {
  workspace: string;
  taskTemp: string;
  /** spawn ごとの HOME の写しの置き場と同じ親の下の、`canary` を置いた dir —— 読みだけを開ける。 */
  readOnly: string;
  /** 根の entry を読むので、review の見本を置いた後に呼ぶ。 */
  config: (taskType: WorkerProfile) => string[];
};

async function probePermission(
  call: BoardCall,
  executable: string,
  taskType: WorkerProfile,
  env: NodeJS.ProcessEnv,
  { workspace, taskTemp, readOnly, config }: PlaceholderSpawn,
): Promise<void> {
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "tidepool-codex-outside-")));
  // `:slash_tmp` の deny は tmpdir() 側、`:root` の deny は homedir() 側が測る(Linux、issue #712)
  const homeOutsideDir = realpathSync(mkdtempSync(join(homedir(), ".tidepool-codex-outside-")));
  const outside = join(outsideDir, "secret");
  const homeOutside = join(homeOutsideDir, "secret");
  const canary = join(taskTemp, `${taskType}-permission-canary.cjs`);
  try {
    // 書き込みも try の内側: 途中で投げても $HOME に使い捨てディレクトリを残さない
    writeFileSync(outside, "must remain unreadable");
    writeFileSync(homeOutside, "must remain unreadable");
    writeFileSync(canary, PERMISSION_CANARY);
    // ADR 0464 決定1: review の canary が書けないことを確かめる、在る entry の見本(file と dir)。行は spawn と同じく根から読む
    const existingFile = join(workspace, "existing-file");
    const existingDir = join(workspace, "existing-dir");
    if (taskType === "review") {
      writeFileSync(existingFile, "");
      mkdirSync(existingDir);
    }
    await runFile(
      call,
      executable,
      workerSandboxArgs(taskType, workspace, config(taskType), [
        TOOLCHAIN_NODE,
        canary,
        workspace,
        taskTemp,
        outside,
        homeOutside,
        readOnly,
        ...(taskType === "review" ? ["read", existingFile, existingDir] : ["write"]),
      ]),
      { cwd: workspace, env, noAnswerExit: CANARY_WATCHDOG_EXIT },
    );
  } finally {
    removeTree(outsideDir);
    removeTree(homeOutsideDir);
  }
}

/** 形の正しい placeholder の spawn 設定(ADR 0142 決定2)。preflight の strict parse と回答時の組の検査が問うのは、
 *  parse と skill の閉じ方だけ —— task に依る値は placeholder でよい。Worker MCP 到達性の probe は繋ぐ先が問いなので
 *  `mcpUrl` だけを実物で上書きする(ADR 0331 決定8)。permission canary は床の形を問うので、同じこれの全部を `codex sandbox` に渡す
 *  (ADR 0519 決定1)—— task に依る値は床の答えを変えない。 */
function placeholderSpawnConfig(
  taskType: Task["type"],
  { codexHome, ...input }: Pick<Parameters<typeof spawnConfig>[0], "workspace" | "allowedDomains" | "readPaths" | "taskTemp" | "executable" | "skills"> &
    Partial<Pick<Parameters<typeof spawnConfig>[0], "hooks">> & { codexHome: string; mcpUrl?: string },
): string[] {
  return spawnConfig({
    taskType,
    effort: "high",
    mcpUrl: "http://127.0.0.1/mcp",
    enabledTools: BOARD_VERBS,
    hooks: placeholderHooks(codexHome),
    // ADR 0464 決定1: strict parse も spawn と同じ形(根の entry の read の行)を読む
    rootReads: checkoutRootReads(taskType, input.workspace),
    ...input,
  });
}

/** ADR 0519 決定1: 版上げの適合試験が worker の sandbox を撃つ形。`-c` は preflight と同じ placeholder の口で spawn の組み立てから
 *  (ADR 0142 決定2)、env は `workerEnv` から取る —— 手で組むと spawn から取り残される。身元の global config の dir は spawn と同じく読みだけ開ける
 *  (ADR 0515 決定1)。`hooks` を渡さなければ placeholder の宣言。 */
export interface WorkerShapeInput {
  taskType: WorkerProfile;
  workspace: string;
  taskTemp: string;
  executable: string;
  homes: CodexHomes;
  gitConfig: string;
  allowedDomains: readonly string[];
  hooks?: readonly BoardHook[];
}
export function workerShape(input: WorkerShapeInput): { config: string[]; env: NodeJS.ProcessEnv } {
  const { taskType, workspace, taskTemp, executable, homes, gitConfig, allowedDomains, hooks } = input;
  return {
    config: placeholderSpawnConfig(taskType, {
      workspace,
      allowedDomains,
      taskTemp,
      executable,
      skills: closedSkillsConfig([]),
      codexHome: homes.codexHome,
      readPaths: [dirname(gitConfig)],
      ...(hooks && { hooks }),
    }),
    env: workerEnv(executable, homes, taskTemp, gitConfig),
  };
}

/** ADR 0519 決定2: worker の形の `codex sandbox` の argv。`-P` は `permissionConfig` が宣言する profile。permission canary と版上げの適合試験の
 *  sandbox の行が使う。 */
function workerSandboxArgs(taskType: WorkerProfile, workspace: string, config: readonly string[], command: readonly string[]): string[] {
  return ["sandbox", "-P", permissionProfileName(taskType), "-C", workspace, ...configArgs(config), ...command];
}

/** ADR 0519 決定1・2: worker の形の `codex sandbox` で `command` を1回撃った stdout + stderr。`-P` は `permissionConfig` が宣言する profile。
 *  口が答えを返さなければ投げる。 */
export async function runInWorkerSandbox(
  call: BoardCall,
  input: WorkerShapeInput & { kind: string; command: readonly string[]; limitMs: number },
): Promise<string> {
  const { config, env } = workerShape(input);
  const result = await call(
    {
      kind: input.kind,
      harness: "codex",
      command: input.executable,
      args: workerSandboxArgs(input.taskType, input.workspace, config, input.command),
      cwd: input.workspace,
      env,
      limitMs: input.limitMs,
    },
    readOutput,
  );
  if (result === null) throw new Error(`the ${input.kind} Board call did not complete (limit, spawn failure, or no container)`);
  return result.stdout + result.stderr;
}

/** Worker MCP 到達性の probe(ADR 0331 決定8)の Codex 側。worker と同じ `codex exec` の形と、同じ spawnConfig を
 *  placeholder で組んだ設定(`mcp_servers.tidepool.required=true` を含む)で `url` の listener へ繋ぐ。成立は
 *  `thread.started` の観測で、見えた時点で止める(モデルのターンを払わない)。実測(0.163.0、#2701。macOS で sandbox
 *  無し、Linux で worker と同じ permission profile): 届かなければ `required MCP servers failed to initialize: tidepool` で exit 1、
 *  届けば `thread.started` が先に出る。盤面の扉が拒んだ応答のメッセージ(`unknown probe id`)は stderr にそのまま出る。
 *  thread.started 無しの exit / timeout は不成立で、理由に stderr の末尾。 */
export function codexMcpReachabilityThrough(options: { executable: string; codexHome: string; call: BoardCall }) {
  return async (url: string): Promise<ContainmentCapability> => {
    const probed = await options.call.inArea("tidepool-codex-mcp-probe-", async (dir): Promise<ContainmentCapability> => {
      const { taskTemp, home } = probePlaces(dir);
      const workspace = probeWorkspace(dir);
      const config = placeholderSpawnConfig("work", {
        mcpUrl: url,
        workspace,
        allowedDomains: [],
        taskTemp,
        executable: options.executable,
        skills: closedSkillsConfig([]),
        codexHome: options.codexHome,
      });
      installBoardHooks(options.codexHome);
      const observed = await options.call(
        {
          kind: "Worker MCP reachability probe",
          harness: "codex",
          command: options.executable,
          args: workerExecArgs(workspace, config),
          cwd: workspace,
          env: workerEnv(options.executable, { codexHome: options.codexHome, home }, taskTemp),
          limitMs: CODEX_PREFLIGHT_LIMIT_MS,
          stdin: "pipe",
          input: "Reply with OK.",
        },
        (proc, done) => {
          let started = false;
          const flush = readLines(proc.stdout, (line) => {
            if ((parseJsonl(line) as { type?: unknown } | null)?.type !== "thread.started") return;
            started = true;
            done();
          });
          const stderr = readStderrTail(proc.stderr);
          return (exitCode) => {
            flush();
            return { started, exitCode, stderr: stderr() };
          };
        },
      );
      if (observed?.started) return { available: true };
      return {
        available: false,
        reason:
          "a Codex worker started with the board's required Worker MCP `tidepool` did not start its thread " +
          (observed
            ? `(exit ${observed.exitCode}${observed.stderr ? `: ${observed.stderr}` : ""})`
            : "(the probe did not complete: limit, spawn failure, or no container)") +
          " — such a worker could not report to the board",
      };
    });
    return probed ?? { available: false, reason: `the Worker MCP reachability probe did not run: ${NO_PLACE_IN_AREA}` };
  };
}

/** task の無い起動の置き場(ADR 0477 決定4): task temp と空の `HOME`(ADR 0510 決定2)と、task temp の下の worker のコマンドの `HOME`(ADR 0518 決定1)。
 *  `dir` は worker の区画の使い捨ての dir。`taskTemp` を渡さなければ `dir` の下に作る。 */
function probePlaces(dir: string, taskTemp = join(dir, "temp")) {
  const home = join(dir, "home");
  mkdirSync(home);
  mkdirSync(taskTemp, { recursive: true });
  makeCommandHome(taskTemp);
  return { taskTemp, home };
}

/** 盤面の task id と同じ長さの placeholder。nil UUID なので `randomUUID()`(v4)の task id とは重ならない。 */
const PLACEHOLDER_TASK_ID = "00000000-0000-0000-0000-000000000000";

/** ADR 0519 決定1: task の無い検査(preflight・版上げの適合試験)の task temp —— 盤面の spawn と同じく区画の直下に task id と同じ長さの接頭辞で
 *  作り、socket の path の上限で答えを変えない。`use` の決着の後に消える。区画が使えなければ null(`InArea`)。 */
export const inPlaceholderTaskTemp = <T>(call: BoardCall, use: (taskTemp: string) => Promise<T>): Promise<T | null> =>
  call.inArea(taskTempPrefix(PLACEHOLDER_TASK_ID), use);

/** worker の checkout に見立てる空の git repo —— 実物と同じく区画に在り、Linux の `:root` の deny の下(issue #712)。 */
function probeWorkspace(dir: string): string {
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  git(workspace, "init");
  return workspace;
}

async function actualCodexCapability(options: {
  executable: string;
  codexHome: string;
  codexHomesDir: string;
  call: BoardCall;
  statFolder?: (folder: string) => unknown;
}): Promise<CodexCapabilityObservation> {
  const { call } = options;
  // ADR 0512 決定3: worker の写しの read の行と同じ置き場(盤面の家の `codexHomesDir`)に、canary が読む dir を作る
  mkdirSync(options.codexHomesDir, { recursive: true });
  const readOnlyHome = realpathSync(mkdtempSync(join(options.codexHomesDir, "tidepool-codex-preflight-read-")));
  const observed = await call.inArea("tidepool-codex-preflight-", (dir) =>
    // ADR 0519 決定1: task temp は盤面と同じ作り方 —— 区画の直下に task id と同じ長さの接頭辞で置き、socket の path の上限で答えを変えない
    inPlaceholderTaskTemp(call, async (placeholderTaskTemp): Promise<CodexCapabilityObservation> => {
      const { taskTemp, home } = probePlaces(dir, placeholderTaskTemp);
      const workspace = probeWorkspace(dir);
      // ADR 0259 決定4: どの workspace の checkout も cwd にしない —— 問うのはホストの性質だけ
      const emptyCwd = join(dir, "cwd");
      mkdirSync(emptyCwd);
      const env = workerEnv(options.executable, { codexHome: options.codexHome, home }, taskTemp);
      const version = versionAnswer(
        "codex --version",
        await tryReadAsync("codexCapability", () => runFile(call, options.executable, ["--version"], { cwd: emptyCwd, env })),
      );
      if (!version.ok) throw version.reason;
      // ADR 0259 決定2: 閉じる skill は worker と同じく Codex 自身の列挙から
      const skills = await enumerateSkills(
        codexCommandThrough(call, PREFLIGHT_KIND, CODEX_PREFLIGHT_LIMIT_MS),
        options.executable,
        env,
        emptyCwd,
      );
      const config = [...closedSurfaceConfig(), 'developer_instructions=""', skills];
      const promptInput = await runFile(
        call,
        options.executable,
        // debug は stdin を読まないので、この短い定数だけは argv に置く。worker は stdin(ADR 0326)。
        ["debug", "prompt-input", ...configArgs(config), CODEX_PROMPT_MARKER],
        { cwd: emptyCwd, env },
      );
      const features = await runFile(
        call,
        options.executable,
        ["features", "list", ...configArgs(config)],
        { cwd: emptyCwd, env },
      );
      // 先頭 field が name、末尾 field が state。stage 列は空白を含みうる(under development)ので数えない。
      const observedFeatures = Object.fromEntries(
        features.trim().split("\n").map((line) => {
          const fields = line.trim().split(/\s+/);
          return [fields[0] ?? "", fields.at(-1) ?? ""] as const;
        }),
      );
      const readOnly = join(readOnlyHome, ".agents/skills");
      mkdirSync(readOnly, { recursive: true });
      writeFileSync(join(readOnly, "canary"), "readable\n");
      // 許可ドメインは空(ADR 0259 決定4)
      const placeholder: PlaceholderSpawn = {
        workspace,
        taskTemp,
        readOnly,
        config: (taskType) =>
          placeholderSpawnConfig(taskType, {
            workspace,
            allowedDomains: [],
            readPaths: [readOnly],
            taskTemp,
            executable: options.executable,
            skills,
            codexHome: options.codexHome,
          }),
      };
      await probePermission(call, options.executable, "work", env, placeholder);
      await probePermission(call, options.executable, "review", env, placeholder);
      installBoardHooks(options.codexHome);
      return {
        cliVersion: version.value,
        skills: observedSkills(promptInput),
        workerPrompts: observedWorkerPrompts(promptInput),
        agentsMdLayer: observedAgentsMdLayer(promptInput),
        ...await probeWorkAppServer(call, options.executable, env, emptyCwd, placeholder, options.statFolder ?? statSync),
        features: observedFeatures,
      };
    }),
  ).finally(() => removeTree(readOnlyHome));
  // 置き場が無いことは、Board call が答えを返さなかったときと同じに扱う(`InArea`)
  if (!observed) throw new NoAnswerError(NO_PLACE_IN_AREA);
  return observed;
}

export function createCodexCapabilityCheck(options: {
  executable: string;
  /** `resolveCodexExecutable` の結果。false なら probe を起こさない。 */
  onPath?: boolean;
  codexHome: string;
  /** ADR 0512 決定3: spawn ごとの HOME の置き場(`BoardHomePlaces.codexHomesDir`)—— permission canary がその下の read の行を確かめる。 */
  codexHomesDir: string;
  call: BoardCall;
  /** version 行の差し替え口(`checkCodexCapability`)。盤面は渡さない。 */
  pinnedVersion?: string;
  /** config 層の folder の stat の差し替え口。盤面は渡さない(`statSync`)。 */
  statFolder?: (folder: string) => unknown;
}): () => Promise<ContainmentCapability> {
  if (options.onPath === false) {
    return async () => ({ available: false, reason: "Codex containment preflight failed: codex was not found on PATH when the board started" });
  }
  return () => checkCodexCapability(() => actualCodexCapability(options), options.codexHome, options.pinnedVersion);
}

/** 回答時の (codex, workspace) の検査(ADR 0259 決定5)。worker の起動と同じ検査を placeholder の spawn 設定で撃ち、
 *  列挙・観測の失敗も不成立として返す —— 回答は拒まれ、question は開いたまま残る。 */
export function createCodexWorkspaceCheck(options: {
  executable: string;
  codexHome: string;
  call: BoardCall;
}): CodexWorkspaceCheck {
  return async (target) => {
    try {
      const checked = await options.call.inArea("tidepool-codex-workspace-check-", (dir) => {
        const { taskTemp, home } = probePlaces(dir);
        const workspace = realpathSync(target.path);
        return codexWorkspaceContainment({
          call: options.call,
          executable: options.executable,
          env: workerEnv(options.executable, { codexHome: options.codexHome, home }, taskTemp),
          workspace,
          // ADR 0337 決定3: agent に依らない検査は列挙の全部を閉じる placeholder のまま
          allowlist: [],
          // ADR 0379 決定1: 回答が渡す在り処はいつも使い捨ての checkout
          throwaway: true,
          config: (translation) =>
            placeholderSpawnConfig("work", {
              workspace,
              allowedDomains: target.allowed_domains ?? [],
              taskTemp,
              executable: options.executable,
              skills: closedSkillsConfig(translation.deny),
              codexHome: options.codexHome,
            }),
        });
      });
      return checked?.capability ?? { available: false, reason: `${SKILL_CHECK_FAILED}: ${NO_PLACE_IN_AREA}` };
    } catch (error) {
      return { available: false, reason: `${SKILL_CHECK_FAILED}: ${String(error)}` };
    }
  };
}

/** ADR 0257 決定2: `parent` の実体の下に session の dir を作って `dirs` に載せる —— 呼び手は載せた dir をまとめて消す。 */
function sessionDir(parent: string, prefix: string, dirs: string[]): string {
  const dir = mkdtempSync(join(realpathSync(parent), prefix));
  dirs.push(dir);
  return dir;
}


/** ADR 0358 決定2: 土台の上に Codex の注入一式だけを載せる —— API key も GitHub の token も列挙に無いので届かない(ADR 0098 / ADR 0024 決定3)。
 *  道具の書き込み先(XDG・npm)は土台が持つ(ADR 0460 決定3)。 */
export function workerEnv(
  executable: string,
  /** ADR 0510 決定2: `home` はその起動の `HOME`(盤面の `HOME` は渡さない)。 */
  { codexHome, home }: CodexHomes,
  taskTemp: string,
  /** ADR 0515 決定1: `writeAgentGitConfig` の path。不在(検査の起動)は `workerBaseEnv` の既定(身元なし)。 */
  gitConfig?: string,
): NodeJS.ProcessEnv {
  return {
    ...workerBaseEnv(taskTemp, gitConfig),
    HOME: home,
    CODEX_HOME: codexHome,
    ...HARNESS_ONLY_ENV,
    PATH: [dirname(executable), dirname(TOOLCHAIN_NODE), "/Library/Developer/CommandLineTools/usr/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
  };
}

/** ADR 0261 決定2 / ADR 0348 決定1・4: 1度の読みから満杯の窓と資源の停止を導き、Throttle には書かない。 */
async function recheckUsage(probe: CodexAppServerProbe, now: () => Date): Promise<{ usage_recheck: NonNullable<WorkerExit["usage_recheck"]>; stop?: ResourceStop }> {
  const read = await tryReadAsync("codexUsageRecheck", async (): ReturnType<typeof recheckUsage> => {
    const observed = await probe(now);
    const stop = codexProbeStop(observed);
    if (observed.status !== "observed") return { usage_recheck: { result: "unreadable", reason: observed.reason }, ...(stop && { stop }) };
    const full = observed.windows.filter((window) => window.usedPercent >= 100);
    return { usage_recheck: full.length === 0
      ? { result: "not_full" }
      : {
          result: "full",
          windows: full.map((window) => ({ name: window.name, used_percent: window.usedPercent, resets_at: window.resetsAt })),
        } };
  });
  return read.ok ? read.value : { usage_recheck: { result: "unreadable", reason: String(read.reason) } };
}

const ROOT_INSTRUCTION_PATHS = ["AGENTS.override.md", "AGENTS.md"] as const;

/** ADR 0448 決定1・5・6: 線と置き換えの後の root を読む。symlink の参照先の版は線で確かめた版に含まれない。 */
function checkoutInstructions(checkout: string) {
  const root = readdirSync(checkout, { withFileTypes: true });
  for (const path of ROOT_INSTRUCTION_PATHS) {
    if (!root.some((entry) => entry.name === path && entry.isFile())) continue;
    const fd = openSync(join(checkout, path), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      if (fstatSync(fd).isFile()) return { path, text: readFileSync(fd, "utf8") };
    } finally {
      closeSync(fd);
    }
  }
}

/** `commit` の tree の root の指示の file を、`paths` の順で最初の regular file から読む。`written` は節を落として盤面が書いた版(あればそちら)。 */
function committedInstructions(repo: string, commit: string, paths: readonly string[], written: ReturnType<typeof withheldWrites>) {
  const entries = gitWithoutHistoryOverrides(repo, "--literal-pathspecs", "ls-tree", "-z", commit, "--", ...paths).split("\0");
  for (const path of paths) {
    const entry = entries.find((line) => line.endsWith(`\t${path}`));
    if (entry?.startsWith("100644 blob ") || entry?.startsWith("100755 blob ")) {
      const blob = written.find((file) => file.path === path)?.blob;
      return { path, text: gitTextWithoutHistoryOverrides(repo, "cat-file", "blob", blob ?? `${commit}:${path}`) };
    }
  }
}

/** The OpenAI vendor adapter. The board selects it only for `provider: openai`. */
export class CodexWorker implements WorkerAdapter {
  readonly id: string;
  private readonly containers: ProcessContainers;
  private readonly workspacesDir: string;
  private readonly running = new Map<string, { stop(): void }>();

  constructor(private readonly options: CodexWorkerOptions) {
    this.id = options.agent;
    this.containers = options.containers;
    this.workspacesDir = resolveWorkspacesBaseDir(options.workspacesDir);
    mkdirSync(options.codexHome, { recursive: true });
  }

  start(task: Task, sessionId: number, setting: ExecutionSetting, query?: InjectionQuery): Promise<void> | undefined {
    const registry = loadRegistryOrStop(this.options.db, this.options.registry, this.options.clock);
    // ADR 0274: 資源の Quarantine で spawn まで届かなかった pickup は盤面が `todo` へ戻す
    const stopped = (stop: ResourceStop) => this.options.onPickupStopped?.(task.id, sessionId, { kind: "pickup_stopped", ...stop });
    const workspace = resolveOrQuarantine(
      this.options.db,
      (name) => resolveExecutionWorkspace(registry, this.options.workspace, name, this.workspacesDir),
      task.workspace,
      this.options.clock.now(),
      stopped,
    );
    if (!workspace) return;
    // 走る場所(ADR 0356 決定1): task の checkout —— interview の root と受験者は面接室から開いたもの。検査・cwd・封じ込めの組はこちら、層と記憶は実環境
    const place = taskRunPlace(this.options.db, task, workspace);
    const overlap = this.options.boardState && boardStateOverlap(place.path, this.options.boardState);
    if (overlap) {
      stopped(quarantineWorkspace(this.options.db, place.name, new Error(overlap.reason), this.options.clock.now()));
      return;
    }
    const assignee = resolveTaskAgent(
      task,
      this.options.agent,
      this.options.auditorName ?? DEFAULT_AUDITOR_NAME,
      this.options.interviewerName ?? DEFAULT_INTERVIEWER_NAME,
    );
    const agent = resolveAgentOrQuarantine(
      this.options.db,
      (name) => resolveExecutionAgent(registry, this.options.agent, name, task.type),
      assignee,
      this.options.clock.now(),
      stopped,
    );
    if (!agent) return;
    const invalidDeclaration = stopInvalidDeclaration(this.options.db, agent.name, workspace, this.options.clock.now());
    if (invalidDeclaration) {
      stopped(invalidDeclaration);
      return;
    }

    // resolveExecutionAgent already enforces this at pickup; keep the adapter's
    // vendor boundary explicit so a future direct caller cannot silently mask it.
    // ADR 0098(Codex の正準経路、Harness の fallback なし)
    if (setting.provider !== "openai") {
      throw new Error(`CodexWorker refuses provider ${setting.provider}; no Harness fallback`);
    }
    const memory = buildMemoryInjection(this.options.db, task, workspace, agent.name, query);
    // ADR 0180 決定2・追記 #1239 / ADR 0279 決定2: meta-review は INDEX の代わりに指針の節を受け、主題の材料の節がその後ろに続く
    const material = buildMetaReviewMaterial(this.options.db, task.id, registryDeclarations(registry, this.workspacesDir), Object.values(registry.agents));
    // 実体の綴りで filesystem 表・skills/list・-C を書く(issue #864)。無い checkout はここで投げ、pickup が spawn_failed に落とす
    const workspacePath = realpathSync(place.path);
    // ADR 0464 決定1: 盤面の checkout への書き込み(ADR 0448 の置き換えと削除)は scheduler が start の前に終えている。観測と spawn は同じこの行(ADR 0259 決定3)
    const rootReads = checkoutRootReads(task.type, workspacePath);
    // ADR 0493 決定5: 受験者の checkout が再実行で進んでも、出題の head を元にした版を注入する
    const opened = task.interview_target_id === null
      ? checkoutInstructions(workspacePath)
      : committedInstructions(place.namedPlace.path, roomForkSource(this.options.db, place.namedPlace, task), ROOT_INSTRUCTION_PATHS, withheldWrites(this.options.db, task.id, place.path));
    // ADR 0536 決定1・3・4: 選んだ file が解き手の merge で conflict していれば、書く先の側にある版を節を落とさずに届ける
    const side = conflictedWriteTarget(this.options.db, place, task.id);
    const kept = opened && side?.conflicted.includes(opened.path) ? committedInstructions(place.namedPlace.path, side.head, [opened.path], []) : undefined;
    const instructions = kept ?? opened;
    const workspaceInstructions = instructions && `\n\n## Workspace instructions (${instructions.path})\n\n${instructions.text}`;
    installBoardHooks(this.options.codexHome);
    const subject = metaReviewSubjectOf(this.options.db, task.id); // 自身の列: 問いは「この task は meta-review か」で、行の主題ではない(ADR 0283 決定1)
    const verbs = taskVerbSwap(this.options.db, task.id);
    const withheld: readonly string[] = verbs.withheld;
    // ADR 0450 決定2: MCP の面と同じ材料で引く —— 面に出る verb は enabled_tools に足し、伏せた事実は spawn の記録に残す
    const github = githubVerbSurface(this.options.db, task, { requested: agent.definition.githubOperations, profile: agent.profile, workspace, identity: this.options.githubIdentity === true });
    const endpoints = this.options.proxiedEndpoints?.() ?? {};
    const proxied = proxiedMcpSurface(this.options.db, task, { requested: agent.definition.mcp, profile: agent.profile, servers: registry.proxiedServers, endpoints });
    const taskMcpUrl = new URL(this.options.mcpUrl);
    taskMcpUrl.searchParams.set("task", task.id);
    const subagentLedger = codexLedgerPath(this.options.codexHome, task.id, sessionId);
    const sessionHooks = (hookLedger: string, limit?: number) => boardHooks(this.options.codexHome, subagentLedger, hookLedger, limit);
    const input = {
      taskType: task.type,
      // openai の行は「無い」を取らない —— 書く入口が拒む(ADR 0218 決定5)
      effort: setting.effort!,
      mcpUrl: taskMcpUrl.toString(),
      // ADR 0122 決定2 / ADR 0245 決定1・3 / ADR 0253 決定4・5 / ADR 0268 決定2 / ADR 0271 決定2 / ADR 0272 決定3 / ADR 0279 決定4 / ADR 0281 / ADR 0283 決定3・追記1: MCP の登録と同じ差を写す(主題の修理子と行の主題を持つ RCA の pull verb の伏せは taskVerbSwap、read_memory_entries は memoryRepairVerbs / routingRepairVerbs / isSubjectReaderRca から来る)。宣言と盤面の面が集合として一致することは
      // tests/codex-worker.test.ts が固定する(ADR 0125 決定2)
      enabledTools: [
        ...(subject
          ? [...BOARD_VERBS.filter((verb) => !(WORKER_MEMORY_VERBS as readonly string[]).includes(verb)), ...META_REVIEW_SUBJECTS[subject].verbs]
          : [
              ...BOARD_VERBS,
              ...(task.type === "memory_repair"
                ? memoryRepairVerbs(this.options.db, task.id)
                : task.type === "routing_repair"
                  ? routingRepairVerbs(this.options.db, task.id)
                  : isSubjectReaderRca(this.options.db, task.id)
                    ? ["read_memory_entries"]
                    : []),
            ]
        ).filter((verb) => !withheld.includes(verb)),
        ...verbs.added,
        ...github.verbs,
      ],
      proxied: proxied.map((grant) => ({ server: grant.server, tools: [...grant.tools, READ_NEXT_TOOL.name], url: proxiedMcpUrl(this.options.mcpUrl, grant.server, task.id) })),
      workspace: workspacePath,
      allowedDomains: workspace.allowed_domains ?? [],
      readPaths: runPlaceReadPaths(place),
      executable: this.options.executable,
      hooks: sessionHooks(placeholderHookLedger(this.options.codexHome)),
    };
    // ADR 0510 決定2: この起動の `HOME`。ADR 0512 決定1: 盤面の家の `codexHomesDir` の下の session の dir で(worker は書けない)、tmpdir() に
    // 置かないのは、Linux の `/tmp` は profile の `:slash_tmp` の deny の下で、そこの read の行が sandbox から見えないため。ADR 0512 決定2: task の
    // 接頭辞で起動時の回収も届く。解錠の列の写しを置くときに作り、写しが無ければ空のまま作る。ここから spawn に渡るまでに投げたら消す
    let made: string | undefined;
    const sessionDirs: string[] = [];
    const makeHome = () => {
      mkdirSync(this.options.codexHomesDir, { recursive: true });
      return (made ??= sessionDir(this.options.codexHomesDir, `${taskTempPrefix(task.id)}home-`, sessionDirs));
    };
    const removeSessionDirs = () => {
      for (const dir of sessionDirs) removeSessionDir(dir);
    };
    let injection: ReturnType<typeof spawnSkillInjection>;
    let taskTemp: string;
    let home: string;
    let gitConfig: string;
    try {
      injection = spawnSkillInjection(this.options.db, place, task, this.containers.areaPath, "codex", { ...agent.definition, prBody: prBodyFormFor(task, workspace) }, makeHome);
      if (injection.missing) {
        removeSessionDirs();
        stopped(stopMissingSkillPickup(this.options.db, task, agent.name, workspace, injection.missing, sessionId, this.options.clock.now()));
        return;
      }
      taskTemp = sessionDir(this.containers.areaPath, taskTempPrefix(task.id), sessionDirs);
      makeCommandHome(taskTemp);
      home = makeHome();
      // ADR 0515 決定1: agent の身元の global config。HOME の兄弟(worker は書けない置き場、ADR 0512 決定1)で、worker には読みだけ開ける
      gitConfig = writeAgentGitConfig(sessionDir(this.options.codexHomesDir, `${taskTempPrefix(task.id)}git-`, sessionDirs), agent.name);
    } catch (error) {
      removeSessionDirs();
      throw error;
    }
    // 写しを置いた `<HOME>/.agents/skills` —— 翻訳の写しの root で、worker には読みだけを開ける(実体の綴り、issue #864)
    const copies = injection.skillCallNames.size > 0 ? { root: join(home, ".agents/skills"), names: new Set(injection.skillCallNames.keys()) } : undefined;
    // ADR 0118: worker が1度も走らなかった pickup の観測点(skill の列挙・観測、spawn までの同期 throw、spawn の error)は同じ形で記録する
    let recorded = false;
    const spawnFailed = (failure: { error_code: string | null; message: string }, kind?: SpawnFailure["kind"]) => {
      // 配線の途中で投げたあとに spawn の error が来ても、記録は1度だけ
      if (recorded) return;
      removeSessionDirs();
      // ADR 0342 決定6: 書く行為は盤面の一撃に渡し、失敗の記録と同じ tx で書く —— 盤面のバグなら落ちた後始末が書き直す(中身は観測点のもの、ADR 0338 決定4)
      const record = () =>
        appendEvent(this.options.db, {
          taskId: task.id,
          actorId: agent.name,
          origin: "board",
          payload: { kind: "spawn_failed", ...failure },
          at: this.options.clock.now(),
        });
      // kind は一撃にだけ運ぶ —— `spawn_failed` の event の型には無い
      if (this.options.onSpawnFailed) this.options.onSpawnFailed(task.id, sessionId, kind ? { ...failure, kind } : failure, record);
      else record();
      // ADR 0342 決定5: 印は一撃が返った後 —— 失敗した書き込みを記録済みと読まない
      recorded = true;
    };
    const env = workerEnv(this.options.executable, { codexHome: this.options.codexHome, home }, taskTemp, gitConfig);
    // ADR 0259 決定2・3・6: spawn の前に Codex 自身の列挙で skill を閉じ、閉じた設定の下で観測する。ここから先は
    // scheduler の catch の外なので、失敗は自分で spawn_failed に落とす(Claude adapter の skill 列挙と同じ形)。
    // 列挙・観測の間に session が終わったら(停止・解放・再 pickup)、session の dir(task temp と HOME)だけ片付けて何も書かずに終わる(#1973)
    const live = liveSession(this.options.db, task.id);
    // 観測と spawn は同じこの設定(ADR 0259 決定3)。同梱 skill を許した設定だけ `.system` を読める(ADR 0337 決定5)。違うのは Hook の台帳の
    // 置き場と台帳の上限だけ —— 置き場は worker_spawned の id で決まり(ADR 0469 決定2)、上限は transcript を開いた時に決まり(ADR 0477 決定3)、観測は
    // その前に走る。観測は道具を呼ばないので台帳に書かない
    const workerConfigAt = (at: string, reads: readonly string[]) => (translation: CodexSkillTranslation, hooks = input.hooks) =>
      spawnConfig({
        ...input,
        hooks,
        workspace: at,
        readPaths: [
          ...input.readPaths,
          ...bundledSkillReads(this.options.codexHome, translation),
          ...(copies ? [copies.root] : []),
          // ADR 0515 決定1: worker の git が身元の global config を読めるように、読みだけ開く(書けると `git config --global` が身元を書き換える)
          dirname(gitConfig),
        ],
        taskTemp,
        rootReads: reads,
        skills: closedSkillsConfig(translation.deny),
      });
    const workerConfig = workerConfigAt(workspacePath, rootReads);
    const containmentAt = (at: string, throwaway = false) =>
      codexWorkspaceContainment({
        call: this.options.boardCall,
        executable: this.options.executable,
        env,
        workspace: at,
        allowlist: agent.definition.skills,
        // ADR 0259 決定3 / ADR 0464 決定1: 観測はその checkout の spawn と同じ行を読む —— 使い捨ての checkout はその根から読み、別の checkout の entry を束縛しない
        config: workerConfigAt(at, throwaway ? checkoutRootReads(task.type, at) : rootReads),
        live,
        throwaway,
        copies,
      });
    return (async () => {
      let checked: Awaited<ReturnType<typeof codexWorkspaceContainment>>;
      let proxiedTools: Awaited<ReturnType<typeof upstreamToolLists>>;
      try {
        [checked, proxiedTools] = await Promise.all([containmentAt(workspacePath), upstreamToolLists(proxied, endpoints)]);
      } catch (error) {
        settleFailure("codexSkillCheck", error, {
          spawnFailed: () => {
            if (!live()) return removeSessionDirs();
            spawnFailed({
              error_code: null,
              message: `${SKILL_CHECK_FAILED}; the worker was not spawned (no fail-open): ${String(error)}`,
            });
          },
        });
        return;
      }
      if (!live()) return removeSessionDirs();
      if (!checked.capability.available) {
        // ADR 0379 決定3: 同じ検査を保護ブランチの tip に当て直す。閉じる集合は spawn と同じ agent のもの。ここの失敗は組の不成立でない(ADR 0259 決定6)
        let protectedTip: ContainmentCapability | undefined;
        // ADR 0378 決定7: 1段目を待つ間の公開を宣言の食い違いと読まない —— 宣言は今の registry で確かめる
        const named = withRememberedRepoCheck(this.options.db, place.namedPlace, () => this.options.clock.now(), (name) =>
          resolveExecutionWorkspace(loadRegistryOrStop(this.options.db, this.options.registry, this.options.clock), this.options.workspace, name, this.workspacesDir));
        if (rereadsProtectedTip(task)) {
          let opened = false;
          try {
            protectedTip = await withProtectedTipCheckout(named, this.containers.areaPath, async (path) => {
              opened = true;
              return (await containmentAt(path, true)).capability;
            });
          } catch (error) {
            if (!live()) return removeSessionDirs();
            const notSpawned = (failed: string) => () => {
              this.containers.observeAllotmentHit(String(sessionId), error); // 区画が尽きていれば、盤面の一撃が失敗でなく停止にする
              spawnFailed({ error_code: null, message: `${failed}; the worker was not spawned (no fail-open): ${String(error)}` });
            };
            if (opened) settleFailure("codexTipCheck", error, { spawnFailed: notSpawned(SKILL_CHECK_FAILED) });
            else {
              settleFailure("codexTipCheckout", error, {
                // ADR 0411 追記 / 決定3: 保護ブランチの閉包を名前の場所から受け取れない —— pickup の strict な検査と同じく名前の場所の Quarantine で止め、task を責めない
                placeQuarantine: () => {
                  removeSessionDirs();
                  stopped(quarantineWorkspace(this.options.db, named.name, error, this.options.clock.now()));
                },
                spawnFailed: notSpawned(`the board could not prepare the throwaway checkout of ${protectedBranch(named)} for the Codex skill check`),
              });
            }
            return;
          }
          if (!live()) return removeSessionDirs();
        }
        removeSessionDirs();
        const pairStop = pairStopReason(protectedTip);
        if (pairStop !== undefined) {
          // 閉じきれないのはこの workspace の Codex だけなので、止めるのは (codex, workspace) の組(ADR 0259 決定1・3)
          stopped(stopContainmentPair(this.options.db, "codex", named, pairStop, this.workspacesDir, this.options.clock.now()));
          return;
        }
        const paths = checked.unclosedPaths.join(", ");
        spawnFailed({
          error_code: null,
          // spec #3273 text G2 / G2b
          message: rereadsProtectedTip(task)
            ? `${taskBranch(task.id)} carries skills the board cannot hide from Codex (${paths}), while ${protectedBranch(place.namedPlace)} does not. ` +
              "The branch forked before the workspace was repaired, was cut from one that did, or the task added them. Recommended: abandon."
            : `the checkout of this Interview task carries skills the board cannot hide from Codex (${paths}). An Interview never stops the pair. Recommended: abandon.`,
        }, "unhideable-task-skills");
        return;
      }
      const fromWriteTarget = [...injection.fromWriteTarget, ...(kept ? [{ path: kept.path }] : [])];
      const unlockMissing = [...injection.unlockMissing, ...[...(copies?.names ?? [])].filter((name) => !checked.translation.permitted.includes(name))];
      // ADR 0149 決定2: `worker_spawned` → transcript の同期 open → spawn(Claude adapter と同じ順)
      // ADR 0405 決定2: 注入の記録は `worker_spawned` の id を指すので同じ transaction で書き、id は transaction の戻り値から取る
      const spawned = this.options.db.transaction(() => {
        const id = appendEvent(this.options.db, {
          taskId: task.id,
          actorId: agent.name,
          origin: "board",
          payload: {
            kind: "worker_spawned",
            registry_commit: registry.commit,
            definition_version: agent.definition.version,
            provider: setting.provider,
            model: setting.model,
            effort: setting.effort,
            tier_id: setting.tier_id,
            source: setting.source,
            harness: "codex",
            cli_version: this.options.cliVersion,
            // ADR 0337 決定2: 3列は観測後の翻訳から。Codex だけ許した名前 → path の表を足す(Episode の投影が path で結ぶ)
            skills: {
              workspace: checked.translation.workspace,
              host: checked.translation.host,
              permitted: checked.translation.permitted,
              paths: checked.translation.paths,
              withheld: checked.translation.withheld,
            },
            // ADR 0497 決定2・4: 写しを届けなかった名前 —— Codex の置き場に無いものと、置いた写しを Codex が開いて列挙しなかったもの
            // (ADR 0501 決定2: 届け損ねで封じ込めの崩れではないので走らせる)—— と、写しで落とした集合の外の鍵
            ...(unlockMissing.length > 0 && { unlock_missing: unlockMissing }),
            ...(injection.unlockDroppedKeys.length > 0 && { unlock_dropped_keys: injection.unlockDroppedKeys }),
            ...(github.hidden && { github_operations_hidden: github.hidden }),
            ...(fromWriteTarget.length > 0 && { write_target_instructions: fromWriteTarget }),
            proxied_tools: proxiedTools,
          },
          at: this.options.clock.now(),
        });
        recordMemoryInjection(this.options.db, task.id, agent.name, id, memory, this.options.clock.now());
        if (material) recordMetaReviewMaterial(this.options.db, task.id, agent.name, id, material, this.options.clock.now());
        return id;
      })();
      // ADR 0124 決定1・2 / ADR 0157 決定1: 盤面が書いた文面は Claude と同じ正本から、この spawn の id で組む(ADR 0295 決定4)。
      const parts = boardProse({
        db: this.options.db,
        recordDir: this.options.transcripts.dir,
        registry,
        task,
        spawnedEventId: spawned,
        definition: agent.definition,
        workspaceSkillNames: injection.carried,
        skillCallNames: injection.skillCallNames,
        injectedSkills: { workspace: place.name, skills: injection.injected },
        prBodyForm: injection.prBodyForm && { workspace: place.name, ...injection.prBodyForm },
        profile: agent.profile,
        doctrine: codexDoctrine(verbs),
        verbs,
        githubVerbs: github.verbs,
        proxied,
        allowedDomains: workspace.allowed_domains,
        memory,
        material,
      });
      const prompt = workerPromptRecord("codex", parts, taskPrompt(task), workspaceInstructions);
      const transcript = this.options.transcripts.open(task.id, sessionId, spawned, prompt);
      const submitted = promptInput(prompt);
      // issue #2570: 停止の帰責の門はこの session の Episode の投影が決着するまで開かない
      markProjectionPending(this.options.db, spawned);
      const hookLedger = this.options.transcripts.hookLedgerPath(task.id, spawned);
      const child = this.containers.open(String(sessionId), "worker_session").spawn(
        this.options.executable,
        workerExecArgs(workspacePath, workerConfig(checked.translation, sessionHooks(hookLedger, transcript.limit)), setting.model),
        { cwd: workspacePath, env, stdin: "pipe" },
      );
      // ADR 0477 決定3: どの記録も session の上限までで、届けば回収する
      this.containers.watchIngest(String(sessionId), transcript.limit, (onLimit) => recordSession(child, transcript, { subagent_ledger: subagentLedger, hook_ledger: hookLedger }, onLimit));
      // ADR 0316 決定1: 1つの読み手に1行ずつ食わせる(起動時の復旧は transcript から同じ読み手へ)
      const streamObserved = codexStreamObservation();
      const flushStdout = readLines(child.stdout, (line) => observeCodexLine(streamObserved, parseJsonl(line)));
      const finishStderrTail = readStderrTail(child.stderr);
      // ADR 0261 決定2 の Status 追記: 盤面の停止が作り出しうる失敗を上限到達と読まないよう、停止を届けた時点で読んでいたかを控える
      let turnFailedBeforeStop: boolean | undefined;
      const root = {
        stop: () => {
          if (child.kill("SIGINT")) turnFailedBeforeStop ??= streamObserved.turnFailed;
        },
      };
      this.running.set(task.id, root);
      child.on("error", (error) =>
        settleFailure("codexSpawnError", error, {
          spawnFailed: () => {
            const errno = error as NodeJS.ErrnoException;
            // "error" は spawn 専用ではない(kill の失敗も撃つ)—— 走っている session を落とさず、
            // worker が1度も走らなかった事実も書かない(Claude adapter と同じ、ADR 0118)
            if (!errno.syscall?.startsWith("spawn")) {
              console.error(`[codex-worker] error on task ${task.id}:`, error);
              return;
            }
            this.running.delete(task.id);
            spawnFailed({ error_code: errno.code ?? null, message: error.message });
          },
        }));
      // ADR 0201: 確定点は exit でなく root の出力の読み切り(see settleOnOutputClose)。
      const settle = (code: number | null, signal: NodeJS.Signals | null, outputClosed: boolean) => {
        if (this.running.get(task.id) === root) this.running.delete(task.id);
        flushStdout();
        const fields = codexExitFields(streamObserved);
        const exit: WorkerExit = { exit_code: code, signal, stderr_tail: finishStderrTail(), reported_error: fields.reported_error, last_message: fields.last_message };
        // ADR 0331 決定3・7: #2701 の実測した署名だけを資源に帰属させ、観測値を理由に残す。登録は `writes` が worker_exited の後に置く
        const mcpStop: ResourceStop | undefined =
          exit.exit_code === 1 && exit.stderr_tail?.includes("Failed to initialize session: required MCP servers failed to initialize: tidepool:")
            ? { quarantine: "workerMcpReachability", value: "codex", reason: `this Codex worker session exited with code 1: ${exit.stderr_tail}` }
            : undefined;
        // ADR 0083 追記10: Claude adapter と同じ閉じる1本で、worker_exited を書いたあとに Precedent を投影する(ADR 0315 決定1)。
        // ADR 0315 決定2: 所要時間はこの時刻から導く —— 受理の撃ち直しが受理の時刻を書かないよう、撃つ時には読まない
        let exitedAt = this.options.clock.now();
        // ADR 0342 決定6: 中身と順序は adapter が持ち(ADR 0338 決定4)、盤面の runner が撃つ。exit は撃つ時に読む —— `usage_recheck` は分類の解決で入る
        const writes: TeardownAction[] = [
          ...closeSessionActions(
            this.options.db,
            () => ({
              taskId: task.id,
              actorId: agent.name,
              payload: {
                kind: "worker_exited",
                ...exit,
                worker_spawned_event_id: spawned,
                output_closed: outputClosed,
                ...fields,
              },
              at: exitedAt,
            }),
            removeSessionDirs,
            () => projectWhenTranscriptCloses(this.options.db, transcript.stream, { workerSpawnedEventId: spawned, transcriptPath: transcript.streamPath, taskId: task.id },
              (step) => this.options.onSessionCloseStep ? this.options.onSessionCloseStep(task.id, spawned, step) : step()),
          ),
          ...(mcpStop ? [() => registerResourceStop(this.options.db, mcpStop.quarantine, mcpStop.value, mcpStop.reason, this.options.clock.now())] : []),
        ];
        // 本番は常に `onWorkerExited` を配線する(ADR 0043 の釘)。これは盤面の一撃を持たない構成のため
        const fire = () => {
          for (const write of writes) write();
        };
        // ADR 0338 決定1: 読み手(ターン)・process の事実(MCP の起動時 exit)・probe(cap)の3出所を同じ束にする。
        // 停止の登録は `writes` の中で、盤面は分類を待って撃ってから決める(決定2)
        const facts = (classification: WorkerExitClassification["classification"]): WorkerExitClassification => ({
          sessionId,
          workerSpawnedEventId: spawned,
          turnRan: streamObserved.turnRan,
          ...(mcpStop && { stop: { registered: { kind: "session_stopped_by_resource", ...mcpStop, worker_spawned_event_id: spawned } } }),
          classification,
          writes,
        });
        const { onWorkerExited, usageProbe: probe } = this.options;
        if (!streamObserved.turnFailed || !probe) {
          if (onWorkerExited) onWorkerExited(task.id, exit, facts({ capInterrupted: false }));
          else fire();
          return;
        }
        // ADR 0309: exit の逐語は即時に渡す。分類は値だけを運び、書き込みは運ばない(決定4 / ADR 0342 決定6)
        let probeStop: ResourceStop | undefined;
        if (!mcpStop) writes.push(() => {
          if (probeStop) registerResourceStop(this.options.db, probeStop.quarantine, probeStop.value, probeStop.reason, this.options.clock.now());
        });
        const classification = recheckUsage(probe, () => this.options.clock.now()).then(({ usage_recheck, stop }) => {
          exit.usage_recheck = usage_recheck;
          exitedAt = this.options.clock.now();
          // shortcut: MCP と probe の停止が同じ session に重なる形は未実測で、MCP を残す。観測されたら束に2つ載せる(ADR 0348 決定4)
          probeStop = mcpStop ? undefined : stop;
          return {
            capInterrupted: usage_recheck.result === "full" && turnFailedBeforeStop !== false,
            ...(probeStop && { stop: { registered: { kind: "session_stopped_by_resource" as const, ...probeStop, worker_spawned_event_id: spawned } } }),
          };
        });
        if (onWorkerExited) onWorkerExited(task.id, exit, facts(classification));
        else void classification.then(fire);
      };
      // ADR 0109 決定4: root の exit は容器に残るものが孤児である証拠 —— 読み切りを待たずに
      // 強制回収を撃つ(ADR 0201 決定1)。Harness 非依存に、盤面 supervisor 経由。
      settleOnOutputClose(child, this.options.clock, this.options.reclaimTimeout ?? RECLAIM_TIMEOUT, () => this.containers.forceReclaim(String(sessionId)), settle);
      sendWorkerPrompt(child, submitted.user, `[codex-worker] could not send prompt for task ${task.id}:`, () => this.containers.forceReclaim(String(sessionId)));
    })().catch((error) => {
      // shortcut: spawn が同期で投げると開いた transcript の2本の fd は閉じない(Claude adapter と同じ
      // 稀な経路)。積み上がりが観測されたらここで destroy する。
      // ADR 0433 決定2: scheduler の catch の外なので、検査のあとの同期 throw(quarantine の登録、spawn まで、
      // spawn のあとの配線)は、下の2つの例外を除いて spawn_failed に落とす —— 未処理の reject にしない。
      // 例外は、盤面全体の停止へ渡す transcript が開けない器の失敗(ADR 0266 決定4)と、registry の止まり
      this.running.delete(task.id);
      settleFailure("codexNeverRan", error, {
        recordContainerHalt: ({ cause }) => {
          removeSessionDirs();
          this.options.onRecordContainerFailed?.(task.id, sessionId, cause as RecordContainerError);
        },
        // ADR 0444 決定3: 止まりは読み込みの1点が立て済み —— spawn の失敗にせず `todo` へ戻す
        raisedStop: ({ cause }) => {
          removeSessionDirs();
          stopped((cause as RegistryUnreadableError).stop);
        },
        spawnFailed: () => {
          this.containers.observeAllotmentHit(String(sessionId), error); // 区画が尽きていれば、盤面の一撃が失敗でなく停止にする
          spawnFailed({
            error_code: (error as NodeJS.ErrnoException).code ?? null,
            message: error instanceof Error ? error.message : String(error),
          });
        },
      });
    });
  }

  /** Codex folds up on SIGINT; force/reclaimed belong to ProcessContainers. */
  gracefulStop(taskId: string): void {
    this.running.get(taskId)?.stop();
  }

  async checkUsage(): Promise<string | null> {
    return null;
  }
}
