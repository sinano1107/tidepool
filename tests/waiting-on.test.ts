import { beforeEach, expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { IssueGoneError, type WaitingOn } from "../src/github.js";
import { readQueue, readTask, readYourTasks } from "../src/human-reads.js";
import { IssueContentCache } from "../src/issue-view.js";
import { openQuarantineQuestion, registerResourceStop } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { cancelTaskDirectly, getTask, pickupTask, placeInAnotherWorkspace, type RegisterTaskInput, registerTask, type Task } from "../src/tasks.js";
import { FakeClock, FakeGitHubClient } from "./fakes.js";
import { blockingRootTree, commitWork, completeOnTaskBranch, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, humanDecomposeTaskViaWebui, makeIssueWorkspace, recordTaskBranchCreated, seedTaskBranch } from "./harness.js";
import { mergeQuestion, recordPrOpenedOutsideConvergence } from "./landing-fixture.js";

// 待っている相手の一覧(ADR 0528 決定8 / ADR 0543 決定2)。どの行に何が載るかは人間面の読みの seam で言い、2つの口に同じ一覧が出ることは
// human-reads.test.ts の口の比較が言う(ADR 0107 決定3)。

const REPO = "acme/widget";
const blocker = (number: number, repo = REPO): WaitingOn => ({ kind: "issue", repo, number });
const UNREADABLE: WaitingOn = { kind: "unreadable" };

let db: Db;
let clock: FakeClock;
let github: FakeGitHubClient;
let deps: Parameters<typeof readQueue>[0];
beforeEach(() => {
  db = openDb(":memory:");
  clock = new FakeClock();
  github = new FakeGitHubClient();
  deps = {
    db,
    clock,
    github,
    workspace: { name: "reef", path: "/reef", repo: `https://github.com/${REPO}.git` },
    issueContent: new IssueContentCache(db),
    queueFailuresJson: () => ({}),
    reclaim: { pendingReclaim: () => undefined },
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
  };
});

const issueRoot = (number: number, more: Partial<RegisterTaskInput> = {}) =>
  registerTask(db, { type: "work", workspace: "reef", github_issue_number: number, issue_repo: REPO, ...more }, clock.now(), ...HUMAN_WEBUI);
const queued = async (task: { id: string }) => {
  const { status, waiting_on } = (await readQueue(deps, {})).tasks.find(({ id }) => id === task.id)!;
  return { status, waiting_on };
};
const cancel = (task: Task) => cancelTaskDirectly(db, task, null, clock.now(), {}, "webui");
const detail = async (task: { id: string }) => {
  const { status, waiting_on } = await readTask(deps, getTask(db, task.id)!, {});
  return { status, waiting_on };
};

it("待つ根はキューで skipped に見え、相手の issue と、それを持つ task が盤面に無いことと、読めない相手の件数を持つ。詳細も同じ一覧を持つ", async () => {
  const root = issueRoot(49);
  github.scriptWaitingOn(49, [blocker(1), UNREADABLE, blocker(2, "acme/other"), UNREADABLE]);

  const waiting_on = [
    { kind: "issue", reason: "open", repo: REPO, number: 1, task: null },
    { kind: "issue", reason: "open", repo: "acme/other", number: 2, task: null },
    { kind: "issue", reason: "unreadable", count: 2 },
  ];
  expect(await queued(root)).toEqual({ status: "skipped", waiting_on });
  expect(await detail(root)).toEqual({ status: "todo", waiting_on });
});

it("相手の issue を持つ最も新しい task の状態を、着地を待つ・cancel された・走れるまで区別して見せる", async () => {
  const root = issueRoot(49);
  cancel(issueRoot(1));
  const newest = issueRoot(1);
  const finished = issueRoot(2);
  recordTaskBranchCreated(db, finished.id);
  completeOnTaskBranch(db, finished, "deckhand", clock.now());
  mergeQuestion(db, clock, { pending_merge_pr: 7, root: finished.id });
  const dropped = issueRoot(3);
  cancel(dropped);
  // GitHub は repo を持ち主が打った大文字小文字で返す
  github.scriptWaitingOn(49, [blocker(1, "Acme/Widget"), blocker(2), blocker(3)]);

  expect((await queued(root)).waiting_on).toMatchObject([
    { number: 1, task: { id: newest.id, status: "todo", landing_state: null, yet_to_land: false } },
    { number: 2, task: { id: finished.id, status: "done", landing_state: "merge_question", yet_to_land: true } },
    { number: 3, task: { id: dropped.id, status: "cancelled", landing_state: null, yet_to_land: false } },
  ]);
});

it("走れる行の後ろで待つ行も skipped で、待たない行は一覧の欄を持たない", async () => {
  const runnable = issueRoot(48);
  const waiting = issueRoot(49);
  github.scriptWaitingOn(49, [blocker(1)]);

  expect((await readQueue(deps, {})).tasks.map((row) => [row.id, row.status, "waiting_on" in row])).toEqual([[runnable.id, "todo", false], [waiting.id, "skipped", true]]);
});

it("自分の子も待つ行は blocked のままで、待っている相手は読める", async () => {
  const blocked = issueRoot(49);
  humanDecomposeTaskViaWebui(db, blocked, { reason: "split", children: [{ title: "part", purpose: "p", completion_criteria: "c" }] }, clock.now());
  github.scriptWaitingOn(49, [blocker(1)]);

  expect(await queued(blocked)).toMatchObject({ status: "blocked", waiting_on: [{ number: 1 }] });
});

it("人間が担当する task は状態が変わらず、your-tasks と詳細に一覧だけが載る", async () => {
  const byHand = issueRoot(49, { assignee: HUMAN_ACTOR_ID });
  github.scriptWaitingOn(49, [blocker(1)]);

  const shown = { id: byHand.id, status: "todo", waiting_on: [{ number: 1 }] };
  expect(await readYourTasks(deps)).toMatchObject([shown]);
  expect(await readTask(deps, byHand, {})).toMatchObject(shown);
});

it("始まった根も依存を待つ", async () => {
  const started = issueRoot(47);
  recordTaskBranchCreated(db, started.id);
  github.scriptWaitingOn(47, [blocker(1)]);

  expect(await queued(started)).toMatchObject({ status: "skipped", waiting_on: [{ number: 1 }] });
});

const TEXT = { purpose: "p", completion_criteria: "c" };
const split = (parent: Task, title = "part") => humanDecomposeTaskViaWebui(db, parent, { reason: "split", children: [{ title, ...TEXT }] }, clock.now())[0]!;
const placed = (origin: Task, title = "placed") =>
  placeInAnotherWorkspace(db, origin, { reason: "elsewhere", root: { title, ...TEXT, workspace: "lagoon" } }, clock.now(), "webui");
/** 登録の扉が issue つきの仕事を親に足す形 —— 木の根の場所が固定されていれば子、いなければ分解元つきの根になる(ADR 0384 決定2)。 */
const issueUnder = (parent: Task, number: number) => issueRoot(number, { parent_id: parent.id, decompose_reason: "split" });

it("親の issue の待ちは、issue の無い孫と分解元つきの根へ下り、行はどの祖先の issue から下ったかを言う", async () => {
  const parent = issueRoot(48);
  const child = split(parent);
  const [grandchild, elsewhere] = [split(child, "grandchild"), placed(child)];
  github.scriptWaitingOn(48, [blocker(1), UNREADABLE]);

  const inherited_from = { id: parent.id, repo: REPO, number: 48 };
  const own = [{ kind: "issue", reason: "open", repo: REPO, number: 1, task: null }, { kind: "issue", reason: "unreadable", count: 1 }];
  for (const row of [grandchild, elsewhere]) {
    expect(await queued(row)).toEqual({ status: "skipped", waiting_on: own.map((entry) => ({ ...entry, inherited_from })) });
  }
  expect((await queued(parent)).waiting_on).toEqual(own);
});

it("自分の待ちと祖先から下った待ちが同じ issue なら、自分の1件だけを見せる", async () => {
  const child = issueUnder(issueRoot(48), 49);
  github.scriptWaitingOn(48, [blocker(1), blocker(2)]);
  github.scriptWaitingOn(49, [blocker(1)]);

  expect((await queued(child)).waiting_on).toEqual([
    { kind: "issue", reason: "open", repo: REPO, number: 1, task: null },
    { kind: "issue", reason: "open", repo: REPO, number: 2, task: null, inherited_from: expect.objectContaining({ number: 48 }) },
  ]);
});

it("親がその木の中の task の issue を待っていても、子は待たない", async () => {
  const spec = issueRoot(48);
  const rows = [issueUnder(spec, 49), issueUnder(spec, 50), split(spec)];
  github.scriptWaitingOn(48, [blocker(49), blocker(50)]);

  for (const row of rows) expect(await queued(row)).toEqual({ status: "todo", waiting_on: undefined });
});

it("始まった親の issue の待ちも子へ下る", async () => {
  const parent = issueRoot(48);
  recordTaskBranchCreated(db, parent.id);
  const child = split(parent);
  github.scriptWaitingOn(48, [blocker(1)]);

  expect(await queued(child)).toMatchObject({ status: "skipped", waiting_on: [{ inherited_from: { id: parent.id } }] });
});

it("付帯子と、付帯子が別の workspace に置いた根は、親の issue の待ちを受けない", async () => {
  const parent = pickupTask(db, issueRoot(48), "deckhand", clock.now())!;
  const attach = (type: "work" | "review") => registerTask(db, { type, title: `attached ${type}`, ...TEXT, parent_id: parent.id }, clock.now(), ...HUMAN_WEBUI);
  const [repair, review] = [attach("work"), attach("review")];
  const rows = [repair, review, placed(repair)];
  github.scriptWaitingOn(48, [blocker(1)]);

  for (const row of rows) expect((await queued(row)).waiting_on).toBeUndefined();
});

it.each([
  ["閉じている", () => github.scriptWaitingOn(48, new IssueGoneError({ number: 48 }, "closed"))],
  ["見つからない", () => github.scriptWaitingOn(48, new IssueGoneError({ number: 48 }, "not_found"))],
  ["記録の repo と宣言が食い違う", () => { deps = { ...deps, workspace: { ...deps.workspace!, repo: "https://github.com/acme/moved.git" } }; }],
])("祖先の issue が%sときは、その祖先からは何も下らない", async (_, die) => {
  const child = split(issueRoot(48));
  github.scriptWaitingOn(48, [blocker(1)]);
  die();

  expect(await queued(child)).toEqual({ status: "todo", waiting_on: undefined });
});

it("自分の木の中の相手が cancel されていれば数えず、木の外の相手は cancel されても待つ", async () => {
  const root = issueRoot(48);
  cancel(issueUnder(root, 49));
  cancel(issueRoot(50));
  github.scriptWaitingOn(48, [blocker(49), blocker(50)]);

  expect((await queued(root)).waiting_on).toMatchObject([{ number: 50 }]);
});

it("分解元つきの根どうしは、相手が完了しても issue が閉じるまで待つ", async () => {
  const origin = issueRoot(48);
  const [first, second] = [issueUnder(origin, 49), issueUnder(origin, 50)];
  recordTaskBranchCreated(db, first.id);
  completeOnTaskBranch(db, first, "deckhand", clock.now());
  github.scriptWaitingOn(50, [blocker(49)]);

  expect(await queued(second)).toMatchObject({ status: "skipped", waiting_on: [{ number: 49, task: { status: "done" } }] });
});

it("木の中の相手の成果は、自分の切り出し元に届いて初めて済む —— 完了しただけでも、別の枝に届いただけでも待つ。issue は開いたままでよい", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("reef");
  deps = { ...deps, workspace };
  const under = (parent: Task, number: number) => issueRoot(number, { issue_repo, parent_id: parent.id, decompose_reason: "split" });
  const root = registerTask(db, { type: "work", title: "root", ...TEXT, workspace: "reef" }, clock.now(), ...HUMAN_WEBUI);
  seedTaskBranch(db, workspace, root.id);
  const branch = split(root, "one branch");
  seedTaskBranch(db, workspace, branch.id, `task/${root.id}`);
  const finished = under(branch, 49);
  const [sibling, elsewhere] = [under(branch, 50), under(split(root, "another branch"), 51)];
  for (const number of [50, 51]) github.scriptWaitingOn(number, [blocker(49, issue_repo)]);
  const on = (task: Task, write: () => void) => {
    git(workspace.path, "checkout", "--quiet", `task/${task.id}`);
    write();
    git(workspace.path, "checkout", "--quiet", "main");
  };
  const waits = async () => [await queued(sibling), await queued(elsewhere)].map(({ status }) => status);

  seedTaskBranch(db, workspace, finished.id, `task/${branch.id}`);
  expect(await waits()).toEqual(["skipped", "skipped"]);
  on(finished, () => commitWork(workspace.path, "result.txt", "result\n"));
  completeOnTaskBranch(db, finished, "deckhand", clock.now());
  expect(await waits()).toEqual(["skipped", "skipped"]);
  on(branch, () => git(workspace.path, "merge", "--quiet", "--no-ff", "--no-edit", `task/${finished.id}`));
  expect(await waits()).toEqual(["todo", "skipped"]);
  on(root, () => git(workspace.path, "merge", "--quiet", "--no-ff", "--no-edit", `task/${branch.id}`));
  expect(await waits()).toEqual(["todo", "todo"]);
}, GIT_FIXTURE_TEST_TIMEOUT);

