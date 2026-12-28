import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadRegistry, workspaceEntryAt } from "../src/registry.js";
import { loadRegistryOrStop } from "../src/registry-unreadable.js";
import { resolveExecutionWorkspace, type WorkspaceConfig } from "../src/workspace.js";
import { updateWorkspace } from "../src/workspace-create.js";
import {
  api,
  bootClaudeOn,
  callAsTask,
  claudeSpawnOf,
  GIT_FIXTURE_TEST_TIMEOUT,
  makeWorkspace,
  managementMcpClient,
  mcpClient,
  questions,
  registerWork,
  type Tidepool,
} from "./harness.js";
import { setWorkspaceEntry, TEST_BOARD_HOME } from "./registry-fixture.js";

// ADR 0453 決定4・5 at the server boundary: which declaration a completion is checked against, and what an invalid one stops. What a valid
// declaration is stays with tests/tree-context-declaration.test.ts.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const PROOF = { name: "proof", title: "Proof of work", required: true, guide: "What you ran and saw." };
const GOTCHAS = { name: "gotchas", title: "Gotchas", required: false, guide: "What surprised you." };
const SOURCES = { name: "sources", title: "Sources", required: true, guide: "What you read." };

/** A board wired to its registry the way the composition root wires one, whose workspace declares `declared`. */
async function bootDeclaring(name: string, declared: unknown, entryAt = workspaceEntryAt) {
  const ws: WorkspaceConfig = await makeWorkspace(name);
  const entries = JSON.stringify({ [ws.name]: { path: ws.path, tree_context: declared } });
  const source = () => ({ dir: board.registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME });
  const board: Awaited<ReturnType<typeof bootClaudeOn>> = await bootClaudeOn(ws, {
    registryFiles: { "workspaces.yaml": entries },
    resolveWorkspace: (task) => resolveExecutionWorkspace(loadRegistryOrStop(t.db, source(), t.clock), ws.name, task, join(t.dir, "workspaces")),
    workspaceEntryAt: (commit, workspace) => entryAt(board.registryDir, commit, workspace),
    workspaceAdmin: { update: (input) => updateWorkspace(input, { registry: source(), db: t.db, clock: t.clock, workspacesBaseDir: join(t.dir, "workspaces") }) },
  });
  t = board.t;
  return { ...board, ws, declare: (value: unknown) => setWorkspaceEntry(board.registryDir, ws.name, "tree_context", value) };
}

const taskOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json;
const stops = async () => (await questions(t)).filter((q: any) => q.question_quarantine_kind === "workspaceDeclaration" && q.status === "todo");

it("a declaration the registry write refuses is a 400 and a tool error, each with the reason, and a valid one is a 200", async () => {
  const { ws } = await bootDeclaring("declared-at-the-doors", [PROOF]);

  const refused = await api(t.baseUrl, "PATCH", `/api/workspaces/${ws.name}`, { tree_context: [] });
  expect([refused.status, refused.json.error]).toEqual([400, expect.stringContaining("the list is empty")]);
  const client = await managementMcpClient(t.baseUrl);
  try {
    const viaMcp: any = await client.callTool({ name: "update_workspace", arguments: { name: ws.name, tree_context: [GOTCHAS] } });
    expect([viaMcp.isError, viaMcp.content[0].text]).toEqual([true, expect.stringContaining("no field is required")]);
  } finally {
    await client.close();
  }
  expect((await api(t.baseUrl, "PATCH", `/api/workspaces/${ws.name}`, { tree_context: [SOURCES] })).status).toBe(200);
});

// The MCP surface does not know the Harness that calls it, so this schema is the one a Codex session receives too.
it("complete_task takes the fields declared at spawn, whatever the registry says since, and readers keep the titles they were written under", async () => {
  const { proc, declare } = await bootDeclaring("declared-at-spawn", [PROOF, GOTCHAS]);
  const task = await registerWork(t, "chart the reef");
  await vi.waitFor(() => expect(claudeSpawnOf(proc, task.id)).toBeDefined());
  declare([SOURCES, { ...PROOF, title: "Renamed since" }]);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const tool = (await client.listTools()).tools.find(({ name }) => name === "complete_task")!;
    expect(tool.description).toContain("tree_context with proof and");
    expect(tool.inputSchema.properties!.tree_context).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: { proof: { type: "string", description: PROOF.guide }, gotchas: { type: "string", description: GOTCHAS.guide } },
    });
    expect(Object.keys((tool.inputSchema.properties!.tree_context as any).properties)).toEqual(["proof", "gotchas"]);
  } finally {
    await client.close();
  }

  const complete = (tree_context: object) => callAsTask(t, task.id, "complete_task", { completion_report: "charted", tree_context });
  const missing: any = await complete({ gotchas: "the current turns at noon" });
  expect([missing.isError, missing.content[0].text]).toEqual([true, expect.stringContaining("completion requires: proof")]);
  expect(((await complete({ proof: "read it back", sources: "the old chart" })) as any).isError).toBe(true);
  const done: any = await complete({ gotchas: "the current turns at noon", proof: "read it back" });
  expect(done.isError ?? false, JSON.stringify(done.content)).toBe(false);
  proc.emitExitAt(proc.calls.length - 1, 0, null);

  expect((await taskOf(task.id)).tree_context).toEqual([
    { name: "proof", title: "Proof of work", text: "read it back" },
    { name: "gotchas", title: "Gotchas", text: "the current turns at noon" },
  ]);
  // the completion review runs under the newer declaration and reads the record with its own titles
  const review = await vi.waitFor(async () => {
    const found = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((row: any) => row.parent_id === task.id && row.type === "review");
    expect(found?.status).toBe("in_progress");
    return found;
  });
  const read: any = await callAsTask(t, review.id, "get_current_task", {});
  expect(JSON.parse(read.content[0].text).parent.tree_context).toBe("## Proof of work\n\nread it back\n\n## Gotchas\n\nthe current turns at noon");
});

