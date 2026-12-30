import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { appendEvent } from "../src/events.js";
import type { Harness } from "../src/registry.js";
import { claudeLedgerPath, codexLedgerPath } from "../src/subagent-ledger.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { CHILD_THREAD, CODEX_BASELINE, claudeCommand, codexCommand, SESSION } from "./container-listings.js";
import {
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  expectCompletionReclaimed,
  GIT_FIXTURE_TEST_TIMEOUT,
  makeWorkspace,
  mcpClient,
  NOTHING_TO_REPAIR,
  questions,
  runNow,
  sessionId,
  type Tidepool,
  WORK_COMPLETION,
  WORKER_SPAWNED,
} from "./harness.js";
import { type Arrange, answered, audit, breached, decomposedChild, integrationReview, interview, metaReview, POSE, rca, readyToComplete, spec, working } from "./releasing-verb-arrangements.js";
import { conflictedResolver, resolveConflict } from "./resolver-fixture.js";

// ADR 0452 決定1・2・3: 成果を記録する verb は、容器の中で作業の process(Harness の sandbox の下)か走っている subagent が残る間は拒まれる。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

/** 盤面の短い待ち(秒の桁)を確実に越える時間。 */
const PAST_THE_WAIT = 10_000;
const MIN = 60 * 1000;

const CHILD_SLEEP = [...CODEX_BASELINE, ...codexCommand(120, ["sleep", "71"], CHILD_THREAD)];
const ESCALATE = { context: "c", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] };

/** 拾われた session の Harness の記録(ADR 0098)。ScriptedWorker は `worker_spawned` を刻まないので setup で置く。 */
function spawnedAs(taskId: string, harness: Harness): void {
  appendEvent(t.db, { taskId, actorId: t.worker.id, origin: "board", at: t.clock.now(), payload: { ...WORKER_SPAWNED, harness } });
}

/** 最初の一覧の読みが済むまで待つ —— 偽の待ちの窓を本物の読みの後ろに置く。 */
async function afterFirstRead(reads: number): Promise<void> {
  await vi.waitFor(() => expect(t.containers.processReads).toBeGreaterThan(reads));
}

/** verb を呼び、最初の一覧の読みが済んでから短い待ちを進め、応答を返す。 */
async function callThroughWait(taskId: string, verb: string, args: Record<string, unknown>): Promise<any> {
  const reads = t.containers.processReads;
  const pending = callAsTask(t, taskId, verb, args);
  await afterFirstRead(reads);
  await t.clock.advance(PAST_THE_WAIT);
  return pending;
}

/** session の Codex の台帳に、hook が書くのと同じ形(hook の stdin を1行)の event を置く。台帳は盤面の Codex home の下。 */
function ledgerHas(taskId: string, ...events: Record<string, unknown>[]): void {
  const ledger = codexLedgerPath(join(t.dir, "codex"), taskId, sessionId(t.db, taskId));
  mkdirSync(dirname(ledger), { recursive: true });
  appendFileSync(ledger, events.map((event) => `${JSON.stringify({ session_id: "s", turn_id: "t", ...event })}\n`).join(""));
}
const spawnedChild = { hook_event_name: "PostToolUse", tool_name: "collaborationspawn_agent", tool_input: { task_name: "a" }, tool_response: '{"task_name":"/root/a"}' };
/** 親が引数なしで呼んだ `list_agents` の Pre と Post。 */
function listed(childStatus: unknown) {
  const call = { tool_name: "collaborationlist_agents", tool_input: {}, tool_use_id: "call_1" };
  const agents = [{ agent_name: "/root", agent_status: "running" }, { agent_name: "/root/a", agent_status: childStatus }];
  return [{ hook_event_name: "PreToolUse", ...call }, { hook_event_name: "PostToolUse", ...call, tool_response: JSON.stringify({ agents }) }];
}