it("自分の子の issue を待つ始まった親は、完了した子の成果が自分のブランチに届くまで待ち、届けば issue が開いたままでも待たない", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("reef");
  deps = { ...deps, workspace };
  const parent = issueRoot(48, { issue_repo });
  seedTaskBranch(db, workspace, parent.id);
  const child = issueRoot(49, { issue_repo, parent_id: parent.id, decompose_reason: "split" });
  seedTaskBranch(db, workspace, child.id, `task/${parent.id}`);
  git(workspace.path, "checkout", "--quiet", `task/${child.id}`);
  commitWork(workspace.path, "result.txt", "result\n");
  completeOnTaskBranch(db, child, "deckhand", clock.now());
  github.scriptWaitingOn(48, [blocker(49, issue_repo)]);

  // 子の成果は、依存を外しても待つ
  expect(await queued(parent)).toMatchObject({ status: "skipped", waiting_on: [{ kind: "undelivered", task_id: child.id }, { number: 49, task: { status: "done" } }] });
  git(workspace.path, "checkout", "--quiet", `task/${parent.id}`);
  git(workspace.path, "merge", "--quiet", "--no-ff", "--no-edit", `task/${child.id}`);
  expect(await queued(parent)).toEqual({ status: "todo", waiting_on: undefined });
}, GIT_FIXTURE_TEST_TIMEOUT);

