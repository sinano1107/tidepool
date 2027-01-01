import { expect, it } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { Db } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { issueStateLabels } from "../src/issue-state-labels.js";
import { landingDeclined, writePrOutcome } from "../src/landing.js";
import { registerQuarantine } from "../src/quarantine.js";
import { type QuestionKind, questionKindOf } from "../src/question-kind.js";
import { cancelTaskDirectly, declarePremiseBreach, forgetPrNumber, getTask, listBoard, listChildren, pickupTask, placeInAnotherWorkspace, recordPrOpened, registerCiRepair, registerFailureQuestion, registerResolver, registerTask, settleQuestionAsObserved, type Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { type FakeClock, fakeHead } from "./fakes.js";
import { answerQuestionViaWebui, completeOnTaskBranch, decomposedChild, decomposeTaskViaWorker, fileRepair, HUMAN_WEBUI, markPickedUp, settleReview } from "./harness.js";
import { openBoard } from "./landing-fixture.js";

// ADR 0546: あるべき状態の label を盤面の記録から導く。domain 層の釘(ADR 0107): 記録の状態を作り、issue ごとの label の名前を読む。

const REEF: WorkspaceConfig = { name: "reef", path: "/reef", repo: "https://github.com/acme/reef.git", issue_state_labels: true };
const ICONS: Record<string, string> = { kani: "🦀", same: "🦈" };
const POOL = "🌊 in the pool";
const CI = "⏳ waiting for CI";

function issueTask(db: Db, clock: FakeClock, { number = 7, workspace = "reef", repo = "acme/reef", assignee = "kani" } = {}): Task {
  return registerTask(db, { type: "work", workspace, github_issue_number: number, issue_repo: repo, assignee }, clock.now(), ...HUMAN_WEBUI);
}

const start = (db: Db, clock: FakeClock, task: Task, agent = "kani") => expect(pickupTask(db, getTask(db, task.id)!, agent, clock.now())).not.toBeNull();
const finish = (db: Db, clock: FakeClock, task: Task, agent = "kani") => completeOnTaskBranch(db, getTask(db, task.id)!, agent, clock.now());
const reviewOf = (db: Db, task: Task) => listChildren(db, task.id).find(({ type }) => type === "review")!;
const openPr = (db: Db, clock: FakeClock, task: Task, merge?: "auto_if_ci_green" | "escalate" | "external") =>
  recordPrOpened(db, getTask(db, task.id)!, 11, fakeHead(11), clock.now(), merge && { merge }, undefined);
/** 場所の固定された `parent` を分解した子で、自分の issue を持つ。 */
function issueChild(db: Db, clock: FakeClock, parent: Task, number: number, assignee = "kani"): Task {
  const child = registerTask(
    db,
    { type: "work", workspace: "reef", github_issue_number: number, issue_repo: "acme/reef", assignee, parent_id: parent.id, decompose_reason: "split" },
    clock.now(), ...HUMAN_WEBUI,
  );
  expect(child.parent_id).toBe(parent.id);
  return child;
}
/** 完了し、完了時レビューも済んだ根 —— 着地を待つ。 */
function landable(db: Db, clock: FakeClock, task: Task): void {
  finish(db, clock, task);
  settleReview(db, reviewOf(db, task), "same", clock.now());
}
/** 盤面が `kind` の question を木の外に立てる。 */
const boardAsks = (db: Db, clock: FakeClock, kind: QuestionKind, options = kind.kind === "stop_reason" ? [] : ["a", "b"]) =>
  registerTask(
    db,
    { type: "question", title: "q", purpose: "p", completion_criteria: "c", question: [{ title: "q", options, ...(options.length > 0 && { recommendation: options[0]! }) }], question_kind: kind },
    clock.now(), BOARD_ACTOR_ID, "board",
  );
/** 人間が着地の question を断る(`answer` は hold か abandon promotion)。 */
function decline(db: Db, clock: FakeClock, rootId: string, answer: string): void {
  const question = listBoard(db).map(({ id }) => getTask(db, id)!).find((task) => {
    const kind = task.type === "question" && task.status === "todo" && questionKindOf(task);
    return kind && "task_id" in kind && kind.task_id === rootId;
  })!;
  answerQuestionViaWebui(db, question, [answer], clock.now());
  const kind = questionKindOf(question) as Parameters<typeof landingDeclined>[1];
  appendEvent(db, { taskId: rootId, actorId: HUMAN_ACTOR_ID, origin: "webui", payload: landingDeclined(question.id, kind), at: clock.now() });
}

/** 盤面全体の導出。宣言は `workspaces`、読めない名前は無いものとして渡す。盤面の既定は lagoon。 */
const derive = (db: Db, workspaces: WorkspaceConfig[] = [REEF]) =>
  issueStateLabels(db, { placeOf: (name) => workspaces.find((workspace) => workspace.name === (name ?? "lagoon")), iconOf: (agent) => ICONS[agent] });

/** issue `number` のあるべき label の名前。対象でなければ空、宣言が読めなければ null。 */
const labelsOf = (db: Db, number = 7, workspaces?: WorkspaceConfig[]) => {
  const issue = derive(db, workspaces).find((entry) => entry.number === number);
  return issue?.labels === null ? null : (issue?.labels.map(({ name }) => name).sort() ?? []);
};

it("実装 → レビュー → 修理 → 修理のレビュー → 無人 merge の待ち → 着地で、label が1枚ずつ替わり、最後に無くなる", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  expect(labelsOf(db)).toEqual([POOL]);
  start(db, clock, root);
  expect(labelsOf(db)).toEqual(["🦀 kani · building"]);

  finish(db, clock, root);
  expect(labelsOf(db)).toEqual([POOL]);
  const review = reviewOf(db, root);
  start(db, clock, review, "same");
  expect(labelsOf(db)).toEqual(["🦈 same · reviewing"]);

  const repair = fileRepair(db, review, clock.now());
  start(db, clock, repair);
  expect(labelsOf(db)).toEqual(["🦀 kani · repairing"]);
  finish(db, clock, repair);
  settleReview(db, getTask(db, review.id)!, "same", clock.now());
  // 着地の収束が PR を開くまでの間
  expect(labelsOf(db)).toEqual([POOL]);

  openPr(db, clock, root, "auto_if_ci_green");
  expect(labelsOf(db)).toEqual([CI]);
  writePrOutcome(db, root.id, { kind: "pr_merged", pr_number: 11, head: fakeHead(11) }, clock.now());
  expect(labelsOf(db)).toEqual([]);
});

