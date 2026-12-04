import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { IssueRepoMismatchError } from "../src/github.js";
import { registerThroughHumanDoor } from "../src/human-verbs.js";
import { IssueContentCache } from "../src/issue-view.js";
import { getTask, listBoard, registerTask, taskIssueRef } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { awaitWindow, FakeGitHubClient } from "./fakes.js";
import { answerQuestionViaWebui, HUMAN_WEBUI, recordTaskBranchCreated } from "./harness.js";

const NOW = new Date("2026-11-29T00:00:00.000Z");
const OLD: WorkspaceConfig = { name: "tidepool", path: "/workspaces/tidepool", repo: "https://github.com/acme/old.git" };
const NEW: WorkspaceConfig = { ...OLD, repo: "https://github.com/acme/new.git" };

function scripted() {
  const github = new FakeGitHubClient();
  github.scriptIssue(49, { title: "the new repo's unrelated issue", body: "b", comments: [] });
  return github;
}

// ADR 0430 決定2・4: 記録の repo が今の宣言と食い違えば読まず、記録の repo と番号を見せる
it("記録の repo が今の宣言と食い違う issue つきの task の表示は GitHub を読まず、unreadable と記録の参照を返す", async () => {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo: "acme/old" }, NOW, ...HUMAN_WEBUI);
  const github = scripted();

  const shown = await new IssueContentCache(db).present(listBoard(db).find(({ id }) => id === task.id)!, github, () => NEW, () => NOW);

  expect(shown).toMatchObject({ title: "#49", issue_live_state: "unreadable", issue_reference: "acme/old#49" });
  expect(github.issueFetches).toEqual([]);
});

// ADR 0430 帰結: 同じ repo で登録し直した名前(path も綴りも変わりうる)では、旧い task の issue を今どおり読む
it("記録の repo と同じ repo を宣言し直した名前では、issue を読んで表示する", async () => {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo: "acme/old" }, NOW, ...HUMAN_WEBUI);
  const github = scripted();
  const again: WorkspaceConfig = { name: "tidepool", path: "/elsewhere/tidepool", repo: "git@github.com:acme/old.git" };

  const shown = await new IssueContentCache(db).present(listBoard(db).find(({ id }) => id === task.id)!, github, () => again, () => NOW);

  expect(shown).toMatchObject({ title: "the new repo's unrelated issue", issue_live_state: "live" });
  expect(github.issueFetches).toEqual([{ path: "/elsewhere/tidepool", number: 49 }]);
});

// ADR 0430 決定2: 読みの await の間の登録し直しを GitHub client が拒んだ読みは、鮮度の問題(stale)ではない
it("GitHub client が読みの中で記録との食い違いを拒めば、前に読めた内容を stale で見せず unreadable を返す", async () => {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo: "acme/old" }, NOW, ...HUMAN_WEBUI);
  const github = scripted();
  const cache = new IssueContentCache(db);
  const row = listBoard(db).find(({ id }) => id === task.id)!;
  await cache.present(row, github, () => OLD, () => NOW);

  github.scriptIssueFailure(new IssueRepoMismatchError(49, "acme/old", "acme/new", "tidepool"));
  const later = () => new Date(NOW.getTime() + 60_000);

  expect(await cache.present(row, github, () => OLD, later)).toMatchObject({ issue_live_state: "unreadable", issue_reference: "acme/old#49" });
});

it("版を記録する前に始まった詳細の読みは、新しい表示を旧い版で上書きしない", async () => {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo: "acme/old" }, NOW, ...HUMAN_WEBUI);
  const row = listBoard(db).find(({ id }) => id === task.id)!;
  const github = new FakeGitHubClient();
  github.scriptIssue(49, { title: "old title", body: "body", comments: [] });
  const cache = new IssueContentCache(db);
  const gate = awaitWindow();
  const getIssue = github.getIssue.bind(github);
  github.getIssue = async (ref) => {
    const issue = await getIssue(ref);
    await gate.hold();
    return issue;
  };
  const present = () => cache.present(row, github, () => OLD, () => NOW);
  const pending = present();
  try {
    await gate.entered;
    github.scriptIssue(49, { title: "new title", body: "body", comments: [] });
    cache.invalidate({ issueRepo: "acme/old", number: 49 });
    expect(await present()).toMatchObject({ title: "new title" });
  } finally {
    gate.open();
  }

  expect(await pending).toMatchObject({ title: "new title" });
  expect(await present()).toMatchObject({ title: "new title" });
});

