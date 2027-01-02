import { afterEach, expect, it, vi } from "vitest";
import { appendEvent, type TaskScopedPayload } from "../src/events.js";
import { boardReaders } from "./board-term-check.js";
import { api, bootTidepool, callAsTask, endLandingByWorkspaceDeletion, GIT_FIXTURE_TEST_TIMEOUT, makeWorkspace, questions, REVIEW_COMPLETION, rawMcpClient, registerWork, runNow, type Tidepool, WORK_COMPLETION } from "./harness.js";
import { integrationReview } from "./releasing-verb-arrangements.js";

// レビューの session を終える verb の2回の呼び出し(ADR 0551 決定3・6・11): 1回目が返すもの、修理の task が立つこと、面。検査の1つ1つ・修理の task の本文・受理の値は
// tests/review-task-log.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

const payload = (result: any) => JSON.parse(result.content[0].text);
const taskOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json;
const recordsOf = async (id: string): Promise<any[]> => {
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json as any[];
  return events.filter(({ kind }) => ["fact_recorded", "finding_recorded", "finding_answered", "repair_filed", "completion_reported"].includes(kind));
};
/** 2回目を演じない client で1回だけ呼ぶ。 */
async function callOnce(taskId: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const client = await rawMcpClient(t.mcpBaseUrl, taskId);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

const TABS = { finding: "the parser drops tabs", handling: "repair", repair_instruction: "src/parse.ts: keep a tab inside a quoted field" };
const FLAG = { finding: "the docs name the old flag", handling: "tracked", where: "#12" };
const QUESTION = { context: "c", questions: [{ title: "keep tabs?", options: ["keep", "drop"], recommendation: "keep" }] };

it("レビューの1回目は「直すものがあるか」の1つだけを値つきで返す。質問で終わっても記録が残り、「はい」の完了は error になって何も残さず session は続く", async () => {
  t = await bootTidepool();
  const { id } = await integrationReview(t);

  const first = payload(await callOnce(id, "escalate", QUESTION));
  expect(first).toMatchObject({
    session_ended: false,
    items_to_answer: [{ item: "needs_repair", question: "Is there anything within this review's scope to repair?", values: ["yes", "no"] }],
    next_step: expect.stringContaining("Pass needs_repair as yes or no. If the answer is yes, end the session with decompose, not complete_task"),
  });
  expect(await questions(t)).toEqual([]);

  const refused = await callOnce(id, "complete_task", { ...REVIEW_COMPLETION, needs_repair: "yes" });
  expect(refused.isError).toBe(true);
  expect(await recordsOf(id)).toEqual([]);

  expect(payload(await callOnce(id, "escalate", { ...QUESTION, facts: [{ fact: "tabs reach the parser" }], findings: [TABS] }))).toMatchObject({ parent_status: "blocked", session_over: expect.any(String) });
  expect((await recordsOf(id)).map(({ kind }) => kind)).toEqual(["fact_recorded", "finding_recorded"]);
});

it("レビューの分解は直す指摘から修理の task を1つ立て、分解し直しは、1回目が名前つきで見せた破綻した修理の指摘を、文を書き直さずに新しい修理へ渡す(ADR 0557 決定2)", async () => {
  t = await bootTidepool();
  const { id } = await integrationReview(t);
  const file = async (verb: string, title: string, log: object) => {
    const refused = await callAsTask(t, id, verb, { repair: { title, review_flag: false }, ...log });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("review_flag");
    const result = await callAsTask(t, id, verb, { repair: { title }, shared_premise: "Lines refer to 0a46a46.", ...log });
    expect(result.isError, result.content[0].text).toBeFalsy();
    const { child_ids } = payload(result);
    expect(child_ids).toHaveLength(1);
    return taskOf(child_ids[0]);
  };

  const repair = await file("decompose", "fix the parser", { findings: [FLAG, TABS] });
  expect(repair).toMatchObject({ type: "work", parent_id: id, title: "fix the parser" });

  await runNow(t, repair.id);
  await callAsTask(t, repair.id, "declare_premise_breach", { reason: "the parser is generated" });
  await runNow(t, id);
  const client = await rawMcpClient(t.mcpBaseUrl, id);
  const { tools } = await client.listTools();
  await client.close();
  expect(tools.find(({ name }) => name === "complete_task")!.description).toContain("A finding to repair goes through redecompose, not here.");
  const first = payload(await callOnce(id, "redecompose"));
  expect(first).toMatchObject({
    items_to_answer: [],
    findings_given_to_the_repair: [{ item: expect.stringMatching(/^finding_\d+$/), id: expect.any(Number), finding: TABS.finding, repair_instruction: TABS.repair_instruction }],
    next_step: expect.stringContaining("redecompose can hand the findings in findings_given_to_the_repair on to the new repair task"),
  });
  const [{ item }] = first.findings_given_to_the_repair;
  const replacement = await file("redecompose", "fix the grammar", { finding_answers: [{ item, handling: "repair", reason: "nothing was repaired", repair_instruction: "grammar.pg: accept a tab" }] });
  expect(replacement).toMatchObject({ type: "work", parent_id: id, purpose: expect.stringContaining(TABS.finding) });
  expect((await taskOf(repair.id)).status).toBe("cancelled");
});

it("分解し直しの verb を持たない、破綻の判断待ちのレビューには、1回目が渡し直しを案内しない(ADR 0301 決定3)", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("reef") });
  const { id } = await integrationReview(t);
  const filed = await callAsTask(t, id, "decompose", { repair: { title: "fix the parser" }, findings: [TABS] });
  const [repairId] = payload(filed).child_ids;
  await runNow(t, repairId);
  await callAsTask(t, repairId, "declare_premise_breach", { reason: "the parser is generated" });
  await runNow(t, id);
  endLandingByWorkspaceDeletion(t.db, (await taskOf(id)).parent_id, "reef", t.clock.now());

  const first = payload(await callOnce(id, "continue_decomposition"));
  expect(first.findings_given_to_the_repair).toMatchObject([{ finding: TABS.finding }]);
  expect(first.next_step).not.toContain("redecompose");
});

