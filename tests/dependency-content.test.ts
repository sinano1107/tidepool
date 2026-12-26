import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { submitAnswer } from "../src/human-verbs.js";
import { type MetDependency, waitsThrough } from "../src/issue-dependencies.js";
import { raiseRootResolver } from "../src/landing.js";
import { cancelTaskDirectly, type DependencyOwner, getTask, listBoard, listChildren, registerTask, resolverMarkOf, type Task } from "../src/tasks.js";
import { workbenchPath } from "../src/workbench.js";
import { arrivedAtForkSource, boardRefWriter, requireDependencyContent, type WorkspaceConfig } from "../src/workspace.js";
import { FakeClock, unusedLanding } from "./fakes.js";
import { commitWork, completeOnTaskBranch, deliverMergeBacksNow, failRefWrite, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, leaveBaseline, makeIssueWorkspace, SETUP_REF_WRITE, seedTaskBranch, settleReviews } from "./harness.js";
import { completeResolver } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0528 決定3: 済んだ依存の成果を、どのブランチへ、いつ運ぶか。pickup の門がこの答えで head を外すことは dependency-pickup.test.ts が言う(ADR 0107 決定3)。
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const CUT = new Date("2026-12-26T00:00:10.500Z");
const AFTER_CUT = "2026-12-26T00:00:20Z";
const NOW = new Date("2026-12-26T01:00:00Z");
const PROTECTED = "refs/remotes/origin/main";

let db: Db;
let ws: WorkspaceConfig;
let issue_repo: string;
let base: string;
beforeEach(async () => {
  db = openDb(":memory:");
  onTestFinished(() => void db.close());
  ({ workspace: ws, issue_repo } = await makeIssueWorkspace("dependency"));
  base = realpathSync(await tempDir("tidepool-workbenches-"));
});

const add = (parent?: Task, github_issue_number?: number) =>
  registerTask(
    db,
    {
      type: "work",
      ...(github_issue_number === undefined ? { title: "work", purpose: "p", completion_criteria: "c" } : { github_issue_number, issue_repo, workspace: ws.name }),
      ...(parent ? { parent_id: parent.id, decompose_reason: "split" } : { workspace: ws.name }),
    },
    CUT,
    ...HUMAN_WEBUI,
  );
const tipOf = (ref: string | Task) => git(ws.path, "rev-parse", typeof ref === "string" ? ref : `task/${ref.id}`);
/** `CUT` に、親のブランチか保護ブランチから切ったタスクブランチを持つ task。 */
function cut(task: Task): Task {
  seedTaskBranch(db, ws, task.id, task.parent_id ? `task/${task.parent_id}` : "main");
  appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at: CUT, payload: { kind: "task_branch_created", sha: tipOf(task), workspace: ws.name } });
  return getTask(db, task.id)!;
}
/** `from` の上に commit を1つ作り、その sha を返す。名前の場所の HEAD は `main` に戻す。 */
function commitFrom(from: string, file: string, body: string): string {
  git(ws.path, "checkout", "--quiet", "--detach", from);
  commitWork(ws.path, file, body);
  const tip = tipOf("HEAD");
  git(ws.path, "checkout", "--quiet", "main");
  return tip;
}
/** 保護ブランチの原本へ commit を1つ着地させる。名前の場所の写しは動かない。 */
function land(file: string, body = "landed\n"): string {
  const old = git(ws.repo!, "rev-parse", "main");
  git(ws.path, "fetch", "--quiet", "--no-tags", "--refmap=", ws.repo!, "main");
  const tip = commitFrom(old, file, body);
  git(ws.path, "push", "--quiet", ws.repo!, `${tip}:main`);
  return tip;
}
/** 盤面の記録を保ったまま、`task` のブランチに commit を1つ載せる。 */
function commitOn(task: Task, file: string, body: string): string {
  const [ref, old] = [`refs/heads/task/${task.id}`, tipOf(task)];
  const tip = commitFrom(old, file, body);
  boardRefWriter(db, ws, SETUP_REF_WRITE)(ref, tip, () => git(ws.path, "update-ref", ref, tip, old));
  return tip;
}
const closed = (closedAt: string, number = 1): MetDependency => ({ on: { kind: "issue", repo: issue_repo, number, closedAt } });
const pickup = (head: Task, ...met: MetDependency[]) => requireDependencyContent(db, ws, getTask(db, head.id)!, met, undefined, () => NOW);
const converge = () => deliverMergeBacksNow(db, ws, NOW, base);
const holds = (task: Task, sha: string) => git(ws.path, "merge-base", tipOf(task), sha) === sha;