it("while the declaration recorded at spawn cannot be read, tools/list still lists every tool, and complete_task reclaims the session", async () => {
  const { proc } = await bootDeclaring("unreadable-at-completion", [PROOF], () => {
    throw new Error("fatal: bad object");
  });
  const task = await registerWork(t, "chart the reef");
  await vi.waitFor(() => expect(claudeSpawnOf(proc, task.id)).toBeDefined());

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(expect.arrayContaining(["get_current_task", "complete_task", "escalate"]));
  } finally {
    await client.close();
  }
  const over: any = await callAsTask(t, task.id, "complete_task", { completion_report: "charted", tree_context: { proof: "read it back" } });
  expect([over.isError, over.content[0].text]).toEqual([true, expect.stringMatching(/^this session is over/)]);
  expect((await questions(t)).map(({ title, purpose }: any) => [title, purpose])).toEqual([["complete_task failed: chart the reef", expect.stringContaining("fatal: bad object")]]);
});

it("an invalid declaration found on read stops the pair with one question, not the registry, and recheck releases it once it is fixed", async () => {
  const { proc, declare, registryDir } = await bootDeclaring("invalid-on-read", [GOTCHAS]);
  const task = await registerWork(t, "chart the reef");
  await vi.waitFor(async () => expect(await stops()).toHaveLength(1));
  const [stop] = await stops();

  expect(stop.purpose).toContain("no field is required");
  expect(stop.question_items[0].options).toEqual(["recheck"]);
  expect(claudeSpawnOf(proc, task.id)).toBeUndefined();
  const waiting = (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.find((row: any) => row.id === task.id);
  expect(waiting).toMatchObject({ status: "skipped", waiting_on: [{ quarantine: "workspaceDeclaration", agent: "deckhand", workspace: "invalid-on-read" }] });
  expect((await questions(t)).some((q: any) => q.question_quarantine_kind === "registryUnreadable")).toBe(false);
  expect(loadRegistry(registryDir, "purely-local").agents.deckhand).toBeDefined();

  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${stop.id}/answer`, { answers: ["recheck"] });
  expect(await answer()).toMatchObject({ status: 409, json: { error: expect.stringContaining("no field is required") } });
  declare([PROOF]);
  expect((await answer()).status).toBe(200);
  await vi.waitFor(() => expect(claudeSpawnOf(proc, task.id)).toBeDefined());
  expect(await stops()).toHaveLength(0);
});

it("a human's completion is checked against the declaration of the commit start_work recorded, and the task read lists its fields", async () => {
  const { declare } = await bootDeclaring("declared-at-start-work", [PROOF, GOTCHAS]);
  const task = await registerWork(t, "chart it myself", undefined, "human");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/start-work`, {})).status).toBe(200);
  declare([SOURCES]);

  expect((await taskOf(task.id)).tree_context_fields).toEqual([PROOF, GOTCHAS]);
  const complete = (tree_context: object) => api(t.baseUrl, "POST", `/api/tasks/${task.id}/complete`, { completion_report: "charted", tree_context });
  expect(await complete({ gotchas: "fog" })).toMatchObject({ status: 409, json: { error: "completion requires: proof" } });
  expect(await complete({ proof: "read it back", sources: "the old chart" })).toMatchObject({ status: 409, json: { error: expect.stringContaining("no field sources") } });

  expect(await complete({ proof: "read it back" })).toMatchObject({ status: 200, json: { tree_context: [{ name: "proof", title: "Proof of work", text: "read it back" }] } });
});

it("start_work refuses an invalid declaration, and a human task without a branch still closes in one tap", async () => {
  const { declare } = await bootDeclaring("invalid-at-start-work", []);
  const task = await registerWork(t, "chart it myself", undefined, "human");

  expect((await taskOf(task.id)).tree_context_fields).toBeNull();
  expect(await api(t.baseUrl, "POST", `/api/tasks/${task.id}/start-work`, {})).toMatchObject({ status: 409, json: { error: expect.stringContaining("the list is empty") } });
  expect((await taskOf(task.id)).started).toBe(false);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/complete`, {})).status).toBe(200);

  declare([PROOF]);
  const next = await registerWork(t, "chart the next one", undefined, "human");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${next.id}/start-work`, {})).status).toBe(200);
});
