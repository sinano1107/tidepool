import { afterEach, expect, it } from "vitest";
import type { AuthorityProfile } from "../src/registry.js";
import { registerTask } from "../src/tasks.js";
import { api, auditorRcaOn, bootTidepool, HOUR, HUMAN_WEBUI, markPickedUp, mcpClient, queueWork, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

const NAVIGATOR_AUTHORITY: AuthorityProfile = {
  name: "navigator-authority",
  outward_ceiling: "read",
  guidance: "chart the course",
  assignable_to: ["navigator"],

};

it("list_agents は委譲できる agent を返し、assignable_to の内外を direct/needs_approval でマークする(issue #43 / ADR 0014)", async () => {
  t = await bootTidepool({
    listAgents: () => [
      { name: "navigator", description: "Navigation specialist" },
      { name: "keeper", description: "Independent reviewer" },
    ],
    resolveAuthority: () => NAVIGATOR_AUTHORITY,
  });
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "chart a course",
      purpose: "get to port",
      completion_criteria: "docked",
    })
  ).json;
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const result: any = await client.callTool({ name: "list_agents", arguments: {} });
    expect(result.isError ?? false).toBe(false);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.agents).toEqual(
      expect.arrayContaining([
        { name: "navigator", description: "Navigation specialist", status: "direct" },
        { name: "keeper", description: "Independent reviewer", status: "needs_approval" },
      ]),
    );
  } finally {
    await client.close();
  }
});

it("list_agents は registry に定義の無い human も、direct/needs_approval 込みで roster に載せる(GLOSSARY.md の Roster)", async () => {
  t = await bootTidepool({
    listAgents: () => [],
    resolveAuthority: () => ({
      name: "human-only",
      outward_ceiling: "read",
      guidance: "ask a human",
      assignable_to: ["human"],

    }),
  });
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "chart a course",
      purpose: "get to port",
      completion_criteria: "docked",
    })
  ).json;
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const result: any = await client.callTool({ name: "list_agents", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.agents).toContainEqual({
      name: "human",
      description:
        "delegate to a human — runs outside the slot in their own task list; " +
        "human attention is scarce, delegate only what genuinely needs a human",
      status: "direct",
    });
  } finally {
    await client.close();
  }
});

it("list_agents は review タスクでは、reviewer の assignable_to が空でも、レビュー対象の実行者を direct とマークする(ADR 0013 の decompose 例外と乖離しない — issue #43 / ADR 0014)", async () => {
  t = await bootTidepool({ listAgents: () => [{ name: "navigator", description: "Navigation specialist" }] });
  // 扉を通さずに置く —— 扉の登録は pickup の契機で(ADR 0119 決定2)、レビュー対象が先に slot へ入る
  const reviewed = queueWork(t, "wire the sensor", undefined, "navigator");
  markPickedUp(t.db, reviewed.id, t.clock.now(), "navigator");
  const review = registerTask(
    t.db,
    {
      type: "review",
      title: "RCA for the sensor task",
      purpose: "purpose",
      completion_criteria: "criteria",
      parent_id: reviewed.id,
      assignee: "auditor",
    },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
  await api(t.baseUrl, "POST", `/api/tasks/${review.id}/move`, { after: null });
  await t.clock.advance(HOUR); // review picked up

  const client = await mcpClient(t.mcpBaseUrl, review.id);
  try {
    const result: any = await client.callTool({ name: "list_agents", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    // reviewer profile の assignable_to は常に空(ADR 0013)だが、レビュー対象
    // 自身の実行者への割当は decompose 側で無条件に通る例外(ADR 0013)。
    // list_agents のマークがこの例外を欠くと、実際には direct な割当を
    // needs_approval と誤って報告してしまう。
    expect(payload.agents).toContainEqual({
      name: "navigator",
      description: "Navigation specialist",
      status: "direct",
    });
  } finally {
    await client.close();
  }
});

it("decompose の assignee フィールドの説明文が roster(system prompt)と list_agents への導線になっている(issue #43 / ADR 0014)", async () => {
  // Roster の節を持つ読み手(ADR 0438 決定1 —— 節の無い読み手には節を指さない)
  t = await bootTidepool({ listAgents: () => [{ name: "navigator", description: "Navigation specialist" }], resolveAuthority: () => NAVIGATOR_AUTHORITY });
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "chart a course",
      purpose: "get to port",
      completion_criteria: "docked",
    })
  ).json;
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const { tools } = await client.listTools();
    const decompose = tools.find((tool) => tool.name === "decompose")!;
    const assigneeSchema = (decompose.inputSchema as any).properties.children.items.properties
      .assignee;
    expect(assigneeSchema.description).toMatch(/Roster/);
    expect(assigneeSchema.description).toMatch(/list_agents/);
  } finally {
    await client.close();
  }
});

/** Roster の節を指す2文(ADR 0438 決定1): 節が注入される読み手にだけ出る。 */
const ROSTER_POINTERS = { list_agents: "Your system prompt's own Roster section", assignee: "Your own system prompt's Roster section" };

it("list_agents と decompose の assignee は、Roster の節を持つ読み手にだけ節を指す —— 宛先の無い profile の work・memory_repair・meta-review・主題つきの RCA には指さない(#2512 / ADR 0438 決定1)", async () => {
  t = await bootTidepool({
    listAgents: () => [{ name: "navigator", description: "Navigation specialist" }],
    resolveAuthority: (assignee) => (assignee === "loner" ? { name: "solo", outward_ceiling: "read", guidance: "work alone" } : NAVIGATOR_AUTHORITY),
  });
  const at = t.clock.now();
  const work = registerTask(t.db, { type: "work", title: "chart a course", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  const loner = registerTask(t.db, { type: "work", title: "alone", purpose: "p", completion_criteria: "c", assignee: "loner" }, at, ...HUMAN_WEBUI);
  const repair = registerTask(t.db, { type: "memory_repair", title: "repair", purpose: "p", completion_criteria: "c", parent_id: work.id }, at, ...HUMAN_WEBUI);
  const metaReview = registerTask(t.db, { type: "review", title: "meta", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const subjectRca = auditorRcaOn(t.db, metaReview, at, "fugu");
  const pointers = async (taskId: string) => {
    const client = await mcpClient(t.mcpBaseUrl, taskId);
    try {
      const { tools } = await client.listTools();
      const listAgents = tools.find((tool) => tool.name === "list_agents")!.description!;
      const decompose = tools.find((tool) => tool.name === "decompose");
      const assignee: string | undefined = (decompose?.inputSchema as any)?.properties.children.items.properties.assignee.description;
      return { list_agents: listAgents.includes(ROSTER_POINTERS.list_agents), assignee: assignee?.includes(ROSTER_POINTERS.assignee) };
    } finally {
      await client.close();
    }
  };

  expect(await pointers(work.id)).toEqual({ list_agents: true, assignee: true });
  expect(await pointers(loner.id)).toEqual({ list_agents: false, assignee: false });
  for (const reader of [repair, metaReview, subjectRca]) expect(await pointers(reader.id), reader.title).toEqual({ list_agents: false, assignee: undefined });
});
