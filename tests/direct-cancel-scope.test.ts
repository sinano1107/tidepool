import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { warnCliAuthExpiry } from "../src/cli-auth.js";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { listEvents } from "../src/events.js";
import { blockingRootOf } from "../src/landing.js";
import { createBehaviorCandidate, proposeMemoryChange } from "../src/memory.js";
import { registerMetaReview } from "../src/meta-review.js";
import {
  cancelTaskDirectly,
  carriesHumanWords,
  declarePremiseBreach,
  directCancelDiscards,
  editTask,
  getTask,
  listBoard,
  listChildren,
  logDecision,
  moveTask,
  nextSlotTask,
  pickupTask,
  questionCancelDiscards,
  redecompose,
  registerResolver,
  registerTask,
  type Task,
  taskHistoryRows,
  taskVerbSwap,
  whyNoReturnDestination,
} from "../src/tasks.js";
import { redecomposeStoppingResolver, sessionInTeardown } from "../src/teardown.js";
import { commitTriage, raiseObjection, startTriage } from "../src/triage.js";
import type { StopSession } from "../src/watchdog.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import {
  answerQuestionViaWebui,
  auditorRcaOn,
  blockingRootTree,
  completeOnTaskBranch,
  decomposedChild,
  decomposeTaskViaWorker,
  failureQuestion,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  humanDecomposeTaskViaWebui,
  judgmentRepairTask,
  markPickedUp,
  recordTaskBranchCreated,
  settleReview,
} from "./harness.js";

/** 主題の修理子の2つの type —— 性質は同じで、関数の共有で写す(ADR 0272 決定2 / ADR 0279 決定4)。 */
const REPAIR_TYPES = ["memory_repair", "routing_repair"] as const;

/** 直接 cancel と Edit の範囲(ADR 0198 / 0211)のドメイン層。直接 cancel は「文面の書き手が人間の task、または盤面が登録した
 *  root(question を除く)」、Edit は「文面の書き手が人間の task」。 */
const NOW = new Date("2026-10-05T00:00:00.000Z");

let db: Db;
afterEach(() => db?.close());
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

function metaReview(db: Db): Task {
  registerMetaReview(db, "memory", NOW);
  return getTask(db, listBoard(db).find((task) => task.meta_review_subject === "memory")!.id)!;
}

it("走行中の分解子があれば祖先の直接 cancel は全体を拒み、盤面順の最初の子を題と id で名指す(ADR 0304 決定1)", () => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "human plan", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const children = humanDecomposeTaskViaWebui(db, root, {
    reason: "split",
    children: [
      { title: "first running child", purpose: "p", completion_criteria: "c" },
      { title: "second running child", purpose: "p", completion_criteria: "c" },
    ],
  }, NOW);
  for (const child of children) pickupTask(db, child, "deckhand", NOW);
  moveTask(db, children[1]!, root, NOW, "human", "webui");
  const before = [root, ...children].map((task) => ({ task: getTask(db, task.id), events: listEvents(db, task.id) }));

  expect(() => cancelTaskDirectly(db, getTask(db, root.id)!, null, NOW, {}, "webui")).toThrow(DomainError);
  expect(() => cancelTaskDirectly(db, getTask(db, root.id)!, null, NOW, {}, "webui")).toThrow(
    `"second running child" (${children[1]!.id}) is running; wait for it to finish, escalate, or hit its time limit`,
  );
  expect([root, ...children].map((task) => ({ task: getTask(db, task.id), events: listEvents(db, task.id) }))).toEqual(before);
});

it("redecompose の範囲に走行中の兄弟があれば、cancel と分解の記録を残さない(ADR 0304 決定1)", () => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const [breached, sibling] = decomposeTaskViaWorker(db, root, { reason: "split", children: [
    { title: "breached", purpose: "p", completion_criteria: "c" },
    { title: "running sibling", purpose: "p", completion_criteria: "c" },
  ] }, "deckhand", NOW);
  pickupTask(db, sibling!, "deckhand", NOW);
  declarePremiseBreach(db, breached!, "the premise is false", "deckhand", NOW, "worker");
  const before = listBoard(db);
  const events = before.map((task) => listEvents(db, task.id));

  expect(() => redecompose(db, getTask(db, root.id)!, { reason: "replace", children: [{ title: "new child", purpose: "p", completion_criteria: "c" }] }, "deckhand", NOW, undefined, undefined, "worker", {})).toThrow(`"running sibling" (${sibling!.id}) is running`);
  expect(listBoard(db)).toEqual(before);
  expect(before.map((task) => listEvents(db, task.id))).toEqual(events);
});

