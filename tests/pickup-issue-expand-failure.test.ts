import { afterEach, expect, it, vi } from "vitest";
import { IssueGoneError } from "../src/github.js";
import { registerTask } from "../src/tasks.js";
import { api, bootTidepool, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, makeIssueWorkspace, nextPoll, type Tidepool } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

it("issue参照タスクの展開が一時的に失敗したら、そのサイクルの pickup を skip し、10分未満なら question を立てず、復旧後の poll で拾う(issue #49 設計点5 / ADR 0328)", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });

  const task = registerTask(
    t.db,
    { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );

  t.github.scriptIssueFailure(new Error("GitHub is down"));
  await t.clock.advance(HOUR);
  // 最初の失敗から10分未満の2回目の失敗も question を立てない(ADR 0328 決定3)
  await t.clock.advance(9 * 60 * 1000);
  await nextPoll(t);

  // 環境事象は人間を呼ばない: pickup されず、failure question も生まれない
  expect(t.worker.started).toEqual([]);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.find((x: any) => x.id === task.id).status).toBe("todo");
  expect(board.filter((x: any) => x.type === "question")).toEqual([]);

  // 障害が直れば次の poll で普通に拾われる
  t.github.scriptIssueFailure(null);
  t.github.scriptIssue(49, { title: "ログイン画面のバグ", body: "b", comments: [] });
  await nextPoll(t);
  expect(t.worker.started.map((x: any) => x.id)).toEqual([task.id]);
  // spawn は展開の使用時点: worker(と記憶の注入の関連度)には "#49" ではなく issue の中身が渡る
  expect(t.worker.started[0]).toMatchObject({ title: "ログイン画面のバグ", purpose: "b" });
});

it("issue参照の確定的失敗(not found / close 済み)では retry/abandon の failure question が生まれ、worker は起動しない(issue #49 設計点5)", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });

  const task = registerTask(
    t.db,
    { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );

  t.github.scriptIssueFailure(new IssueGoneError({ number: 49 }, "closed"));
  await t.clock.advance(HOUR);

  expect(t.worker.started).toEqual([]);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const question = board.find((x: any) => x.type === "question");
  expect(question).toBeDefined();
  expect(question.parent_id).toBe(task.id);
  expect(question.question_items[0].options).toEqual(["retry", "abandon"]);
  // トップレベル(親なし)タスクの abandon 説明が「parent を replan に戻す」と
  // 実際には起きないことを約束しない(answerQuestion の cancel 分岐は親なしなら
  // 自タスクの subtree を cancel するだけ)
  expect(question.purpose).not.toContain("returns the parent");
  expect(question.purpose).toContain("cancels this task");
  // 質問(未完了の子)が答えられるまで blocked 表示になり、pickup 対象から外れる
  // (blocked が held に優先する既存の表示規則 — BoardTask の doc comment)
  expect(board.find((x: any) => x.id === task.id).status).toBe("blocked");

  // 次の poll で質問が二重に生まれたりしない
  await t.clock.advance(HOUR);
  const again = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(again.filter((x: any) => x.type === "question").length).toBe(1);
  expect(t.worker.started).toEqual([]);
});

// ADR 0430 決定2 / #3885: 自分の issue の記録が今の宣言と食い違う(届かない見込み)なら読まず、ADR 0016 の確定的失敗の question に落とす
it("自分の issue の記録が今の宣言と食い違えば、issue を読まずに retry/abandon の failure question を立て、記録の repo と今の宣言を名指す", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const task = registerTask(t.db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo: "acme/old" }, t.clock.now(), ...HUMAN_WEBUI);
  t.github.scriptIssue(49, { title: "the new repo's unrelated issue", body: "b", comments: [] });

  await t.clock.advance(HOUR);

  expect(t.worker.started).toEqual([]);
  expect(t.github.issueFetches).toEqual([]);
  const [question, ...others] = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((x: any) => x.type === "question");
  expect(others).toEqual([]);
  expect(question).toMatchObject({ parent_id: task.id, question_items: [{ options: ["retry", "abandon"] }] });
  expect(question.purpose).toContain("it was read from acme/old");
  expect(question.purpose).toContain(`now declares ${issue_repo}`);
});
