import { afterEach, expect, it, vi } from "vitest";
import { renderTreeContext } from "../src/completion-records.js";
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
  STORED_TREE_CONTEXT,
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

const NOTICE =
  "This PR was opened by the tidepool board after the task completed. The description above was written before PR promotion, " +
  "so it does not reflect landing state (push / PR / merge).";

/** 子を1つ先に完了させた根を着地させ、根の保存した木の文脈を STORED_TREE_CONTEXT に差し替えてから PR を開かせる。返すのは根と PR 本文。 */
async function landRootAfterChild(issueNumber?: number) {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws, registryCandidates: { assignees: ["fake-worker"], builtIns: [], workspaces: [ws.name], icons: { "fake-worker": "🦀" } } });
  const content = issueNumber === undefined
    ? { title: "fix login", purpose: "p", completion_criteria: "c" }
    : { github_issue_number: issueNumber, issue_repo: issueRepoOf(ws) };
  const root = registerTask(t.db, { type: "work", workspace: ws.name, ...content }, t.clock.now(), ...HUMAN_WEBUI);
  if (issueNumber !== undefined) t.github.scriptIssue(issueNumber, { title: "ログイン画面のバグ", body: "再現手順: ...", comments: [] });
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

  expect(t.github.requests).toHaveLength(1);
  return { root, body: t.github.requests[0]?.body ?? "" };
}

// ADR 0453 決定6・7: 根自身の保存した記録 → 定型フッタ → `Closes #N` → 帰属の段落。根より先に完了した子の完了報告は載らない
it("着地で開く PR の本文は、根自身の完了報告と保存した欄名の木の文脈、定型フッタ、Closes、帰属の段落の順に並ぶ", async () => {
  const { root, body } = await landRootAfterChild(49);

  expect(body).toBe(
    `## Completion report\n\ndone as specified\n\n${renderTreeContext(STORED_TREE_CONTEXT)}\n\n${NOTICE}\n\nCloses #49\n\n🦀 fake-worker · task ${root.id} · tidepool`,
  );
  expect(body).not.toContain("child report marker");
  expect(body).not.toContain("stale handoff doc");
});

it("issue の無い根の PR 本文は Closes の行を持たない", async () => {
  const { body } = await landRootAfterChild();

  expect(body).not.toContain("Closes");
});
