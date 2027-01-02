
import { appendFileSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { AssigneeDeps } from "../src/assignee.js";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, listEvents, listEventsOfKinds } from "../src/events.js";
import type { PrCheck } from "../src/github.js";
import { GitHubAuth, networkDestination } from "../src/github-auth.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import {
  createLanding,
  type Landing,
  mergedPrRootIdsWithUnfinishedLandingInWorkspace,
  prRootIdsWithUnpushedContentInWorkspace,
  registerPrPromotionFailureQuestion,
  taskIdsAwaitingLandingInWorkspace,
  taskIdsBeingLandedInWorkspace,
} from "../src/landing.js";
import { type AuthorityProfile, loadRegistry, type MergeDial, UnknownAgentError } from "../src/registry.js";
import {
  cancelTaskDirectly,
  countUnsettledTasksReferencing,
  getTask,
  listBoard,
  listChildren,
  pickupTask,
  recordPrOpened,
  registerResolver,
  registerTask,
  resolverMarkOf,
  type Task,
} from "../src/tasks.js";
import { raiseObjection } from "../src/triage.js";
import { workbenchPath } from "../src/workbench.js";
import {
  acceptWorkerTip,
  announceHeadRepo,
  assertRememberedHeadRepo,
  dropWorkspaceState,
  prepareConflictHandoff,
  protectedBranch,
  recordHeadRepo,
  refreshProtectedBranch,
  releaseWorkspace,
  resolveExecutionWorkspace,
  stampTaskRecord,
  taskRunPlaceForBoard,
  type WorkspaceConfig,
  type WorkspaceResolver,
  writeBoardRefs,
} from "../src/workspace.js";
import { createWorkspace, deleteWorkspace, type WorkspaceDeletionReferences } from "../src/workspace-create.js";
import { awaitWindow, FakeClock, FakeGitHubClient, fakeHead, unusedLanding } from "./fakes.js";
import {
  checkoutTaskBranch,
  commitWork,
  completeAtGate,
  completeOnTaskBranch,
  completeThroughGate,
  deliverMergeBacksNow,
  fixtureHeadRepoId,
  git,
  HUMAN_WEBUI,
  headRepoRecord,
  makeLandingWorkspace,
  makeWorkspace,
  placeUngatedTip,
  prepareAtPickup,
  rememberFixtureHeadRepos,
  SETUP_REF_WRITE,
  settleReviews,
  shimGit,
  squashTaskIntoOrigin,
} from "./harness.js";
import { commitWorkspaceDeletion, makeRegistry, setWorkspaceEntry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";
import { openReceiver, takeInReceiver } from "./workbench-fixture.js";

let opened: Db | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  opened?.close();
  opened = undefined;
});

export async function openBoard(): Promise<{ db: Db; clock: FakeClock }> {
  const boardDir = await tempDir("tidepool-landing-");
  const database = openDb(join(boardDir, "board.sqlite"));
  rememberFixtureHeadRepos(database);
  opened = database;
  return { db: database, clock: new FakeClock() };
}

/** 収束を通さずに PR を開いた記録を刻む。pickup 前の fixture には `workspace` の repo を記録する(省略時は purely-local)。`workspace` の
 *  出元 repo は、PR の前の最初の push が記録したものとして記録する(ADR 0399 決定1)。
 *  merge を撃つ題材は `workspace` と `github` を渡し、実在する head を両方に持つ。収束が push する根には `pushPrHead` の head を渡す(ADR 0376 決定1)。 */
export function recordPrOpenedOutsideConvergence(
  db: Db,
  task: Task,
  prNumber: number,
  now: Date,
  { authority, isProtected, head, workspace, github }: {
    authority?: Parameters<typeof recordPrOpened>[5]; isProtected?: boolean; head?: string;
    workspace?: Pick<WorkspaceConfig, "name" | "path" | "repo" | "head_repo">; github?: FakeGitHubClient;
  } = {},
): void {
  const boardWorkspace = workspace ?? { name: "home", path: "." };
  const recordedHead = head ?? (workspace && github ? git(workspace.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", `PR ${prNumber}`) : fakeHead(prNumber));
  github?.scriptHead(prNumber, recordedHead);
  stampTaskRecord(db, task.id, boardWorkspace);
  recordPushedHeadRepo(db, task.id, boardWorkspace);
  recordPrOpened(db, task, prNumber, recordedHead, now, authority, isProtected);
}

/** 収束を通さずに `workspace` の出元 repo へ push した根の記録 —— 着地の最初の push が届いたときに書く記録と同じ(ADR 0399 決定1)。 */
export function recordPushedHeadRepo(db: Db, taskId: string, workspace: Pick<WorkspaceConfig, "path" | "head_repo">): void {
  if (workspace.head_repo !== undefined) recordHeadRepo(db, taskId, networkDestination(workspace.head_repo, workspace.path));
}

/** PR #`prNumber` の実在する head を作る: 今のタスクブランチの先端を出元 repo へ push し、GitHub に今の宣言の `branch` を base とする
 *  その PR を置いて sha を返す。この後にブランチへ載る commit が、盤面のまだ push していない内容になる。記録は書かない —— 記録済みの PR の
 *  最後に push した値は events の記録から読む(ADR 0376 決定3)。 */
export function pushPrHead(github: FakeGitHubClient, workspace: WorkspaceConfig, taskId: string, prNumber: number): string {
  // 出元 repo の側から取る —— checkout から撃つ push は、git の版によっては checkout の remote-tracking ref を書く(CI の git 2.56)
  git(workspace.head_repo!, "fetch", "--quiet", workspace.path, `task/${taskId}:task/${taskId}`);
  github.scriptPullRequestOnBranch(`task/${taskId}`, prNumber, undefined, protectedBranch(workspace));
  return git(workspace.path, "rev-parse", `task/${taskId}`);
}

export function promotionFailures(board: Db, taskId: string) {
  return listBoard(board).filter(
    (candidate) => candidate.question_pending_pr_promotion_task_id === taskId,
  );
}

/** 別タスクのセッションを盤面の書き込み `boardWrite` をまたいで走らせ、解放する。
 *  盤面の書き込みの予告と畳み(ADR 0243)を解放の比較で見る形 —— 休止中の書き込みは次の pickup の比較が
 *  見る(ADR 0351 決定2)。`workerForges` は、そのセッションの間に盤面の外の書き手が名前の場所に偽造する ref
 *  (ADR 0356 決定1 の後、worker は task の checkout で走り名前の場所の ref に届かない)。 */
export async function straddle(
  board: Db,
  clock: FakeClock,
  workspace: WorkspaceConfig,
  boardWrite: () => Promise<unknown>,
  workerForges?: string,
): Promise<void> {
  const straddler = landingWork(board, clock);
  const place = await prepareAtPickup(board, workspace, straddler);
  if (workerForges) git(workspace.path, "update-ref", workerForges, "HEAD");
  await boardWrite();
  commitWork(place.path, "straddler.txt", "work\n");
  releaseWorkspace(board, place, straddler, clock.now());
}

/** fake の push のたびに、転送の後で `effect` を撃つ —— push が失敗と報告されても撃つ。 */
export function afterEachPush(github: FakeGitHubClient, effect: () => void): void {
  const prepare = github.preparePush.bind(github);
  github.preparePush = async (input) => {
    const push = await prepare(input);
    return (sha) => {
      try {
        push(sha);
      } finally {
        effect();
      }
    };
  };
}

/** 予告だけを残して落ちた盤面(ADR 0243 決定5): 口の書き込みの中で transaction を開き、畳みをその中に入れて捨てる ——
 *  落ちた盤面の畳みはディスクに届かない。ref は動かさない(動かすなら呼び手が後で書く)。 */
export function announceThenCrash(board: Db, workspace: WorkspaceConfig, ref: string, newSha: string): void {
  writeBoardRefs(board, workspace, [[ref, newSha]], () => board.exec("BEGIN"), SETUP_REF_WRITE);
  board.exec("ROLLBACK");
}

/** 収束を1回走らせ、`taskId` の根の verdict を返す。その回で扱わなかった(根でない・候補から外れた)なら undefined。 */
export async function convergeOn(landing: Landing, taskId: string, answering?: string) {
  const verdicts = await landing.converge(answering === undefined ? undefined : { answering: { question: answering, answerer: HUMAN_ANSWERER } });
  return verdicts.find((root) => root.taskId === taskId)?.verdict;
}

/** タスクを完了し、盤面の完了時レビューを決着させる —— 収束が根に読むのは done の work だけである。`tip` は完了の門が `task/<id>` に着けた
 *  記録の tip(`completeAtGate`)。 */
export function finish(board: Db, clock: FakeClock, task: Task, tip?: string): Task {
  if (tip === undefined) completeOnTaskBranch(board, getTask(board, task.id)!, "worker", clock.now());
  else completeAtGate(board, task, tip, clock.now());
  settleReviews(board, clock.now());
  return getTask(board, task.id)!;
}

/** 盤面の経路で `task`(done の根でもよい)のタスクブランチに commit を1つ載せる: 拾い、task の checkout で commit し、解放する。
 *  名前の場所は保護ブランチに休む(ADR 0356 決定1)。基準の後に名前の場所へ手で書くと、着地の比較が帯域外と読む(ADR 0370 決定1)。 */
export async function commitThroughTaskCheckout(board: Db, clock: FakeClock, workspace: WorkspaceConfig, task: Task, file: string, content: string) {
  const place = await prepareAtPickup(board, workspace, task);
  commitWork(place.path, file, content);
  releaseWorkspace(board, place, getTask(board, task.id)!, clock.now());
}

/** 盤面の経路で `task` を完了させる: 拾い(lineage の帰り先から fork)、task の checkout で commit し、完了の門が tip を名前の場所へ
 *  引き(ADR 0356 決定3)、完了の後始末が帰り先へ merge back する(ADR 0053 決定2 —— 帰り先が保護ブランチなら merge back しない)。`ungated` なら完了の門を
 *  通さずに tip を置く —— 門の拒む内容のとき(ADR 0539 決定1)。 */
export async function completeThroughTaskCheckout(board: Db, clock: FakeClock, workspace: WorkspaceConfig, task: Task, file: string, content: string, { ungated = false } = {}) {
  const place = await prepareAtPickup(board, workspace, task);
  commitWork(place.path, file, content);
  const tip = ungated ? placeUngatedTip(board, place, task.id) : acceptWorkerTip(board, place, task.id, clock.now(), "completion_gate").tip;
  const done = finish(board, clock, task, tip);
  releaseWorkspace(board, place, done, clock.now(), true, undefined, undefined, true);
  deliverMergeBacksNow(board, workspace, clock.now());
  return getTask(board, task.id)!;
}

// issue #1851: 盤面の停止は列を閉じ、走っている回と列に入った回の終わりを待つ
export const settle = () => new Promise((resolve) => setImmediate(resolve));

// ADR 0241 決定1(spec #1839 A): merge 済みの PR の根は、根自身のブランチを保護ブランチと比べる
/** 収束が PR #1 を開いた根。checkout は根のタスクブランチに残る。 */
export async function rootWithOpenedPr(name: string) {
  const { workspace } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github });
  const root = landingWork(db, clock);
  checkoutTaskBranch(db, workspace, root.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  finish(db, clock, root);
  await landing.converge();
  return { workspace, db, clock, github, landing, root: getTask(db, root.id)! };
}

/** GitHub が PR を merge する —— 出元 repo のタスクブランチ(PR の head)を origin の保護ブランチへ squash する。
 *  手元の保護ブランチの写しは動かさない(盤面が fetch するまで古い)。 */
export async function mergeOnGitHub(workspace: WorkspaceConfig, taskId: string) {
  const merger = await tempDir("tidepool-github-merge-");
  git(merger, "clone", workspace.repo!, ".");
  git(merger, "fetch", workspace.head_repo!, `task/${taskId}`);
  git(merger, "merge", "--squash", "FETCH_HEAD");
  git(merger, "commit", "-m", "squash the PR on GitHub");
  git(merger, "push", "origin", "main");
}

export type MergeMethod = "merge commit" | "squash";

/** done の根(dial は `escalate` —— 外の merge は tick が merge question の観測で記録する)。収束はまだ走っていない。checkout は保護ブランチに休む。 */
export async function doneRoot(name: string) {
  const { workspace } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: () => profile("escalate") });
  const root = landingWork(db, clock);
  checkoutTaskBranch(db, workspace, root.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  git(workspace.path, "checkout", "main");
  finish(db, clock, root);
  return { workspace, db, clock, github, landing, root: getTask(db, root.id)! };
}

