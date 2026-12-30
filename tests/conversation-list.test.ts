import { expect, it } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { listConversations, readConversation } from "../src/conversations.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, type EventOrigin, getEvent, type TaskScopedPayload } from "../src/events.js";
import { displayedEntries } from "../src/precedent.js";
import type { QuestionKind } from "../src/question-kind.js";
import { cancelTaskDirectly, listChildren, logDecision, type RegisterTaskInput, recordPrOpened, registerTask, type Task } from "../src/tasks.js";
import { recordDisplayedEntries } from "../src/triage.js";
import { fakeHead } from "./fakes.js";
import { answerQuestionViaWebui, completeOnTaskBranch, failureQuestion, HUMAN_WEBUI, interviewExaminee, markPickedUp, QUIET_EXIT, settleReview, WORKER_SPAWNED } from "./harness.js";

// 会話の一覧の状態と並び、未読と既読の位置(ADR 0552 決定2・3・10)。domain 層の釘(ADR 0107)。中身は tests/conversations.test.ts。

const AT = new Date("2026-12-31T00:00:00.000Z");
const work = (db: Db, title: string, more: Partial<RegisterTaskInput> = {}): Task =>
  registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...more }, AT, ...HUMAN_WEBUI);
const says = (db: Db, task: { id: string }, payload: TaskScopedPayload, actorId = "deckhand", origin: EventOrigin = "worker") =>
  appendEvent(db, { taskId: task.id, actorId, origin, at: AT, payload });
const boardSays = (db: Db, task: Task, payload: TaskScopedPayload) => says(db, task, payload, BOARD_ACTOR_ID, "board");
const decision = (what: string, more: { caution?: string } = {}) => ({ kind: "decision_logged" as const, line: what, decision: { decision: what, why: "because", ...more } });
const listed = (db: Db) => listConversations({ db });

/** 完了し、完了時レビューも済んだ work の根。 */
function finished(db: Db, title = "x"): Task {
  const root = completeOnTaskBranch(db, work(db, title), "deckhand", AT);
  settleReview(db, listChildren(db, root.id)[0]!, "same", AT);
  return root;
}

/** 盤面が、終わった根 `root` を名指す question を立てる。 */
const boardAsks = (db: Db, kind: QuestionKind) =>
  registerTask(db, { type: "question", title: "q", purpose: "p", completion_criteria: "c", question: [{ title: "q", options: ["a", "b"], recommendation: "a" }], question_kind: kind }, AT, BOARD_ACTOR_ID, "board");
const asksToMerge = (db: Db, root: Task) => boardAsks(db, { kind: "pr_merge", task_id: root.id, pr: 1, tip: null, reason: "pr_opened", outside: null, missingBranches: null });

const merged = (db: Db, root: Task) => boardSays(db, root, { kind: "pr_merged", pr_number: 1, head: "h" });

