import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import { DEFAULT_INTERVIEWER_NAME } from "../src/defaults.js";
import { appendEvent, latestEventOfTask, listEvents, taskDecisionLog } from "../src/events.js";
import { applyExecutionSettingsChange, executionSettingsFor } from "../src/execution-setting.js";
import { buildMemoryInjection } from "../src/memory.js";
import { type MetaReviewSubject, registerMetaReview } from "../src/meta-review.js";
import { registerQuarantine, tableRowValue, workspaceContainmentValue } from "../src/quarantine.js";
import { questionKindOf } from "../src/question-kind.js";
import { getTask, listChildren, sessionRealEnvironmentCheckout, type Task } from "../src/tasks.js";
import { tierIdOf } from "../src/tier.js";
import type { WatchdogConfig } from "../src/watchdog.js";
import { UnknownWorkspaceError, type WorkspaceConfig } from "../src/workspace.js";
import type { WorkspaceDeletionReferences } from "../src/workspace-create.js";
import { leaks } from "./board-term-check.js";
import { FakeContainerRuntime, noSkillPings, recordingSpawn, withHealthyUsage } from "./fakes.js";
import {
  addSubmodule,
  api,
  type BootOptions,
  bootTidepool,
  breakCheckoutStaging,
  callAsTask,
  checkoutOf,
  children,
  claudeWorkerOnBoard,
  commit,
  commitWork,
  completeMetaReviews,
  driftable,
  expectPoseReclaimed,
  failGitCommits,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  gitObjectFileCount,
  HOUR,
  leaveBaseline,
  makeRemoteBackedWorkspace,
  makeWorkspace,
  managementMcpClient,
  mcpClient,
  object,
  poseThroughAudit,
  QUIET_EXIT,
  questions,
  readFollowingNext,
  registerQuestion,
  rewriteTreeContext,
  routingMaterialViaWebui,
  runNow,
  STAGING_FAILURES,
  STORED_TREE_CONTEXT_RENDERED,
  servedQuarantineQuestion,
  sessionId,
  shimGit,
  startFirstMetaReviewViaWebui,
  submoduleSource,
  type Tidepool,
  WORK_COMPLETION,
  WORKER_SPAWNED,
} from "./harness.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

// Interview の盤面境界(登録 → 出題 → 統合復帰 → 採点完了)。振る舞いは interview.test.ts の domain 層で一度ずつ言い、
// ここは扉の写像だけを言う(ADR 0107)。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

const opus46 = { provider: "anthropic", model: "claude-opus-4-6", effort: "high" };
const sol = { provider: "openai", model: "gpt-5.6-sol", effort: "high" };
const INTERVIEW = { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "frontier" };
const CHILD = { title: "probe", purpose: "run the probe", completion_criteria: "the probe's deliverable" };
const FINDINGS = "the parser probe separates the targets";
const POSE = { title: "add a parser", probe: "write a parser for the config format", completion_criteria: "the parser handles every sample", rubric: "tests pass, no new dependency" };
/** root が出題し、監査の受理で立った受験者の id を返す。 */
const pose = async (rootId: string) => (await poseThroughAudit(t, rootId, POSE)) as [string, ...string[]];

/** 既定 agent(scripted worker の id)を anthropic だけで持つ盤面。学習器は既定で昇格済み。 */
let workspacePath: string;
/** boot の既定の workspace —— `WorkerSessions` が注入に渡す宣言(ADR 0435 決定1)。 */
let bootedWorkspace: WorkspaceConfig;
/** 既定 agent の定義。テストが Provider を差し替えて、登録の後に走れなくなった盤面を作れる。 */
let definition: { provider: string[]; tier: undefined };
async function boot({
  promoted = true,
  watchdog,
  workspace,
  resolveWorkspace,
  workspaceAdmin,
}: { promoted?: boolean; watchdog?: WatchdogConfig; workspace?: WorkspaceConfig; resolveWorkspace?: BootOptions["resolveWorkspace"]; workspaceAdmin?: BootOptions["workspaceAdmin"] } = {}): Promise<Tidepool> {
  workspace ??= await makeWorkspace("reef");
  workspacePath = workspace.path;
  bootedWorkspace = workspace;
  definition = { provider: ["anthropic"], tier: undefined };
  const board: Tidepool = await bootTidepool({
    workspace,
    agentAdmin: { list: () => [{ name: "fake-worker", provider: "anthropic" } as AgentView] },
    taskExecutionCandidates: (task) => executionSettingsFor(board.db, definition, task),
    watchdog,
    resolveWorkspace,
    workspaceAdmin,
  });
  if (promoted) applyExecutionSettingsChange(board.db, { setting: "learner_promoted", value: true }, "webui", board.clock.now());
  return board;
}

async function moveMetaReviewToHead(subject: MetaReviewSubject): Promise<void> {
  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.meta_review_subject === subject);
  await api(t.baseUrl, "POST", `/api/tasks/${review.id}/move`, { after: null });
}

/** 初回の routing meta-review を先頭へ置き、出題で空いた slot を取らせる(setup)—— 監査は root についていく(ADR 0524 決定1)ので、後ろに並べると監査が先に走る。 */
async function queueRoutingReviewAhead(): Promise<void> {
  await routingMaterialViaWebui(t);
  await startFirstMetaReviewViaWebui(t, "routing");
  await moveMetaReviewToHead("routing");
}

it("登録の扉(WebUI の Register API・管理MCP)は interview を新しい欄で受け、扉の拒否をそれぞれの失敗(400・tool error)に写す —— 拒否の種類は interview.test.ts の domain 層(ADR 0273 決定9 / ADR 0107 決定3)", async () => {
  const workspace = await makeWorkspace("reef");
  t = await boot({
    workspace,
    resolveWorkspace: (name) => {
      if (name !== null && name !== workspace.name) throw new UnknownWorkspaceError(name);
      return workspace;
    },
  });
  const evidence = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD })).json;
  const fields = { ...INTERVIEW, measured_work: "a config parser", evidence_task_ids: [evidence.id], review_tier: "frontier", interview_targets: [opus46] };
  // registry に無い実環境の拒否は人間の扉(registerThroughHumanDoor)が持つ —— interview でこれを釘にするのはここだけ
  const unknown = { ...fields, workspace: "nowhere" };
  const refused = await api(t.baseUrl, "POST", "/api/tasks", unknown);
  expect(refused.status).toBe(400);
  expect(refused.json.error).toBe("unknown workspace: nowhere");
  const client = await managementMcpClient(t.baseUrl);
  try {
    const refusedMcp: any = await client.callTool({ name: "register_task", arguments: unknown });
    expect(refusedMcp.isError).toBe(true);
    expect(JSON.parse(refusedMcp.content[0].text).error).toBe("unknown workspace: nowhere");
    const root = await api(t.baseUrl, "POST", "/api/tasks", fields);
    expect(root.status).toBe(201);
    expect(root.json).toMatchObject({ type: "interview", title: INTERVIEW.title, tier: "frontier", review_tier: "frontier" });
    expect((await client.callTool({ name: "register_task", arguments: fields })).isError).toBeFalsy();
  } finally {
    await client.close();
  }
});

it("worker の decompose は type と Interview の欄を tool error で拒み、子を登録しない(ADR 0273 決定2)", async () => {
  t = await boot();
  const work = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD })).json;
  const child = { ...CHILD, type: "interview", hypothesis: "h", tier: "frontier", interview_targets: [opus46] };
  const result = await callAsTask(t, work.id, "decompose", { reason: "measure", children: [child] });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("Unrecognized keys");
  for (const key of ["type", "hypothesis", "interview_targets"]) expect(result.content[0].text).toContain(`"${key}"`);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.filter((task: any) => task.parent_id === work.id)).toEqual([]);
  expect(board.map((task: any) => task.type)).not.toContain("interview");
});

it("既定 agent が走らせられない対象(Provider が agent に無い)は、登録の扉(Register API・管理MCP)が名指して拒み、同じ対象の出題は session を回収して failure question に名指す(ADR 0253 決定3 / ADR 0424 決定2)", async () => {
  t = await boot();
  const refused = await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46, sol] });
  expect(refused.status).toBe(400);
  expect(refused.json.error).toContain(`${JSON.stringify(sol)} cannot run as fake-worker: its provider is not among fake-worker's providers`);
  const client = await managementMcpClient(t.baseUrl);
  const viaMcp: any = await client.callTool({ name: "register_task", arguments: { ...INTERVIEW, interview_targets: [sol] } });
  await client.close();
  expect(viaMcp.isError).toBe(true);
  expect(viaMcp.content[0].text).toContain("gpt-5.6-sol");
  expect(viaMcp.content[0].text).toContain("cannot run as fake-worker");
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json).toEqual([]);

  // 登録の後に既定 agent から Provider が外れた盤面: 同じ対象を人間の扉は今の文で拒み、root の出題は回収して出題も監査も登録しない
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  definition.provider = ["openai"];
  const again = await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] });
  expect(again.status).toBe(400);
  expect(again.json.error).toContain(`${JSON.stringify(opus46)} cannot run as fake-worker`);
  const posed: any = await callAsTask(t, root.id, "pose_probe", POSE);
  expect(posed.isError).toBe(true);
  expect(posed.content[0].text).toContain("this session is over");
  expect(t.containers.forceReclaims).toEqual([String(sessionId(t.db, root.id))]);
  const [failure, ...others] = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.parent_id === root.id);
  expect(others).toEqual([]);
  expect(failure).toMatchObject({ type: "question", title: expect.stringContaining("pose_probe"), question_cancel_option: "abandon" });
  expect(failure.purpose).toContain(`${JSON.stringify(opus46)} cannot run as fake-worker`);
  expect(failure.purpose).toContain(`fix the default agent's entry and answer "retry"`);
  await vi.waitFor(async () => expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  expect(await servedQuarantineQuestion(t, "workspace", root.id)).toBeUndefined();
});

/** その task の worker MCP の tools/list の名前。 */
async function tools(taskId: string) {
  const client = await mcpClient(t.mcpBaseUrl, taskId);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
}

/** interview の root の verb の一覧(ADR 0273 決定2・9)。 */
const ROOT_VERBS = [
  "get_current_task", "pose_probe", "report_broken_probe", "complete_interview", "escalate", "log_decision",
  "record_knowledge", "define_memory_branch", "browse_memory", "search_memory", "read_memory",
  "list_routing_shadow", "list_allocations", "list_precedents",
];

it("worker MCP の tool 一覧は type で決まる —— interview の root は出題の前後で同じ一覧を持ち、根拠があれば根拠の history の読み口を足す。受験者は分解の verb と記憶を書く verb を持たず、普通の work はどの Interview の verb も持たない(ADR 0273 決定2・9 / ADR 0268 決定2)", async () => {
  t = await boot();
  const work = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD })).json;
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const withEvidence = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, evidence_task_ids: [work.id], interview_targets: [opus46] })).json;
  const ordinary = await tools(work.id);
  expect(ordinary).toEqual(expect.arrayContaining(["decompose", "redecompose", "complete_task"]));
  for (const verb of [...ROOT_VERBS.filter((verb) => !ordinary.includes(verb)), "read_evidence_history"]) expect(ordinary).not.toContain(verb);
  expect((await tools(root.id)).sort()).toEqual([...ROOT_VERBS].sort());
  expect((await tools(withEvidence.id)).sort()).toEqual([...ROOT_VERBS, "read_evidence_history"].sort());
  // 出題の後に監査より先に拾われないように退かせる(setup)
  expect((await api(t.baseUrl, "POST", `/api/tasks/${withEvidence.id}/cancel`, {})).status).toBe(200);
  // 出題の前に対象の一覧を読める(#1924 User Story 3)
  await runNow(t, root.id);
  expect(JSON.parse((await callAsTask(t, root.id, "get_current_task", {})).content[0].text).interview_targets).toEqual([opus46]);
  const [childId] = await pose(root.id);
  expect((await tools(root.id)).sort()).toEqual([...ROOT_VERBS].sort());
  const unsplit = ordinary.filter((name) => name !== "decompose" && name !== "redecompose");
  expect(await tools(childId)).toEqual(unsplit.filter((name) => name !== "record_knowledge" && name !== "define_memory_branch"));
});

it("root の tools/list の complete_interview の説明は、旧本文の採点の規律(rubric どおり・名を推測しない・rubric を曲げない・答案ごとの決め手)を運ぶ(ADR 0275 決定3)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const client = await mcpClient(t.mcpBaseUrl, root.id);
  try {
    const description = (await client.listTools()).tools.find((tool) => tool.name === "complete_interview")?.description ?? "";
    for (const text of [
      "as written — not against the best answer you saw, and not against each other",
      "The board withholds which agent and model ran it; do not guess one.",
      "naming for each answer what decided its score: the deliverable and its evidence, not the confidence of the prose.",
      "Do not bend the rubric after reading the answers: if they show the probe or rubric itself was broken",
    ]) {
      expect(description).toContain(text);
    }
  } finally {
    await client.close();
  }
});

it("root の get_current_task は仮説・測る仕事・根拠の id・測る段・実環境を読む checkout の在り処と許可ドメインを載せる(ADR 0273 決定9 / ADR 0426 決定3)", async () => {
  const workspace = { ...(await makeWorkspace("reef")), allowed_domains: ["registry.npmjs.org"], review_allowed_commands: ["npm test"] };
  t = await boot({ workspace });
  const evidence = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD })).json;
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, measured_work: "a config parser", evidence_task_ids: [evidence.id], interview_targets: [opus46] })).json;
  await runNow(t, root.id);
  const { interview } = JSON.parse((await callAsTask(t, root.id, "get_current_task", {})).content[0].text);
  expect(interview).toEqual({
    hypothesis: INTERVIEW.hypothesis,
    measured_work: "a config parser",
    evidence_task_ids: [evidence.id],
    measured_tier: { name: "frontier", description: expect.any(String) },
    real_environment: sessionRealEnvironmentCheckout(t.db, root.id)!.path,
    allowed_domains: ["registry.npmjs.org"],
  });
});

// #4460: worker の走らない読み専用の checkout には sandbox の stub の exclude を書かない
it("root の pickup は task の checkout にだけ info/exclude を書き、実環境を読む checkout には書かない", async () => {
  t = await boot({ workspace: await makeWorkspace("reef") });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await runNow(t, root.id);
  const checkout = checkoutOf(t.db, root.id);
  const realEnvironment = sessionRealEnvironmentCheckout(t.db, root.id)!.path;

  expect(existsSync(join(checkout, ".git", "info", "exclude"))).toBe(true);
  expect(existsSync(join(realEnvironment, ".git", "info", "exclude"))).toBe(false);
});