/** 収束が PR #1 を開いた `doneRoot`。 */
export async function escalatedRoot(name: string) {
  const scene = await doneRoot(name);
  await scene.landing.converge();
  return { ...scene, root: getTask(scene.db, scene.root.id)! };
}

/** GitHub が PR を merge する —— `squash` は出元 repo のタスクブランチを origin の保護ブランチへ squash し、`merge commit` は merge commit を作る。
 *  GitHub はその PR を merge 済みと答える。手元の写しは動かさない。 */
export async function mergeOutside(workspace: WorkspaceConfig, github: FakeGitHubClient, taskId: string, method: MergeMethod) {
  if (method === "squash") await mergeOnGitHub(workspace, taskId);
  else {
    const merger = await tempDir("tidepool-github-merge-commit-");
    git(merger, "clone", workspace.repo!, ".");
    git(merger, "fetch", workspace.head_repo!, `task/${taskId}`);
    git(merger, "merge", "--no-ff", "-m", "merge the PR on GitHub", "FETCH_HEAD");
    git(merger, "push", "origin", "main");
  }
  github.scriptMergedOutside(1);
}

/** `rootId` に立った解き手(ADR 0482 決定2)。 */
export const resolversOf = (db: Db, rootId: string) => listChildren(db, rootId).filter(({ id }) => resolverMarkOf(db, id) !== undefined);

/** 解き手が盤面の経路で完了する: 拾い(checkout に進行中の merge)、`resolve` が checkout の file を書き、commit し、完了の門を通って解放し、
 *  後始末が突く収束の書く先の pass で `task/<root>` へ帰る(ADR 0492 決定4)。`deliver: false` なら書く先の pass を撃たない —— 解決はまだ帰っていない。 */
export async function completeResolver(db: Db, clock: FakeClock, workspace: WorkspaceConfig, resolver: Task, resolve: (checkout: string) => void, { deliver = true } = {}) {
  const place = await prepareAtPickup(db, workspace, resolver);
  resolve(place.path);
  git(place.path, "add", "-A");
  git(place.path, "commit", "--quiet", "--no-edit");
  const done = completeThroughGate(db, place, resolver, clock.now());
  releaseWorkspace(db, place, done, clock.now(), true, undefined, undefined, true);
  if (deliver) deliverMergeBacksNow(db, workspace, clock.now());
}

/** 走り出した解き手が、途中の merge を commit して conflict を人間に託した question(ADR 0482 決定11)。 */
export async function handOffResolver({ db, clock, workspace, workbenchBase }: { db: Db; clock: FakeClock; workspace: WorkspaceConfig; workbenchBase: string }, raised: Task) {
  const resolver = pickupTask(db, raised, "worker", clock.now())!;
  const place = await prepareAtPickup(db, workspace, resolver);
  git(place.path, "add", "-A");
  git(place.path, "commit", "--quiet", "--no-edit");
  return prepareConflictHandoff(db, resolver, place, workbenchBase, "both sides changed the same line", clock.now())("worker", clock.now());
}

/** 追いつきの conflict(H6): fork 元が squash 着地した後、origin の保護ブランチが修理と同じ行を変えた根。`openFailure` なら収束の前に
 *  別の失敗で昇格失敗 question が開いている(回答が先に conflict に当たる)。`fallen` なら、この区切りの解き手を人間が cancel した後 ——
 *  次の conflict は解き手でなく作業台と question が受ける(ADR 0482 決定5)。 */