/** session の Claude の台帳に、hook が書くのと同じ形(hook の stdin を1行)の event を置く。台帳は盤面の worker-logs の下。 */
function claudeLedgerHas(taskId: string, event: Record<string, unknown>): void {
  appendFileSync(claudeLedgerPath(t.dir, taskId, sessionId(t.db, taskId)), `${JSON.stringify({ session_id: "s", agent_type: "general-purpose", ...event })}\n`);
}

/** merge を解いて commit した、走っている解き手。 */
async function resolved(t: Tidepool, ws: WorkspaceConfig): Promise<{ id: string }> {
  const { id } = conflictedResolver(t.db, ws, t.clock.now(), {});
  await runNow(t, id);
  resolveConflict({ path: checkoutOf(t.db, id) });
  return { id };
}

const eventsOf = async (taskId: string) => (await api(t.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json;
const statusOf = async (taskId: string) => (await api(t.baseUrl, "GET", `/api/tasks/${taskId}`)).json.status;

it.each<[string, Arrange, Record<string, unknown>]>([
  ["complete_task", readyToComplete, WORK_COMPLETION],
  ["pose_probe", interview, POSE],
  ["complete_audit", audit, { verdict: "accepted", findings: "f" }],
  ["complete_integration_review", integrationReview, NOTHING_TO_REPAIR],
  ["complete_memory_review", metaReview("memory"), { judgments: [] }],
  ["complete_routing_review", metaReview("routing"), { judgments: [] }],
  ["complete_rca", rca, { findings: [] }],
  ["complete_interview", answered, {}],
])("%s は、子 agent が起こしたコマンドが容器で走っている間は拒まれ、拒否文はコマンドと起点と escalate を名指し、何も書かない", async (verb, arrange, args) => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const arranged = await arrange(t);
  spawnedAs(arranged.id, "codex");
  t.containers.scriptProcesses(CHILD_SLEEP);
  const before = await eventsOf(arranged.id);

  const res = await callThroughWait(arranged.id, verb, { ...arranged.args, ...args });

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain(`then call ${verb} again. If you cannot, call escalate.`);
  expect(res.content[0].text).toContain("- sleep 71 (started by a subagent)");
  expect(await eventsOf(arranged.id)).toEqual(before);
  expect(await statusOf(arranged.id)).toBe("in_progress");
});

it.each<[string, (t: Tidepool, ws: WorkspaceConfig) => ReturnType<Arrange>, Record<string, unknown>]>([
  ["escalate", working, ESCALATE],
  ["decompose", working, { reason: "split T", children: [spec("X")] }],
  ["declare_premise_breach", decomposedChild, { reason: "module M is broken" }],
  ["continue_decomposition", breached, { line: "M is fine" }],
  ["redecompose", breached, { reason: "replan", children: [spec("X")] }],
  ["report_broken_probe", async (t) => ({ id: (await answered(t)).id }), { reason: "the probe was broken", recommendation: "retry" }],
  ["hand_conflict_to_human", resolved, { analysis: "The merge is resolved." }],
])("成果を主張しない %s は、コマンドが容器で走っていても通る", async (verb, arrange, args) => {
  const ws = await makeWorkspace("running-work");
  t = await bootTidepool({ workspace: ws });
  const arranged = await arrange(t, ws);
  spawnedAs(arranged.id, "codex");
  t.containers.scriptProcesses(CHILD_SLEEP);

  const res = await callAsTask(t, arranged.id, verb, { ...arranged.args, ...args });

  expect(res.isError ?? false).toBe(false);
});

it("短い待ちの間にコマンドが終われば complete_task は通る", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working(t);
  spawnedAs(id, "codex");
  const reads = t.containers.processReads;
  t.containers.scriptProcesses(() => (t.containers.processReads === reads + 1 ? CHILD_SLEEP : CODEX_BASELINE));

  const res = await callThroughWait(id, "complete_task", WORK_COMPLETION);

  expect(res.isError ?? false).toBe(false);
  expect(await statusOf(id)).toBe("done");
});

