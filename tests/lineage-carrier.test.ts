import { expect, it } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { decomposeThroughHumanDoor, registerThroughHumanDoor } from "../src/human-verbs.js";
import { registerMetaReview } from "../src/meta-review.js";
import { REVIEWER_AUTHORITY_PROFILE } from "../src/registry.js";
import { assigneeNeedsApproval, completeTask, decomposeTask, humanDecomposeTask, lineageCarrier, listChildren, poseProbe, type RegisterTaskInput, registerTask, reviewedTaskExecutor } from "../src/tasks.js";
import { answerQuestionViaWebui, HUMAN_WEBUI, markPickedUp, POSED_HEAD, WORK_COMPLETION } from "./harness.js";

/** ADR 0459 決定1〜3: 担い手 —— 書き込む子と同じ先に書き込む最も近い祖先の Executor。 */

const NOW = new Date("2026-12-05T00:00:00.000Z");
const CONTENT = { purpose: "p", completion_criteria: "c" };

function board() {
  const db = openDb(":memory:");
  const seed = (input: Omit<RegisterTaskInput, "purpose" | "completion_criteria">, actor: string = HUMAN_ACTOR_ID) =>
    registerTask(db, { ...CONTENT, ...input }, NOW, actor, actor === HUMAN_ACTOR_ID ? "webui" : "board");
  return { db, seed };
}

it("agent が走らせている work の子の担い手は、その work を pickup した agent", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");

  expect(lineageCarrier(db, work, "work")).toEqual({ kind: "executor", name: "kani", ancestor_id: work.id });
});

it("完了した work では、pickup した agent より完了を書いた agent が担い手になる(ADR 0054)", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "tako");
  completeTask(db, work, WORK_COMPLETION, "kani", NOW, "worker");

  expect(lineageCarrier(db, work, "work")).toEqual({ kind: "executor", name: "kani", ancestor_id: work.id });
});

it("work の子は review を通り抜けて最も近い work に着く —— 統合レビューも人間が登録した review の子も、レビュー対象の work の Executor(ADR 0459 決定2)", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement" });
  completeTask(db, work, WORK_COMPLETION, "kani", NOW, "worker");
  const integration = listChildren(db, work.id).find((child) => child.type === "review")!;
  const humanReview = seed({ type: "review", title: "look again", parent_id: work.id });
  const carrier = { kind: "executor", name: "kani", ancestor_id: work.id };

  expect(lineageCarrier(db, integration, "work")).toEqual(carrier);
  expect(lineageCarrier(db, humanReview, "work")).toEqual(carrier);
});

it("人間の work は作業を始めた時点で実行済みに数え、誰もまだ実行していない work は未実行と答える(ADR 0459 決定2・3)", () => {
  const { db, seed } = board();
  const started = seed({ type: "work", title: "mine, started", assignee: HUMAN_ACTOR_ID });
  appendEvent(db, { taskId: started.id, actorId: HUMAN_ACTOR_ID, origin: "webui", at: NOW, payload: { kind: "task_work_started" } });
  const neverRun = seed({ type: "work", title: "nobody ran it" });

  expect(lineageCarrier(db, started, "work")).toEqual({ kind: "executor", name: HUMAN_ACTOR_ID, ancestor_id: started.id });
  expect(lineageCarrier(db, neverRun, "work")).toEqual({ kind: "unexecuted", ancestor_id: neverRun.id });
});

it("始めたが完了していない人間の work でも、review の時点の Executor と人間の review の子の登録の門は完了か pickup で読む(ADR 0459 決定2 / ADR 0295 / ADR 0292 決定2)", () => {
  const { db, seed } = board();
  const started = seed({ type: "work", title: "mine, started", assignee: HUMAN_ACTOR_ID });
  appendEvent(db, { taskId: started.id, actorId: HUMAN_ACTOR_ID, origin: "webui", at: NOW, payload: { kind: "task_work_started" } });
  const boardReview = seed({ type: "review", title: "board-named review", parent_id: started.id }, BOARD_ACTOR_ID);

  expect(lineageCarrier(db, started, "work")).toMatchObject({ kind: "executor", name: HUMAN_ACTOR_ID });
  expect(reviewedTaskExecutor(db, boardReview)).toBeUndefined();
  expect(() => seed({ type: "review", title: "look at it", parent_id: started.id })).toThrow(/neither been picked up nor completed/);
});

