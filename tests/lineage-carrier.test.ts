import { expect, it } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { decomposeThroughHumanDoor, registerThroughHumanDoor } from "../src/human-verbs.js";
import { questionKindOf } from "../src/question-kind.js";
import { REVIEWER_AUTHORITY_PROFILE } from "../src/registry.js";
import {
  assigneeNeedsApproval,
  type ChildSpec,
  completeReportedTask,
  completeTask,
  decomposeTask,
  humanDecomposeTask,
  listChildren,
  type RegisterTaskInput,
  registerTask,
  reportCompletion,
  reviewedTaskExecutor,
  type Task,
} from "../src/tasks.js";
import { answerQuestionViaWebui, HUMAN_WEBUI, markPickedUp, recordTaskBranchCreated, WORK_COMPLETION } from "./harness.js";

/** ADR 0459 決定1〜5: 担当を省いた書き込む子は、同じ先に書き込む最も近い祖先の Executor(担い手)の名前で登録される。 */

const NOW = new Date("2026-12-05T00:00:00.000Z");
const CONTENT = { purpose: "p", completion_criteria: "c" };
const SLICE: ChildSpec = { title: "slice", ...CONTENT };

function board() {
  const db = openDb(":memory:");
  const seed = (input: Omit<RegisterTaskInput, "purpose" | "completion_criteria">, actor: string = HUMAN_ACTOR_ID) =>
    registerTask(db, { ...CONTENT, ...input }, NOW, actor, actor === HUMAN_ACTOR_ID ? "webui" : "board", {});
  /** `actor` が担当を省いた子を1つ分解し、その子を返す。 */
  const decompose = (parent: Task, actor: string, child: ChildSpec = SLICE, authority?: Parameters<typeof decomposeTask>[5]) =>
    decomposeTask(db, parent, { reason: "split", children: [child] }, actor, NOW, authority, undefined, "worker", {})[0]!;
  const copied = (child: Task) => listEvents(db, child.id).find((event) => event.kind === "task_registered")!.payload;
  return { db, seed, decompose, copied };
}

it("agent が担当を省いた分解の子は、その work を pickup した agent の名前で登録され、登録の event に系譜から写したことと祖先が残る —— 明示の名前はそのまま(ADR 0459 決定1)", () => {
  const { db, seed, copied } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");

  const [omitted, explicit] = decomposeTask(db, work, {
    reason: "two slices",
    children: [{ title: "omitted", ...CONTENT }, { title: "explicit", ...CONTENT, assignee: "deckhand" }],
  }, "kani", NOW, undefined, undefined, "worker", {});

  expect([omitted!.assignee, explicit!.assignee]).toEqual(["kani", "deckhand"]);
  expect(copied(omitted!)).toMatchObject({ assignee_from_lineage: { name: "kani", ancestor_id: work.id } });
  expect(copied(explicit!)).not.toHaveProperty("assignee_from_lineage");
});

it("統合レビューと人間が登録した review の子の修理子は、review を通り抜けてレビュー対象の work の Executor で承認なしに登録される —— pickup した agent より完了を書いた agent(ADR 0459 決定1・2・4 / ADR 0054)", () => {
  const { db, seed, decompose, copied } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "tako");
  completeTask(db, work, WORK_COMPLETION, "kani", NOW, "worker");
  const integration = listChildren(db, work.id).find((child) => child.type === "review")!;
  const humanReview = seed({ type: "review", title: "look again", parent_id: work.id });

  for (const review of [integration, humanReview]) {
    markPickedUp(db, review.id, NOW, "same");
    const repair = decompose(review, "same", SLICE, REVIEWER_AUTHORITY_PROFILE);
    expect(repair).toMatchObject({ assignee: "kani" });
    expect(copied(repair)).toMatchObject({ assignee_from_lineage: { name: "kani", ancestor_id: work.id } });
  }
});

it("盤面が完了を通した work の修理子は、完了を出した agent が取る —— 盤面は task が完了した記録だけを書く(ADR 0466 決定5)", () => {
  const { db, seed, decompose } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");
  const records = { completion_report: "implemented", tree_context: null };
  reportCompletion(db, work, records, "kani", NOW, "worker");
  completeReportedTask(db, work, records, BOARD_ACTOR_ID, NOW, "board");
  const review = listChildren(db, work.id).find((child) => child.type === "review")!;
  markPickedUp(db, review.id, NOW, "same");

  expect(decompose(review, "same", SLICE, REVIEWER_AUTHORITY_PROFILE)).toMatchObject({ assignee: "kani" });
});

it("agent が pickup した後に人間が引き取って作業を始めた work の子は、後から実行した人間が取る", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "handed over" });
  markPickedUp(db, work.id, NOW, "kani");
  appendEvent(db, { taskId: work.id, actorId: HUMAN_ACTOR_ID, origin: "webui", at: NOW, payload: { kind: "task_work_started" } });

  expect(humanDecomposeTask(db, work, { reason: "split", children: [SLICE] }, NOW, "webui", {})[0]).toMatchObject({ assignee: HUMAN_ACTOR_ID });
});

