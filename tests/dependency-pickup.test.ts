import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WaitingOn } from "../src/github.js";
import { getTask, registerTask, type Task } from "../src/tasks.js";
import { refreshProtectedBranch, requireDependencyContent, UnknownWorkspaceError, type WorkspaceConfig } from "../src/workspace.js";
import {
  api,
  bootTidepool,
  checkoutOf,
  commitWork,
  completeOnTaskBranch,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  humanDecomposeTaskViaWebui,
  makeIssueWorkspace,
  nextPoll,
  questions,
  runNow,
  seedTaskBranch,
  servedQuarantineQuestion,
  shimGit,
  type Tidepool,
} from "./harness.js";

// 依存が分解の木を下る pickup と、待っても解けない依存の question(ADR 0528 決定4・5)。何を待つかの場合分けは waiting-on.test.ts と
// dependency-loop.test.ts が言う(ADR 0107 決定3)。
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
let workspace: WorkspaceConfig;
let drifted: string | undefined;
let issue_repo: string;
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  ({ workspace, issue_repo } = await makeIssueWorkspace("tidepool"));
  drifted = undefined;
  t = await bootTidepool({
    workspace,
    resolveWorkspace(name) {
      if (name === drifted) throw new UnknownWorkspaceError(name);
      return workspace;
    },
  });
});
afterEach(async () => {
  await t.stop();
});

const MINUTE = 60 * 1000;
const issueTask = (number: number, parent?: Task, assignee?: string) => {
  t.github.scriptIssue(number, { title: `issue ${number}`, body: "b", comments: [] });
  return registerTask(
    t.db,
    { type: "work", workspace: "tidepool", github_issue_number: number, issue_repo, assignee, ...(parent && { parent_id: parent.id, decompose_reason: "split" }) },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
};
/** pickup が場所を固定した根。 */
const fixed = (root: Task): Task => {
  seedTaskBranch(t.db, workspace, root.id);
  return getTask(t.db, root.id)!;
};
const split = (parent: Task, title: string) =>
  humanDecomposeTaskViaWebui(t.db, getTask(t.db, parent.id)!, { reason: "split", children: [{ title, purpose: "p", completion_criteria: "c" }] }, t.clock.now())[0]!;
const waitsFor = (number: number, ...targets: number[]) => t.github.scriptWaitingOn(number, targets.map((target): WaitingOn => ({ kind: "issue", repo: issue_repo, number: target })));
const started = () => t.worker.started.map(({ id }) => id);
const openQuestions = async () => (await questions(t)).filter(({ status }) => status === "todo");
const answer = async (question: { id: string }, choice: string) =>
  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: [choice] })).status).toBe(200);
/** 契機を2回撃っても1枚だけ立つ question。 */
async function theOneQuestion() {
  await nextPoll(t);
  await nextPoll(t);
  const [question, ...more] = await openQuestions();
  expect(more).toEqual([]);
  return question;
}

it("親の issue が待つ間、issue の無い子は拾われず、相手が閉じると見張りが拾わせる", async () => {
  const child = split(issueTask(48), "part");
  waitsFor(48, 1);
  await nextPoll(t);
  await t.clock.advance(MINUTE);
  expect(started()).toEqual([]);

  waitsFor(48);
  await t.clock.advance(MINUTE);

  await vi.waitFor(() => expect(started()).toEqual([child.id]));
  expect(await openQuestions()).toEqual([]);
});

it("同じ祖先から下る待ちを持つ子が並んでいても、1回の poll はその issue の依存を1度だけ読む", async () => {
  const parent = issueTask(48);
  split(parent, "first");
  split(parent, "second");
  waitsFor(48, 1);
  const read = vi.spyOn(t.github, "waitingOn");

  await nextPoll(t);
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  await t.clock.advance(MINUTE - 1);

  expect(read.mock.calls.map(([ref]) => ref.number)).toEqual([48]);
});

