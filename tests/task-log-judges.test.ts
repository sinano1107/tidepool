import { afterEach, expect, it } from "vitest";
import { appendEvent, listEvents } from "../src/events.js";
import { recordKnowledge } from "../src/memory.js";
import { ITEMS_TO_ANSWER } from "../src/task-log.js";
import { listChildren } from "../src/tasks.js";
import { fixtureMemoryWrites } from "./declared.js";
import { FakeAttributionClient } from "./fakes.js";
import { api, bootTidepool, callAsTask, checkoutOf, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, object, registerWork, runNow, type Tidepool, WORK_COMPLETION, WORKER_SPAWNED } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

/** 走った session が1つある work: 前半で読んだ記憶とメモ、後半で読んだ記憶、終わりに書いた作業記録と完了。 */
async function loggedSession(attributionClient: FakeAttributionClient) {
  t = await bootTidepool({ attributionClient });
  const work = await registerWork(t, "parser");
  await t.clock.advance(HOUR);
  const at = t.clock.now();
  const write = (payload: Parameters<typeof appendEvent>[1]["payload"], origin: "worker" | "board" = "worker") =>
    appendEvent(t.db, { taskId: work.id, actorId: t.worker.id, origin, payload, at } as Parameters<typeof appendEvent>[1]);
  const remember = (title: string) =>
    recordKnowledge(t.db, fixtureMemoryWrites(t.declarations), { scope: null, path: "build", title, text: `${title}.`, source: { commit: "0a46a46" }, author: { activity: "worker_verb", name: "deckhand" } }, "worker", at).entry_id;
  const read = (id: number) => write({ kind: "memory_pulled", verb: "read_memory", input: { ids: [id] }, returned_ids: [id], watermark: 0 });
  const [early, late] = [remember("early"), remember("late")];
  write(WORKER_SPAWNED, "board");
  read(early);
  const note = write({ kind: "note_written", body: "Keep the old tokenizer? Kept: the tests rely on it." });
  read(late);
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
  await api(t.baseUrl, "POST", "/api/triage/start");
  const id = (kind: string, nth = 0) => listEvents(t.db, work.id).filter((e) => e.kind === kind)[nth]!.id;
  const log = [
    { id: id("fact_recorded"), fact: "The tests import the tokenizer." },
    { id: id("decision_logged"), decision: "Kept the old tokenizer.", why: "The tests rely on it.", based_on: [id("fact_recorded")], notes: [note] },
    { id: id("decision_logged", 1), decision: "Named the flag --dry.", why: "It is short." },
    { id: id("finding_recorded"), finding: "The CLI drops the last line.", handling: "left", reason: "Out of scope." },
    { id: id("completion_reported"), conclusion: "The parser reads tags.", checked: [], not_done: [] },
  ];
  const [, kept, named, finding, completion] = log.map((row) => row.id);
  return { taskId: work.id as string, early, late, note, log, kept: kept!, named: named!, finding: finding!, completion: completion! };
}

/** 作業記録の配列の並びは event 順。判明が指される決定の前に来る順は displayOrder が決める(tests/task-log.test.ts)。 */
const byId = <T extends { id: number }>(rows: T[]) => [...rows].sort((a, b) => a.id - b.id);

it("the judge reads the objected decision, finding or completion as its record, with the whole log and the notes, and only the memory read before the decision's latest note", async () => {
  const client = new FakeAttributionClient();
  const s = await loggedSession(client);
  for (const entry of [s.kept, s.named, s.finding, s.completion]) {
    client.scriptJudgment(entry, { cause: "requirement_change", evidence: "asked for later" });
    await object(t, entry, "do it the other way");
  }
  await api(t.baseUrl, "POST", "/api/triage/close");

  const input = (entry: number) => client.calls.find((c) => c.input.entry_id === entry)!.input;
  for (const entry of [s.kept, s.named, s.finding, s.completion]) {
    expect(input(entry)).toMatchObject({ entry: s.log.find((row) => row.id === entry), task_log: byId(s.log), notes: [{ id: s.note, note: "Keep the old tokenizer? Kept: the tests rely on it." }], commits: null });
  }
  const read = (entry: number) => input(entry).memory_read.map((m) => m.id);
  expect(read(s.kept)).toEqual([s.early]);
  // メモを指さない決定と指摘は、session 全体(ADR 0551 帰結)
  for (const entry of [s.named, s.finding, s.completion]) expect(read(entry)).toEqual([s.early, s.late]);

  const [repair] = listChildren(t.db, s.taskId).filter((child) => child.type === "work");
  expect(repair!.purpose).toContain("> Decision: Kept the old tokenizer.\n> Why: The tests rely on it.\n- do it the other way");
  expect(repair!.purpose).toContain("> Finding (left): The CLI drops the last line.\n> Reason: Out of scope.\n- do it the other way");
});

it("an RCA reads, in get_current_task, the log, the notes and the commits of each session its material comes from", async () => {
  const client = new FakeAttributionClient();
  const s = await loggedSession(client);
  client.scriptJudgment(s.finding, { cause: "capability", evidence: "it was in scope" });
  await object(t, s.finding, "fix it");
  await object(t, s.kept, "drop it");
  await api(t.baseUrl, "POST", "/api/triage/close");
  const rca = listChildren(t.db, s.taskId).find((child) => child.title.startsWith("rca (auditor)"))!;
  await runNow(t, rca.id);

  const { material, material_sessions } = JSON.parse((await callAsTask(t, rca.id, "get_current_task", {})).content[0].text);
  expect(material).toEqual(byId([{ id: s.kept }, { id: s.finding }]).map(({ id }) => id));
  expect(material_sessions).toEqual([{ material, task_log: byId(s.log), notes: [{ id: s.note, note: "Keep the old tokenizer? Kept: the tests rely on it." }], commits: null }]);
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
  await api(t.baseUrl, "POST", "/api/triage/start");
  await object(t, listEvents(t.db, work.id).find((e) => e.kind === "completion_reported")!.id, "do it the other way");
  await api(t.baseUrl, "POST", "/api/triage/close");

  expect(attributionClient.calls.map(({ input }) => input.commits)).toEqual([[subject]]);
});