// ADR 0492 決定8 / ADR 0304 決定1: 解き手は書く先の持ち主と一緒に倒れ、走っていれば盤面が同じ行為でその session を終わらせる —— 実行枠が複数なら、
// 再分解する親の session と、破綻した判断の範囲に入る持ち主の解き手は同時に走りうる
it("redecompose の範囲の持ち主に走っている解き手がいれば、盤面が承認なしにその session を止め、同じ行為で解き手を盤面の名義で倒して再分解する", () => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const [breached, owner] = decomposeTaskViaWorker(db, root, { reason: "split", children: [
    { title: "breached", purpose: "p", completion_criteria: "c" },
    { title: "owner", purpose: "p", completion_criteria: "c" },
  ] }, "deckhand", NOW);
  const mark = { target: `task/${owner!.id}`, counterpart: `refs/heads/task/${owner!.id}-carried` };
  const resolver = pickupTask(db, registerResolver(db, owner!, { mark, conflicted: ["a.txt"], prNumber: null }, NOW)!, "deckhand", NOW)!;
  declarePremiseBreach(db, breached!, "the premise is false", "deckhand", NOW, "worker");
  const parent = pickupTask(db, getTask(db, root.id)!, "deckhand", NOW)!;
  const stopped: string[] = [];
  const stopSession: StopSession = (taskId, recordStop) => (stopped.push(taskId), recordStop(), undefined);

  const children = redecomposeStoppingResolver(db, stopSession, parent, { reason: "replace", children: [{ title: "new child", purpose: "p", completion_criteria: "c" }] }, "deckhand", NOW, undefined, undefined, "worker", {});

  expect(stopped).toEqual([resolver.id]);
  expect(children.map(({ title }) => title)).toEqual(["new child"]);
  expect([breached!, owner!, resolver].map(({ id }) => getTask(db, id)!.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
  expect(listEvents(db, resolver.id).filter(({ kind }) => kind === "task_cancelled").map(({ actor_id }) => actor_id)).toEqual([BOARD_ACTOR_ID]);
  expect(sessionInTeardown(db)?.taskId).toBe(resolver.id);
});

it.each(["redecompose", "abandon"] as const)("%s は兄弟の根をまたぐ範囲全体で、盤面順の最初の走行中の子孫を名指す(ADR 0304 決定1)", (path) => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const [breached, first, second] = decomposeTaskViaWorker(db, root, { reason: "split", children: [
    { title: "A", purpose: "p", completion_criteria: "c" },
    { title: "B", purpose: "p", completion_criteria: "c" },
    { title: "C", purpose: "p", completion_criteria: "c" },
  ] }, "deckhand", NOW);
  const [b] = decomposeTaskViaWorker(db, first!, { reason: "split B", children: [{ title: "B1", purpose: "p", completion_criteria: "c" }] }, "deckhand", NOW);
  const [c] = decomposeTaskViaWorker(db, second!, { reason: "split C", children: [{ title: "C1", purpose: "p", completion_criteria: "c" }] }, "deckhand", NOW);
  pickupTask(db, b!, "deckhand", NOW);
  pickupTask(db, c!, "deckhand", NOW);
  moveTask(db, c!, breached!, NOW, "human", "webui");
  if (path === "redecompose") declarePremiseBreach(db, breached!, "the premise is false", "deckhand", NOW, "worker");
  const question = path === "abandon" ? failureQuestion(db, breached!.id, NOW) : undefined;
  const before = listBoard(db);
  const events = before.map((task) => listEvents(db, task.id));

  expect(() => question
    ? answerQuestionViaWebui(db, question, ["abandon"], NOW)
    : redecompose(db, getTask(db, root.id)!, { reason: "replace", children: [{ title: "new child", purpose: "p", completion_criteria: "c" }] }, "deckhand", NOW, undefined, undefined, "worker", {})).toThrow(`"C1" (${c!.id}) is running`);
  expect(listBoard(db)).toEqual(before);
  expect(before.map((task) => listEvents(db, task.id))).toEqual(events);
});

it("盤面が登録した todo の meta-review は直接 cancel でき、cancelled になって task_cancelled_directly が残る", () => {
  db = openDb(":memory:");
  const review = metaReview(db);

  cancelTaskDirectly(db, review, null, NOW, {}, "webui");

  expect(getTask(db, review.id)!.status).toBe("cancelled");
  expect(listEvents(db, review.id).some((e) => e.kind === "task_cancelled_directly")).toBe(true);
});

it("盤面が登録した meta-review の下で開いている提案 question は、meta-review の直接 cancel で道連れになる", () => {
  db = openDb(":memory:");
  const review = metaReview(db);
  const candidate = createBehaviorCandidate(
    db,
    fixtureMemoryWrites(declared),
    { scope: null, path: "habits", title: "Split migrations", text: "Split migrations.", addressee: null, source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" } },
    "worker",
    NOW,
  ).entry_id;
  const { question_id } = proposeMemoryChange(db, declared, review.id, { op: "approve", candidate_id: candidate, rationale: "r" }, "auditor", NOW);

  cancelTaskDirectly(db, getTask(db, review.id)!, null, NOW, {}, "webui");

  expect(getTask(db, question_id)!.status).toBe("cancelled");
});

it("盤面が登録した root の question(CLI 認証期限の警告)は直接 cancel を拒否される", () => {
  db = openDb(":memory:");
  warnCliAuthExpiry(db, new Date(NOW.getTime() + HOUR), NOW);
  const warning = getTask(db, listBoard(db).find((task) => task.type === "question")!.id)!;

  expect(() => cancelTaskDirectly(db, warning, null, NOW, {}, "webui")).toThrow(DomainError);
  expect(getTask(db, warning.id)!.status).toBe("todo");
});

it("盤面名義の完了時レビュー(統合点の付帯子)は直接 cancel を拒否される", () => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  completeOnTaskBranch(db, root, "deckhand", NOW);
  const [review] = listChildren(db, root.id);

  expect(review!.type).toBe("review");
  expect(() => cancelTaskDirectly(db, review!, null, NOW, {}, "webui")).toThrow(DomainError);
  expect(getTask(db, review!.id)!.status).toBe("todo");
});

it("盤面名義の RCA review(異議の付帯子)は直接 cancel を拒否される", () => {
  db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const entry = logDecision(db, task, "deckhand's call", "deckhand", NOW, "worker");
  startTriage(db, NOW);
  raiseObjection(db, entry, "redo it", NOW);
  commitTriage(db, NOW);
  const rcas = listChildren(db, task.id).filter((child) => child.title.startsWith("rca"));

  expect(rcas).toHaveLength(2);
  for (const rca of rcas) {
    expect(() => cancelTaskDirectly(db, rca, null, NOW, {}, "webui")).toThrow(DomainError);
    expect(getTask(db, rca.id)!.status).toBe("todo");
  }
});

// ADR 0265 決定6 / ADR 0198 の Status 追記: 根が死んだ時点で、付帯子は規則が要求する入力ではなくなる
it("盤面の外で閉じた PR の根の付帯子(異議由来の修理と、盤面名義の RCA review)は直接 cancel できる", async () => {
  const tree = await blockingRootTree("direct-cancel-closed-root");
  db = tree.db;

  for (const repair of tree.repairs) {
    cancelTaskDirectly(db, repair, null, NOW, { blockingRootOf: blockingRootOf(db, () => tree.workspace) }, "webui");
    expect(getTask(db, repair.id)!.status).toBe("cancelled");
  }
});