export async function catchUpConflictRoot(
  name: string,
  {
    openFailure = false,
    fallen = false,
    assigneeDeps,
    conflict = (repo, side) => commitWork(repo, "repair.txt", `${side} version\n`),
  }: {
    openFailure?: boolean;
    fallen?: boolean;
    assigneeDeps?: AssigneeDeps;
    /** 保護ブランチ側(publisher の clone)と根の側(名前の場所の `task/<root>`)がそれぞれ commit する、conflict する変更。 */
    conflict?: (repo: string, side: "protected" | "task") => void;
  } = {},
) {
  const { workspace } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const workbenchBase = await tempDir("tidepool-task-checkouts-");
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, workspacesDir: workbenchBase, assigneeDeps });
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "ship the parent change", completion_criteria: "the parent PR exists" }, clock.now(), ...HUMAN_WEBUI);
  checkoutTaskBranch(db, workspace, parent.id);
  commitWork(workspace.path, "feature.txt", "parent result\n");
  completeOnTaskBranch(db, parent, "worker", clock.now());
  recordPrOpenedOutsideConvergence(db, parent, 1, clock.now(), { workspace });
  const repair = registerTask(
    db,
    { type: "work", parent_id: parent.id, title: "repair", purpose: "repair the landed result", completion_criteria: "a repair PR exists" },
    clock.now(),
    ...HUMAN_WEBUI,
  );
  checkoutTaskBranch(db, workspace, repair.id, `task/${parent.id}`);
  await squashTaskIntoOrigin(workspace, parent.id);
  const publisher = await tempDir("tidepool-protected-change-");
  git(publisher, "clone", workspace.repo!, ".");
  conflict(publisher, "protected");
  git(publisher, "push", "origin", "main");
  git(workspace.path, "fetch", "origin", "main");
  conflict(workspace.path, "task");
  git(workspace.path, "checkout", "main");
  finish(db, clock, repair);
  if (fallen) {
    const mark = { target: `task/${repair.id}`, counterpart: "refs/remotes/origin/main" };
    const resolver = registerResolver(db, getTask(db, repair.id)!, { mark, conflicted: ["repair.txt"], prNumber: null }, clock.now());
    cancelTaskDirectly(db, resolver!, null, clock.now(), {}, "webui");
  }
  if (openFailure) registerPrPromotionFailureQuestion(db, getTask(db, repair.id)!, "push failed", clock.now());
  const target = `task/${repair.id}`;
  const workbench = () => realpathSync(workbenchPath(workbenchBase, { task: repair.id }, "origin/main"));
  /** spec #3273 text A2 の要素: 作業台の在り処、そこで打つ merge、答え直す回答。 */
  const expectA2 = (text: unknown) => {
    expect(text).toEqual(expect.stringMatching(/^main does not merge cleanly into /));
    for (const element of [`the workbench at ${workbench()}`, "`git merge board/origin/main`", "Then answer `retry`."]) expect(text).toContain(element);
  };
  /** origin の保護ブランチを外で1つ進め(既定は conflict しない file)、盤面の fetch で名前の場所の写しへ引く(手の fetch は着地の比較が帯域外と読む、ADR 0370 決定1)。 */
  const advanceOrigin = async (file = "later.txt", body = "after the human's merge\n") => {
    commitWork(publisher, file, body);
    git(publisher, "push", "origin", "main");
    await refreshProtectedBranch(db, workspace, undefined, () => clock.now(), null);
  };
  /** 人間が作業台で origin の保護ブランチを merge し、conflict を保護ブランチの側で解いて commit する。 */
  const resolve = () => {
    expect(() => git(workbench(), "merge", "board/origin/main")).toThrow();
    writeFileSync(join(workbench(), "repair.txt"), "protected version\n");
    writeFileSync(join(workbench(), "repair-only.txt"), "resolved repair\n");
    git(workbench(), "add", "repair.txt", "repair-only.txt");
    git(workbench(), "commit", "--no-edit");
  };
  return { workspace, db, clock, github, landing, repair: getTask(db, repair.id)!, target, workbenchBase, workbench, expectA2, advanceOrigin, resolve };
}

/** spec #3273 text D2 の全文 —— 出元 repo の `target` が `head` へ巻き戻され、盤面が最後に push した値 `pushed` を持たない。 */
export const textD2 = (workspace: WorkspaceConfig, target: string, pushed: string, head: string, foundPr?: number) =>
  `head repo ${workspace.head_repo}'s ${target} was rewound outside the board: it is at ${head} and no longer contains ${pushed}, which the board pushed. The board does not push over a rewind. ` +
  `Either push the dropped commits back to head repo ${workspace.head_repo}'s ${target} (a fast-forward from ${head} to ${pushed}; those commits are in the board's checkout at ${workspace.path} — ` +
  `fetch them from there into your clone, and never push from there), or delete head repo ${workspace.head_repo}'s ${target} and the board re-creates it` +
  `${foundPr === undefined ? "" : ` — deleting it closes PR #${foundPr}`}. Then answer \`retry\`.`;

/** ADR 0376: 出元 repo に `task/<root>` が載っている根 —— 盤面の push だけが載り、記録はその値。`pr` が無ければ PR も event も無い(push の後に
 *  PR の作成が落ちた根の形。publish の push が残す形は、下でその扉を実際に通す)。`found` は GitHub にだけ PR #1 がある(作成の後・記録の前に落ちた盤面)。`recorded` は
 *  PR #1 を記録した後に、盤面の経路で根のブランチへ届いた未 push の修理を持つ。名前の場所は保護ブランチに休む。`openFailure` なら別の失敗で
 *  昇格失敗 question が開いている。 */
export async function pushedRoot(
  name: string,
  {
    pr,
    openFailure = false,
    commits = 1,
    merge,
    resolveAuthority = merge && (() => profile(merge)),
    recordedSha,
  }: {
    pr?: "found" | "recorded";
    openFailure?: boolean;
    commits?: number;
    merge?: MergeDial;
    resolveAuthority?: () => AuthorityProfile;
    /** 記録する最後に push した値 —— 既定は実際に push した sha。 */
    recordedSha?: string;
  } = {},
) {
  const { workspace } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const workbenchBase = await tempDir("tidepool-task-checkouts-");
  /** この盤面の landing を同じ材料で作る —— `pickupIdle` だけを足せる。 */
  const landingWith = ({ pickupIdle }: { pickupIdle?: () => Promise<void> } = {}) =>
    createLanding({ defaultAgentName: "tako", db, clock, workspace, github, workspacesDir: workbenchBase, resolveAuthority, pickupIdle });
  const landing = landingWith();
  const work = landingWork(db, clock);
  const target = `task/${work.id}`;
  git(workspace.path, "checkout", "-b", target);
  stampTaskRecord(db, work.id, workspace);
  for (let n = 1; n <= commits; n++) commitWork(workspace.path, `feature-${n}.txt`, "ready\n");
  git(workspace.path, "push", "head-repo", target);
  git(workspace.path, "checkout", "main");
  finish(db, clock, work);
  const pushed = git(workspace.path, "rev-parse", target);
  // 盤面の push が書く記録(ADR 0422 決定2)—— 手で撃つ push は書かない
  git(workspace.path, "update-ref", headRepoRecord(workspace, target), pushed);
  if (pr) github.scriptPullRequestOnBranch(target);
  if (pr === "recorded") {
    recordPushedHeadRepo(db, work.id, workspace);
    recordPrOpened(db, getTask(db, work.id)!, 1, recordedSha ?? pushed, clock.now(), merge && { merge }, undefined);
    await commitThroughTaskCheckout(db, clock, workspace, getTask(db, work.id)!, "repair.txt", "fixed\n");
  }
  if (openFailure) registerPrPromotionFailureQuestion(db, getTask(db, work.id)!, "push failed", clock.now());
  const local = git(workspace.path, "rev-parse", target);
  const workbenchAt = workbenchPath(workbenchBase, { task: work.id }, `origin/${target}`);
  const workbench = () => realpathSync(workbenchAt);
  /** spec #3273 text D1 の全文。 */
  const d1 = (head: string) =>
    `Head repo ${workspace.head_repo}'s ${target} holds commits the board did not push (${head}). See them with \`git log --stat ${target}..board/origin/${target}\` in the workbench at ${workbench()}. ` +
    `The board does not merge outside commits itself: there, on ${target}, run \`git merge board/origin/${target}\` (or, in your own clone with the workbench as a remote: fetch it, ` +
    `\`git merge <remote>/board/origin/${target}\`, and push ${target} to it). Your tip must contain both ${target} as the board has it now (\`board/${target}\`) and ${target} on head repo ${workspace.head_repo} (\`board/origin/${target}\`), ` +
    "with nothing uncommitted. Then answer `retry`.";
  const d2 = (head: string, foundPr?: number) => textD2(workspace, target, pushed, head, foundPr);
  /** 何も運ばれていない: local のタスクブランチも、最後に push した値の写しも動かず、取り込みも push も PR の作成も無い。 */
  const expectNothingCarried = () => {
    expect(git(workspace.path, "rev-parse", target)).toBe(local);
    expect(git(workspace.path, "rev-parse", headRepoRecord(workspace, target))).toBe(pushed);
    expect(listEventsOfKinds(db, ["workbench_taken_in"])).toEqual([]);
    expect(github.pushes).toEqual([]);
    expect(github.requests).toEqual([]);
  };
  /** retry の回答。拒否なら DomainError の文を、通れば undefined を返す。 */
  const retry = (failure: { id: string }) =>
    answerPromotion(db, clock, landing, workspace, failure, "retry").then(
      () => undefined,
      (err: unknown) => {
        expect(err).toBeInstanceOf(DomainError);
        return (err as Error).message;
      },
    );
  /** 人間が作業台で出元 repo の head を merge する。 */
  const mergeInWorkbench = () => {
    git(workbench(), "merge", "--quiet", "--no-edit", `board/origin/${target}`);
    return git(workbench(), "rev-parse", target);
  };
  /** PR #1 の merge question への「merge」。拒否なら DomainError の文を、通れば undefined を返す。 */
  const answerMerge = () =>
    answerMergeQuestion({ db, clock, github, workspace, landing, workspacesDir: workbenchBase }).then(
      () => undefined,
      (err: unknown) => {
        expect(err).toBeInstanceOf(DomainError);
        return (err as Error).message;
      },
    );
  return { workspace, db, clock, github, landing, work: getTask(db, work.id)!, target, pushed, workbenchBase, workbenchAt, workbench, d1, d2, expectNothingCarried, retry, mergeInWorkbench, answerMerge, landingWith };
}