it("agent が pickup した後に人間が引き取って作業を始めた work は、後から実行した人間が担い手になる", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "handed over" });
  markPickedUp(db, work.id, NOW, "kani");
  appendEvent(db, { taskId: work.id, actorId: HUMAN_ACTOR_ID, origin: "webui", at: NOW, payload: { kind: "task_work_started" } });

  expect(lineageCarrier(db, work, "work")).toEqual({ kind: "executor", name: HUMAN_ACTOR_ID, ancestor_id: work.id });
});

it("独立監査・meta-review・Interview の系譜には work が無く、work の子は担い手を持たない(ADR 0459 決定1)", () => {
  const { db, seed } = board();
  const audit = seed({ type: "review", title: "independent audit" });
  markPickedUp(db, audit.id, NOW, "auditor");
  const metaReview = registerMetaReview(db, "memory", NOW);
  markPickedUp(db, metaReview.id, NOW, "auditor");
  const interview = registerTask(db, {
    type: "interview", title: "interview", hypothesis: "the target writes the parser", tier: "standard",
    interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }],
  }, NOW, ...HUMAN_WEBUI);
  const probeAudit = poseProbe(db, interview, { title: "add a parser", probe: "write a parser", completion_criteria: "works", rubric: "tests pass" }, "auditor", NOW, "worker", POSED_HEAD);

  for (const parent of [audit, metaReview, probeAudit]) expect(lineageCarrier(db, parent, "work")).toEqual({ kind: "none" });
});

it("memory_repair / routing_repair は review でも異議を受けた task 自身に着き、異議を受けた question の修理は人間が取る(ADR 0459 決定2・3)", () => {
  const { db, seed } = board();
  const review = seed({ type: "review", title: "independent audit" });
  markPickedUp(db, review.id, NOW, "auditor");
  const question = seed({ type: "question", title: "which way?", question: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] }, BOARD_ACTOR_ID);

  expect(lineageCarrier(db, review, "memory_repair")).toEqual({ kind: "executor", name: "auditor", ancestor_id: review.id });
  expect(lineageCarrier(db, review, "routing_repair")).toEqual({ kind: "executor", name: "auditor", ancestor_id: review.id });
  expect(lineageCarrier(db, question, "work")).toEqual({ kind: "executor", name: HUMAN_ACTOR_ID, ancestor_id: question.id });
});

const taskRegistered = (db: ReturnType<typeof openDb>, taskId: string) => listEvents(db, taskId).find((event) => event.kind === "task_registered")!.payload;

it("agent が担当を省いた分解の子は担い手の名前で登録され、登録の event に系譜から写したことと祖先が残る —— 明示の名前はそのまま(ADR 0459 決定1)", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");

  const [omitted, explicit] = decomposeTask(db, work, {
    reason: "two slices",
    children: [{ title: "omitted", ...CONTENT }, { title: "explicit", ...CONTENT, assignee: "deckhand" }],
  }, "kani", NOW, undefined, undefined, "worker");

  expect([omitted!.assignee, explicit!.assignee]).toEqual(["kani", "deckhand"]);
  expect(taskRegistered(db, omitted!.id)).toMatchObject({ assignee_from_lineage: { name: "kani", ancestor_id: work.id } });
  expect(taskRegistered(db, explicit!.id)).not.toHaveProperty("assignee_from_lineage");
});

it("reviewer が担当を省いた統合レビューと人間が登録した review の子の修理子は、レビュー対象の work の Executor で承認なしに登録される(ADR 0459 決定1・4)", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement" });
  completeTask(db, work, WORK_COMPLETION, "kani", NOW, "worker");
  const integration = listChildren(db, work.id).find((child) => child.type === "review")!;
  const humanReview = seed({ type: "review", title: "look again", parent_id: work.id });

  for (const review of [integration, humanReview]) {
    markPickedUp(db, review.id, NOW, "same");
    const [repair] = decomposeTask(db, review, { reason: "a finding", children: [{ title: "fix it", ...CONTENT }] }, "same", NOW, REVIEWER_AUTHORITY_PROFILE, undefined, "worker");
    expect(repair).toMatchObject({ assignee: "kani" });
    expect(taskRegistered(db, repair!.id)).toMatchObject({ assignee_from_lineage: { name: "kani", ancestor_id: work.id } });
  }
});

