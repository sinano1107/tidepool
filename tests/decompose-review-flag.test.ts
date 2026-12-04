import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ClaudeCodeWorker } from "../src/claude-worker.js";
import { openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { applyExecutionSettingsChange, executionSettingsFor } from "../src/execution-setting.js";
import { loadRegistry } from "../src/registry.js";
import { registerTask } from "../src/tasks.js";
import { TranscriptStore } from "../src/transcript-store.js";
import { FakeClock, FakeContainerRuntime, noSkillPings, recordingSpawn, withHealthyUsage } from "./fakes.js";
import {
  api,
  bootTidepool,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  makeWorkspace,
  managementMcpClient,
  mcpClient,
  NOTHING_TO_REPAIR,
  QUIET_EXIT,
  registerWork,
  type Tidepool,
  WORK_COMPLETION,
  WORKER_SPAWNED,
} from "./harness.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

/** Complete the slot task via MCP with a completion report and a tree context. */
async function completeVia(t: Tidepool, taskId: string) {
  const client = await mcpClient(t.mcpBaseUrl, taskId);
  await client.callTool({
    name: "complete_task",
    arguments: WORK_COMPLETION,
  });
  await client.close();
}

it("flag の無いルート work の完了でも Auditor 宛ての統合点レビューが生成される", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "integration", "greenhouse");
  await t.clock.advance(HOUR);
  await completeVia(t, task.id);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.filter((x: any) => x.type === "review" && x.parent_id === task.id)).toMatchObject([
    { assignee: "fugu", raw_assignee: null, workspace: "greenhouse" },
  ]);
});

it.each([false, true])(
  "非ルート非 flag の子は risk=%s のときだけ個別レビューされる",
  async (risk) => {
    t = await bootTidepool();
    // 親は扉を通さずに置く —— 扉の登録は pickup の契機で(ADR 0119 決定2)、走行中の親には子を足せない
    const parent = registerTask(
      t.db,
      { type: "work", title: "parent", purpose: "p", completion_criteria: "c", risk_flag: true },
      t.clock.now(),
      ...HUMAN_WEBUI,
    );
    const child = (
      await api(t.baseUrl, "POST", "/api/tasks", {
        type: "work",
        parent_id: parent.id,
        decompose_reason: "split",
        title: "child",
        purpose: "p",
        completion_criteria: "c",
        risk_flag: risk,
      })
    ).json;
    await t.clock.advance(HOUR);
    await completeVia(t, child.id);
    expect(
      (await api(t.baseUrl, "GET", "/api/tasks")).json.filter(
        (x: any) => x.type === "review" && x.parent_id === child.id,
      ),
    ).toHaveLength(risk ? 1 : 0);
  },
);

