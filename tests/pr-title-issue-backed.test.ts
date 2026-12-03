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
  runNow,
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

// ADR 0451 決定10: PR のタイトルは最後の spawn で worker が受け取った版 —— 着地の時点で live のタイトルを読み直さない
it("spawn の後に信頼できない書き手が issue を改題しても、PR の title は worker が spawn で受け取ったタイトルになる", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });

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
  t.github.scriptIssue(49, {
    title: "知らない人が付けた題",
    body: "再現手順: ...",
    comments: [],
    titleRenamed: { by: "stranger", at: "2026-12-02T00:00:00Z" },
    roles: { stranger: "read" },
  });
  commitWork(checkoutOf(t.db, task.id), "issue-fix.txt", "finished\n");

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const res: any = await client.callTool({
    name: "complete_task",
    arguments: { handoff: fullHandoff },
  });
  expect(res.isError ?? false).toBe(false);
  await client.close();
  // 完了した task の承認されていない版は question にならず(着地を止めない、ADR 0451 決定10)、その文面を読む review にも届かない(決定1)
  const [review] = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((row: any) => row.parent_id === task.id && row.type === "review");
  await runNow(t, review.id);
  const reviewer = await mcpClient(t.mcpBaseUrl, review.id);
  const current: any = await reviewer.callTool({ name: "get_current_task", arguments: {} });
  await reviewer.close();
  const { parent } = JSON.parse(current.content[0].text);
  expect(parent.issue).toEqual({ number: 49, state: "unapproved" });
  expect(JSON.stringify(parent)).not.toContain("知らない人が付けた題");
  await completeIntegrationReviews(t, task.id);

  expect(t.github.requests).toHaveLength(1);
  expect(t.github.requests[0]?.title).toBe("ログイン画面のバグ");
});
