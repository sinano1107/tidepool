import { beforeEach, expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import type { WaitingOn } from "../src/github.js";
import { type DependencyReads, dependencyLoop, dependencyWaits, loopExplanation } from "../src/issue-dependencies.js";
import { getTask, pickupTask, type RegisterTaskInput, registerTask, type Task } from "../src/tasks.js";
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
