import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { listAgentViews } from "../src/agent-create.js";
import { workspaceEntryAt } from "../src/registry.js";
import { loadRegistryOrStop } from "../src/registry-unreadable.js";
import { resolveExecutionWorkspace } from "../src/workspace.js";
import { updateWorkspace } from "../src/workspace-create.js";
import {
  api,
  bootClaudeOn,
  claudeSpawnOf,
  GIT_FIXTURE_TEST_TIMEOUT,
  makeRemoteBackedWorkspace,
  makeWorkspace,
  managementMcpClient,
  mcpClient,
  questions,
  registerWork,
  type Tidepool,
} from "./harness.js";
import { setWorkspaceEntry, TEST_BOARD_HOME } from "./registry-fixture.js";

// ADR 0453 決定5 at the server boundary: the form of the PR bodies a workspace declares reaches its landing roots, and one that cannot be
// used stops the pair. What a valid declaration is and which task is given the form stay with tests/pr-body-declaration.test.ts.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

/** A board wired to its registry the way the composition root wires one, whose workspace declares `pr_body` and, unless `local`, a remote. */
async function bootDeclaring(name: string, pr_body: unknown, { local = false } = {}) {
  const { workspace: ws, publish } = local ? { workspace: await makeWorkspace(name), publish: undefined } : await makeRemoteBackedWorkspace(name);
  const source = () => ({ dir: board.registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME });
  const board: Awaited<ReturnType<typeof bootClaudeOn>> = await bootClaudeOn(ws, {
    registryFiles: { "workspaces.yaml": JSON.stringify({ [ws.name]: { path: ws.path, repo: ws.repo, pr_body } }) },
    resolveWorkspace: (task) => resolveExecutionWorkspace(loadRegistryOrStop(t.db, source(), t.clock), ws.name, task, join(t.dir, "workspaces")),
    workspaceEntryAt: (commit, workspace) => workspaceEntryAt(board.registryDir, commit, workspace),
    workspaceAdmin: { update: (input) => updateWorkspace(input, { registry: source(), db: t.db, clock: t.clock, workspacesBaseDir: join(t.dir, "workspaces") }) },
    agentAdmin: { list: () => listAgentViews({ db: t.db, clock: t.clock, registry: source() }) },
  });
  t = board.t;
  return { ...board, ws, publish, declare: (value: unknown) => setWorkspaceEntry(board.registryDir, ws.name, "pr_body", value) };
}

type Board = Awaited<ReturnType<typeof bootDeclaring>>;

/** The system prompt the Claude spawn of `taskId` was given. */
async function promptOf(proc: Board["proc"], taskId: string): Promise<string> {
  const { args } = await vi.waitFor(() => {
    const call = claudeSpawnOf(proc, taskId);
    expect(call).toBeDefined();
    return call!;
  });
  return readFileSync(args[args.indexOf("--append-system-prompt-file") + 1]!, "utf8");
}

const stops = async (kind: string) => (await questions(t)).filter((q: any) => q.question_quarantine_kind === kind && q.status === "todo");

it("the declared text reaches a landing root's system prompt as written", async () => {
  const { proc } = await bootDeclaring("text-form", { text: "Summary, then evidence." });
  const root = await registerWork(t, "chart the reef");

  expect(await promptOf(proc, root.id)).toMatch(/## PR body\n\n.*text-form declares:\n\nSummary, then evidence\.$/);
});

it("a task given no form has no PR body section in its prompt and no pr_body input in complete_task", async () => {
  const { proc } = await bootDeclaring("local-form", { text: "Summary, then evidence." }, { local: true });
  const root = await registerWork(t, "chart the reef");

  expect(await promptOf(proc, root.id)).not.toContain("## PR body");
  const client = await mcpClient(t.mcpBaseUrl, root.id);
  try {
    const tool = (await client.listTools()).tools.find(({ name }) => name === "complete_task")!;
    expect(Object.keys(tool.inputSchema.properties!)).toEqual(["completion_report", "tree_context"]);
  } finally {
    await client.close();
  }
});

it("a skill the checkout does not have stops the pair with one question, and recheck releases it once the skill is merged", async () => {
  const { proc, publish } = await bootDeclaring("missing-form", { skill: "pr" });
  const root = await registerWork(t, "chart the reef");
  await vi.waitFor(async () => expect(await stops("skillInjection")).toHaveLength(1));
  const [stop] = await stops("skillInjection");

  expect(stop.purpose).toContain("You can also edit pr_body of missing-form in the registry's workspaces.yaml.");
  expect(claudeSpawnOf(proc, root.id)).toBeUndefined();
  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${stop.id}/answer`, { answers: ["recheck"] });
  expect((await answer()).status).toBe(409);

  publish!(".claude/skills/pr/SKILL.md", "---\nname: pr\n---\nSummary, then evidence.\n", "add the pr skill");
  expect((await answer()).status).toBe(200);
  expect(await promptOf(proc, root.id)).toContain("its skill pr (.claude/skills/pr/SKILL.md):\n\nSummary, then evidence.\n");
  expect(await stops("skillInjection")).toHaveLength(0);
});

it("an invalid pr_body found on read stops the pair, and recheck names what is still wrong until it is fixed", async () => {
  const { proc, declare } = await bootDeclaring("invalid-form", {});
  const root = await registerWork(t, "chart the reef");
  await vi.waitFor(async () => expect(await stops("workspaceDeclaration")).toHaveLength(1));
  const [stop] = await stops("workspaceDeclaration");

  expect(stop.purpose).toContain("Its pr_body is invalid: it names neither skill nor text");
  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${stop.id}/answer`, { answers: ["recheck"] });
  expect(await answer()).toMatchObject({ status: 409, json: { error: expect.stringContaining("the pr_body of workspace invalid-form is still invalid") } });
  declare({ text: "Summary." });
  expect((await answer()).status).toBe(200);
  await promptOf(proc, root.id);
});

it("a pr_body the registry write refuses is a 400 and a tool error, each with the reason, and a valid one is a 200", async () => {
  const { ws } = await bootDeclaring("form-at-the-doors", { text: "Summary." });

  const refused = await api(t.baseUrl, "PATCH", `/api/workspaces/${ws.name}`, { pr_body: { skill: "pr", text: "x" } });
  expect([refused.status, refused.json.error]).toEqual([400, expect.stringContaining("names both skill and text")]);
  const client = await managementMcpClient(t.baseUrl);
  try {
    const viaMcp: any = await client.callTool({ name: "update_workspace", arguments: { name: ws.name, pr_body: {} } });
    expect([viaMcp.isError, viaMcp.content[0].text]).toEqual([true, expect.stringContaining("names neither skill nor text")]);
  } finally {
    await client.close();
  }
  expect((await api(t.baseUrl, "PATCH", `/api/workspaces/${ws.name}`, { pr_body: { skill: "pr" } })).status).toBe(200);
});