it("別の task の指摘への答えに添えた文も、指摘を書いたレビューの checkout の在り処を伏せて返す(ADR 0485 決定3 / ADR 0557 決定3)", async () => {
  t = await bootTidepool();
  const review = await registerWork(t, "review the parser");
  const repair = await registerWork(t, "fix the parser");
  const says = (taskId: string, payload: TaskScopedPayload) => appendEvent(t.db, { taskId, actorId: "fugu", origin: "worker", at: t.clock.now(), payload });
  says(review.id, { kind: "task_checkout_opened", path: "/checkouts/review" });
  const found = says(review.id, { kind: "finding_recorded", finding: "/checkouts/review/src/parse.ts drops tabs", handling: "left", reason: "r" });
  says(repair.id, { kind: "finding_answered", answered: found, handling: "fixed", reason: "r" });

  expect((await recordsOf(repair.id)).map(({ payload }) => payload.answered_finding)).toEqual([{ id: found, finding: "<task checkout>/src/parse.ts drops tabs" }]);
});

const toolOf = async (taskId: string, name: string) => {
  const client = await rawMcpClient(t.mcpBaseUrl, taskId);
  const { tools } = await client.listTools();
  await client.close();
  return tools.find((tool) => tool.name === name)!;
};

it("修理も、上限の前と後の見届けも、指摘の文を書かずに、渡された指摘へ「指摘への答え」で答えて終わる。1回目と説明がその答え方を言い、拒まれた呼び出しは何も残さない(ADR 0557 決定1〜3)", async () => {
  t = await bootTidepool();
  const { id } = await integrationReview(t);
  const ends = async (taskId: string, verb: string, log: Record<string, unknown>) => {
    const result = await callAsTask(t, taskId, verb, log);
    expect(result.isError, result.content[0].text).toBeFalsy();
    return payload(result);
  };
  const fileRepair = async (log: object): Promise<string> => {
    const [repairId] = (await ends(id, "decompose", { repair: { title: "fix the parser" }, ...log })).child_ids;
    await runNow(t, repairId);
    return repairId;
  };

  /** 判明の `answers` の説明。 */
  const answersOf = (tool: { inputSchema: object }) => (tool.inputSchema as any).properties.facts.items.properties.answers.description;
  const before = await toolOf(id, "complete_task");
  expect(before.inputSchema.properties).not.toHaveProperty("finding_answers");
  expect(answersOf(before)).not.toContain("finding");
  const repairId = await fileRepair({ findings: [TABS] });
  const first = payload(await callOnce(repairId, "complete_task"));
  const given = first.items_to_answer.at(-1);
  expect(given).toEqual({ item: expect.stringMatching(/^finding_\d+$/), question: expect.stringContaining(TABS.finding), finding: expect.any(Number) });
  expect(first.next_step).toContain("An item about a finding is answered only in finding_answers");
  const work = await toolOf(repairId, "complete_task");
  expect(work.description).toContain("for a finding you were given, a record in finding_answers that names the item and gives its handling");
  expect(work.inputSchema.properties).toHaveProperty("finding_answers");
  expect(answersOf(work)).toContain("except an item about a finding, which only finding_answers takes");
  const refused = await callOnce(repairId, "complete_task", { ...WORK_COMPLETION, findings: [{ finding: "f", handling: "fixed", reason: "r", answers: [given.item] }] });
  expect(refused.isError).toBe(true);
  expect(await recordsOf(repairId)).toEqual([]);
  await ends(repairId, "complete_task", { ...WORK_COMPLETION, finding_answers: [{ item: given.item, handling: "fixed", reason: "a test covers it" }] });
  const answered_finding = { id: given.finding, finding: TABS.finding };
  expect((await recordsOf(repairId))[0].payload).toEqual({ kind: "finding_answered", answered: given.finding, answered_finding, handling: "fixed", reason: "a test covers it" });
  await runNow(t, id);

  expect((await toolOf(id, "complete_task")).description).toContain("Every item needs an answer: a record in finding_answers that names the item and gives its handling.");
  const inspection = payload(await callOnce(id, "complete_task"));
  expect(inspection.items_to_answer).toEqual([{ ...given, question: expect.stringContaining(TABS.finding) }]);
  expect(inspection.next_step).toContain("Record a defect the repair brought in as a finding in findings. If any of them is to repair, end the session with decompose, not complete_task");

  const secondId = await fileRepair({ finding_answers: [{ item: given.item, handling: "repair", reason: "a quoted tab is still lost", repair_instruction: "src/parse.ts: keep it" }] });
  const again = payload(await callOnce(secondId, "complete_task")).items_to_answer.at(-1);
  expect(again).toMatchObject({ item: expect.not.stringMatching(given.item), question: expect.stringContaining(TABS.finding) });
  await ends(secondId, "complete_task", { ...WORK_COMPLETION, finding_answers: [{ item: again.item, handling: "fixed", reason: "kept both" }] });
  await runNow(t, id);

  expect(payload(await callOnce(id, "complete_task")).next_step).toContain("None of them can be handled as repair: this review can file no more repair now");
  await ends(id, "complete_task", { completion: REVIEW_COMPLETION.completion, finding_answers: [{ item: again.item, handling: "fixed", reason: "read the diff" }] });
  expect((await recordsOf(id)).map(({ payload }) => payload.answered_finding).filter(Boolean)).toEqual([answered_finding, answered_finding]);
});

