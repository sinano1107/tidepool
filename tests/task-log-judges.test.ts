import { afterEach, expect, it } from "vitest";
import { appendEvent, listEvents } from "../src/events.js";
import { recordKnowledge } from "../src/memory.js";
import { ITEMS_TO_ANSWER } from "../src/task-log.js";
import { givenItems, listChildren } from "../src/tasks.js";
import { boardReaders } from "./board-term-check.js";
import { fixtureMemoryWrites } from "./declared.js";
import { FakeAttributionClient } from "./fakes.js";
import { bootTidepool, callAsTask, checkoutOf, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, handOver, makeWorkspace, mcpClient, object, RESPONSE_BUDGET_BYTES, readFollowingNext, registerWork, runNow, type Tidepool, WORK_COMPLETION, WORKER_SPAWNED } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

type Write = (payload: Parameters<typeof appendEvent>[1]["payload"], origin?: "worker" | "board") => number;

/** 走った session が1つある work: 前半で読んだ記憶とメモ、後半で読んだ記憶、`more` が足すメモ、終わりに書いた作業記録と完了。 */
async function loggedSession(attributionClient: FakeAttributionClient, more: (write: Write) => Array<{ id: number; note: string }> = () => []) {
  t = await bootTidepool({ attributionClient });
  const work = await registerWork(t, "parser");
  await t.clock.advance(HOUR);
  const at = t.clock.now();
  const write: Write = (payload, origin = "worker") =>
    appendEvent(t.db, { taskId: work.id, actorId: t.worker.id, origin, payload, at } as Parameters<typeof appendEvent>[1]);
  const remember = (title: string) =>
    recordKnowledge(t.db, fixtureMemoryWrites(t.declarations), { scope: null, path: "build", title, text: `${title}.`, source: { commit: "0a46a46" }, author: { activity: "worker_verb", name: "deckhand" } }, "worker", at).entry_id;
  const read = (id: number) => write({ kind: "memory_pulled", verb: "read_memory", input: { ids: [id] }, returned_ids: [id], watermark: 0 });
  const [early, late] = [remember("early"), remember("late")];
  write(WORKER_SPAWNED, "board");
  read(early);
  const note = write({ kind: "note_written", body: "Keep the old tokenizer? Kept: the tests rely on it." });
  read(late);
  const notes = [{ id: note, note: "Keep the old tokenizer? Kept: the tests rely on it." }, ...more(write)];
  // setup のみ: この task は修理でないので、渡された指摘とその答えを直に残す
  const given = write({ kind: "finding_recorded", finding: "Tabs are dropped.", handling: "repair", repair_instruction: "Keep them." });
  const answer = write({ kind: "finding_answered", answered: given, handling: "fixed", reason: "The reader keeps them.", notes: [note] });
  const task_log = {
    facts: [{ name: "f1", fact: "The tests import the tokenizer." }],
    decisions: [
      { decision: "Kept the old tokenizer.", why: "The tests rely on it.", based_on: ["f1"], notes: [note] },
      { decision: "Named the flag --dry.", why: "It is short." },
    ],
    findings: [{ finding: "The CLI drops the last line.", handling: "left" as const, reason: "Out of scope." }],
    completion: { conclusion: "The parser reads tags.", checked: [], not_done: [] },
  };
  const completed = await callAsTask(t, work.id, "complete_task", { ...task_log, nothing_to_report: ITEMS_TO_ANSWER.map(({ item }) => item) });
  if (completed.isError) throw new Error(completed.content[0].text);
  const id = (kind: string, nth = 0) => listEvents(t.db, work.id).filter((e) => e.kind === kind)[nth]!.id;
  const log = [
    { id: given, finding: "Tabs are dropped.", handling: "repair", repair_instruction: "Keep them." },
    { id: answer, answered_finding: { id: given, finding: "Tabs are dropped." }, handling: "fixed", reason: "The reader keeps them.", notes: [note] },
    { id: id("fact_recorded"), fact: "The tests import the tokenizer." },
    { id: id("decision_logged"), decision: "Kept the old tokenizer.", why: "The tests rely on it.", based_on: [id("fact_recorded")], notes: [note] },
    { id: id("decision_logged", 1), decision: "Named the flag --dry.", why: "It is short." },
    { id: id("finding_recorded", 1), finding: "The CLI drops the last line.", handling: "left", reason: "Out of scope." },
    { id: id("completion_reported"), conclusion: "The parser reads tags.", checked: [], not_done: [] },
  ];
  const [kept, named, finding, completion] = log.slice(3).map((row) => row.id);
  return { taskId: work.id as string, answer, early, late, notes, log, kept: kept!, named: named!, finding: finding!, completion: completion! };
}

/** 作業記録の配列の並びは event 順。判明が指される決定の前に来る順は displayOrder が決める(tests/task-log.test.ts)。 */
const byId = <T extends { id: number }>(rows: T[]) => [...rows].sort((a, b) => a.id - b.id);