it("色は状態で決まり、説明は英語の100字以内で盤面が付け外しすると言う", async () => {
  const { db, clock } = await openBoard();
  const states = {
    building: issueTask(db, clock, { number: 1 }), answer: issueTask(db, clock, { number: 2 }), pool: issueTask(db, clock, { number: 3 }),
  };
  start(db, clock, states.building);
  registerFailureQuestion(db, states.answer, "stuck", "it stopped", clock.now());

  const all = derive(db).flatMap(({ labels }) => labels!);

  expect(Object.fromEntries(all.map(({ name, color }) => [name, color]))).toEqual({ "🦀 kani · building": "1d6a66", "🐚 human · answer": "cd5f43", [POOL]: "b9dedb" });
  for (const { description } of all) {
    expect(description).toMatch(/^[\x20-\x7e]{1,100}$/);
    expect(description).toContain("tidepool board");
  }
});

it("走っている session が2つなら2枚、同じ agent の同じ作業なら1枚", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  const [first, second, third] = ["one", "two", "three"].map((title) => decomposedChild(db, root, title, "human", clock.now())) as [Task, Task, Task];
  start(db, clock, first);
  start(db, clock, second);
  expect(labelsOf(db)).toEqual(["🦀 kani · building"]);
  start(db, clock, third, "same");
  expect(labelsOf(db)).toEqual(["🦀 kani · building", "🦈 same · building"].sort());
});

it("question が開いたまま別の子が走れば両方が付き、待ちの label は付かない", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  const [stuck, other] = ["one", "two"].map((title) => decomposedChild(db, root, title, "human", clock.now())) as [Task, Task];
  registerFailureQuestion(db, stuck, "stuck", "it stopped", clock.now());
  expect(labelsOf(db)).toEqual(["🐚 human · answer"]);
  start(db, clock, other);
  expect(labelsOf(db)).toEqual(["🐚 human · answer", "🦀 kani · building"].sort());
});

