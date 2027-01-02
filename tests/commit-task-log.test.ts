import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { taskLogOfCommit } from "../src/commit-task-log.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, listEvents, type RefWriteReason } from "../src/events.js";
import { boardVerbsOf } from "../src/task-verbs.js";
import { completeReportedTask, recordTaskLog, registerTask, reportCompletion, type Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { boardReaders } from "./board-term-check.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeRemoteBackedWorkspace, makeWorkspace } from "./harness.js";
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

/** setup のみ: 盤面が ref を書いてから記録の前に落ちた書き込みの、書いた手を知らない記録(ADR 0478 決定4)。 */
function recordUnknownWrite(workspace: WorkspaceConfig, taskId: string, old: string, now: string): void {
  appendEvent(db, {
    taskId: null, actorId: BOARD_ACTOR_ID, origin: "board", at: NOW,
    payload: { kind: "ref_written_without_task", workspace: workspace.name, ref: `refs/heads/task/${taskId}`, old, new: now, reason: "unknown" },
  });
}

/** setup のみ: 今の HEAD に1つ commit して、その sha を返す。 */
function commit(workspace: WorkspaceConfig, file: string, body = `${file}\n`): string {
  commitWork(workspace.path, file, body);
  return git(workspace.path, "rev-parse", "HEAD");
}

/** setup のみ: どの ref からも届かない `sha` を、git に消させる。 */
function prune(workspace: WorkspaceConfig, sha: string): void {
  git(workspace.path, "update-ref", "-d", "ORIG_HEAD");
  git(workspace.path, "reflog", "expire", "--expire=now", "--all");
  git(workspace.path, "gc", "-q", "--prune=now");
  expect(() => git(workspace.path, "cat-file", "-e", sha)).toThrow();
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

it("引いた作業記録の、指摘への答えには、元の指摘の文が添う(ADR 0557 決定3)", async () => {
  db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const fork = git(ws.path, "rev-parse", "HEAD");
  const task = work(ws, "first");
  git(ws.path, "checkout", "-q", "-b", `task/${task.id}`);
  const sha = commit(ws, "a.txt");
  recordWrite(ws, task.id, fork, sha);
  recordTaskLog(db, task, { findings: [{ finding: "the key is faded", handling: "left", reason: "legible" }] }, "deckhand", NOW, "worker");
  const answered = listEvents(db, task.id).find(({ kind }) => kind === "finding_recorded")!.id;
  recordTaskLog(db, task, { finding_answers: [{ answered, handling: "fixed", reason: "redrew it", notes: [1] }] }, "deckhand", NOW, "worker");

  const found = taskLogOfCommit(db, ws, sha);
  expect(found.kind === "written_by" && found.records.at(-1)).toEqual({ id: expect.any(Number), answered_finding: { id: answered, finding: "the key is faded" }, handling: "fixed", reason: "redrew it" });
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

type Taken = { ws: WorkspaceConfig; taskId: string; fork: string; main: string };

/** worker が `main` の commit を自分の first-parent の列に載せる手。task 自身の commit を返す。 */
const takesMainIn: Array<[string, (taken: Taken) => string[]]> = [
  ["早送りで取り込んでから積む", ({ ws, taskId, fork, main }) => {
    git(ws.path, "merge", "-q", "--ff-only", main);
    const own = commit(ws, "own.txt");
    recordWrite(ws, taskId, fork, own);
    return [own];
  }],
  ["rebase の土台にする", ({ ws, taskId, fork, main }) => {
    commit(ws, "a.txt");
    commit(ws, "b.txt");
    git(ws.path, "rebase", "-q", main);
    const own = git(ws.path, "rev-list", "-2", "HEAD").split("\n");
    recordWrite(ws, taskId, fork, own[0]!);
    return own;
  }],
  ["親を逆にして2度 merge する", ({ ws, taskId, fork, main }) => {
    const own = [commit(ws, "a.txt"), commit(ws, "b.txt")];
    for (const onto of [`${main}~1`, main]) {
      const tip = git(ws.path, "rev-parse", "HEAD");
      git(ws.path, "reset", "-q", "--hard", onto);
      git(ws.path, "merge", "-q", "--no-ff", "--no-edit", tip);
      own.push(git(ws.path, "rev-parse", "HEAD"));
    }
    recordWrite(ws, taskId, fork, own.at(-1)!);
    return own;
  }],
  ["追いつきの後に rebase の土台にし、追いつきの merge を git が消す", ({ ws, taskId, fork, main }) => {
    const released = commit(ws, "a.txt");
    recordWrite(ws, taskId, fork, released, "release");
    git(ws.path, "merge", "-q", "--no-ff", "--no-edit", main);
    const caughtUp = git(ws.path, "rev-parse", "HEAD");
    recordWrite(ws, taskId, released, caughtUp, "catch_up");
    git(ws.path, "rebase", "-q", main);
    const own = git(ws.path, "rev-parse", "HEAD");
    recordWrite(ws, taskId, caughtUp, own);
    prune(ws, caughtUp);
    return [own];
  }],
];

it.each(takesMainIn)("worker が main を%sとき、取り込んだ main の commit はその task のものにならず、自分の commit は引ける", async (_, takeIn) => {
  db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const task = work(ws, "takes main in");
  const fork = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "branch", `task/${task.id}`);
  const taken = [fork, commit(ws, "p1.txt"), commit(ws, "p2.txt")];
  git(ws.path, "checkout", "-q", `task/${task.id}`);

  const own = takeIn({ ws, taskId: task.id, fork, main: taken.at(-1)! });

  expect(own.map((sha) => writer(ws, sha))).toEqual(own.map(() => task.id));
  expect(taken.map((sha) => writer(ws, sha))).toEqual(taken.map(() => "not_a_task_commit"));
});

it("remote 正本の workspace では、手元の main でなく origin の main の commit を外す。それが読めなければ投げる", async () => {
  db = openDb(":memory:");
  const { workspace: ws, publish } = await makeRemoteBackedWorkspace("reef");
  const task = work(ws, "takes main in");
  const fork = git(ws.path, "rev-parse", "HEAD");
  publish("p1.txt", "p1\n", "p1");
  git(ws.path, "fetch", "-q", "origin");
  git(ws.path, "checkout", "-q", "-b", `task/${task.id}`, "origin/main");
  const taken = git(ws.path, "rev-parse", "HEAD");
  const own = commit(ws, "own.txt");
  recordWrite(ws, task.id, fork, own);

  expect([taken, own].map((sha) => writer(ws, sha))).toEqual(["not_a_task_commit", task.id]);
  git(ws.path, "update-ref", "-d", "refs/remotes/origin/main");
  expect(() => writer(ws, own)).toThrow("refs/remotes/origin/main");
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
  git(other.path, "checkout", "-q", "-b", `task/${elsewhere.id}`);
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
  prune(ws, dropped);

  expect([rewritten, fork].map((sha) => writer(ws, sha))).toEqual([rewriter.id, "not_a_task_commit"]);
});

it("git が消した commit は、記録した task が1つならその task に引け、2つか、書いた手を知らない記録だけなら確かめられない", async () => {
  db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const [first, second] = [work(ws, "first"), work(ws, "second")];
  const fork = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "checkout", "-q", "-b", "task");
  const [one, both, unknown] = ["a.txt", "b.txt", "c.txt"].map((file) => {
    git(ws.path, "reset", "-q", "--hard", fork);
    return commit(ws, file);
  }) as [string, string, string];
  recordWrite(ws, first.id, fork, one, "release");
  recordWrite(ws, first.id, one, both, "release");
  recordWrite(ws, second.id, fork, both, "release");
  recordUnknownWrite(ws, second.id, both, unknown);
  git(ws.path, "reset", "-q", "--hard", fork);
  recordWrite(ws, first.id, both, commit(ws, "d.txt"));
  for (const sha of [one, both, unknown]) prune(ws, sha);

  expect(taskLogOfCommit(db, ws, one.slice(0, 12))).toMatchObject({ kind: "written_by", commit: one, task: { id: first.id } });
  expect([both, unknown, "0123456789"].map((sha) => writer(ws, sha))).toEqual(["could_not_check", "could_not_check", "not_a_task_commit"]);
});

it("書いた手を知らない書き込みだけが task のブランチに足した commit は、確かめられない。task 自身の書き込みにもあれば引け、分岐元と main の commit は task のものでない", async () => {
  db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const [task, created, elsewhere] = [work(ws, "chart the reef"), work(ws, "only its branch was created"), work(ws, "on another workspace")];
  const fork = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "checkout", "-q", "-b", `task/${task.id}`);
  const [middle, unrecorded, own] = [commit(ws, "a.txt"), commit(ws, "b.txt"), commit(ws, "c.txt")];
  recordUnknownWrite(ws, task.id, fork, unrecorded);
  recordWrite(ws, task.id, unrecorded, own);
  // 作っただけのブランチは、分岐元の commit を足していない
  const human = commit(ws, "human.txt");
  recordUnknownWrite(ws, created.id, "", human);
  const foreign = commit(ws, "elsewhere.txt");
  recordUnknownWrite({ ...ws, name: "atoll" }, elsewhere.id, human, foreign);

  expect([middle, unrecorded, own, fork, human, foreign].map((sha) => writer(ws, sha))).toEqual([
    "could_not_check", "could_not_check", task.id, "not_a_task_commit", "not_a_task_commit", "not_a_task_commit",
  ]);
  recordWrite(ws, task.id, fork, unrecorded, "release");
  expect(writer(ws, middle)).toBe(task.id);
});

it("作業記録の完了は、門が止めたものには通っていないと付け、報告の後に盤面が戻した指示の file は通ったものにだけ付ける", async () => {
  db = openDb(":memory:");
  const ws = await makeWorkspace("reef");
  const task = work(ws, "chart the reef");
  const fork = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "checkout", "-q", "-b", `task/${task.id}`);
  const own = commit(ws, "own.txt");
  recordWrite(ws, task.id, fork, own);
  const reported = (conclusion: string) => {
    reportCompletion(db, task, { task_log: { completion: { conclusion, checked: [], not_done: [] } } }, "tako", NOW, "worker");
  };
  reported("first try");
  reported("second try");
  const reverted = { commit: "abc123", paths: ["CLAUDE.md"] };
  appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at: NOW, payload: { kind: "instruction_reverted", ...reverted, question_id: "q" } });
  completeReportedTask(db, task, {}, BOARD_ACTOR_ID, NOW, "board");

  const id = expect.any(Number);
  const found = taskLogOfCommit(db, ws, own);
  expect(found.kind === "written_by" && found.records).toEqual([
    { id, conclusion: "first try", checked: [], not_done: [], accepted: false },
    { id, conclusion: "second try", checked: [], not_done: [], accepted: true, instruction_files_reverted_by_board: reverted },
  ]);
});

it("read_task_log を持たないのは、Interview の受験者・root・出題の監査と、基本の面だけの routing_repair(ADR 0263 / ADR 0279 決定4)", () => {
  db = openDb(":memory:");
  const without = boardReaders(db, NOW).filter(([, task]) => !boardVerbsOf(db, task.id).has("read_task_log"));
  expect(without.map(([reader]) => reader)).toEqual(["interview root", "posed interview root", "examinee", "audit", "routing_repair"]);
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