it("一覧は行の本文と同じ30秒の鮮度で読み直し、読めない間は前に読めた一覧を、一度も読めていなければ何も見せない", async () => {
  const [seen, never] = [issueRoot(49), issueRoot(50)];
  github.scriptWaitingOn(49, [blocker(1)]);
  github.scriptWaitingOn(50, new Error("GitHub is down"));
  const [first, unread] = [await queued(seen), await queued(never)];
  expect(first.status).toBe("skipped");
  expect(unread).toEqual({ status: "todo", waiting_on: undefined });

  github.scriptWaitingOn(49, []);
  await clock.advance(29_999);
  expect(await queued(seen)).toEqual(first);
  await clock.advance(1);
  expect(await queued(seen)).toEqual({ status: "todo", waiting_on: undefined });

  github.scriptWaitingOn(49, [blocker(1)]);
  await clock.advance(30_000);
  expect(await queued(seen)).toEqual(first);
  github.scriptWaitingOn(49, new Error("GitHub is down"));
  await clock.advance(30_000);
  expect(await queued(seen)).toEqual(first);
});

it("待っていた行の issue が無くなれば、前の一覧を残さず、何も待たない行になる", async () => {
  const root = issueRoot(49);
  github.scriptWaitingOn(49, [blocker(1)]);
  expect((await queued(root)).status).toBe("skipped");

  await clock.advance(30_000);
  github.scriptWaitingOn(49, new IssueGoneError({ number: 49 }, "not_found"));

  expect(await queued(root)).toEqual({ status: "todo", waiting_on: undefined });
});

