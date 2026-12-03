import { afterEach, expect, it, vi } from "vitest";
import { appendEvent } from "../src/events.js";
import { WORK_PROCESS_SETTLE_MS } from "../src/mcp.js";
import { recordKnowledge } from "../src/memory.js";
import type { ContainerProcess } from "../src/process-container.js";
import type { Harness } from "../src/registry.js";
import { getTask } from "../src/tasks.js";
import {
  api,
  auditorRcaOn,
  bootTidepool,
  callAsTask,
  expectCompletionReclaimed,
  FULL_HANDOFF,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  makeWorkspace,
  mcpClient,
  NOTHING_TO_REPAIR,
  poseThroughAudit,
  registerWork,
  routingMaterialViaWebui,
  runNow,
  sessionId,
  startFirstMetaReviewViaWebui,
  type Tidepool,
  WORKER_SPAWNED,
} from "./harness.js";

// ADR 0452 決定1・2: 成果を記録する verb は、容器の中で作業の process(Harness の sandbox の下)が走っている間は拒まれる。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

const SESSION = "00000000-0000-7000-8000-000000000001";
const CHILD_THREAD = "00000000-0000-7000-8000-000000000002";

/** 容器の一覧の1行(fixture の形は tests/work-processes.test.ts と同じ、#4119 の実測を縮めたもの)。 */
const row = (pid: number, ppid: number, argv: string[], env: ContainerProcess["env"] = {}): ContainerProcess => ({ pid, ppid, argv, env });
const CODEX_ROOT = row(100, 1, ["/opt/codex/bin/codex", "exec", "--json"]);
/** Codex の yield したコマンド1つ(codex-linux-sandbox ×2 → bwrap → codex-linux-sandbox → コマンド)。 */
const codexCommand = (base: number, command: string[], thread: string): ContainerProcess[] => {
  const env = { CODEX_SESSION_ID: SESSION, CODEX_THREAD_ID: thread };
  return [
    row(base, 100, ["/board/codex/codex-linux-sandbox"]),
    row(base + 1, base, ["/board/codex/codex-linux-sandbox"]),
    row(base + 2, base + 1, ["bwrap", "--as-pid-1"], env),
    row(base + 3, base + 2, ["codex-linux-sandbox"], env),
    row(base + 4, base + 3, command, env),
  ];
};
const CHILD_SLEEP = [CODEX_ROOT, ...codexCommand(120, ["sleep", "71"], CHILD_THREAD)];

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
  await t.clock.advance(WORK_PROCESS_SETTLE_MS);
  return pending;
}