it.each<[state: string, situation: string, arrange: (db: Db) => { id: string }, waits?: true]>([
  ["landing_decision", "PR の merge question が開いている", (db) => {
    const root = finished(db);
    asksToMerge(db, root);
    return root;
  }],
  ["landing_decision", "ローカルの着地の question が開いている", (db) => {
    const root = finished(db);
    boardAsks(db, { kind: "local_merge", task_id: root.id, tip: null });
    return root;
  }],
  ["ended", "PR が merge された", (db) => {
    const root = finished(db);
    merged(db, root);
    return root;
  }],
  ["ended", "着地するものが無かった", (db) => {
    const root = finished(db);
    boardSays(db, root, { kind: "nothing_to_land", base: "main", landed_tip: "t" });
    return root;
  }],
  ["ended", "取りやめた", (db) => {
    const root = work(db, "x");
    cancelTaskDirectly(db, root, null, AT, {}, "webui");
    return root;
  }],
  ["ended", "着地しない種類の根が終わった", (db) =>
    completeOnTaskBranch(db, registerTask(db, { type: "review", title: "audit", purpose: "p", completion_criteria: "c" }, AT, ...HUMAN_WEBUI), "same", AT)],
  ["in_progress", "根が走っている", (db) => {
    const root = work(db, "x");
    markPickedUp(db, root.id, AT);
    says(db, root, decision("d"));
    return root;
  }],
  ["in_progress", "根は終わり、レビューが続く", (db) => completeOnTaskBranch(db, work(db, "x"), "deckhand", AT)],
  ["in_progress", "根は merge され、異議の修理が続く", (db) => {
    const root = finished(db);
    merged(db, root);
    work(db, "repair", { parent_id: root.id });
    return root;
  }],
  ["in_progress", "着地をまだ始めていない", (db) => finished(db)],
  ["in_progress", "無人の merge を待つ", (db) => {
    const root = finished(db);
    recordPrOpened(db, root, 1, fakeHead(1), AT, { merge: "auto_if_ci_green" }, undefined);
    return root;
  }],
  ["in_progress", "task の質問が答えを待つ", (db) => {
    const root = work(db, "x");
    failureQuestion(db, root.id, AT);
    return root;
  }, true],
  ["in_progress", "昇格の失敗の question が答えを待つ", (db) => {
    const root = finished(db);
    boardAsks(db, { kind: "pr_promotion_retry", task_id: root.id, tip: null });
    return root;
  }, true],
])("状態は %s —— %s。中身の読みも同じ欄を持つ", (state, _situation, arrange, waits) => {
  const db = openDb(":memory:");
  const root = arrange(db);

  const [conversation, ...others] = listed(db);
  expect(others).toEqual([]);
  expect(conversation).toMatchObject({ id: root.id, state, waiting_for_answer: waits ?? false });
  expect(readConversation({ db }, root.id)).toMatchObject(conversation!);
});

it("一覧は着地の判断待ち・終了・進行中の順で、それぞれの中は最新の未読の降順、未読の無い会話は後ろ。記録の無い根は並ばない", () => {
  const db = openDb(":memory:");
  const [first, second, read] = [work(db, "running 1"), work(db, "running 2"), work(db, "read")];
  const ended = [work(db, "ended 1"), work(db, "ended 2")];
  asksToMerge(db, finished(db, "deciding"));
  for (const root of ended) says(db, root, decision("d"));
  for (const root of ended) cancelTaskDirectly(db, root, null, AT, {}, "webui");
  says(db, second, decision("older"));
  says(db, first, decision("newer"));
  recordDisplayedEntries(db, [says(db, read, decision("newest, but read"))], AT);
  work(db, "nothing written yet");

  expect(listed(db).map(({ title }) => title)).toEqual(["deciding", "ended 2", "ended 1", "running 1", "running 2", "read"]);
});

it("一覧の1件は、題・workspace・取りやめ・根の task 自身の完了の結論・未読の数だけを持つ。0件の種類は欄が無い", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals", { workspace: "reef" });
  const child = work(db, "sound the channel", { parent_id: root.id });
  says(db, child, { kind: "completion_reported", completion_report: null, tree_context: null, completion: { conclusion: "a child's own conclusion", checked: [], not_done: [] } });
  says(db, root, { kind: "fact_recorded", fact: "f" });
  says(db, root, decision("d"));
  says(db, root, decision("d", { caution: "careful" }));
  const last = says(db, root, { kind: "premise_breached", line: "false", based_on_decision: 1 });

  expect(listed(db)).toEqual([
    {
      id: root.id, title: "chart the shoals", type: "work", workspace: "reef", state: "in_progress", waiting_for_answer: false, cancelled: false,
      conclusion: null, unread: { entries: 4, decisions: 2, cautions: 1 }, last_activity_at: getEvent(db, last)!.created_at,
    },
  ]);

  const done = finished(db, "paint the hull");
  const doneOf = (deps: Parameters<typeof listConversations>[0]) => listConversations(deps).find(({ id }) => id === done.id);
  expect(doneOf({ db })).toMatchObject({ conclusion: "done as specified", workspace: null });
  expect(doneOf({ db, workspace: { name: "home", path: "." } })).toMatchObject({ workspace: "home" });
});