it("PR の merge question は、根の木の外に立っていても、その根の issue にだけ human · merge を出す", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  issueTask(db, clock, { number: 8 });
  finish(db, clock, root);
  settleReview(db, reviewOf(db, root), "same", clock.now());
  openPr(db, clock, root, "escalate");
  expect(labelsOf(db)).toEqual(["🐚 human · merge"]);
  expect(labelsOf(db, 8)).toEqual([POOL]);
});

it("task を名指さない Quarantine の question は、どの issue にも出ない", async () => {
  const { db, clock } = await openBoard();
  issueTask(db, clock);
  registerQuarantine(db, "workspace", "reef", "it broke", clock.now());
  expect(labelsOf(db)).toEqual([POOL]);
});

it.each<{ kind: QuestionKind["kind"]; ask: (root: Task) => QuestionKind; labels: string[] }>([
  { kind: "local_merge", ask: ({ id }) => ({ kind: "local_merge", task_id: id, tip: null }), labels: ["🐚 human · merge"] },
  { kind: "pr_promotion_retry", ask: ({ id }) => ({ kind: "pr_promotion_retry", task_id: id, tip: null }), labels: ["🐚 human · answer"] },
  { kind: "stop_reason", ask: ({ id }) => ({ kind: "stop_reason", task_id: id }), labels: ["🐚 human · answer"] },
  { kind: "merge_back_failure", ask: ({ id }) => ({ kind: "merge_back_failure", target: `task/${id}`, carried: "task/t-1" }), labels: ["🐚 human · answer"] },
  { kind: "intake", ask: () => ({ kind: "intake", workspace: "reef" }), labels: [POOL] },
  { kind: "cli_auth_expiry_warning", ask: () => ({ kind: "cli_auth_expiry_warning", expiry: 1_800_000_000_000 }), labels: [POOL] },
])("木の外に立つ $kind の question で、完了した根の issue は $labels になり、ほかの issue は変わらない", async ({ ask, labels }) => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  issueTask(db, clock, { number: 8 });
  landable(db, clock, root);
  boardAsks(db, clock, ask(root));
  expect(labelsOf(db)).toEqual(labels);
  expect(labelsOf(db, 8)).toEqual([POOL]);
});

it("拾われる前の子の issue は、盤面の既定でなく木の workspace の宣言で出す", async () => {
  const { db, clock } = await openBoard();
  const lagoon: WorkspaceConfig = { ...REEF, name: "lagoon", repo: "https://github.com/acme/lagoon.git", issue_state_labels: undefined };
  const root = issueTask(db, clock);
  markPickedUp(db, root.id, clock.now());
  const child = registerTask(
    db, { type: "work", workspace: "reef", github_issue_number: 8, issue_repo: "acme/reef", parent_id: root.id, decompose_reason: "split" }, clock.now(), ...HUMAN_WEBUI,
  );
  expect(child).toMatchObject({ parent_id: root.id, workspace: null });
  expect(labelsOf(db, 8, [REEF, lagoon])).toEqual([POOL]);
  registerFailureQuestion(db, child, "stuck", "it stopped", clock.now());
  expect(labelsOf(db, 8, [REEF, lagoon])).toEqual(["🐚 human · answer"]);
});

it("CI の修理子と解き手は repairing、親が分解した子と、子の成果を受け取って再開した親は building", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  const child = decomposedChild(db, root, "one", "human", clock.now());
  start(db, clock, child);
  expect(labelsOf(db)).toEqual(["🦀 kani · building"]);
  finish(db, clock, child);
  start(db, clock, root);
  expect(labelsOf(db)).toEqual(["🦀 kani · building"]);
  finish(db, clock, root);

  const repair = registerCiRepair(
    db, getTask(db, root.id)!, { prNumber: 11, head: fakeHead(11), failedChecks: ["test"], logs: { runIds: [], unreadRunIds: [], excerpts: [] } }, clock.now(),
  );
  start(db, clock, repair);
  expect(labelsOf(db)).toEqual(["🦀 kani · repairing"]);
  finish(db, clock, repair);

  const resolver = registerResolver(
    db, getTask(db, root.id)!, { mark: { target: `task/${root.id}`, counterpart: "refs/remotes/origin/main" }, conflicted: ["a.txt"], prNumber: null }, clock.now(),
  )!;
  start(db, clock, resolver);
  expect(labelsOf(db)).toEqual(["🦀 kani · repairing"]);
});

