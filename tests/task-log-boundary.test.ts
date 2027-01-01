import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TASK_LOG_VERBS } from "../src/task-log.js";
import { boardReaders } from "./board-term-check.js";
import {
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  commitWork,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  makeWorkspace,
  questions,
  RESPONSE_BUDGET_BYTES,
  rawMcpClient,
  registerWork,
  runNow,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

// session を終える verb の2回の呼び出し(ADR 0551 決定3): 1回目が返すもの、2回目が拒むときと終わらせるとき。検査の1つ1つは tests/task-log.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

const payload = (result: any) => JSON.parse(result.content[0].text);
const taskOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json;
const eventsOf = async (id: string): Promise<Array<{ kind: string }>> => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json;
const note = async (taskId: string, body: string): Promise<number> => payload(await callAsTask(t, taskId, "note", { body })).event_id;
/** 2回目を演じない client で1回だけ呼ぶ。 */
async function callOnce(taskId: string, args: Record<string, unknown> = {}, name = "complete_task"): Promise<any> {
  const client = await rawMcpClient(t.mcpBaseUrl, taskId);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

it("1回目は、引数が付いていても記録せず、メモを時刻順に、答える項目と次にすることと一緒に返して session を続ける。2回目が終わらせる", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "chart the shoals", "charts");
  await t.clock.advance(HOUR);
  const notes = [{ id: await note(task.id, "Which datum?"), note: "Which datum?" }, { id: await note(task.id, "The low-water datum."), note: "The low-water datum." }];
  const { event_id: written } = payload(await callAsTask(t, task.id, "record_knowledge", { path: "charts", title: "Datum", text: "Low water.", source: { event_id: notes[1]!.id } }));

  const first = payload(await callOnce(task.id, { completion_report: "done", facts: "not even a list" }));
  expect(first).toMatchObject({ session_ended: false, notes, next_step: expect.stringMatching(/^This was the first call: nothing is recorded, any arguments you passed were not used, and the session goes on\./) });
  expect(first.items_to_answer.map(({ item }: any) => item)).toEqual(["verification", "dead_ends", "assumptions", "constraints", "choices", "known_issues", "left_out"]);
  // 記録が既に示す行為(記憶の書き込み)が答えた項目には印が付く
  expect(first.items_to_answer.filter((item: object) => "answered_by_memory_writes" in item)).toEqual([expect.objectContaining({ item: "constraints", answered_by_memory_writes: [written] })]);
  expect((await taskOf(task.id)).status).toBe("in_progress");
  expect((await eventsOf(task.id)).map(({ kind }) => kind)).not.toContain("completion_reported");

  const done = payload(await callOnce(task.id, WORK_COMPLETION));
  expect(done).toMatchObject({ id: task.id, status: "done", session_over: expect.any(String) });
  expect(await eventsOf(task.id)).toContainEqual(expect.objectContaining({ payload: { kind: "completion_reported", ...WORK_COMPLETION } }));
});

it("応答予算を超えるメモは next で読み終えられ、next の呼び出しは2回目に数えず何も記録しない", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "survey the harbor");
  await t.clock.advance(HOUR);
  const bodies = [1, 2, 3, 4].map((n) => `${n}: ${"x".repeat(12_000)}`);
  for (const body of bodies) await note(task.id, body);

  const read: string[] = [];
  let events: number | undefined;
  for (let next: string | undefined, calls = 0; calls === 0 || next !== undefined; calls++) {
    const result = await callOnce(task.id, next === undefined ? {} : { next });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES);
    const page = payload(result);
    expect(page.session_over).toBeUndefined();
    expect("items_to_answer" in page).toBe(calls === 0);
    read.push(...page.notes.map(({ note }: any) => note));
    next = page.next;
    events ??= (await eventsOf(task.id)).length;
  }
  expect(read).toEqual(bodies);
  expect(await eventsOf(task.id)).toHaveLength(events!);

  expect((await callOnce(task.id, { next: "x", ...WORK_COMPLETION })).content[0].text).toContain("pass next alone");
  expect(payload(await callOnce(task.id, WORK_COMPLETION)).status).toBe("done");
});