it("閉じていない根の盤面名義の付帯子(RCA review)は、閉じた根の述語を渡しても直接 cancel を拒否される", async () => {
  const tree = await blockingRootTree("direct-cancel-open-root", { closed: false });
  db = tree.db;

  for (const rca of tree.repairs.filter((repair) => repair.type === "review")) {
    expect(() => cancelTaskDirectly(db, rca, null, NOW, { blockingRootOf: blockingRootOf(db, () => tree.workspace) }, "webui")).toThrow(DomainError);
    expect(getTask(db, rca.id)!.status).toBe("todo");
  }
});

it("盤面が登録した meta-review は Edit を拒否される(Edit の範囲は文面の書き手が人間の task)", () => {
  db = openDb(":memory:");
  const review = metaReview(db);

  expect(() => editTask(db, review, { title: "rewritten" }, NOW, "webui")).toThrow(DomainError);
  expect(getTask(db, review.id)!.title).toBe(review.title);
});

/** agent が decompose で登録した、まだ todo の子(拒否が「実行中」でなく文面の書き手の線から来ることを見るため)。 */
function todoAgentChild(db: Db): Task {
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const [child] = decomposeTaskViaWorker(
    db,
    parent,
    { reason: "split", children: [{ title: "agent child", purpose: "p", completion_criteria: "c" }] },
    "deckhand",
    NOW,
  );
  expect(child!.status).toBe("todo");
  return child!;
}

it("agent が decompose で登録した todo の子は直接 cancel を拒否される", () => {
  db = openDb(":memory:");
  const child = todoAgentChild(db);

  expect(() => cancelTaskDirectly(db, child, null, NOW, {}, "webui")).toThrow(DomainError);
  expect(getTask(db, child.id)!.status).toBe("todo");
});

it("agent が decompose で登録した todo の子は Edit を拒否される", () => {
  db = openDb(":memory:");
  const child = todoAgentChild(db);

  expect(() => editTask(db, child, { title: "rewritten" }, NOW, "webui")).toThrow(DomainError);
  expect(getTask(db, child.id)!.title).toBe("agent child");
});

it("承認で実体化した todo の子は直接 cancel を拒否される", () => {
  db = openDb(":memory:");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c", workspace: "repo" }, NOW, ...HUMAN_WEBUI);
  const child = decomposedChild(db, parent, "approved child", "deckhand", NOW);

  expect(() => cancelTaskDirectly(db, child, null, NOW, {}, "webui")).toThrow(DomainError);
  expect(getTask(db, child.id)!.status).toBe("todo");
});

it("承認で実体化した todo の子は Edit を拒否される", () => {
  db = openDb(":memory:");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c", workspace: "repo" }, NOW, ...HUMAN_WEBUI);
  const child = decomposedChild(db, parent, "approved child", "deckhand", NOW);

  expect(() => editTask(db, child, { title: "rewritten" }, NOW, "webui")).toThrow(DomainError);
  expect(getTask(db, child.id)!.title).toBe("approved child");
});

it("carriesHumanWords は承認で実体化した子では false、人間の root と人間 decompose の子では true", () => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c", workspace: "repo" }, NOW, ...HUMAN_WEBUI);
  const humanChild = decomposedChild(db, root, "human child", "human", NOW);
  const approvedChild = decomposedChild(db, root, "approved child", "deckhand", NOW);

  expect(carriesHumanWords(db, root.id)).toBe(true);
  expect(carriesHumanWords(db, humanChild.id)).toBe(true);
  expect(carriesHumanWords(db, approvedChild.id)).toBe(false);
});

// cancel の cascade は修理子を倒し、RCA review は残す(ADR 0268 決定4 / ADR 0271 決定3)

/** 人間が登録した work の判断行に異議を打って commit し、修理子と RCA(self / auditor)を付ける。 */
function objectedAndCommitted(db: Db) {
  const parent = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  markPickedUp(db, parent.id, NOW, "deckhand");
  const entry = logDecision(db, parent, "deckhand's call", "deckhand", NOW, "worker");
  startTriage(db, NOW);
  raiseObjection(db, entry, "redo it", NOW);
  commitTriage(db, NOW, [], new Map());
  const kids = listChildren(db, parent.id);
  return { parent: getTask(db, parent.id)!, repair: kids.find((c) => c.type === "work")!, rcas: kids.filter((c) => c.type === "review") };
}

it.each(["直接 cancel", "failure question の abandon"] as const)(
  "異議 → commit の後の親の%sで、修理子は cancelled、RCA は todo のまま pickup 候補に残り、親の判断ログを読んで完了できる(ADR 0268 決定4 / ADR 0271 決定3)",
  (path) => {
    db = openDb(":memory:");
    const { parent, repair, rcas } = objectedAndCommitted(db);
    expect(rcas.map((rca) => rca.title)).toEqual(["rca (self): t", "rca (auditor): t"]);

    if (path === "直接 cancel") cancelTaskDirectly(db, parent, null, NOW, {}, "webui");
    else answerQuestionViaWebui(db, failureQuestion(db, parent.id, NOW), ["abandon"], NOW);

    expect([parent, repair].map((task) => getTask(db, task.id)!.status)).toEqual(["cancelled", "cancelled"]);
    expect(rcas.map((rca) => getTask(db, rca.id)!.status)).toEqual(["todo", "todo"]);
    expect(rcas.map((rca) => rca.id)).toContain(nextSlotTask(db)?.id);
    for (const rca of rcas) {
      expect(taskHistoryRows(db, parent.id, rca.id).map((row) => row.entry)).toContainEqual(expect.objectContaining({ decision: "deckhand's call" }));
      expect(settleReview(db, getTask(db, rca.id)!, "auditor", NOW).status).toBe("done");
    }
  },
);

