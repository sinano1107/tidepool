import { expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { type GitHubVerbReach, gitHubVerbCalls, githubVerbSurface, readGitHubVerb } from "../src/github-verbs.js";
import { registerTask } from "../src/tasks.js";
import { FakeGitHubClient } from "./fakes.js";
import { HUMAN_WEBUI, markPickedUp } from "./harness.js";

// ADR 0450 決定2 の床: 伏せた場面の verb は、面を通らずに届いた呼び出しも執行の手前で拒む。盤面境界では伏せた verb は登録されず、
// 呼べば MCP の SDK が知らない tool として断るので、床はこの seam でだけ見える。
const NOW = new Date("2026-12-03T00:00:00.000Z");
const DECLARED = { name: "widget", path: "/workspaces/widget", repo: "https://github.com/acme/widget.git" };
const REACH: GitHubVerbReach = { requested: ["gh_issue_list", "gh_issue_view"], ceiling: "read", workspace: DECLARED, identity: true };

// 伏せた記録(spawn に残る値)は要求 ∩ 上限が verb を出すときだけ —— 上限が届かないのは伏せたのではない
it.each([
  ["workspace に宣言の repo が無い", { workspace: { name: "widget", path: "/workspaces/widget" } }, false, "no_declared_repo"],
  ["盤面に GitHub 身元が無い", { identity: false }, false, "no_github_identity"],
  ["issue に連動した木の記録の repo が今の宣言と食い違う", {}, true, "issue_repo_mismatch"],
  ["役か外向きの上限が届かない", { ceiling: "none" }, false, undefined],
] as const)("%s とき、読みの verb は GitHub を読まずに拒み、拒んだ呼び出しを記録する", async (_, reach, drifted, reason) => {
  const db = openDb(":memory:");
  const parent = drifted
    ? registerTask(db, { type: "work", workspace: "widget", github_issue_number: 49, issue_repo: "acme/old", assignee: HUMAN_ACTOR_ID }, NOW, ...HUMAN_WEBUI)
    : undefined;
  const task = registerTask(
    db,
    { type: "work", title: "t", purpose: "p", completion_criteria: "c", ...(parent ? { parent_id: parent.id, decompose_reason: "split" } : { workspace: "widget" }) },
    NOW,
    ...HUMAN_WEBUI,
  );
  const session = markPickedUp(db, task.id, NOW);
  const github = new FakeGitHubClient();

  const read = readGitHubVerb(db, task, () => ({ ...REACH, ...reach }), github, session, { verb: "gh_issue_list", args: {} }, () => NOW);

  expect(githubVerbSurface(db, task, { ...REACH, ...reach })).toEqual({
    verbs: [],
    ...(reason !== undefined && { hidden: { verbs: ["gh_issue_list", "gh_issue_view"], reason } }),
  });
  await expect(read).rejects.toThrow(DomainError);
  await expect(read).rejects.toThrow("gh_issue_list is not available in this session");
  expect(github.issueSearches).toEqual([]);
  expect(gitHubVerbCalls(db, task.id)).toMatchObject([{ session_id: session, verb: "gh_issue_list", arguments: {}, outcome: "refused" }]);
});

// ADR 0450 決定3: 読みも1呼び出し1行 —— verb・受けた引数・結末を task と session に付けて残す。agent に直せない失敗は記録してから
// そのまま投げる(回収は呼び手、ADR 0424 決定2)
it("読みの verb の呼び出しは、成功・拒否・直せない失敗のどれも、verb と受けた引数と結末を task と session に付けて1行ずつ残す", async () => {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", workspace: "widget", title: "t", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const session = markPickedUp(db, task.id, NOW);
  const github = new FakeGitHubClient();
  github.scriptIssue(12, { title: "parser bug", body: "steps", comments: [] });
  const read = (input: Parameters<typeof readGitHubVerb>[5]) => readGitHubVerb(db, task, () => REACH, github, session, input, () => NOW);

  await read({ verb: "gh_issue_list", args: { search: "parser", state: "all" } });
  await read({ verb: "gh_issue_view", args: { number: 12 } });
  await expect(read({ verb: "gh_issue_view", args: { number: 9999 } })).rejects.toThrow(DomainError);
  github.scriptIssueListFailure(new Error("GitHub is down"));
  const down = await read({ verb: "gh_issue_list", args: {} }).catch((err: unknown) => err);
  expect(down).toBeInstanceOf(Error);
  expect(down).not.toBeInstanceOf(DomainError);

  expect(gitHubVerbCalls(db, task.id)).toEqual([
    { session_id: session, verb: "gh_issue_list", arguments: { search: "parser", state: "all" }, outcome: "ok", detail: null },
    { session_id: session, verb: "gh_issue_view", arguments: { number: 12 }, outcome: "ok", detail: null },
    { session_id: session, verb: "gh_issue_view", arguments: { number: 9999 }, outcome: "refused", detail: "issue #9999 does not exist in this repository" },
    { session_id: session, verb: "gh_issue_list", arguments: {}, outcome: "failed", detail: "GitHub is down" },
  ]);
});