it("始めたが完了していない人間の work でも、review の時点の Executor と人間の review の子の登録の門は完了か pickup で読む(ADR 0459 決定2 / ADR 0295 / ADR 0292 決定2)", () => {
  const { db, seed } = board();
  const started = seed({ type: "work", title: "mine, started", assignee: HUMAN_ACTOR_ID });
  appendEvent(db, { taskId: started.id, actorId: HUMAN_ACTOR_ID, origin: "webui", at: NOW, payload: { kind: "task_work_started" } });
  const boardReview = seed({ type: "review", title: "board-named review", parent_id: started.id }, BOARD_ACTOR_ID);

  expect(reviewedTaskExecutor(db, boardReview)).toBeUndefined();
  expect(() => seed({ type: "review", title: "look at it", parent_id: started.id })).toThrow(/neither been picked up nor completed/);
});

// meta-review と Interview の系譜は work の子を持てない(帰り先の床が拒む)ので、写す場面が無い
it("独立監査の系譜には work が無く、その下の分解の子は既定への参照のまま何も記録しない(ADR 0459 決定1)", () => {
  const { db, seed, decompose, copied } = board();
  const audit = seed({ type: "review", title: "independent audit" });
  markPickedUp(db, audit.id, NOW, "auditor");

  const child = decompose(audit, "auditor", SLICE, REVIEWER_AUTHORITY_PROFILE);

  expect(child).toMatchObject({ assignee: null });
  expect(copied(child)).not.toHaveProperty("assignee_from_lineage");
});

it("question の下の分解の子も question を通り抜けて最も近い work に着く", () => {
  const { db, seed, decompose } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");
  const question = seed({ type: "question", title: "which way?", parent_id: work.id, question: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] }, BOARD_ACTOR_ID);
  markPickedUp(db, question.id, NOW, "kani");

  expect(decompose(question, "kani")).toMatchObject({ assignee: "kani" });
});

it("assignable_to に自分を持たない agent が自分の分解の子に自分の名前を写しても明示しても承認 question にならず、roster も同じ述語で direct と読む(ADR 0459 決定4)", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");
  const authority = { assignable_to: ["deckhand"] };

  const children = decomposeTask(db, work, {
    reason: "two slices",
    children: [{ title: "omitted", ...CONTENT }, { title: "named itself", ...CONTENT, assignee: "kani" }],
  }, "kani", NOW, authority, undefined, "worker", {});

  expect(children.map(({ assignee }) => assignee)).toEqual(["kani", "kani"]);
  expect(listChildren(db, work.id).filter((child) => child.type === "question")).toEqual([]);
  expect([assigneeNeedsApproval(db, work, "kani", authority), assigneeNeedsApproval(db, work, "tako", authority)]).toEqual([false, true]);
});

it("人間の扉(分解・issue の子の登録)は、写した名前が assignee の門を通らなければ名前と理由を言って拒み、何も登録しない(ADR 0459 決定5)", async () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement", workspace: "reef" });
  markPickedUp(db, work.id, NOW, "kani");
  const deps = { db, pollNow: () => {}, agentRegistered: (name: string) => name !== "kani" };
  const refusal = expect.stringMatching(/copied from the lineage.*kani.*unknown agent: kani/);

  const decomposed = decomposeThroughHumanDoor(deps, work.id, { reason: "split", children: [SLICE] }, () => NOW, "webui");
  const registered = await registerThroughHumanDoor(deps, {
    type: "work", parent_id: work.id, decompose_reason: "split off", github_issue_number: 189, workspace: "reef",
  }, () => NOW, "webui");

  expect(decomposed).toEqual({ ok: false, failure: { kind: "domain_error", error: refusal } });
  expect(registered).toEqual({ ok: false, failure: { kind: "invalid", error: refusal } });
  expect(listChildren(db, work.id)).toEqual([]);
});

it("agent の分解は、写した名前が assignee の門を通らなければ子を登録せず、写せなかった名前と門の文言を理由に持つ宛先の question を立てる —— 名指した兄弟はそのまま登録される(ADR 0459 決定5、#4300 が #4299 の拒否を置き換えた)", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");

  const children = decomposeTask(db, work, { reason: "split", children: [SLICE, { title: "named", ...CONTENT, assignee: "deckhand" }] }, "kani", NOW, undefined, undefined, "worker", {
    agentRegistered: () => true,
    resolvesToBuiltIn: (name) => name === "kani",
  });

  expect(children.map(({ title, assignee }) => [title, assignee])).toEqual([["named", "deckhand"]]);
  const question = listChildren(db, work.id).find((child) => child.type === "question")!;
  expect(questionKindOf(question)).toEqual({
    kind: "recipient",
    pending_child: expect.objectContaining({ title: "slice" }),
    reason: { name: "kani", message: expect.stringMatching(/built-in agent/), from_lineage: true },
  });
  expect(question.question_pending_child).not.toHaveProperty("assignee");
  expect(question.purpose).toMatch(/kani.*built-in agent/);
});