it("登録の後に祖先の issue を待つ依存が張られれば、直し方を言う question が1枚立ち、外して retry と答えると拾う", async () => {
  const parent = fixed(issueTask(48));
  const child = issueTask(49, parent);
  waitsFor(49, 48);

  const question = await theOneQuestion();
  expect(question).toMatchObject({ parent_id: child.id, question_items: [{ options: ["retry", "abandon"], recommendation: "retry" }] });
  expect(question.purpose).toContain('Remove one of these blocked-by dependencies on GitHub, then answer "retry"');

  waitsFor(49);
  await answer(question, "retry");

  await vi.waitFor(() => expect(started()).toEqual([child.id]));
});

it("祖先から下った依存がこの task の祖先を指すときも、その依存を持つ task に1枚だけ立ち、外して retry と答えると下の task が拾われる", async () => {
  const middle = issueTask(49, fixed(issueTask(48)));
  const first = split(middle, "first");
  split(middle, "second");
  waitsFor(49, 48);

  const question = await theOneQuestion();
  expect(question.parent_id).toBe(middle.id);

  waitsFor(49);
  await answer(question, "retry");

  await vi.waitFor(() => expect(started()).toEqual([first.id]));
});

it("3つの根の輪は question を1枚だけ立て、直さずに retry と答えればまた1枚立ち、1本を外して答えれば全部が順に拾われる", async () => {
  const [a, b, c] = [issueTask(1), issueTask(2), issueTask(3)];
  waitsFor(1, 2);
  waitsFor(2, 3);
  waitsFor(3, 1);
  const first = await theOneQuestion();
  await answer(first, "retry");
  const again = await theOneQuestion();
  expect(again.id).not.toBe(first.id);

  waitsFor(3);
  await answer(again, "retry");
  await vi.waitFor(() => expect(started()).toEqual([c.id]));
  waitsFor(2);
  await runNow(t, b.id);
  await vi.waitFor(() => expect(started().at(-1)).toBe(b.id));
  waitsFor(1);
  await runNow(t, a.id);
  await vi.waitFor(() => expect(started().at(-1)).toBe(a.id));
  expect(await openQuestions()).toEqual([]);
});

it("issue の無い子が読む祖先の依存が読めなければ GitHub の失敗に数え、読めれば連続を戻す", async () => {
  const child = split(issueTask(48), "part");
  t.github.scriptWaitingOn(48, new Error("dependencies unavailable"));
  await nextPoll(t);
  const failure = async () => (await api(t.baseUrl, "GET", "/api/queue")).json.lastIssueExpansionFailure;
  await vi.waitFor(async () => expect(await failure()).toMatchObject({ taskId: child.id, message: "dependencies unavailable" }));

  waitsFor(48, 1);
  await nextPoll(t);
  await vi.waitFor(async () => expect(await failure()).toBeUndefined());
});

