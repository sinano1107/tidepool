import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { instructionRejectedChildText } from "../src/instruction-stop.js";
import { getTask, listChildren, registerChildrenOfTrustedInstructions, registerTask } from "../src/tasks.js";
import { lineageTipForChildren } from "../src/workspace.js";
import { checkoutTaskBranch, commitWork, completeOnTaskBranch, decomposeTaskViaWorker, git, HUMAN_WEBUI, makeWorkspace, markPickedUp, prepareAtPickup } from "./harness.js";

const now = new Date(0);
const spec = { title: "plan", purpose: "p", completion_criteria: "c" };

it("完了した子の review が分解する修理子は、兄弟の指示の変更を取り込んだ未決着の根から始まる", async () => {
  const db = openDb(":memory:");
  const ws = await makeWorkspace("review-lineage");
  const root = registerTask(db, { ...spec, type: "work", workspace: ws.name }, now, ...HUMAN_WEBUI);
  checkoutTaskBranch(db, ws, root.id);
  const reviewed = registerTask(db, { ...spec, type: "work", parent_id: root.id, assignee: "kani", review_flag: true }, now, ...HUMAN_WEBUI);
  checkoutTaskBranch(db, ws, reviewed.id);
  commitWork(ws.path, "plan.md", "plan");
  markPickedUp(db, reviewed.id, now, "kani");
  completeOnTaskBranch(db, reviewed, "kani", now);
  const review = listChildren(db, reviewed.id).find((child) => child.type === "review")!;
  git(ws.path, "checkout", `task/${root.id}`);
  git(ws.path, "merge", "--ff-only", `task/${reviewed.id}`);
  const sibling = registerTask(db, { ...spec, type: "work", parent_id: root.id, assignee: "kelp" }, now, ...HUMAN_WEBUI);
  checkoutTaskBranch(db, ws, sibling.id);
  commitWork(ws.path, "CLAUDE.md", "The sibling's rule.\n");

  git(ws.path, "checkout", `task/${root.id}`);
  git(ws.path, "merge", "--ff-only", `task/${sibling.id}`);
  const place = await prepareAtPickup(db, ws, review);
  if (!place.namedPlace) throw new Error("expected a review checkout");
  expect(lineageTipForChildren(db, place, review)).toBe(git(ws.path, "rev-parse", `task/${root.id}`));
});

const files = { workspace: "home", base: "base", tip: "tip", entries: [], moves: [] };
const untrusted_lineage = { files, stops: () => true, section: "+New rule." };

it("④ の reject は子が読み始めるブランチを指す", () => {
  expect(instructionRejectedChildText(files, "repair", "", undefined)).toContain("instruction files from the branch it would start from");
});

it("④ は親の risk を越える子の承認に差分を添え、別の workspace に置く根には系譜を渡さない", () => {
  const db = openDb(":memory:");
  const parent = registerTask(db, { ...spec, type: "work", workspace: "home" }, now, ...HUMAN_WEBUI);
  decomposeTaskViaWorker(db, parent, {
    reason: "split",
    children: [{ ...spec, title: "publish", risk_flag: true }, { ...spec, place_in_workspace: "away" }],
    untrusted_lineage,
  }, "kani", now);

  const questions = listChildren(db, parent.id);
  expect(questions).toHaveLength(2);
  const [publish, away] = questions;
  expect(publish!.purpose).toContain("carries risk beyond the parent's declared risk; would read instruction files that no trusted writer wrote");
  expect(publish!.purpose).toContain("+New rule.");
  expect(publish!.question_pending_child?.instruction_files).toEqual(files);
  expect(away!.question_pending_child?.approval_reasons).toEqual(['places a root in workspace "away"']);
  expect(away!.question_pending_child?.instruction_files).toBeUndefined();
  expect(away!.purpose).not.toContain("+New rule.");
});

it("同じ版が承認されても別の理由を持つ兄弟の承認 question は残る", () => {
  const db = openDb(":memory:");
  const parent = registerTask(db, { ...spec, type: "work" }, now, ...HUMAN_WEBUI);
  decomposeTaskViaWorker(db, parent, {
    reason: "split",
    children: [{ ...spec, risk_flag: true }],
    untrusted_lineage,
  }, "kani", now);
  const [question] = listChildren(db, parent.id);

  registerChildrenOfTrustedInstructions(db, "other-approval", () => true, {}, now, "webui");

  expect(getTask(db, question!.id)?.status).toBe("todo");
});