it("短い待ちの間に起きたコマンドも判定に入り、拒否文はコマンドを1行ずつ、親が起こしたものと子が起こしたものを分けて名指す", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working(t);
  spawnedAs(id, "codex");
  const reads = t.containers.processReads;
  const both = [...CHILD_SLEEP, ...codexCommand(110, ["sleep", "72"], SESSION)];
  t.containers.scriptProcesses(() => (t.containers.processReads === reads + 1 ? CHILD_SLEEP : both));

  const res = await callThroughWait(id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("- sleep 71 (started by a subagent)\n- sleep 72 (started by you)");
});

it("拒否文が名指すコマンドは20行までで、残りは数で言う", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working(t);
  spawnedAs(id, "codex");
  t.containers.scriptProcesses([...CODEX_BASELINE, ...Array.from({ length: 23 }, (_, i) => codexCommand(1000 + i * 10, ["sleep", String(i)], SESSION)).flat()]);

  const res = await callThroughWait(id, "complete_task", WORK_COMPLETION);

  const lines = res.content[0].text.split("\n").filter((line: string) => line.startsWith("- "));
  expect(lines).toHaveLength(21);
  expect(lines[19]).toBe("- sleep 19 (started by you)");
  expect(lines[20]).toBe("- and 3 more");
});

it("Claude の session の拒否文は、起こしたのが親か子かを盤面が分からないと言う", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working(t);
  spawnedAs(id, "claude-code");
  t.containers.scriptProcesses(claudeCommand(["npm", "test"]));

  const res = await callThroughWait(id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("- npm test (the board cannot tell whether you or a subagent started it)");
});

it("短い待ちの間も、盤面は他の HTTP と MCP の要求に答える", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working(t);
  spawnedAs(id, "codex");
  t.containers.scriptProcesses(CHILD_SLEEP);
  const reads = t.containers.processReads;
  const pending = callAsTask(t, id, "complete_task", WORK_COMPLETION);
  await afterFirstRead(reads);

  expect(await statusOf(id)).toBe("in_progress");
  expect((await callAsTask(t, id, "get_current_task", {})).isError ?? false).toBe(false);

  await t.clock.advance(PAST_THE_WAIT);
  expect((await pending).isError).toBe(true);
});

it("短い待ちの間に escalate が着地したら、待っていた complete_task は session の終わりを返し何も記録しない", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working(t);
  spawnedAs(id, "codex");
  t.containers.hold(id);
  const reads = t.containers.processReads;
  // 待ちの後の一覧は空 —— 読み直しが無ければ着地してしまう形で、着地しないことを見る
  t.containers.scriptProcesses(() => (t.containers.processReads === reads + 1 ? CHILD_SLEEP : CODEX_BASELINE));
  const client = await mcpClient(t.mcpBaseUrl, id);
  const pending = client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await afterFirstRead(reads);
  expect((await callAsTask(t, id, "escalate", ESCALATE)).isError ?? false).toBe(false);

  await t.clock.advance(PAST_THE_WAIT);
  const res: any = await pending;
  await client.close();

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("this session is over");
  expect(await statusOf(id)).toBe("blocked");
});

