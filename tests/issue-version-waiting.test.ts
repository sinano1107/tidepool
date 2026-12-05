import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { listEvents } from "../src/events.js";
import type { Issue } from "../src/github.js";
import { registerThroughHumanDoor } from "../src/human-verbs.js";
import {
  completeTask,
  escalateTask,
  expandIssue,
  getTask,
  listChildren,
  listQueue,
  logDecision,
  nextSlotTask,
  prTitleOf,
  questionBlocking,
  questionCancelDiscards,
  raiseIssueVersionQuestion,
  registerTask,
  type Task,
} from "../src/tasks.js";
import { FakeGitHubClient } from "./fakes.js";
import { answerQuestionViaWebui, decomposeTaskViaWorker, HUMAN_WEBUI, recordTaskBranchCreated, WORK_COMPLETION } from "./harness.js";

/** issue の版の承認 question を held で待つ task の集合と、question の面(ADR 0451 決定6 / ADR 0458 決定5〜7)を domain 層で述べる。 */
const NOW = new Date("2026-12-03T00:00:00.000Z");

let db: Db;
afterEach(() => db?.close());

/** 信頼できない書き手が、承認の後に本文を編集した issue。 */
const editedByStranger: Issue = {
  title: "知らない人の題", body: "知らない人の本文", author: "stranger", editor: "stranger", lastEditedAt: "2026-12-02T00:00:00Z", comments: [], roles: { stranger: "read" },
};
const issueRef = { issueRepo: "acme/tidepool", number: 49 };
const legacyVersion = { title: null, body: { by: "stranger", at: editedByStranger.lastEditedAt } };

function ownerWithQuestion(status: Task["status"] = "todo"): Task {
  db = openDb(":memory:");
  const owner = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo: "acme/tidepool" }, NOW, ...HUMAN_WEBUI);
  db.prepare("UPDATE tasks SET status = ? WHERE id = ?").run(status, owner.id);
  return owner;
}

const raise = (owner: Task) =>
  raiseIssueVersionQuestion(db, getTask(db, owner.id)!, editedByStranger, expandIssue(db, editedByStranger, { issueRepo: "acme/tidepool", number: 49 }, owner.id), NOW);
const versionQuestion = (owner: Task) => listChildren(db, owner.id).find((child) => child.type === "question")!;

function walk(): string[] {
  const seen: string[] = [];
  for (;;) {
    const head = nextSlotTask(db, undefined, undefined, undefined, undefined, seen);
    if (!head) return seen;
    seen.push(head.id);
  }
}

// ADR 0458 決定5・7: 版の question は held で読み手を止める —— issue を読まない RCA 子も、計画の work を分解元に持つ根も
it("issue の版の承認 question が開いている間、issue-backed task の子(RCA 子を含む)と、それを分解元に持つ根は held で、キューの行は待っている question を名指す", () => {
  const owner = ownerWithQuestion();
  const [child] = decomposeTaskViaWorker(db, owner, { reason: "split", children: [{ title: "half", purpose: "p", completion_criteria: "c" }] }, "deckhand", NOW);
  const decision = logDecision(db, owner, "place the docs elsewhere", HUMAN_WEBUI[0], NOW, "webui");
  const placed = registerTask(db, { type: "work", title: "docs", purpose: "p", completion_criteria: "c", workspace: "docs", origin_task_id: owner.id, origin_decision: decision }, NOW, ...HUMAN_WEBUI);
  const rca = registerTask(db, { type: "review", title: "rca", purpose: "explain", completion_criteria: "explained", parent_id: owner.id, opened_on_event_ids: [decision] }, NOW, BOARD_ACTOR_ID, "board");
  expect(walk().sort()).toEqual([child!.id, placed.id, rca.id].sort());

  raise(owner);

  expect(walk()).toEqual([]);
  const question = versionQuestion(owner);
  const queue = listQueue(db);
  for (const waiting of [child!, placed, rca]) {
    expect(queue.find(({ id }) => id === waiting.id)).toMatchObject({ status: "held", awaiting_issue_version: { task_id: owner.id, question_id: question.id } });
  }
});
// 走っている session は止めない: question の子を足すと、その worker の complete_task が「未完了の子」で拒まれる
it("走っている issue つきの task には question を立てない", () => {
  const running = ownerWithQuestion("in_progress");
  raise(running);
  expect(listChildren(db, running.id)).toEqual([]);
  expect(getTask(db, running.id)!.status).toBe("in_progress");
});