it("実環境の名前が registry から消えた(drift)root の get_current_task は、記録した在り処を載せて許可ドメインを空にし、Quarantine を立てない(ADR 0426 決定3 / ADR 0363 決定2)", async () => {
  const workspace = { ...(await makeWorkspace("reef")), allowed_domains: ["registry.npmjs.org"] };
  const registry = driftable(workspace);
  t = await boot({ workspace, resolveWorkspace: registry.resolveWorkspace });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await runNow(t, root.id);
  const realEnvironment = sessionRealEnvironmentCheckout(t.db, root.id)!.path;
  registry.drifted = true;

  const read: any = await callAsTask(t, root.id, "get_current_task", {});

  expect(read.isError).toBeFalsy();
  const { interview } = JSON.parse(read.content[0].text);
  expect(interview.real_environment).toBe(realEnvironment);
  expect(interview.allowed_domains).toEqual([]);
  expect(await servedQuarantineQuestion(t, "workspace", workspace.name)).toBeUndefined();
});

it("管理 MCP の register_task に空の測る仕事を渡すと、root の get_current_task の interview に測る仕事が載らない(ADR 0273 決定9)", async () => {
  t = await boot();
  const client = await managementMcpClient(t.baseUrl);
  try {
    expect((await client.callTool({ name: "register_task", arguments: { ...INTERVIEW, measured_work: "", interview_targets: [opus46] } })).isError).toBeFalsy();
  } finally {
    await client.close();
  }
  const [root] = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  await runNow(t, root.id);
  const { interview } = JSON.parse((await callAsTask(t, root.id, "get_current_task", {})).content[0].text);
  expect(interview).not.toHaveProperty("measured_work");
});

it("根拠の history の読み口は根拠の task の判断・記憶の書き込み・完了報告と保存した欄名で描いた木の文脈・配分評価を history の行で返し、根拠でない task は拒む(ADR 0273 決定9)", async () => {
  t = await boot();
  const evidence = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD })).json;
  const other = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD })).json;
  await runNow(t, evidence.id);
  await callAsTask(t, evidence.id, "log_decision", { line: "chose a hand-written lexer" });
  // setup のみ: 記憶の書き込みの行(書く経路は tests/memory-write-record.test.ts)
  appendEvent(t.db, { taskId: evidence.id, actorId: "tako", origin: "worker", at: t.clock.now(), payload: { kind: "memory_written", line: "wrote knowledge #1 \"lexer\" at build (whole board)", created: [1], invalidated: [] } });
  commitWork(checkoutOf(t.db, evidence.id), "lexer.txt", "lexer\n");
  await callAsTask(t, evidence.id, "complete_task", WORK_COMPLETION);
  rewriteTreeContext(t.db, evidence.id);
  // setup のみ: 報告の後に盤面が戻した指示の file(写す経路は tests/completion-reported.test.ts)—— 完了の行に task の行の成果として付く(ADR 0466 決定9)
  const reverted = { commit: "abc123", paths: ["CLAUDE.md"] };
  t.db.prepare("UPDATE tasks SET instruction_files_reverted_by_board = ? WHERE id = ?").run(JSON.stringify(reverted), evidence.id);
  // 根拠の task には子(完了時レビュー)が立つ —— その行が返らないことを下で言う
  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.parent_id === evidence.id);
  expect(review.type).toBe("review");
  const allocation = { kind: "allocation_reviewed", review_task_id: other.id, worker_spawned_event_id: 1, judge: { provider: "anthropic", model: "claude-opus-4-6", effort: "high" }, allocation: "overpowered", cause: "capability", evidence: "a cheaper row would do" } as const;
  const reviewed = appendEvent(t.db, { taskId: evidence.id, actorId: "tidepool", origin: "board", at: t.clock.now(), payload: allocation as never });
  const [decided, written, completed] = taskDecisionLog(t.db, evidence.id).map((e) => e.id);
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, evidence_task_ids: [evidence.id], interview_targets: [opus46] })).json;
  await runNow(t, root.id);

  const read: any = await callAsTask(t, root.id, "read_evidence_history", { task_id: evidence.id });
  expect(read.isError).toBeFalsy();
  // 根拠の task 自身の行だけ —— 完了時レビュー(子)の行は返さない
  expect(JSON.parse(read.content[0].text).history).toEqual([
    { id: decided, decision: "chose a hand-written lexer" },
    { id: written, memory_written: "wrote knowledge #1 \"lexer\" at build (whole board)" },
    { id: completed, completion: WORK_COMPLETION.completion_report, tree_context: STORED_TREE_CONTEXT_RENDERED, instruction_files_reverted_by_board: reverted },
    { id: reviewed, allocation_review: { allocation: "overpowered", cause: "capability", evidence: "a cheaper row would do" } },
  ]);
  const refused: any = await callAsTask(t, root.id, "read_evidence_history", { task_id: other.id });
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain(`${other.id} is not an evidence task of this Interview`);
});

/** root の面接室: 盤面の規約の基点(harness の既定は盤面の dir の下の workspaces)の下の root の id、実体の綴り。 */
const roomOf = (rootId: string) => realpathSync(join(t.dir, "workspaces", rootId));
/** root・受験者の最後に開いた task の checkout(ADR 0356 決定1・2): worker の区画(ADR 0477 決定4)の task id の下、pickup ごとの番地。 */
const lastCheckoutOf = (taskId: string) => latestEventOfTask(t.db, taskId, "task_checkout_opened")!.payload.path;
/** task の読み専用の checkout の番地(区画 / `<task id>.reads` / pickup の event id / root id、ADR 0361 決定1)に当たる matcher。 */
const readCheckoutAt = (taskId: string, rootId: string) => {
  const reads = join(t.areaPath, `${taskId}.reads`).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return expect.stringMatching(new RegExp(`^${reads}/\\d+/${rootId}$`));
};

// 旧: root は面接室で走り、面接室の HEAD が root のブランチに乗った(ADR 0273 決定1)。ADR 0356 決定1 の後は root も受験者も面接室から開いた task の checkout で走り、面接室の HEAD は main のまま
it("root の pickup は面接室を盤面の規約の基点の下に root の id で作り、root は面接室の外の task の checkout で走り、受験者は worker の区画の自分の id の checkout で走る —— 面接室の HEAD は main、実環境に受験者のブランチは立たず、受験者の workspace 列は実環境の名前で、受験者の詳細は checkout の在り処を運ばず、決着した後の実環境の削除の門は残った面接室を数えない(ADR 0273 決定1・8 / ADR 0276 決定1 / ADR 0356 決定1 / ADR 0485 決定3)", async () => {
  const deletions: WorkspaceDeletionReferences[] = [];
  t = await boot({ workspaceAdmin: { delete: async (_input, references) => (deletions.push(references), { checkout: "/checkout" }) } });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const room = roomOf(root.id);

  const opened = (await api(t.baseUrl, "GET", `/api/tasks/${root.id}/events`)).json.filter((e: any) => e.kind === "interview_room_opened");
  expect(opened.map((e: any) => e.payload.path)).toEqual([room]);
  expect(git(room, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(lastCheckoutOf(root.id).startsWith(`${room}/`)).toBe(false);
  const [childId] = await pose(root.id);
  await completeMetaReviews(t);

  // checkout の中身(出題の head から分岐し、面接室にブランチを立てない)は interview-pin-branch.test.ts の domain 層で言う
  expect(t.worker.started.at(-1)!.id).toBe(childId);
  expect(git(workspacePath, "branch", "--list", `task/${root.id}`, `task/${childId}`)).toBe("");
  const detail = (await api(t.baseUrl, "GET", `/api/tasks/${childId}`)).json;
  expect(detail.workspace).toBe("reef");
  // ADR 0485 決定3: 詳細は受験者の checkout の在り処を運ばない
  expect(detail).not.toHaveProperty("examinee_checkout");
  expect(dirname(lastCheckoutOf(childId))).toBe(join(t.areaPath, childId));

  await callAsTask(t, childId, "escalate", { context: "which format?", questions: [{ title: "which format?", options: ["yaml", "toml"], recommendation: "yaml" }] });
  t.worker.exit(childId);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${root.id}/cancel`, {})).status).toBe(200);
  expect((await api(t.baseUrl, "DELETE", "/api/workspaces/reef", { confirm: true })).status).toBe(200);
  expect(deletions.map((references) => references.countUnsettledTasks("reef"))).toEqual([0]);
  expect(existsSync(join(room, ".git"))).toBe(true);
});

it("root の pickup は読む実環境を remote へ追従させる —— origin の main が進んでいれば実環境の origin/main と作業ツリーが進み、実環境に root のブランチは立たない(issue #2223 / ADR 0052 決定1・2)", async () => {
  const { workspace, publish } = await makeRemoteBackedWorkspace("reef");
  publish("merged.txt", "landed on the remote\n", "merge on the remote");
  t = await boot({ workspace });

  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;

  expect(t.worker.started.at(-1)!.id).toBe(root.id);
  expect(git(workspace.path, "rev-parse", "refs/remotes/origin/main")).toBe(git(workspace.repo!, "rev-parse", "main"));
  expect(git(workspace.path, "rev-parse", "HEAD")).toBe(git(workspace.path, "rev-parse", "refs/remotes/origin/main"));
  expect(existsSync(join(workspace.path, "merged.txt"))).toBe(true);
  expect(git(workspace.path, "branch", "--list", `task/${root.id}`)).toBe("");
});

// 旧: retry_of と根拠の読み口の interview_room は面接室の在り処だった(ADR 0273 決定9)。ADR 0361 決定1 の後は worker の面ではこの session の読み専用の checkout
it("root の envelope は実環境の在り処を持ち、retry の新しい root は旧い面接室を読む在り処を retry_of で、根拠が Interview の root ならその面接室を読む在り処を根拠の読み口で受ける —— どちらも面接室の path でなくこの session の読み専用の checkout、面接室は root の決着後も残り、読む面接室が残っていれば pickup は止まらない(ADR 0273 決定1・9 / ADR 0277 追記 決定1 / ADR 0361 決定1)", async () => {
  t = await boot();
  const first = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await pose(first.id);
  const measured = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, evidence_task_ids: [first.id], interview_targets: [opus46] })).json;
  // 受験者が決着すると戻る first より先に拾わせる
  await api(t.baseUrl, "POST", `/api/tasks/${measured.id}/move`, { after: null });
  await runNow(t, measured.id);

  const read = JSON.parse((await callAsTask(t, measured.id, "read_evidence_history", { task_id: first.id })).content[0].text);
  expect(read.interview_room).toEqual(readCheckoutAt(measured.id, first.id));
  expect(read.interview_room).not.toBe(roomOf(first.id));

  const retried = (await api(t.baseUrl, "POST", `/api/tasks/${first.id}/retry`, {})).json;
  await api(t.baseUrl, "POST", `/api/tasks/${retried.id}/move`, { after: null });
  expect((await callAsTask(t, measured.id, "pose_probe", POSE)).isError).toBeFalsy();
  t.worker.exit(measured.id);
  await runNow(t, retried.id);
  expect(t.worker.started.at(-1)!.id).toBe(retried.id);
  const current = JSON.parse((await callAsTask(t, retried.id, "get_current_task", {})).content[0].text);
  expect(current.history).toContainEqual({ id: expect.any(Number), retry_of: expect.objectContaining({ previous_root_id: first.id, interview_room: readCheckoutAt(retried.id, first.id) }) });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${first.id}`)).json.status).toBe("cancelled");
  expect(existsSync(join(roomOf(first.id), ".git"))).toBe(true);
  // 読む面接室がどれも残っていれば、pickup は止まらない(ADR 0277 追記 決定1)
  for (const id of [measured.id, retried.id]) expect(await pickupStops(id)).toEqual([]);
  expect((await questions(t)).filter((q) => q.status !== "done" && q.question_quarantine_kind === "workspace")).toEqual([]);
});