it("human task の完了は統合点レビューを生成しない", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "human work", undefined, "human");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/complete`, {})).status).toBe(200);
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json).toEqual([]);
});

it("review_by は flag から独立し、指定した reviewer ごとに1本生成する", async () => {
  t = await bootTidepool();
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "integration",
      purpose: "p",
      completion_criteria: "c",
      review_by: ["security", "standards"],
    })
  ).json;
  expect(task.review_by).toEqual(["security", "standards"]);
  await t.clock.advance(HOUR);
  await completeVia(t, task.id);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(
    board
      .filter((x: any) => x.type === "review" && x.parent_id === task.id)
      .map((x: any) => x.assignee),
  ).toEqual(["security", "standards"]);
});

it("受理は統合点レビューがすべて完了するまで偽で、最後のレビュー完了で真になる", async () => {
  t = await bootTidepool();
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "integration",
      purpose: "p",
      completion_criteria: "c",
      review_by: ["security", "standards"],
    })
  ).json;
  const accepted = async () => (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.accepted;
  expect(await accepted()).toBe(false);
  await t.clock.advance(HOUR);
  await completeVia(t, task.id);
  expect(await accepted()).toBe(false);
  const reviews = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter(
    (x: any) => x.type === "review" && x.parent_id === task.id,
  );
  for (const review of reviews) {
    await t.clock.advance(HOUR);
    if (review.id === reviews.at(-1).id) {
      const client = await mcpClient(t.mcpBaseUrl, review.id);
      await client.callTool({
        name: "decompose",
        arguments: {
          reason: "repair the finding",
          children: [{ title: "repair", purpose: "p", completion_criteria: "c" }],
        },
      });
      await client.close();
      const repair = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
        (x: any) => x.title === "repair",
      );
      await t.clock.advance(HOUR);
      await completeVia(t, repair.id);
      expect(await accepted()).toBe(false);
      await t.clock.advance(HOUR);
    }
    const completionClient = await mcpClient(t.mcpBaseUrl, review.id);
    const result: any = await completionClient.callTool({
      name: "complete_integration_review",
      arguments: NOTHING_TO_REPAIR,
    });
    expect(result.isError ?? false).toBe(false);
    await completionClient.close();
    expect(await accepted()).toBe(review.id === reviews.at(-1).id);
  }
});

it("review の公開注入 context は対象 worker のモデル・価格・実行設定を含まない", async () => {
  t = await bootTidepool();
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "subject",
      purpose: "p",
      completion_criteria: "c",
      tier: "frontier",
    })
  ).json;
  await t.clock.advance(HOUR);
  const spawned = appendEvent(t.db, {
    taskId: task.id,
    actorId: "reef-crab",
    origin: "board",
    at: t.clock.now(),
    payload: { ...WORKER_SPAWNED, model: "subject-model-secret" },
  });
  await completeVia(t, task.id);
  appendEvent(t.db, {
    taskId: task.id,
    actorId: "reef-crab",
    origin: "board",
    at: t.clock.now(),
    payload: {
      kind: "worker_exited",
      ...QUIET_EXIT,
      worker_spawned_event_id: spawned,
      output_closed: true,
      advisor: null,
      model_swaps: [],
      refusals: [],
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        estimated_cost_usd: 12.345,
      },
    },
  });
  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (x: any) => x.type === "review",
  );
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, review.id);
  const response: any = await client.callTool({
    name: "get_current_task",
    arguments: {},
  });
  await client.close();
  expect(response.isError ?? false).toBe(false);
  const context = JSON.parse(response.content[0].text);
  expect(context.parent).toMatchObject({
    title: "subject",
    completion_criteria: "c",
  });
  expect(JSON.stringify(context)).not.toMatch(
    /subject-model-secret|12\.345|"(?:model|provider|effort|tier|review_tier|source|price|estimated_cost_usd)":/,
  );
});

it("review type への review_flag は登録時に拒否する", async () => {
  t = await bootTidepool();
  const response = await api(t.baseUrl, "POST", "/api/tasks", {
    type: "review",
    title: "audit",
    purpose: "p",
    completion_criteria: "c",
    review_flag: true,
  });
  expect(response.status).toBe(400);
});

it("ルートへの review_flag: true は、JSON API では 400、管理MCP の register_task では同じ文の toolError になる", async () => {
  t = await bootTidepool();
  const root = { type: "work", title: "root", purpose: "p", completion_criteria: "c", review_flag: true };
  const response = await api(t.baseUrl, "POST", "/api/tasks", root);
  expect(response.status).toBe(400);
  expect(response.json.error).toMatch(/root/);

  const client = await managementMcpClient(t.baseUrl);
  const result: any = await client.callTool({ name: "register_task", arguments: root });
  await client.close();
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain(response.json.error);
});

it("review task の編集でも review_flag を付けられない", async () => {
  t = await bootTidepool();
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "review",
      title: "audit",
      purpose: "p",
      completion_criteria: "c",
    })
  ).json;
  expect(
    (await api(t.baseUrl, "PATCH", `/api/tasks/${task.id}`, { review_flag: true })).status,
  ).toBe(400);
});

it("review_by の指名は assignable_to で検査され、承認後も指名と tier を保持する(ADR 0031)", async () => {
  t = await bootTidepool({
    authority: { name: "limited", guidance: "", assignable_to: ["reef-crab"], outward_ceiling: "read" },
  });
  const parent = await registerWork(t, "parent");
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  const response: any = await client.callTool({
    name: "decompose",
    arguments: {
      reason: "independent specialist",
      children: [
        {
          title: "child",
          purpose: "p",
          completion_criteria: "c",
          review_flag: true,
          review_by: ["security"],
          review_tier: "frontier",
        },
      ],
    },
  });
  expect(response.isError ?? false).toBe(false);
  await client.close();
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.find((x: any) => x.title === "child")).toBeUndefined();
  const question = board.find((x: any) => x.type === "question");
  expect(question?.purpose).toContain("security");
  expect(
    (
      await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
        answers: ["approve"],
      })
    ).status,
  ).toBe(200);
  expect(
    (await api(t.baseUrl, "GET", "/api/tasks")).json.find((x: any) => x.title === "child"),
  ).toMatchObject({
    review_by: ["security"],
    review_tier: "frontier",
    review_flag: 1,
  });
});

it.each([
  { reviewer: "missing", agentRegistered: (name: string) => name === "known" },
  { reviewer: "human", agentRegistered: undefined },
])("登録時に agent でない reviewer $reviewer の指名は拒否する", async ({ reviewer, agentRegistered }) => {
  t = await bootTidepool({ agentRegistered });
  expect(
    (
      await api(t.baseUrl, "POST", "/api/tasks", {
        type: "work",
        title: "subject",
        purpose: "p",
        completion_criteria: "c",
        review_by: [reviewer],
      })
    ).status,
  ).toBe(400);
});

it("更新前に生成済みの完了時 review も、完了後は受理に数える", async () => {
  const dir = await tempDir("legacy-integration-review-");
  const db = openDb(join(dir, "board.sqlite"));
  const subject = registerTask(
    db,
    { type: "work", title: "legacy work", purpose: "p", completion_criteria: "c" },
    new Date(0),
    ...HUMAN_WEBUI,
  );
  const completedAt = new Date(1);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(subject.id);
  appendEvent(db, {
    taskId: subject.id,
    actorId: "reef-crab",
    origin: "worker",
    payload: { kind: "task_completed", handoff_present: true, result: "done", completion_report: "done", tree_context_present: false },
    at: completedAt,
  });
  const review = registerTask(
    db,
    {
      type: "review",
      parent_id: subject.id,
      title: "review: legacy work",
      purpose: 'read-only review of "legacy work"\'s deliverable against its completion criteria',
      completion_criteria:
        "findings are read-only — issues land as repair tasks for the original assignee",
    },
    completedAt,
    "reef-crab",
    "worker",
  );
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(review.id);
  db.close();

  t = await bootTidepool({ dir });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${subject.id}`)).json.accepted).toBe(true);
});