it("registry が読めなければ一覧は載らず、その読みが立てた盤面全体の停止が同じ応答の枠に載る", async () => {
  const root = issueRoot(49);
  const resolveWorkspace = () => {
    throw new RegistryUnreadableError(registerResourceStop(db, "registryUnreadable", null, "the registry is broken", clock.now()), { cause: new Error("broken") });
  };

  const { halts, tasks } = await readQueue({ ...deps, resolveWorkspace }, {});

  expect(halts).toEqual([{ kind: "registryUnreadable" }]);
  expect(tasks.map((row) => [row.id, row.status, row.waiting_on])).toEqual([[root.id, "todo", undefined]]);
});

type Tree = Awaited<ReturnType<typeof blockingRootTree>>;
/** setup: 閉じた PR の根の下に修理と review が残る木を、この盤面にする。 */
async function closedRootBoard(name: string, options: Parameters<typeof blockingRootTree>[1] = {}): Promise<Tree> {
  const tree = await blockingRootTree(name, options);
  db = tree.db;
  deps = { ...deps, db, workspace: tree.workspace, issueContent: new IssueContentCache(db), taskExecutionCandidates: implicitTaskExecutionCandidates(db) };
  return tree;
}
const closedRoot = (root: Task) => ({ kind: "root", reason: "pr_closed", task_id: root.id, pr_number: 1 });