it.each([
  ["切った秒より前に閉じた依存は、後に進んだ保護ブランチを運ばない", "2026-12-26T00:00:09Z", "clear"],
  ["切ったのと同じ秒に閉じた依存は、切った後に閉じたと読んで運ぶ", "2026-12-26T00:00:10Z", "recorded"],
])("%s", async (_, closedAt, answer) => {
  const owner = cut(add());
  const landed = land("dependency.txt");

  expect(await pickup(owner, closed(closedAt))).toBe(answer);
  converge();

  expect(holds(owner, landed)).toBe(answer === "recorded");
});

it("運ぶものが無かった依存も、運んだ依存も、次の pickup は後の無関係な着地を運ばない", async () => {
  const [empty, carried] = [cut(add()), cut(add())];
  expect(await pickup(empty, closed(AFTER_CUT))).toBe("clear");
  const required = land("dependency.txt");
  expect(await pickup(carried, closed(AFTER_CUT))).toBe("recorded");
  converge();
  const before = [tipOf(empty), tipOf(carried)];
  expect(before[1]).toBe(required);
  land("unrelated.txt");

  expect(await pickup(empty, closed(AFTER_CUT))).toBe("clear");
  expect(await pickup(carried, closed(AFTER_CUT))).toBe("clear");
  converge();

  expect([tipOf(empty), tipOf(carried)]).toEqual(before);
});

it("後から拾う兄弟は、親が同じ依存で受けた commit を受け、親も先の兄弟も動かさない", async () => {
  const parent = cut(add());
  const [first, second] = [cut(add(parent)), cut(add(parent))];
  await leaveBaseline(db, ws);
  const required = land("dependency.txt");
  await pickup(first, closed(AFTER_CUT));
  converge();
  land("unrelated.txt");

  expect(await pickup(second, closed(AFTER_CUT))).toBe("recorded");
  converge();

  expect([parent, first, second].map(tipOf)).toEqual([required, required, required]);
});

it("同じ task の別の依存が後で閉じれば、その時の保護ブランチを運ぶ", async () => {
  const owner = cut(add());
  land("first.txt");
  await pickup(owner, closed(AFTER_CUT));
  converge();
  const second = land("second.txt");

  expect(await pickup(owner, closed(AFTER_CUT), closed("2026-12-26T00:30:00Z", 2))).toBe("recorded");
  converge();

  expect(tipOf(owner)).toBe(second);
});

/** issue 49 を待っていた `waiting` の pickup が、その issue が閉じた後に受ける済んだ依存。 */
function metBy(waiting: Task): MetDependency[] {
  const met: MetDependency[] = [];
  const owner: DependencyOwner = { ...getTask(db, waiting.id)!, issue_repo, github_issue_number: 50 };
  const arrived = (_: DependencyOwner, holder: Task) => arrivedAtForkSource(db, ws, ws.name, getTask(db, waiting.id)!, holder, () => NOW);
  expect(waitsThrough(db, waiting, owner, [closed(AFTER_CUT, 49).on], arrived, (one) => met.push(one))).toEqual([]);
  return met;
}

it("完了した兄弟の成果が親に届く前にその issue が閉じても、届いて運ばれるまで再開させない", async () => {
  const parent = cut(add());
  const [finished, waiting] = [cut(add(parent, 49)), cut(add(parent, 50))];
  const unstarted = add(parent, 51);
  await leaveBaseline(db, ws);
  const result = commitOn(finished, "result.txt", "result\n");
  completeOnTaskBranch(db, finished, "deckhand", NOW);
  const before = tipOf(waiting);

  expect(await pickup(waiting, ...metBy(waiting))).toBe("pending");
  expect(await pickup(unstarted, ...metBy(unstarted))).toBe("pending");
  expect(tipOf(waiting)).toBe(before);

  converge();
  expect(await pickup(waiting, ...metBy(waiting))).toBe("recorded");
  converge();
  expect(holds(waiting, result)).toBe(true);
  expect(await pickup(waiting, ...metBy(waiting))).toBe("clear");
  expect(await pickup(unstarted, ...metBy(unstarted))).toBe("clear");
});

it.each<[string, (parent: Task) => Task, (finished: Task) => void]>([
  ["別の枝へ帰る", (parent) => cut(add(cut(add(parent)), 49)), () => {}],
  ["ブランチが失われた", (parent) => cut(add(parent, 49)), (finished) =>
    appendEvent(db, { taskId: finished.id, actorId: BOARD_ACTOR_ID, origin: "board", at: NOW, payload: { kind: "task_branch_lost", sha: tipOf(finished) } })],
])("%s完了した task の成果は、issue が閉じていれば待たない", async (_, start, afterwards) => {
  const parent = cut(add());
  const finished = start(parent);
  const waiting = cut(add(parent, 50));
  await leaveBaseline(db, ws);
  commitOn(finished, "result.txt", "result\n");
  completeOnTaskBranch(db, finished, "deckhand", NOW);
  afterwards(finished);

  expect(await pickup(waiting, ...metBy(waiting))).toBe("clear");
});

