import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { getTask, listChildren, nextSlotTask, placeInAnotherWorkspace, registerTask, type Task } from "../src/tasks.js";
import { completeOnTaskBranch, HUMAN_WEBUI, humanDecomposeTaskViaWebui, recordTaskBranchCreated } from "./harness.js";

/** pickup で GitHub を読む task の集合(ADR 0328 決定2 / ADR 0458 決定4): issue-backed task と、issue-backed の親か分解元を持つ task と、統合レビューの段をたどった
 *  レビュー対象が issue-backed な task と、委譲の側の祖先の issue の依存を読む task(ADR 0528 決定4)。
 *  集合は親の参照の有無で引くので、材料の session を持つ RCA 子(GitHub を読まない)も外れる —— 受け入れた過剰除外。 */
const NOW = new Date("2026-10-30T00:00:00.000Z");

let db: Db;
afterEach(() => db?.close());

function walk(excludeGitHubReading: boolean): string[] {
  const seen: string[] = [];
  for (;;) {
    const head = nextSlotTask(db, undefined, undefined, undefined, undefined, seen, undefined, undefined, excludeGitHubReading);
    if (!head) return seen;
    seen.push(head.id);
  }
}

it("GitHub を読む task を外す引数は、自分の issue・issue-backed の親を持つ子・材料つき RCA 子を外し、通常 task だけを候補に残す", () => {
  db = openDb(":memory:");
  const own = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 1 }, NOW, ...HUMAN_WEBUI);
  const decomposed = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 2 }, NOW, ...HUMAN_WEBUI);
  const [child] = humanDecomposeTaskViaWebui(db, decomposed, {
    reason: "split",
    children: [{ title: "implement", purpose: "implement", completion_criteria: "implemented" }],
  }, NOW);
  const stoppedParent = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 3 }, NOW, ...HUMAN_WEBUI);
  const stop = appendEvent(db, { taskId: stoppedParent.id, actorId: HUMAN_WEBUI[0], origin: "webui", at: NOW, payload: { kind: "session_stopped_by_human", reason: "stopped" } });
  db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(stoppedParent.id);
  const rca = registerTask(db, { type: "review", title: "rca", purpose: "explain", completion_criteria: "explained", parent_id: stoppedParent.id, opened_on_event_ids: [stop] }, NOW, BOARD_ACTOR_ID, "board");
  const ordinary = registerTask(db, { type: "work", title: "ordinary", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);

  expect(walk(false).sort()).toEqual([own.id, child!.id, rca.id, ordinary.id].sort());
  expect(walk(true)).toEqual([ordinary.id]);
});

// ADR 0528 決定4: 祖先の issue の依存を読むので、何段上の issue でも外れる。依存の下らない付帯子の下は読まない
it("GitHub を読む task を外す引数は、issue つきの祖先を委譲の側に持つ孫と分解元つきの根を外し、付帯子の下の子は残す", () => {
  db = openDb(":memory:");
  const work = { purpose: "p", completion_criteria: "c" };
  const split = (parent: Task, title: string) => humanDecomposeTaskViaWebui(db, parent, { reason: "split", children: [{ title, ...work }] }, NOW)[0]!;
  const top = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 1, issue_repo: "acme/widget" }, NOW, ...HUMAN_WEBUI);
  const middle = split(top, "middle");
  const grandchild = split(middle, "grandchild");
  const placed = placeInAnotherWorkspace(db, middle, { reason: "docs live elsewhere", root: { title: "docs", ...work, workspace: "docs" } }, NOW, "webui");
  const attached = registerTask(db, { type: "work", title: "repair", ...work, parent_id: middle.id }, NOW, ...HUMAN_WEBUI);
  const repair = split(attached, "part of the repair");

  expect(walk(false).sort()).toEqual([grandchild.id, placed.id, repair.id].sort());
  expect(walk(true)).toEqual([repair.id]);
});

// ADR 0458 決定4: 読み手は自分の pickup でレビュー対象(統合レビューの段だけをたどる)と分解元の issue を読む
it("GitHub を読む task を外す引数は、issue-backed task の統合レビューの修理子と統合レビューが別の workspace に置いた根、issue-backed な分解元を持つ根も外す", () => {
  db = openDb(":memory:");
  const reviewed = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 1 }, NOW, ...HUMAN_WEBUI);
  recordTaskBranchCreated(db, reviewed.id);
  completeOnTaskBranch(db, getTask(db, reviewed.id)!, "deckhand", NOW);
  const review = listChildren(db, reviewed.id).find(({ type }) => type === "review")!;
  const [fixer] = humanDecomposeTaskViaWebui(db, review, { reason: "repair", children: [{ title: "fix", purpose: "fix", completion_criteria: "fixed" }] }, NOW);
  const docs = { title: "docs", purpose: "p", completion_criteria: "c", workspace: "docs" };
  const placedByReview = placeInAnotherWorkspace(db, review, { reason: "docs live elsewhere", root: docs }, NOW, "webui");
  const origin = registerTask(db, { type: "work", workspace: "tidepool", github_issue_number: 2 }, NOW, ...HUMAN_WEBUI);
  const placed = placeInAnotherWorkspace(db, origin, { reason: "docs live elsewhere", root: docs }, NOW, "webui");

  expect(walk(false).sort()).toEqual([fixer!.id, placedByReview.id, origin.id, placed.id].sort());
  expect(walk(true)).toEqual([]);
});