/** 盤面の外の clone。出元 repo のタスクブランチを force-push で `refspec` に書き換えるのに使う(巻き戻し・削除・push し直し)。 */
export async function outsideClone(workspace: WorkspaceConfig) {
  const clone = await tempDir("tidepool-outside-clone-");
  git(clone, "clone", workspace.head_repo!, ".");
  return { clone, push: (refspec: string) => git(clone, "push", "--force", "origin", refspec) };
}

/** spec #3273 text A4c(`lacks` は `<branches>` の句、text A4d で分かれる)。 */
export const textA4c = (lacks: string, headBranch?: string) =>
  `"ship": PR #1's head${headBranch === undefined ? "" : ` (${headBranch})`} was moved outside the board and lacks the content of ${lacks}. Merge, or hold? ` +
  "The first `merge` is refused once and opens a workbench where you decide whether that content comes back.";

/** spec #3273 text A4a の全文。 */
export const textA4a = (c: Awaited<ReturnType<typeof pushedRoot>>, head: string, lacks: string) =>
  `PR #1's head was moved outside the board to ${head}, which lacks the content of ${lacks}. The board opened the workbench at ${c.workbench()}. ` +
  `Answer \`merge\` again and the board pushes that content back. To discard it instead, first run there, on ${c.target}: ` +
  `\`git merge -s ours --no-commit board/origin/${c.target}\`, \`git read-tree -u --reset board/origin/${c.target}\`, \`git commit\` ` +
  `(or the same in your own clone, then push ${c.target} to the workbench); then answer \`merge\` again.`;

// blocked_by は DB の状態だけで決まる — その規則はここ(domain 層)で1度だけ述べる(ADR 0107)。積み残しの欄は landing-content-left-behind.test.ts。
// サーバ境界のテストは「読み口が注釈を写す」ことだけを述べる。
export function landingWork(db: Db, clock: FakeClock, workspace?: string, assignee?: string) {
  return registerTask(
    db,
    {
      type: "work",
      title: "ship",
      purpose: "ship an agreed change",
      completion_criteria: "the change is ready",
      workspace,
      assignee,
    },
    clock.now(),
    ...HUMAN_WEBUI,
  );
}

export function mergeQuestion(
  db: Db,
  clock: FakeClock,
  pending: { pending_local_merge_task_id: string } | { pending_merge_pr: number; root: string },
  workspace?: string,
) {
  return registerTask(
    db,
    {
      type: "question",
      title: "land it",
      workspace,
      purpose: "a human decides whether to land",
      completion_criteria: "the answer is recorded",
      question: [{ title: "land it", options: ["merge", "hold"], recommendation: "merge" }],
      question_kind:
        "pending_merge_pr" in pending
          ? { kind: "pr_merge", task_id: pending.root, pr: pending.pending_merge_pr, tip: null, outside: null, missingBranches: null, reason: "pr_opened" }
          : { kind: "local_merge", task_id: pending.pending_local_merge_task_id, tip: null },
    },
    clock.now(),
    ...HUMAN_WEBUI,
  );
}

export function attachUnsettledChild(db: Db, clock: FakeClock, parentId: string) {
  return registerTask(
    db,
    {
      type: "work",
      title: "repair",
      purpose: "repair the landing task",
      completion_criteria: "the repair is ready",
      parent_id: parentId,
    },
    clock.now(),
    ...HUMAN_WEBUI,
  );
}

export function raiseUnhandedObjection(db: Db, clock: FakeClock, taskId: string) {
  const entryId = appendEvent(db, {
    taskId,
    actorId: "worker",
    origin: "worker",
    payload: { kind: "decision_logged", line: "ship this implementation" },
    at: clock.now(),
  });
  raiseObjection(db, entryId, "the implementation still misses the edge case", clock.now());
}

// ADR 0217 決定1・2: 無人 merge キューの PR は merge の瞬間に着地の面を読み直す。
// 以下はこの読み直しを述べる唯一の場所(ADR 0107)。
export const profile = (merge: MergeDial) => ({
  name: "standard",
  guidance: "",
  merge,
  outward_ceiling: "read" as const,
});

/** auto_if_ci_green で PR を開き、無人 merge キューへ入れる。merge を撃つ題材は GitHub と盤面の両方に実在する head を持つ。 */
export function queueAutoMerge(
  db: Db,
  clock: FakeClock,
  prNumber: number,
  { workspace, github }: { workspace?: WorkspaceConfig; github?: FakeGitHubClient } = {},
): Task {
  const work = landingWork(db, clock);
  recordPrOpenedOutsideConvergence(db, work, prNumber, clock.now(), {
    authority: { merge: "auto_if_ci_green" },
    workspace,
    github,
  });
  return work;
}

export function mergeQuestions(db: Db) {
  return listBoard(db)
    .filter((q) => q.question_pending_merge_pr !== null)
    .map((q) => {
      const { actor_id, origin } = listEvents(db, q.id).find((e) => e.kind === "task_registered")!;
      return {
        pr: q.question_pending_merge_pr,
        registrant: [actor_id, origin],
        recommendation: q.question_items?.[0]?.recommendation,
        purpose: q.purpose,
      };
    });
}

// ADR 0217 決定1・2(#1644): CI 赤の question も盤面の名義の行為なので、立てる直前に merge の枝と
// 同じ順(profile → 門 → 着地の面、ADR 0232)で読み直す。CI を読んでいる間に変えるのは、既存の「merge の直前」と同じ形
/** ADR 0516 決定6(#3568): `ci_red` の question は「それでも merge」を訊かず、盤面が赤い PR を merge しないことと flaky の道を言う。 */
export const CI_RED_QUESTION = "The board does not merge while CI is red: if the failure is flaky, re-run it on GitHub and answer merge once CI is green; otherwise hold.";
export const CI_RED_PURPOSE = `"ship"'s auto_if_ci_green auto-merge found CI red on PR #1. ${CI_RED_QUESTION}`;