/** `owner` が、conflict.txt を `body` に変える着地を済んだ依存として受け、その配達が conflict する。返り値は着地した commit。 */
async function requireConflict(owner: Task, body: string, closedAt: string): Promise<string> {
  const sha = land("conflict.txt", body);
  expect(await pickup(owner, closed(closedAt))).toBe("recorded");
  converge();
  return sha;
}
const openChild = (owner: Task): Task => {
  const open = listChildren(db, owner.id).filter(({ status }) => status === "todo");
  expect(open).toHaveLength(1);
  return getTask(db, open[0]!.id)!;
};

it("解けて届いた依存の conflict は、次の依存の conflict にも、根の着地の conflict にも、解き手の上限として数えない", async () => {
  const owner = cut(add());
  await leaveBaseline(db, ws);
  commitOn(owner, "conflict.txt", "mine\n");
  for (const minute of ["10", "20", "30"]) {
    const sha = await requireConflict(owner, `protected ${minute}\n`, `2026-12-26T00:${minute}:00Z`);
    const resolver = openChild(owner);
    expect(resolverMarkOf(db, resolver.id)).toEqual({ target: `task/${owner.id}`, counterpart: PROTECTED });
    await completeResolver(db, new FakeClock(), ws, resolver, (checkout) => writeFileSync(join(checkout, "conflict.txt"), `resolved ${minute}\n`));
    expect(holds(owner, sha)).toBe(true);
    settleReviews(db, NOW);
  }

  completeOnTaskBranch(db, owner, "deckhand", NOW);
  const landingConflict = () => raiseRootResolver(db, getTask(db, owner.id)!, ws, [{ path: "conflict.txt", gitlink: false }], NOW);
  expect([landingConflict(), landingConflict(), landingConflict()]).toEqual(["resolver raised", "resolver raised", "workbench"]);
});

const answer = (question: Task, choice: string) =>
  submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, workspace: ws, workspacesDir: base }, getTask(db, question.id)!, [choice], undefined, () => NOW, "webui");
const SAYS_DISCARD = /discard|abandon|-s ours/;

it("依存を運ぶ組の作業台は捨てる手を言わず、保護ブランチを merge した tip への `take in` が依存を届ける", async () => {
  const owner = cut(add());
  await leaveBaseline(db, ws);
  commitOn(owner, "conflict.txt", "mine\n");
  const sha = await requireConflict(owner, "protected\n", AFTER_CUT);
  cancelTaskDirectly(db, openChild(owner), null, NOW, {}, "webui");
  converge();
  const question = openChild(owner);
  expect(question).toMatchObject({ question_merge_back_target: `task/${owner.id}`, question_merge_back_carried: "origin/main" });
  expect(question.purpose).not.toMatch(SAYS_DISCARD);
  const refusal = await answer(question, "take in").catch((err: Error) => err.message);
  expect(refusal).toContain("does not merge cleanly");
  expect(refusal).not.toMatch(SAYS_DISCARD);

  const workbench = realpathSync(workbenchPath(base, { task: owner.id }, "origin/main"));
  expect(() => git(workbench, "merge", "board/origin/main")).toThrow();
  writeFileSync(join(workbench, "conflict.txt"), "mine\nprotected\n");
  git(workbench, "add", "conflict.txt");
  git(workbench, "commit", "--quiet", "--no-edit");
  await answer(question, "take in");

  expect(holds(owner, sha)).toBe(true);
  expect(git(ws.path, "show", `task/${owner.id}:conflict.txt`)).toBe("mine\nprotected");
  expect(getTask(db, question.id)!.status).toBe("done");
});

it.each(["保護ブランチ", "親のブランチ"])("%sから依存を運ぶ配達を止めた question は `retry` だけを受け、答えるとその依存が届く", async (side) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());
  const parent = cut(add());
  const owner = side === "保護ブランチ" ? parent : cut(add(parent));
  await leaveBaseline(db, ws);
  const sha = land("dependency.txt");
  await pickup(owner, closed(AFTER_CUT));
  const restore = failRefWrite(db, `refs/heads/task/${owner.id}`);
  converge();
  restore();
  const question = listBoard(db).find((task) => task.status === "todo" && task.question_merge_back_failure_target === `task/${owner.id}`)!;

  expect(question.question_items).toMatchObject([{ options: ["retry"], recommendation: "retry" }]);
  expect(question.purpose).not.toMatch(SAYS_DISCARD);
  await answer(getTask(db, question.id)!, "retry");
  converge();

  expect(tipOf(owner)).toBe(sha);
});