it("assignable_to に自分を持たない agent が自分の分解の子に自分の名前を写しても明示しても承認 question にならず、roster も同じ述語で direct と読む(ADR 0459 決定4)", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");
  const authority = { assignable_to: ["deckhand"] };

  const children = decomposeTask(db, work, {
    reason: "two slices",
    children: [{ title: "omitted", ...CONTENT }, { title: "named itself", ...CONTENT, assignee: "kani" }],
  }, "kani", NOW, authority, undefined, "worker");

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

  const decomposed = decomposeThroughHumanDoor(deps, work.id, { reason: "split", children: [{ title: "slice", ...CONTENT }] }, () => NOW, "webui");
  const registered = await registerThroughHumanDoor(deps, {
    type: "work", parent_id: work.id, decompose_reason: "split off", github_issue_number: 189, workspace: "reef",
  }, () => NOW, "webui");

  expect(decomposed).toEqual({ ok: false, failure: { kind: "domain_error", error: refusal } });
  expect(registered).toEqual({ ok: false, failure: { kind: "invalid", error: refusal } });
  expect(listChildren(db, work.id)).toEqual([]);
});

it("agent の分解は、写した名前が assignee の門を通らなければ question も既定への落下もせずに拒む(ADR 0459 決定5 —— #4300 が宛先の question に置き換える)", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");

  expect(() => decomposeTask(db, work, { reason: "split", children: [{ title: "slice", ...CONTENT }] }, "kani", NOW, undefined, undefined, "worker", {
    agentRegistered: () => true,
    resolvesToBuiltIn: (name) => name === "kani",
  })).toThrow(/copied from the lineage.*kani.*built-in agent/);
  expect(listChildren(db, work.id)).toEqual([]);
});

it("祖先が未実行なら、人間の分解の子は既定への参照のまま何も記録せず、agent の分解は起きない前提なので投げる(ADR 0459 決定3)", () => {
  const { db, seed } = board();
  const neverRun = seed({ type: "work", title: "nobody ran it" });
  const child = { title: "slice", ...CONTENT };

  const [human] = humanDecomposeTask(db, neverRun, { reason: "plan ahead", children: [child] }, NOW, "webui");
  const other = seed({ type: "work", title: "nobody ran this either" });

  expect(human).toMatchObject({ assignee: null });
  expect(taskRegistered(db, human!.id)).not.toHaveProperty("assignee_from_lineage");
  expect(() => decomposeTask(db, other, { reason: "split", children: [child] }, "kani", NOW, undefined, undefined, "worker")).toThrow(/has not run/);
  expect(listChildren(db, other.id)).toEqual([]);
});

it("issue を子として登録すると同じ規則で担い手が写り、根になる登録には写らない(ADR 0459 決定1 / ADR 0384 決定2)", () => {
  const { db, seed } = board();
  const work = seed({ type: "work", title: "implement", workspace: "reef" });
  markPickedUp(db, work.id, NOW, "kani");
  const issue = (number: number, workspace: string) =>
    registerTask(db, { type: "work", parent_id: work.id, decompose_reason: "split off", github_issue_number: number, workspace }, NOW, ...HUMAN_WEBUI);

  const child = issue(189, "reef");
  const root = issue(190, "registry");

  expect(child).toMatchObject({ parent_id: work.id, assignee: "kani" });
  expect(taskRegistered(db, child.id)).toMatchObject({ assignee_from_lineage: { name: "kani", ancestor_id: work.id } });
  expect(root).toMatchObject({ parent_id: null, origin_task_id: work.id, assignee: null });
  expect(taskRegistered(db, root.id)).not.toHaveProperty("assignee_from_lineage");
});

it("承認待ちの子(分解の子・issue の子)は写した名前と由来を持ったまま、承認で実体化する(ADR 0459 決定1)", () => {
  const { db, seed } = board();
  const decomposed = seed({ type: "work", title: "implement" });
  const issueParent = seed({ type: "work", title: "implement elsewhere", workspace: "reef" });
  for (const work of [decomposed, issueParent]) markPickedUp(db, work.id, NOW, "kani");
  decomposeTask(db, decomposed, { reason: "risky slice", children: [{ title: "risky", ...CONTENT, risk_flag: true }] }, "kani", NOW, undefined, undefined, "worker");
  registerTask(db, { type: "work", parent_id: issueParent.id, decompose_reason: "risky issue", github_issue_number: 189, workspace: "reef", risk_flag: true }, NOW, ...HUMAN_WEBUI);

  for (const work of [decomposed, issueParent]) {
    const [question] = listChildren(db, work.id);
    answerQuestionViaWebui(db, question!, ["approve"], NOW);
    const [, child] = listChildren(db, work.id);
    expect(child).toMatchObject({ type: "work", assignee: "kani" });
    expect(taskRegistered(db, child!.id)).toMatchObject({ assignee_from_lineage: { name: "kani", ancestor_id: work.id } });
  }
});