it("兄弟の成果が切り出し元に届いたかを比べられなければ、その workspace の Quarantine にして子を拾わない", async () => {
  const root = fixed(registerTask(t.db, { type: "work", title: "root", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, t.clock.now(), ...HUMAN_WEBUI));
  const finished = issueTask(49, root);
  const waiting = issueTask(50, root);
  seedTaskBranch(t.db, workspace, finished.id, `task/${root.id}`);
  git(workspace.path, "checkout", "--quiet", `task/${finished.id}`);
  commitWork(workspace.path, "result.txt", "result\n");
  git(workspace.path, "checkout", "--quiet", "main");
  completeOnTaskBranch(t.db, finished, "deckhand", t.clock.now());
  waitsFor(50, 49);
  await shimGit({ fails: ["--is-ancestor", "fatal: the object store cannot be read"] });
  await nextPoll(t);

  await vi.waitFor(async () => expect((await servedQuarantineQuestion(t, "workspace", "tidepool"))?.purpose).toContain("the object store cannot be read"));
  expect(started()).not.toContain(waiting.id);
});

it("子の依存を読めても親の読みが失敗したら、次の通常 task の pickup は連続を戻さない", async () => {
  const parent = issueTask(48, undefined, "human");
  const child = issueTask(49, parent);
  waitsFor(49);
  t.github.scriptWaitingOn(48, new Error("parent unavailable"));
  const plain = registerTask(t.db, { type: "work", title: "plain", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, t.clock.now(), ...HUMAN_WEBUI);

  await nextPoll(t);
  await vi.waitFor(() => expect(started()).toEqual([plain.id]));
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.lastIssueExpansionFailure).toMatchObject({ taskId: child.id, message: "parent unavailable" });
});

it("人間が親を始めても子は待ち、依存が解けると見張りが拾わせる", async () => {
  const parent = issueTask(48, undefined, "human");
  const child = split(parent, "part");
  waitsFor(48, 1);
  await nextPoll(t);
  await t.clock.advance(MINUTE);
  expect(started()).toEqual([]);

  fixed(parent);
  await t.clock.advance(MINUTE);
  expect(started()).toEqual([]);
  waitsFor(48);
  await t.clock.advance(MINUTE);

  await vi.waitFor(() => expect(started()).toEqual([child.id]));
});

it("分解元の workspace の drift は見張りでは待ち続け、pickup で Quarantine にする", async () => {
  const parent = issueTask(48, undefined, "human");
  const leaf = split(issueTask(49, parent), "part");
  waitsFor(48, 1);
  await nextPoll(t);
  await t.clock.advance(MINUTE);
  expect(started()).toEqual([]);

  drifted = "gone";
  t.db.prepare("UPDATE tasks SET workspace = ? WHERE id = ?").run(drifted, parent.id);
  await t.clock.advance(2 * MINUTE);
  expect(await servedQuarantineQuestion(t, "workspace", drifted)).toBeUndefined();
  await nextPoll(t);

  await vi.waitFor(async () => expect(await servedQuarantineQuestion(t, "workspace", "gone")).toBeDefined());
  expect(started()).not.toContain(leaf.id);
});

it("待ちを見ずに閉じた依存も、保護ブランチの原本から始まった親を経て子の checkout に届く", async () => {
  const parent = fixed(issueTask(48));
  const child = fixed(issueTask(49, parent));
  const tip = git(workspace.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "dependency");
  git(workspace.path, "push", workspace.repo!, `${tip}:main`);
  t.github.scriptWaitingOn(49, [{ kind: "issue", repo: issue_repo, number: 1, closedAt: "2099-01-01T00:00:00Z" }]);

  await nextPoll(t);
  await vi.waitFor(() => expect(started()).toEqual([child.id]));
  expect(git(workspace.path, "merge-base", `task/${parent.id}`, tip)).toBe(tip);
  const checkout = checkoutOf(t.db, child.id);
  expect(git(checkout, "merge-base", "HEAD", tip)).toBe(tip);
});

it.each(["open", "closed"])("始まった兄弟は親に帰った成果を自分の checkout に受けて再開する（%s）", async (state) => {
  const parent = fixed(issueTask(48));
  const finished = issueTask(49, parent);
  const waiting = fixed(issueTask(50, parent));
  seedTaskBranch(t.db, workspace, finished.id);
  git(workspace.path, "checkout", `task/${finished.id}`);
  commitWork(workspace.path, "result.txt", "result\n");
  git(workspace.path, "checkout", "main");
  completeOnTaskBranch(t.db, finished, "deckhand", t.clock.now());
  t.github.scriptWaitingOn(50, [{ kind: "issue", repo: issue_repo, number: 49, closedAt: state === "closed" ? "1970-01-01T00:00:00Z" : undefined }]);

  await nextPoll(t);
  await vi.waitFor(() => expect(started()).toEqual([waiting.id]));
  const checkout = checkoutOf(t.db, waiting.id);
  expect(git(checkout, "show", "HEAD:result.txt")).toBe("result");
});

it("依存の無い再開では保護ブランチが進んでも自分のブランチを進めない", async () => {
  const owner = fixed(issueTask(51));
  const cut = git(workspace.path, "rev-parse", `task/${owner.id}`);
  const tip = git(workspace.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "unrelated");
  git(workspace.path, "push", workspace.repo!, `${tip}:main`);

  await nextPoll(t);
  await vi.waitFor(() => expect(started()).toEqual([owner.id]));
  const checkout = checkoutOf(t.db, owner.id);
  expect(git(checkout, "rev-parse", "HEAD")).toBe(cut);
});

it("切り出す前に閉じた依存は、その後に進んだ保護ブランチを運ばない", async () => {
  const owner = fixed(issueTask(51));
  const cut = git(workspace.path, "rev-parse", `task/${owner.id}`);
  const tip = git(workspace.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "after the dependency");
  git(workspace.path, "push", workspace.repo!, `${tip}:main`);
  t.github.scriptWaitingOn(51, [{ kind: "issue", repo: issue_repo, number: 1, closedAt: "1970-01-01T00:00:00.000Z" }]);

  await nextPoll(t);
  await vi.waitFor(() => expect(started()).toEqual([owner.id]));
  const checkout = checkoutOf(t.db, owner.id);
  expect(git(checkout, "rev-parse", "HEAD")).toBe(cut);
});

it("同じ依存が済んだ後の再開は、次の無関係な着地を運ばない", async () => {
  const owner = fixed(issueTask(51));
  const push = (from: string) => {
    const tip = git(workspace.path, "commit-tree", "HEAD^{tree}", "-p", from, "-m", "advance");
    git(workspace.path, "push", workspace.repo!, `${tip}:main`);
    return tip;
  };
  const required = push("HEAD");
  const on = { kind: "issue" as const, repo: issue_repo, number: 1, closedAt: "2026-12-26T00:00:00Z" };
  await requireDependencyContent(t.db, workspace, owner, [{ on }], undefined, () => t.clock.now());
  push(required);
  await refreshProtectedBranch(t.db, workspace, undefined, () => t.clock.now(), owner.id);
  t.github.scriptWaitingOn(51, [on]);

  await nextPoll(t);
  await vi.waitFor(() => expect(started()).toEqual([owner.id]));
  const checkout = checkoutOf(t.db, owner.id);
  expect(git(checkout, "rev-parse", "HEAD")).toBe(required);
});

it("まだブランチのない子も、初めての切り出し元へ依存が届くまで待つ", async () => {
  const parent = fixed(issueTask(48));
  const child = split(parent, "new work");
  const dependency = git(workspace.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "needed");
  git(workspace.path, "push", workspace.repo!, `${dependency}:main`);
  const on = { kind: "issue" as const, repo: issue_repo, number: 1, closedAt: "2026-12-26T00:00:00Z" };
  t.github.scriptWaitingOn(48, [on]);
  await nextPoll(t);
  await vi.waitFor(() => expect(started()).toEqual([child.id]));
  const checkout = checkoutOf(t.db, child.id);
  expect(git(checkout, "rev-parse", "HEAD")).toBe(dependency);
});

it("ブランチを持つ根の次の pickup も、開いた依存が解けるまで待つ", async () => {
  const owner = fixed(issueTask(50));
  waitsFor(50, 1);
  await nextPoll(t);
  await t.clock.advance(MINUTE);
  expect(started()).toEqual([]);

  waitsFor(50);
  await t.clock.advance(MINUTE);
  await vi.waitFor(() => expect(started()).toEqual([owner.id]));
});

it("親の受け手が書き先を持つ間、まだ切り出していない子を拾わない", async () => {
  const parent = fixed(issueTask(48));
  git(workspace.path, "checkout", `task/${parent.id}`);
  commitWork(workspace.path, "conflict.txt", "local");
  git(workspace.path, "checkout", "main");
  const child = split(parent, "part");
  git(workspace.path, "checkout", "--detach", "HEAD");
  commitWork(workspace.path, "conflict.txt", "protected");
  git(workspace.path, "push", workspace.repo!, "HEAD:main");
  git(workspace.path, "checkout", "main");
  const on = { kind: "issue" as const, repo: issue_repo, number: 1, closedAt: "2026-12-26T00:00:00Z" };
  await requireDependencyContent(t.db, workspace, child, [{ on }], undefined, () => t.clock.now());
  await nextPoll(t);
  await vi.waitFor(() => expect(started().length).toBe(1));
  expect(started()).not.toContain(child.id);
  expect(t.worker.started[0]?.parent_id).toBe(parent.id);
});
