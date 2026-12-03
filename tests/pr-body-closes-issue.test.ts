import { afterEach, expect, it, vi } from "vitest";
import { issueRepoOf, registerTask } from "../src/tasks.js";
import {
  api,
  bootTidepool,
  checkoutOf,
  commitWork,
  completeIntegrationReviews,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  makeLandingWorkspace,
  mcpClient,
  type Tidepool,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const fullHandoff = {
  outcome: "done as specified",
  deliverables: "notes.txt on the task branch",
  decision_refs: "none",
  dead_ends: "none",
  resume_context: "none needed",
  known_issues: "none",
};

/** 2つのテストが共有する「issue参照タスクを complete_task で完了させる」下ごしらえ
 *  (issue #303 の /ponytail-review 指摘: セットアップの重複を1箇所に)。 */
async function completeIssueBackedTask(handoff: Record<string, string> = fullHandoff) {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  const t = await bootTidepool({ workspace: ws });

  const task = registerTask(
    t.db,
    { type: "work", workspace: ws.name, github_issue_number: 49, issue_repo: issueRepoOf(ws) },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );

  t.github.scriptIssue(49, {
    title: "ログイン画面のバグ",
    body: "再現手順: ...",
    comments: [],
  });

  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "issue-fix.txt", "finished\n");

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const { tools } = await client.listTools();
  const res: any = await client.callTool({ name: "complete_task", arguments: { handoff } });
  await client.close();
  await completeIntegrationReviews(t, task.id);

  return { t, task, res, tools };
}

it("issue参照タスクの complete_task 成立後、PR body の末尾に空行区切りで `Closes #N` が付与される(issue #49, ADR 0016 設計点7)", async () => {
  const { t: booted, res } = await completeIssueBackedTask();
  t = booted;
  expect(res.isError ?? false).toBe(false);

  expect(t.github.requests).toHaveLength(1);
  const body = t.github.requests[0]?.body ?? "";
  expect(body.endsWith("\n\nCloses #49")).toBe(true);
  expect(body).toContain("notes.txt on the task branch");
});

it("PR body は handoff の直後・`Closes #N` の直前に盤面の定型フッタを挟み、フッタは PR 番号を含まない。complete_task の description にも同じ指針が乗る(issue #303)", async () => {
  // known_issues(HANDOFF_FIELDS の最後のフィールド)を他と被らない値にして、
  // 「handoff 全体の直後」を正確に指す marker にする — 途中のフィールド
  // (deliverables 等)を marker にすると、その後続フィールドまで
  // フッタとして誤判定してしまう(/ponytail-review 指摘)。
  const footerHandoff = { ...fullHandoff, known_issues: "flaky login redirect on slow network" };
  const { t: booted, task, res, tools } = await completeIssueBackedTask(footerHandoff);
  t = booted;
  expect(res.isError ?? false).toBe(false);

  const completeTaskTool = tools.find((tool) => tool.name === "complete_task")!;
  expect(completeTaskTool.description).toMatch(/resume_context/);
  expect(completeTaskTool.description).toMatch(/push/i);
  expect(completeTaskTool.description).toMatch(/(merge|land)/i);

  const body = t.github.requests[0]?.body ?? "";
  const marker = footerHandoff.known_issues;
  const handoffEnd = body.indexOf(marker) + marker.length;
  const closesStart = body.indexOf("Closes #49");
  const footer = body.slice(handoffEnd, closesStart);
  expect(footer).toMatch(/board/i);
  expect(footer).not.toMatch(/#\d/);

  const stored = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json;
  expect(stored.handoff_doc).toContain(marker);
  expect(stored.handoff_doc).not.toContain("opened by the tidepool board");
});

// ADR 0450 決定3 / spec #4077: 盤面が書く文は一通りに帰属させる —— 着地の PR 本文も、定型フッタの後・`Closes #N` の前に、着地する task の
// executor(icon と名前)と task を名指す段落を持つ
it("PR body は盤面の定型フッタの後、`Closes #N` の前に、着地する task の executor の icon と名前と task id を名指す帰属の段落を持つ", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws, registryCandidates: { assignees: ["fake-worker"], builtIns: [], workspaces: [ws.name], icons: { "fake-worker": "🦀" } } });
  const task = registerTask(t.db, { type: "work", workspace: ws.name, github_issue_number: 49, issue_repo: issueRepoOf(ws) }, t.clock.now(), ...HUMAN_WEBUI);
  t.github.scriptIssue(49, { title: "ログイン画面のバグ", body: "再現手順: ...", comments: [] });
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "issue-fix.txt", "finished\n");

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: { handoff: fullHandoff } });
  await client.close();
  await completeIntegrationReviews(t, task.id);

  const body = t.github.requests[0]?.body ?? "";
  expect(body.endsWith(`after the task completed. The handoff doc above was written by the worker before PR promotion, so it does not reflect landing state (push / PR / merge).\n\n🦀 fake-worker · task ${task.id} · tidepool\n\nCloses #49`)).toBe(true);
});

it("通常タスク(github_issue_number なし)の complete_task 成立後、PR body に Closes 行は付与されない", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });

  const task = registerTask(
    t.db,
    {
      type: "work",
      workspace: ws.name,
      title: "notes.txt を整える",
      purpose: "整理",
      completion_criteria: "notes.txt が整っていること",
    },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );

  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "notes.txt", "finished\n");

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const res: any = await client.callTool({
    name: "complete_task",
    arguments: { handoff: fullHandoff },
  });
  expect(res.isError ?? false).toBe(false);
  await client.close();
  await completeIntegrationReviews(t, task.id);

  expect(t.github.requests).toHaveLength(1);
  expect(t.github.requests[0]?.body).not.toContain("Closes");
});
