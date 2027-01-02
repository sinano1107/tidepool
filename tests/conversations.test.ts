import { expect, it } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { readConversation } from "../src/conversations.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, type EventOrigin, getEvent, type RefWriteReason, type TaskScopedPayload } from "../src/events.js";
import { openQuarantineQuestion, registerQuarantine } from "../src/quarantine.js";
import type { QuestionKind } from "../src/question-kind.js";
import {
  cancelTaskDirectly,
  escalateTask,
  getTask,
  interviewRootIdOf,
  listChildren,
  logDecision,
  placeInAnotherWorkspace,
  type RegisterTaskInput,
  recordResolverHandoff,
  registerFailureQuestion,
  registerResolver,
  registerTask,
  type Task,
} from "../src/tasks.js";
import { raiseObjection } from "../src/triage.js";
import {
  AS_AGENT,
  answerQuestionViaWebui,
  attributedObjection,
  completeOnTaskBranch,
  DROPPED_ROOT,
  decomposeTaskViaWorker,
  failureQuestion,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  handOverAll,
  humanDecomposeTaskViaWebui,
  interviewExaminee,
  makeWorkspace,
  markPickedUp,
  QUIET_EXIT,
  settleReview,
  WORKER_SPAWNED,
} from "./harness.js";

// 会話の一覧と中身の読み(ADR 0552 決定1〜3・9〜12)。domain 層の釘(ADR 0107): 記録の状態を作り、2つの読みの戻り値を見る。
// HTTP と管理 MCP が同じ読みを写すことは tests/conversations-boundary.test.ts。

const AT = new Date("2026-12-31T00:00:00.000Z");
const work = (db: Db, title: string, more: Partial<RegisterTaskInput> = {}): Task =>
  registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...more }, AT, ...HUMAN_WEBUI);
const says = (db: Db, task: { id: string }, payload: TaskScopedPayload, actorId = "deckhand", origin: EventOrigin = "worker") =>
  appendEvent(db, { taskId: task.id, actorId, origin, at: AT, payload });
const decision = (what: string, more: { caution?: string } = {}) => ({ kind: "decision_logged" as const, decision: { decision: what, why: "because", ...more } });
const entriesOf = (db: Db, task: { id: string }) => readConversation({ db }, task.id)!.entries;

it("1つの会話に、根とその下の task の作業記録が、書かれた順に1件ずつ入る。別の根の記録は入らず、中のどの task からも同じ会話が開く", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals");
  const [child] = decomposeTaskViaWorker(db, root, { reason: "split", children: [{ title: "sound the channel", purpose: "p", completion_criteria: "c" }] }, "deckhand", AT);
  const other = work(db, "paint the hull");
  const fact = says(db, child!, { kind: "fact_recorded", name: "f1", fact: "the datum is low water" });
  const elsewhere = says(db, other, decision("use red"));
  const chosen = says(db, child!, decision("chart from low water", { caution: "the old charts differ" }));
  const found = says(db, root, { kind: "finding_recorded", finding: "one buoy is gone", handling: "left", reason: "not ours" });

  expect(entriesOf(db, root)).toEqual([
    expect.objectContaining({ task_id: root.id, kind: "decision" }),
    expect.objectContaining({ id: fact, task_id: child!.id, actor_id: "deckhand", kind: "fact", fact: "the datum is low water" }),
    expect.objectContaining({ id: chosen, task_id: child!.id, kind: "decision", decision: "chart from low water", why: "because", caution: "the old charts differ" }),
    expect.objectContaining({ id: found, task_id: root.id, kind: "finding", finding: "one buoy is gone", handling: "left", reason: "not ours" }),
  ]);
  expect(entriesOf(db, other).map(({ id }) => id)).toEqual([elsewhere]);
  expect(readConversation({ db }, child!.id)).toEqual(readConversation({ db }, root.id));
});

it("指摘への答えは、答えた指摘の id と文を持つ1件で、1件ずつ異議を打てる。この決定の前の、指摘を名指す指摘は、指摘のまま(ADR 0557 決定3・4・7)", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals", { assignee: "deckhand" });
  const found = says(db, root, { kind: "finding_recorded", finding: "one buoy is gone", handling: "repair", repair_instruction: "chart it" });
  const old = says(db, root, { kind: "finding_recorded", finding: "the buoy is charted", handling: "fixed", reason: "drew it", answers: [`finding_${found}`] });
  const answer = says(db, root, { kind: "finding_answered", answered: found, handling: "fixed", reason: "drew it" });
  raiseObjection(db, answer, "draw it again", AT);

  expect(entriesOf(db, root).slice(1)).toEqual([
    expect.objectContaining({ id: old, kind: "finding", finding: "the buoy is charted", handling: "fixed", objections: [] }),
    expect.objectContaining({
      id: answer, kind: "finding_answer", answered_finding: { id: found, finding: "one buoy is gone" }, handling: "fixed", reason: "drew it", unread: true,
      objections: [expect.objectContaining({ comment: "draw it again", status: "awaiting_hand_over" })],
    }),
  ]);
});

