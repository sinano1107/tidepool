import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { declarePremiseBreach, escalateTask, getTask, listChildren, listQueue, presentTask, raiseKeptWorkQuestion, redecompose, registerTask, type Task } from "../src/tasks.js";
import { answerQuestionViaWebui, decomposeTaskViaWorker, HUMAN_WEBUI } from "./harness.js";

/** 取り置きの question(ADR 0481 決定5)を held で待つ task の、キューの行の理由を domain 層で述べる。 */
const NOW = new Date("2026-12-28T00:00:00.000Z");

let db: Db;
afterEach(() => db?.close());

const split = (parent: Task, title: string): Task =>
  decomposeTaskViaWorker(db, parent, { reason: "split", children: [{ title, purpose: "p", completion_criteria: "c" }] }, "deckhand", NOW)[0]!;
const row = (task: Task) => listQueue(db).find(({ id }) => id === task.id)!;

function keptWorkTree() {
  db = openDb(":memory:");
  const owner = registerTask(db, { type: "work", title: "keeps", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const child = split(owner, "half");
  const grandchild = split(child, "quarter");
  raiseKeptWorkQuestion(db, getTask(db, owner.id)!, 1, "kept", "the board kept the work", NOW);
  const question = listChildren(db, owner.id).find(({ type }) => type === "question")!;
  return { owner, child, grandchild, question };
}

it("取り置きの question が開いている間、それで held の行は question とそれが付いた task を名指し、答えると消える", () => {
  const { owner, grandchild, question } = keptWorkTree();
  const sibling = split(owner, "other half");

  for (const waiting of [sibling, grandchild]) {
    expect(row(waiting)).toMatchObject({ status: "held", awaiting_kept_work: { task_id: owner.id, question_id: question.id } });
  }

  answerQuestionViaWebui(db, getTask(db, question.id)!, ["continue"], NOW);

  for (const released of [sibling, grandchild]) {
    expect(row(released).status).toBe("todo");
    expect(row(released)).not.toHaveProperty("awaiting_kept_work");
  }
});

it("取り置きの question と issue の版の承認 question の両方で held の行は、両方を名指す", () => {
  const { owner, child, grandchild, question } = keptWorkTree();
  escalateTask(db, getTask(db, child.id)!, {
    context: "approve this version",
    questions: [{ title: "version approval", options: ["proceed with this version", "cancel"], recommendation: "cancel" }],
    question_kind: { kind: "issue_version_approval", version: { title: null, body: { by: "stranger", at: "2026-12-02T00:00:00Z" } } },
  }, BOARD_ACTOR_ID, NOW, "board");
  const versionQuestion = listChildren(db, child.id).find(({ type }) => type === "question")!;

  expect(row(grandchild)).toMatchObject({
    status: "held",
    awaiting_kept_work: { task_id: owner.id, question_id: question.id },
    awaiting_issue_version: { task_id: child.id, question_id: versionQuestion.id },
  });
});

it("ほかの question だけで held の行は、取り置きの question を名指さない", () => {
  db = openDb(":memory:");
  const owner = registerTask(db, { type: "work", title: "asks", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const child = split(owner, "half");
  escalateTask(db, getTask(db, owner.id)!, { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] }, "deckhand", NOW, "worker");

  expect(row(child).status).toBe("held");
  expect(row(child)).not.toHaveProperty("awaiting_kept_work");
});

// ADR 0481 決定5
it("取り置きの question は、親の再分解で task が cancel されても開いたまま残り、acknowledge だけを受ける", () => {
  db = openDb(":memory:");
  const spec = (title: string) => ({ title, purpose: "p", completion_criteria: "c" });
  const parent = registerTask(db, { type: "work", ...spec("plan") }, NOW, ...HUMAN_WEBUI);
  const [declarer, keeper] = decomposeTaskViaWorker(db, parent, { reason: "split", children: [spec("breaks"), spec("keeps")] }, "deckhand", NOW);
  raiseKeptWorkQuestion(db, keeper!, 1, "kept", "the board kept the work", NOW);
  const question = listChildren(db, keeper!.id).find(({ type }) => type === "question")!;
  declarePremiseBreach(db, declarer!, "the split is wrong", "deckhand", NOW, "worker");

  redecompose(db, getTask(db, parent.id)!, { reason: "split again", children: [spec("anew")] }, "deckhand", NOW, undefined, undefined, "worker", {});

  expect(getTask(db, keeper!.id)!.status).toBe("cancelled");
  expect(getTask(db, question.id)!.status).toBe("todo");
  expect(presentTask(db, getTask(db, question.id)!).question_items).toEqual([expect.objectContaining({ options: ["acknowledge"] })]);
});