it("tools/list は、レビューの読み手に、分解の理由・本文・完了基準の欄を出さず、完了の説明で修理が分解を通ることを言う(ADR 0551 決定11)", async () => {
  t = await bootTidepool();
  const readers = new Map(boardReaders(t.db, t.clock.now()));
  for (const reader of ["integration review", "review child", "independent audit"]) {
    const client = await rawMcpClient(t.mcpBaseUrl, readers.get(reader)!.id);
    const { tools } = await client.listTools();
    await client.close();
    const tool = (name: string) => tools.find((listed) => listed.name === name)!;
    const fields = (name: string) => Object.keys(tool(name).inputSchema.properties ?? {});

    expect([reader, tools.some(({ name }) => name === "log_decision" || name === "complete_integration_review")]).toEqual([reader, false]);
    expect([reader, tool("complete_task").description]).toEqual([reader, expect.stringContaining("A finding to repair goes through decompose, not here.")]);
    expect(fields("complete_task")).toEqual(expect.arrayContaining(["completion", "findings", "needs_repair"]));
    for (const verb of ["decompose", "redecompose"]) {
      expect(fields(verb)).toEqual(expect.arrayContaining(["repair", "shared_premise", "findings"]));
      expect(fields(verb).filter((field) => ["reason", "children"].includes(field))).toEqual([]);
      const { properties } = (tool(verb).inputSchema.properties as any).repair;
      expect(Object.keys(properties)).toEqual(["title", "risk_flag", "assignee", "tier", "review_by", "review_tier", "priority"]);
      expect(tool(verb).description).not.toMatch(/review[ _]flag/i);
      expect(JSON.stringify(tool(verb).inputSchema)).not.toMatch(/review[ _]flag/i);
      for (const field of ["review_by", "review_tier"]) {
        expect(properties[field].description).toContain("Accepted only on a repair carrying risk_flag");
      }
    }
  }
});