const eventsOf = async (taskId: string) => (await api(t.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json;
const statusOf = async (taskId: string) => (await api(t.baseUrl, "GET", `/api/tasks/${taskId}`)).json.status;
const tasks = async () => (await api(t.baseUrl, "GET", "/api/tasks")).json as any[];

/** verb を呼ぶ task を slot に載せ、その id と(盤面から決まる)verb の引数を返す(tests/releasing-verb-teardown-mark.test.ts と同じ形)。 */
type Arrange = () => Promise<{ id: string; args?: Record<string, unknown> }>;

const spec = (title: string) => ({ title, purpose: `purpose of ${title}`, completion_criteria: `criteria of ${title}` });

const working: Arrange = async () => {
  const task = await registerWork(t, "T");
  await t.clock.advance(HOUR);
  return { id: task.id };
};

/** 分解済みの T の、走っている子 A。 */
const decomposedChild: Arrange = async () => {
  const { id: parent } = await working();
  await callAsTask(t, parent, "decompose", { reason: "split T", children: [spec("A")] });
  await t.clock.advance(HOUR);
  return { id: (await tasks()).find((task) => task.parent_id === parent).id };
};

/** 子 A が前提の破綻を宣言し、早期統合復帰した T。 */
const breached: Arrange = async () => {
  const { id: a } = await decomposedChild();
  await callAsTask(t, a, "declare_premise_breach", { reason: "module M is broken" });
  return { id: (await tasks()).find((task) => task.id === a).parent_id };
};

const opus46 = { provider: "anthropic", model: "claude-opus-4-6", effort: "high" };
const POSE = { title: "probe", probe: "write a parser", completion_criteria: "parses", rubric: "tests pass" };

/** 出題前の Interview の root。 */
const interview: Arrange = async () => {
  const root = await api(t.baseUrl, "POST", "/api/tasks", { type: "interview", title: "interview", hypothesis: "h", tier: "frontier", interview_targets: [opus46] });
  await t.clock.advance(HOUR);
  return { id: root.json.id };
};

/** 出題し、受験者 C が完了して統合復帰した root。引数は C の採点。 */
const answered: Arrange = async () => {
  const { id: root } = await interview();
  const [c] = (await poseThroughAudit(t, root, POSE)) as [string];
  await t.clock.advance(HOUR);
  await callAsTask(t, c, "complete_task", { handoff: FULL_HANDOFF });
  await t.clock.advance(HOUR);
  return { id: root, args: { scores: [{ child_id: c, verdict: "accepted" }], handoff: { outcome: "findings" } } };
};

/** 出題した root の、拾われた監査 review。 */
const audit: Arrange = async () => {
  const { id: root } = await interview();
  const posed = await callAsTask(t, root, "pose_probe", POSE);
  const { audit_id } = JSON.parse(posed.content[0].text);
  await runNow(t, audit_id);
  return { id: audit_id };
};

/** 完了した root work の、拾われた統合レビュー。 */
const integrationReview: Arrange = async () => {
  const { id: work } = await working();
  await callAsTask(t, work, "complete_task", { handoff: FULL_HANDOFF });
  const review = (await tasks()).find((task) => task.parent_id === work && task.type === "review");
  await runNow(t, review.id);
  return { id: review.id };
};

/** 主題の初回の meta-review を起こし、拾われたもの。 */
const metaReview =
  (subject: "memory" | "routing"): Arrange =>
  async () => {
    if (subject === "routing") await routingMaterialViaWebui(t);
    else {
      const author = { activity: "worker_verb" as const, name: "deckhand" };
      recordKnowledge(t.db, t.declarations, { scope: null, path: "build", title: "Node 22", text: "Tests need Node 22.", source: { commit: "0a46a46" }, author }, "worker", t.clock.now());
    }
    await startFirstMetaReviewViaWebui(t, subject);
    await t.clock.advance(HOUR);
    return { id: (await tasks()).find((task) => task.meta_review_subject === subject).id };
  };

/** 走っている T の判断の行への異議で立った、拾われた auditor RCA。 */
const rca: Arrange = async () => {
  const { id: work } = await working();
  const review = auditorRcaOn(t.db, getTask(t.db, work)!, t.clock.now());
  await runNow(t, review.id);
  return { id: review.id };
};

const ESCALATE = { context: "c", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] };

it.each<[string, Arrange, Record<string, unknown>]>([
  ["complete_task", working, { handoff: FULL_HANDOFF }],
  ["pose_probe", interview, POSE],
  ["complete_audit", audit, { verdict: "accepted", findings: "f" }],
  ["complete_integration_review", integrationReview, NOTHING_TO_REPAIR],
  ["complete_memory_review", metaReview("memory"), { judgments: [] }],
  ["complete_routing_review", metaReview("routing"), { judgments: [] }],
  ["complete_rca", rca, { findings: [] }],
  ["complete_interview", answered, {}],
])("%s は、子 agent が起こしたコマンドが容器で走っている間は拒まれ、拒否文はコマンドと起点と escalate を名指し、何も書かない", async (verb, arrange, args) => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const arranged = await arrange();
  spawnedAs(arranged.id, "codex");
  t.containers.scriptProcesses(CHILD_SLEEP);
  const before = await eventsOf(arranged.id);

  const res = await callThroughWait(arranged.id, verb, { ...arranged.args, ...args });

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("- sleep 71 (started by a subagent)");
  expect(res.content[0].text).toContain(`then call ${verb} again`);
  expect(res.content[0].text).toContain("escalate");
  expect(await eventsOf(arranged.id)).toEqual(before);
  expect(await statusOf(arranged.id)).toBe("in_progress");
});

it.each<[string, Arrange, Record<string, unknown>]>([
  ["escalate", working, ESCALATE],
  ["decompose", working, { reason: "split T", children: [spec("X")] }],
  ["declare_premise_breach", decomposedChild, { reason: "module M is broken" }],
  ["continue_decomposition", breached, { line: "M is fine" }],
  ["redecompose", breached, { reason: "replan", children: [spec("X")] }],
  ["report_broken_probe", async () => ({ id: (await answered()).id }), { reason: "the probe was broken", recommendation: "retry" }],
])("成果を主張しない %s は、コマンドが容器で走っていても通る", async (verb, arrange, args) => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const arranged = await arrange();
  spawnedAs(arranged.id, "codex");
  t.containers.scriptProcesses(CHILD_SLEEP);

  const res = await callAsTask(t, arranged.id, verb, { ...arranged.args, ...args });

  expect(res.isError ?? false).toBe(false);
});

it("短い待ちの間にコマンドが終われば complete_task は通る", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working();
  spawnedAs(id, "codex");
  const reads = t.containers.processReads;
  t.containers.scriptProcesses(() => (t.containers.processReads === reads + 1 ? CHILD_SLEEP : [CODEX_ROOT]));

  const res = await callThroughWait(id, "complete_task", { handoff: FULL_HANDOFF });

  expect(res.isError ?? false).toBe(false);
  expect(await statusOf(id)).toBe("done");
});