it("判明も、決定と同じ session の id を持つ。人間が書いた判明には無い", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals");
  markPickedUp(db, root.id, AT);
  const spawned = says(db, root, WORKER_SPAWNED, BOARD_ACTOR_ID, "board");
  says(db, root, { kind: "fact_recorded", name: "f1", fact: "the datum is low water" });
  says(db, root, decision("chart from low water"));
  says(db, root, { kind: "fact_recorded", name: "f2", fact: "one buoy is gone" }, HUMAN_ACTOR_ID, "webui");

  expect(entriesOf(db, root).map((entry) => "worker_spawned_event_id" in entry && entry.worker_spawned_event_id)).toEqual([spawned, spawned, null]);
});

/** 盤面が `kind` の question を、どの task の下でもなく立てる。 */
const boardAsks = (db: Db, title: string, kind: QuestionKind): Task =>
  registerTask(
    db,
    { type: "question", title, purpose: `about ${title}`, completion_criteria: "c", question: [kind.kind === "stop_reason" ? { title, options: [] } : { title, options: ["a", "b"], recommendation: "a" }], question_kind: kind },
    AT, BOARD_ACTOR_ID, "board",
  );

it("木の下の質問と、親を持たずに task を名指す質問が、その回答と質問に書かれた行と一緒に、名指す task の根の会話に入る。どの根にも属さない質問は入らず、会話も持たない", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals");
  const child = work(db, "sound the channel", { parent_id: root.id });
  const escalated = escalateTask(db, child, { context: "two datums", questions: [{ title: "which datum?", options: ["low", "mean"], recommendation: "low" }] }, "deckhand", AT, "worker");
  answerQuestionViaWebui(db, escalated, ["mean"], AT, { comment: "the pilots use mean" });
  const named = [
    boardAsks(db, "merge", { kind: "pr_merge", task_id: root.id, pr: 1, tip: null, reason: "pr_opened", outside: null, missingBranches: null }),
    boardAsks(db, "land", { kind: "local_merge", task_id: root.id, tip: null }),
    boardAsks(db, "promotion", { kind: "pr_promotion_retry", task_id: root.id, tip: null }),
    boardAsks(db, "stop reason", { kind: "stop_reason", task_id: child.id }),
    boardAsks(db, "merge back", { kind: "merge_back_failure", target: `task/${root.id}`, carried: `task/${child.id}` }),
  ];
  const gaveUp = logDecision(db, named[2]!, "promotion abandoned", HUMAN_ACTOR_ID, AT, "webui");
  registerQuarantine(db, "ghVersion", null, "gh is too old", AT);

  const entries = entriesOf(db, root);
  expect(entries.map((entry) => [entry.kind, entry.task_id])).toEqual([
    ["question", escalated.id],
    ["answer", escalated.id],
    ...named.map(({ id }) => ["question", id]),
    ["line", named[2]!.id],
  ]);
  expect(entries[0]).toMatchObject({
    actor_id: "deckhand", title: "which datum?", context: "two datums", status: "done", settled_by_observation: null,
    items: [{ title: "which datum?", options: ["low", "mean"], recommendation: "low" }],
  });
  expect(entries[1]).toMatchObject({ actor_id: HUMAN_ACTOR_ID, answers: ["mean"], comment: "the pilots use mean" });
  expect(entries.at(-1)).toMatchObject({ id: gaveUp, line: "promotion abandoned" });
  expect(readConversation({ db }, openQuarantineQuestion(db, "ghVersion", null)!.id)).toBeUndefined();
});

