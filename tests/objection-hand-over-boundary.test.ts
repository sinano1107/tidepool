import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { latestEventOfTask } from "../src/events.js";
import { HAND_OVER_AFTER } from "../src/triage.js";
import { FakeAttributionClient } from "./fakes.js";
import { api, bootTidepool, callAsTask, children, completeViaMcp, GIT_FIXTURE_TEST_TIMEOUT, HOUR, loggedEntry, managementMcpClient, object, quarantineTestAgent, rawMcpClient, readFollowingNext, registerWork, type Tidepool, WORK_COMPLETION } from "./harness.js";

// 異議を修理へ渡す口の配線(ADR 0552 決定13)。何を渡すか・期限・競合の規則は tests/objection-hand-over.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

/** 完了した work と、その判断の行。Auditor は止めてあり、次に枠を取るのは work だけ。 */
async function finishedWork(judge = new FakeAttributionClient()) {
  t = await bootTidepool({ attributionClient: judge });
  quarantineTestAgent(t.db, DEFAULT_AUDITOR_NAME);
  const task = await registerWork(t, "chart the shoals");
  await t.clock.advance(HOUR);
  const entry = await loggedEntry(t, task.id, "use low water");
  await completeViaMcp(t, task.id);
  judge.scriptJudgment(entry.id, { cause: "preference", evidence: "taste" });
  return { task, entry, judge };
}
const press = (taskId: string) => api(t.baseUrl, "POST", `/api/conversations/${taskId}/hand-over`);
const objections = async (taskId: string, entryId: number) => (await api(t.baseUrl, "GET", `/api/conversations/${taskId}`)).json.entries.find(({ id }: any) => id === entryId).objections;
const titles = async (taskId: string) => (await children(t, taskId)).filter(({ type }: any) => type === "work").map(({ title }: any) => title);

it("異議を打っても、次の task が拾われる", async () => {
  const { entry } = await finishedWork();
  await object(t, entry.id, "use mean water");
  await registerWork(t, "paint the hull");
  expect(t.worker.started.at(-1)!.title).toBe("paint the hull");
});

it("「修理へ渡す」は、会話のどの task を名指しても判事に訊いて修理を立て、時計を進めずに拾わせる。渡した数を返し、居ない会話は 404", async () => {
  const { task, entry, judge } = await finishedWork();
  await object(t, entry.id, "use mean water");
  await object(t, entry.id, "and say which datum");

  expect(await press("no-such-task")).toEqual({ status: 404, json: { error: "no conversation holds task no-such-task" } });
  expect(await press(task.id)).toEqual({ status: 200, json: { handed: 2 } });

  expect(judge.calls.map(({ input }) => input.steering)).toEqual([["use mean water", "and say which datum"]]);
  expect(t.worker.started.at(-1)!.title).toBe("repair: chart the shoals");
  expect(await press((await children(t, task.id))[0].id)).toEqual({ status: 200, json: { handed: 0 } });
});

it("押さなければ、盤面を再起動しても最後の異議から30分で渡り、判事に訊き、修理が拾われる。その後に二重には渡らない", async () => {
  const { task, entry } = await finishedWork();
  await object(t, entry.id, "use mean water");
  await t.clock.advance(HAND_OVER_AFTER / 2);
  const elapsed = t.clock.now().getTime();
  await t.stopServer();
  const judge = new FakeAttributionClient();
  judge.scriptJudgment(entry.id, { cause: "preference", evidence: "taste" });
  t = await bootTidepool({ dir: t.dir, attributionClient: judge });
  await t.clock.advance(elapsed); // 盤面ごとの偽の時計は 0 から始まる
  expect(await titles(task.id)).toEqual([]);

  await t.clock.advance(HAND_OVER_AFTER / 2);

  await vi.waitFor(async () => expect(await titles(task.id)).toEqual(["repair: chart the shoals"]));
  expect(t.worker.started.map(({ title }) => title)).toEqual(["repair: chart the shoals"]);
  await t.clock.advance(HAND_OVER_AFTER * 2);
  expect(judge.calls).toHaveLength(1);
  expect(await titles(task.id)).toEqual(["repair: chart the shoals"]);
});

it("修理の worker は、終える verb の1回目で異議の項目と答え方を受け取り、答えずに完了できず、答えれば会話と管理 MCP が同じ答えを返す", async () => {
  const { task, entry } = await finishedWork();
  const id = await object(t, entry.id, "use mean water");
  const onCompletion = await object(t, latestEventOfTask(t.db, task.id, "completion_reported")!.id, "say how many soundings");
  await press(task.id);
  const repair = (await children(t, task.id)).find(({ type }: any) => type === "work");
  const client = await rawMcpClient(t.mcpBaseUrl, repair.id);
  const first = JSON.parse(((await client.callTool({ name: "complete_task", arguments: {} })) as any).content[0].text);
  await client.close();

  expect(first.items_to_answer.slice(-2)).toMatchObject([{ item: `objection_${id}`, objection: id }, { item: `objection_${onCompletion}`, objection: onCompletion }]);
  expect(first.next_step).toContain("when it asks for more than one thing, write one record for each and name the item in all of them");
  // 改めうるのは決定だけ —— 完了への異議には amends を頼まない
  expect(first.next_step).toContain(`with amends set to the old one's id, so that the old one reads as replaced: ${entry.id} for objection_${id}.`);
  const refused = await callAsTask(t, repair.id, "complete_task", WORK_COMPLETION);
  expect([refused.isError, refused.content[0].text]).toEqual([true, expect.stringContaining(`objection_${id}: What did you do about this objection`)]);
  expect((await callAsTask(t, repair.id, "complete_task", { ...WORK_COMPLETION, decisions: [{ decision: "use mean water", why: "asked", amends: entry.id, answers: [`objection_${id}`, `objection_${onCompletion}`] }] })).isError ?? false).toBe(false);

  const shown = await objections(task.id, entry.id);
  expect(shown).toEqual([{ id, comment: "use mean water", status: "handed_to_repair", answers: [expect.any(Number)] }]);
  const admin = await managementMcpClient(t.baseUrl);
  const [page] = await readFollowingNext(admin, "read_decision_log", { root_task_id: task.id });
  await admin.close();
  expect((page!.payload as any).entries.find((row: any) => row.id === entry.id).objections).toEqual(shown);
});