it("検査に落ちた2回目は、形の違反も名指しの違反も一度に返して何も記録せず、session は続いて次の呼び出しで終われる", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "chart the shoals");
  await t.clock.advance(HOUR);
  await callOnce(task.id);
  const before = (await eventsOf(task.id)).length;

  const refused = await callOnce(task.id, { ...WORK_COMPLETION, decisions: [{ decision: "x".repeat(201), based_on: ["f1"] }] });
  expect(refused.isError).toBe(true);
  for (const field of ["decisions[0].decision", "decisions[0].why", "decisions[0].based_on"]) expect(refused.content[0].text).toContain(`\n- ${field}: `);
  expect(await eventsOf(task.id)).toHaveLength(before);
  expect((await taskOf(task.id)).status).toBe("in_progress");
  expect(payload(await callOnce(task.id, WORK_COMPLETION)).status).toBe("done");
});

it("完了の門は2回目に掛かり、拒まれた呼び出しの記録は残らない", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("gate-on-the-second-call") });
  const task = await registerWork(t, "chart the shoals");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  commitWork(checkout, "chart.txt", "shoals\n");
  writeFileSync(join(checkout, "chart.txt"), "shoals and reefs\n");

  expect((await callOnce(task.id)).isError).not.toBe(true);
  const recorded = async () => (await eventsOf(task.id)).map(({ kind }) => kind).filter((kind) => ["fact_recorded", "completion_reported", "task_completed"].includes(kind));
  const log = { ...WORK_COMPLETION, facts: [{ fact: "the shoals moved" }] };
  const refused = await callOnce(task.id, log);
  expect([refused.isError, refused.content[0].text]).toEqual([true, expect.stringContaining("uncommitted changes")]);
  expect(await recorded()).toEqual([]);

  commitWork(checkout, "chart.txt", "shoals and reefs\n");
  expect(payload(await callOnce(task.id, log)).status).toBe("done");
  expect(await recorded()).toEqual(["fact_recorded", "completion_reported", "task_completed"]);
});

it("1回目の後に盤面が終われば、失敗の質問がそのことを言い、次の session は1回目からやり直す", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "chart the shoals");
  await t.clock.advance(HOUR);
  await note(task.id, "Which datum?");
  await callOnce(task.id);

  await t.stopServer();
  t = await bootTidepool({ dir: t.dir });
  const [question] = (await questions(t)).filter((q: any) => q.parent_id === task.id && q.status === "todo");
  expect(question.purpose).toContain("The session had made the first call of complete_task");
  await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["retry"] });
  await runNow(t, task.id);
  expect(payload(await callOnce(task.id, WORK_COMPLETION))).toMatchObject({ session_ended: false, notes: [] });
});

const QUESTION = { context: "c", questions: [{ title: "which datum?", options: ["low", "mean"], recommendation: "low" }] };

it("どの verb から始めても1回目は session に1回だけで、2回目は違う verb でも、記録を残して終わる", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "survey the harbor");
  await t.clock.advance(HOUR);
  const open = await note(task.id, "One basin or two?");

  const first = payload(await callOnce(task.id, QUESTION, "escalate"));
  expect(first).toMatchObject({ session_ended: false, notes: [{ id: open, note: "One basin or two?" }] });
  expect(first.next_step).toContain("Then call escalate again, or another verb that ends the session, with the task log.");
  expect(await questions(t)).toEqual([]);

  const log = { facts: [{ fact: "a bar splits the harbor", notes: [open] }], findings: [{ finding: "the pier leaks", handling: "tracked", where: "docs/pier.md" }] };
  const children = [{ title: "north basin", purpose: "p", completion_criteria: "c" }];
  const split = payload(await callOnce(task.id, { reason: "the basins share nothing", children, ...log }, "decompose"));
  expect(split).toMatchObject({ child_ids: [expect.any(String)], parent_status: "blocked", session_over: expect.any(String) });
  const records = ["fact_recorded", "finding_recorded", "decision_logged"];
  expect((await eventsOf(task.id)).map(({ kind }) => kind).filter((kind) => records.includes(kind))).toEqual(records);
});