it.each([
  {
    reviewTier: "frontier",
    agentTier: "economy",
    model: "claude-fable-5-1",
    source: "review_tier",
  },
  {
    reviewTier: undefined,
    agentTier: "standard",
    model: "claude-opus-5-5",
    source: "agent",
  },
  {
    reviewTier: undefined,
    agentTier: undefined,
    model: "claude-sonnet-5-5",
    source: "board",
  },
])(
  "review 設定は review_tier > agent tier > board ($source)",
  async ({ reviewTier, agentTier, model, source }) => {
    const workspace = await makeWorkspace("integration-review-tier");
    const registryDir = await makeRegistry({
      "agents/tako.md": `---\ndescription: Reviewer\nversion: 1.0.0\nauthority: standard\nprovider: anthropic\nskills: ["*"]\n---\nReview carefully.\n`,
      "workspaces.yaml": `tidepool:\n  path: ${workspace.path}\n`,
    });
    const logDir = await tempDir("review-tier-logs-");
    const proc = recordingSpawn();
    onTestFinished(proc.removeClaudeTaskTempsAndConfigDirs); // task temp と config dir の後始末(ADR 0257 / ADR 0354 決定1)
    t = await bootTidepool({
      // ADR 0356 決定2: adapter は盤面が pickup で開いた task の checkout で走る —— 盤面がその名前の場所を準備する
      workspace: { name: "tidepool", path: workspace.path },
      // agent の既定ティアを読むのは盤面の選択(ADR 0110 決定3 / ADR 0410 決定1)。adapter は選ばれた設定で走るだけ
      taskExecutionCandidates: (task) =>
        executionSettingsFor(t.db, loadRegistry(registryDir, "purely-local").agents.tako!, task),
      containerRuntime: new FakeContainerRuntime(proc.spawn),
      workerAdapter: ({ db, clock, containers, boardCall }) => {
        const worker = new ClaudeCodeWorker({
          db,
          containers,
          boardCall,
          clock: new FakeClock(),
          registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME },
          agent: "tako",
          workspace: "tidepool",
          mcpUrl: "http://127.0.0.1:1/mcp",
          logDir,
          transcripts: new TranscriptStore(logDir),
          ...noSkillPings,
        });
        return withHealthyUsage(worker, clock);
      },
    });
    if (agentTier) applyExecutionSettingsChange(t.db, { setting: "agent_tier", agent: "tako", tier: agentTier }, "webui", t.clock.now(), { listAgents: () => [{ name: "tako" }] });
    const task = (
      await api(t.baseUrl, "POST", "/api/tasks", {
        type: "review",
        title: "audit",
        purpose: "p",
        completion_criteria: "c",
        assignee: "tako",
        review_tier: reviewTier,
      })
    ).json;
    await t.clock.advance(HOUR);
    const events = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json;
    expect(events.find((e: any) => e.kind === "worker_spawned")?.payload).toMatchObject({
      model,
      effort: "high",
      provider: "anthropic",
      source: { tier: source, provider: "only" },
    });
  },
);

