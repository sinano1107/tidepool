import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { taskLogOfCommit } from "../src/commit-task-log.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, type RefWriteReason } from "../src/events.js";
import { registerTask, type Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace } from "./harness.js";
import { conflictedResolver } from "./resolver-fixture.js";

// commit の id から、それを書いた task を引く(ADR 0551 決定10)。verb の応答は tests/read-task-log-boundary.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-30T00:00:00.000Z");
let db: Db;
afterEach(() => db?.close());

const work = (workspace: WorkspaceConfig, title: string): Task =>
  registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", workspace: workspace.name }, NOW, ...HUMAN_WEBUI);

/** setup のみ: 盤面が `task/<id>` を `old` から `now` へ書いた記録。 */
function recordWrite(workspace: WorkspaceConfig, taskId: string, old: string, now: string, reason: RefWriteReason = "completion_gate"): void {
  appendEvent(db, {
    taskId, actorId: BOARD_ACTOR_ID, origin: "board", at: NOW,
    payload: { kind: "ref_written", workspace: workspace.name, ref: `refs/heads/task/${taskId}`, old, new: now, reason },
  });
}

/** setup のみ: 今の HEAD に1つ commit して、その sha を返す。 */
function commit(workspace: WorkspaceConfig, file: string, body = `${file}\n`): string {
  commitWork(workspace.path, file, body);
  return git(workspace.path, "rev-parse", "HEAD");
}

/** 引けた task の id。引けなければ答えの種類。 */
function writer(workspace: WorkspaceConfig, sha: string): string {
  const found = taskLogOfCommit(db, workspace, sha);
  return found.kind === "written_by" ? found.task.id : found.kind;
}

it("worker の commit は、門が受けたものも解放が書いたものも、書いた task に引ける。短い id と、git blame が境の commit に付ける ^ と、大文字でも引ける", async () => {
  db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const fork = git(ws.path, "rev-parse", "HEAD");
  const [first, second] = [work(ws, "first"), work(ws, "second")];
  git(ws.path, "checkout", "-q", "-b", `task/${first.id}`);
  const released = commit(ws, "a.txt");
  const middle = commit(ws, "b.txt");
  const completed = commit(ws, "c.txt");
  recordWrite(ws, first.id, fork, released, "release");
  recordWrite(ws, first.id, released, completed);
  // 前の task の成果から切った task
  git(ws.path, "checkout", "-q", "-b", `task/${second.id}`);
  const later = commit(ws, "d.txt");
  recordWrite(ws, second.id, completed, later);

  expect([released, middle, completed, later].map((sha) => writer(ws, sha))).toEqual([first.id, first.id, first.id, second.id]);
  expect([middle.slice(0, 8), `^${middle.slice(0, 7)}`, middle.toUpperCase()].map((sha) => writer(ws, sha))).toEqual([first.id, first.id, first.id]);
});

it.each(["記録の順", "逆"])("conflict を解いた task が取り込んだ main の commit は、その task のものにならない —— merge の親が%sでも", async (order) => {
  db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const resolver = conflictedResolver(db, ws, NOW, { theirs: { "main.txt": "on main\n" } });
  const target = git(ws.path, "rev-parse", `task/${resolver.parent_id}`);
  const counterpart = git(ws.path, "rev-parse", "main");
  appendEvent(db, { taskId: resolver.id, actorId: BOARD_ACTOR_ID, origin: "board", at: NOW, payload: { kind: "task_checkout_opened", path: "/checkout", resolver_values: { target, counterpart } } });
  const [ours, theirs] = order === "逆" ? [counterpart, target] : [target, counterpart];
  git(ws.path, "checkout", "-q", "-b", `task/${resolver.id}`, ours);
  git(ws.path, "merge", "-q", "-s", "ours", "--no-edit", theirs);
  const merge = git(ws.path, "rev-parse", "HEAD");
  recordWrite(ws, resolver.id, target, merge);

  expect(writer(ws, merge)).toBe(resolver.id);
  const main = git(ws.path, "rev-list", "main").split("\n");
  expect(main.map((sha) => writer(ws, sha))).toEqual(main.map(() => "not_a_task_commit"));
});