/** ADR 0516 決定2: workflow の承認待ちの check —— 盤面が push した head でも CI 修理子を立てず、今の CI 赤の question になる赤。 */
export const AWAITING_APPROVAL: PrCheck[] = [{ name: "test", verdict: "ACTION_REQUIRED" }];

// ADR 0229: merge できない PR は状態で分けてキューから外す。tick は reject せず、1件の失敗は後ろの PR を巻き込まない
// キューに残った行は次の tick で CI を読み直される —— 行の有無は行の直読みでなく振る舞いで見る(ADR 0107 決定2)
export async function readOnNextTick(landing: Landing, github: FakeGitHubClient): Promise<number[]> {
  const before = github.ciChecks.length;
  await landing.tick("auto_merge");
  return github.ciChecks.slice(before).map((ref) => ref.number);
}

export function autoMerging(db: Db, clock: FakeClock, workspace: WorkspaceConfig, github: FakeGitHubClient, dial = () => profile("auto_if_ci_green")) {
  return createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: dial });
}

export function boardEvents(db: Db, taskId: string, kind: string) {
  return listEvents(db, taskId)
    .filter((e) => e.kind === kind)
    .map(({ actor_id, origin, payload }) => ({ actor_id, origin, payload }));
}

export const closeObserved = (pr_number: number) => [
  { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_close_observed", pr_number } },
];

/** キューの行の行方を記録する event — 残っていなければ、PR はキューに残ったまま何も起きていない。 */
export const autoMergeOutcomeEvents = (db: Db, taskId: string) =>
  ["pr_merged", "pr_merge_observed", "pr_close_observed", "auto_merge_withdrawn"].flatMap((kind) =>
    boardEvents(db, taskId, kind),
  );

export const CONFLICT = "Pull request is not mergeable: the merge commit cannot be cleanly created.";

// ADR 0231 決定4: 盤面の外で push された head の猶予は、盤面がその head を初めて読んだ時点から数える
/** 盤面を通さず、別の clone からタスクブランチへ commit を push する —— `onto` を渡せば、その commit の上に作って
 *  force-push する。PR の head はその sha になり、盤面の checkout の写しは動かない。 */
export async function pushOutsideBoard(workspace: WorkspaceConfig, taskId: string, onto?: string, file = "outside.txt"): Promise<string> {
  const clone = await tempDir("tidepool-outside-push-");
  git(clone, "clone", "--branch", `task/${taskId}`, workspace.head_repo!, ".");
  if (onto) git(clone, "reset", "--hard", onto);
  commitWork(clone, file, "pushed on GitHub\n");
  git(clone, "push", "--force", "origin", `task/${taskId}`);
  return git(clone, "rev-parse", "HEAD");
}

// ADR 0231 決定2・3 / ADR 0239: 積み残しは回答時と merge 時に読み、門にも着地の登録にも混ぜない。
// 以下がこの検査を述べる唯一の場所(ADR 0107)。
/** タスクブランチを push して PR #1 を開く。auto_if_ci_green なら無人 merge キューに入り、
 *  escalate なら merge question が立つ。checkout はタスクブランチに残る。 */
export async function openPushedPr(name: string, merge: MergeDial) {
  const { workspace, publish } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const { id } = landingWork(db, clock);
  checkoutTaskBranch(db, workspace, id);
  const work = getTask(db, id)!;
  commitWork(workspace.path, "feature.txt", "ready\n");
  git(workspace.path, "push", "-u", "head-repo", `task/${work.id}`);
  // 盤面の push が書く記録(ADR 0422 決定2)—— 手で撃つ push は書かない
  git(workspace.path, "update-ref", headRepoRecord(workspace, `task/${work.id}`), git(workspace.path, "rev-parse", "HEAD"));
  github.scriptPullRequestOnBranch(`task/${work.id}`);
  recordPushedHeadRepo(db, work.id, workspace);
  recordPrOpened(db, work, 1, git(workspace.path, "rev-parse", "HEAD"), clock.now(), { merge }, undefined);
  const landing = createLanding({
    defaultAgentName: "tako",
    db,
    clock,
    workspace,
    github,
    resolveAuthority: () => profile(merge),
  });
  return { workspace, publish, db, clock, github, work: getTask(db, work.id)!, landing };
}

/** 無人 merge のキューで PR #1 が待つ、完了した根。CI は緑。 */
export async function queuedPr(name: string) {
  const pr = await openPushedPr(name, "auto_if_ci_green");
  git(pr.workspace.path, "checkout", "main");
  finish(pr.db, pr.clock, pr.work);
  return pr;
}

/** `external` の PR #1 の根。 */
export async function externalPr(name: string) {
  const pr = await openPushedPr(name, "external");
  git(pr.workspace.path, "checkout", "main");
  finish(pr.db, pr.clock, pr.work);
  return pr;
}

/** merge question の開いた PR #1 の根。 */
export async function askedPr(name: string) {
  const scene = await escalatedRoot(name);
  return { ...scene, work: scene.root };
}

/** 無人 merge のキューで、保護ブランチとの conflict の解き手を待つ PR #1 の根。 */
export async function resolvedPr(name: string) {
  const pr = await queuedPr(name);
  pr.publish("feature.txt", "protected version\n", "move main on GitHub");
  pr.github.scriptMergeable(1, "CONFLICTING");
  await pr.landing.tick("auto_merge");
  expect(resolversOf(pr.db, pr.work.id)).toHaveLength(1);
  return pr;
}

/** 盤面の外で閉じたと記録した PR #1 の根。下に未決着の修理 `child` が残る。 */
export async function closedPr(name: string) {
  const pr = await askedPr(name);
  const child = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  pr.github.scriptClosedOutside(1);
  await pr.landing.tick("outside_merge");
  return { ...pr, child };
}

export const MINUTE = 60_000;

/** 失敗が10分続いた2回の tick。 */
export async function failForTenMinutes({ landing, clock }: { landing: Landing; clock: FakeClock }, kind: "auto_merge" | "outside_merge" = "auto_merge") {
  await landing.tick(kind);
  await clock.advance(10 * MINUTE);
  await landing.tick(kind);
}

/** remote を待つ根の確かめ直し(ADR 0553 決定4)を、1分ごとに `minutes` 回。 */
export async function recheckFor({ clock, landing }: { clock: FakeClock; landing: Landing }, minutes: number) {
  for (let n = 0; n < minutes; n++) {
    await clock.advance(MINUTE);
    await landing.recheckRemote();
  }
}

/** 修理(`parentId` の付帯子)を盤面の経路で done にする: 拾い(lineage の帰り先から fork し、名前の場所は保護ブランチに休む)、
 *  task の checkout で `repair.txt` を commit し、完了の門が tip を名前の場所へ引く(ADR 0356 決定3)。後始末(解放の merge back)は
 *  まだ走っていない —— 走らせるのは `tearDownRepair`。着地の門は開いている。`ungated` なら完了の門を通さずに tip を置く —— `file` が門の拒む path のとき(ADR 0539 決定1)。 */
export async function settleRepairNotMergedBack(db: Db, clock: FakeClock, workspace: WorkspaceConfig, parentId: string, file = "repair.txt", { ungated = false } = {}) {
  const repair = attachUnsettledChild(db, clock, parentId);
  const place = await prepareAtPickup(db, workspace, repair);
  commitWork(place.path, file, "fixed\n");
  const tip = ungated ? placeUngatedTip(db, place, repair.id) : acceptWorkerTip(db, place, repair.id, clock.now(), "completion_gate").tip;
  completeAtGate(db, repair, tip, clock.now());
  return getTask(db, repair.id)!;
}

/** 根(`pr` なら収束が PR #1 を開いた `escalatedRoot`、でなければ PR の無い `doneRoot`)の下で、根の file を変える修理の merge back が conflict し、その
 *  解き手が `todo` のまま残る場面(ADR 0504 / #4689 の観測)。 */
export async function mergeBackResolverUnderRoot(name: string, { pr }: { pr: boolean }) {
  const scene = pr ? await escalatedRoot(name) : await doneRoot(name);
  const { workspace, db, clock, root } = scene;
  const repair = await settleRepairNotMergedBack(db, clock, workspace, root.id);
  await commitThroughTaskCheckout(db, clock, workspace, root, "repair.txt", "from the root\n");
  tearDownRepair(db, clock, workspace, repair);
  const [resolver] = resolversOf(db, root.id);
  expect(resolver?.status).toBe("todo");
  return { ...scene, repair, resolver: resolver! };
}

/** 根の着地の出口(ADR 0500)—— `content` は根の内容が盤面の外で保護ブランチに届く(収束はまだ読まない —— 読めば PR のある根は内容で、無い根は
 *  `nothing_to_land` で着地を終える)、`merged` は GitHub が PR #1 を merge commit で merge し、tick が観測して収束が着地を終える。 */
export async function endRootLanding(scene: Awaited<ReturnType<typeof doneRoot>>, exit: "content" | "merged") {
  const { workspace, db, clock, github, landing, root } = scene;
  if (exit === "content") {
    await squashTaskIntoOrigin(workspace, root.id);
    await refreshProtectedBranch(db, workspace, undefined, () => clock.now(), null);
    return;
  }
  await mergeOutside(workspace, github, root.id, "merge commit");
  await landing.tick("outside_merge");
  await landing.converge();
  expect(listEvents(db, root.id).map(({ kind }) => kind)).toContain("landing_finished");
}

/** 帰り先 `parent` と conflict する done の修理(`repair.txt`)—— 修理が分かれた後に `parent` のブランチが盤面の経路で同じ file を変える。
 *  この conflict に立った解き手を人間が cancel した後なので、収束の書く先の pass は運べず、受け手として作業台と question を立て、根の着地はその受け手を
 *  待つ(ADR 0492 決定3・4・8)。 */
export async function settleConflictingRepair(db: Db, clock: FakeClock, workspace: WorkspaceConfig, parent: Task) {
  const repair = await settleRepairNotMergedBack(db, clock, workspace, parent.id);
  await commitThroughTaskCheckout(db, clock, workspace, parent, "repair.txt", "from the root\n");
  fellMergeBackResolver(db, clock, parent.id, repair.id, ["repair.txt"]);
  return repair;
}

/** (書く先 `task/<parentId>`, 運ばれる側 `task/<carriedId>`) の conflict に立った解き手を人間が cancel した記録 —— 次の収束はその conflict に解き手を立て直さず、
 *  作業台と question を受け手に立てる(ADR 0492 決定8)。作業台の場面を述べるテストの前提。 */
export function fellMergeBackResolver(db: Db, clock: FakeClock, parentId: string, carriedId: string, conflicted: string[]): void {
  const mark = { target: `task/${parentId}`, counterpart: `refs/heads/task/${carriedId}` };
  const resolver = registerResolver(db, getTask(db, parentId)!, { mark, conflicted, prNumber: null }, clock.now());
  cancelTaskDirectly(db, resolver!, null, clock.now(), {}, "webui");
}

/** 書く先 `target` の受け手の作業台で人間が修理 `repair` を merge して解き、question に `take in` と答える(取り込みの回答、ADR 0492 決定6)。 */
export async function takeInConflictingRepair(db: Db, clock: FakeClock, workspace: WorkspaceConfig, workbenchBase: string, target: Task, repair: Task) {
  const workbench = realpathSync(workbenchPath(workbenchBase, { task: target.id }, `task/${repair.id}`));
  expect(() => git(workbench, "merge", `board/task/${repair.id}`)).toThrow();
  writeFileSync(join(workbench, "repair.txt"), "from the root\nfixed\n");
  git(workbench, "commit", "-am", `resolve task/${repair.id}`);
  return takeInReceiver({ db, clock, ws: workspace, base: workbenchBase }, openReceiver(db, { carried: `task/${repair.id}` })!.id);
}

/** `settleRepairNotMergedBack` の修理の後始末: 完了の後始末と同じ旗で解放し、後始末が突く収束の書く先の pass で帰り先へ運ぶ(ADR 0492 決定4)。 */
export function tearDownRepair(db: Db, clock: FakeClock, workspace: WorkspaceConfig, repair: Task) {
  releaseWorkspace(db, taskRunPlaceForBoard(db, repair, () => workspace), getTask(db, repair.id)!, clock.now(), true, undefined, undefined, true);
  deliverMergeBacksNow(db, workspace, clock.now());
}

// ADR 0240 決定4: workspace の quarantine の受理の検査は、内容が帰り先に届いていない done の work の merge back を
// やり直す。以下がこの検査を述べる唯一の場所(ADR 0107)。
export function answerWorkspaceQuarantine(
  { db, clock, workspace, landing, workbenchBase }: { db: Db; clock: FakeClock; workspace: WorkspaceConfig; landing: Landing; workbenchBase?: string },
  question: Task,
  pollNow: () => void = () => {},
  answer = "repaired by hand",
) {
  return submitAnswer(
    { db, pollNow, landing, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db, clock, workspace, workspacesDir: workbenchBase }) },
    getTask(db, question.id)!,
    [answer],
    undefined,
    () => clock.now(),
    "webui",
  );
}