it("無人 merge のキューにあっても、未決着の子があれば CI 待ちでなく順番待ち", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  finish(db, clock, root);
  settleReview(db, reviewOf(db, root), "same", clock.now());
  openPr(db, clock, root, "auto_if_ci_green");
  expect(labelsOf(db)).toEqual([CI]);
  registerTask(db, { type: "work", title: "fix", purpose: "p", completion_criteria: "c", parent_id: root.id }, clock.now(), BOARD_ACTOR_ID, "board");
  expect(labelsOf(db)).toEqual([POOL]);
});

it("取り消し、merge されずに閉じた PR、着地の無い完了では label が無くなり、着地した後の修理でも付き直さない", async () => {
  const { db, clock } = await openBoard();
  const [cancelled, closed, empty, landed] = [1, 2, 3, 4].map((number) => issueTask(db, clock, { number })) as [Task, Task, Task, Task];
  cancelTaskDirectly(db, cancelled, null, clock.now(), {}, "webui");
  expect(labelsOf(db, 1)).toEqual([]);

  for (const root of [closed, empty, landed]) {
    finish(db, clock, root);
    settleReview(db, reviewOf(db, root), "same", clock.now());
  }
  openPr(db, clock, closed, "escalate");
  writePrOutcome(db, closed.id, { kind: "pr_close_observed", pr_number: 11 }, clock.now());
  expect(labelsOf(db, 2)).toEqual([]);
  appendEvent(db, { taskId: empty.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "nothing_to_land", base: fakeHead(2), landed_tip: fakeHead(3) }, at: clock.now() });
  expect(labelsOf(db, 3)).toEqual([]);

  openPr(db, clock, landed, "auto_if_ci_green");
  writePrOutcome(db, landed.id, { kind: "pr_merged", pr_number: 11, head: fakeHead(11) }, clock.now());
  const repair = registerTask(db, { type: "work", title: "fix", purpose: "p", completion_criteria: "c", parent_id: landed.id }, clock.now(), BOARD_ACTOR_ID, "board");
  start(db, clock, repair);
  expect(labelsOf(db, 4)).toEqual([]);
});

it("同じ issue を持つ未着地の task が2つあれば、動きは合わせて出し、待ちはどちらも動いていないときだけ1枚出す", async () => {
  const { db, clock } = await openBoard();
  const landing = issueTask(db, clock);
  finish(db, clock, landing);
  settleReview(db, reviewOf(db, landing), "same", clock.now());
  openPr(db, clock, landing, "auto_if_ci_green");
  const again = issueTask(db, clock);
  // 片方は CI 待ち、片方は順番待ち
  expect(labelsOf(db)).toEqual([POOL]);
  start(db, clock, again);
  expect(labelsOf(db)).toEqual(["🦀 kani · building"]);
});

it("出すと宣言した workspace の task だけを合わせ、宣言の無い workspace と repo の食い違う task は数えず、宣言が読めなければ null", async () => {
  const { db, clock } = await openBoard();
  const lagoon: WorkspaceConfig = { ...REEF, name: "lagoon", issue_state_labels: undefined };
  start(db, clock, issueTask(db, clock));
  start(db, clock, issueTask(db, clock, { workspace: "lagoon", assignee: "same" }), "same");
  expect(labelsOf(db, 7, [REEF, lagoon])).toEqual(["🦀 kani · building"]);
  expect(labelsOf(db, 7, [{ ...REEF, issue_state_labels: undefined }, lagoon])).toEqual([]);
  expect(labelsOf(db, 7, [{ ...REEF, repo: "https://github.com/acme/other.git" }, lagoon])).toEqual([]);
  expect(labelsOf(db, 7, [REEF])).toBeNull();
});