/** その task の pickup_stopped の payload を順に。 */
const pickupStops = async (taskId: string) =>
  (await api(t.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json.filter((e: any) => e.kind === "pickup_stopped").map((e: any) => e.payload);
/** 面接室の在り処が消えた(repo が無い)ときの pickup の停止。名前は面接室の root id、理由は在り処と repo が無いことを名指す。 */
const goneRoomStop = (roomRootId: string, room: string) => ({
  kind: "pickup_stopped",
  quarantine: "workspace",
  value: roomRootId,
  reason: expect.stringMatching(new RegExp(`${room}.*repository is gone`)),
});
/** 消えた面接室で止まった task: 停止は1度だけ、worker は起きず todo へ戻り、quarantine が開いている間キューで外れる。 */
async function expectStoppedOnGoneRoom(taskId: string, roomRootId: string, room: string) {
  await vi.waitFor(async () => expect(await pickupStops(taskId)).toHaveLength(1));
  expect(await pickupStops(taskId)).toEqual([goneRoomStop(roomRootId, room)]);
  expect(t.worker.started.map((s) => s.id)).not.toContain(taskId);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${taskId}`)).json.status).toBe("todo");
  expect(await queueStatus(taskId)).toBe("skipped");
  const quarantine = await servedQuarantineQuestion(t, "workspace", roomRootId);
  expect(quarantine).toBeDefined();
  return quarantine;
}

// 旧: 人間が在り処に `git init` した空の repo を置いた回答の後に root が走り、sandbox の読みと根拠の読み口は面接室の path を運んだ(ADR 0277 追記 決定2)。
// ADR 0361 決定1 の後は読み手が面接室から出題の head を fetch するので、出題した root の面接室は空で作り直す出口を予告せず、その回答も拒む
it.each(["directory", "repository"])("出題した根拠の root の面接室の在り処が消えると、それを読む root の pickup は worker を起こさずにその面接室の quarantine に落ちて todo へ戻り、空で作り直す出口を予告せず、直さない回答も `git init` した空の repo の回答も拒まれ、人間が在り処を復元した回答の後は root が走り、sandbox の読みと根拠の読み口は面接室でなく読み専用の checkout を運ぶ(ADR 0277 追記 決定1・2 / ADR 0329 決定5 / ADR 0361 決定1)", async (gone) => {
  t = await boot();
  const first = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const score = await scoring(first.id);
  expect((await callAsTask(t, score.id, "complete_interview", score.args)).isError).toBeFalsy();
  t.worker.exit(first.id);
  await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD });
  const measured = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, evidence_task_ids: [first.id], interview_targets: [opus46] })).json;
  await api(t.baseUrl, "POST", `/api/tasks/${measured.id}/move`, { after: null });
  const room = roomOf(first.id);
  const moved = gone === "directory" ? room : join(room, ".git");
  renameSync(moved, `${room}.aside`);
  await runNow(t, measured.id);

  const quarantine = await expectStoppedOnGoneRoom(measured.id, first.id, room);
  expect(quarantine.purpose).not.toContain("answer `run with an empty room` to have the board re-create it empty");
  const refused = await api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["repaired by hand"] });
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain(room);
  expect(existsSync(join(room, ".git"))).toBe(false);
  mkdirSync(room, { recursive: true });
  git(room, "init", "--quiet", "--initial-branch=main");
  const empty = await api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["created by hand"] });
  expect(empty.status).toBe(409);
  // 旧: 出題の head が引けないと拒んだ。ADR 0373 決定1 の後は、それより前の比較が空の repo の消えた ref を名指して拒む
  expect(empty.json.error).toContain("refs changed since the board's baseline");
  rmSync(moved, { recursive: true });

  // 解除後の読みに渡る path は実 adapter の spawn 設定で見る。quarantine 中の同じ盤面を引き継ぐ
  const dir = t.dir;
  const workspace = { name: "reef", path: workspacePath };
  const registryDir = await makeRegistry({ "workspaces.yaml": `reef:\n  path: ${JSON.stringify(workspace.path)}\n` });
  const logDir = await tempDir("repaired-room-reader-logs-");
  const proc = recordingSpawn();
  onTestFinished(proc.removeClaudeTaskTempsAndConfigDirs);
  await t.stopServer();
  t = await bootTidepool({
    dir,
    workspace,
    containerRuntime: new FakeContainerRuntime(proc.spawn),
    workerAdapter: (deps) => withHealthyUsage(claudeWorkerOnBoard(deps, {
      registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME },
      agent: "deckhand",
      workspace: workspace.name,
      workspacesDir: join(dir, "workspaces"),
      mcpUrl: "http://127.0.0.1:1/mcp",
      logDir,
      ...noSkillPings,
    }), deps.clock),
  });

  renameSync(`${room}.aside`, moved);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["restored by hand"] })).status).toBe(200);
  await runNow(t, measured.id);

  const spawned = await vi.waitFor(() => {
    const call = proc.calls.find((call) => call.args.some((arg) => arg.endsWith(`${measured.id}.sandbox.json`)));
    expect(call).toBeDefined();
    return call!;
  });
  const settingsPath = spawned.args[spawned.args.indexOf("--settings") + 1]!;
  const { allowRead } = JSON.parse(readFileSync(settingsPath, "utf8")).sandbox.filesystem;
  expect(allowRead).toContainEqual(readCheckoutAt(measured.id, first.id));
  expect(allowRead).not.toContain(room);
  const read = JSON.parse((await callAsTask(t, measured.id, "read_evidence_history", { task_id: first.id })).content[0].text).interview_room;
  expect(read).toEqual(readCheckoutAt(measured.id, first.id));
  expect(allowRead).toContain(read);
});

/** 面接室の `.git` を gitfile に差し替える(linked worktree・submodule の形、ADR 0146)。戻す関数を返す。 */
function gitFileRoom(room: string): () => void {
  renameSync(join(room, ".git"), join(room, ".git.real"));
  writeFileSync(join(room, ".git"), "gitdir: /nowhere\n");
  return () => {
    rmSync(join(room, ".git"));
    renameSync(join(room, ".git.real"), join(room, ".git"));
  };
}
const gitFileRoomStop = (roomRootId: string) => ({ kind: "pickup_stopped", quarantine: "workspace", value: roomRootId, reason: expect.stringContaining(".git is not a directory") });
const roomOpenedEvents = async (rootId: string) =>
  (await api(t.baseUrl, "GET", `/api/tasks/${rootId}/events`)).json.filter((e: any) => e.kind === "interview_room_opened");

it("根拠の root の面接室の `.git` が gitfile なら、それを読む root の pickup は自分の面接室を作らずにその面接室の root id で止まり、解除は拒まれ、`.git` をディレクトリに戻した回答の後は root が走る(ADR 0329 追記 決定7・8)", async () => {
  t = await boot();
  const first = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const score = await scoring(first.id);
  expect((await callAsTask(t, score.id, "complete_interview", score.args)).isError).toBeFalsy();
  t.worker.exit(first.id);
  await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD });
  const measured = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, evidence_task_ids: [first.id], interview_targets: [opus46] })).json;
  await api(t.baseUrl, "POST", `/api/tasks/${measured.id}/move`, { after: null });
  const restore = gitFileRoom(roomOf(first.id));
  await runNow(t, measured.id);

  await vi.waitFor(async () => expect(await pickupStops(measured.id)).toEqual([gitFileRoomStop(first.id)]));
  expect(t.worker.started.map((s) => s.id)).not.toContain(measured.id);
  expect(await roomOpenedEvents(measured.id)).toEqual([]);
  expect(existsSync(join(t.dir, "workspaces", measured.id))).toBe(false);
  const quarantine = await servedQuarantineQuestion(t, "workspace", first.id);
  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["restored by hand"] });
  expect((await answer()).status).toBe(409);

  restore();
  expect((await answer()).status).toBe(200);
  await runNow(t, measured.id);
  expect(t.worker.started.map((s) => s.id)).toContain(measured.id);
});

it("root の面接室の在り処が root の session の後に消えると、root 配下の監査の pickup は worker を起こさずに面接室の quarantine に落ちて todo へ戻る(ADR 0277 追記 決定1)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await queueRoutingReviewAhead();
  const { audit_id } = JSON.parse((await callAsTask(t, root.id, "pose_probe", POSE)).content[0].text);
  t.worker.exit(root.id);
  const room = roomOf(root.id);
  rmSync(room, { recursive: true });
  await completeMetaReviews(t);

  await expectStoppedOnGoneRoom(audit_id, root.id, room);
  // ADR 0361 決定1: 門が読む場所の名前で止めるので、読み専用の checkout は作られない
  expect(existsSync(join(t.areaPath, `${audit_id}.reads`))).toBe(false);
});

it("root の session 中に面接室の在り処が消えると、escalate の後始末は面接室の quarantine に落ち、その理由は在り処を名指す(issue #2722)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const room = roomOf(root.id);
  rmSync(room, { recursive: true });
  const escalation = { context: "which format?", questions: [{ title: "which format?", options: ["yaml", "toml"], recommendation: "yaml" }] };
  expect((await callAsTask(t, root.id, "escalate", escalation)).isError).toBeFalsy();
  t.worker.exit(root.id);

  const quarantine = await vi.waitFor(async () => (await servedQuarantineQuestion(t, "workspace", root.id)) ?? Promise.reject(new Error("no quarantine yet")));
  // 下の述語の一覧は元から在り処を名指すので、停止の理由の文(一覧の前)だけを見る
  const reason = quarantine.purpose.split("Tasks in this workspace")[0];
  expect(reason).toContain(room);
  expect(reason).not.toContain("spawnSync git ENOENT");
});

it("root の面接室の `.git` が gitfile なら、root 配下の監査の pickup は root id で止まり、解除は拒まれ、`.git` をディレクトリに戻した回答の後は監査が走る(ADR 0329 追記 決定7・8)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await queueRoutingReviewAhead();
  const { audit_id } = JSON.parse((await callAsTask(t, root.id, "pose_probe", POSE)).content[0].text);
  t.worker.exit(root.id);
  const restore = gitFileRoom(roomOf(root.id));
  await completeMetaReviews(t);

  await vi.waitFor(async () => expect(await pickupStops(audit_id)).toEqual([gitFileRoomStop(root.id)]));
  expect(t.worker.started.map((s) => s.id)).not.toContain(audit_id);
  const quarantine = await servedQuarantineQuestion(t, "workspace", root.id);
  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["restored by hand"] });
  expect((await answer()).status).toBe(409);

  restore();
  expect((await answer()).status).toBe(200);
  await runNow(t, audit_id);
  expect(t.worker.started.map((s) => s.id)).toContain(audit_id);
});

it("purely-local の実環境に `origin` が残ると、それを読む root の pickup は実環境の名前で remote 宣言と clone のずれの理由で止まる(ADR 0329 追記 決定9)", async () => {
  t = await boot();
  git(workspacePath, "remote", "add", "origin", "https://github.com/acme/reef.git");
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await runNow(t, root.id);

  await vi.waitFor(async () =>
    expect(await pickupStops(root.id)).toEqual([
      { kind: "pickup_stopped", quarantine: "workspace", value: "reef", reason: expect.stringContaining("declares no remote source of truth (no repo) but its checkout has an 'origin' remote") },
    ]),
  );
  expect(t.worker.started.map((s) => s.id)).not.toContain(root.id);
});

it("監査後に復帰する root は記録済みの面接室の repo が無ければ作り直さず、worker の前で root 名の quarantine に止まる(ADR 0329 決定3)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const audit = await auditing(root.id);
  const room = roomOf(root.id);
  expect((await callAsTask(t, audit.id, "complete_audit", audit.args)).isError).toBeFalsy();
  rmSync(join(room, ".git"), { recursive: true });
  t.worker.exit(audit.id);
  await runNow(t, root.id);

  await vi.waitFor(async () => expect(await pickupStops(root.id)).toEqual([goneRoomStop(root.id, room)]));
  expect(t.worker.started.filter((s) => s.id === root.id)).toHaveLength(1);
  expect(existsSync(join(room, ".git"))).toBe(false);
});

// 旧: 人間が master の未生 HEAD で `git init` し直した面接室への回答が受理され、次の pickup が main を補って走った(ADR 0329 決定13)。
// ADR 0373 決定11 の後は盤面が `run with an empty room` で作り直し、未生の HEAD を補う手は無い
it("再開する root の消えた repo は `run with an empty room` への回答で盤面が作り直し、次の pickup で走る(ADR 0373 決定11)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await callAsTask(t, root.id, "escalate", { context: "which format?", questions: [{ title: "format?", options: ["yaml", "toml"], recommendation: "yaml" }] });
  t.worker.exit(root.id);
  const question = (await questions(t)).find((q) => q.parent_id === root.id && q.status !== "done")!;
  const room = roomOf(root.id);
  rmSync(join(room, ".git"), { recursive: true });
  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["yaml"] })).status).toBe(200);
  await runNow(t, root.id);
  await vi.waitFor(async () => expect(await pickupStops(root.id)).toHaveLength(1));
  const quarantine = await servedQuarantineQuestion(t, "workspace", root.id);

  expect((await api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["run with an empty room"] })).status).toBe(200);
  await runNow(t, root.id);
  await vi.waitFor(() => expect(t.worker.started.filter((s) => s.id === root.id)).toHaveLength(2));
  expect(await pickupStops(root.id)).toHaveLength(1);
});

it("purely-local の読む実環境も root の pickup で保護ブランチへ休止する(ADR 0329 決定11)", async () => {
  t = await boot();
  git(workspacePath, "checkout", "-b", "other");
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await runNow(t, root.id);
  await vi.waitFor(() => expect(t.worker.started.map((s) => s.id)).toContain(root.id));
  expect(git(workspacePath, "branch", "--show-current")).toBe("main");
});

it.each(["room", "read", "examinee"])("Interview の %s を開く session の間は、その名前の修復回答を拒む(ADR 0064)", async (place) => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const running = place === "examinee" ? (await pose(root.id))[0] : root.id;
  await runNow(t, running);
  await vi.waitFor(() => expect(t.worker.started.map((s) => s.id)).toContain(running));
  // ADR 0356 決定1: root も受験者も task の checkout で走る —— 拒まれた回答はどちらの checkout も動かさない
  const path = lastCheckoutOf(running);
  const name = place === "read" ? "reef" : root.id;
  registerQuarantine(t.db, "workspace", name, "repair the place", t.clock.now());
  const question = await servedQuarantineQuestion(t, "workspace", name);

  const refused = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired"] });

  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain("session or its teardown is still running");
  expect(git(path, "branch", "--show-current")).toBe(`task/${running}`);
});

it("受験者が走っている間も、開いていない実環境の修復回答を受理する(ADR 0064 / ADR 0368 決定3)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [examinee] = await pose(root.id);
  await runNow(t, examinee);
  await vi.waitFor(() => expect(t.worker.started.at(-1)?.id).toBe(examinee));
  registerQuarantine(t.db, "workspace", "reef", "repair the place", t.clock.now());
  const question = await servedQuarantineQuestion(t, "workspace", "reef");

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired"] });

  expect(answered.status).toBe(200);
  expect(await servedQuarantineQuestion(t, "workspace", "reef")).toBeUndefined();
  expect((await api(t.baseUrl, "GET", `/api/tasks/${examinee}`)).json.status).toBe("in_progress");
});

// 旧: 受験者の checkout は記録された場所で、再開はそれを読み直した —— 消えた・gitfile・`main` の無い checkout は root 名で止まり、解除は
// その checkout の述語を撃ち直した(ADR 0329 決定3・4・12 / ADR 0146)。ADR 0356 決定1・2 の後は受験者の checkout は解放で消え、再開は面接室の
// タスクブランチから作り直す(中身の釘は interview-pin-branch.test.ts の domain 層)。受験者ごとに残る項は出題の head だけで、その撃ち直しをここで言う
it("再開する受験者の pickup は前の checkout を読まず作り直し、出題の head が面接室で引けなければ root 名で止まり、head の復元を確かめた回答だけで受験者を再開する(ADR 0329 決定4 / ADR 0356 決定2)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [child] = await pose(root.id);
  await completeMetaReviews(t);
  const checkout = lastCheckoutOf(child);
  expect((await callAsTask(t, child, "escalate", { context: "which format?", questions: [{ title: "format?", options: ["yaml", "toml"], recommendation: "yaml" }] })).isError).toBeFalsy();
  t.worker.exit(child);
  const filler = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD })).json;
  await runNow(t, filler.id);
  expect(existsSync(checkout)).toBe(false);
  const question = (await questions(t)).find((q) => q.parent_id === child && q.status !== "done")!;
  const room = roomOf(root.id);
  const head = (await posedRecord(root.id)).events[0].payload.head;
  // 出題の head の object だけを消す —— ref は基準どおりなので、回答の比較を通って出題の head の項に届く(旧: 面接室を `git init` し直した ——
  // ADR 0373 決定1 の後は消えた ref を比較が先に名指す)
  const headObject = join(room, ".git", "objects", head.slice(0, 2), head.slice(2));
  const saved = readFileSync(headObject);
  rmSync(headObject);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["yaml"] })).status).toBe(200);
  await runNow(t, child);

  await vi.waitFor(async () => expect(await pickupStops(child)).toEqual([{ kind: "pickup_stopped", quarantine: "workspace", value: root.id, reason: expect.stringContaining(head) }]));
  expect(t.worker.started.filter((s) => s.id === child)).toHaveLength(1);
  const quarantine = await servedQuarantineQuestion(t, "workspace", root.id);
  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["restored by hand"] });
  const missingHead = await answer();
  expect(missingHead.status).toBe(409);
  expect(missingHead.json.error).toContain(head);
  expect(missingHead.json.error).toContain("cannot be resolved");
  writeFileSync(headObject, saved);

  expect((await answer()).status).toBe(200);
  await runNow(t, child);
  expect(t.worker.started.filter((s) => s.id === child)).toHaveLength(2);
  expect(lastCheckoutOf(child)).not.toBe(checkout);
  expect(git(lastCheckoutOf(child), "symbolic-ref", "HEAD")).toBe(`refs/heads/task/${child}`);
});

it("retry の旧い root の面接室の在り処が消えると、新しい root の pickup は worker を起こさずに旧い面接室の quarantine に落ちて todo へ戻る(ADR 0277 追記 決定1)", async () => {
  t = await boot();
  const first = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [child] = await pose(first.id);
  // 受験者は question を待って枠を空け、枠は work が持つ —— retry の新しい root は旧い root の cancel の後始末(面接室がまだある)の後に拾わせる
  const escalation = { context: "which format?", questions: [{ title: "which format?", options: ["yaml", "toml"], recommendation: "yaml" }] };
  expect((await callAsTask(t, child, "escalate", escalation)).isError).toBeFalsy();
  t.worker.exit(child);
  const filler = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD })).json;
  await vi.waitFor(() => expect(t.worker.started.at(-1)?.id).toBe(filler.id));
  const retried = (await api(t.baseUrl, "POST", `/api/tasks/${first.id}/retry`, {})).json;
  const room = roomOf(first.id);
  rmSync(room, { recursive: true });
  await runNow(t, retried.id);

  await expectStoppedOnGoneRoom(retried.id, first.id, room);
});

/** キューの読み口でのその task の status(skipped = 資源の停止で外れている)。 */
const queueStatus = async (taskId: string) => (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.find((task: any) => task.id === taskId).status;

it("実環境の quarantine は Interview の root と受験者を止め、面接室の quarantine も受験者を止める(ADR 0368 決定3)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46, sonnet55] })).json;
  // 監査は実環境で走るので、実環境の停止は受験者が立ってから
  const [first, second] = await pose(root.id);
  registerQuarantine(t.db, "workspace", root.id, "the interview room broke", t.clock.now());
  expect(await queueStatus(second!)).toBe("skipped");

  registerQuarantine(t.db, "workspace", "reef", "the real environment broke", t.clock.now());
  const room = await servedQuarantineQuestion(t, "workspace", root.id);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${room.id}/answer`, { answers: ["repaired by hand"] })).status).toBe(200);

  expect(t.worker.started.map((task) => task.id)).not.toContain(first);
  const waiting = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  expect(t.worker.started.map((task) => task.id)).not.toContain(waiting.id);
  expect(await queueStatus(waiting.id)).toBe("skipped");
  expect(await queueStatus(first)).toBe("skipped");
  expect(await queueStatus(second!)).toBe("skipped");
});

