import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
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
  questionCancelDiscards,
  raiseIssueVersionQuestion,
  registerTask,
  type Task,
} from "../src/tasks.js";
import { FakeGitHubClient } from "./fakes.js";
import { answerQuestionViaWebui, decomposeTaskViaWorker, HUMAN_WEBUI, recordTaskBranchCreated, WORK_COMPLETION } from "./harness.js";

/** issue の版の承認 question を待つ task の集合と、question の面(ADR 0451 決定6・#4087)を domain 層で述べる。 */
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

// ADR 0451 決定6: 親の文面を読む子だけが待つ —— RCA 子は材料の session の記録を読む(ADR 0321)ので待たない
it("issue の版の承認 question が開いている間、親の文面を読む子と分解元の文面を読む別の workspace の根は候補から外れ、材料を持つ RCA 子は外れない", () => {
  const owner = ownerWithQuestion();
  const [child] = decomposeTaskViaWorker(db, owner, { reason: "split", children: [{ title: "half", purpose: "p", completion_criteria: "c" }] }, "deckhand", NOW);
  const decision = logDecision(db, owner, "place the docs elsewhere", HUMAN_WEBUI[0], NOW, "webui");
  const placed = registerTask(db, { type: "work", title: "docs", purpose: "p", completion_criteria: "c", workspace: "docs", origin_task_id: owner.id, origin_decision: decision }, NOW, ...HUMAN_WEBUI);
  const rca = registerTask(db, { type: "review", title: "rca", purpose: "explain", completion_criteria: "explained", parent_id: owner.id, opened_on_event_ids: [decision] }, NOW, BOARD_ACTOR_ID, "board");
  expect(walk().sort()).toEqual([child!.id, placed.id, rca.id].sort());

  expect(raise(owner)).toBe("stopped");

  expect(walk()).toEqual([rca.id]);
  const question = versionQuestion(owner);
  const queue = listQueue(db);
  for (const waiting of [child!, placed]) {
    expect(queue.find(({ id }) => id === waiting.id)).toMatchObject({ status: "skipped", awaiting_issue_version: { task_id: owner.id, question_id: question.id } });
  }
  expect(queue.find(({ id }) => id === rca.id)).toMatchObject({ status: "todo" });
  expect(queue.find(({ id }) => id === rca.id)).not.toHaveProperty("awaiting_issue_version");
});

// 走っている session は止めない: question の子を足すと、その worker の complete_task が「未完了の子」で拒まれる
it("走っている issue つきの task には question を立てず止まりとだけ答え、完了した task には立てずに settled と答える", () => {
  const running = ownerWithQuestion("in_progress");
  expect(raise(running)).toBe("stopped");
  expect(listChildren(db, running.id)).toEqual([]);
  expect(getTask(db, running.id)!.status).toBe("in_progress");

  const done = ownerWithQuestion("done");
  expect(raise(done)).toBe("settled");
  expect(listChildren(db, done.id)).toEqual([]);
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