it("the judge reads the objected decision, finding, answer to a finding or completion as its record, with the whole log and the notes, and only the memory read before the decision's latest note", async () => {
  const client = new FakeAttributionClient();
  const s = await loggedSession(client);
  for (const entry of [s.kept, s.named, s.finding, s.answer, s.completion]) {
    client.scriptJudgment(entry, { cause: "requirement_change", evidence: "asked for later" });
    await object(t, entry, "do it the other way");
  }
  await handOver(t);

  const input = (entry: number) => client.calls.find((c) => c.input.entry_id === entry)!.input;
  for (const entry of [s.kept, s.named, s.finding, s.answer, s.completion]) {
    expect(input(entry)).toMatchObject({ entry: s.log.find((row) => row.id === entry), task_log: byId(s.log), notes: s.notes, commits: null });
  }
  const read = (entry: number) => input(entry).memory_read.map((m) => m.id);
  for (const entry of [s.kept, s.answer]) expect(read(entry)).toEqual([s.early]);
  // メモを指さない決定と指摘は、session 全体(ADR 0551 帰結)
  for (const entry of [s.named, s.finding, s.completion]) expect(read(entry)).toEqual([s.early, s.late]);

  const [repair] = listChildren(t.db, s.taskId).filter((child) => child.type === "work");
  expect(repair!.purpose).toContain("> Decision: Kept the old tokenizer.\n> Why: The tests rely on it.\n- do it the other way");
  expect(repair!.purpose).toContain("> Finding (left): The CLI drops the last line.\n> Reason: Out of scope.\n- do it the other way");
  expect(repair!.purpose).toContain("> Answer (fixed) to the finding: Tabs are dropped.\n> Reason: The reader keeps them.\n- do it the other way");
  const questions = givenItems(t.db, repair!).map(({ question }) => question);
  expect(questions).toContainEqual(expect.stringContaining("(Answer (fixed) to the finding: Tabs are dropped.)"));
});

it("an RCA reads, in get_current_task, the log, the notes and the commits of each session its material comes from", async () => {
  const client = new FakeAttributionClient();
  const s = await loggedSession(client);
  client.scriptJudgment(s.finding, { cause: "capability", evidence: "it was in scope" });
  await object(t, s.finding, "fix it");
  await object(t, s.kept, "drop it");
  await handOver(t);
  const rca = listChildren(t.db, s.taskId).find((child) => child.title.startsWith("rca (auditor)"))!;
  await runNow(t, rca.id);

  const { material, material_sessions } = JSON.parse((await callAsTask(t, rca.id, "get_current_task", {})).content[0].text);
  expect(material).toEqual(byId([{ id: s.kept }, { id: s.finding }]).map(({ id }) => id));
  expect(material_sessions).toEqual([{ material, task_log: byId(s.log), notes: s.notes, commits: null }]);
});

it("an RCA reads every record and note of a session over the response budget by following next, and each response stays within the budget", async () => {
  const client = new FakeAttributionClient();
  const long = Array.from({ length: 400 }, (_, i) => `${i}: ${"x".repeat(150)}`);
  const s = await loggedSession(client, (write) => long.map((body) => ({ id: write({ kind: "note_written", body }), note: body })));
  client.scriptJudgment(s.finding, { cause: "capability", evidence: "it was in scope" });
  await object(t, s.finding, "fix it");
  await handOver(t);
  const rca = listChildren(t.db, s.taskId).find((child) => child.title.startsWith("rca (auditor)"))!;
  await runNow(t, rca.id);

  const worker = await mcpClient(t.mcpBaseUrl, rca.id);
  const responses = await readFollowingNext(worker, "get_current_task");
  await worker.close();
  expect(responses.length).toBeGreaterThan(1);
  for (const { bytes } of responses) expect(bytes).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES);
  expect(responses.flatMap(({ payload }) => payload.history)).toHaveLength(0);
  const sessions = responses.flatMap(({ payload }) => payload.material_sessions ?? []);
  expect(sessions.every(({ material }) => material[0] === s.finding)).toBe(true);
  expect(sessions.flatMap(({ task_log }) => task_log ?? [])).toEqual(byId(s.log));
  expect(sessions.flatMap(({ notes }) => notes ?? [])).toEqual(s.notes);
  expect(sessions.flatMap((session) => ("commits" in session ? [session.commits] : []))).toEqual([null]);
});

it("the readers of actions and of the memory read before a decision are told what they get when the board does not know when it was decided", async () => {
  t = await bootTidepool();
  const readers = new Map(boardReaders(t.db, t.clock.now()));
  const description = async (reader: string, verb: string) => {
    const client = await mcpClient(t.mcpBaseUrl, readers.get(reader)!.id);
    const { tools } = await client.listTools();
    await client.close();
    return tools.find(({ name }) => name === verb)!.description!;
  };
  const completeRca = await description("stop rca", "complete_rca");
  expect(completeRca).toContain("decisions and notes place, among those calls, the decisions, findings and answers to findings of task_log and the notes in material_sessions, each by its id there");
  expect(completeRca).toContain("when it names no note of its session, after the last call, which does not mean that it was decided at the end; a null position means that the board could not place it");
  expect(await description("memory meta-review", "list_precedents")).toContain("the two lists hold what the whole session read and saw, also after it was decided");
  expect(await description("stop rca", "get_current_task")).toContain("A session whose rows continue into the next response repeats its material there");
});

it("the judge gets the subjects of the commits that the board carried from the session's checkout", { timeout: GIT_FIXTURE_TEST_TIMEOUT }, async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient, workspace: await makeWorkspace("reef") });
  const work = await registerWork(t, "parser");
  await runNow(t, work.id);
  appendEvent(t.db, { taskId: work.id, actorId: t.worker.id, origin: "board", payload: WORKER_SPAWNED, at: t.clock.now() });
  commitWork(checkoutOf(t.db, work.id), "parser.txt", "parser\n");
  const [subject] = git(checkoutOf(t.db, work.id), "log", "-1", "--format=%s").split("\n");
  expect((await callAsTask(t, work.id, "complete_task", WORK_COMPLETION)).isError).toBeFalsy();
  await object(t, listEvents(t.db, work.id).find((e) => e.kind === "completion_reported")!.id, "do it the other way");
  await handOver(t);

  expect(attributionClient.calls.map(({ input }) => input.commits)).toEqual([[subject]]);
});