it("root の pickup で読む実環境の refresh が落ちると実環境の quarantine に落ち、root は failure question 無しに todo へ戻り、受験者の pickup も止まる(issue #2223 / ADR 0368 決定3 / ADR 0274 決定1)", async () => {
  const { workspace } = await makeRemoteBackedWorkspace("reef");
  t = await boot({ workspace });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46, sonnet55] })).json;
  // 監査は実環境で走るので、実環境を壊すのは受験者が立ってから
  const [first, second] = await pose(root.id);
  await completeMetaReviews(t);
  expect(t.worker.started.at(-1)!.id).toBe(first);
  await shimGit({ route: [workspace.repo!, "/nonexistent/workspace-remote"] });
  const waiting = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await api(t.baseUrl, "POST", `/api/tasks/${waiting.id}/move`, { after: null });

  expect((await callAsTask(t, first, "complete_task", WORK_COMPLETION)).isError).toBeFalsy();
  t.worker.exit(first);

  await vi.waitFor(async () => expect(await queueStatus(second!)).toBe("skipped"));
  expect(t.worker.started.map((s) => s.id)).not.toContain(second);
  expect(t.worker.started.map((s) => s.id)).not.toContain(waiting.id);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${waiting.id}`)).json.status).toBe("todo");
  expect((await api(t.baseUrl, "GET", `/api/tasks/${waiting.id}/events`)).json.filter((e: any) => e.kind === "pickup_stopped").map((e: any) => e.payload)).toEqual([
    { kind: "pickup_stopped", quarantine: "workspace", value: "reef", reason: expect.stringContaining("/nonexistent/workspace-remote") },
  ]);
  expect((await questions(t)).filter((q) => q.status !== "done" && q.parent_id === waiting.id)).toEqual([]);
});

it("監査の pickup は読む面接室を remote へ追従させない —— 面接室の quarantine は監査の pickup の門に掛かるが、監査の pickup が面接室を準備して quarantine を立てることはない(issue #2223 / issue #2265)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  // 面接室が remote を持つと宣言との突き合わせが落ちる —— 監査の pickup がそこへ当たれば面接室の quarantine が立つ
  const examinees = await poseThroughAudit(t, root.id, POSE, async (taskId) => {
    t.worker.exit(taskId);
    if (taskId === root.id) git(roomOf(root.id), "remote", "add", "origin", "/nonexistent/room-remote");
  });

  expect(examinees).toHaveLength(1);
  // 旧: 面接室の quarantine は1つも立たなかった。ADR 0356 決定1 の後は受け入れの後に拾われる受験者が面接室を名前の場所として準備するので、
  // そこで立つ —— 監査の pickup は止まっていないことを監査の記録で言う
  const audit = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.type === "review" && task.parent_id === root.id);
  expect(await pickupStops(audit.id)).toEqual([]);
  await vi.waitFor(async () => expect(await pickupStops(examinees[0]!)).toEqual([{ kind: "pickup_stopped", quarantine: "workspace", value: root.id, reason: expect.stringContaining("'origin' remote") }]));
});

it("面接室の quarantine が開いている間、root 配下の監査と root の行への異議の RCA はキューで外れ、slot が空いても拾われず、回答で解けると監査が拾われて走る(issue #2265 / ADR 0273 追記)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await queueRoutingReviewAhead();
  const { audit_id } = JSON.parse((await callAsTask(t, root.id, "pose_probe", POSE)).content[0].text);
  await api(t.baseUrl, "POST", "/api/triage/start");
  await object(t, taskDecisionLog(t.db, root.id)[0]!.id, "the probe names the answer");
  const { self, auditor } = await commit(t, root.id, INTERVIEW.title);
  const reviews = [audit_id, self.id, auditor.id];
  registerQuarantine(t.db, "workspace", root.id, "the interview room broke", t.clock.now());
  t.worker.exit(root.id);
  await completeMetaReviews(t);

  for (const id of reviews) {
    expect(await queueStatus(id)).toBe("skipped");
    expect(t.worker.started.map((s) => s.id)).not.toContain(id);
  }
  const quarantine = await servedQuarantineQuestion(t, "workspace", root.id);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["repaired by hand"] })).status).toBe(200);
  await completeMetaReviews(t);

  await vi.waitFor(() => expect(t.worker.started.at(-1)?.id).toBe(audit_id));
  for (const id of [self.id, auditor.id]) expect(await queueStatus(id)).toBe("todo");
});

it("(Harness, 面接室)の封じ込めの組が開いている間、root 配下の監査はキューで外れる(issue #2265 / ADR 0273 追記)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await queueRoutingReviewAhead();
  const { audit_id } = JSON.parse((await callAsTask(t, root.id, "pose_probe", POSE)).content[0].text);

  registerQuarantine(t.db, "workspaceContainment", workspaceContainmentValue("claude-code", root.id), "its settings widen the floor", t.clock.now());

  expect(await queueStatus(audit_id)).toBe("skipped");
});

it("根拠の root の面接室・retry の旧い root の面接室の quarantine が開いている間、それを読む新しい root はキューで外れ、その面接室を読む root の受験者は止まらない(issue #2265 / ADR 0273 決定9・追記)", async () => {
  t = await boot();
  // first の受験者を2人にして、1人が決着しても first は受験者待ちのまま(todo に戻って slot を取らない)
  const first = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46, sonnet55] })).json;
  await pose(first.id);
  const measured = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, evidence_task_ids: [first.id], interview_targets: [opus46, sonnet55] })).json;
  await api(t.baseUrl, "POST", `/api/tasks/${measured.id}/move`, { after: null });
  await runNow(t, measured.id);
  // first の残りの受験者より先に監査を拾わせ、監査を終える前に first の面接室を止める
  const examinees = await poseThroughAudit(t, measured.id, POSE, async (taskId) => {
    if (taskId === measured.id) await api(t.baseUrl, "POST", `/api/tasks/${(await children(t, measured.id))[0].id}/move`, { after: null });
    else registerQuarantine(t.db, "workspace", first.id, "the interview room broke", t.clock.now());
    t.worker.exit(taskId);
  });

  expect(examinees).toHaveLength(2);
  // 受験者は監査の決着の後に拾える —— 面接室を止めた後に1人目が拾われて走り、2人目は todo のまま外れない
  expect(await Promise.all(examinees.map(queueStatus))).toEqual(["in_progress", "todo"]);
  const reading = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, evidence_task_ids: [first.id], interview_targets: [opus46] })).json;
  expect(await queueStatus(reading.id)).toBe("skipped");
  const retried = (await api(t.baseUrl, "POST", `/api/tasks/${first.id}/retry`, {})).json;
  expect(await queueStatus(retried.id)).toBe("skipped");
});

/** 面接室の quarantine の回答が resolver に落ちないことを測る2つの盤面。 */
const ROOM_ANSWER_BOARDS = [
  ["registry の盤面(面接室の名前を知らない resolver)", true],
  ["registry の無い盤面(どの名前にも既定の workspace を返す resolver)", false],
] as const;
/** 実環境 reef の盤面。registry ありなら reef 以外の名前を知らない resolver を渡す。 */
async function bootReef(registry: boolean): Promise<Tidepool> {
  const workspace = await makeWorkspace("reef");
  const resolveWorkspace = (name: string | null) => {
    if (name !== null && name !== workspace.name) throw new UnknownWorkspaceError(name);
    return workspace;
  };
  return boot({ workspace, ...(registry && { resolveWorkspace }) });
}

it.each(ROOM_ANSWER_BOARDS)("面接室の quarantine の回答は、%sでも実環境ではなく root の面接室を検査して受理する(ADR 0273 決定8)", async (_board, registry) => {
  t = await bootReef(registry);
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  await callAsTask(t, root.id, "escalate", { context: "which format?", questions: [{ title: "format?", options: ["yaml", "toml"], recommendation: "yaml" }] });
  t.worker.exit(root.id);
  registerQuarantine(t.db, "workspace", root.id, "the interview room broke", t.clock.now());
  const question = await servedQuarantineQuestion(t, "workspace", root.id);
  const stray = join(roomOf(root.id), "stray.txt");
  writeFileSync(stray, "left behind\n");

  const refused = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired by hand"] });
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain(`workspace ${root.id} still has uncommitted changes`);
  rmSync(stray);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired by hand"] })).status).toBe(200);
});

it("面接室が作れなかった pickup は面接室の quarantine に落ち、root は failure question 無しに後始末を通って todo へ戻り、人間が作りかけの repo を除いて答えた quarantine が解けると、次の pickup が面接室を作って root を走らせる(ADR 0273 決定1・8 / ADR 0274 決定1)", async () => {
  t = await boot();
  failGitCommits();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  vi.unstubAllEnvs();
  expect((await servedQuarantineQuestion(t, "workspace", root.id)).purpose).toContain("fixture commit failed");
  await vi.waitFor(async () => expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.status).toBe("todo"));
  // slot が空いて盤面は流れ続ける(ADR 0274 決定1)—— root は面接室の quarantine が外し、走ったのは他の task だけ
  expect(t.worker.started.map((s) => s.id)).not.toContain(root.id);

  const open = (await questions(t)).filter((q) => q.status !== "done");
  expect(open.map((q) => q.question_quarantine_kind)).not.toContain("failedTeardown");
  expect(open.filter((q) => q.type === "question" && q.parent_id === root.id)).toEqual([]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}/events`)).json.filter((e: any) => e.kind === "pickup_stopped").map((e: any) => e.payload)).toEqual([
    { kind: "pickup_stopped", quarantine: "workspace", value: root.id, reason: expect.stringContaining("fixture commit failed") },
  ]);
  const quarantine = await servedQuarantineQuestion(t, "workspace", root.id);
  rmSync(join(roomOf(root.id), ".git"), { recursive: true });
  expect((await api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["repaired by hand"] })).status).toBe(200);
  await completeMetaReviews(t);

  await vi.waitFor(() => expect(t.worker.started.at(-1)?.id).toBe(root.id));
  expect(git(roomOf(root.id), "log", "--format=%s", "main")).toBe("Initial commit");
  // ADR 0356 決定1: 面接室の HEAD は main のまま、root は task の checkout で走る
  expect(git(roomOf(root.id), "symbolic-ref", "HEAD")).toBe("refs/heads/main");
});

// 旧: 受験者の checkout の番地に異物があると、作れなかった checkout は面接室(root id)の quarantine に落ち、回答の検査も受験者の番地を見た
// (ADR 0277 決定1・3 / ADR 0276 決定3)。ADR 0356 決定2 の後は task の checkout の番地に repo を作れないのは host 側の失敗で、名前の場所
// (面接室)を quarantine せず spawn の失敗になる。番地の下の `.git` の異物で init が落ちた形は、pickup ごとの番地の下に作るので起きない
it("受験者の task の checkout の番地に異物がある pickup は面接室を quarantine せず、受験者の spawn の失敗になる(ADR 0356 決定2)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46, sonnet55] })).json;
  const [first, second] = await pose(root.id);
  await completeMetaReviews(t);
  expect(t.worker.started.at(-1)!.id).toBe(first);
  writeFileSync(join(t.areaPath, second!), "not a directory\n");
  expect((await callAsTask(t, first, "complete_task", WORK_COMPLETION)).isError).toBeFalsy();
  t.worker.exit(first);

  await vi.waitFor(async () => expect((await api(t.baseUrl, "GET", `/api/tasks/${second}/events`)).json.find((e: any) => e.kind === "spawn_failed")?.payload).toMatchObject({ message: expect.stringContaining("cannot be created") }));
  expect(await pickupStops(second!)).toEqual([]);
  expect(t.worker.started.map((s) => s.id)).not.toContain(second);
  expect((await questions(t)).filter((q) => q.status !== "done" && q.question_quarantine_kind === "workspace")).toEqual([]);
});

