import { afterEach, expect, it, vi } from "vitest";
import { boardReaders } from "./board-term-check.js";
import { api, bootTidepool, callAsTask, GIT_FIXTURE_TEST_TIMEOUT, questions, REVIEW_COMPLETION, rawMcpClient, runNow, type Tidepool, WORK_COMPLETION } from "./harness.js";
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
  return events.filter(({ kind }) => ["fact_recorded", "finding_recorded", "repair_filed", "completion_reported"].includes(kind));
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

it("レビューの分解は直す指摘から修理の task を1つ立て、分解し直しは破綻した修理に渡した指摘を見せて同じ形で立て直す", async () => {
  t = await bootTidepool();
  const { id } = await integrationReview(t);
  const file = async (verb: string, title: string, findings: object[]) => {
    const result = await callAsTask(t, id, verb, { repair: { title }, shared_premise: "Lines refer to 0a46a46.", findings });
    expect(result.isError, result.content[0].text).toBeFalsy();
    const { child_ids } = payload(result);
    expect(child_ids).toHaveLength(1);
    return taskOf(child_ids[0]);
  };

  const repair = await file("decompose", "fix the parser", [FLAG, TABS]);
  expect(repair).toMatchObject({ type: "work", parent_id: id, title: "fix the parser" });

  await runNow(t, repair.id);
  await callAsTask(t, repair.id, "declare_premise_breach", { reason: "the parser is generated" });
  await runNow(t, id);
  const client = await rawMcpClient(t.mcpBaseUrl, id);
  const { tools } = await client.listTools();
  await client.close();
  expect(tools.find(({ name }) => name === "complete_task")!.description).toContain("A finding to repair goes through redecompose, not here.");
  expect(payload(await callOnce(id, "redecompose"))).toMatchObject({
    items_to_answer: [],
    findings_given_to_the_repair: [{ id: expect.any(Number), finding: TABS.finding, repair_instruction: TABS.repair_instruction }],
  });
  const replacement = await file("redecompose", "fix the grammar", [{ ...TABS, repair_instruction: "grammar.pg: accept a tab" }]);
  expect(replacement).toMatchObject({ type: "work", parent_id: id });
  expect((await taskOf(repair.id)).status).toBe("cancelled");
});

it("修理の1回目は渡された指摘を項目に加え、見届けの1回目は最後の修理に渡した指摘だけを返す。見届けは2回目の修理を立てられ、それが完了した見届けには分解の verb が無い(ADR 0551 決定6)", async () => {
  t = await bootTidepool();
  const { id } = await integrationReview(t);
  const listed = async () => {
    const client = await rawMcpClient(t.mcpBaseUrl, id);
    const { tools } = await client.listTools();
    await client.close();
    return new Map(tools.map(({ name, description }) => [name, description]));
  };
  /** 直す指摘から修理を立て、渡された指摘に答えて完了させ、見届けを始める。返すのは、修理に渡した指摘の項目。 */
  const repairWith = async (findings: object[]): Promise<Array<{ item: string }>> => {
    const filed = await callAsTask(t, id, "decompose", { repair: { title: "fix the parser" }, findings });
    expect(filed.isError, filed.content[0].text).toBeFalsy();
    const [repairId] = payload(filed).child_ids;
    await runNow(t, repairId);
    const first = payload(await callOnce(repairId, "complete_task"));
    expect(first.next_step).toContain("An item about a finding you were given takes a record, not nothing_to_report.");
    const items = first.items_to_answer.slice(7);
    const answers = items.map(({ item }: { item: string }) => item);
    const done = await callAsTask(t, repairId, "complete_task", { ...WORK_COMPLETION, findings: [{ finding: "f", handling: "fixed", reason: "r", answers }] });
    expect(payload(done).status).toBe("done");
    await runNow(t, id);
    return items;
  };

  const [given, ...others] = await repairWith([TABS, FLAG]);
  expect(others).toEqual([]);
  expect(given).toEqual({ item: expect.stringMatching(/^finding_\d+$/), question: expect.stringContaining(TABS.finding), finding: expect.any(Number) });
  expect((await listed()).get("complete_task")).toContain("Every item needs an answer: a record in findings that names the item in answers and gives its handling.");
  const inspection = payload(await callOnce(id, "complete_task"));
  expect(inspection.items_to_answer.map(({ item }: { item: string }) => item)).toEqual([given!.item]);
  expect(inspection.next_step).toContain(
    "Answer each finding with a record in findings that names the item in answers and gives its handling, and record a defect the repair brought in as a finding of its own. " +
      "If any of them is to repair, end the session with decompose, not complete_task",
  );

  const [again] = await repairWith([{ ...TABS, finding: "tabs are still dropped", answers: [given!.item] }]);
  expect([...(await listed()).keys()]).not.toContain("decompose");
  const last = payload(await callOnce(id, "complete_task"));
  expect(last.items_to_answer).toEqual([{ ...again, question: expect.stringContaining("tabs are still dropped") }]);
  expect(last.next_step).toContain("None of them can be handled as repair: this review can file no more repair now");
  const done = await callOnce(id, "complete_task", { completion: REVIEW_COMPLETION.completion, findings: [{ finding: "tabs", handling: "fixed", reason: "a test covers it", answers: [again!.item] }] });
  expect(payload(done).status).toBe("done");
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
      expect(Object.keys(properties)).toEqual(["title", "risk_flag", "assignee", "review_flag", "tier", "review_by", "review_tier", "priority"]);
    }
  }
});