it("decompose の子に review_flag: true を宣言すると、そのまま work タスクとして登録され承認 question に変換されない(ADR 0021, 検査ゼロ)", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "parent");
  await t.clock.advance(HOUR); // parent picked up into the slot
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  const res: any = await client.callTool({
    name: "decompose",
    arguments: {
      reason: "child work benefits from an independent review",
      children: [
        {
          title: "wire the moisture sensor",
          purpose: "get readings flowing",
          completion_criteria: "dashboard shows a live number",
          review_flag: true,
        },
      ],
    },
  });
  expect(res.isError ?? false).toBe(false);
  await client.close();

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;

  // registered directly as a work task, not converted into an approval question
  const child = board.find((x: any) => x.title === "wire the moisture sensor");
  expect(child).toBeDefined();
  expect(child.type).toBe("work");
  expect(child.review_flag).toBe(1);
  expect(
    board.find((x: any) => x.type === "question" && x.parent_id === parent.id),
  ).toBeUndefined();
});

it("decompose で review_flag: true 登録された子の完了時に、既存の layer 1 機構が review 子タスクを自動生成する", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "parent");
  await t.clock.advance(HOUR); // parent picked up
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  await client.callTool({
    name: "decompose",
    arguments: {
      reason: "child work benefits from an independent review",
      children: [
        {
          title: "wire the moisture sensor",
          purpose: "get readings flowing",
          completion_criteria: "dashboard shows a live number",
          review_flag: true,
          assignee: "reef-crab",
          review_by: ["security", "standards"],
          review_tier: "frontier",
        },
      ],
    },
  });
  await client.close();

  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (x: any) => x.title === "wire the moisture sensor",
  );
  await t.clock.advance(HOUR); // child picked up into the slot
  await completeVia(t, child.id);

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const review = board.find((x: any) => x.type === "review" && x.parent_id === child.id);
  expect(review).toBeDefined();
  expect(board.filter((x: any) => x.type === "review" && x.parent_id === child.id)).toMatchObject([
    { assignee: "security", review_tier: "frontier" },
    { assignee: "standards", review_tier: "frontier" },
  ]);
});

it("risk_flag の親超えで承認 question に変換された review_flag: true の子は、承認による具現化でも flag を保持する", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "parent");
  await t.clock.advance(HOUR); // parent picked up
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  await client.callTool({
    name: "decompose",
    arguments: {
      reason: "one child touches production data and needs sign-off, and should be reviewed",
      children: [
        {
          title: "migrate the prod table",
          purpose: "backfill the new column",
          completion_criteria: "backfill script has run against prod",
          risk_flag: true,
          review_flag: true,
          review_by: ["security"],
          review_tier: "standard",
        },
      ],
    },
  });
  await client.close();

  const board1 = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  // converted to an approval question, not registered directly (risk beyond parent)
  expect(board1.find((x: any) => x.title === "migrate the prod table")).toBeUndefined();
  const question = board1.find((x: any) => x.type === "question" && x.parent_id === parent.id);
  expect(question).toBeDefined();

  await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["approve"],
  });

  const board2 = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const child = board2.find((x: any) => x.title === "migrate the prod table");
  expect(child).toBeDefined();
  expect(child.type).toBe("work");
  expect(child.review_flag).toBe(1);
  expect(child.review_by).toEqual(["security"]);
  expect(child.review_tier).toBe("standard");
});