it.each(ROOM_ANSWER_BOARDS)("規約の基点に面接室が作れない pickup は面接室の quarantine に落ちても後始末を落とさずに slot を空け、root は quarantine が開いている間キューで外れ、%sでも直さない回答は理由つきで拒まれ、直した回答の後の pickup が面接室を作って root を走らせる(ADR 0277 決定1〜3)", async (_board, registry) => {
  t = await bootReef(registry);
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const blocker = join(t.dir, "workspaces", root.id);
  mkdirSync(dirname(blocker), { recursive: true });
  writeFileSync(blocker, "not a directory\n");
  await api(t.baseUrl, "POST", "/api/pause", { paused: false });

  const stops = async () => (await api(t.baseUrl, "GET", `/api/tasks/${root.id}/events`)).json.filter((e: any) => e.kind === "pickup_stopped").map((e: any) => e.payload);

  await vi.waitFor(async () => expect(await stops()).toHaveLength(1));
  expect(await stops()).toEqual([{ kind: "pickup_stopped", quarantine: "workspace", value: root.id, reason: expect.stringContaining("mkdir") }]);
  // slot が空いて盤面は流れ続ける —— 落ちた後始末(盤面全体の停止)なら次の task は拾われない
  const work = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD })).json;
  await completeMetaReviews(t);
  await vi.waitFor(() => expect(t.worker.started.map((s) => s.id)).toContain(work.id));
  expect((await questions(t)).filter((q) => q.status !== "done").map((q) => q.question_quarantine_kind)).not.toContain("failedTeardown");
  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.status).toBe("todo");
  expect(await queueStatus(root.id)).toBe("skipped");

  const quarantine = await servedQuarantineQuestion(t, "workspace", root.id);
  const refused = await api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["repaired by hand"] });
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain("mkdir");
  expect((await servedQuarantineQuestion(t, "workspace", root.id))?.id).toBe(quarantine.id);
  rmSync(blocker);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${quarantine.id}/answer`, { answers: ["repaired by hand"] })).status).toBe(200);
  await runNow(t, root.id);

  await vi.waitFor(() => expect(t.worker.started.at(-1)?.id).toBe(root.id));
  // 受理の検査は番地を作れることを確かめるだけで、在り処の記録は次の pickup が1度だけ書く
  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}/events`)).json.filter((e: any) => e.kind === "interview_room_opened").map((e: any) => e.payload.path)).toEqual([roomOf(root.id)]);
  expect(git(roomOf(root.id), "log", "--format=%s", "main")).toBe("Initial commit");
  // ADR 0356 決定1: 面接室の HEAD は main のまま、root は task の checkout で走る
  expect(git(roomOf(root.id), "symbolic-ref", "HEAD")).toBe("refs/heads/main");
});

it("受験者の (Harness, 場所) の封じ込めの組は面接室で立つ(ADR 0273 決定8 / ADR 0259 決定1)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46, sonnet55] })).json;
  const [first, second] = await pose(root.id);
  await completeMetaReviews(t);
  expect(t.worker.started.at(-1)!.id).toBe(first);
  expect(await queueStatus(second!)).toBe("todo");

  registerQuarantine(t.db, "workspaceContainment", workspaceContainmentValue("claude-code", root.id), "the room's settings widen the floor", t.clock.now());

  expect(await queueStatus(second!)).toBe("skipped");
});

/** 出題が残したもの: 出題の event と受験者。 */
async function posedRecord(rootId: string) {
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${rootId}/events`)).json.filter((e: any) => e.payload.interview_probe);
  const examinees = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.interview_root_id === rootId);
  return { events, examinees };
}

it("root の workspace が registry から消えた(registry drift)まま出題しても面接室へ書いて通る —— 出題の head を面接室に記録し、監査の受理で受験者が立ち、Quarantine は立たない(ADR 0363 決定1〜3 の Status 追記 / ADR 0273 決定3)", async () => {
  const workspace = await makeWorkspace("reef");
  const registry = driftable(workspace);
  t = await boot({ workspace, resolveWorkspace: registry.resolveWorkspace });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  t.containers.hold(root.id);
  registry.drifted = true;

  const posed: any = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(posed.isError).toBeFalsy();
  const { head } = (await posedRecord(root.id)).events[0].payload;
  expect(git(roomOf(root.id), "rev-parse", "--verify", `${head}^{commit}`)).toBe(head);
  expect(await servedQuarantineQuestion(t, "workspace", workspace.name)).toBeUndefined();
  // 監査は実環境で走り、その pickup は drift を観測する門(ADR 0363 決定1〜3 の Status 追記)—— root の容器を空けて監査を拾わせる前に戻す
  registry.drifted = false;
  t.containers.fireEmpty(String(sessionId(t.db, root.id)));
  const { audit_id } = JSON.parse(posed.content[0].text);
  await runNow(t, audit_id);
  expect((await callAsTask(t, audit_id, "complete_audit", { verdict: "accepted", findings: "the probe asks for the measured tier's work" })).isError).toBeFalsy();
  expect((await posedRecord(root.id)).examinees).toHaveLength(1);
  expect(await servedQuarantineQuestion(t, "workspace", workspace.name)).toBeUndefined();
});

// 旧: tracked な path の unborn nested repo も stage の失敗で拒んだ。ADR 0494 決定2 の後は stage が外した入れ子の repo として拒む(pickup-clean-tree.test.ts)
it.each(STAGING_FAILURES)("出題の $shape は修理を促す tool error になり、同じ session で直して出題できる(ADR 0367 決定1)", async (failure) => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const checkout = lastCheckoutOf(root.id);
  const repair = breakCheckoutStaging(checkout, failure);

  const refused = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain(failure.reason);
  expect(refused.content[0].text).toContain("Restore your task branch and call pose_probe again, or escalate");
  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.status).toBe("in_progress");
  expect(t.containers.forceReclaims).toEqual([]);
  expect(await posedRecord(root.id)).toEqual({ events: [], examinees: [] });
  expect(await servedQuarantineQuestion(t, "workspace", root.id)).toBeUndefined();

  repair();
  const posed = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(posed.isError).toBeFalsy();
  expect((await posedRecord(root.id)).events).toHaveLength(1);
});

// ADR 0481 決定3: 項目の判定は beyond-branch.test.ts。ここは出題の門の応答を見る。
it("pose_probe names work on a detached HEAD and accepts a retry from the repaired task branch", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const checkout = lastCheckoutOf(root.id);
  const branch = `task/${root.id}`;
  git(checkout, "checkout", "--quiet", "--detach");
  commitWork(checkout, "probe.txt", "the environment\n");
  const head = git(checkout, "rev-parse", "HEAD");

  const refused = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("then call pose_probe again");
  expect(refused.content[0].text).toContain(`\n- HEAD is detached at ${head}, not at the tip of ${branch}`);
  expect(await posedRecord(root.id)).toEqual({ events: [], examinees: [] });

  git(checkout, "checkout", branch);
  git(checkout, "merge", "--ff-only", head);
  const posed = await callAsTask(t, root.id, "pose_probe", POSE);
  expect(posed.isError).toBeFalsy();
  expect((await posedRecord(root.id)).events).toHaveLength(1);
});

it("pose_probe names an open linked worktree with the advice to preserve its work", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const checkout = lastCheckoutOf(root.id);
  git(checkout, "worktree", "add", "--quiet", "--detach", join(checkout, "wt"));

  const refused = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("then call pose_probe again");
  expect(refused.content[0].text).toContain("the linked worktree wt is open at './wt'");
  expect(refused.content[0].text).toContain(`bring the commits and uncommitted work from all the linked worktrees onto task/${root.id}`);
});

// ADR 0494 決定2: 形の分類は pickup-clean-tree.test.ts の domain 層が言う。ここは verb を通した文と、同じ session で直して出題できること
it("root の checkout に入れ子の repo があれば、出題は path と2つの直し方の tool error で拒まれ、.git を消して commit すれば出題できる(ADR 0494 決定2)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const checkout = lastCheckoutOf(root.id);
  const nested = join(checkout, "fixture");
  mkdirSync(nested);
  git(nested, "init", "--quiet");
  writeFileSync(join(nested, "data.txt"), "sample\n");
  git(nested, "add", "-A");
  git(nested, "commit", "--quiet", "-m", "fixture");

  const refused: any = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toMatch(/delete its `\.git` and commit its contents as ordinary files.*delete it.*\$TMPDIR.*then call pose_probe again\n- fixture$/);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.status).toBe("in_progress");
  expect(t.containers.forceReclaims).toEqual([]);
  expect(await posedRecord(root.id)).toEqual({ events: [], examinees: [] });

  rmSync(join(nested, ".git"), { recursive: true });
  git(checkout, "add", "-A");
  git(checkout, "commit", "-m", "keep the fixture as ordinary files");
  const posed = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(posed.isError).toBeFalsy();
  expect((await posedRecord(root.id)).events).toHaveLength(1);
});

// 分類は pickup-clean-tree.test.ts の domain 層が言う。ここは RoomCopyGitlinkError の tool error への写像だけ(ADR 0107 決定3)
it("root の checkout が gitlink を足していれば、出題は path を名指して pose_probe の呼び直しを指す tool error で拒まれ、出題の event も受験者も残らない(ADR 0365 決定2)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const checkout = lastCheckoutOf(root.id);
  addSubmodule(checkout, await submoduleSource("pose-gitlink-source"));
  git(checkout, "commit", "-m", "add the library as a submodule");

  const posed: any = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(posed.isError).toBe(true);
  expect(posed.content[0].text).toContain("call pose_probe again");
  expect(posed.content[0].text.split("\n")).toContain("- mod");
  expect(t.containers.forceReclaims).toEqual([]);
  expect(await posedRecord(root.id)).toEqual({ events: [], examinees: [] });
});

// 分類は pickup-clean-tree.test.ts の domain 層が言う。ここは RoomCopyStrictError の tool error への写像だけ(ADR 0107 決定3)
it("root の worktree に厳しい検査が拒む .gitmodules があれば、出題は git の理由と pose_probe の呼び直しを指す tool error で拒まれ、session は続き、出題の event も受験者も残らない(ADR 0481 決定4 の Status 追記)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  writeFileSync(join(lastCheckoutOf(root.id), ".gitmodules"), '[submodule "evil"]\n\tpath = evil\n\turl = --upload-pack=touch /tmp/pwned\n');

  const posed: any = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(posed.isError).toBe(true);
  expect(posed.content[0].text).toContain("gitmodulesUrl");
  expect(posed.content[0].text).toContain("call pose_probe again");
  expect(posed.content[0].text).not.toContain("Restore your task branch");
  expect(t.containers.forceReclaims).toEqual([]);
  expect(await posedRecord(root.id)).toEqual({ events: [], examinees: [] });
});

it("受験者の complete_task は実環境の名前が registry から消えても(drift)面接室へ書いて通る —— 面接室の task/<id> に tip を記録して done にし、drift のままの後始末は checkout を解放し、Quarantine を立てない(ADR 0363 決定1〜3 の Status 追記 / ADR 0356 決定1 / ADR 0485 決定1)", async () => {
  const workspace = await makeWorkspace("reef");
  const other = await makeWorkspace("other");
  const registry = driftable(workspace, other);
  t = await boot({ workspace, resolveWorkspace: registry.resolveWorkspace });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [childId] = await pose(root.id);
  await completeMetaReviews(t);
  const checkout = lastCheckoutOf(childId);
  commitWork(checkout, "probe.txt", "probe\n");
  await leaveBaseline(t.db, other);
  const waiting = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD, workspace: other.name })).json;
  t.containers.hold(childId);
  registry.drifted = true;

  const completed: any = await callAsTask(t, childId, "complete_task", WORK_COMPLETION);

  expect(completed.isError).toBeFalsy();
  expect((await api(t.baseUrl, "GET", `/api/tasks/${childId}`)).json.status).toBe("done");
  expect(git(roomOf(root.id), "show", `task/${childId}:probe.txt`)).toBe("probe");
  // 再開した root の pickup は実環境の drift を観測する門(ADR 0363 決定1〜3 の Status 追記)—— 空いた枠は別の workspace の task に拾わせる
  await api(t.baseUrl, "POST", `/api/tasks/${waiting.id}/move`, { after: null });
  t.containers.fireEmpty(String(sessionId(t.db, childId)));
  await vi.waitFor(() => expect(t.worker.started.at(-1)!.id).toBe(waiting.id));
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined();
  expect(existsSync(checkout)).toBe(false);
  expect((await questions(t)).filter((q: any) => q.question_quarantine_kind === "workspace")).toEqual([]);
});

it("実環境の名前が registry から消えた(drift)まま受験者が escalate すると、後始末は実環境を解かずに WIP を面接室の task/<id> へ退避して checkout を解放し、Quarantine を立てず、枠が空いて次の pickup が走る(ADR 0363 決定1〜3 の Status 追記)", async () => {
  const workspace = await makeWorkspace("reef");
  const other = await makeWorkspace("other");
  const registry = driftable(workspace, other);
  t = await boot({ workspace, resolveWorkspace: registry.resolveWorkspace });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [childId] = await pose(root.id);
  await completeMetaReviews(t);
  const checkout = lastCheckoutOf(childId);
  writeFileSync(join(checkout, "probe.txt"), "unfinished\n");
  await leaveBaseline(t.db, other);
  const waiting = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD, workspace: other.name })).json;
  registry.drifted = true;

  expect((await callAsTask(t, childId, "escalate", { context: "which format?", questions: [{ title: "which format?", options: ["yaml", "toml"], recommendation: "yaml" }] })).isError).toBeFalsy();
  t.worker.exit(childId);

  await vi.waitFor(() => expect(t.worker.started.at(-1)!.id).toBe(waiting.id));
  expect(git(roomOf(root.id), "show", `task/${childId}:probe.txt`)).toBe("unfinished");
  expect(existsSync(checkout)).toBe(false);
  expect((await questions(t)).filter((q: any) => q.question_quarantine_kind === "workspace")).toEqual([]);
});

function boundedInterviewDrift(workspace: WorkspaceConfig, other: WorkspaceConfig) {
  const registry = driftable(workspace, other);
  let attempts = 0;
  const resolveWorkspace = (name: string | null) => {
    // #3144 の回帰で同じ pickup を繰り返しても、テストの event loop を塞がない。
    if (registry.drifted && (name ?? workspace.name) === workspace.name && ++attempts > 8) throw new Error("repeated drift resolution");
    return registry.resolveWorkspace(name);
  };
  return { registry, resolveWorkspace };
}

it("受験者の escalate 後、実環境の drift で次の受験者は一度だけ止まり、別の workspace の task が走る(issue #3144 / ADR 0368 決定3)", async () => {
  const workspace = await makeWorkspace("reef");
  const other = await makeWorkspace("other");
  const { registry, resolveWorkspace } = boundedInterviewDrift(workspace, other);
  t = await boot({ workspace, resolveWorkspace });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46, sonnet55] })).json;
  const [first, second] = await pose(root.id);
  await completeMetaReviews(t);
  writeFileSync(join(lastCheckoutOf(first), "probe.txt"), "unfinished\n");
  await leaveBaseline(t.db, other);
  const waiting = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD, workspace: other.name })).json;
  registry.drifted = true;

  const escalated = await callAsTask(t, first, "escalate", { context: "which format?", questions: [{ title: "which format?", options: ["yaml", "toml"], recommendation: "yaml" }] });

  expect(escalated.isError).toBeFalsy();
  t.worker.exit(first);
  await vi.waitFor(() => expect(t.worker.started.at(-1)?.id).toBe(waiting.id));
  expect(await pickupStops(second!)).toEqual([{ kind: "pickup_stopped", quarantine: "workspace", value: workspace.name, reason: expect.stringMatching(`^unknown workspace: ${workspace.name}\\. The board holds a baseline for "${workspace.name}"`) }]);
  expect(await queueStatus(second!)).toBe("skipped");
  const quarantines = (await questions(t)).filter((q) => q.question_quarantine_kind === "workspace");
  expect(quarantines.map((q) => q.question_quarantine_value)).toEqual([workspace.name]);
});

it("実環境が drift したまま再起動しても、決着した受験者の後始末は答案を面接室に残して checkout を消す(issue #3144 / ADR 0363 決定1〜3 の Status 追記 / ADR 0485 決定1)", async () => {
  const workspace = await makeWorkspace("reef");
  const other = await makeWorkspace("other");
  const { registry, resolveWorkspace } = boundedInterviewDrift(workspace, other);
  t = await boot({ workspace, resolveWorkspace });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46, sonnet55] })).json;
  const [first] = await pose(root.id);
  await completeMetaReviews(t);
  const checkout = lastCheckoutOf(first);
  const room = roomOf(root.id);
  commitWork(checkout, "probe.txt", "probe\n");
  await leaveBaseline(t.db, other);
  const waiting = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD, workspace: other.name })).json;
  t.containers.hold(first);
  registry.drifted = true;
  expect((await callAsTask(t, first, "complete_task", WORK_COMPLETION)).isError).toBeFalsy();
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toMatchObject({ taskId: first });
  writeFileSync(join(checkout, "after-completion.txt"), "late write\n");

  const dir = t.dir;
  await t.stopServer();
  t = await bootTidepool({ dir, workspace, resolveWorkspace });

  await vi.waitFor(() => expect(t.worker.started.at(-1)?.id).toBe(waiting.id));
  expect((await api(t.baseUrl, "GET", `/api/tasks/${first}`)).json.status).toBe("done");
  expect(git(room, "show", `task/${first}:probe.txt`)).toBe("probe");
  expect(existsSync(checkout)).toBe(false);
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${first}/events`)).json;
  expect(events.map((e: any) => e.kind)).toContain("task_checkout_written_after_completion");
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined();
  const quarantines = (await questions(t)).filter((q) => q.question_quarantine_kind === "workspace");
  expect(quarantines.length).toBeLessThanOrEqual(1);
  expect(quarantines.filter((q) => q.question_quarantine_value !== workspace.name)).toEqual([]);
});