it("盤面の告知・続行の判断・人間が分解した理由・前提の破綻・記憶の書き込み・作業記録を書かない種類の task の行と完了が、1行ずつ、異議の注釈と一緒に入る", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals");
  humanDecomposeTaskViaWebui(db, root, { reason: "two channels", children: [{ title: "north", purpose: "p", completion_criteria: "c" }] }, AT);
  const child = listChildren(db, root.id)[0]!;
  const notice = says(db, root, { kind: "decision_logged", line: "PR #1 was closed outside the board" }, BOARD_ACTOR_ID, "board");
  const kept = says(db, root, { kind: "decision_logged", line: "carry on with the split" });
  const breach = says(db, child, { kind: "premise_breached", line: "there is one channel", based_on_decision: 1 });
  const written = says(db, child, { kind: "memory_written", line: "wrote knowledge", created: [40], invalidated: [12] });
  const reported = says(db, child, { kind: "completion_reported", completion_report: "root cause found" });
  attributedObjection(db, root.id, kept, AT, "split it again");

  expect(entriesOf(db, root)).toEqual([
    expect.objectContaining({ actor_id: HUMAN_ACTOR_ID, kind: "line", line: "two channels" }),
    expect.objectContaining({ id: notice, actor_id: BOARD_ACTOR_ID, kind: "line", line: "PR #1 was closed outside the board", objections: [], cause: null }),
    expect.objectContaining({ id: kept, kind: "line", line: "carry on with the split", objections: [expect.objectContaining({ comment: "split it again" })], cause: "capability", evidence: "e", no_work_repair: false }),
    expect.objectContaining({ id: breach, kind: "premise_breach", line: "there is one channel" }),
    expect.objectContaining({ id: written, kind: "memory_write", line: "wrote knowledge", created: [40], invalidated: [12] }),
    expect.objectContaining({ id: reported, kind: "completion", line: "completion report: root cause found" }),
  ]);
});

it("異議は、渡す前は修理へ渡す前、後は修理へ渡ったか修理なしかを言う。修理なしは、行の種類と帰り先でなく、修理が立ったかで決まり、後で task を取りやめても変わらない", () => {
  const db = openDb(":memory:");
  const [root, dropped] = [work(db, "chart the shoals"), work(db, "drop it")];
  for (const { id } of [root, dropped]) markPickedUp(db, id, AT);
  const kept = says(db, root, decision("use low water"));
  const written = says(db, dropped, { kind: "memory_written", line: "wrote knowledge", created: [40], invalidated: [] });
  const lost = says(db, dropped, decision("use red"));
  const cancel = (task: Task) => cancelTaskDirectly(db, getTask(db, task.id)!, null, AT, {}, "webui");
  cancel(dropped);
  const statuses = () => [root, dropped].flatMap((task) => entriesOf(db, task)).flatMap((entry) => ("objections" in entry ? [[entry.id, entry.objections.map(({ status }) => status)]] : []));
  for (const id of [kept, written, lost]) raiseObjection(db, id, "redo it", AT);
  expect(statuses()).toEqual([[kept, ["awaiting_hand_over"]], [written, ["awaiting_hand_over"]], [lost, ["awaiting_hand_over"]]]);

  handOverAll(db, AT);
  const handed = [[kept, ["handed_to_repair"]], [written, ["handed_to_repair"]], [lost, ["no_repair"]]];
  expect(statuses()).toEqual(handed);
  cancel(root);
  expect(statuses()).toEqual(handed);
  raiseObjection(db, kept, "and again", AT);
  handOverAll(db, AT);
  expect(statuses()[0]).toEqual([kept, ["handed_to_repair", "no_repair"]]);
});

it("修理の担い手を人間に訊いている異議は修理へ渡し済みで、断られれば修理なしになる", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals", { assignee: "deckhand" });
  const kept = says(db, root, decision("use low water"));
  const status = () => entriesOf(db, root).flatMap((entry) => ("objections" in entry ? entry.objections.map((objection) => objection.status) : []));
  raiseObjection(db, kept, "redo it", AT);
  handOverAll(db, AT);

  const asked = listChildren(db, root.id).find(({ type }) => type === "question")!;
  expect(status()).toEqual(["handed_to_repair"]);
  answerQuestionViaWebui(db, asked, [asked.question_items![0]!.options.at(-1)!], AT);
  expect(status()).toEqual(["no_repair"]);
});

