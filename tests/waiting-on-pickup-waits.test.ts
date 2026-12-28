import { expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { readQueue, readTask } from "../src/human-reads.js";
import { IssueContentCache } from "../src/issue-view.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { cancelTaskDirectly, declarePremiseBreach, getTask, listBoard, pickupTask, recordPrOpened, registerResolver, registerTask, type Task } from "../src/tasks.js";
import { requireDependencyContent, UnknownWorkspaceError, type WorkspaceConfig } from "../src/workspace.js";
import { FakeClock, FakeGitHubClient } from "./fakes.js";
import { checkoutTaskBranch, commitWork, completeOnTaskBranch, decomposeTaskViaWorker, deliverMergeBacksNow, failRefWrite, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, leaveBaseline, makeIssueWorkspace, makeLandingWorkspace, quarantineQuestion, seedTaskBranch, shimGit } from "./harness.js";
import { finish, landingWork, openBoard } from "./landing-fixture.js";

// pickup の中だけで判じていた待ちを、行と詳細が言う(ADR 0543 決定6・7)。path の重なりの細かな条件は resolver-pickup-overlap.test.ts が言う(ADR 0107 決定3)。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type Deps = Parameters<typeof readQueue>[0];
const depsOf = (db: Db, clock: FakeClock, workspace: WorkspaceConfig, github = new FakeGitHubClient()): Deps => ({
  db,
  clock,
  workspace,
  github,
  issueContent: new IssueContentCache(db),
  queueFailuresJson: () => ({}),
  reclaim: { pendingReclaim: () => undefined },
  taskExecutionCandidates: implicitTaskExecutionCandidates(db),
});
const shown = ({ status, waiting_on }: { status: string; waiting_on?: unknown }) => ({ status, waiting_on });
const queued = async (deps: Deps, { id }: { id: string }) => shown((await readQueue(deps, {})).tasks.find((row) => row.id === id)!);
const detail = async (deps: Deps, { id }: { id: string }) => shown(await readTask(deps, getTask(deps.db, id)!, {}));

/** 完了した根と、保護ブランチとの conflict を受けるその解き手を並べる盤面。 */
async function resolverBoard(name: string) {
  const { workspace } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const root = (file: string): Task => {
    const work = landingWork(db, clock);
    checkoutTaskBranch(db, workspace, work.id);
    commitWork(workspace.path, file, `${work.id}\n`);
    git(workspace.path, "checkout", "main");
    return finish(db, clock, work);
  };
  const queueForMerge = (r: Task, prNumber: number) =>
    recordPrOpened(db, r, prNumber, git(workspace.path, "rev-parse", `task/${r.id}`), clock.now(), { merge: "auto_if_ci_green" }, undefined);
  const resolverOf = (r: Task): Task =>
    registerResolver(db, r, { mark: { target: `task/${r.id}`, counterpart: "refs/remotes/origin/main" }, conflicted: ["shared.txt"], prNumber: null }, clock.now())!;
  return { db, clock, workspace, root, queueForMerge, resolverOf, deps: depsOf(db, clock, workspace) };
}

it("解き手は、path が重なり先に着地する根の全部と、path が重なる先の解き手を、キューでも詳細でも言う。先の解き手は、待つ根だけを言う", async () => {
  const b = await resolverBoard("waits-overlap");
  const [first, second] = [b.resolverOf(b.root("shared.txt")), b.resolverOf(b.root("shared.txt"))];
  const [one, two] = [b.root("shared.txt"), b.root("shared.txt")];
  b.queueForMerge(one, 2);
  b.queueForMerge(two, 3);
  b.queueForMerge(b.root("other.txt"), 4);

  const landing = [one, two].map((r, i) => ({ kind: "root", reason: "overlap_landing", task_id: r.id, pr_number: i + 2 }));
  const both = [...landing, { kind: "root", reason: "overlap_resolver", task_id: first.id }];
  expect(await queued(b.deps, first)).toEqual({ status: "skipped", waiting_on: landing });
  expect(await queued(b.deps, second)).toEqual({ status: "skipped", waiting_on: both });
  expect(await detail(b.deps, second)).toEqual({ status: "todo", waiting_on: both });
});

let db: Db;
let clock: FakeClock;
let github: FakeGitHubClient;
let ws: WorkspaceConfig;
let issue_repo: string;
let deps: Deps;
/** issue を読める workspace `reef` の盤面。 */
async function reefBoard() {
  db = openDb(":memory:");
  onTestFinished(() => void db.close());
  clock = new FakeClock();
  github = new FakeGitHubClient();
  ({ workspace: ws, issue_repo } = await makeIssueWorkspace("reef"));
  deps = depsOf(db, clock, ws, github);
}
const TEXT = { purpose: "p", completion_criteria: "c" };
const work = (title: string, parent?: Task) =>
  registerTask(db, { type: "work", title, ...TEXT, ...(parent ? { parent_id: parent.id, decompose_reason: "split" } : { workspace: "reef" }) }, clock.now(), ...HUMAN_WEBUI);
const issueWork = (github_issue_number: number, parent?: Task) =>
  registerTask(db, { type: "work", workspace: "reef", github_issue_number, issue_repo, ...(parent && { parent_id: parent.id, decompose_reason: "split" }) }, clock.now(), ...HUMAN_WEBUI);
/** 親のブランチか main から切ったタスクブランチを持つ task。 */
function cut(task: Task): Task {
  seedTaskBranch(db, ws, task.id, task.parent_id ? `task/${task.parent_id}` : "main");
  return getTask(db, task.id)!;
}
/** 自分のブランチに commit を1つ載せて完了した task。成果はまだ帰り先に届いていない。 */
function done(task: Task): Task {
  cut(task);
  git(ws.path, "checkout", "--quiet", `task/${task.id}`);
  commitWork(ws.path, `${task.id}.txt`, "work\n");
  git(ws.path, "checkout", "--quiet", "main");
  return completeOnTaskBranch(db, getTask(db, task.id)!, "deckhand", clock.now());
}
const deliver = () => deliverMergeBacksNow(db, ws, clock.now());
const below = (task: Task, question_id: string | null = null) => ({ kind: "undelivered", reason: "below", task_id: task.id, question_id });
const fromDependency = (task: Task | null, question_id: string | null = null) => ({ kind: "undelivered", reason: "dependency", task_id: task?.id ?? null, question_id });
const NOTHING = { status: "todo", waiting_on: undefined };

it("下の task の成果が届いていない行は、走っている worker と走れる行の後ろでも、届いていない成果の全部を言い、届けば何も待たない", async () => {
  await reefBoard();
  pickupTask(db, work("running"), "deckhand", clock.now());
  work("runnable");
  const parent = cut(work("parent"));
  const [first, second] = [work("first", parent), work("second", parent)];
  // 子は親のブランチから切るので、2つとも切ってから完了させる
  const finished = [first, second].map(done);
  await leaveBaseline(db, ws);

  const { status, waiting_on } = await queued(deps, parent);
  expect(status).toBe("skipped");
  expect(waiting_on).toHaveLength(2);
  expect(waiting_on).toEqual(expect.arrayContaining(finished.map((task) => below(task))));
  expect(await detail(deps, parent)).toEqual({ status: "todo", waiting_on });

  deliver();
  expect(await queued(deps, parent)).toEqual(NOTHING);
});

it("配達を止めた question のある成果は、その question を言い、待てば届く成果より先に並ぶ", async () => {
  await reefBoard();
  const parent = cut(work("parent"));
  const waiting = cut(issueWork(50, parent));
  const under = work("under", waiting);
  const sibling = done(issueWork(49, parent));
  await leaveBaseline(db, ws);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const restore = failRefWrite(db, `refs/heads/task/${parent.id}`);
  deliver();
  restore();
  const question = listBoard(db).find((row) => row.question_merge_back_failure_target === `task/${parent.id}`)!;
  done(under);
  github.scriptWaitingOn(50, [{ kind: "issue", repo: issue_repo, number: 49, closedAt: "2026-12-26T00:00:00Z" }]);

  expect(await queued(deps, waiting)).toEqual({ status: "skipped", waiting_on: [fromDependency(sibling, question.id), below(getTask(db, under.id)!)] });
});

// ADR 0492 決定9 の question は親を持たず、下の行を held にしない
it.each(["親", "親の親"])("%sのブランチへの配達が止まり、そこから運ぶ依存の成果が来ない行は、その question を言い、待てば届く成果より先に並べる。運び元に届いていれば言わない", async (stoppedAt) => {
  await reefBoard();
  const top = cut(issueWork(48));
  const parent = stoppedAt === "親" ? top : cut(work("parent", top));
  const waiting = cut(work("waiting", parent));
  const under = work("under", waiting);
  await leaveBaseline(db, ws);
  git(ws.path, "checkout", "--quiet", "--detach", "main");
  commitWork(ws.path, "landed.txt", "landed\n");
  git(ws.path, "push", "--quiet", ws.repo!, "HEAD:main");
  git(ws.path, "checkout", "--quiet", "main");
  const on = { kind: "issue" as const, repo: issue_repo, number: 1, closedAt: "2026-12-26T00:00:00Z" };
  expect(await requireDependencyContent(db, ws, waiting, [{ on }], undefined, () => clock.now())).toBe("recorded");
  vi.spyOn(console, "error").mockImplementation(() => {});
  const restore = failRefWrite(db, `refs/heads/task/${top.id}`);
  deliver();
  restore();
  const question = listBoard(db).find((row) => row.question_merge_back_failure_target === `task/${top.id}`)!;
  const undelivered = below(done(under));

  expect(await queued(deps, waiting)).toEqual({ status: "skipped", waiting_on: [fromDependency(parent, question.id), undelivered] });

  git(ws.path, "checkout", "--quiet", `task/${parent.id}`);
  git(ws.path, "merge", "--quiet", "--no-ff", "--no-edit", "refs/remotes/origin/main");
  git(ws.path, "checkout", "--quiet", "main");
  expect(await queued(deps, waiting)).toEqual({ status: "skipped", waiting_on: [undelivered, fromDependency(parent)] });
});

it("早期統合復帰の親は blocked のまま届いていない成果を言い、ただ子を待つ親は言わない", async () => {
  await reefBoard();
  const parent = cut(work("parent"));
  const [finished, declarer] = decomposeTaskViaWorker(db, parent, { reason: "split", children: ["one", "two"].map((title) => ({ title, ...TEXT })) }, "deckhand", clock.now()) as [Task, Task];
  const carried = done(finished);
  expect(await queued(deps, parent)).toEqual({ status: "blocked", waiting_on: undefined });

  declarePremiseBreach(db, pickupTask(db, declarer, "deckhand", clock.now())!, "the split was wrong", "deckhand", clock.now(), "worker");

  expect(await queued(deps, parent)).toEqual({ status: "blocked", waiting_on: [below(carried)] });
  expect(await detail(deps, parent)).toEqual({ status: "blocked", waiting_on: [below(carried)] });
});

it("解けた依存の成果は、運ばれる途中なら運ばれる側の task を言う", async () => {
  await reefBoard();
  const parent = cut(work("parent"));
  const finished = done(issueWork(49, parent));
  const [started, fresh] = [cut(issueWork(50, parent)), issueWork(51, parent)];
  await leaveBaseline(db, ws);
  for (const number of [50, 51]) github.scriptWaitingOn(number, [{ kind: "issue", repo: issue_repo, number: 49, closedAt: "2026-12-26T00:00:00Z" }]);

  for (const row of [started, fresh]) expect(await queued(deps, row)).toEqual({ status: "skipped", waiting_on: [fromDependency(finished)] });

  deliver();
  // 切り出し元に届いた: まだ切っていない子は走れ、切った子は、含むべき commit を pickup が記録するまで理由を持たない(ADR 0543 決定7)
  for (const row of [started, fresh]) expect(await queued(deps, row)).toEqual(NOTHING);
  expect(await requireDependencyContent(db, ws, started, [{ on: { kind: "issue", repo: issue_repo, number: 49 }, holder: finished }], undefined, () => clock.now())).toBe("recorded");
  expect(await queued(deps, started)).toEqual({ status: "skipped", waiting_on: [fromDependency(parent)] });
  deliver();
  expect(await queued(deps, started)).toEqual(NOTHING);
});

it("保護ブランチから運ぶ依存の成果は、運ばれる側の task を持たない。まだ切っていない子は、切り出し元に届くまで同じ理由を言う", async () => {
  await reefBoard();
  const parent = cut(issueWork(48));
  const fresh = work("fresh", parent);
  await leaveBaseline(db, ws);
  git(ws.path, "checkout", "--quiet", "--detach", "main");
  commitWork(ws.path, "landed.txt", "landed\n");
  git(ws.path, "push", "--quiet", ws.repo!, "HEAD:main");
  git(ws.path, "checkout", "--quiet", "main");
  // 切った後に閉じた
  const on = { kind: "issue" as const, repo: issue_repo, number: 1, closedAt: "2026-12-26T00:00:00Z" };
  github.scriptWaitingOn(48, [on]);
  expect(await queued(deps, fresh)).toEqual(NOTHING);

  expect(await requireDependencyContent(db, ws, fresh, [{ on }], undefined, () => clock.now())).toBe("recorded");
  expect(await queued(deps, fresh)).toEqual({ status: "skipped", waiting_on: [fromDependency(null)] });

  deliver();
  expect(await queued(deps, fresh)).toEqual(NOTHING);
});

it("導く読みが失敗したら、その理由だけが載らずログに残り、ほかの理由とほかの行は返る", async () => {
  await reefBoard();
  const parent = cut(issueWork(48));
  done(work("part", parent));
  const other = work("other");
  github.scriptWaitingOn(48, [{ kind: "issue", repo: "acme/other", number: 1 }]);
  await shimGit({ fails: ["--is-ancestor", "fatal: the object store cannot be read"] });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  expect(await queued(deps, parent)).toMatchObject({ status: "skipped", waiting_on: [{ kind: "issue", number: 1 }] });
  expect(await queued(deps, other)).toEqual(NOTHING);
  expect(logged).toHaveBeenCalledWith(expect.stringContaining(parent.id), expect.objectContaining({ message: expect.stringContaining("the object store cannot be read") }));
  expect(quarantineQuestion(db, "workspace", "reef")).toBeUndefined();
});

it("registry に無い workspace 名の行は、理由を持たないだけで、Quarantine は立たない", async () => {
  await reefBoard();
  const parent = cut(work("parent"));
  done(work("part", parent));
  deps = { ...deps, resolveWorkspace: (name) => { throw new UnknownWorkspaceError(name!); } };

  expect(await queued(deps, parent)).toEqual(NOTHING);
  expect(await detail(deps, parent)).toEqual(NOTHING);
  expect(quarantineQuestion(db, "workspace", "reef")).toBeUndefined();
});

it("表示の読みは盤面に書かない —— 受け手の立った成果が届いたと初めて分かる読みも、宣言の repo が手で書き換えられた workspace の読みも", async () => {
  await reefBoard();
  const received = cut(work("received"));
  const part = done(work("part", received));
  const resolver = registerResolver(db, received, { mark: { target: `task/${received.id}`, counterpart: `refs/heads/task/${part.id}` }, conflicted: ["x"], prNumber: null }, clock.now())!;
  cancelTaskDirectly(db, resolver, null, clock.now(), {}, "webui");
  git(ws.path, "checkout", "--quiet", `task/${received.id}`);
  git(ws.path, "merge", "--quiet", "--no-ff", "--no-edit", `task/${part.id}`);
  git(ws.path, "checkout", "--quiet", "main");
  // 決着した根の下の行だけが、系譜を保護ブランチと比べる
  const root = done(work("root"));
  const repair = cut(registerTask(db, { type: "work", title: "repair", ...TEXT, parent_id: root.id }, clock.now(), ...HUMAN_WEBUI));
  const carried = done(work("fix", repair));
  await leaveBaseline(db, ws);
  const logged = vi.spyOn(console, "error");

  db.pragma("query_only = ON");
  expect(await queued(deps, received)).toEqual(NOTHING);
  deps = { ...deps, workspace: { ...ws, repo: "https://github.com/acme/moved.git" } };
  expect(await queued(deps, repair)).toEqual({ status: "skipped", waiting_on: [below(carried)] });
  expect(logged).not.toHaveBeenCalled();
});