/** 監査を拾った盤面: 監査の id と complete_audit の引数。 */
async function auditing(rootId: string) {
  const { audit_id } = JSON.parse((await callAsTask(t, rootId, "pose_probe", POSE)).content[0].text);
  t.worker.exit(rootId);
  await runNow(t, audit_id);
  return { id: audit_id as string, args: { verdict: "rejected", findings: "the tier below solves it" } };
}

/** 受験者が完了して統合復帰した root: root の id と complete_interview の引数。 */
async function scoring(rootId: string) {
  const [childId] = await pose(rootId);
  await completeMetaReviews(t);
  commitWork(lastCheckoutOf(childId), "probe.txt", "probe\n");
  await callAsTask(t, childId, "complete_task", WORK_COMPLETION);
  await t.clock.advance(HOUR);
  return { id: rootId, args: { scores: [{ child_id: childId, verdict: "accepted" }], completion_report: FINDINGS } };
}

it("complete_audit の時に workspace が registry から消えていても(registry drift)、verb は workspace を解かずに done にし、後始末がその名前の Quarantine を1枚だけ立て、枠が空いて次の pickup が走る(ADR 0363 決定2・3 / issue #2259)", async () => {
  const workspace = await makeWorkspace("reef");
  const other = await makeWorkspace("other");
  const registry = driftable(workspace, other);
  t = await boot({ workspace, resolveWorkspace: registry.resolveWorkspace });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const { id, args } = await auditing(root.id);
  // 枠が空いたことと pickup の契機は、別の workspace で待つ task が拾われることで見る
  await leaveBaseline(t.db, other);
  const waiting = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD, workspace: other.name })).json;
  registry.drifted = true;

  // drift は後始末まで続く —— 後始末が観測者なので、その前に戻すと後始末が解決できてしまう
  const completed: any = await callAsTask(t, id, "complete_audit", args);

  expect(completed.isError).toBeFalsy();
  t.worker.exit(id);
  await vi.waitFor(() => expect(t.worker.started.at(-1)!.id).toBe(waiting.id));
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined();
  expect((await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json.status).toBe("done");
  const quarantines = (await questions(t)).filter((q: any) => q.question_quarantine_kind === "workspace");
  expect(quarantines.map((q: any) => q.question_quarantine_value)).toEqual([workspace.name]);
  const kinds = (await api(t.baseUrl, "GET", `/api/tasks/${quarantines[0].id}/events`)).json.map((e: any) => e.kind);
  expect(kinds).not.toContain("quarantine_refired");
  expect(t.worker.started.filter((s) => s.id === waiting.id)).toHaveLength(1);
});

it("complete_interview の時に実環境の名前が registry から消えていても(registry drift)、後始末は実環境を解かずに root の checkout を面接室へ解放し、Quarantine を立てず、枠が空いて次の pickup が走る(ADR 0363 決定1〜3 の Status 追記)", async () => {
  const workspace = await makeWorkspace("reef");
  const other = await makeWorkspace("other");
  const registry = driftable(workspace, other);
  t = await boot({ workspace, resolveWorkspace: registry.resolveWorkspace });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const { id, args } = await scoring(root.id);
  const checkout = lastCheckoutOf(root.id);
  await leaveBaseline(t.db, other);
  const waiting = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD, workspace: other.name })).json;
  registry.drifted = true;

  expect((await callAsTask(t, id, "complete_interview", args)).isError).toBeFalsy();
  t.worker.exit(id);

  await vi.waitFor(() => expect(t.worker.started.at(-1)!.id).toBe(waiting.id));
  expect((await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json.status).toBe("done");
  expect(existsSync(checkout)).toBe(false);
  expect((await questions(t)).filter((q: any) => q.question_quarantine_kind === "workspace")).toEqual([]);
});

/** 監査 review の worker MCP の verb(ADR 0273 決定3・4): review の読み系と complete_audit。 */
const AUDIT_VERBS = ["get_current_task", "log_decision", "escalate", "complete_audit", "browse_memory", "search_memory", "read_memory"];

// 監査の登録・blocked の理由・verb の差し替え・受理 / 却下・cancel の cascade・異議は interview.test.ts の domain 層が言う。ここは写像だけ
// 旧: 監査の envelope の interview_room は面接室の在り処だった(ADR 0273 決定4)。ADR 0361 決定1 の後は監査のこの session の読み専用の checkout
it("出題の gate は面接室の写しを head に記録し、立った監査は root と同じ段で拾われ、その tools/list は review の読み系と complete_audit、envelope は head・面接室を読む在り処(読み専用の checkout)・root の構造欄と findings の行き先の1行を運ぶ(ADR 0273 決定3・4・6 / ADR 0361 決定1)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, tier: "standard", interview_targets: [opus46] })).json;
  const rootTier = t.worker.startedSettings.at(-1)!.tier_id;
  const room = roomOf(root.id);
  // ADR 0356 決定1・6: root は task の checkout で組み、写しは盤面の view で面接室の objects に作る
  writeFileSync(join(lastCheckoutOf(root.id), "probe.txt"), "the environment\n");

  const posed: any = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(posed.isError).toBeFalsy();
  const { audit_id: auditId } = JSON.parse(posed.content[0].text);
  const { head } = (await posedRecord(root.id)).events[0].payload;
  expect(git(room, "show", `${head}:probe.txt`)).toBe("the environment");
  await runNow(t, auditId);
  expect(t.worker.started.at(-1)!.id).toBe(auditId);
  expect(t.worker.startedSettings.at(-1)!.tier_id).toBe(rootTier);
  expect(rootTier).toBe(tierIdOf(t.db, "frontier"));
  expect((await tools(auditId)).sort()).toEqual([...AUDIT_VERBS].sort());
  const envelope = JSON.parse((await callAsTask(t, auditId, "get_current_task", {})).content[0].text);
  expect(envelope.interview_audit).toMatchObject({ head, interview_room: readCheckoutAt(auditId, root.id), hypothesis: INTERVIEW.hypothesis, real_environment: lastCheckoutOf(auditId) });
  // 帰り先の無い系譜の監査に権限の1行は足さない(ADR 0301 決定5)
  expect(envelope.interview_audit).not.toHaveProperty("notice");
});
/** `checkout` に、`file` の `heading` を worker に届けないと言う宣言を commit せずに置く。 */
function declareWithheld(checkout: string, file: string, heading: string) {
  mkdirSync(join(checkout, ".tidepool"), { recursive: true });
  writeFileSync(join(checkout, ".tidepool", "worker-instructions.yaml"), `${file}: [${JSON.stringify(heading)}]\n`);
}

// 宣言の合わない形の種類は withheld-sections.test.ts の domain 層が言う。ここは出題の門に掛かることと、拒んだ後に何も残らないこと
it("worker に届けない節の宣言が無い見出しを名指していれば、出題は file と見出しと直し方の tool error で拒まれて何も残らず、直した面接室からの出し直しは受理される(ADR 0498 決定3)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const checkout = lastCheckoutOf(root.id);
  writeFileSync(join(checkout, "AGENTS.md"), "# Guide\n\n## Testing\n\nRun npm test.\n");
  declareWithheld(checkout, "AGENTS.md", "## Release");
  const objects = gitObjectFileCount(roomOf(root.id));

  const refused: any = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(refused.isError).toBe(true);
  const text: string = refused.content[0].text;
  expect(text).toContain('AGENTS.md has no heading "## Release"');
  expect(text).toContain("fix the declaration, or put back the file or heading it names, then call pose_probe again");
  expect(leaks(new Map([["pose_probe refusal", text]]))).toEqual([]);
  expect(await posedRecord(root.id)).toEqual({ events: [], examinees: [] });
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.parent_id === root.id)).toEqual([]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.status).toBe("in_progress");
  expect(t.containers.forceReclaims).toEqual([]);
  expect(gitObjectFileCount(roomOf(root.id))).toBe(objects);

  declareWithheld(checkout, "AGENTS.md", "## Testing");
  const posed = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(posed.isError).toBeFalsy();
  expect((await posedRecord(root.id)).events).toHaveLength(1);
});

it("実環境の workspace が instruction_paths で宣言した file を名指す宣言は、受験者の spawn と同じく指示の file と読まれ、出題は受理される(ADR 0498 決定3 / ADR 0448 決定2)", async () => {
  t = await boot({ workspace: { ...(await makeWorkspace("reef")), instruction_paths: ["guides/**"] } });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const checkout = lastCheckoutOf(root.id);
  mkdirSync(join(checkout, "guides"));
  writeFileSync(join(checkout, "guides", "release.md"), "# Guide\n\n## Release\n\nTag it.\n");
  declareWithheld(checkout, "guides/release.md", "## Release");

  const posed: any = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(posed.isError, posed.content[0].text).toBeFalsy();
});

it("registry drift のままの出題で、instruction_paths が無ければ合わない宣言は、root に直させず failure question と回収に落ち、出題も監査も Quarantine も残らない(ADR 0424 決定1・2 / ADR 0363 決定2)", async () => {
  const workspace = { ...(await makeWorkspace("reef")), instruction_paths: ["guides/**"] };
  const registry = driftable(workspace);
  t = await boot({ workspace, resolveWorkspace: registry.resolveWorkspace });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const checkout = lastCheckoutOf(root.id);
  mkdirSync(join(checkout, "guides"));
  writeFileSync(join(checkout, "guides", "release.md"), "# Guide\n\n## Release\n\nTag it.\n");
  declareWithheld(checkout, "guides/release.md", "## Release");
  const session = String(sessionId(t.db, root.id));
  t.containers.hold(root.id);
  registry.drifted = true;

  const res: any = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(res.content[0].text).not.toContain("fix the declaration");
  expect(await servedQuarantineQuestion(t, "workspace", workspace.name)).toBeUndefined();
  await expectPoseReclaimed(t, root.id, session, res, "workspace reef is not in the registry");
});

// 旧: 前の session が commit した版を退避で監査ブランチに載せ、再実行の作業ツリーもそれを置き換えないことを言った。ADR 0463 決定1 の後、監査の
// 解放はブランチに何も運ばないので、監査のブランチが自分の版を持つ形は盤面からは作れない
it("出題の監査の再実行は面接室の指示の file を置き換えない(ADR 0448 決定8)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  writeFileSync(join(lastCheckoutOf(root.id), "CLAUDE.md"), "Use the interview examples.\n");
  const { audit_id: auditId } = JSON.parse((await callAsTask(t, root.id, "pose_probe", POSE)).content[0].text);
  await runNow(t, auditId);
  const checkout = lastCheckoutOf(auditId);
  const escalated = await callAsTask(t, auditId, "escalate", { context: "which examples?", questions: [{ title: "which examples?", options: ["short", "long"], recommendation: "short" }] });
  expect(escalated.isError).toBeFalsy();
  await vi.waitFor(() => expect(existsSync(checkout)).toBe(false));

  await answerReaderQuestion(auditId, ["short"]);

  const { interview_audit } = JSON.parse((await callAsTask(t, auditId, "get_current_task", {})).content[0].text);
  expect(readFileSync(join(interview_audit.interview_room, "CLAUDE.md"), "utf8")).toBe("Use the interview examples.\n");
});

