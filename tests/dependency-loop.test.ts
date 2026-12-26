import { beforeEach, expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import type { WaitingOn } from "../src/github.js";
import { ancestorWaitRefusal, type DependencyReads, dependencyLoop, dependencyWaits, loopExplanation } from "../src/issue-dependencies.js";
import { cancelTaskDirectly, dependencyOwners, getTask, pickupTask, type RegisterTaskInput, registerTask, type Task } from "../src/tasks.js";
import { completeOnTaskBranch, HUMAN_WEBUI, humanDecomposeTaskViaWebui, recordTaskBranchCreated } from "./harness.js";

// 待っても解けない依存(ADR 0528 決定5)。輪をどうたどるかはこの seam で言い、question と retry は dependency-pickup.test.ts が言う(ADR 0107 決定3)。

const REPO = "acme/widget";
const NOW = new Date(0);
let db: Db;
let edges: Record<number, number[]>;
beforeEach(() => {
  db = openDb(":memory:");
  edges = {};
});

const issue = (number: number, more: Partial<RegisterTaskInput> = {}) =>
  registerTask(db, { type: "work", workspace: "reef", github_issue_number: number, issue_repo: REPO, ...more }, NOW, ...HUMAN_WEBUI);
const split = (parent: Task, title: string) =>
  humanDecomposeTaskViaWebui(db, parent, { reason: "split", children: [{ title, purpose: "p", completion_criteria: "c" }] }, NOW)[0]!;
const reads: DependencyReads = {
  answerOf: async ({ github_issue_number }) => (edges[github_issue_number] ?? []).map((number): WaitingOn => ({ kind: "issue", repo: REPO, number })),
  arrived: () => false,
};
/** `task` から始まって戻る待ちの列。issue の依存は `49→50`、親が子を待つのは `親⇒子`。 */
async function loopOf(task: Task): Promise<string[] | undefined> {
  const loop = await dependencyLoop(db, task, await dependencyWaits(db, task, reads), reads);
  return loop?.map((step) => (step.kind === "dependency" ? `${step.owner.github_issue_number}→${step.on.number}` : `${step.from.title}⇒${step.to.title}`));
}

it("根どうしの3つの輪は、どの根から見ても同じ依存を順にたどり、文は issue を順に名指す", async () => {
  const [a, b, c] = [issue(1), issue(2), issue(3)];
  edges = { 1: [2], 2: [3], 3: [1] };

  expect(await loopOf(a)).toEqual(["1→2", "2→3", "3→1"]);
  expect(await loopOf(b)).toEqual(["2→3", "3→1", "1→2"]);
  const text = loopExplanation((await dependencyLoop(db, c, await dependencyWaits(db, c, reads), reads))!);
  expect(text.match(/issue acme\/widget#\d waits for issue acme\/widget#\d/g)).toEqual([
    "issue acme/widget#3 waits for issue acme/widget#1",
    "issue acme/widget#1 waits for issue acme/widget#2",
    "issue acme/widget#2 waits for issue acme/widget#3",
  ]);
});

it("祖先の issue を待つ依存は、自分のものも、祖先から下ったものも、その祖先に戻る", async () => {
  const top = issue(48);
  const middle = issue(49, { parent_id: top.id, decompose_reason: "split" });
  const leaf = split(middle, "leaf");
  edges = { 49: [48] };

  expect(await loopOf(leaf)).toEqual(["49→48", "#48⇒leaf"]);
  const text = loopExplanation((await dependencyLoop(db, middle, await dependencyWaits(db, middle, reads), reads))!);
  expect(text).toContain(`issue ${REPO}#49 waits for issue ${REPO}#48, which task ${top.id} works on`);
  expect(text).toContain(`task ${top.id} (#48) finishes only after task ${middle.id} (#49), which is below it`);
  expect(await loopOf(middle)).toEqual(["49→48", "#48⇒#49"]);
});

it("親が子を待つことと issue の依存が合わさった輪を、輪の中のどの task から見ても見つける", async () => {
  const [a, b] = [issue(1), issue(2)];
  const inner = issue(3, { parent_id: b.id, decompose_reason: "split" });
  edges = { 1: [2], 3: [1] };

  expect(await loopOf(a)).toEqual(["1→2", "#2⇒#3", "3→1"]);
  expect(await loopOf(inner)).toEqual(["3→1", "1→2", "#2⇒#3"]);
});

it("輪の外から輪を待つ task と、親が自分の木の中を待つ依存は、輪にならない", async () => {
  const outside = issue(9);
  for (const number of [1, 2, 3]) issue(number);
  const spec = issue(48);
  const ticket = issue(49, { parent_id: spec.id, decompose_reason: "split" });
  edges = { 9: [1], 1: [2], 2: [3], 3: [1], 48: [49] };

  expect(await loopOf(outside)).toBeUndefined();
  expect(await loopOf(ticket)).toBeUndefined();
});

it.each<[string, (b: Task) => void]>([
  ["人間が担当していて、待ちに止められず始められる", (b) => void db.prepare("UPDATE tasks SET assignee = ? WHERE id = ?").run(HUMAN_ACTOR_ID, b.id)],
  ["もう走っている", (b) => { pickupTask(db, b, "deckhand", NOW); recordTaskBranchCreated(db, b.id); }],
  ["完了して、issue が閉じるのを待つだけである", (b) => { recordTaskBranchCreated(db, b.id); completeOnTaskBranch(db, getTask(db, b.id)!, "deckhand", NOW); }],
])("輪の中の1つが%sなら、待ちは解けるので輪にしない", async (_, settle) => {
  const [a, b] = [issue(1), issue(2), issue(3)];
  edges = { 1: [2], 2: [3], 3: [1] };
  settle(b);

  expect(await loopOf(a)).toBeUndefined();
});

it("cancel された分解元の issue の依存は根へ下らない", () => {
  const origin = issue(48);
  const root = issue(49, { parent_id: origin.id, decompose_reason: "split" });
  cancelTaskDirectly(db, origin, null, NOW, {}, "webui");

  expect(dependencyOwners(db, root.id).map((owner) => owner.id)).toEqual([root.id]);
});

it("完了した分解元の issue が閉じるのを待つ根は輪にならない", async () => {
  const origin = issue(48);
  const root = issue(49, { parent_id: origin.id, decompose_reason: "split" });
  edges = { 49: [48] };
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(origin.id);

  expect(await loopOf(root)).toBeUndefined();
});

it("人間担当の祖先から下った待ちは子を待たせても輪を閉じない", async () => {
  const top = issue(48);
  recordTaskBranchCreated(db, top.id);
  const human = issue(49, { parent_id: top.id, decompose_reason: "split", assignee: "human" });
  const leaf = split(human, "leaf");
  edges = { 49: [48] };

  expect((await dependencyWaits(db, leaf, reads)).map(({ owner }) => owner.id)).toEqual([human.id]);
  expect(await loopOf(leaf)).toBeUndefined();
});

it("完了した子の成果が共通の祖先に届くまで、途中の親とその上の親を通る輪をたどる", async () => {
  const root = issue(1);
  recordTaskBranchCreated(db, root.id);
  const under = (parent: Task, number: number) => issue(number, { parent_id: parent.id, decompose_reason: "split" });
  const outer = under(root, 2);
  const inner = under(outer, 3);
  const done = under(inner, 49);
  const waiting = under(outer, 51);
  const other = under(under(root, 4), 50);
  recordTaskBranchCreated(db, done.id);
  completeOnTaskBranch(db, getTask(db, done.id)!, "deckhand", NOW);
  edges = { 50: [49], 51: [50] };

  expect(await loopOf(other)).toEqual(["50→49", "#49⇒#2", "#2⇒#51", "51→50"]);
  expect(await loopOf(waiting)).toEqual(["51→50", "50→49", "#49⇒#2", "#2⇒#51"]);
  const loop = await dependencyLoop(db, other, await dependencyWaits(db, other, reads), reads);
  expect(loopExplanation(loop!)).toContain(`Work from task ${done.id} (#49) must pass through task ${outer.id} (#2)`);
});

it("同じ repo の別の workspace に後から登録しても祖先の issue を待つ登録は拒む", () => {
  const parent = issue(48);
  const root = issue(49, { parent_id: parent.id, decompose_reason: "split" });
  issue(48, { workspace: "lagoon" });

  expect(ancestorWaitRefusal(db, root, { issueRepo: REPO, number: 49 }, [{ kind: "issue", repo: "Acme/Widget", number: 48 }])).toContain(parent.id);
});

it("同じ issue の新しい根が別の workspace にあっても、pickup は祖先に戻る", async () => {
  const top = issue(48);
  const child = issue(49, { parent_id: top.id, decompose_reason: "split" });
  issue(48, { workspace: "lagoon" });
  edges = { 49: [48] };

  expect(await loopOf(child)).toEqual(["49→48", "#48⇒#49"]);
});

it("計画の中の issue は別の workspace の根にも登録されていても子を待たせない", async () => {
  const spec = issue(48);
  const ticket = issue(49, { parent_id: spec.id, decompose_reason: "split" });
  issue(49, { workspace: "lagoon" });
  edges = { 48: [49] };

  expect(await dependencyWaits(db, ticket, reads)).toEqual([]);
});

it("子と分解元つきの根は祖先を待てる形では登録できず、隣の根や付帯子の上の issue は待てる", () => {
  const fixed = issue(48);
  recordTaskBranchCreated(db, fixed.id);
  const unstarted = issue(49);
  const under = (parent: Task, number: number) => issue(number, { parent_id: parent.id, decompose_reason: "split" });
  const refusal = (task: Task, number: number) =>
    ancestorWaitRefusal(db, task, { issueRepo: REPO, number: task.github_issue_number! }, [{ kind: "issue", repo: REPO, number }]);

  const child = under(fixed, 50);
  const root = under(unstarted, 51);
  for (const [task, parent] of [[child, fixed], [root, unstarted]] as const) {
    const reason = refusal(task, parent.github_issue_number!);
    expect(reason).toContain(`issue ${REPO}#${task.github_issue_number} waits for issue ${REPO}#${parent.github_issue_number}, which task ${parent.id} (${parent.title}) above it works on`);
    expect(reason).toContain("remove the blocked-by dependency on GitHub and register the issue again");
  }
  expect(refusal(root, 48)).toBeUndefined();
  const repair = registerTask(db, { type: "work", title: "repair", purpose: "p", completion_criteria: "c", parent_id: unstarted.id }, NOW, ...HUMAN_WEBUI);
  expect(refusal(under(repair, 52), 49)).toBeUndefined();
});