it("短い待ちの間に人間が session を止めたら、待っていた complete_task は session の終わりを返し何も記録しない", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work"), watchdog: { timeLimits: {}, grace: MIN } });
  const { id } = await working(t);
  spawnedAs(id, "codex");
  t.containers.hold(id);
  const reads = t.containers.processReads;
  t.containers.scriptProcesses(() => (t.containers.processReads === reads + 1 ? CHILD_SLEEP : CODEX_BASELINE));
  const client = await mcpClient(t.mcpBaseUrl, id);
  const pending = client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await afterFirstRead(reads);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${id}/stop`, { reason: "wrong direction" })).status).toBe(200);

  await t.clock.advance(PAST_THE_WAIT);
  const res: any = await pending;
  await client.close();

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("this session is over");
  expect((await eventsOf(id)).map((event: any) => event.kind)).not.toContain("task_completed");
  expect((await eventsOf(id)).map((event: any) => event.kind)).not.toContain("completion_reported");
  expect(await statusOf(id)).not.toBe("done");
});

it("session の容器が無ければ、確かめられないので worker に直せない失敗として回収し、何も記録しない(ADR 0424 決定2)", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working(t);
  t.containers.fireEmpty(String(sessionId(t.db, id)));

  const res = await callAsTask(t, id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("this session is over");
  const failure = (await questions(t)).find((question) => question.parent_id === id && question.question_cancel_option === "abandon");
  expect(failure.title).toContain("complete_task");
  expect(failure.purpose).toContain("no container for session");
  expect(await statusOf(id)).not.toBe("done");
});

it("容器の一覧が読めなければ worker に直せないので、failure question を登録して session を回収する(ADR 0424 決定2)", async () => {
  const ws = await makeWorkspace("running-work");
  t = await bootTidepool({ workspace: ws });
  const { id } = await working(t);
  const session = String(sessionId(t.db, id));
  t.containers.hold(id);
  t.containers.scriptProcesses(() => {
    throw new Error("cgroup.procs is unreadable");
  });

  const res = await callAsTask(t, id, "complete_task", WORK_COMPLETION);

  await expectCompletionReclaimed(t, id, session, res, "cgroup.procs is unreadable", ws.name);
});

it("作業の process が見えても session の Harness の記録が無ければ、判定できないので worker に直せない失敗として回収する(ADR 0424 決定2)", async () => {
  const ws = await makeWorkspace("running-work");
  t = await bootTidepool({ workspace: ws });
  const { id } = await working(t);
  const session = String(sessionId(t.db, id));
  t.containers.hold(id);
  t.containers.scriptProcesses(CHILD_SLEEP);

  const res = await callAsTask(t, id, "complete_task", WORK_COMPLETION);

  await expectCompletionReclaimed(t, id, session, res, "no worker_spawned record", ws.name);
});

it("容器が空でも、Codex の子が止まっていると確かめられなければ complete_task は拒まれ、拒否文は盤面の verb でない list_agents と escalate を名指し、何も書かない", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await readyToComplete(t);
  spawnedAs(id, "codex");
  ledgerHas(id, spawnedChild);
  const before = await eventsOf(id);

  const res = await callThroughWait(id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  const [{ text }] = res.content;
  expect(text).toContain("The board cannot confirm that this session's subagents have stopped.");
  expect(text).toContain("Call `list_agents` from your own `collaboration` tools, without arguments");
  expect(text).toContain("not the Tidepool verb of the same name");
  expect(text).toContain("then call complete_task again. If you cannot, call escalate.");
  // 止まっているかもしれない子を「走っている」と言わない
  expect(text).not.toContain("work is still running");
  expect(await eventsOf(id)).toEqual(before);
  expect(await statusOf(id)).toBe("in_progress");
});

it("Codex の最後の list_agents の応答に走っている子が居れば complete_task は拒まれ、拒否文はその名前と、止まった後に呼び直すことを名指す", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working(t);
  spawnedAs(id, "codex");
  ledgerHas(id, spawnedChild, ...listed("running"));

  const res = await callThroughWait(id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  const [{ text }] = res.content;
  expect(text).toContain("work is still running");
  expect(text).toContain("Subagents still running in this session: /root/a.");
  expect(text).toMatch(/Wait for them to finish or interrupt them, then call `list_agents` from your own `collaboration` tools/);
  expect(text).toContain("If you cannot, call escalate.");
  expect(await statusOf(id)).toBe("in_progress");
});

it("Codex の最後の list_agents の応答で子が止まっていれば complete_task は通る", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working(t);
  spawnedAs(id, "codex");
  ledgerHas(id, spawnedChild, ...listed({ completed: "done" }));

  const res = await callAsTask(t, id, "complete_task", WORK_COMPLETION);

  expect(res.isError ?? false).toBe(false);
  expect(await statusOf(id)).toBe("done");
});

it("Codex の子が止まっていると確かめられない解き手の complete_task の拒否文は、list_agents の次に hand_conflict_to_human と分析に書くことを案内し、escalate を名指さない", async () => {
  const ws = await makeWorkspace("running-work");
  t = await bootTidepool({ workspace: ws });
  const { id } = await resolved(t, ws);
  spawnedAs(id, "codex");
  ledgerHas(id, spawnedChild);

  const res = await callThroughWait(id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  const [{ text }] = res.content;
  expect(text).toContain("Do what the next line says, then call complete_task again. If you cannot, or the board still cannot confirm that the work has stopped, commit the merge on your task branch and call hand_conflict_to_human.");
  expect(text).toContain("In the analysis, say that the board could not confirm that the work had stopped, and if you finished resolving the merge, say that too.");
  expect(text).toContain("Call `list_agents`");
  expect(text).not.toContain("escalate");
});

it("台帳を数えられない解き手は complete_task を拒まれて hand_conflict_to_human を案内され、それを呼べば cancelled になって作業台の question が立つ", async () => {
  const ws = await makeWorkspace("running-work");
  t = await bootTidepool({ workspace: ws });
  const { id } = await resolved(t, ws);
  spawnedAs(id, "claude-code");
  claudeLedgerHas(id, { hook_event_name: "SubagentResume", agent_id: "a1" });

  const refused = await callThroughWait(id, "complete_task", WORK_COMPLETION);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("this check stays closed for the rest of the session. Call hand_conflict_to_human.");
  expect(refused.content[0].text).not.toContain("escalate");
  expect(await statusOf(id)).toBe("in_progress");

  const handed = await callAsTask(t, id, "hand_conflict_to_human", { analysis: "The merge is resolved." });

  expect(handed.isError ?? false).toBe(false);
  expect(await statusOf(id)).toBe("cancelled");
  const { question_id } = JSON.parse(handed.content[0].text);
  expect(await questions(t)).toContainEqual(expect.objectContaining({ id: question_id, status: "todo", purpose: expect.stringContaining("The merge is resolved.") }));
});

it("Codex の台帳が読めなければ worker に直せないので、failure question を登録して session を回収する(ADR 0424 決定2)", async () => {
  const ws = await makeWorkspace("running-work");
  t = await bootTidepool({ workspace: ws });
  const { id } = await working(t);
  const session = String(sessionId(t.db, id));
  t.containers.hold(id);
  spawnedAs(id, "codex");
  mkdirSync(codexLedgerPath(join(t.dir, "codex"), id, sessionId(t.db, id)), { recursive: true });

  const res = await callAsTask(t, id, "complete_task", WORK_COMPLETION);

  await expectCompletionReclaimed(t, id, session, res, "EISDIR", ws.name);
});

it("容器が空でも、Claude の台帳に走っている子が居れば complete_task は拒まれ、拒否文は子の数を名指し、何も書かない", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await readyToComplete(t);
  spawnedAs(id, "claude-code");
  claudeLedgerHas(id, { hook_event_name: "SubagentStart", agent_id: "a1" });
  const before = await eventsOf(id);

  const res = await callThroughWait(id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("If you cannot, call escalate.");
  expect(res.content[0].text).toContain("Subagents still running in this session: 1.");
  expect(await eventsOf(id)).toEqual(before);
  expect(await statusOf(id)).toBe("in_progress");
});

it("Claude の台帳を数えられなければ complete_task は拒まれ、拒否文は盤面が見たものと escalate を名指し、何も書かない", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await readyToComplete(t);
  spawnedAs(id, "claude-code");
  claudeLedgerHas(id, { hook_event_name: "SubagentResume", agent_id: "a1" });
  const before = await eventsOf(id);

  const res = await callThroughWait(id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("it saw an unknown hook event SubagentResume");
  expect(res.content[0].text).toContain("Call escalate");
  expect(await eventsOf(id)).toEqual(before);
  expect(await statusOf(id)).toBe("in_progress");
});