export const head = (workspace: WorkspaceConfig) => git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD");

export const HUMAN_ANSWERER = { actorId: HUMAN_ACTOR_ID, origin: "webui" } as const;

/** 出元 repo のタスクブランチの先端 —— GitHub が報告する PR の head。 */
export const forkHead = (workspace: WorkspaceConfig, taskId: string) =>
  git(workspace.path, "ls-remote", "head-repo", `refs/heads/task/${taskId}`).split("\t")[0]!;

// ADR 0242 決定1: merge の門は GitHub が報告した head と比べる —— 盤面の checkout の写しは読まない
/** PR #1 の merge question に人間が「merge」と答える。 */
export function answerMergeQuestion({
  db,
  clock,
  github,
  workspace,
  githubAuth,
  landing = unusedLanding,
  workspacesDir,
}: { db: Db; clock: FakeClock; github: FakeGitHubClient; workspace: WorkspaceConfig; githubAuth?: GitHubAuth; landing?: Landing; workspacesDir?: string }) {
  const question = getTask(db, listBoard(db).find((q) => q.question_pending_merge_pr === 1)!.id)!;
  return submitAnswer(
    { db, pollNow: () => {}, landing, workspace, github, githubAuth, workspacesDir },
    question,
    ["merge"],
    undefined,
    () => clock.now(),
    "webui",
  );
}

/** PR #1 の開いている merge question。 */
export const openPrMergeQuestion = (db: Db) => listBoard(db).find((q) => q.question_pending_merge_pr === 1 && q.status === "todo");

/** PR #1 の開いている merge question の全部、列ごと。 */
export const askedMergeQuestions = (db: Db) =>
  listBoard(db).filter((q) => q.question_pending_merge_pr === 1 && q.status === "todo").map(({ id }) => getTask(db, id)!);

/** 人間の回答が PR の状態の読みで止まっている間に、遅い走査を1回終える。その間、答えている merge question `question` は開いたまま残る。回答の結果を返す。 */
export async function answerAcrossScan(c: { db: Db; github: FakeGitHubClient; landing: Landing; question: string }, answer: () => Promise<unknown>) {
  const window = awaitWindow();
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    const state = await read(ref);
    await window.hold();
    return state;
  });
  const answered = answer();
  answered.catch(() => {});
  await window.entered;
  await c.landing.tick("outside_merge");
  expect(openPrMergeQuestion(c.db)?.id).toBe(c.question);
  window.open();
  return answered;
}

/** PR #1 の開いている merge question に人間が「hold」と答える。答えた question を返す。 */
export async function answerHoldOnPr({ db, clock, landing, workspace, github }: { db: Db; clock: FakeClock; landing: Landing; workspace: WorkspaceConfig; github?: FakeGitHubClient }) {
  const question = getTask(db, openPrMergeQuestion(db)!.id)!;
  await submitAnswer({ db, pollNow: () => {}, landing, workspace, github }, question, ["hold"], undefined, () => clock.now(), "webui");
  return question;
}

/** `dropRepairOutsideBoard` の形を作業台の在る根で作る: 修理を merge back して収束が push した後、別の clone が PR のブランチを修理より前へ
 *  巻き戻す。 */
