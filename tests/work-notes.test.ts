import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { boardVerbsOf } from "../src/task-verbs.js";
import { evidenceHistoryRows, isRca, logDecision, writeNote } from "../src/tasks.js";
import { boardReaders } from "./board-term-check.js";
import { api, bootTidepool, callAsTask, GIT_FIXTURE_TEST_TIMEOUT, HOUR, mcpClient, memoryEntries, RESPONSE_BUDGET_BYTES, readFollowingNext, registerWork, runNow, type Tidepool, WORK_COMPLETION } from "./harness.js";

// メモ(ADR 0551 決定1): history では、書いた task の session に届き、別の task の worker には届かない(決定5)。subagent の呼び出しを止める hook は盤面の verb 全部を選ぶ(sandbox-settings / codex-worker のテスト)

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const MIN = 60_000;

let t: Tidepool;
afterEach(() => t?.stop());

const payload = (result: any) => JSON.parse(result.content[0].text);
const note = async (taskId: string, body: string): Promise<number> => payload(await callAsTask(t, taskId, "note", { body })).event_id;

it("note は本文だけを受けて event の id を返し、session は続く。空の本文は拒み、メモは会話の行にならない", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "chart the shoals");
  await t.clock.advance(HOUR);

  const written = payload(await callAsTask(t, task.id, "note", { body: "The chart does not say which datum it uses." }));
  expect(written).toEqual({ event_id: expect.any(Number) });
  expect((await callAsTask(t, task.id, "note", { body: " \n" })).isError).toBe(true);
  expect(payload(await callAsTask(t, task.id, "get_current_task", {})).history).toEqual([
    { id: written.event_id, note: "The chart does not say which datum it uses." },
  ]);
  expect((await api(t.baseUrl, "GET", "/api/conversations")).json.conversations).toEqual([]);
});

it("中断・質問・分解の後に同じ task を引き継いだ session は、前の全部の session のメモを時刻順に受け取り、応答予算を超えた分は next で読む。親の task の worker には子のメモが、子の task の worker には親のメモが届かない", async () => {
  t = await bootTidepool({ watchdog: { timeLimits: {}, grace: MIN } });
  const task = await registerWork(t, "survey the harbor");
  await t.clock.advance(HOUR);
  const written: Array<{ id: number; note: string }> = [];
  const writeLongNotes = async (session: string) => {
    for (const n of [1, 2]) {
      const body = `${session} ${n}: ${"x".repeat(12_000)}`;
      written.push({ id: await note(task.id, body), note: body });
    }
  };
  const answerOpenQuestion = async (answer: string) => {
    const question = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((row: any) => row.type === "question" && row.status === "todo");
    expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: [answer] })).status).toBe(200);
  };

  await writeLongNotes("stopped");
  await api(t.baseUrl, "POST", `/api/tasks/${task.id}/stop`, { reason: "wrong pier" });
  await answerOpenQuestion("retry");
  await t.clock.advance(MIN);
  await writeLongNotes("asked");
  await callAsTask(t, task.id, "escalate", { context: "c", questions: [{ title: "which datum?", options: ["low", "mean"], recommendation: "low" }] });
  await answerOpenQuestion("low");
  await runNow(t, task.id);
  await writeLongNotes("split");
  const split = payload(await callAsTask(t, task.id, "decompose", { reason: "two basins", children: [{ title: "north basin", purpose: "p", completion_criteria: "c" }] }));
  const [child] = split.child_ids;

  await runNow(t, child);
  await note(child, "The north basin has no soundings.");
  const childReads = await callAsTask(t, child, "get_current_task", {});
  expect(payload(childReads).parent.id).toBe(task.id);
  expect(childReads.content[0].text).not.toContain("xxxx");
  await callAsTask(t, child, "complete_task", WORK_COMPLETION);

  await runNow(t, task.id);
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const responses = await readFollowingNext(client, "get_current_task");
    expect(responses.length).toBeGreaterThan(1);
    for (const { bytes } of responses) expect(bytes).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES);
    expect(responses.flatMap(({ payload }) => payload.history).filter((row: any) => "note" in row)).toEqual(written);
  } finally {
    await client.close();
  }
});

it("note を伏せないのは実装(解き手と受験者を含む)と、RCA・meta-review・出題の監査でないレビューだけ(ADR 0551 決定9)", () => {
  const db = openDb(":memory:");
  const holders = boardReaders(db, new Date("2026-12-30T00:00:00.000Z")).filter(([, task]) => boardVerbsOf(db, task.id).has("note"));
  expect(holders.map(([reader]) => reader)).toEqual(["work", "conflict resolver", "integration review", "examinee", "review child", "independent audit"]);
});

it("tools/list は boardVerbsOf が伏せない読み手にだけ note を出し、伏せた読み手のほかの verb の説明は note に触れない(ADR 0438 決定1)", async () => {
  t = await bootTidepool();
  for (const [reader, task] of boardReaders(t.db, t.clock.now())) {
    const client = await mcpClient(t.mcpBaseUrl, task.id);
    const { tools } = await client.listTools();
    await client.close();
    // RCA は書かないが、材料の session のメモを読む(ADR 0551 決定5)。停止の RCA は、行動列の中のメモの位置も読む
    const readsNotes = !isRca(t.db, task.id) ? [] : reader === "stop rca" ? ["get_current_task", "complete_rca"] : ["get_current_task"];
    const holds = boardVerbsOf(t.db, task.id).has("note");
    expect([reader, tools.some(({ name }) => name === "note")]).toEqual([reader, holds]);
    if (!holds) expect([reader, tools.filter(({ description }) => /\bnotes?\b/.test(description ?? "")).map(({ name }) => name)]).toEqual([reader, readsNotes]);
  }
});

it("record_knowledge はメモの id を出所に取り、自身の task のメモは推論、別の task のメモは記録になる —— 今の event の id と同じ規則", async () => {
  t = await bootTidepool();
  const other = await registerWork(t, "sound the channel", "charts");
  await t.clock.advance(HOUR);
  const others = await note(other.id, "The channel is dredged every spring.");
  await callAsTask(t, other.id, "complete_task", WORK_COMPLETION);
  const task = await registerWork(t, "chart the shoals", "charts");
  await runNow(t, task.id);
  const own = await note(task.id, "The chart uses the low-water datum.");

  const sourced: unknown[] = [];
  for (const event_id of [own, others]) {
    const { entry_id } = payload(await callAsTask(t, task.id, "record_knowledge", { path: "charts", title: `From ${event_id}`, text: "x", source: { event_id } }));
    const { source, source_kind } = (await memoryEntries(t, "?state=candidate")).find(({ id }) => id === entry_id);
    sourced.push({ source, source_kind });
  }
  expect(sourced).toEqual([
    { source: { kind: "event", ref: own }, source_kind: "inference" },
    { source: { kind: "event", ref: others }, source_kind: "record" },
  ]);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const { tools } = await client.listTools();
  await client.close();
  expect(tools.find(({ name }) => name === "record_knowledge")!.description).toContain("such as one note returned");
});

it("根拠の task の history を読む Interview の root には、その task のメモが届かない", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-12-30T00:00:00.000Z");
  const readers = new Map(boardReaders(db, at));
  const evidence = readers.get("work")!;
  writeNote(db, evidence, "The chart does not say which datum it uses.", "deckhand", at, "worker");
  logDecision(db, evidence, "use the low-water datum", "deckhand", at, "worker");

  expect(evidenceHistoryRows(db, readers.get("interview root")!.id, evidence.id).map(({ entry }) => entry)).toEqual([
    { id: expect.any(Number), decision: "use the low-water datum" },
  ]);
});