it("絵文字の無い agent は名前だけで書き、50 code point を超える名前は agent の名前を切って … で終え、動詞を残す", async () => {
  const { db, clock } = await openBoard();
  const long = "k".repeat(60);
  ICONS[long] = "🐙";
  const exact = "e".repeat(39);
  for (const [i, agent] of ["tako", long, exact].entries()) start(db, clock, issueTask(db, clock, { number: i + 1, assignee: agent }), agent);
  expect(labelsOf(db, 1)).toEqual(["tako · building"]);
  expect(labelsOf(db, 2)).toEqual([`🐙 ${"k".repeat(36)}… · building`]);
  expect([...labelsOf(db, 2)![0]!]).toHaveLength(50);
  expect(labelsOf(db, 3)).toEqual([`${exact} · building`]);
});

it.each<{ declined: string; answer: string; pose: (db: Db, clock: FakeClock, root: Task) => void }>([
  { declined: "PR の merge を保留した", answer: "hold", pose: (db, clock, root) => openPr(db, clock, root, "escalate") },
  { declined: "ローカルの merge を保留した", answer: "hold", pose: (db, clock, { id }) => void boardAsks(db, clock, { kind: "local_merge", task_id: id, tip: null }, ["merge", "hold"]) },
  {
    declined: "昇格を断念した", answer: "abandon promotion",
    pose: (db, clock, { id }) => void boardAsks(db, clock, { kind: "pr_promotion_retry", task_id: id, tip: null }, ["retry", "abandon promotion"]),
  },
])("$declined 根は、未決着の task が無い間だけ human · merge", async ({ answer, pose }) => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  landable(db, clock, root);
  pose(db, clock, root);
  decline(db, clock, root.id, answer);
  expect(labelsOf(db)).toEqual(["🐚 human · merge"]);

  const repair = registerTask(db, { type: "work", title: "fix", purpose: "p", completion_criteria: "c", parent_id: root.id }, clock.now(), BOARD_ACTOR_ID, "board");
  expect(labelsOf(db)).toEqual([POOL]);
  start(db, clock, repair);
  expect(labelsOf(db)).toEqual(["🦀 kani · repairing"]);
});

it("merge を保留した根の issue をもう一度委任しても、その根の human · merge は残り、2つ目の task の動きと並べて出す", async () => {
  const { db, clock } = await openBoard();
  const held = issueTask(db, clock);
  landable(db, clock, held);
  openPr(db, clock, held, "escalate");
  decline(db, clock, held.id, "hold");
  const again = issueTask(db, clock);
  expect(labelsOf(db)).toEqual(["🐚 human · merge"]);
  start(db, clock, again);
  expect(labelsOf(db)).toEqual(["🐚 human · merge", "🦀 kani · building"].sort());
});

it("断念した昇格を問い直せば human · answer だけになり、retry と答えれば PR が開くまで順番待ち、もう一度断念すれば human · merge に戻る", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  landable(db, clock, root);
  const ask = () => boardAsks(db, clock, { kind: "pr_promotion_retry", task_id: root.id, tip: null }, ["retry", "abandon promotion"]);
  ask();
  decline(db, clock, root.id, "abandon promotion");
  expect(labelsOf(db)).toEqual(["🐚 human · merge"]);

  const again = ask();
  expect(labelsOf(db)).toEqual(["🐚 human · answer"]);
  answerQuestionViaWebui(db, again, ["retry"], clock.now());
  expect(labelsOf(db)).toEqual([POOL]);
  ask();
  decline(db, clock, root.id, "abandon promotion");
  expect(labelsOf(db)).toEqual(["🐚 human · merge"]);
});

it.each(["external", undefined] as const)("merge のダイヤルが %s の PR は、盤面の外で決着するまで human · merge で、修理が走れば並べて出す", async (dial) => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  landable(db, clock, root);
  openPr(db, clock, root, dial);
  expect(labelsOf(db)).toEqual(["🐚 human · merge"]);

  const repair = registerTask(db, { type: "work", title: "fix", purpose: "p", completion_criteria: "c", parent_id: root.id }, clock.now(), BOARD_ACTOR_ID, "board");
  start(db, clock, repair);
  expect(labelsOf(db)).toEqual(["🐚 human · merge", "🦀 kani · repairing"].sort());
  writePrOutcome(db, root.id, { kind: "pr_merge_observed", pr_number: 11, head: fakeHead(11) }, clock.now());
  expect(labelsOf(db)).toEqual([]);
});