it("着地の結果と取りやめが、盤面の行として入る。質問の取りやめは、質問の状態が言う", () => {
  const db = openDb(":memory:");
  const [root, repair, dropped] = [work(db, "chart the shoals"), work(db, "repair"), work(db, "drop it")];
  const results: Array<[TaskScopedPayload, object]> = [
    [{ kind: "pr_merged", pr_number: 1, head: "h" }, { result: "merged", pr_number: 1 }],
    [{ kind: "pr_merge_observed", pr_number: 1, head: "h" }, { result: "merge_observed", pr_number: 1 }],
    [{ kind: "pr_close_observed", pr_number: 1 }, { result: "close_observed", pr_number: 1 }],
    [{ kind: "local_merge_executed", sha: "s" }, { result: "merged" }],
    [{ kind: "nothing_to_land", base: "main", landed_tip: "t" }, { result: "nothing_to_land" }],
    [{ kind: "landing_finished", pr_number: 1, basis: "content", landed_tip: "t" }, { result: "landed", pr_number: 1 }],
    [DROPPED_ROOT, { result: "dropped" }],
    [{ kind: "landing_ended_workspace_deleted", workspace: "reef" }, { result: "workspace_deleted" }],
    [{ kind: "task_branch_lost", sha: "s" }, { result: "branch_lost" }],
  ];
  for (const [payload] of results) says(db, root, payload, BOARD_ACTOR_ID, "board");
  // merge の記録が言ったことを、着地を終えた記録がもう1度言わない
  says(db, root, { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: "t" }, BOARD_ACTOR_ID, "board");
  expect(entriesOf(db, root)).toEqual(results.map(([, shown]) => expect.objectContaining({ kind: "landing", actor_id: BOARD_ACTOR_ID, ...shown })));

  cancelTaskDirectly(db, dropped, "not needed any more", AT, {}, "webui");
  expect(entriesOf(db, dropped)).toEqual([expect.objectContaining({ kind: "cancelled", task_id: dropped.id, actor_id: HUMAN_ACTOR_ID, reason: "not needed any more" })]);

  registerFailureQuestion(db, repair, "stuck", "it stopped", AT);
  const [question] = listChildren(db, repair.id);
  answerQuestionViaWebui(db, question!, ["abandon"], AT);
  expect(entriesOf(db, repair).map((entry) => [entry.kind, entry.task_id])).toEqual([["question", question!.id], ["answer", question!.id], ["cancelled", repair.id]]);
  expect(entriesOf(db, repair).at(-1)).toMatchObject({ reason: null, question_id: question!.id });
});

it("session を終える verb を受け取られずに終わった session が、終わった理由と一緒に盤面の行として入る。verb で終わった session と、走っている session と、1度も走らなかった session は入らない", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals");
  const session = (task: Task, during: () => void = () => {}, after: () => void = () => {}, exit: object = {}) => {
    markPickedUp(db, task.id, AT);
    const spawned = says(db, task, WORKER_SPAWNED, "deckhand", "board");
    during();
    const exited = says(db, task, { kind: "worker_exited", ...QUIET_EXIT, model_swaps: [], refusals: [], usage: null, output_closed: true, worker_spawned_event_id: spawned, ...exit }, "deckhand", "board");
    after();
    return { spawned, exited };
  };
  const ended = [
    session(root, () => says(db, root, { kind: "session_stopped_by_human", reason: "wrong chart" }, HUMAN_ACTOR_ID, "webui")),
    session(root, undefined, () => says(db, root, { kind: "cap_interrupted" }, BOARD_ACTOR_ID, "board")),
    session(root, undefined, () => says(db, root, { kind: "session_stopped_by_resource", quarantine: "workerAllotment", value: "x", reason: "r", worker_spawned_event_id: 1 }, BOARD_ACTOR_ID, "board")),
    session(root, undefined, () => registerFailureQuestion(db, getTask(db, root.id)!, "died", "it exited", AT)),
  ];
  session(root, undefined, () => says(db, root, { kind: "row_refused", provider: "anthropic", model: "m", worker_spawned_event_id: 1, cause: "api_404" }, BOARD_ACTOR_ID, "board"), { turn_ran: false });
  const [child] = decomposeTaskViaWorker(db, getTask(db, root.id)!, { reason: "split", children: [{ title: "north", purpose: "p", completion_criteria: "c" }] }, "deckhand", AT);
  session(child!, () => escalateTask(db, child!, { context: "c", questions: [{ title: "q", options: ["a", "b"], recommendation: "a" }] }, "deckhand", AT, "worker"));
  answerQuestionViaWebui(db, listChildren(db, child!.id)[0]!, ["a"], AT);
  session(child!, () => completeOnTaskBranch(db, child!, "deckhand", AT));
  const resolver = registerResolver(db, root, { mark: { target: `task/${root.id}`, counterpart: "refs/remotes/origin/main" }, conflicted: ["chart.txt"], prNumber: 7 }, AT)!;
  session(resolver, () => recordResolverHandoff(db, resolver.id, "the question", "a".repeat(40), "deckhand", AT));
  // 後から人間が完了しても、途中で終わったことは変わらない
  const byHand = session(work(db, "another root"));
  markPickedUp(db, root.id, AT);
  says(db, root, WORKER_SPAWNED, "deckhand", "board");

  expect(entriesOf(db, root).filter(({ kind }) => kind === "session_ended")).toEqual([
    expect.objectContaining({ id: ended[0]!.exited, actor_id: "deckhand", worker_spawned_event_id: ended[0]!.spawned, by: "human", reason: "wrong chart" }),
    expect.objectContaining({ id: ended[1]!.exited, by: "usage_limit" }),
    expect.objectContaining({ id: ended[2]!.exited, by: "resource" }),
    expect.objectContaining({ id: ended[3]!.exited, by: "failure" }),
  ]);
  expect(readConversation({ db }, getEvent(db, byHand.exited)!.task_id!)!.entries).toEqual([expect.objectContaining({ kind: "session_ended", by: "failure" })]);
});

