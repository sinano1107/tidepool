import { expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import type { Db } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { issueStateLabels } from "../src/issue-state-labels.js";
import { writePrOutcome } from "../src/landing.js";
import { registerQuarantine } from "../src/quarantine.js";
import type { QuestionKind } from "../src/question-kind.js";
import { cancelTaskDirectly, getTask, listChildren, pickupTask, recordPrOpened, registerCiRepair, registerFailureQuestion, registerResolver, registerTask, type Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { type FakeClock, fakeHead } from "./fakes.js";
import { completeOnTaskBranch, decomposedChild, fileRepair, HUMAN_WEBUI, markPickedUp, settleReview } from "./harness.js";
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
const openPr = (db: Db, clock: FakeClock, task: Task, merge: "auto_if_ci_green" | "escalate" | "external") =>
  recordPrOpened(db, getTask(db, task.id)!, 11, fakeHead(11), clock.now(), { merge }, undefined);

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
  { kind: "intake", ask: () => ({ kind: "intake", workspace: "reef" }), labels: [POOL] },
  { kind: "cli_auth_expiry_warning", ask: () => ({ kind: "cli_auth_expiry_warning", expiry: 1_800_000_000_000 }), labels: [POOL] },
])("木の外に立つ $kind の question で、完了した根の issue は $labels になり、ほかの issue は変わらない", async ({ ask, labels }) => {
  const { db, clock } = await openBoard();
  const root = issueTask(db, clock);
  issueTask(db, clock, { number: 8 });
  finish(db, clock, root);
  settleReview(db, reviewOf(db, root), "same", clock.now());
  registerTask(
    db,
    { type: "question", title: "q", purpose: "p", completion_criteria: "c", question: [{ title: "q", options: ["a", "b"], recommendation: "a" }], question_kind: ask(root) },
    clock.now(), BOARD_ACTOR_ID, "board",
  );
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