it("人間担当の task は着手の記録が無くても human · building で、blocked か held の間は出ない", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock, { assignee: "human" });
  expect(labelsOf(db)).toEqual(["🐚 human · building"]);
  decomposedChild(db, root, "one", "human", clock.now());
  expect(labelsOf(db)).toEqual([POOL]);

  const asked = issueTask(db, clock, { number: 8 });
  registerTask(db, { type: "work", title: "mine", purpose: "p", completion_criteria: "c", assignee: "human", parent_id: asked.id }, clock.now(), ...HUMAN_WEBUI);
  expect(labelsOf(db, 8)).toEqual(["🐚 human · building"]);
  registerFailureQuestion(db, asked, "stuck", "it stopped", clock.now());
  expect(labelsOf(db, 8)).toEqual(["🐚 human · answer"]);
});

it("agent の分解への前提の破綻で held になった人間担当の兄弟の issue には、human · answer も human · building も出ない", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  const [declarer] = decomposeTaskViaWorker(db, root, { reason: "split", children: [{ title: "one", purpose: "p", completion_criteria: "c" }] }, "kani", clock.now());
  const sibling = registerTask(
    db,
    {
      type: "work", workspace: "reef", github_issue_number: 8, issue_repo: "acme/reef", assignee: "human",
      parent_id: root.id, based_on_decision: declarer!.based_on_decision!,
    },
    clock.now(), ...HUMAN_WEBUI,
  );
  expect(sibling.parent_id).toBe(root.id);
  expect(labelsOf(db, 8)).toEqual(["🐚 human · building"]);
  expect(declarePremiseBreach(db, declarer!, "the premise is false", "kani", clock.now(), "worker")).toBeUndefined();
  expect(labelsOf(db, 8)).toEqual([POOL]);
});

it("人間担当の review は human · reviewing", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  landable(db, clock, root);
  registerTask(db, { type: "review", title: "look", purpose: "p", completion_criteria: "c", assignee: "human", parent_id: root.id }, clock.now(), ...HUMAN_WEBUI);
  expect(labelsOf(db)).toEqual(["🐚 human · reviewing"]);
});

it("祖先の question で held になっている子の issue は human · answer で、走っている子の issue には出ない", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  markPickedUp(db, root.id, clock.now());
  issueChild(db, clock, root, 8);
  start(db, clock, issueChild(db, clock, root, 9));
  registerFailureQuestion(db, root, "stuck", "it stopped", clock.now());
  expect(labelsOf(db, 8)).toEqual(["🐚 human · answer"]);
  expect(labelsOf(db, 9)).toEqual(["🦀 kani · building"]);
});

it.each([
  { where: "別の workspace", workspace: "lagoon" },
  { where: "同じ workspace", workspace: "reef" },
])("$where に根として置いた分解の子の動きは、分解した task の issue に出る", async ({ workspace }) => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  const placed = placeInAnotherWorkspace(
    db, root, { reason: "elsewhere", root: { title: "one", purpose: "p", completion_criteria: "c", assignee: "same", workspace } }, clock.now(), "webui",
  );
  expect(placed.parent_id).toBeNull();
  start(db, clock, placed, "same");
  expect(labelsOf(db)).toEqual(["🦈 same · building"]);
  // 分解した agent は slot を降りる
  const under = decomposedChild(db, placed, "two", "human", clock.now());
  registerFailureQuestion(db, under, "stuck", "it stopped", clock.now());
  expect(labelsOf(db)).toEqual(["🐚 human · answer"]);
});