it("写した human で review の欄が効かなくなる拒否は、human を系譜から写したことと祖先を言い、agent を名指せと言う(分解・issue の子)", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "mine, started", assignee: HUMAN_ACTOR_ID, workspace: "reef" });
  markPickedUp(db, work.id, NOW, HUMAN_ACTOR_ID);
  const refusal = new RegExp(`review_flag would have no effect.*human was copied from the lineage \\(task ${work.id}\\); name an agent`);

  expect(() => humanDecomposeTask(db, work, { reason: "split", children: [{ ...SLICE, review_flag: true }] }, NOW, "webui", {})).toThrow(refusal);
  expect(() => registerTask(db, { type: "work", parent_id: work.id, decompose_reason: "split off", github_issue_number: 189, workspace: "reef", review_flag: true }, NOW, ...HUMAN_WEBUI, {})).toThrow(refusal);
});

it("祖先が未実行なら、人間の分解の子も issue の子も既定への参照のまま何も記録せず、agent の分解は起きない前提なので投げる(ADR 0459 決定3)", () => {
  const { db, seed, decompose, copied } = board();
  const neverRun = seed({ type: "work", title: "nobody ran it", workspace: "reef" });
  // 固定された木(タスクブランチを持つ)だけが issue を子に持てる —— 固定はしたが誰もまだ走らせていない(ADR 0384 決定2)
  recordTaskBranchCreated(db, neverRun.id, undefined, "reef");

  const [human] = humanDecomposeTask(db, neverRun, { reason: "plan ahead", children: [SLICE] }, NOW, "webui", {});
  const issue = registerTask(db, { type: "work", parent_id: neverRun.id, decompose_reason: "split off", github_issue_number: 189, workspace: "reef" }, NOW, ...HUMAN_WEBUI, {});
  const other = seed({ type: "work", title: "nobody ran this either" });

  for (const child of [human!, issue]) {
    expect(child).toMatchObject({ parent_id: neverRun.id, assignee: null });
    expect(copied(child)).not.toHaveProperty("assignee_from_lineage");
  }
  expect(() => decompose(other, "kani")).toThrow(/has not run/);
  expect(listChildren(db, other.id)).toEqual([]);
});

it("issue を子として登録すると同じ規則で担い手が写り、根になる登録には写らない(ADR 0459 決定1 / ADR 0384 決定2)", () => {
  const { db, seed, copied } = board();
  const work = seed({ type: "work", title: "implement", workspace: "reef" });
  markPickedUp(db, work.id, NOW, "kani");
  const issue = (number: number, workspace: string) =>
    registerTask(db, { type: "work", parent_id: work.id, decompose_reason: "split off", github_issue_number: number, workspace }, NOW, ...HUMAN_WEBUI, {});

  const child = issue(189, "reef");
  const root = issue(190, "registry");

  expect(child).toMatchObject({ parent_id: work.id, assignee: "kani" });
  expect(copied(child)).toMatchObject({ assignee_from_lineage: { name: "kani", ancestor_id: work.id } });
  expect(root).toMatchObject({ parent_id: null, origin_task_id: work.id, assignee: null });
  expect(copied(root)).not.toHaveProperty("assignee_from_lineage");
});

it("承認待ちの子(分解の子・issue の子)は写した名前と由来を持ったまま、承認で実体化する(ADR 0459 決定1)", () => {
  const { db, seed, decompose, copied } = board();
  const decomposed = seed({ type: "work", title: "implement" });
  const issueParent = seed({ type: "work", title: "implement elsewhere", workspace: "reef" });
  for (const work of [decomposed, issueParent]) markPickedUp(db, work.id, NOW, "kani");
  decompose(decomposed, "kani", { ...SLICE, risk_flag: true });
  registerTask(db, { type: "work", parent_id: issueParent.id, decompose_reason: "risky issue", github_issue_number: 189, workspace: "reef", risk_flag: true }, NOW, ...HUMAN_WEBUI, {});

  for (const work of [decomposed, issueParent]) {
    const [question] = listChildren(db, work.id);
    answerQuestionViaWebui(db, question!, ["approve"], NOW);
    const [, child] = listChildren(db, work.id);
    expect(child).toMatchObject({ type: "work", assignee: "kani" });
    expect(copied(child!)).toMatchObject({ assignee_from_lineage: { name: "kani", ancestor_id: work.id } });
  }
});
