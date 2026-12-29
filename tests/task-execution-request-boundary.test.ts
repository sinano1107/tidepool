import { afterEach, expect, it, vi } from "vitest";
import {
  api,
  bootScriptedHarnesses,
  bootTidepool,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  managementMcpClient,
  mcpClient,
  queueWork,
  registerWork,
  type Tidepool,
  until,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** ADR 0107 決定1 の盤面境界 —— 4つの入口が要求2列を**受け取る**ことと、不正値が
 *  その入口の失敗の綴り(400 / toolError)になることだけを言う。「どの値が正しいか」
 *  はドメイン層が1度だけ言う(決定3)ので、入口ごとに enum を書き直さない。 */

let t: Tidepool;
afterEach(() => t?.stop());

it("人間の Register(JSON API)は要求2列を受け取る", async () => {
  t = await bootTidepool();
  const res = await api(t.baseUrl, "POST", "/api/tasks", {
    type: "work",
    title: "wire the sensor",
    purpose: "readings",
    completion_criteria: "a live number",
    tier: "frontier",
    priority: "cost",
  });
  expect(res.status).toBe(201);
  expect(res.json).toMatchObject({ tier: "frontier", priority: "cost" });
});

it("JSON API の不正な要求は 400 —— ドメインの拒否が人間面の失敗に写る(退役した speed も不正値)", async () => {
  t = await bootTidepool();
  const register = async (request: Record<string, string>) =>
    (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", title: "t", purpose: "p", completion_criteria: "c", ...request })).status;
  expect(await register({ tier: "platinum" })).toBe(400);
  expect(await register({ priority: "speed" })).toBe(400);
});

it("編集面は要求2列を受け取らない(#543 の範囲外 —— 未知キーは 400)", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "editable");
  expect((await api(t.baseUrl, "PATCH", `/api/tasks/${task.id}`, { tier: "frontier" })).status).toBe(400);
});

it("管理MCP の register_task は要求2列を受け取り、不正値は toolError になる", async () => {
  t = await bootTidepool();
  const client = await managementMcpClient(t.baseUrl);
  const ok: any = await client.callTool({
    name: "register_task",
    arguments: {
      type: "work",
      title: "triaged work",
      purpose: "p",
      completion_criteria: "c",
      tier: "standard",
      priority: "cost",
      review_by: ["security"],
      review_tier: "frontier",
    },
  });
  expect(ok.isError ?? false).toBe(false);

  const bad: any = await client.callTool({
    name: "register_task",
    arguments: { type: "work", title: "t", purpose: "p", completion_criteria: "c", priority: "speed" },
  });
  expect(bad.isError).toBe(true);
  await client.close();

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.find((x: any) => x.title === "triaged work")).toMatchObject({
    tier: "standard",
    priority: "cost",
    review_by: ["security"],
    review_tier: "frontier",
  });
});

it("decompose の ChildSpec は要求2列を受け取り、不正値は toolError になる", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "parent");
  await t.clock.advance(HOUR); // parent picked up into the slot
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  const ok: any = await client.callTool({
    name: "decompose",
    arguments: {
      reason: "the hard half deserves a stronger model",
      children: [
        {
          title: "the hard half",
          purpose: "p",
          completion_criteria: "c",
          tier: "frontier",
          priority: "cost",
        },
      ],
    },
  });
  expect(ok.isError ?? false).toBe(false);

  for (const child of [{ tier: "platinum" }, { priority: "speed" }]) {
    const bad: any = await client.callTool({
      name: "decompose",
      arguments: {
        reason: "another split",
        children: [{ title: "x", purpose: "p", completion_criteria: "c", ...child }],
      },
    });
    expect(bad.isError).toBe(true);
  }
  await client.close();

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.find((x: any) => x.title === "the hard half")).toMatchObject({
    tier: "frontier",
    priority: "cost",
  });
  expect(board.find((x: any) => x.title === "x")).toBeUndefined();
});

it("管理MCP の decompose_task は要求2列を受け取り、不正値は toolError になる(issue #659)", async () => {
  t = await bootTidepool();
  const parent = queueWork(t, "modernize tide data");
  const client = await managementMcpClient(t.baseUrl);
  // 不正値を先に —— 成功した分解は parent を blocked にするので、後続の拒否が
  // ティアではなく parent の状態で起きてしまう。
  const bad: any = await client.callTool({
    name: "decompose_task",
    arguments: {
      task_id: parent.id,
      reason: "a split with an unknown tier",
      children: [{ title: "x", purpose: "p", completion_criteria: "c", tier: "platinum" }],
    },
  });
  expect(bad.isError).toBe(true);

  const ok: any = await client.callTool({
    name: "decompose_task",
    arguments: {
      task_id: parent.id,
      reason: "the hard half deserves a stronger model",
      children: [
        {
          title: "the hard half",
          purpose: "p",
          completion_criteria: "c",
          tier: "frontier",
          priority: "cost",
        },
      ],
    },
  });
  expect(ok.isError ?? false).toBe(false);
  await client.close();

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.find((x: any) => x.title === "the hard half")).toMatchObject({
    tier: "frontier",
    priority: "cost",
  });
});

it("要求のある task はその要求のモデルで spawn され、worker_spawned の出所は task(ADR 0110 決定3)", async () => {
  const { t, event } = await bootScriptedHarnesses();
  const register = { type: "work", title: "the hard one", purpose: "p", completion_criteria: "c", tier: "frontier" };
  const task = (await api(t.baseUrl, "POST", "/api/tasks", register)).json;
  await t.clock.advance(HOUR);
  await until(async () => expect(await event(task.id, "worker_spawned")).toHaveLength(1));

  // 要求の無い task は盤面既定の行で走る —— task の要求が勝つ
  expect((await event(task.id, "worker_spawned"))[0].payload).toMatchObject({ model: "claude-fable-5-2", source: { tier: "task", provider: "only" } });
});