it("子の issue は、終わるまでは子の下の動きだけ、終わった後は着地するまで根と同じ label を持つ", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  markPickedUp(db, root.id, clock.now());
  const [child, sibling] = [issueChild(db, clock, root, 8), issueChild(db, clock, root, 9, "same")];
  start(db, clock, sibling, "same");
  expect(labelsOf(db, 8)).toEqual([POOL]);
  expect(labelsOf(db)).toEqual(["🦈 same · building"]);

  finish(db, clock, child);
  expect(labelsOf(db, 8)).toEqual(["🦈 same · building"]);
  finish(db, clock, sibling, "same");
  start(db, clock, root);
  expect(labelsOf(db, 8)).toEqual(["🦀 kani · building"]);
  landable(db, clock, root);
  openPr(db, clock, root, "auto_if_ci_green");
  for (const number of [7, 8, 9]) expect(labelsOf(db, number)).toEqual([CI]);
  writePrOutcome(db, root.id, { kind: "pr_merged", pr_number: 11, head: fakeHead(11) }, clock.now());
  for (const number of [7, 8, 9]) expect(labelsOf(db, number)).toEqual([]);
});

it("人間が終えたブランチの無い子の issue も、根が着地するまで根と同じ label を持つ", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  markPickedUp(db, root.id, clock.now());
  finish(db, clock, issueChild(db, clock, root, 8, "human"), "human");
  start(db, clock, root);
  landable(db, clock, root);
  boardAsks(db, clock, { kind: "local_merge", task_id: root.id, tip: null }, ["merge", "hold"]);
  expect(labelsOf(db, 8)).toEqual(["🐚 human · merge"]);
  appendEvent(db, { taskId: root.id, actorId: HUMAN_ACTOR_ID, origin: "webui", payload: { kind: "local_merge_executed", sha: fakeHead(3) }, at: clock.now() });
  expect(labelsOf(db, 8)).toEqual([]);
});

it("終わった子に自分のローカルの merge question があれば、根の着地が終わっていても human · merge", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  markPickedUp(db, root.id, clock.now());
  const child = issueChild(db, clock, root, 8);
  finish(db, clock, child);
  start(db, clock, root);
  landable(db, clock, root);
  appendEvent(db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "nothing_to_land", base: fakeHead(2), landed_tip: fakeHead(3) }, at: clock.now() });
  expect(labelsOf(db, 8)).toEqual([]);
  boardAsks(db, clock, { kind: "local_merge", task_id: child.id, tip: null }, ["merge", "hold"]);
  expect(labelsOf(db, 8)).toEqual(["🐚 human · merge"]);
  expect(labelsOf(db)).toEqual([]);
});

it("ブランチを失った task の issue も、task が未決着の間は label を持つ", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  appendEvent(db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_branch_lost", sha: fakeHead(2) }, at: clock.now() });
  expect(labelsOf(db)).toEqual([POOL]);
});

it("取り消した子の issue からは label が外れ、根を取り消せば終わっていた子の issue からも外れる", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  markPickedUp(db, root.id, clock.now());
  const [dropped, done] = [issueChild(db, clock, root, 8), issueChild(db, clock, root, 9)];
  finish(db, clock, done);
  cancelTaskDirectly(db, dropped, null, clock.now(), {}, "webui");
  expect(labelsOf(db, 8)).toEqual([]);
  expect(labelsOf(db, 9)).toEqual([POOL]);
  cancelTaskDirectly(db, getTask(db, root.id)!, null, clock.now(), {}, "webui");
  expect(labelsOf(db, 9)).toEqual([]);
});

it("根の PR が閉じられれば終わった子の issue からも外れ、子が自分の PR を開けばその PR の状態が出る", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  markPickedUp(db, root.id, clock.now());
  const child = issueChild(db, clock, root, 8);
  finish(db, clock, child);
  start(db, clock, root);
  landable(db, clock, root);
  openPr(db, clock, root, "escalate");
  expect(labelsOf(db, 8)).toEqual(["🐚 human · merge"]);
  writePrOutcome(db, root.id, { kind: "pr_close_observed", pr_number: 11 }, clock.now());
  expect(labelsOf(db, 8)).toEqual([]);

  openPr(db, clock, child, "auto_if_ci_green");
  expect(labelsOf(db, 8)).toEqual([CI]);
  expect(labelsOf(db)).toEqual([]);
  writePrOutcome(db, child.id, { kind: "pr_merged", pr_number: 11, head: fakeHead(11) }, clock.now());
  expect(labelsOf(db, 8)).toEqual([]);
});