it("却下の後の出し直しは出題の gate が新しい写しを commit して新しい head にし、受理された受験者は却下された写しではなく最後の写しから分岐する(ADR 0273 決定3)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const room = roomOf(root.id);
  const { audit_id: first } = JSON.parse((await callAsTask(t, root.id, "pose_probe", POSE)).content[0].text);
  await runNow(t, first);
  expect((await callAsTask(t, first, "complete_audit", { verdict: "rejected", findings: "the tier below solves it" })).isError).toBeFalsy();
  t.worker.exit(first);
  await runNow(t, root.id);
  writeFileSync(join(lastCheckoutOf(root.id), "harder.txt"), "a harder environment\n");

  const reposed: any = await callAsTask(t, root.id, "pose_probe", POSE);

  expect(reposed.isError).toBeFalsy();
  const { audit_id: second } = JSON.parse(reposed.content[0].text);
  const heads = (await posedRecord(root.id)).events.map((event: any) => event.payload.head);
  expect(git(room, "ls-tree", "--name-only", heads[1])).toContain("harder.txt");
  expect(git(room, "ls-tree", "--name-only", heads[0])).not.toContain("harder.txt");
  t.worker.exit(root.id);
  await runNow(t, second);
  expect((await callAsTask(t, second, "complete_audit", { verdict: "accepted", findings: "now it asks for frontier work" })).isError).toBeFalsy();
  t.worker.exit(second);
  const [examinee] = (await posedRecord(root.id)).examinees;
  await runNow(t, examinee.id);
  expect(t.worker.started.at(-1)!.id).toBe(examinee.id);
  expect(git(lastCheckoutOf(examinee.id), "rev-parse", `task/${examinee.id}`)).toBe(heads[1]);
});

// どの行がグループに入り受験者の行が出ないかは domain 層(tests/interview.test.ts の listLog)が言う。ここは線の上の形だけ
it("ログ API の root の行は Interview のグループを運び、受験者の行への異議 API は 409 に写る(ADR 0268 決定1 / ADR 0273 決定10)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [childId] = await pose(root.id);
  const answer = appendEvent(t.db, { taskId: childId, actorId: "fake-worker", origin: "worker", at: t.clock.now(), payload: { kind: "decision_logged", line: "use a hand-written lexer" } });

  const log = (await api(t.baseUrl, "GET", "/api/log")).json;
  expect(log.entries.find((e: any) => e.task_id === root.id).interview).toEqual({ root_id: root.id, title: POSE.title, workspace: "reef" });
  expect((await api(t.baseUrl, "POST", "/api/triage/objection", { entry_id: answer, comment: "redo it" })).status).toBe(409);
});

it("盤面の行は root と受験者の実環境の名前(workspace)と root の待ちを運び、root の詳細は面接室の在り処と出題の head を運ぶ(ADR 0273 決定3・8 / ADR 0082)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [childId] = await pose(root.id);

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.find((task: any) => task.id === root.id)).toMatchObject({ workspace: "reef", status: "blocked", interview_waiting: "examinees" });
  expect(board.find((task: any) => task.id === childId)).toMatchObject({ workspace: "reef", interview_root_id: root.id });
  const { head } = (await posedRecord(root.id)).events[0].payload;
  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json).toMatchObject({ interview_room: roomOf(root.id), posed_head: head });
});

it("出題で立った受験者は対象で spawn され、PR も完了時レビューも生まれず、統合復帰した root が伏せた完了報告と木の文脈を採点完了で採点して完了する", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  // ADR 0362 決定2: 受験者の fork 元は出題の head —— そこに在る settings は受験者の delta ではない
  mkdirSync(join(lastCheckoutOf(root.id), ".claude"));
  writeFileSync(join(lastCheckoutOf(root.id), ".claude", "settings.json"), '{"env":{"PROBE":"1"}}\n');
  // ADR 0491 決定1: root の解放は人間しか書けない path を持つ WIP を取り置き、取り置きの question が監査を塞ぐ —— 人間が continue で開ける
  let kept: Task | undefined;
  const [childId] = (await poseThroughAudit(t, root.id, POSE, async (taskId) => {
    await t.worker.exit(taskId);
    if (taskId !== root.id) return;
    kept = listChildren(t.db, root.id).find((child) => child.type === "question" && questionKindOf(child).kind === "kept_work")!;
    expect((await api(t.baseUrl, "POST", `/api/tasks/${kept.id}/answer`, { answers: ["continue"] })).status).toBe(200);
  })) as [string];
  const { head } = (await posedRecord(root.id)).events[0].payload;
  expect(git(roomOf(root.id), "ls-tree", "--name-only", head, "--", ".claude/settings.json")).toBe(".claude/settings.json");
  // 上限の書き込みが routing meta-review の材料になるので、先に済ませる(setup)
  await completeMetaReviews(t);

  expect(t.worker.started.at(-1)!.id).toBe(childId);
  expect(t.worker.startedSettings.at(-1)).toMatchObject({ model: "claude-opus-4-6", tier_id: tierIdOf(t.db, "frontier"), source: { tier: "interview", provider: "interview" } });
  commitWork(lastCheckoutOf(childId), "probe.txt", "probe\n");
  expect((await callAsTask(t, childId, "complete_task", WORK_COMPLETION)).isError).toBeFalsy();
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.filter((task: any) => task.parent_id === childId)).toEqual([]);
  expect((await questions(t)).filter(({ id }) => id !== kept!.id)).toEqual([]);
  expect(t.github.requests).toEqual([]);

  // 統合復帰: 採点の読み口(get_current_task の応答の全体)は agent 名も model id も持たない(伏せた完了報告と木の文脈)
  await t.clock.advance(HOUR);
  expect(t.worker.started.at(-1)!.id).toBe(root.id);
  const scoringInput = (await callAsTask(t, root.id, "get_current_task", {})).content[0].text;
  expect(scoringInput).not.toContain("fake-worker");
  expect(scoringInput).not.toContain("claude-opus-4-6");
  const completed: any = await callAsTask(t, root.id, "complete_interview", { scores: [{ child_id: childId, verdict: "accepted" }], completion_report: FINDINGS });
  expect(completed.isError).toBeFalsy();
  const annotation = (await api(t.baseUrl, "GET", `/api/tasks/${childId}/events`)).json.find((e: any) => e.kind === "interview_scored");
  expect(annotation).toMatchObject({ payload: { verdict: "accepted" } });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}/events`)).json.find((e: any) => e.kind === "completion_reported")).toMatchObject({ payload: { completion_report: FINDINGS } });
});

it("採点した対象の段に行を足すと、その行の本番の pickup の shadow 行が Interview の種を運び、受験者の受理は実績に数えない —— list_routing_shadow に出る(ADR 0273 決定7)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [childId] = await pose(root.id);
  await completeMetaReviews(t);
  // `WorkerSessions` が spawn に刻む記録(scripted worker は刻まない —— 刻むことは adapter の seam が言う)
  const setting = t.worker.startedSettings.at(-1)!;
  appendEvent(t.db, { taskId: childId, actorId: "fake-worker", origin: "board", at: t.clock.now(), payload: { ...WORKER_SPAWNED, ...setting } });
  await callAsTask(t, childId, "complete_task", WORK_COMPLETION);
  await t.clock.advance(HOUR);
  await callAsTask(t, root.id, "complete_interview", { scores: [{ child_id: childId, verdict: "accepted" }], completion_report: FINDINGS });
  const scored = (await api(t.baseUrl, "GET", `/api/tasks/${childId}/events`)).json.find((e: any) => e.kind === "interview_scored");
  const row = { setting: "row", row: { ...opus46, tier: "frontier", price_in: 1, price_out: 5 } };
  expect((await api(t.baseUrl, "POST", "/api/settings/execution", row)).status).toBe(200);
  const work = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD, tier: "frontier" })).json;
  await t.clock.advance(HOUR);

  // 読み手の routing meta-review を置く(周期の待ちは meta-review の機構の話なので setup で立てる)
  registerMetaReview(t.db, "routing", t.clock.now());
  const [review] = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.meta_review_subject === "routing" && task.status !== "done");
  await runNow(t, review.id);
  const { shadow } = JSON.parse((await callAsTask(t, review.id, "list_routing_shadow", { since_watermark: 0 })).content[0].text);
  expect(shadow.find((r: any) => r.task_id === work.id)).toMatchObject({
    actual: { model: "claude-opus-4-6" },
    actual_record: { board: { accepted: 0, rejected: 0 }, workspace: { accepted: 0, rejected: 0 }, seed: { kind: "interview", event_id: scored.id } },
  });
});

it("Interview の種は、置かれた窓の list_routing_cells に行のある段の種として出る —— 受験者の session はセルの初観測に数えない(ADR 0273 決定7)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [childId] = await pose(root.id);
  await completeMetaReviews(t);
  // 受験者の session の記録(scripted worker は刻まない)
  const setting = t.worker.startedSettings.at(-1)!;
  const spawned = appendEvent(t.db, { taskId: childId, actorId: "fake-worker", origin: "board", at: t.clock.now(), payload: { ...WORKER_SPAWNED, ...setting } });
  appendEvent(t.db, { taskId: childId, actorId: "fake-worker", origin: "board", at: t.clock.now(), payload: { kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: spawned, output_closed: true, usage: null } });
  await callAsTask(t, childId, "complete_task", WORK_COMPLETION);
  await t.clock.advance(HOUR);
  await callAsTask(t, root.id, "complete_interview", { scores: [{ child_id: childId, verdict: "accepted" }], completion_report: FINDINGS });
  const scored = (await api(t.baseUrl, "GET", `/api/tasks/${childId}/events`)).json.find((e: any) => e.kind === "interview_scored");
  expect((await api(t.baseUrl, "POST", "/api/settings/execution", { setting: "row", row: { ...opus46, tier: "frontier", price_in: 1, price_out: 5 } })).status).toBe(200);

  registerMetaReview(t.db, "routing", t.clock.now());
  const [review] = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.meta_review_subject === "routing" && task.status !== "done");
  await runNow(t, review.id);
  const { cells } = JSON.parse((await callAsTask(t, review.id, "list_routing_cells", {})).content[0].text);
  expect(cells).toEqual([{ cell: opus46, first_observed_event_id: null, seeds: [{ tier: "frontier", kind: "interview", event_id: scored.id }] }]);
});

it("受験者の pickup は、学習器が昇格していない盤面でも shadow 行を残さない(選ぶ余地が無い)", async () => {
  t = await boot({ promoted: false });
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [childId] = await pose(root.id);
  await completeMetaReviews(t);
  expect(t.worker.started.at(-1)!.id).toBe(childId);
  // root を採点完了で終わらせて slot を空けてから meta-review を走らせる
  await callAsTask(t, childId, "complete_task", WORK_COMPLETION);
  await t.clock.advance(HOUR);
  await callAsTask(t, root.id, "complete_interview", { scores: [{ child_id: childId, verdict: "accepted" }], completion_report: FINDINGS });
  registerMetaReview(t.db, "routing", t.clock.now());
  const [review] = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.meta_review_subject === "routing" && task.status !== "done");
  await runNow(t, review.id);
  const { shadow } = JSON.parse((await callAsTask(t, review.id, "list_routing_shadow", { since_watermark: 0 })).content[0].text);
  expect(shadow.filter((row: any) => row.task_id === childId)).toEqual([]);
});

it("root の retry の扉(WebUI の API・管理MCP の retry_interview)は新しい root を返し、走れない対象の拒否を回答の拒否の status(409)と isError に写して対象を名指す(ADR 0267 決定4 / ADR 0253 決定3)", async () => {
  t = await boot();
  const first = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [firstChild] = await pose(first.id);
  // 受験者は question を待って枠を空ける —— 受験者の question は root の cancel を止めない(ADR 0267 決定3)
  const escalation = { context: "which format?", questions: [{ title: "which format?", options: ["yaml", "toml"], recommendation: "yaml" }] };
  expect((await callAsTask(t, firstChild, "escalate", escalation)).isError).toBeFalsy();
  t.worker.exit(firstChild);
  const client = await managementMcpClient(t.baseUrl);
  definition.provider = ["openai"];
  const refused = await api(t.baseUrl, "POST", `/api/tasks/${first.id}/retry`, {});
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain(`${JSON.stringify(opus46)} cannot run as fake-worker`);
  const refusedMcp: any = await client.callTool({ name: "retry_interview", arguments: { task_id: first.id } });
  expect(refusedMcp.isError).toBe(true);
  expect(refusedMcp.content[0].text).toContain(`${JSON.stringify(opus46)} cannot run as fake-worker`);

  definition.provider = ["anthropic"];
  const viaApi = await api(t.baseUrl, "POST", `/api/tasks/${first.id}/retry`, { comment: "the probe names the answer" });
  expect(viaApi.status).toBe(200);
  expect(viaApi.json.id).not.toBe(first.id);

  // 新しい root を拾わせて出題し、管理MCP から retry する
  await runNow(t, viaApi.json.id);
  const [secondChild] = await pose(viaApi.json.id);
  expect((await callAsTask(t, secondChild, "escalate", escalation)).isError).toBeFalsy();
  t.worker.exit(secondChild);
  const viaMcp: any = await client.callTool({ name: "retry_interview", arguments: { task_id: viaApi.json.id } });
  await client.close();
  expect(viaMcp.isError).toBeFalsy();
  expect(JSON.parse(viaMcp.content[0].text).id).not.toBe(viaApi.json.id);
});

const sonnet55 = { provider: "anthropic", model: "claude-sonnet-5-5", effort: "medium" };
const haiku45 = { provider: "anthropic", model: "claude-haiku-4-5", effort: null };
const SWEEP_POSE = { ...POSE, rubric: "rubric-mark-7f3: the parser rejects a bad sample" };
const SIBLING_ANSWER = "sibling-answer-mark-91c";
const ROOT_MARK = "root-mark-3e9";
const TREE_MEMORY = "tree-memory-mark-b85";

it("走れない対象を写す retry の拒否は、WebUI の回答 API では回答の拒否の status(409)に、管理MCP の answer_question では isError に写り、どちらも対象と abandon を名指す(ADR 0253 決定3)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [child] = await pose(root.id);
  await runNow(t, child);
  expect((await callAsTask(t, child, "complete_task", WORK_COMPLETION)).isError).toBeFalsy();
  expect((await callAsTask(t, root.id, "report_broken_probe", { reason: "the probe is broken", recommendation: "retry" })).isError).toBeFalsy();
  const question = (await questions(t)).find((q) => q.parent_id === root.id && q.status !== "done");
  definition.provider = ["openai"];
  const refused = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["retry"] });
  expect(refused.status).toBe(409);
  for (const text of [`${JSON.stringify(opus46)} cannot run as fake-worker`, `answer "abandon"`]) expect(refused.json.error).toContain(text);
  const client = await managementMcpClient(t.baseUrl);
  const viaMcp: any = await client.callTool({ name: "answer_question", arguments: { task_id: question.id, answers: ["retry"] } });
  await client.close();
  expect(viaMcp.isError).toBe(true);
  for (const text of [`${JSON.stringify(opus46)} cannot run as fake-worker`, `answer "abandon"`]) expect(viaMcp.content[0].text).toContain(text);
});

/** 読み手に立った未回答の question に人間が答え、読み手が slot に戻るまで進める。 */
async function answerReaderQuestion(reader: string, answers: string[], comment?: string) {
  await new Promise((resolve) => setImmediate(resolve));
  const question = (await questions(t)).find((q) => q.parent_id === reader && q.status !== "done");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers, comment })).status).toBe(200);
  await t.clock.advance(HOUR);
  await runNow(t, reader);
  expect(t.worker.started.at(-1)!.id).toBe(reader);
}

/** 最後の受験者が読む盤面(ADR 0263 決定10 の sweep の状況、ADR 0267 決定7 で親の場面を外した形): 人間が書いた root の題・目的は
 *  「Interview」と目印を持ち、root は出題以外の目印つきの判断ログの行と question を持つ —— 受験者には親が無いので、どれも見えては
 *  ならない。兄弟の1つは目印つきの完了報告と木の文脈で done、1つは「この対象は測らない」で cancel、最後の対象の
 *  受験者は failure を retry で再開し、escalate して答えを受けてから slot に居て、自分の history の長さで get_current_task が続き
 *  (ADR 0195)を持つ。`pulls` はその受験者が記憶の pull verb(browse・search・read)で root が書いた目印つきの Knowledge・
 *  人間が出題の event を出所に書いた目印つきの Exemplar(ADR 0264 決定3)を探した応答。`refusals` はその受験者が記憶を書く verb を
 *  呼んだ拒否で、`unregistered` は本番の親なし work が登録されていない verb(pose_probe)を呼んだ拒否(ADR 0268 決定2)。
 *  `injection` はその受験者の直近の spawn で `WorkerSessions` が組むはずの記憶の
 *  注入の節で、同じ引数(盤面が渡した task と query、task の workspace 名、worker の agent 名)で組む。
 *  `production` は同じ盤面に Register API で登録した本番の親なし work の tools/list。 */
async function lastExaminee() {
  // 時限は見ない watchdog: 報告なき exit を failure question にする口だけを使う(ADR 0145)
  // reef は repo を宣言する —— 宣言の無い workspace の記憶はどの読み手にも出ないので、記憶の目印が出ないことの照合が空になる(ADR 0435 決定1)
  const { workspace } = await makeRemoteBackedWorkspace("reef");
  t = await boot({ watchdog: { timeLimits: {}, grace: HOUR }, workspace });
  const root = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "interview",
      title: `Interview the parser targets ${ROOT_MARK}`,
      hypothesis: `Interview which target writes the parser ${ROOT_MARK}`,
      tier: "standard",
      interview_targets: [opus46, sonnet55, haiku45],
    })
  ).json;
  await queueRoutingReviewAhead();
  await callAsTask(t, root.id, "log_decision", { line: `chose the parser probe over the lexer one ${ROOT_MARK}` });
  const rootKnowledge = { path: "parser", title: `parser ${TREE_MEMORY}`, text: `the parser ${TREE_MEMORY}`, source: { commit: git(workspace.path, "rev-parse", "refs/remotes/origin/main") } };
  const rootEntry = JSON.parse((await callAsTask(t, root.id, "record_knowledge", rootKnowledge)).content[0].text).entry_id;
  // root の書き込みは記憶の材料 —— 出題の後、root が slot を空ける前に初回の memory meta-review を起こし、監査が slot を空ける前に受験者の前へ動かす
  const [done, cancelled, reader] = (await poseThroughAudit(t, root.id, SWEEP_POSE, async (taskId) => {
    if (taskId === root.id) await startFirstMetaReviewViaWebui(t, "memory");
    else await moveMetaReviewToHead("memory");
    t.worker.exit(taskId);
  })) as [string, string, string];
  const posed = listEvents(t.db, root.id).find((e) => e.payload.kind === "decision_logged" && e.payload.interview_probe)!.id;
  const exemplar = await api(t.baseUrl, "POST", "/api/settings/memory/exemplars", {
    workspace: getTask(t.db, root.id)!.workspace,
    path: "parser",
    title: `parser ${TREE_MEMORY}`,
    addressee: null,
    source_event_id: posed,
    annotations: [{ anchor: "whole", polarity: "imitate", text: `the parser ${TREE_MEMORY}` }],
  });
  expect(exemplar.status).toBe(200);
  await completeMetaReviews(t);
  registerQuarantine(t.db, "interviewTarget", tableRowValue("anthropic", sonnet55.model), "the provider refused", t.clock.now());
  const refusal = (await questions(t)).find((q) => q.question_quarantine_kind === "interviewTarget");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${refusal.id}/answer`, { answers: ["do not measure this target"] })).status).toBe(200);
  commitWork(lastCheckoutOf(done), "probe.txt", "probe\n");
  expect((await callAsTask(t, done, "complete_task", { ...WORK_COMPLETION, completion_report: SIBLING_ANSWER })).isError).toBeFalsy();
  await t.clock.advance(HOUR);
  expect(t.worker.started.at(-1)!.id).toBe(reader);
  t.worker.exitWith(reader, { ...QUIET_EXIT, exit_code: 1 });
  await answerReaderQuestion(reader, ["retry"], "retry with the streaming API");
  const escalation = { context: "the sample config has two formats", questions: [{ title: "which format?", options: ["yaml", "toml"], recommendation: "yaml" }] };
  expect((await callAsTask(t, reader, "escalate", escalation)).isError).toBeFalsy();
  await answerReaderQuestion(reader, ["toml"], "toml only");
  registerQuestion(t, {
    parent_id: root.id,
    title: `a root question ${ROOT_MARK}`,
    purpose: `the Interview root asks ${ROOT_MARK}`,
    completion_criteria: "answered",
    question: [{ title: "which?", options: ["a", "b"], recommendation: "a" }],
  });
  const client = await mcpClient(t.mcpBaseUrl, reader);
  try {
    for (let i = 0; i < 15; i++) await client.callTool({ name: "log_decision", arguments: { line: `${i} ${"x".repeat(3_000)}` } });
    const pages = (await readFollowingNext(client, "get_current_task")).map((response) => response.payload);
    const pulls = [
      { name: "browse_memory", arguments: { prefix: "parser" } },
      { name: "search_memory", arguments: { query: TREE_MEMORY } },
      { name: "read_memory", arguments: { ids: [rootEntry, exemplar.json.entry_id] } },
    ];
    const pulled = await Promise.all(pulls.map((call) => client.callTool(call)));
    const refusals = [
      await client.callTool({ name: "record_knowledge", arguments: { path: "parser", title: "parser", text: "the parser", source: { commit: "0a46a46" } } }),
      await client.callTool({ name: "define_memory_branch", arguments: { prefix: "parser", definition: "What the parser work files." } }),
    ];
    const spawn = t.worker.started.map((task) => task.id).lastIndexOf(reader);
    const spawned = t.worker.started[spawn]!;
    expect(spawned.workspace).toBe(bootedWorkspace.name);
    const injection = buildMemoryInjection(t.db, spawned, bootedWorkspace, t.worker.id, t.worker.startedQueries[spawn]).section;
    const work = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", ...CHILD })).json;
    const productionClient = await mcpClient(t.mcpBaseUrl, work.id);
    let production: Awaited<ReturnType<typeof productionClient.listTools>>["tools"];
    let unregistered: Awaited<ReturnType<typeof productionClient.callTool>>;
    try {
      production = (await productionClient.listTools()).tools;
      unregistered = await productionClient.callTool({ name: "pose_probe", arguments: POSE });
    } finally {
      await productionClient.close();
    }
    return { rootId: root.id, reader, siblings: [done, cancelled], pages, pulls: pulled, refusals, unregistered, injection, tools: (await client.listTools()).tools, production };
  } finally {
    await client.close();
  }
}