// ADR 0430 決定2: 記録が無ければ読まない(移行は書かない)—— 宣言が記録と同じ形を持っていても拒み、参照は番号だけ
it("記録の無い issue つきの task の読みは、今の宣言にかかわらず拒まれ、参照は番号だけになる", () => {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 49 }, NOW, ...HUMAN_WEBUI);

  const refusal = taskIssueRef(db, task.id, 49, OLD);

  expect(refusal).toBeInstanceOf(IssueRepoMismatchError);
  expect(refusal).toMatchObject({ recorded: null, declared: "acme/old", reference: "#49" });
});

// ADR 0430 決定1: 登録の扉の読みが記録との食い違いで拒まれれば、issue は読めなかった —— 登録しない
it("登録の扉の getIssue が IssueRepoMismatchError で拒まれれば、issue_unavailable で返し task を登録しない", async () => {
  const db = openDb(":memory:");
  const github = scripted();
  github.scriptIssueFailure(new IssueRepoMismatchError(49, "acme/old", "acme/new", "tidepool"));

  const result = await registerThroughHumanDoor(
    { db, pollNow: () => {}, github, resolveWorkspace: () => OLD },
    { type: "work", github_issue_number: 49, workspace: "tidepool" },
    () => NOW,
    "webui",
  );

  expect(result).toMatchObject({ ok: false, failure: { kind: "issue_unavailable" } });
  expect(listBoard(db)).toEqual([]);
});

// ADR 0430 決定1: 記録は読んだ時点の repo —— 読みから書き込みまでの await の間に名前が登録し直されても引き直さない
it("登録の扉の読みの await の間に名前が別の repo で登録し直されても、記録は読んだ repo のまま", async () => {
  const db = openDb(":memory:");
  const registry = { current: OLD };
  const github = scripted();
  const getIssue = github.getIssue.bind(github);
  github.getIssue = async (ref) => {
    const issue = await getIssue(ref);
    registry.current = NEW;
    return issue;
  };

  const result = await registerThroughHumanDoor(
    { db, pollNow: () => {}, github, resolveWorkspace: () => registry.current },
    { type: "work", github_issue_number: 49, workspace: "tidepool" },
    () => NOW,
    "webui",
  );

  if (!result.ok) throw new Error(JSON.stringify(result.failure));
  const row = listBoard(db).find(({ id }) => id === result.task.id)!;
  const cache = new IssueContentCache(db);
  expect(await cache.present(row, github, () => registry.current, () => NOW)).toMatchObject({ issue_live_state: "unreadable", issue_reference: "acme/old#49" });
  expect(await cache.present(row, github, () => OLD, () => NOW)).toMatchObject({ issue_live_state: "live" });
});

// ADR 0430 決定1 / ADR 0384 決定2: 固定された木の子(workspace 列は空で祖先から導く)も、承認まで留めた子も、記録は登録の扉の読みが書く
it.each([false, true])("固定された木に置いた issue つきの子(risk_flag %s)も、登録の扉が読んだ repo を記録する", async (risk_flag) => {
  const db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, NOW, ...HUMAN_WEBUI);
  recordTaskBranchCreated(db, root.id, undefined, "tidepool");
  const registry = { current: OLD };
  const github = scripted();

  const result = await registerThroughHumanDoor(
    { db, pollNow: () => {}, github, resolveWorkspace: () => registry.current },
    { type: "work", parent_id: root.id, decompose_reason: "split off the issue", github_issue_number: 49, workspace: "tidepool", risk_flag },
    () => NOW,
    "webui",
  );
  if (!result.ok) throw new Error(JSON.stringify(result.failure));
  if (risk_flag) answerQuestionViaWebui(db, getTask(db, result.task.id)!, ["approve"], NOW, { comment: "risk reviewed" });
  registry.current = NEW;

  const child = listBoard(db).find(({ type, parent_id }) => type === "work" && parent_id === root.id)!;
  expect(child.github_issue_number).toBe(49);
  expect(await new IssueContentCache(db).present(child, github, () => registry.current, () => NOW))
    .toMatchObject({ issue_live_state: "unreadable", issue_reference: "acme/old#49" });
});