it("閉じた PR の根に残った仕事を問う question が開いている間は、根の issue にも、根が運ぶ終わった子の issue にも human · answer が出て、閉じれば外れる(ADR 0555)", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  markPickedUp(db, root.id, clock.now());
  const child = issueChild(db, clock, root, 8);
  finish(db, clock, child);
  start(db, clock, root);
  landable(db, clock, root);
  openPr(db, clock, root, "external");
  writePrOutcome(db, root.id, { kind: "pr_close_observed", pr_number: 11 }, clock.now());
  expect([labelsOf(db), labelsOf(db, 8)]).toEqual([[], []]);

  const question = boardAsks(db, clock, { kind: "pr_promotion_retry", task_id: root.id, tip: null, pr_closed: true }, ["drop this work"]);
  expect([labelsOf(db), labelsOf(db, 8)]).toEqual([["🐚 human · answer"], ["🐚 human · answer"]]);

  settleQuestionAsObserved(db, question.id, { kind: "closed_pr_nothing_left" }, clock.now());
  expect([labelsOf(db), labelsOf(db, 8)]).toEqual([[], []]);
});

it("打ち切った根に後から現れた仕事を問う question が開いている間だけ、根の issue にも、根が運ぶ終わった子の issue にも human · answer が出る(ADR 0555 決定6)", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  markPickedUp(db, root.id, clock.now());
  const child = issueChild(db, clock, root, 8);
  finish(db, clock, child);
  start(db, clock, root);
  landable(db, clock, root);
  openPr(db, clock, root, "external");
  appendEvent(db, {
    taskId: root.id, actorId: HUMAN_ACTOR_ID, origin: "webui", at: clock.now(),
    payload: { kind: "landing_declined", question_id: "q", tip: null, outside: null, missing_branches: null, dropped: true },
  });
  expect([labelsOf(db), labelsOf(db, 8)]).toEqual([[], []]);

  const question = boardAsks(db, clock, { kind: "pr_promotion_retry", task_id: root.id, tip: null, pr_closed: true }, ["drop this work"]);
  expect([labelsOf(db), labelsOf(db, 8)]).toEqual([["🐚 human · answer"], ["🐚 human · answer"]]);

  settleQuestionAsObserved(db, question.id, { kind: "closed_pr_nothing_left" }, clock.now());
  expect([labelsOf(db), labelsOf(db, 8)]).toEqual([[], []]);
});

it("閉じた PR の根を続けると答えれば、根の issue と、根が運ぶ終わった子の issue は、閉じた PR で外れずに順番待ちになる(ADR 0555)", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  markPickedUp(db, root.id, clock.now());
  const child = issueChild(db, clock, root, 8);
  finish(db, clock, child);
  start(db, clock, root);
  landable(db, clock, root);
  openPr(db, clock, root, "escalate");
  writePrOutcome(db, root.id, { kind: "pr_close_observed", pr_number: 11 }, clock.now());
  appendEvent(db, { taskId: root.id, actorId: HUMAN_ACTOR_ID, origin: "webui", payload: { kind: "landing_continued", question_id: "q", pr_number: 11 }, at: clock.now() });
  forgetPrNumber(db, root.id);
  for (const { id, question_pending_merge_pr } of listBoard(db)) if (question_pending_merge_pr !== null) settleQuestionAsObserved(db, id, null, clock.now());

  expect([labelsOf(db), labelsOf(db, 8)]).toEqual([["🌊 in the pool"], ["🌊 in the pool"]]);
});

it("承認を待っていて task がまだ無い子の issue は対象にならず、分解した task の issue が human · answer になる", async () => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  registerTask(
    db,
    {
      type: "question", title: "approve?", purpose: "p", completion_criteria: "c", parent_id: root.id,
      question: [{ title: "approve?", options: ["approve", "reject"], recommendation: "approve" }],
      question_kind: { kind: "approval", pending_child: { issue_ref: { number: 8, workspace: "reef", repo: "acme/reef" } } },
    },
    clock.now(), BOARD_ACTOR_ID, "board",
  );
  expect(derive(db).map(({ number }) => number)).toEqual([7]);
  expect(labelsOf(db)).toEqual(["🐚 human · answer"]);
});
