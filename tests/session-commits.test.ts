import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { NO_DECLARATIONS } from "../src/declarations.js";
import { appendEvent, listEvents, type RefWriteReason } from "../src/events.js";
import { sessionCommits } from "../src/session-commits.js";
import { AS_AGENT, GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace, markPickedUp, WORKER_SPAWNED, writerTask } from "./harness.js";

const AT = new Date("2026-12-31T00:00:00.000Z");

it("the subjects a session's work put on its task branch come oldest first, without what a merge of main brought in or another session wrote", { timeout: GIT_FIXTURE_TEST_TIMEOUT }, async () => {
  const db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const taskId = writerTask(db);
  const declarations = (name: string) => (name === ws.name ? ws : undefined);
  const tip = () => git(ws.path, "rev-parse", "HEAD");
  const commit = (subject: string) => git(ws.path, ...AS_AGENT, "commit", "--allow-empty", "-m", subject);
  const spawn = () => {
    markPickedUp(db, taskId, AT);
    return appendEvent(db, { taskId, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: AT });
  };
  const wrote = (old: string, reason: RefWriteReason) =>
    appendEvent(db, { taskId, actorId: "tidepool", origin: "board", payload: { kind: "ref_written", workspace: ws.name, ref: `refs/heads/task/${taskId}`, old, new: tip(), reason }, at: AT });
  const commitsOf = (spawned: number, known = declarations) => {
    const events = listEvents(db, taskId);
    return sessionCommits(known, events, events.find((e) => e.id === spawned)!);
  };

  const base = git(ws.path, "symbolic-ref", "--short", "HEAD");
  const start = tip();
  git(ws.path, "checkout", "-b", `task/${taskId}`);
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
  appendEvent(db, { taskId, actorId: "tidepool", origin: "board", payload: { kind: "task_checkout_released", path: "/checkout" }, at: AT });
  expect(commitsOf(third)).toEqual([]);
});
