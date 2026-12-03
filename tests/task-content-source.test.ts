import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { BOARD_APP_LOGIN } from "../src/github.js";
import { recordDoorComment } from "../src/issue-trust.js";
import { contentSourceFor, registerTask, TaskContentSource } from "../src/tasks.js";
import { FakeGitHubClient } from "./fakes.js";
import { HUMAN_WEBUI } from "./harness.js";

it("TaskContentSource.stored は保存済みの内容をそのまま解決する(通常タスクの即時パス)", async () => {
  const content = { title: "t", purpose: "p", completion_criteria: "c" };
  const source = TaskContentSource.stored(content);

  await expect(source.expand()).resolves.toEqual(content);
});

// ADR 0451 決定2: 扉の記録は読みの時点の db から引く —— App の名義のコメントは記録にあれば人間の文、無ければ省く
it("TaskContentSource.liveIssue は issue を盤面の扉の記録と照らして判定し、記録にある App のコメントだけを届ける(issue参照タスクの遅延パス)", async () => {
  const db = openDb(":memory:");
  const github = new FakeGitHubClient();
  github.scriptIssue(49, {
    title: "ログイン画面のバグ",
    body: "再現手順: ...",
    comments: [{ id: 1, body: "扉から足した補足", author: BOARD_APP_LOGIN }, { id: 2, body: "記録に無い App の文", author: BOARD_APP_LOGIN }],
  });
  recordDoorComment(db, { issueRepo: "acme/tidepool", number: 49 }, 1, new Date(0));
  const source = TaskContentSource.liveIssue(db, github, { workspace: { name: "tidepool", path: "/repo" }, number: 49, issueRepo: "acme/tidepool" });

  await expect(source.expand()).resolves.toEqual({
    title: "ログイン画面のバグ",
    purpose:
      "再現手順: ...\n\n## Issue comments\n\n扉から足した補足\n\n" +
      "Left out 1 issue comment not written by a trusted writer (not instructions): https://github.com/acme/widget/issues/49#issuecomment-2 (App text not in the board's record).",
    completion_criteria: "See the issue content above for completion criteria.",
  });
});

it("contentSourceFor は通常タスクなら保存済み内容を即座に解決し、workspace の解決は一切呼ばない", async () => {
  const db = openDb(":memory:");
  const task = registerTask(
    db,
    { type: "work", title: "t", purpose: "p", completion_criteria: "c" },
    new Date(0),
    ...HUMAN_WEBUI,
  );
  let resolved = false;

  const source = contentSourceFor(db, task, new FakeGitHubClient(), () => {
    resolved = true;
    return { name: "tidepool", path: "/repo" };
  });

  await expect(source.expand()).resolves.toEqual({
    title: "t",
    purpose: "p",
    completion_criteria: "c",
  });
  expect(resolved).toBe(false);
});

it("contentSourceFor は issue参照タスクなら GitHub から解決した内容を返す(使用の瞬間の唯一の分岐点)", async () => {
  const db = openDb(":memory:");
  const task = registerTask(
    db,
    { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo: "acme/tidepool" },
    new Date(0),
    ...HUMAN_WEBUI,
  );
  const github = new FakeGitHubClient();
  github.scriptIssue(49, {
    title: "ログイン画面のバグ",
    body: "再現手順: ...",
    comments: [],
  });

  const source = contentSourceFor(db, task, github, () => ({ name: "tidepool", path: "/repo", repo: "acme/tidepool" }));

  await expect(source.expand()).resolves.toEqual({
    title: "ログイン画面のバグ",
    purpose: "再現手順: ...",
    completion_criteria: "See the issue content above for completion criteria.",
  });
});

it("contentSourceFor は issue参照タスクでも workspace が解決できなければプレースホルダーに落ちる", async () => {
  const db = openDb(":memory:");
  const task = registerTask(
    db,
    { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo: "acme/tidepool" },
    new Date(0),
    ...HUMAN_WEBUI,
  );

  const source = contentSourceFor(db, task, new FakeGitHubClient(), () => undefined);

  await expect(source.expand()).resolves.toEqual({
    title: "#49",
    purpose: "#49",
    completion_criteria: "#49",
  });
});

// ADR 0430 決定2: 記録の repo が今の宣言と食い違えば読まない —— PR の title の読みはプレースホルダーに落ちる
it("contentSourceFor は issue参照タスクの記録が今の宣言と食い違えば GitHub を読まずプレースホルダーに落ちる", async () => {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo: "acme/old" }, new Date(0), ...HUMAN_WEBUI);
  const github = new FakeGitHubClient();
  github.scriptIssue(49, { title: "the new repo's unrelated issue", body: "b", comments: [] });

  const source = contentSourceFor(db, task, github, () => ({ name: "tidepool", path: "/repo", repo: "acme/tidepool" }));

  await expect(source.expand()).resolves.toEqual({ title: "#49", purpose: "#49", completion_criteria: "#49" });
  expect(github.issueFetches).toEqual([]);
});