it("持ち主の直接 cancel と一緒に盤面が止めた session は、失敗として入らず、取りやめだけが入る。人間が止めた cancel は、人間の停止として入る", () => {
  const db = openDb(":memory:");
  const cancelledWhileRunning = (stopped: (child: Task) => void = () => {}) => {
    const root = work(db, "chart the shoals");
    const child = work(db, "sound the channel", { parent_id: root.id });
    markPickedUp(db, child.id, AT);
    const spawned = says(db, child, WORKER_SPAWNED, "deckhand", "board");
    cancelTaskDirectly(db, root, null, AT, {}, "webui");
    stopped(child);
    says(db, child, { kind: "worker_exited", ...QUIET_EXIT, model_swaps: [], refusals: [], usage: null, output_closed: true, worker_spawned_event_id: spawned }, "deckhand", "board");
    return entriesOf(db, child).filter(({ task_id }) => task_id === child.id);
  };

  expect(cancelledWhileRunning()).toEqual([expect.objectContaining({ kind: "cancelled" })]);
  expect(cancelledWhileRunning((child) => says(db, child, { kind: "session_stopped_by_human", reason: "wrong chart" }, HUMAN_ACTOR_ID, "webui"))).toEqual([
    expect.objectContaining({ kind: "cancelled" }),
    expect.objectContaining({ kind: "session_ended", by: "human", reason: "wrong chart" }),
  ]);
});

it("完了に、門を通ったかと、許可リストの拒否と、その完了までに task のブランチに載った commit の題が付く。レビューの完了に commit は無い", { timeout: GIT_FIXTURE_TEST_TIMEOUT }, async () => {
  const db = openDb(":memory:");
  const workspace = await makeWorkspace("reef");
  const root = work(db, "chart the shoals", { workspace: "reef" });
  const commit = (subject: string) => git(workspace.path, ...AS_AGENT, "commit", "--allow-empty", "-m", subject);
  const tip = () => git(workspace.path, "rev-parse", "HEAD");
  const wrote = (old: string, reason: RefWriteReason) =>
    says(db, root, { kind: "ref_written", workspace: "reef", ref: `refs/heads/task/${root.id}`, old, new: tip(), reason }, BOARD_ACTOR_ID, "board");
  const refusals = { command: [{ subject: "gh issue view 1" }] };
  let at = tip();
  const commits = (reason: RefWriteReason, ...subjects: string[]) => {
    for (const subject of subjects) commit(subject);
    wrote(at, reason);
    at = tip();
  };

  markPickedUp(db, root.id, AT);
  commits("release", "Survey the channel");
  markPickedUp(db, root.id, AT);
  commits("completion_gate", "Draw the chart", "Name the buoys");
  says(db, root, { kind: "completion_reported", completion: { conclusion: "first try", checked: [], not_done: ["the north side"] } });
  markPickedUp(db, root.id, AT);
  says(db, root, { kind: "worker_exited", ...QUIET_EXIT, model_swaps: [], refusals: [], usage: null, output_closed: true, worker_spawned_event_id: 0, allowlist_refusals: refusals }, "deckhand", "board");
  commits("merge_back", "Someone else's chart");
  completeOnTaskBranch(db, root, "deckhand", AT);
  commits("release", "Fix a name");
  const [review] = listChildren(db, root.id);
  settleReview(db, review!, "same", AT);

  const completions = (deps: Parameters<typeof readConversation>[0]) => readConversation(deps, root.id)!.entries.filter(({ kind }) => kind === "completion");
  const shared = { allowlist_refusals: { command: { refused: [{ subject: "gh issue view 1", count: 1 }], unobserved: false } } };
  const first = ["Survey the channel", "Draw the chart", "Name the buoys"];
  expect(completions({ db, workspace })).toEqual([
    expect.objectContaining({ ...shared, conclusion: "first try", not_done: ["the north side"], passed_completion: false, commits: first }),
    expect.objectContaining({ ...shared, conclusion: "done as specified", passed_completion: true, commits: [...first, "Fix a name"] }),
    expect.objectContaining({ task_id: review!.id, passed_completion: true, allowlist_refusals: null }),
  ]);
  expect(completions({ db, workspace })[2]).not.toHaveProperty("commits");
  // 読めなかった commit は「無い」と言わない
  expect(completions({ db }).map((entry) => (entry as { commits?: unknown }).commits)).toEqual([null, null, undefined]);
});

