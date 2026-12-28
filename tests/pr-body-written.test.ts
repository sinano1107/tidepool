import { afterEach, expect, it, vi } from "vitest";
import { appendEvent } from "../src/events.js";
import type { WorkspaceEntry } from "../src/registry.js";
import { FakeDraftClient } from "./fakes.js";
import {
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  commitWork,
  completeIntegrationReviews,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  makeLandingWorkspace,
  mcpClient,
  registerWork,
  type Tidepool,
  WORKER_SPAWNED,
} from "./harness.js";
import { tempDir } from "./temp-dir.js";

// ADR 0453 決定4〜7 at the server boundary: a landing root of a workspace that declares `pr_body` writes the description of its own PR.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const FORM = { text: "Summary, then evidence." };
const RECORDS = { completion_report: "charted", tree_context: { verification: "read it back" } };
const BODY = "## Summary\n\nCharts the reef. Closes #12\n\n## Evidence\n\nRead it back.";

/** A board on a landing workspace whose registry entry, at every recorded commit, carries `declared`; `now` is what the registry says today. */
async function boot(name: string, declared: Partial<WorkspaceEntry>, now: Partial<WorkspaceEntry> = declared) {
  const { workspace: ws, publish } = await makeLandingWorkspace(name);
  const draftClient = new FakeDraftClient();
  t = await bootTidepool({
    workspace: { ...ws, pr_body: now.pr_body, registry_commit: "a".repeat(40) },
    workspaceEntryAt: () => ({ path: ws.path, repo: ws.repo, ...declared }),
    draftClient,
  });
  return { ws, publish, draftClient };
}

const taskOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json;
const eventsOf = async (id: string): Promise<any[]> => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json;
const openedPayload = (id: string) =>
  vi.waitFor(async () => {
    const opened = (await eventsOf(id)).find((e) => e.kind === "pr_opened");
    expect(opened).toBeDefined();
    return opened.payload;
  });

/** The scripted worker records no spawn, so the setup records the one whose registry commit the completion is checked against. */
const recordSpawn = (id: string) => appendEvent(t.db, { taskId: id, actorId: "fake-worker", origin: "board", payload: WORKER_SPAWNED, at: t.clock.now() });

async function runningRoot() {
  const root = await registerWork(t, "chart the reef");
  await vi.waitFor(async () => expect((await taskOf(root.id)).status).toBe("in_progress"));
  recordSpawn(root.id);
  return root;
}

const runningTask = (is: (row: any) => boolean) =>
  vi.waitFor(async () => {
    const found = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(is);
    expect(found?.status).toBe("in_progress");
    return found;
  });

const withBody = (pr_body: string | undefined) => (pr_body === undefined ? RECORDS : { ...RECORDS, pr_body });

async function complete(id: string, pr_body?: string) {
  const result = await callAsTask(t, id, "complete_task", withBody(pr_body));
  return { refused: result.isError ?? false, text: result.content[0].text };
}

async function completionInputs(id: string) {
  const client = await mcpClient(t.mcpBaseUrl, id);
  try {
    return Object.keys((await client.listTools()).tools.find(({ name }) => name === "complete_task")!.inputSchema.properties!);
  } finally {
    await client.close();
  }
}

const startWork = (id: string) => api(t.baseUrl, "POST", `/api/tasks/${id}/start-work`, {});
const completeByHand = (id: string, pr_body?: string) => api(t.baseUrl, "POST", `/api/tasks/${id}/complete`, withBody(pr_body));

it("a landing root with content is refused without pr_body, and the PR it opens carries the body it wrote before the board's footer", async () => {
  await boot("written", { pr_body: FORM }, {});
  const root = await runningRoot();
  commitWork(checkoutOf(t.db, root.id), "chart.txt", "reef\n");

  expect(await completionInputs(root.id)).toEqual(["completion_report", "tree_context", "pr_body"]);
  expect(await complete(root.id)).toEqual({ refused: true, text: expect.stringContaining("completion requires: pr_body") });
  expect(await complete(root.id, BODY)).toMatchObject({ refused: false });
  expect((await taskOf(root.id)).pr_body).toBe(BODY);
  await completeIntegrationReviews(t, root.id);

  expect(t.github.requests).toHaveLength(1);
  const { body } = t.github.requests[0]!;
  expect(body).toContain("## Summary\n\nCharts the reef. Closes <code>#12</code>\n\n## Evidence\n\nRead it back.\n\nThis PR was opened by the tidepool board");
  expect(body.startsWith("## Summary")).toBe(true);
  expect(body).not.toContain("## Completion report");
  expect(await openedPayload(root.id)).not.toHaveProperty("pr_body_fallback");
});