it.each([
  ["修理と review", {}],
  ["分解子に出た異議の修理と RCA review", { decomposed: true }],
])("閉じた PR の根の下の%sは skipped で、一覧にその根と PR を持つ。根の行に一覧は無い(ADR 0265 決定6)", async (_, options) => {
  const { root, repairs } = await closedRootBoard("waiting-on-closed-root", options);

  for (const repair of repairs) expect(await queued(repair)).toEqual({ status: "skipped", waiting_on: [closedRoot(root)] });
  expect((await readQueue(deps, {})).tasks.find(({ id }) => id === root.id)).not.toHaveProperty("waiting_on");
}, GIT_FIXTURE_TEST_TIMEOUT);

// ADR 0413 決定3: 資源を直してもその子は走らない
it("workspace の停止で外れた行も、閉じた根に塞がれていれば、停止の question と並べてその根を持つ", async () => {
  const { root, repairs, workspace } = await closedRootBoard("waiting-on-closed-root-stopped");
  registerResourceStop(db, "workspace", workspace.name, "tree rule failed", clock.now());
  const stop = { kind: "question", question_id: openQuarantineQuestion(db, "workspace", workspace.name)!.id, quarantine: "workspace", workspace: workspace.name };

  for (const repair of repairs) expect(await queued(repair)).toEqual({ status: "skipped", waiting_on: [stop, closedRoot(root)] });
}, GIT_FIXTURE_TEST_TIMEOUT);

it("閉じた根の内容が保護ブランチに届いた後は、下の子は todo に戻り、一覧の欄を持たない", async () => {
  const { root, repairs, workspace } = await closedRootBoard("waiting-on-closed-root-landed");
  git(workspace.path, "merge", "--no-edit", `task/${root.id}`);

  const { tasks } = await readQueue(deps, {});
  for (const repair of repairs) {
    const row = tasks.find(({ id }) => id === repair.id)!;
    expect([row.status, "waiting_on" in row]).toEqual(["todo", false]);
  }
}, GIT_FIXTURE_TEST_TIMEOUT);

it("着地を終えた根と依存の両方を待つ行は、キューでも詳細でも、読むたびに、根を先に両方を並べる。人間担当の行には依存だけが載る(ADR 0543 決定3・9)", async () => {
  const root = issueRoot(48);
  recordTaskBranchCreated(db, root.id);
  recordPrOpenedOutsideConvergence(db, completeOnTaskBranch(db, root, "deckhand", clock.now()), 1, clock.now());
  const repair = registerTask(db, { type: "work", title: "repair", ...TEXT, parent_id: root.id }, clock.now(), ...HUMAN_WEBUI);
  const child = issueUnder(repair, 49);
  const byHand = issueRoot(50, { parent_id: repair.id, decompose_reason: "split", assignee: HUMAN_ACTOR_ID });
  appendEvent(db, { taskId: root.id, actorId: HUMAN_ACTOR_ID, origin: "webui", payload: { kind: "landing_ended_pr_left", question_ids: [] }, at: clock.now() });
  for (const number of [49, 50]) github.scriptWaitingOn(number, [blocker(1)]);

  const dependency = { kind: "issue", reason: "open", repo: REPO, number: 1, task: null };
  const waiting_on = [{ kind: "root", reason: "landing_ended", task_id: root.id, pr_number: 1 }, dependency];
  for (let read = 0; read < 2; read++) {
    expect(await queued(child)).toEqual({ status: "skipped", waiting_on });
    expect(await detail(child)).toEqual({ status: "todo", waiting_on });
  }
  expect((await readYourTasks(deps)).map((row) => [row.id, row.status, row.waiting_on])).toEqual([[byHand.id, "todo", [dependency]]]);
});