it("Interview の会話には root と監査の行と受験者の質問が入り、受験者の行は入らない。題は最新の出題の題で、出題の前は root の題(ADR 0268 決定1 / ADR 0273 決定10)", () => {
  const db = openDb(":memory:");
  const examinee = interviewExaminee(db, AT);
  const rootId = interviewRootIdOf(db, examinee)!;
  const [audit] = listChildren(db, rootId);
  says(db, examinee, decision("write it by hand"));
  completeOnTaskBranch(db, examinee, "tako", AT);
  const asked = failureQuestion(db, examinee.id, AT);

  const conversation = readConversation({ db }, examinee.id)!;
  expect(conversation).toMatchObject({ id: rootId, title: "add a parser", type: "interview" });
  expect(conversation.entries.map(({ task_id }) => task_id)).toEqual([rootId, audit!.id, asked.id]);
  const unposed = registerTask(db, { type: "interview", title: "not posed yet", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "m", effort: "high" }] }, AT, ...HUMAN_WEBUI);
  expect(readConversation({ db }, unposed.id)!.title).toBe("not posed yet");
});

it("別の workspace に置かれた根は別の会話で、置いた側と置かれた側が互いを名指す", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals", { workspace: "reef" });
  const [child] = decomposeTaskViaWorker(db, root, { reason: "split", children: [{ title: "sound the channel", purpose: "p", completion_criteria: "c" }] }, "deckhand", AT);
  const placed = placeInAnotherWorkspace(db, child!, { reason: "the light is theirs", root: { title: "move the light", purpose: "p", completion_criteria: "c", workspace: "lagoon" } }, AT, "webui");
  says(db, placed, decision("move it north"));

  const [from, to] = [readConversation({ db }, root.id)!, readConversation({ db }, placed.id)!];
  expect(from).toMatchObject({ id: root.id, origin: null, placed_roots: [{ id: placed.id, title: "move the light", placed_by: child!.id }] });
  expect(to).toMatchObject({ id: placed.id, origin: { conversation_id: root.id, task_id: child!.id, title: "sound the channel" }, placed_roots: [] });
  expect(from.entries.map(({ task_id }) => task_id)).toEqual([root.id, child!.id]);
  expect(from.tasks).toEqual([
    { id: root.id, title: "chart the shoals", type: "work", status: "todo" },
    { id: child!.id, title: "sound the channel", type: "work", status: "todo" },
  ]);
});

it("会話のどの欄と文にも、その task たちの checkout の在り処が出ない(ADR 0485 決定3)", () => {
  const db = openDb(":memory:");
  const root = work(db, "chart the shoals");
  const child = work(db, "sound the channel", { parent_id: root.id });
  says(db, child, { kind: "task_checkout_opened", path: "/srv/checkouts/child" }, BOARD_ACTOR_ID, "board");
  says(db, root, decision("read /srv/checkouts/child/chart.txt"));
  escalateTask(db, child, { context: "look in /srv/checkouts/child", questions: [{ title: "in /srv/checkouts/child?", options: ["/srv/checkouts/child", "b"], recommendation: "b" }] }, "deckhand", AT, "worker");

  const text = JSON.stringify(readConversation({ db }, root.id));
  expect(text).toContain("<task checkout>/chart.txt");
  expect(text).not.toContain("/srv/checkouts");
});