// ADR 0458 決定5・6: 決着した task にも状態を変えずに子として立ち、cancel は無い(未決着の完了時レビューを倒してレビュー無しで着地させる)
it.each(["done", "cancelled"] as const)("決着した(%s の)issue つきの task には、status を変えず task_escalated も書かずに、cancel も blocking も無い question を1枚だけ立てる", (status) => {
  const done = ownerWithQuestion(status);

  raise(done);
  raise(done);

  const questions = listChildren(db, done.id).filter((child) => child.type === "question");
  expect(questions).toHaveLength(1);
  expect(questions[0]!.question_items).toEqual([
    { title: "issue version awaits approval: #49", options: ["proceed with this version", "fix the issue and reread"], recommendation: "fix the issue and reread" },
  ]);
  expect(questions[0]!.purpose).toContain("has not started the readers under it");
  expect(getTask(db, done.id)!.status).toBe(status);
  expect(listEvents(db, done.id).map(({ kind }) => kind)).not.toContain("task_escalated");
  expect(questionCancelDiscards(db, questions[0]!)).toEqual([]);
  // 決着した task は何も待たない —— 答えが task を先頭へ送るとも、task を塞ぐとも見せない
  expect(questionBlocking(db, questions[0]!.id)).toBeNull();
});

// ADR 0458 決定6
it("未決着の issue つきの task の question は、進める・直して読み直す・cancel の3択で、推奨は直して読み直す", () => {
  const owner = ownerWithQuestion();

  raise(owner);

  expect(versionQuestion(owner).question_items![0]).toMatchObject({
    options: ["proceed with this version", "fix the issue and reread", "cancel"], recommendation: "fix the issue and reread",
  });
  expect(questionBlocking(db, versionQuestion(owner).id)).toBe(owner.id);
});

// ADR 0458 決定6: 直して読み直すは何も承認しない —— 版が変わっていなければ次の読みでまた question が立つ
it("「直して読み直す」は承認を記録せずに question を閉じ、同じ版のままなら次の読みで新しい question が立つ", () => {
  const owner = ownerWithQuestion("done");
  raise(owner);
  const first = versionQuestion(owner);

  answerQuestionViaWebui(db, getTask(db, first.id)!, ["fix the issue and reread"], NOW);

  expect(getTask(db, first.id)!.status).toBe("done");
  expect(expandIssue(db, editedByStranger, issueRef, owner.id).texts.some(({ awaiting_approval }) => awaiting_approval)).toBe(true);
  expect(getTask(db, owner.id)!.status).toBe("done");
  raise(owner);
  expect(listChildren(db, owner.id).filter((child) => child.type === "question" && child.status === "todo").map(({ id }) => id)).not.toContain(first.id);
  expect(listChildren(db, owner.id).filter((child) => child.type === "question" && child.status === "todo")).toHaveLength(1);
});

// ADR 0458 決定5: 決着した task への「進める」は承認を記録するだけで、done の task を列に戻さない
it("決着した issue つきの task の question に進めると答えると、その版が承認され、task は done のまま", () => {
  const owner = ownerWithQuestion("done");
  raise(owner);

  answerQuestionViaWebui(db, getTask(db, versionQuestion(owner).id)!, ["proceed with this version"], NOW);

  expect(expandIssue(db, editedByStranger, issueRef, owner.id).texts.some(({ awaiting_approval }) => awaiting_approval)).toBe(false);
  expect(getTask(db, owner.id)!.status).toBe("done");
});

