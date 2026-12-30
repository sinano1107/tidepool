import { afterEach, expect, it, vi } from "vitest";
import { boardReaders } from "./board-term-check.js";
import { api, bootTidepool, callAsTask, GIT_FIXTURE_TEST_TIMEOUT, questions, REVIEW_COMPLETION, rawMcpClient, runNow, type Tidepool, WORK_COMPLETION } from "./harness.js";
import { integrationReview } from "./releasing-verb-arrangements.js";

// レビューの session を終える verb の2回の呼び出し(ADR 0551 決定3・6・11): 1回目が返すもの、修理の task が立つこと、面。検査の1つ1つと受理の値は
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

it("レビューの1回目は「直すものがあるか」の1つだけを値つきで返す。質問で終わっても記録が残り、「はい」の完了は拒まれて分解を指す", async () => {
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
  expect([refused.isError, refused.content[0].text]).toEqual([true, expect.stringContaining("call decompose instead")]);
  expect(await recordsOf(id)).toEqual([]);

  expect(payload(await callOnce(id, "escalate", { ...QUESTION, facts: [{ fact: "tabs reach the parser" }], findings: [TABS] }))).toMatchObject({ parent_status: "blocked", session_over: expect.any(String) });
  expect((await recordsOf(id)).map(({ kind }) => kind)).toEqual(["fact_recorded", "finding_recorded"]);
});

it("レビューの分解は直す指摘から修理の task を1つ立て、分解し直しは破綻した修理に渡した指摘を見せて同じ形で立て直す。見届けは答えを問わずに完了する", async () => {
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
  expect(repair.purpose).toMatch(/True for all of them: Lines refer to 0a46a46\.\n\n1\. the parser drops tabs\nRepair: src\/parse\.ts: keep a tab inside a quoted field$/);
  const filed = await recordsOf(id);
  expect(filed.find(({ kind }) => kind === "repair_filed").payload).toEqual({ kind: "repair_filed", findings: [filed.find(({ payload }) => payload.finding === TABS.finding).id] });

  await runNow(t, repair.id);
  await callAsTask(t, repair.id, "declare_premise_breach", { reason: "the parser is generated" });
  await runNow(t, id);
  expect(payload(await callOnce(id, "redecompose"))).toMatchObject({
    items_to_answer: [],
    findings_given_to_the_repair: [{ id: expect.any(Number), finding: TABS.finding, repair_instruction: TABS.repair_instruction }],
  });
  const replacement = await file("redecompose", "fix the grammar", [{ ...TABS, repair_instruction: "grammar.pg: accept a tab" }]);
  expect(replacement.purpose).toContain("Repair: grammar.pg: accept a tab");
  expect((await taskOf(repair.id)).status).toBe("cancelled");

  await runNow(t, replacement.id);
  await callAsTask(t, replacement.id, "complete_task", WORK_COMPLETION);
  await runNow(t, id);
  expect(payload(await callOnce(id, "complete_task")).items_to_answer).toEqual([]);
  expect(payload(await callOnce(id, "complete_task", { completion: REVIEW_COMPLETION.completion, findings: [{ finding: TABS.finding, handling: "fixed", reason: "a test covers it" }] })).status).toBe("done");
  expect((await recordsOf(id)).at(-1).payload).toMatchObject({ kind: "completion_reported", review_outcome: "repaired" });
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
