import { afterEach, expect, it } from "vitest";
import { FakeAllocationClient } from "./fakes.js";
import { api, HOUR, haltedRefires, handOverForRcas, managementMcpClient, nextPoll, objectedForDraft, settleRcaByWorker, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

/** 管理MCP の tool を呼び、tool error か JSON の結果を返す。 */
function toolCaller(client: Awaited<ReturnType<typeof managementMcpClient>>) {
  return async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as any;
    return { isError: result.isError === true, json: result.isError ? result.content[0].text : JSON.parse(result.content[0].text) };
  };
}

// 撃ち直しの打ち切りと Retry / Dismiss(ADR 0164 決定5 / issue #1066)。置き場所は振り返り Board call の面(ADR 0172 決定3)

const taskEvents = async (t: Tidepool, taskId: string, kind: string) =>
  (await api(t.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json.filter((e: any) => e.kind === kind);

it("第2回の帰責が撃って3回失敗すると両方の一覧に出て、管理MCP の Dismiss で消え、以後の tick では撃たれず、Dismiss は人間の event に残る", async () => {
  const s = await objectedForDraft("flaky-rca");
  t = s.t;
  const { self, auditor } = await handOverForRcas(t, s.task.id, "flaky-rca");
  s.attributionClient.scriptJudgment(s.entry.id, new Error("claude CLI timed out"));
  await settleRcaByWorker(t, self.id);
  await settleRcaByWorker(t, auditor.id);
  await nextPoll(t);
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  const [, , last] = await taskEvents(t, s.task.id, "objection_attribution_failed");
  const row = {
    refire: "second_round",
    target: s.objection,
    entry: { id: s.entry.id, text: "skipped the fixtures" },
    task: { id: s.task.id, title: "flaky-rca" },
    cause: "uncertain",
    round: "after_rca",
    last_failure: { reason: "Board call failed: claude CLI timed out", at: last.created_at },
  };
  expect(await haltedRefires(t)).toEqual([row]);
  const client = await managementMcpClient(t.baseUrl);
  try {
    const call = toolCaller(client);
    expect(await call("list_halted_refires", {})).toEqual({ isError: false, json: { halted: [row] } });

    expect(await call("dismiss_halted_refire", { refire: "second_round", target: s.objection })).toEqual({ isError: false, json: { event_id: expect.any(Number) } });
    expect(await call("list_halted_refires", {})).toEqual({ isError: false, json: { halted: [] } });
  } finally {
    await client.close();
  }
  expect(await haltedRefires(t)).toEqual([]);
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "capability", evidence: "the RCA decided it" });
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(s.attributionClient.calls).toHaveLength(4);
  expect((await taskEvents(t, s.task.id, "refire_dismissed")).map((e: any) => [e.actor_id, e.origin, e.payload])).toEqual([
    ["human", "mcp", { kind: "refire_dismissed", refire: "second_round", target: s.objection }],
  ]);
});

it("打ち切りでない件への Retry / Dismiss は 400 / tool error: 3回未満の失敗・Retry 直後・Dismiss 済みへの Dismiss と Retry", async () => {
  // 起草でなく配分評価の打ち切りで扉を叩く —— 起草は task の記録が今の宣言と一致する盤面でしか撃たれない(ADR 0435 決定1)。起草の打ち切りの
  // 数え方は domain 層(tests/retrospective.test.ts)が言う
  const s = await objectedForDraft("refused", { allocationClient: failingAllocation() });
  t = s.t;
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);
  const [row] = await haltedRefires(t);
  const post = async (verb: "retry" | "dismiss", key: { refire: string; target: number }) =>
    (await api(t.baseUrl, "POST", `/api/settings/execution/halted-refires/${key.refire}/${key.target}/${verb}`)).status;
  const allocation = { refire: "allocation", target: row.target };
  const client = await managementMcpClient(t.baseUrl);
  try {
    // 第2回を撃ったことのない entry(3回未満)。管理MCP では tool error(対応づけはこの1件で見る)
    const neverFired = { refire: "second_round", target: s.objection };
    expect([await post("retry", neverFired), await post("dismiss", neverFired)]).toEqual([400, 400]);
    expect((await toolCaller(client)("retry_halted_refire", neverFired)).isError).toBe(true);
  } finally {
    await client.close();
  }

  expect(await post("retry", allocation)).toBe(200);
  // Retry の後はまだ1回も失敗していない
  expect([await post("retry", allocation), await post("dismiss", allocation)]).toEqual([400, 400]);

  await nextPoll(t);
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);
  expect(await post("dismiss", allocation)).toBe(200);
  expect([await post("dismiss", allocation), await post("retry", allocation)]).toEqual([400, 400]);
});

// 配分評価の打ち切り(ADR 0172 決定3 / issue #1139)

/** 撃つたびに失敗する配分評価の client。統合点レビューの完了が促す poll で1回目が撃たれる。 */
function failingAllocation() {
  const allocationClient = new FakeAllocationClient();
  allocationClient.scriptFailure(new Error("claude CLI timed out"));
  return allocationClient;
}

it("打ち切りの配分評価は POST .../retry で次の poll にまた撃たれ、管理MCP の Dismiss の後は二度と撃たれず、どちらも被レビュー task の人間の event に残る", async () => {
  const allocationClient = failingAllocation();
  const s = await objectedForDraft("hopeless review", { allocationClient });
  t = s.t;
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);
  const [row] = await haltedRefires(t);
  const key = { refire: "allocation", target: row.target };
  expect(row).toMatchObject(key);

  const retried = await api(t.baseUrl, "POST", `/api/settings/execution/halted-refires/allocation/${row.target}/retry`);
  expect(retried).toEqual({ status: 200, json: { event_id: expect.any(Number) } });
  expect(await haltedRefires(t)).toEqual([]);
  await nextPoll(t);
  expect(allocationClient.calls).toHaveLength(4);
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);
  expect(await haltedRefires(t)).toEqual([expect.objectContaining(key)]);

  const client = await managementMcpClient(t.baseUrl);
  try {
    expect(await toolCaller(client)("dismiss_halted_refire", key)).toEqual({ isError: false, json: { event_id: expect.any(Number) } });
  } finally {
    await client.close();
  }
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(await haltedRefires(t)).toEqual([]);
  expect(allocationClient.calls).toHaveLength(6);
  const human = [...(await taskEvents(t, s.task.id, "refire_retried")), ...(await taskEvents(t, s.task.id, "refire_dismissed"))];
  expect(human.map((e: any) => [e.actor_id, e.origin, e.payload])).toEqual([
    ["human", "webui", { kind: "refire_retried", ...key }],
    ["human", "mcp", { kind: "refire_dismissed", ...key }],
  ]);
});
