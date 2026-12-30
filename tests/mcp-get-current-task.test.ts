import { afterEach, expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { completeTask, getTask } from "../src/tasks.js";
import { api, bootTidepool, callAsTask, HOUR, humanDecomposeTaskViaWebui, logLine, mcpClient, queueWork, RESPONSE_BUDGET_BYTES, readFollowingNext, registerWork, type Tidepool, WORK_COMPLETION } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("get_current_task returns purpose and completion criteria over MCP", async () => {
  t = await bootTidepool();
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "index the tide charts",
      purpose: "make historical tides searchable",
      completion_criteria: "a query for 2025-06 returns chart rows",
    })
  ).json;
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    expect(result.isError ?? false).toBe(false);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.id).toBe(task.id);
    expect(payload.purpose).toBe("make historical tides searchable");
    expect(payload.completion_criteria).toBe("a query for 2025-06 returns chart rows");
    expect(payload.parent).toBeNull();
  } finally {
    await client.close();
  }
});

it("兄弟の作業記録の群が予算を超えると、get_current_task は記録を1件も欠かさず予算分ずつ返し、next を追うと親の decision の子と記録が順に揃い、その後に task の history が続く。task と親の本体は最初の応答だけに載り、親の history を読み終えた続きには親の欄が載らない(ADR 0195)", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "toolchain");
  await t.clock.advance(HOUR); // parent picked up
  const titles = Array.from({ length: 20 }, (_, i) => `part ${String(i).padStart(2, "0")}`);
  await callAsTask(t, parent.id, "decompose", { reason: "split into parts", children: titles.map((title) => ({ title, purpose: "p", completion_criteria: "c" })) });
  await t.clock.advance(HOUR); // 子の1件目が slot に入る
  const children = ((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).filter((task) => task.parent_id === parent.id);
  const current = children.find((child) => child.status === "in_progress");
  const sibling = children.find((child) => child.id !== current.id);
  // setup のみ: 1件ずつは短く、集めると予算を超える記録を残した兄弟
  const facts = Array.from({ length: 200 }, (_, i) => ({ fact: `${i} ${"潮".repeat(190)}` }));
  completeTask(t.db, getTask(t.db, sibling.id)!, { ...WORK_COMPLETION, facts }, "deckhand", t.clock.now(), "worker");

  const client = await mcpClient(t.mcpBaseUrl, current.id);
  try {
    const lines = Array.from({ length: 15 }, (_, i) => `${i} ${"x".repeat(3_000)}`);
    for (const line of lines) logLine(t, current.id, line);
    const responses = await readFollowingNext(client, "get_current_task");

    for (const response of responses) expect(response.bytes).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES);
    const rows = responses.flatMap((response) => response.payload.parent?.history ?? []);
    expect(rows.flatMap((entry: any) => entry.children ?? []).map((child: any) => child.title)).toEqual(titles);
    expect(rows.filter((entry: any) => "fact" in entry)).toEqual(facts.map((fact) => ({ id: expect.any(Number), child_id: sibling.id, ...fact })));
    expect(responses.flatMap((response) => response.payload.history.map((entry: any) => entry.decision))).toEqual(lines);
    expect(responses[0]!.payload).toMatchObject({ id: current.id, title: current.title, parent: { id: parent.id, title: "toolchain" } });
    for (const response of responses.slice(1)) expect(response.payload).not.toHaveProperty("id");
    const withParent = responses.slice(1).filter((response) => response.payload.parent);
    for (const response of withParent) expect(Object.keys(response.payload.parent)).toEqual(["history"]);
    expect(withParent.length).toBeGreaterThan(0);
    expect(responses.at(-1)!.payload).not.toHaveProperty("parent");
  } finally {
    await client.close();
  }
});

it("1件で予算を超える記録(上限の無い人間の結論)は、get_current_task がその欄を partial の切れで予算分ずつ返し、つなぐと逐語で戻る(ADR 0195 決定4)", async () => {
  t = await bootTidepool();
  // 扉を通すと登録の契機(ADR 0119 決定2)で親が slot に入り、人間 decompose できなくなる
  const parent = queueWork(t, "toolchain");
  const [byHand, second] = humanDecomposeTaskViaWebui(t.db, parent, {
    reason: "split in two",
    children: [{ title: "first", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, { title: "second", purpose: "p", completion_criteria: "c" }],
  }, t.clock.now());
  const conclusion = `${"潮".repeat(14_000)} end`;
  completeTask(t.db, getTask(t.db, byHand!.id)!, { conclusion }, HUMAN_ACTOR_ID, t.clock.now(), "webui");
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, second!.id);
  try {
    const responses = await readFollowingNext(client, "get_current_task");

    for (const response of responses) expect(response.bytes).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES);
    const pieces = responses.filter((response) => response.payload.partial);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) expect(piece.payload.partial).toMatchObject({ field: "completion", field_bytes: Buffer.byteLength(conclusion) });
    expect(pieces.map((piece) => piece.payload.parent.history[0].completion).join("")).toBe(conclusion);
  } finally {
    await client.close();
  }
});