// ADR 0451 決定1: question の題と本文は人間にも worker の履歴にも載る —— 信頼できない書き手の文は写さず、参照と書き手だけを名指す
it("issue の版の承認 question の題と本文は、信頼できない書き手のタイトルと本文を写さず、止めた部分とその書き手を名指す", () => {
  const owner = ownerWithQuestion();

  raise(owner);

  const question = versionQuestion(owner);
  expect(question.title).toBe("issue version awaits approval: #49");
  expect(`${question.title} ${question.purpose} ${JSON.stringify(question.question_items)}`).not.toMatch(/知らない人/);
  expect(question.purpose).toContain("title (written by stranger) and body (edited by stranger)");
});

it("保存済みの hash の無い版の question に進めると答えても、本文は承認待ちになる", () => {
  const owner = ownerWithQuestion();
  const question = escalateTask(db, owner, {
    context: "approve this version",
    questions: [{ title: "version approval", options: ["proceed with this version", "cancel"], recommendation: "cancel" }],
    question_kind: { kind: "issue_version_approval", version: legacyVersion },
  }, BOARD_ACTOR_ID, NOW, "board");

  const answered = answerQuestionViaWebui(db, getTask(db, question.id)!, ["proceed with this version"], NOW);

  expect(answered.status).toBe("done");
  expect(expandIssue(db, editedByStranger, issueRef, owner.id).texts[1]).toMatchObject({ part: "body", awaiting_approval: true });
});

it("保存済みの hash の無い版を持つ risk question を承認すると、登録した子の issue 本文は承認待ちになる", () => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, NOW, ...HUMAN_WEBUI);
  recordTaskBranchCreated(db, root.id, undefined, "tidepool");
  const question = registerTask(db, {
    type: "work", parent_id: root.id, decompose_reason: "split off the issue", risk_flag: true,
    workspace: "tidepool", github_issue_number: issueRef.number, issue_repo: issueRef.issueRepo,
    issue_approval: { version: legacyVersion, title: editedByStranger.title },
  }, NOW, ...HUMAN_WEBUI);

  expect(question.type).toBe("question");
  answerQuestionViaWebui(db, getTask(db, question.id)!, ["approve"], NOW);

  const child = listChildren(db, root.id).find(({ type }) => type === "work")!;
  expect(child.github_issue_number).toBe(issueRef.number);
  expect(expandIssue(db, editedByStranger, issueRef, child.id).texts[1]).toMatchObject({ part: "body", awaiting_approval: true });
});

// ADR 0271 決定4: cancel の面は、その cancel が捨てる done の work を見せる
it("issue の版の承認 question の cancel は、issue つきの task の木で捨てられる done の work を見せる", () => {
  const owner = ownerWithQuestion();
  const [finished] = decomposeTaskViaWorker(db, owner, { reason: "split", children: [{ title: "finished half", purpose: "p", completion_criteria: "c" }] }, "deckhand", NOW);
  recordTaskBranchCreated(db, finished!.id);
  completeTask(db, finished!, WORK_COMPLETION, "deckhand", NOW, "worker");

  raise(owner);

  expect(questionCancelDiscards(db, versionQuestion(owner))).toEqual([{ id: finished!.id, title: "finished half" }]);
});

// ADR 0451 決定10: spawn しない task(人間担当の work)の PR は、人間が登録で承認したタイトルを取る —— spawn のたびに受け取った版で上書きされる
it("登録の扉は、門の検査と同じ1回の読みのタイトルを PR のタイトルとして記録する", async () => {
  db = openDb(":memory:");
  const github = new FakeGitHubClient();
  github.scriptIssue(49, { title: "ログイン画面のバグ", body: "b", comments: [] });

  const result = await registerThroughHumanDoor(
    { db, pollNow: () => {}, github, resolveWorkspace: () => ({ name: "tidepool", path: "/workspaces/tidepool", repo: "https://github.com/acme/tidepool.git" }) },
    { type: "work", github_issue_number: 49, workspace: "tidepool", assignee: "human" },
    () => NOW,
    "webui",
  );

  if (!result.ok) throw new Error(JSON.stringify(result.failure));
  expect(prTitleOf(db, getTask(db, result.task.id)!)).toBe("ログイン画面のバグ");
});