it("完了のほかの verb の2回目も、検査の拒否でも verb 自身の拒否でも記録を残さず、session は続く", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "survey the harbor");
  await t.clock.advance(HOUR);
  await callOnce(task.id, {}, "decompose");
  const before = (await eventsOf(task.id)).length;

  const facts = [{ fact: "the chart names no datum" }];
  const refused = await callOnce(task.id, { reason: "the basins share nothing", facts }, "decompose");
  expect([refused.isError, refused.content[0].text]).toEqual([true, expect.stringContaining("\n- children: ")]);
  expect((await callOnce(task.id, { context: "c", questions: [], facts }, "escalate")).isError).toBe(true);
  expect(await eventsOf(task.id)).toHaveLength(before);
  expect((await taskOf(task.id)).status).toBe("in_progress");
  expect(payload(await callOnce(task.id, { ...QUESTION, facts }, "escalate"))).toMatchObject({ parent_status: "blocked" });
});

/** 作業記録を書く読み手: work と、統合レビュー・人間が親を名指したレビュー・独立監査(ADR 0551 決定9)。ほかの review の type(RCA・meta-review・出題の監査)は
 *  今の verb のまま。 */
const writesTaskLog = (reader: string, type: string) => type === "work" || ["integration review", "review child", "independent audit"].includes(reader);

it("tools/list は作業記録を書く読み手にだけ、終える verb に作業記録の欄を出して log_decision を出さず、説明でも触れない(ADR 0438 決定1)", async () => {
  t = await bootTidepool();
  for (const [reader, task] of boardReaders(t.db, t.clock.now())) {
    const client = await rawMcpClient(t.mcpBaseUrl, task.id);
    const { tools } = await client.listTools();
    await client.close();
    const writes = writesTaskLog(reader, task.type);
    expect([reader, tools.some(({ name }) => name === "log_decision")]).toEqual([reader, !writes]);
    if (writes) expect([reader, tools.filter((tool) => JSON.stringify(tool).includes("log_decision")).map(({ name }) => name)]).toEqual([reader, []]);
    const verbs: readonly string[] = TASK_LOG_VERBS;
    for (const { name, inputSchema } of tools.filter(({ name }) => verbs.includes(name))) {
      expect([reader, name, "facts" in (inputSchema.properties ?? {})]).toEqual([reader, name, writes]);
    }
  }
});

it("tools/list は、作業記録を書く task の終える verb にどの欄も必須と言わず、2回目に要る欄を説明で言う。1回で終わる RCA などの verb の欄は必須のまま", async () => {
  t = await bootTidepool();
  const own: Record<string, string[]> = {
    decompose: ["reason", "children"],
    redecompose: ["reason", "children"],
    escalate: ["context", "questions"],
    declare_premise_breach: ["reason"],
    continue_decomposition: ["line"],
    hand_conflict_to_human: ["analysis"],
  };
  const listed = { twoCalls: new Set<string>(), oneCall: new Set<string>() };
  for (const [reader, task] of boardReaders(t.db, t.clock.now())) {
    if (task.type !== "work" && task.type !== "review") continue;
    const client = await rawMcpClient(t.mcpBaseUrl, task.id);
    const { tools } = await client.listTools();
    await client.close();
    const writes = writesTaskLog(reader, task.type);
    const required: Record<string, string[]> = task.type === "review" ? { ...own, decompose: ["repair"], redecompose: ["repair"] } : own;
    for (const { name, description, inputSchema } of tools.filter(({ name }) => name in own || (name === "complete_task" && writes))) {
      listed[writes ? "twoCalls" : "oneCall"].add(name);
      expect([reader, name, inputSchema.required ?? []]).toEqual([reader, name, writes ? [] : own[name]]);
      if (writes && name in own) expect(description).toContain(`The second call requires ${required[name]!.join(" and ")}. `);
    }
  }
  expect([...listed.twoCalls].sort()).toEqual([...TASK_LOG_VERBS].sort());
  // conflict の引き渡しは解き手(work)だけが持つ
  expect([...listed.oneCall].sort()).toEqual(Object.keys(own).filter((name) => name !== "hand_conflict_to_human").sort());
});
