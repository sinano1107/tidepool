import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { completeTask, getTask, listChildren, logDecision, placeInAnotherWorkspace, registerTask, reviewTargetOf, type Task } from "../src/tasks.js";
import { HUMAN_WEBUI, humanDecomposeTaskViaWebui, recordTaskBranchCreated, WORK_COMPLETION } from "./harness.js";

/** レビュー対象の引き方(ADR 0458 決定1・3): 統合レビューの段だけを上へたどる。親(または分解元)がそれ自身なら無い。 */
const NOW = new Date("2026-12-05T00:00:00.000Z");

let db: Db;
afterEach(() => db?.close());

const REPAIR = { title: "fix", purpose: "fix it", completion_criteria: "fixed" };
const target = (task: Task) => reviewTargetOf(db, getTask(db, task.id)!)?.id;
/** 完了で立った統合レビュー —— 完了の直後に review の子はそれだけ。 */
const integrationReviewOf = (task: Task) => listChildren(db, task.id).find(({ type }) => type === "review")!;

function completed(task: Task): Task {
  recordTaskBranchCreated(db, task.id);
  completeTask(db, getTask(db, task.id)!, WORK_COMPLETION, "deckhand", NOW, "worker");
  return integrationReviewOf(task);
}

/** W とその統合レビュー R1、R1 の修理子 F1(review flag つきなので完了で R2 が立つ)、R2 の修理子 F2。 */
function reviewedTree() {
  db = openDb(":memory:");
  const w = registerTask(db, { type: "work", title: "tidy the form", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, NOW, ...HUMAN_WEBUI);
  const r1 = completed(w);
  const [f1] = humanDecomposeTaskViaWebui(db, r1, { reason: "the review found a gap", children: [{ ...REPAIR, review_flag: true }] }, NOW);
  const r2 = completed(f1!);
  const [f2] = humanDecomposeTaskViaWebui(db, r2, { reason: "the second review found a gap", children: [REPAIR] }, NOW);
  return { w, r1, f1: f1!, r2, f2: f2! };
}

it("修理子・修理の work の統合レビューとその修理子は、統合レビューの段だけをたどって元の W に着き、W を直接レビューする R1 には無い", () => {
  const { w, r1, f1, r2, f2 } = reviewedTree();

  expect([f1, r2, f2].map(target)).toEqual([w.id, w.id, w.id]);
  expect(target(r1)).toBeUndefined();
});

// ADR 0384 決定5: 付帯子の分解元は文面を親と同じに渡す —— 統合レビューが別の workspace に置いた根も W に着く
it("統合レビューが別の workspace に置いた根は、分解元の統合レビューを経て W に着く", () => {
  const { w, r1 } = reviewedTree();

  const placed = placeInAnotherWorkspace(db, r1, { reason: "the docs live elsewhere", root: { ...REPAIR, workspace: "docs" } }, NOW, "webui");

  expect(target(placed)).toBe(w.id);
});

// ADR 0458 決定1: RCA の子(記憶・routing の修理)と分解の子は、issue に書かれた依頼を直すものではないので段に数えない
it.each([
  ["memory_repair の子", (r1: Task) => registerTask(db, { type: "memory_repair", ...REPAIR, parent_id: r1.id }, NOW, ...HUMAN_WEBUI)],
  ["routing_repair の子", (r1: Task) => registerTask(db, { type: "routing_repair", ...REPAIR, parent_id: r1.id }, NOW, ...HUMAN_WEBUI)],
  ["RCA の子", (r1: Task) => registerTask(db, {
    type: "review", title: "rca", purpose: "explain", completion_criteria: "explained", parent_id: r1.id,
    opened_on_event_ids: [logDecision(db, r1, "judged the form", "auditor", NOW, "worker")],
  }, NOW, BOARD_ACTOR_ID, "board")],
])("統合レビューの下の %s にはレビュー対象が無い", (_kind, register) => {
  const { r1 } = reviewedTree();

  expect(target(register(r1))).toBeUndefined();
});

it("修理子の分解の子にはレビュー対象が無い(ADR 0045 の親1ホップ)", () => {
  const { f2 } = reviewedTree();

  const [grandchild] = humanDecomposeTaskViaWebui(db, f2, { reason: "split", children: [REPAIR] }, NOW);

  expect(target(grandchild!)).toBeUndefined();
});