export async function droppedRepair(name: string) {
  const c = await pushedRoot(name, { pr: "recorded", merge: "auto_if_ci_green" });
  const repair = await settleRepairNotMergedBack(c.db, c.clock, c.workspace, c.work.id, "dropped.txt");
  tearDownRepair(c.db, c.clock, c.workspace, repair);
  await expect(convergeOn(c.landing, c.work.id)).resolves.toMatchObject({ kind: "landed", form: "open_pull_request_updated" });
  await c.clock.advance(5 * 60_000);
  (await outsideClone(c.workspace)).push(`${c.pushed}:refs/heads/${c.target}`);
  return { c, repair };
}

/** 盤面 DB の文のうち `fragment` を含むものを1回だけ落とす —— 着地の想定外の例外の題材。落ちたら元に戻す。 */
export function failPrepareOnce(db: Db, fragment: string, message: string): void {
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    if (!sql.includes(fragment)) return prepare(sql);
    spy.mockRestore();
    throw new Error(message);
  }) as typeof db.prepare);
}

/** What keeps the board from verifying the refs of a place that is not broken (ADR 0433 決定2, ADR 0545 決定2): from `arrange` to the end of the test,
 *  every comparison with the baseline fails for a reason that holds the last word. */
export const UNVERIFIED_REFS: [name: string, arrange: (db: Db) => unknown, reason: string][] = [
  ["型の無い失敗", (db) => {
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql === "SELECT ref_snapshot FROM workspace_state WHERE name = ?") throw new TypeError("a board bug");
      return prepare(sql);
    }) as typeof db.prepare);
    onTestFinished(() => void spy.mockRestore());
  }, "a board bug"],
  ["host の失敗", () => shimGit({ fails: ["for-each-ref --format=%(if)%(symref)%(then)symref=%(symref)%(else)%(objectname)%(end) %(refname)", "fatal: write error: No space left on device"] }), "the host is out of space"],
];

/** `breakPackedRefs` の checkout に当たった着地の拒否文 —— 読めない ref を言い、workspace の Quarantine を名指す(ADR 0403 決定4)。 */
export const unreadableRefsRefusal = (workspace: Pick<WorkspaceConfig, "name">) =>
  new RegExp(
    `^could not verify refs for workspace "${workspace.name}" before landing: git could not read a ref in .*not a packed ref\\); ` +
      `answer the quarantine question of workspace "${workspace.name}" before landing$`,
    "s",
  );

/** ref を読む git が exit 128 で落ちる checkout にする —— `rev-parse --verify --quiet` も「無い」(exit 1)とは答えない。 */
export const breakPackedRefs = (workspace: Pick<WorkspaceConfig, "path">) =>
  appendFileSync(join(workspace.path, ".git", "packed-refs"), "not a packed ref\n");

/** `breakPackedRefs` の行を取り除いて直す。 */
export function repairPackedRefs(workspace: Pick<WorkspaceConfig, "path">): void {
  const packed = join(workspace.path, ".git", "packed-refs");
  writeFileSync(packed, readFileSync(packed, "utf8").replace("not a packed ref\n", ""));
}

// ADR 0289 決定2: ローカル着地の merge 回答も同じ述語で拒み、比べる相手はローカルのタスクブランチ
/** purely-local の workspace で W を pickup して commit し、完了の後始末で休止位置へ戻し、収束が local merge question を立てた盤面。
 *  後始末を通すのは実経路の順(release → 次の pickup)—— 基準は切れないので、通さずに次を拾うと W のブランチを違反と読む(ADR 0351 決定2)。 */
export async function landLocally(name: string, beforeWork: (workspace: WorkspaceConfig) => void = () => {}) {
  const workspace = await makeWorkspace(name);
  beforeWork(workspace);
  const { db, clock } = await openBoard();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github: null });
  const work = landingWork(db, clock, workspace.name);
  const place = await prepareAtPickup(db, workspace, work);
  commitWork(place.path, "feature.txt", "ready\n");
  const done = finish(db, clock, work, acceptWorkerTip(db, place, work.id, clock.now(), "completion_gate").tip);
  releaseWorkspace(db, place, done, clock.now(), true, undefined, undefined, true);
  await expect(convergeOn(landing, work.id)).resolves.toMatchObject({ form: "local_merge_question" });
  const question = openLocalMergeQuestions(db, work.id)[0]!;
  // 作業台の基点 —— 解放と回答が同じものを読む
  const base = await tempDir("tidepool-task-checkouts-");
  return { workspace, db, clock, landing, work, question, base };
}

/** `workId` の開いている local merge question。 */
export function openLocalMergeQuestions(db: Db, workId: string) {
  return listBoard(db).filter((q) => q.question_pending_local_merge_task_id === workId && q.status === "todo");
}

export function answerLocalMerge(
  { db, clock, workspace, question, base }: Awaited<ReturnType<typeof landLocally>>,
  answer: "merge" | "hold" = "merge",
  answering: { id: string } = question,
) {
  return submitAnswer(
    { db, pollNow: () => {}, landing: unusedLanding, workspace, workspacesDir: base },
    getTask(db, answering.id)!,
    [answer],
    undefined,
    () => clock.now(),
    "webui",
  );
}

// ADR 0217 決定3: 着地の2点 — PR を開く時点と、無人 merge キューの PR に CI を読んだ後で行為する瞬間 — で
// profile が解決できなければ、ダイヤルを推測せず agent を quarantine に落とす。以下はこの判定を述べる唯一の場所(ADR 0107)。
export const unresolvable = (): AuthorityProfile => {
  throw new UnknownAgentError("tako");
};

export function agentQuarantines(db: Db) {
  return listBoard(db).filter((q) => q.question_quarantine_kind === "agent" && q.status === "todo");
}

/** 着地 question に人間が WebUI から merge と答える。 */
export function answerMerge(board: Db, clock: FakeClock, workspace: WorkspaceConfig, question: Task, workspacesDir?: string) {
  return submitAnswer(
    { db: board, pollNow: () => {}, landing: unusedLanding, workspace, workspacesDir },
    question,
    ["merge"],
    undefined,
    () => clock.now(),
    "webui",
  );
}

export function answerPromotion(
  board: Db,
  clock: FakeClock,
  landing: ReturnType<typeof createLanding>,
  workspace: WorkspaceConfig | undefined,
  question: { id: string },
  answer: "retry" | "abandon promotion" | "continue in a new PR" | "continue this work" | "drop this work",
  pollNow: () => void = () => {},
) {
  return submitAnswer(
    { db: board, pollNow, landing, workspace },
    getTask(board, question.id)!,
    [answer],
    undefined,
    () => clock.now(),
    "webui",
  );
}

export function openPromotionQuestions(board: Db, taskId: string) {
  return promotionFailures(board, taskId).filter((q) => q.status === "todo");
}

/** 盤面の外の書き手が名前の場所のブランチ `branch` に内容のある commit を積む(HEAD は保護ブランチへ戻す)。動かした先の sha を返す。 */
export function commitOutOfBand(workspace: WorkspaceConfig, branch: string): string {
  git(workspace.path, "checkout", branch);
  commitWork(workspace.path, "intruder.txt", "written outside the board\n");
  const moved = git(workspace.path, "rev-parse", "HEAD");
  git(workspace.path, "checkout", "main");
  return moved;
}

/** 保護ブランチの fetch の token の await で止まる盤面の身元 —— その間に名前の場所を動かす題材。 */
export function fetchHeldAtToken() {
  const window = awaitWindow();
  return { window, githubAuth: { ensureToken: () => window.hold(), env: () => process.env } as unknown as GitHubAuth };
}

/** The name `reef` registered for `old`'s checkout on the board that runs on `clock` (`repo:` only when `old` declares one): the registry, the doors' materials, and the resolver
 *  that reads it fresh. `remoteBacked` gives the registry a bare origin —— 書く扉の registry の refresh が `githubAuth` の token を await する盤面。 */