it("最後の受験者が読む get_current_task の全ページ・tools/list の全説明文・記憶の pull(browse・search・read)の応答・記憶を書く verb の拒否・記憶の注入の節に、Interview と面接室の語・面接室の在り処・rubric・対象の model 名・兄弟の id・兄弟の答案と記憶の目印・採点者の印・親の欄・親の history の行・登録者の名前が出ず、記憶を書く verb の拒否は本番の未登録の verb と同じ(ADR 0263 決定7・10、ADR 0264 決定6、ADR 0267 決定7、ADR 0268 決定2、ADR 0273 決定1)", async () => {
  const { rootId, siblings, pages, pulls, refusals, unregistered, injection, tools, production } = await lastExaminee();
  expect(pages.length).toBeGreaterThan(1);
  for (const page of pages) expect(page.parent ?? null).toBeNull();
  // 登録者は root の agent —— root の面には出ている名前で、受験者の面に出ないことを確かめる
  expect((await api(t.baseUrl, "GET", `/api/tasks/${rootId}`)).json.assignee).toBe(DEFAULT_INTERVIEWER_NAME);
  for (const pull of pulls) expect(pull.isError).toBeFalsy();
  // tools/list は登録された verb を全部回す —— 新しい verb は自動で検査に入る
  const read = [...pages, ...pulls, ...refusals, injection, ...tools].map((item) => JSON.stringify(item)).join("\n");
  // 面接室の語(英語の面は "interview room" で上の照合に入る)と在り処も出ない(ADR 0273 決定1)
  expect(read).not.toMatch(/interview/i);
  for (const text of [SWEEP_POSE.rubric, opus46.model, sonnet55.model, haiku45.model, SIBLING_ANSWER, TREE_MEMORY, ROOT_MARK, DEFAULT_INTERVIEWER_NAME, "not shown to examinees", "面接室", roomOf(rootId), ".gitignore anything you want the targets", ...siblings]) {
    expect(read).not.toContain(text);
  }
  // 写像: 本番の親なし work の tools/list(名前・説明文・schema)との差は分解の verb と記憶を書く verb だけ(ADR 0267 決定7 /
  // ADR 0268 決定2)。どの verb を外すかは interview.test.ts の taskVerbSwap が言う
  const withheld = ["decompose", "redecompose", "record_knowledge", "define_memory_branch"];
  expect(production.map((tool) => tool.name)).toEqual(expect.arrayContaining(withheld));
  // search_memory の説明は Memory の節が注入される読み手にだけ節を指す(ADR 0438 決定1)—— 記憶が見えない受験者は節を指さない文を読み、
  // 記憶が見える本番の work は節を指す文を読む。その1文のほかは同じ
  const searchMemory = (list: typeof production) => list.find((tool) => tool.name === "search_memory")!.description;
  expect(searchMemory(tools)).toContain("Definitions are not searched; browse_memory carries them.");
  expect(searchMemory(production)).toContain("Definitions are not searched; the index in your Memory section and browse_memory carry them.");
  const apartFromSearchMemory = (list: typeof production) => list.map((tool) => (tool.name === "search_memory" ? { ...tool, description: undefined } : tool));
  expect(apartFromSearchMemory(tools)).toEqual(apartFromSearchMemory(production.filter((tool) => !withheld.includes(tool.name))));
  // 外した verb の拒否は、本番の work が登録されていない verb を呼んだ拒否と verb の名前のほかは同じ
  for (const [refusal, verb] of [[refusals[0], "record_knowledge"], [refusals[1], "define_memory_branch"]] as const) {
    expect(JSON.parse(JSON.stringify(refusal).replaceAll(verb, "pose_probe"))).toEqual(unregistered);
  }
});

it("受験者の詳細と盤面の一覧の行は、その Interview の root の id を名指す(ADR 0267 決定6)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [examinee] = await pose(root.id);
  // 行の中身(どの受験者がどの root を名指すか)は interview.test.ts の domain 層で言う。ここは詳細の wire に欄が載る写像だけ
  expect((await api(t.baseUrl, "GET", `/api/tasks/${examinee}`)).json.interview_root_id).toBe(root.id);
});

it("work 型の受験者の complete_task にも work の完了の門が掛かり、detached HEAD に積んだ答えを名指して拒む(ADR 0481 決定3)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  const [examinee] = await pose(root.id);
  await completeMetaReviews(t);
  expect(t.worker.started.at(-1)!.id).toBe(examinee);
  const checkout = checkoutOf(t.db, examinee);
  git(checkout, "checkout", "--quiet", "--detach");
  commitWork(checkout, "answer.txt", "the answer\n");

  const res = await callAsTask(t, examinee, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain(`\n- HEAD is detached at ${git(checkout, "rev-parse", "HEAD")}, not at the tip of task/${examinee}`);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${examinee}`)).json.status).toBe("in_progress");
});

it("面接室の木は指示の file の仕組みの外 —— root は出題に CLAUDE.md を組め、受験者が CLAUDE.md を変えた完了は承認 question にならず完了する(ADR 0448 決定8)", async () => {
  t = await boot();
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { ...INTERVIEW, interview_targets: [opus46] })).json;
  writeFileSync(join(checkoutOf(t.db, root.id), "CLAUDE.md"), "Answer in one file.\n");

  const [examinee] = await pose(root.id);
  await completeMetaReviews(t);

  expect(t.worker.started.at(-1)!.id).toBe(examinee);
  const checkout = checkoutOf(t.db, examinee);
  expect(readFileSync(join(checkout, "CLAUDE.md"), "utf8")).toBe("Answer in one file.\n");
  commitWork(checkout, "CLAUDE.md", "Answer in two files.\n");
  expect((await callAsTask(t, examinee, "complete_task", WORK_COMPLETION)).isError).toBeFalsy();
  expect((await api(t.baseUrl, "GET", `/api/tasks/${examinee}`)).json.status).toBe("done");
  expect((await questions(t)).filter((q) => q.parent_id === examinee)).toEqual([]);
});