it("人間の commit・人間の作業台から取り込んだ commit・盤面が運んだ merge・知らない id・別の workspace の commit は、この盤面の task の commit ではない", async () => {
  db = openDb(":memory:");
  const [ws, other] = [await makeWorkspace("reef"), await makeWorkspace("atoll")];
  const task = work(ws, "chart the reef");
  const human = commit(ws, "human.txt");
  git(ws.path, "checkout", "-q", "-b", `task/${task.id}`);
  const own = commit(ws, "own.txt");
  const takenIn = commit(ws, "taken-in.txt");
  const carried = commit(ws, "carried.txt");
  recordWrite(ws, task.id, human, own);
  recordWrite(ws, task.id, own, takenIn, "take_in");
  recordWrite(ws, task.id, takenIn, carried, "merge_back");
  const elsewhere = work(other, "chart the atoll");
  const fork = git(other.path, "rev-parse", "HEAD");
  const foreign = commit(other, "atoll.txt");
  recordWrite(other, elsewhere.id, fork, foreign);

  expect([writer(ws, own), writer(other, foreign)]).toEqual([task.id, elsewhere.id]);
  expect([human, takenIn, carried, "0123456789", foreign].map((sha) => writer(ws, sha))).toEqual(Array(5).fill("not_a_task_commit"));
});

it("書き直されて git が消した commit が記録にあっても、残った commit は引け、分岐元より前の commit は task のものにならない", async () => {
  db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const [rewriter, other] = [work(ws, "rewrites its commit"), work(ws, "leaves nothing")];
  const fork = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "checkout", "-q", "-b", "task");
  const dropped = commit(ws, "a.txt");
  recordWrite(ws, rewriter.id, fork, dropped, "release");
  recordWrite(ws, other.id, fork, dropped);
  git(ws.path, "reset", "-q", "--hard", fork);
  const rewritten = commit(ws, "b.txt");
  recordWrite(ws, rewriter.id, dropped, rewritten);
  git(ws.path, "reflog", "expire", "--expire=now", "--all");
  git(ws.path, "gc", "-q", "--prune=now");
  expect(() => git(ws.path, "cat-file", "-e", dropped)).toThrow();

  expect([rewritten, dropped, fork].map((sha) => writer(ws, sha))).toEqual([rewriter.id, "not_a_task_commit", "not_a_task_commit"]);
});

it("記録した commit がどれも読めない repo では、task の commit ではないと答えずに投げる", async () => {
  db = openDb(":memory:");
  const [ws, replaced] = [await makeWorkspace("reef"), await makeWorkspace("reef")];
  const task = work(ws, "chart the reef");
  const fork = commit(ws, "a.txt");
  const own = commit(ws, "b.txt");
  recordWrite(ws, task.id, fork, own);

  expect(() => writer(replaced, own)).toThrow("none of the commits");
  expect(() => writer({ ...ws, path: `${ws.path}/gone` }, own)).toThrow();
});

it("数百の task がある盤面でも、1回の引きは1秒かからない", async () => {
  db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const fork = git(ws.path, "rev-parse", "HEAD");
  const tree = git(ws.path, "rev-parse", "HEAD^{tree}");
  // 1つの task が commit を2つずつ、前の task の上に積む
  const tasks = 400;
  const stream = Array.from({ length: tasks * 2 }, (_, i) => `commit refs/heads/work\nmark :${i + 1}\ncommitter test <test@example.com> ${1_700_000_000 + i} +0000\ndata 1\nx\n${i === 0 ? `from ${fork}\n` : ""}M 040000 ${tree} \n\n`).join("");
  execFileSync("git", ["fast-import", "--quiet"], { cwd: ws.path, input: stream });
  const shas = git(ws.path, "rev-list", "--reverse", `${fork}..work`).split("\n");
  const ids: string[] = [];
  db.transaction(() => {
    for (let i = 0; i < tasks; i++) {
      const task = work(ws, `task ${i}`);
      ids.push(task.id);
      recordWrite(ws, task.id, i === 0 ? fork : shas[i * 2 - 1]!, shas[i * 2]!, "release");
      recordWrite(ws, task.id, shas[i * 2]!, shas[i * 2 + 1]!);
    }
  })();

  for (const [sha, expected] of [[shas[0]!, ids[0]!], [shas.at(-1)!, ids.at(-1)!], [fork, "not_a_task_commit"]] as const) {
    const started = performance.now();
    expect(writer(ws, sha)).toBe(expected);
    expect(performance.now() - started).toBeLessThan(1_000);
  }
});