it("一覧の題と結論に、task の checkout の在り処が出ない(ADR 0485 決定3)", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals");
  boardSays(db, root, { kind: "task_checkout_opened", path: "/srv/checkouts/root" });
  completeOnTaskBranch(db, root, "deckhand", AT, { completion: { conclusion: "see /srv/checkouts/root/chart.txt", checked: [{ check: "c", confidence: "high" }], not_done: [], answers: ["verification"] }, nothing_to_report: ["dead_ends", "assumptions", "constraints", "choices", "known_issues", "left_out"] });
  expect(listed(db)[0]!.conclusion).toBe("see <task checkout>/chart.txt");
});

const unreadIds = (db: Db, task: Task) => readConversation({ db }, task.id)!.entries.filter((entry) => entry.unread).map(({ id }) => id);

it("未読に数えるのは、worker の決定・指摘・完了と、盤面の告知を含む異議を打てる1行の行。人間が書いたもの、判明、質問と回答、着地の結果・途中で終わったことを言う盤面の行、受験者の行は数えない", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals");
  const counted = [
    says(db, root, decision("d")),
    says(db, root, { kind: "finding_recorded", finding: "f", handling: "tracked", where: "docs" }),
    says(db, root, { kind: "completion_reported", completion_report: "r", tree_context: null }),
    says(db, root, { kind: "memory_written", line: "wrote", created: [1], invalidated: [] }),
    says(db, root, { kind: "premise_breached", line: "false", based_on_decision: 1 }),
    boardSays(db, root, { kind: "decision_logged", line: "PR #1 was closed outside the board" }),
  ];
  logDecision(db, root, "my own reason", HUMAN_ACTOR_ID, AT, "webui");
  says(db, root, { kind: "completion_reported", completion_report: "I did it", tree_context: null }, HUMAN_ACTOR_ID, "webui");
  says(db, root, { kind: "fact_recorded", fact: "f" });
  answerQuestionViaWebui(db, failureQuestion(db, root.id, AT), ["retry"], AT);
  boardSays(db, root, { kind: "pr_close_observed", pr_number: 1 });
  markPickedUp(db, root.id, AT);
  const spawned = says(db, root, WORKER_SPAWNED, "deckhand", "board");
  says(db, root, { kind: "worker_exited", ...QUIET_EXIT, model_swaps: [], refusals: [], usage: null, output_closed: true, worker_spawned_event_id: spawned }, "deckhand", "board");

  expect(unreadIds(db, root)).toEqual(counted);
  expect(listed(db)[0]!.unread).toEqual({ entries: 6, decisions: 1, findings: 1 });

  const examinee = interviewExaminee(db, AT);
  const interview = () => listed(db).find(({ type }) => type === "interview")!.unread;
  const before = interview();
  says(db, examinee, decision("d"));
  expect(interview()).toEqual(before);
});

it("既読の位置は会話ごとに、表示済みの記録の一番遅い所まで進む。そこまでに飛ばしたものは既読になるが、表示済み(承認の分母)には入らない", () => {
  const db = openDb(":memory:");
  const [root, other] = [work(db, "chart the shoals"), work(db, "paint the hull")];
  const child = work(db, "sound the channel", { parent_id: root.id });
  const skipped = says(db, root, decision("skipped"));
  const elsewhere = says(db, other, decision("elsewhere"));
  const shown = says(db, child, { kind: "finding_recorded", finding: "f", handling: "left", reason: "r" });
  const later = says(db, root, decision("later"));

  recordDisplayedEntries(db, [shown], AT);
  expect([unreadIds(db, root), unreadIds(db, other)]).toEqual([[later], [elsewhere]]);
  expect(listed(db).map(({ id, unread }) => [id, unread.entries])).toEqual([[root.id, 1], [other.id, 1]]);
  expect(displayedEntries(db, [skipped, shown, later])).toEqual(new Set([shown]));

  // 前の行を後から表示しても戻らない
  recordDisplayedEntries(db, [skipped], AT);
  expect(unreadIds(db, root)).toEqual([later]);
});
