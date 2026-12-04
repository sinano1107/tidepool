import { afterEach, expect, it, vi } from "vitest";
import { completeTask, getTask, issueRepoOf, registerTask } from "../src/tasks.js";
import {
  bootTidepool,
  checkoutOf,
  commitWork,
  completeIntegrationReviews,
  divergeOldCompletionRecords,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  makeLandingWorkspace,
  mcpClient,
  STORED_TREE_CONTEXT_RENDERED,
  type Tidepool,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const completion = {
  completion_report: "done as specified",
  tree_context: { verification: "checked the report contents", known_issues: "notes.txt on the task branch" },
};

// ADR 0453 決定6: 着地の PR 本文は根自身の保存した記録から組む —— 根より先に完了した子の完了報告は載らない。並びは tests/pr-body.test.ts
it("着地で開く PR の本文は、根自身の完了報告と保存した欄名の木の文脈を持ち、先に完了した子の完了報告を持たない", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const root = registerTask(t.db, { type: "work", workspace: ws.name, github_issue_number: 49, issue_repo: issueRepoOf(ws) }, t.clock.now(), ...HUMAN_WEBUI);
  t.github.scriptIssue(49, { title: "ログイン画面のバグ", body: "再現手順: ...", comments: [] });
  const child = registerTask(t.db, { type: "work", title: "slice", purpose: "p", completion_criteria: "c", parent_id: root.id }, t.clock.now(), ...HUMAN_WEBUI);
  completeTask(t.db, getTask(t.db, child.id)!, { ...completion, completion_report: "child report marker" }, "fake-worker", t.clock.now(), "worker");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, root.id), "issue-fix.txt", "finished\n");

  const client = await mcpClient(t.mcpBaseUrl, root.id);
  const result = await client.callTool({ name: "complete_task", arguments: completion });
  expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);
  await client.close();
  divergeOldCompletionRecords(t.db, root.id);
  await completeIntegrationReviews(t, root.id);

  const body = t.github.requests[0]?.body ?? "";
  expect(body).toContain(`## Completion report\n\ndone as specified\n\n${STORED_TREE_CONTEXT_RENDERED}`);
  expect(body).not.toContain("child report marker");
  expect(body).not.toContain("stale handoff doc");
});
