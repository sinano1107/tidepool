import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { NO_DECLARATIONS } from "../src/declarations.js";
import { appendEvent, type EventPayload, listEvents, type RefWriteReason } from "../src/events.js";
import { sessionCommits } from "../src/session-commits.js";
import { AS_AGENT, GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace, markPickedUp, WORKER_SPAWNED, writerTask } from "./harness.js";

const AT = new Date("2026-12-31T00:00:00.000Z");

/** task ブランチを持つ repo と、そこに書く盤面の記録。 */
async function taskBranch() {
  const db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const taskId = writerTask(db);
  const declarations = (name: string) => (name === ws.name ? ws : undefined);
  const board = (payload: EventPayload) => appendEvent(db, { taskId, actorId: "tidepool", origin: "board", payload, at: AT } as Parameters<typeof appendEvent>[1]);
  const tip = () => git(ws.path, "rev-parse", "HEAD");
  const commit = (subject: string, ...options: string[]) => git(ws.path, ...AS_AGENT, "commit", "--allow-empty", ...options, "-m", subject);
  const spawn = () => {
    markPickedUp(db, taskId, AT);
    return appendEvent(db, { taskId, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: AT });
  };
  const wrote = (old: string, reason: RefWriteReason) => board({ kind: "ref_written", workspace: ws.name, ref: `refs/heads/task/${taskId}`, old, new: tip(), reason });
  const released = () => board({ kind: "task_checkout_released", path: "/checkout" });
  const commitsOf = (spawned: number, known = declarations) => {
    const events = listEvents(db, taskId);
    return sessionCommits(known, events, events.find((e) => e.id === spawned)!);
  };
  const base = git(ws.path, "symbolic-ref", "--short", "HEAD");
  const start = tip();
  git(ws.path, "checkout", "-b", `task/${taskId}`);
  return { ws, taskId, board, tip, commit, spawn, wrote, released, commitsOf, base, start };
}

it("the subjects a session's work put on its task branch come oldest first, without what a merge of main brought in or another session wrote", { timeout: GIT_FIXTURE_TEST_TIMEOUT }, async () => {
  const { ws, taskId, tip, commit, spawn, wrote, released, commitsOf, base, start } = await taskBranch();
  const first = spawn();
  expect(commitsOf(first)).toBeNull();
  commit("Add the parser");
  git(ws.path, "checkout", base);
  commit("Someone else's work");
  git(ws.path, "checkout", `task/${taskId}`);
  git(ws.path, ...AS_AGENT, "merge", "--no-ff", "-m", "Merge main", base);
  commit("Use the parser");
  wrote(start, "completion_gate");
  const before = tip();
  const second = spawn();
  commit("Fix the parser");
  wrote(before, "release");

  expect(commitsOf(first)).toEqual(["Add the parser", "Merge main", "Use the parser"]);
  expect(commitsOf(second)).toEqual(["Fix the parser"]);
  // 登録が消えた workspace、commit の無い repo は「commit が無い」ではない
  expect(commitsOf(first, NO_DECLARATIONS)).toBeNull();
  expect(commitsOf(first, () => ({ ...ws, path: "/nowhere" }))).toBeNull();

  const third = spawn();
  released();
  expect(commitsOf(third)).toEqual([]);
});

it("a session whose work the release kept off its task branch does not read as one without commits", { timeout: GIT_FIXTURE_TEST_TIMEOUT }, async () => {
  const { board, spawn, released, commitsOf } = await taskBranch();
  const commitsAfter = (payload: EventPayload) => {
    const session = spawn();
    board(payload);
    released();
    return commitsOf(session);
  };
  expect(commitsAfter({ kind: "task_checkout_beyond_branch_kept", path: "/checkout", pickup: 1, items: [], refs: [], outside_worktrees: [] })).toBeNull();
  expect(commitsAfter({ kind: "task_checkout_held", pickup: 1, exit: "unreadable", stage: "worktree", cause: "host", files: 1, bytes: 1, at_least: false })).toBeNull();
  const residue = { kind: "task_checkout_read_only_residue", path: "/checkout" } as const;
  expect(commitsAfter({ ...residue, observation: "committed", worker_tip: "0a46a46" })).toBeNull();
  expect(commitsAfter({ ...residue, observation: "uncommitted", paths: ["notes.txt"] })).toEqual([]);
});

it("a commit amended after the completion gate had taken it is not listed beside the commit that replaced it", { timeout: GIT_FIXTURE_TEST_TIMEOUT }, async () => {
  const { tip, commit, spawn, wrote, commitsOf, start } = await taskBranch();
  const session = spawn();
  commit("Add the parser");
  commit("Use the parser");
  wrote(start, "completion_gate");
  const refused = tip();
  commit("Use the parser everywhere", "--amend");
  wrote(refused, "completion_gate");
  expect(commitsOf(session)).toEqual(["Add the parser", "Use the parser everywhere"]);
});