export async function registeredReef(old: WorkspaceConfig, clock: FakeClock, { remoteBacked = false } = {}) {
  const registryDir = await makeRegistry({ "workspaces.yaml": `reef:\n  path: ${old.path}\n${old.repo === undefined ? "" : `  repo: ${old.repo}\n`}` });
  const mode = remoteBacked ? ("remote-backed" as const) : ("purely-local" as const);
  if (remoteBacked) {
    const origin = await tempDir("tidepool-registry-remote-");
    git(origin, "init", "--bare", "-b", "main");
    git(registryDir, "remote", "add", "origin", origin);
    git(registryDir, "push", "-u", "origin", "main");
  }
  const admin = { registry: { dir: registryDir, mode, homeId: TEST_BOARD_HOME }, workspacesBaseDir: await tempDir("tidepool-ws-base-"), clock };
  const resolve = (name: string | null) => resolveExecutionWorkspace(loadRegistry(registryDir, mode), name ?? "reef", null, admin.workspacesBaseDir);
  return { registryDir, admin, resolve };
}

export type RegisteredReef = Awaited<ReturnType<typeof registeredReef>>;

/** 削除の扉の読み口を api.ts と同じ読み手で束ねる。`landing` が無い盤面では執行中の着地も無い。 */
export function deletionReaders(db: Db, resolve: WorkspaceResolver | undefined, landing?: Pick<Landing, "isMarked" | "landingRootIn">): WorkspaceDeletionReferences {
  return {
    countUnsettledTasks: (name, options) => countUnsettledTasksReferencing(db, "workspace", name, options),
    listAwaitingLandingTaskIds: (name) => taskIdsAwaitingLandingInWorkspace(db, resolve, name),
    listUnpushedPrRootIds: (name) => prRootIdsWithUnpushedContentInWorkspace(db, resolve, name),
    listLandingInProgressTaskIds: (name) => (landing ? taskIdsBeingLandedInWorkspace(db, landing, name) : []),
    listMergedPrRootIdsWithUnfinishedLanding: (name) => mergedPrRootIdsWithUnfinishedLandingInWorkspace(db, name),
    listPrRootIdsLackingUnpushedContent: (name) => prRootIdsWithUnpushedContentInWorkspace(db, resolve, name, { declined: true }),
  };
}

/** `reef` に登録した checkout で PR #1 を開いた根と、その下で merge back まで済んで収束が push した done の子。`door` は本物の読み口で削除の扉を叩く。 */
export async function reefWithPrRootAndChild(merge: "external" | "escalate" = "external") {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeLandingWorkspace("reef-old");
  const reef = await registeredReef(old, clock);
  giveHeadRepo(db, reef, old.head_repo!);
  const github = new FakeGitHubClient();
  const workspace = reef.resolve("reef");
  const work = landingWork(db, clock, "reef");
  await commitThroughTaskCheckout(db, clock, workspace, work, "feature.txt", "ready\n");
  const root = finish(db, clock, work);
  const head = pushPrHead(github, workspace, root.id, 1);
  recordPrOpenedOutsideConvergence(db, root, 1, clock.now(), { authority: { merge }, head, workspace });
  const landing = createLanding({ defaultAgentName: "tako", db, clock, resolveWorkspace: reef.resolve, github });
  const child = await settleRepairNotMergedBack(db, clock, workspace, root.id);
  tearDownRepair(db, clock, workspace, child);
  await landing.converge();
  const door = (confirm = true) => deleteWorkspace({ name: "reef", confirm }, { ...reef.admin, db, ...deletionReaders(db, reef.resolve, landing) });
  return { db, clock, reef, workspace, github, landing, root, child: getTask(db, child.id)!, door };
}

/** 削除の扉 → 登録の扉(register)で `reef` を `moved` の checkout に登録し直す —— 扉は checkout の origin から `repo:` を書く。`between` は
 *  削除の後・登録の前の人間の手(checkout の origin を向け替えるなど)。`moved` が出元 repo を持てば `giveHeadRepo` で足す。`landing` は
 *  扉が執行中の着地を読む盤面の収束。 */
export async function reRegister(db: Db, reef: RegisteredReef, moved: WorkspaceConfig, between = () => {}, landing?: Landing): Promise<void> {
  await deleteWorkspace({ name: "reef", confirm: true }, { ...reef.admin, db, ...deletionReaders(db, reef.resolve, landing) });
  between();
  await createWorkspace({ name: "reef", mode: "register", path: moved.path, confirm: true }, { ...reef.admin, db });
  expect(reef.resolve("reef").repo).toBe(moved.repo);
  if (moved.head_repo !== undefined) giveHeadRepo(db, reef, moved.head_repo);
}

/** `reefWithPrRootAndChild` の checkout の fresh clone(タスクブランチを持たない)に、削除の扉 → 登録の扉で `reef` を登録し直す。 */
export async function reRegisterOnFreshClone(c: Pick<Awaited<ReturnType<typeof reefWithPrRootAndChild>>, "db" | "reef" | "workspace" | "landing">) {
  const old = c.workspace;
  const path = await tempDir("tidepool-reef-fresh-");
  git(path, "clone", "--quiet", old.repo!, ".");
  git(path, "remote", "add", "head-repo", old.head_repo!);
  await reRegister(c.db, c.reef, { ...old, path }, () => rmSync(old.path, { recursive: true, force: true }), c.landing);
  return c.reef.resolve("reef");
}

/** `tasks` の status を `run` の間だけ cancelled にする —— 削除の扉は未決着の task を拒む(ADR 0087 決定2、#3372)ので、それを残して削除した
 *  盤面は扉を通っては作れない。その形の下の床を言う題材である。 */
export async function withTasksSetAside<T>(db: Db, tasks: Task[], run: () => Promise<T>): Promise<T> {
  const updateStatus = db.prepare("UPDATE tasks SET status = ? WHERE id = ?");
  for (const task of tasks) updateStatus.run("cancelled", task.id);
  try {
    return await run();
  } finally {
    // 決着済みの行は trigger が戻させない(ADR 0304)ので、戻す間だけ外す
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'tasks_settled_status_kept'").get() as { sql: string };
    db.exec("DROP TRIGGER tasks_settled_status_kept");
    for (const task of tasks) updateStatus.run(task.status, task.id);
    db.exec(sql);
  }
}

/** 削除の扉を通らずに `name`(既定 `reef`)を `moved` の checkout に登録し直す —— registry の entry の削除の commit と workspace の状態の行を
 *  扉の外で消し、登録の扉で登録する。production は届かない形で、base repo の食い違いの止まり(ADR 0399 決定5)の床だけを言う題材である:
 *  削除の扉は名前に残る完了 task の着地を終え(ADR 0421 決定1)、`repo:` の手編集は名前の門が workspace の Quarantine で止める。`between` は
 *  `reRegister` と同じ。`doors` は登録の扉に足す読み口。`moved` が出元 repo を持てば `giveHeadRepo` で足す(`reef` だけ)。 */
export async function reDeclareOutsideDoor(
  db: Db,
  reef: Pick<RegisteredReef, "registryDir" | "admin" | "resolve">,
  moved: Pick<WorkspaceConfig, "path" | "repo" | "head_repo">,
  { name = "reef", between = () => {}, doors = {} }: { name?: string; between?: () => void; doors?: Partial<Parameters<typeof createWorkspace>[1]> } = {},
): Promise<void> {
  commitWorkspaceDeletion(reef.registryDir, name);
  dropWorkspaceState(db, name);
  between();
  await createWorkspace({ name, mode: "register", path: moved.path, confirm: true }, { ...reef.admin, db, ...doors });
  if ("repo" in moved) expect(reef.resolve(name).repo).toBe(moved.repo);
  if (moved.head_repo !== undefined) giveHeadRepo(db, reef as RegisteredReef, moved.head_repo);
}

/** `reef` に出元 repo を足す。設定の扉(updateWorkspace)は GitHub の owner/name しか受けず fixture の local path を通せないので、扉が書く
 *  もの —— 覚えた値の予告・registry の宣言・畳み・覚えた値の確かめ —— を扉の順で置く(checkout の remote は fixture が置いた)。 */
export function giveHeadRepo(db: Db, reef: RegisteredReef, headRepo: string): void {
  announceHeadRepo(db, reef.resolve("reef"), { repo: headRepo, id: fixtureHeadRepoId(headRepo) });
  setWorkspaceEntry(reef.registryDir, "reef", "head_repo", headRepo);
  assertRememberedHeadRepo(db, reef.resolve("reef"), new Date());
}