it("a root whose content is already on the protected branch completes without pr_body, and if it lands with content after all, the PR falls back to the rendered body and says so", async () => {
  const { ws, publish } = await boot("fallback", { pr_body: FORM });
  const root = await runningRoot();
  commitWork(checkoutOf(t.db, root.id), "chart.txt", "reef\n");
  publish("chart.txt", "reef\n", "chart the reef elsewhere");
  // the board fetches the protected branch when a human starts other work there
  expect((await startWork((await registerWork(t, "sound the depths myself", undefined, "human")).id)).status).toBe(200);
  // the protected branch drops the same change before the board fetches it again
  const elsewhere = await tempDir("tidepool-fallback-");
  git(elsewhere, "clone", "--quiet", ws.repo!, ".");
  git(elsewhere, "rm", "--quiet", "chart.txt");
  git(elsewhere, "commit", "-m", "drop the chart");
  git(elsewhere, "push", "--quiet", "origin", "main");

  expect(await complete(root.id)).toMatchObject({ refused: false });
  await runningTask((row) => row.parent_id === root.id && row.type === "review");
  await completeIntegrationReviews(t, root.id);

  expect(await openedPayload(root.id)).toMatchObject({ pr_body_fallback: true });
  expect(t.github.requests[0]?.body).toContain("## Completion report\n\ncharted\n\n## Verification\n\nread it back");
});

it("a root with no content completes without pr_body", async () => {
  await boot("nothing-to-land", { pr_body: FORM });
  const root = await runningRoot();

  expect(await complete(root.id)).toMatchObject({ refused: false });
});

it.each<[string, Partial<WorkspaceEntry>]>([
  ["whose workspace declares no pr_body", {}],
  ["of a purely-local workspace", { pr_body: FORM, repo: undefined }],
])("a root %s takes no pr_body and completes with content", async (_case, declared) => {
  await boot("not-asked", declared);
  const root = await runningRoot();
  commitWork(checkoutOf(t.db, root.id), "chart.txt", "reef\n");

  expect(await completionInputs(root.id)).toEqual(["completion_report", "tree_context"]);
  expect(await complete(root.id)).toMatchObject({ refused: false });
});

it("a child takes no pr_body", async () => {
  await boot("child-not-asked", { pr_body: FORM });
  const root = await runningRoot();
  await callAsTask(t, root.id, "decompose", { reason: "split", children: [{ title: "slice", purpose: "p", completion_criteria: "c" }] });
  const slice = await runningTask((row) => row.title === "slice");
  recordSpawn(slice.id);

  expect(await completionInputs(slice.id)).toEqual(["completion_report", "tree_context"]);
});

it("a human landing root's door requires pr_body once its workbench has content, before taking anything in, and accepts it", async () => {
  await boot("by-hand", { pr_body: FORM });
  const root = await registerWork(t, "chart it myself", undefined, "human");
  const { path } = (await startWork(root.id)).json;
  commitWork(path, "chart.txt", "reef\n");

  expect((await taskOf(root.id)).pr_body_form).toEqual(FORM);
  expect(await completeByHand(root.id)).toMatchObject({ status: 409, json: { error: "completion requires: pr_body" } });
  expect((await eventsOf(root.id)).map(({ kind }) => kind)).not.toContain("workbench_taken_in");
  expect(await completeByHand(root.id, BODY)).toMatchObject({ status: 200, json: { status: "done", pr_body: BODY } });
});

it("a human root with nothing to land completes without pr_body", async () => {
  await boot("by-hand-empty", { pr_body: FORM });
  const root = await registerWork(t, "look at it myself", undefined, "human");
  expect((await startWork(root.id)).status).toBe(200);

  expect((await completeByHand(root.id)).status).toBe(200);
});

it("a human task whose workspace declares no pr_body is refused one", async () => {
  await boot("by-hand-undeclared", {});
  const task = await registerWork(t, "look at it myself", undefined, "human");

  expect((await taskOf(task.id))).not.toHaveProperty("pr_body_form");
  expect(await completeByHand(task.id, BODY)).toMatchObject({ status: 409, json: { error: expect.stringContaining("takes no pr_body") } });
});

it("the completion draft of a human landing root covers the PR body, giving the model the declared skill's text from the protected branch", async () => {
  const { ws, publish, draftClient } = await boot("drafted", { pr_body: { skill: "pr" } });
  publish(".claude/skills/pr/SKILL.md", "---\nname: pr\n---\nSummary, then evidence.\n", "add the pr skill");
  git(ws.path, "fetch", "--quiet", "origin");
  const root = await registerWork(t, "chart it myself", undefined, "human");
  expect((await startWork(root.id)).status).toBe(200);
  const draft = () => api(t.baseUrl, "POST", `/api/tasks/${root.id}/complete/draft`, { dump: "charted it" });

  draftClient.scriptCompletionDraft(RECORDS);
  expect(await draft()).toMatchObject({ status: 200, json: { missing: ["pr_body"] } });
  draftClient.scriptCompletionDraft(withBody(BODY));
  expect(await draft()).toMatchObject({ status: 200, json: { pr_body: BODY, missing: [] } });
  expect(draftClient.prBodyForms).toEqual(["Summary, then evidence.\n", "Summary, then evidence.\n"]);
  expect((await taskOf(root.id)).pr_body).toBeNull();
});