it("短い待ちの間に起きたコマンドも判定に入り、拒否文はコマンドを1行ずつ、親が起こしたものと子が起こしたものを分けて名指す", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working();
  spawnedAs(id, "codex");
  const reads = t.containers.processReads;
  const both = [...CHILD_SLEEP, ...codexCommand(110, ["sleep", "72"], SESSION)];
  t.containers.scriptProcesses(() => (t.containers.processReads === reads + 1 ? CHILD_SLEEP : both));

  const res = await callThroughWait(id, "complete_task", { handoff: FULL_HANDOFF });

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("- sleep 71 (started by a subagent)\n- sleep 72 (started by you)");
});

it("Claude の session の拒否文は、起こしたのが親か子かを盤面が分からないと言う", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working();
  spawnedAs(id, "claude-code");
  // コマンドが走っている最中の Claude の形(tests/work-processes.test.ts と同じく、#4118 の実測コメントの木から組み直したもの)
  t.containers.scriptProcesses([
    row(200, 1, ["claude", "-p"]),
    row(202, 200, ["/bin/sh", "-c", "srt wrapper"]),
    row(204, 202, ["bwrap", "--new-session"]),
    row(205, 204, ["bwrap", "--new-session"]),
    row(206, 205, ["bash", "-c", "srt init"]),
    row(213, 206, ["bash", "-c", "npm test"]),
    row(214, 213, ["npm", "test"]),
  ]);

  const res = await callThroughWait(id, "complete_task", { handoff: FULL_HANDOFF });

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("- npm test (the board cannot tell whether you or a subagent started it)");
});

it("短い待ちの間も、盤面は他の HTTP と MCP の要求に答える", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working();
  spawnedAs(id, "codex");
  t.containers.scriptProcesses(CHILD_SLEEP);
  const reads = t.containers.processReads;
  const pending = callAsTask(t, id, "complete_task", { handoff: FULL_HANDOFF });
  await afterFirstRead(reads);

  expect(await statusOf(id)).toBe("in_progress");
  expect((await callAsTask(t, id, "get_current_task", {})).isError ?? false).toBe(false);

  await t.clock.advance(WORK_PROCESS_SETTLE_MS);
  expect((await pending).isError).toBe(true);
});

it("短い待ちの間に escalate が着地したら、待っていた complete_task は session の終わりを返し何も記録しない", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working();
  spawnedAs(id, "codex");
  t.containers.hold(id);
  t.containers.scriptProcesses(CHILD_SLEEP);
  const reads = t.containers.processReads;
  const client = await mcpClient(t.mcpBaseUrl, id);
  const pending = client.callTool({ name: "complete_task", arguments: { handoff: FULL_HANDOFF } });
  await afterFirstRead(reads);
  expect((await callAsTask(t, id, "escalate", ESCALATE)).isError ?? false).toBe(false);

  await t.clock.advance(WORK_PROCESS_SETTLE_MS);
  const res: any = await pending;
  await client.close();

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("this session is over");
  expect(await statusOf(id)).toBe("blocked");
});

it("session の容器が無ければ、成果を記録する verb は確かめられないので拒まれ escalate を名指す(fail-closed)", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("running-work") });
  const { id } = await working();
  t.containers.fireEmpty(String(sessionId(t.db, id)));

  const res = await callAsTask(t, id, "complete_task", { handoff: FULL_HANDOFF });

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("no container for this session");
  expect(res.content[0].text).toContain("escalate");
  expect(await statusOf(id)).toBe("in_progress");
});

it("容器の一覧が読めなければ worker に直せないので、failure question を登録して session を回収する(ADR 0424 決定2)", async () => {
  const ws = await makeWorkspace("running-work");
  t = await bootTidepool({ workspace: ws });
  const { id } = await working();
  const session = String(sessionId(t.db, id));
  t.containers.hold(id);
  t.containers.scriptProcesses(() => {
    throw new Error("cgroup.procs is unreadable");
  });

  const res = await callAsTask(t, id, "complete_task", { handoff: FULL_HANDOFF });

  await expectCompletionReclaimed(t, id, session, res, "cgroup.procs is unreadable", ws.name);
});

it("作業の process が見えても session の Harness の記録が無ければ、判定できないので worker に直せない失敗として回収する(ADR 0424 決定2)", async () => {
  const ws = await makeWorkspace("running-work");
  t = await bootTidepool({ workspace: ws });
  const { id } = await working();
  const session = String(sessionId(t.db, id));
  t.containers.hold(id);
  t.containers.scriptProcesses(CHILD_SLEEP);

  const res = await callAsTask(t, id, "complete_task", { handoff: FULL_HANDOFF });

  await expectCompletionReclaimed(t, id, session, res, "no worker_spawned record", ws.name);
});