it.each((["直接 cancel", "failure question の abandon"] as const).flatMap((path) => REPAIR_TYPES.map((type) => [path, type] as const)))(
  "親の%sで、親の下の %s は todo のまま pickup 候補に残り、同じ親の work の修理子は cancelled —— 記憶の行の成果は店に残る(ADR 0272 決定1・6 / ADR 0279 決定4)",
  (path, type) => {
    db = openDb(":memory:");
    const { parent, repair } = objectedAndCommitted(db);
    // 立てるのは異議の束ね(#2175)。残るのは型で決まるので、異議の id は持たせない
    const memoryRepair = registerTask(db, { type, title: "memory repair: t", purpose: "p", completion_criteria: "c", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);

    if (path === "直接 cancel") cancelTaskDirectly(db, parent, null, NOW, {}, "webui");
    else answerQuestionViaWebui(db, failureQuestion(db, parent.id, NOW), ["abandon"], NOW);

    expect([parent, repair, memoryRepair].map((task) => getTask(db, task.id)!.status)).toEqual(["cancelled", "cancelled", "todo"]);
    const picked: string[] = [];
    for (let next = nextSlotTask(db); next; next = nextSlotTask(db)) picked.push(pickupTask(db, next, "tako", NOW)!.id);
    expect(picked).toContain(memoryRepair.id);
  },
);

it.each(["開いた failure question", "資源の quarantine"] as const)("残る RCA の下の%sは、親の直接 cancel を塞がない —— cascade と同じ範囲(ADR 0271 決定3)", (gate) => {
  db = openDb(":memory:");
  const { parent, rcas } = objectedAndCommitted(db);
  const auditorRca = rcas.find((rca) => rca.assignee === null)!;
  const question = gate === "開いた failure question" ? failureQuestion(db, auditorRca.id, NOW) : undefined;
  const quarantined = gate === "資源の quarantine" ? [{ scope: "agent" as const, name: "fugu", by: { question_id: "q" } }] : undefined;

  cancelTaskDirectly(db, parent, null, NOW, { auditorName: "fugu", quarantined }, "webui");

  expect(getTask(db, parent.id)!.status).toBe("cancelled");
  for (const task of [auditorRca, question]) if (task) expect(getTask(db, task.id)!.status).toBe("todo");
});

// cancel が祖先に届いた done の work の付帯子: 完了時レビューと人間登録の review 子は倒れ、RCA だけ残る(ADR 0271 決定3)

/** 人間の root A を agent が B・C に分解し(どちらも review_flag)、両方 done にする。B には人間登録の review 子と、
 *  B の判断行への異議で修理子と RCA を付ける。C の完了時レビューも todo のまま。 */
function doneChildrenWithAttachments(db: Db) {
  const target = registerTask(db, { type: "work", title: "A", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const [child, sibling] = decomposeTaskViaWorker(
    db,
    target,
    {
      reason: "split",
      children: [
        { title: "B", purpose: "p", completion_criteria: "c", review_flag: true },
        { title: "C", purpose: "p", completion_criteria: "c", review_flag: true },
      ],
    },
    "deckhand",
    NOW,
  );
  const entry = logDecision(db, child!, "deckhand's call", "deckhand", NOW, "worker");
  completeOnTaskBranch(db, child!, "deckhand", NOW);
  completeOnTaskBranch(db, sibling!, "deckhand", NOW);
  const humanReview = registerTask(db, { type: "review", title: "human review", purpose: "p", completion_criteria: "c", parent_id: child!.id }, NOW, ...HUMAN_WEBUI);
  startTriage(db, NOW);
  raiseObjection(db, entry, "redo it", NOW);
  commitTriage(db, NOW, [], new Map());
  const kids = listChildren(db, child!.id);
  const siblingReview = listChildren(db, sibling!.id)[0]!;
  return {
    target: getTask(db, target.id)!,
    child: getTask(db, child!.id)!,
    completionReview: kids.find((c) => c.title === "review: B")!,
    humanReview,
    siblingReview,
    repair: kids.find((c) => c.type === "work")!,
    rcas: kids.filter((c) => c.title.startsWith("rca")),
  };
}

it.each(["直接 cancel", "自身の failure question の abandon"] as const)("走行中の完了時レビューは祖先の%s全体を拒み、何も記録しない(ADR 0304 決定1)", (path) => {
  db = openDb(":memory:");
  const { target, siblingReview } = doneChildrenWithAttachments(db);
  pickupTask(db, siblingReview, "shako", NOW);
  const question = path === "直接 cancel" ? undefined : failureQuestion(db, target.id, NOW);
  const before = listBoard(db);
  const events = before.map((task) => listEvents(db, task.id));

  expect(() => question
    ? answerQuestionViaWebui(db, question, ["abandon"], NOW)
    : cancelTaskDirectly(db, target, null, NOW, {}, "webui")).toThrow(`"review: C" (${siblingReview.id}) is running`);
  expect(listBoard(db)).toEqual(before);
  expect(before.map((task) => listEvents(db, task.id))).toEqual(events);
});

it.each(["直接 cancel", "自身の failure question の abandon"] as const)(
  "祖先の%sで、done の子の完了時レビュー・人間登録の review 子・修理子は cancelled、RCA は todo のまま pickup 候補に残り、親の判断ログを読んで完了できる(ADR 0271 決定3)",
  (path) => {
    db = openDb(":memory:");
    const { target, child, completionReview, humanReview, siblingReview, repair, rcas } = doneChildrenWithAttachments(db);
    expect(rcas).toHaveLength(2);

    if (path === "直接 cancel") cancelTaskDirectly(db, target, null, NOW, {}, "webui");
    else answerQuestionViaWebui(db, failureQuestion(db, target.id, NOW), ["abandon"], NOW);

    expect([target, completionReview, humanReview, siblingReview, repair].map((task) => getTask(db, task.id)!.status)).toEqual(Array(5).fill("cancelled"));
    expect(getTask(db, child.id)!.status).toBe("done");
    expect(rcas.map((rca) => getTask(db, rca.id)!.status)).toEqual(["todo", "todo"]);
    expect(rcas.map((rca) => rca.id)).toContain(nextSlotTask(db)?.id);
    for (const rca of rcas) {
      expect(taskHistoryRows(db, child.id, rca.id).map((row) => row.entry)).toContainEqual(expect.objectContaining({ decision: "deckhand's call" }));
      expect(settleReview(db, getTask(db, rca.id)!, "auditor", NOW).status).toBe("done");
    }
  },
);

it.each((["直接 cancel", "自身の failure question の abandon"] as const).flatMap((path) => REPAIR_TYPES.map((type) => [path, type] as const)))(
  "祖先の%sで、done の子の下の %s は todo のまま残り、同じ子の work の修理子は cancelled(ADR 0272 決定1・6 / ADR 0271 決定3 / ADR 0279 決定4)",
  (path, type) => {
    db = openDb(":memory:");
    const { target, child, repair } = doneChildrenWithAttachments(db);
    const memoryRepair = registerTask(db, { type, title: "memory repair: B", purpose: "p", completion_criteria: "c", parent_id: child.id }, NOW, ...HUMAN_WEBUI);

    if (path === "直接 cancel") cancelTaskDirectly(db, target, null, NOW, {}, "webui");
    else answerQuestionViaWebui(db, failureQuestion(db, target.id, NOW), ["abandon"], NOW);

    expect([target, repair, memoryRepair].map((task) => getTask(db, task.id)!.status)).toEqual(["cancelled", "cancelled", "todo"]);
  },
);

// cascade は生き延びる RCA で止まらず、帰り先の無い親の下のブランチに依存する task を倒す(ADR 0301 決定4)

/** doneChildrenWithAttachments に、祖先の cancel の前に auditor の RCA が立てた子(分解の work・承認 question・escalate の
 *  question)と、B の下の主題の修理子を足す。 */
function rcaWithChildren(db: Db) {
  const tree = doneChildrenWithAttachments(db);
  const rca = pickupTask(db, tree.rcas.find((review) => review.assignee === null)!, "fugu", NOW)!;
  const [split] = decomposeTaskViaWorker(db, rca, { reason: "fix", children: [{ title: "R", purpose: "p", completion_criteria: "c" }] }, "fugu", NOW);
  const approval = registerTask(db, { ...APPROVAL_QUESTION, parent_id: rca.id }, NOW, "fugu", "worker");
  const question = { title: "which fix?", options: ["a", "b"], recommendation: "a" };
  const escalation = registerTask(db, { type: "question", title: "which fix?", purpose: "p", completion_criteria: "answered", parent_id: rca.id, question: [question] }, NOW, "fugu", "worker");
  const repairs = REPAIR_TYPES.map((type) => registerTask(db, { type, title: `${type}: B`, purpose: "p", completion_criteria: "c", parent_id: tree.child.id }, NOW, ...HUMAN_WEBUI));
  return { ...tree, rca, split: split!, approval, escalation, repairs };
}

it.each(["直接 cancel", "自身の failure question の abandon"] as const)(
  "祖先の%sで、生き延びる RCA の分解の work と承認 question は cancelled で pickup されず、RCA・その escalate の question は todo のまま(ADR 0301 決定4)",
  (path) => {
    db = openDb(":memory:");
    const { target, rca, split, approval, escalation, repairs } = rcaWithChildren(db);

    if (path === "直接 cancel") cancelTaskDirectly(db, target, null, NOW, {}, "webui");
    else answerQuestionViaWebui(db, failureQuestion(db, target.id, NOW), ["abandon"], NOW);

    expect([split, approval].map((task) => getTask(db, task.id)!.status)).toEqual(["cancelled", "cancelled"]);
    expect([rca, escalation].map((task) => getTask(db, task.id)!.status)).toEqual(["todo", "todo"]);
    const picked: string[] = [];
    for (let next = nextSlotTask(db); next; next = nextSlotTask(db)) picked.push(pickupTask(db, next, "tako", NOW)!.id);
    expect(picked).not.toContain(split.id);
    expect(picked).toEqual(expect.arrayContaining(repairs.map((task) => task.id)));
  },
);

it("分解の work が祖先の cancel で倒れた RCA は再び pickup され、complete_rca で完了できる(ADR 0301 決定4)", () => {
  db = openDb(":memory:");
  const { target, rca, approval, escalation } = rcaWithChildren(db);
  answerQuestionViaWebui(db, escalation, ["a"], NOW);
  cancelTaskDirectly(db, target, null, NOW, {}, "webui");
  expect(getTask(db, approval.id)!.status).toBe("cancelled");

  const picked: Task[] = [];
  for (let next = nextSlotTask(db); next; next = nextSlotTask(db)) picked.push(pickupTask(db, next, "fugu", NOW)!);
  const resumed = picked.find((task) => task.id === rca.id)!;
  expect(settleReview(db, resumed, "fugu", NOW).status).toBe("done");
});

it("直接 cancel の確認と abandon の question は、生き延びる RCA の下の done の work を捨てるものに数える —— cascade と同じ範囲(ADR 0301 決定4 / ADR 0271 決定4)", () => {
  db = openDb(":memory:");
  const { target, split } = rcaWithChildren(db);
  recordTaskBranchCreated(db, split.id);
  completeOnTaskBranch(db, pickupTask(db, split, "deckhand", NOW)!, "deckhand", NOW);

  expect(directCancelDiscards(db, target, undefined).map((discard) => discard.id)).toContain(split.id);
  expect(questionCancelDiscards(db, failureQuestion(db, target.id, NOW)).map((discard) => discard.id)).toContain(split.id);
});

it("生き延びる RCA の分解の work の下の開いた failure question は、祖先の直接 cancel を塞ぐ —— cascade と同じ範囲(ADR 0301 決定4)", () => {
  db = openDb(":memory:");
  const { target, split } = rcaWithChildren(db);
  failureQuestion(db, split.id, NOW);

  expect(() => cancelTaskDirectly(db, target, null, NOW, {}, "webui")).toThrow(DomainError);
  expect(getTask(db, target.id)!.status).toBe("todo");
});

/** 人間の root P を agent が同じ判断で S1・S2 に分解し(S1 は review_flag)、S1 だけ done にする。 */
function doneSiblingOfFailed(db: Db) {
  const parent = registerTask(db, { type: "work", title: "P", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const [done, failed] = decomposeTaskViaWorker(
    db,
    parent,
    {
      reason: "split",
      children: [
        { title: "S1", purpose: "p", completion_criteria: "c", review_flag: true },
        { title: "S2", purpose: "p", completion_criteria: "c" },
      ],
    },
    "deckhand",
    NOW,
  );
  completeOnTaskBranch(db, done!, "deckhand", NOW);
  return { parent, done: done!, failed: failed!, review: listChildren(db, done!.id)[0]! };
}

it("兄弟の abandon(親は生きて再計画)では、done の兄弟の完了時レビューは todo のまま残る(ADR 0271 決定3)", () => {
  db = openDb(":memory:");
  const { parent, failed, review } = doneSiblingOfFailed(db);

  answerQuestionViaWebui(db, failureQuestion(db, failed.id, NOW), ["abandon"], NOW);

  expect(getTask(db, failed.id)!.status).toBe("cancelled");
  expect(getTask(db, parent.id)!.status).not.toBe("cancelled");
  expect(getTask(db, review.id)!.status).toBe("todo");
});

it("倒れる完了時レビューの下の開いた failure question は祖先の直接 cancel を塞ぎ、残る RCA の下のものは塞がない —— cascade と同じ述語(ADR 0271 決定3)", () => {
  db = openDb(":memory:");
  const falling = doneChildrenWithAttachments(db);
  failureQuestion(db, falling.completionReview.id, NOW);
  const surviving = doneChildrenWithAttachments(db);
  const underRca = failureQuestion(db, surviving.rcas[0]!.id, NOW);

  expect(() => cancelTaskDirectly(db, falling.target, null, NOW, {}, "webui")).toThrow(DomainError);
  expect(getTask(db, falling.target.id)!.status).toBe("todo");
  cancelTaskDirectly(db, surviving.target, null, NOW, {}, "webui");
  expect(getTask(db, surviving.target.id)!.status).toBe("cancelled");
  expect(getTask(db, underRca.id)!.status).toBe("todo");
});

it("倒れる完了時レビューが使う資源の quarantine は祖先の直接 cancel を塞ぐ(ADR 0271 決定3)", () => {
  db = openDb(":memory:");
  const { target } = doneChildrenWithAttachments(db);

  expect(() => cancelTaskDirectly(db, target, null, NOW, { auditorName: "fugu", quarantined: [{ scope: "agent", name: "fugu", by: { question_id: "q" } }] }, "webui")).toThrow(DomainError);
  expect(getTask(db, target.id)!.status).toBe("todo");
});

it("決着済みの完了時レビューが使う資源の quarantine は祖先の直接 cancel を塞がない —— cascade が触らないものは塞がない(ADR 0271 決定3)", () => {
  db = openDb(":memory:");
  const { parent, done, review } = doneSiblingOfFailed(db);
  settleReview(db, review, "fugu", NOW);

  cancelTaskDirectly(db, parent, null, NOW, { auditorName: "fugu", quarantined: [{ scope: "agent", name: "fugu", by: { question_id: "q" } }] }, "webui");

  expect(getTask(db, parent.id)!.status).toBe("cancelled");
  expect([done, review].map((task) => getTask(db, task.id)!.status)).toEqual(["done", "done"]);
});

it("成果が捨てられた task は cancelled の work の祖先を挟む task で、帰り先の述語は祖先を名指す —— 自身だけが cancelled の task は自身の cancel を言い、祖先が全部生きている task・兄弟 abandon 後の done の兄弟は帰り先を持つ(ADR 0271 決定1 / ADR 0301 決定1)", () => {
  db = openDb(":memory:");
  const { target, child, rcas } = doneChildrenWithAttachments(db);
  expect(whyNoReturnDestination(db, child.id)).toBeUndefined();

  cancelTaskDirectly(db, target, null, NOW, {}, "webui");

  const discarded = `the cancel of ancestor "A" (${target.id}) discarded`;
  expect(whyNoReturnDestination(db, child.id)).toContain(discarded);
  expect(whyNoReturnDestination(db, rcas[0]!.id)).toContain(discarded);
  expect(whyNoReturnDestination(db, target.id)).toMatch(/^its parent "A" .* is cancelled/);

  const { done, failed, review } = doneSiblingOfFailed(db);
  answerQuestionViaWebui(db, failureQuestion(db, failed.id, NOW), ["abandon"], NOW);

  expect(whyNoReturnDestination(db, failed.id)).toMatch(/^its parent .* is cancelled/);
  expect(whyNoReturnDestination(db, done.id)).toBeUndefined();
  expect(whyNoReturnDestination(db, review.id)).toBeUndefined();
});

it("cancelled の work の祖先を挟む task を親にした work の登録は、registerTask・worker の decompose・人間の decompose のどれからも cancelled の祖先を名指す DomainError で拒まれ、question は通る —— 生きた系譜の task の下は今どおり(ADR 0271 決定2)", () => {
  db = openDb(":memory:");
  const { target, child, rcas } = doneChildrenWithAttachments(db);
  cancelTaskDirectly(db, target, null, NOW, {}, "webui");
  const rca = getTask(db, rcas[0]!.id)!;
  const discarded = new RegExp(`cancel of ancestor "A" \\(${target.id}\\) discarded`);
  const split = { reason: "repair", children: [{ title: "fix", purpose: "p", completion_criteria: "c" }] };

  for (const parent of [child, rca]) {
    for (const [actorId, origin] of [HUMAN_WEBUI, ["auditor", "worker"], [BOARD_ACTOR_ID, "board"]] as const) {
      expect(() => registerTask(db, { type: "work", title: "fix", purpose: "p", completion_criteria: "c", parent_id: parent.id }, NOW, actorId, origin)).toThrow(discarded);
    }
  }
  expect(() => decomposeTaskViaWorker(db, rca, split, "auditor", NOW)).toThrow(discarded);
  expect(() => humanDecomposeTaskViaWebui(db, rca, split, NOW)).toThrow(discarded);
  expect(listChildren(db, rca.id)).toEqual([]);
  expect(failureQuestion(db, rca.id, NOW).parent_id).toBe(rca.id);

  const live = registerTask(db, { type: "work", title: "L", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  expect(decomposeTaskViaWorker(db, live, split, "deckhand", NOW)).toHaveLength(1);
});

const APPROVAL_QUESTION = {
  type: "question" as const,
  title: "authorize child registration: fix",
  purpose: "p",
  completion_criteria: "c",
  question: [{ title: "authorize child registration: fix", options: ["approve", "reject"], recommendation: "approve" }],
  question_kind: { kind: "approval" as const, pending_child: { title: "fix", purpose: "p", completion_criteria: "c" } },
};

it("cancelled の work の祖先を挟む task を親にした人間の review 子と承認 question の登録も、cancelled の祖先を名指して拒まれる(ADR 0301 決定2)", () => {
  db = openDb(":memory:");
  const { target, child, rcas } = doneChildrenWithAttachments(db);
  cancelTaskDirectly(db, target, null, NOW, {}, "webui");
  const discarded = new RegExp(`^no (review|question) task grows here: the cancel of ancestor "A" \\(${target.id}\\) discarded`);

  for (const parent of [child, getTask(db, rcas[0]!.id)!]) {
    const before = listChildren(db, parent.id).length;
    expect(() => registerTask(db, { type: "review", title: "second look", purpose: "p", completion_criteria: "c", parent_id: parent.id }, NOW, ...HUMAN_WEBUI)).toThrow(discarded);
    expect(() => registerTask(db, { ...APPROVAL_QUESTION, parent_id: parent.id }, NOW, "deckhand", "worker")).toThrow(discarded);
    expect(listChildren(db, parent.id)).toHaveLength(before);
  }
});

it("cancelled の work でない親(人間が直接 cancel した review 子)の下への work・承認 question の登録は、cancelled の親の題と id を名指して拒まれる —— 祖先の work は生きている(ADR 0268 決定3 / ADR 0301 決定1)", () => {
  db = openDb(":memory:");
  const parent = registerTask(db, { type: "work", title: "A", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  markPickedUp(db, parent.id, NOW);
  const review = registerTask(db, { type: "review", title: "second look", purpose: "p", completion_criteria: "c", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);
  cancelTaskDirectly(db, review, null, NOW, {}, "webui");
  expect(getTask(db, parent.id)!.status).not.toBe("cancelled");
  const cancelledParent = `its parent "second look" (${review.id}) is cancelled, so no repair can land`;

  expect(() => registerTask(db, { type: "work", title: "fix", purpose: "p", completion_criteria: "c", parent_id: review.id }, NOW, BOARD_ACTOR_ID, "board")).toThrow(`no work task grows here: ${cancelledParent}`);
  expect(() => registerTask(db, { ...APPROVAL_QUESTION, parent_id: review.id }, NOW, "deckhand", "worker")).toThrow(`no question task grows here: ${cancelledParent}`);
  expect(listChildren(db, review.id)).toEqual([]);
});

it.each(REPAIR_TYPES)("cancelled の work の祖先を挟む task を親にした %s の登録は、祖先の cancel の後でも帰り先の床に当たらず通る —— 床が拒むのは宛先がブランチに依存する task だけ(ADR 0272 決定6 / ADR 0279 決定4 / ADR 0301 決定2)", (type) => {
  db = openDb(":memory:");
  const { target, child, rcas } = doneChildrenWithAttachments(db);
  cancelTaskDirectly(db, target, null, NOW, {}, "webui");

  for (const parent of [child, getTask(db, rcas[0]!.id)!]) {
    expect(whyNoReturnDestination(db, parent.id)).toMatch(/^the cancel of ancestor/);
    const memoryRepair = registerTask(db, { type, title: "memory repair", purpose: "p", completion_criteria: "c", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);
    expect(memoryRepair).toMatchObject({ type, parent_id: parent.id, status: "todo" });
  }
});

it.each(REPAIR_TYPES)("親の無い %s の登録は扉を問わず DomainError で、何も登録しない —— 修理子は異議された task の子(ADR 0272 追記2 / ADR 0046 / ADR 0279 決定4)", (type) => {
  db = openDb(":memory:");
  for (const [actorId, origin] of [HUMAN_WEBUI, ["tako", "worker"], [BOARD_ACTOR_ID, "board"]] as const) {
    expect(() => registerTask(db, { type, title: "memory repair", purpose: "p", completion_criteria: "c" }, NOW, actorId, origin)).toThrow(DomainError);
  }
  expect(listBoard(db)).toEqual([]);
});

it("生き延びる RCA の下でも走行中の work は祖先の cancel 全体を拒む(ADR 0304 決定1 / ADR 0301 決定4)", () => {
  db = openDb(":memory:");
  const { target, rcas } = doneChildrenWithAttachments(db);
  const rca = pickupTask(db, getTask(db, rcas[1]!.id)!, "fugu", NOW)!;
  const [repair] = decomposeTaskViaWorker(db, rca, { reason: "fix", children: [{ title: "R", purpose: "p", completion_criteria: "c", review_flag: true }] }, "fugu", NOW);
  const running = pickupTask(db, repair!, "deckhand", NOW)!;

  const before = listBoard(db);
  const events = before.map((task) => listEvents(db, task.id));

  expect(() => cancelTaskDirectly(db, target, null, NOW, {}, "webui")).toThrow(`"R" (${running.id}) is running`);
  expect(listBoard(db)).toEqual(before);
  expect(before.map((task) => listEvents(db, task.id))).toEqual(events);
});

it("cancelled の work の祖先が系譜に複数あるとき、拒否文は最も root 寄りの祖先を名指す(ADR 0271 決定2)", () => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "R", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const mid = registerTask(db, { type: "work", title: "M", purpose: "p", completion_criteria: "c", parent_id: root.id }, NOW, ...HUMAN_WEBUI);
  markPickedUp(db, mid.id, NOW);
  const leaf = registerTask(db, { type: "review", title: "Q", purpose: "p", completion_criteria: "c", parent_id: mid.id }, NOW, ...HUMAN_WEBUI);
  cancelTaskDirectly(db, mid, null, NOW, {}, "webui");
  cancelTaskDirectly(db, getTask(db, root.id)!, null, NOW, {}, "webui");

  expect(() => registerTask(db, { type: "work", title: "fix", purpose: "p", completion_criteria: "c", parent_id: leaf.id }, NOW, BOARD_ACTOR_ID, "board")).toThrow(
    new RegExp(`cancel of ancestor "R" \\(${root.id}\\) discarded`),
  );
});

it("task ごとの verb の差し替えは、cancelled の work の祖先を挟む task(祖先の cancel の下・cancelled の task の下の RCA)と cancelled の task 自身で分解の verb を伏せ、生きた系譜の task では何も変えない(ADR 0271 決定2 / ADR 0301 決定3)", () => {
  db = openDb(":memory:");
  const { target, rcas } = doneChildrenWithAttachments(db);

  cancelTaskDirectly(db, target, null, NOW, {}, "webui");
  const cancelled = registerTask(db, { type: "work", title: "X", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const entry = logDecision(db, cancelled, "deckhand's call", "deckhand", NOW, "worker");
  cancelTaskDirectly(db, cancelled, null, NOW, {}, "webui");
  startTriage(db, NOW);
  raiseObjection(db, entry, "redo it", NOW);
  commitTriage(db, NOW, [], new Map());

  const underCancel = [...rcas, ...listChildren(db, cancelled.id)];
  expect(underCancel.map((task) => task.title)).toEqual(["rca (self): B", "rca (auditor): B", "rca (self): X", "rca (auditor): X"]);
  for (const rca of underCancel) expect(taskVerbSwap(db, rca.id)).toEqual({ withheld: ["decompose", "redecompose", "complete_task", "note"], added: ["complete_rca"] });
  const { parent, done, review } = doneSiblingOfFailed(db);
  // cancelled の task 自身も、その子に帰り先が無いので分解の verb を伏せる(ADR 0301 決定1)
  for (const task of [target, cancelled]) expect(taskVerbSwap(db, task.id)).toEqual({ withheld: ["decompose", "redecompose", "propose_from_material", "log_decision"], added: [] });
  for (const task of [parent, done]) expect(taskVerbSwap(db, task.id)).toEqual({ withheld: ["propose_from_material", "log_decision"], added: [] });
  // 生きた系譜の統合レビューは分解の verb を伏せず、自分の完了の差し替え(ADR 0278 決定1)だけを持つ
  expect(taskVerbSwap(db, review.id)).toEqual({ withheld: ["complete_task", "propose_from_material"], added: ["complete_integration_review"] });
});

it("task ごとの verb の差し替えは、memory_repair で分解の verb と新規の記憶の書き込みの verb を伏せ、祖先の cancel の下でも同じ6本 —— 修理の射程は異議された書き込みが触ったエントリに限る(ADR 0272 決定3)", () => {
  db = openDb(":memory:");
  const { target, child } = doneChildrenWithAttachments(db);
  const memoryRepair = registerTask(db, { type: "memory_repair", title: "memory repair", purpose: "p", completion_criteria: "c", parent_id: child.id }, NOW, ...HUMAN_WEBUI);
  const withheld = ["decompose", "redecompose", "continue_decomposition", "declare_premise_breach", "record_knowledge", "define_memory_branch", "propose_from_material", "note"];
  expect(taskVerbSwap(db, memoryRepair.id)).toEqual({ withheld, added: [] });

  cancelTaskDirectly(db, target, null, NOW, {}, "webui");
  expect(whyNoReturnDestination(db, memoryRepair.id)).toMatch(/^the cancel of ancestor/);
  expect(taskVerbSwap(db, memoryRepair.id)).toEqual({ withheld, added: [] });
});

it("task ごとの verb の差し替えは、meta-review の下の memory_repair では worker の pull verb も伏せる —— 親の主題の読み手(ADR 0283 決定3)", () => {
  db = openDb(":memory:");
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, NOW, ...HUMAN_WEBUI);
  const memoryRepair = registerTask(db, { type: "memory_repair", title: "memory repair", purpose: "p", completion_criteria: "c", parent_id: review.id }, NOW, ...HUMAN_WEBUI);

  expect(taskVerbSwap(db, memoryRepair.id)).toEqual({
    withheld: ["decompose", "redecompose", "continue_decomposition", "declare_premise_breach", "record_knowledge", "define_memory_branch", "browse_memory", "search_memory", "read_memory", "propose_from_material", "note"],
    added: [],
  });
});

it("task ごとの verb の差し替えは、meta-review の下の RCA(self / auditor)とその子孫の RCA では worker の pull verb と新規の記憶の書き込みも伏せる —— 両主題とも親の主題の読み手(ADR 0283 追記1)。帰り先の無い系譜なので分解の verb も伏せる(ADR 0301 決定3)", () => {
  db = openDb(":memory:");
  const memoryRepair = judgmentRepairTask(db, NOW);
  const memoryRcas = listChildren(db, memoryRepair.parent_id!).filter((child) => child.title.startsWith("rca ("));
  const routingReview = registerTask(db, { type: "review", title: "routing meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "routing" }, NOW, ...HUMAN_WEBUI);
  const rcas = [...memoryRcas, auditorRcaOn(db, memoryRcas[1]!, NOW, "fugu"), auditorRcaOn(db, routingReview, NOW, "fugu")];

  expect(memoryRcas.map((rca) => rca.title)).toEqual([expect.stringMatching(/^rca \(self\)/), expect.stringMatching(/^rca \(auditor\)/)]);
  for (const rca of rcas) {
    expect(taskVerbSwap(db, rca.id)).toEqual({
      withheld: ["decompose", "redecompose", "complete_task", "record_knowledge", "define_memory_branch", "browse_memory", "search_memory", "read_memory", "note"],
      added: ["complete_rca"],
    });
  }
});

it("task ごとの verb の差し替えは、routing_repair で基本の面(get_current_task / log_decision / escalate / complete_task)の外を伏せ、祖先の cancel の下でも同じ —— routing の verb は後続(ADR 0279 決定4)", () => {
  db = openDb(":memory:");
  const { target, child } = doneChildrenWithAttachments(db);
  const routingRepair = registerTask(db, { type: "routing_repair", title: "routing repair", purpose: "p", completion_criteria: "c", parent_id: child.id }, NOW, ...HUMAN_WEBUI);
  const withheld = ["list_agents", "decompose", "redecompose", "continue_decomposition", "declare_premise_breach", "record_knowledge", "define_memory_branch", "browse_memory", "search_memory", "read_memory", "propose_from_material", "note"];
  expect(taskVerbSwap(db, routingRepair.id)).toEqual({ withheld, added: [] });

  cancelTaskDirectly(db, target, null, NOW, {}, "webui");
  expect(taskVerbSwap(db, routingRepair.id)).toEqual({ withheld, added: [] });
});
