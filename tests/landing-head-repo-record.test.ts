import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { DomainError } from "../src/domain-error.js";
import { GitHubAuth } from "../src/github-auth.js";
import { submitAnswer } from "../src/human-verbs.js";
import { blockingRootOf, createLanding, landingState, rootPrOutcome, writePrOutcome } from "../src/landing.js";
import { openQuarantineQuestion } from "../src/quarantine.js";
import type { MergeDial } from "../src/registry.js";
import { loadRegistry } from "../src/registry.js";
import { getTask, listBoard, nextSlotTask, recordPrOpened } from "../src/tasks.js";
import { declaredRepoDisagreement, resolveExecutionWorkspace } from "../src/workspace.js";
import { createWorkspace, deleteWorkspace, HeadRepoTaskBranchesNotSentError, publishWorkspace, updateWorkspace } from "../src/workspace-create.js";
import { issuedToken, startFakeBroker } from "./fake-broker.js";
import { awaitWindow, FakeGitHubClient } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, makeRemoteBackedWorkspace, makeWorkspace, shimGit } from "./harness.js";
import { attachUnsettledChild, boardEvents, commitThroughTaskCheckout, convergeOn, deletionReaders, finish, landingWork, openBoard, profile, promotionFailures, reDeclareOutsideDoor, UNVERIFIED_REFS } from "./landing-fixture.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// ADR 0399 決定1・3・5: 根は最初に `task/<id>` を出元 repo へ push して届いたときにその出元 repo を記録し、PR を扱う所で今の宣言の出元 repo と
// 比べる。出元 repo の足し替えは設定の扉(updateWorkspace)を通す —— 扉は GitHub の owner/name しか受けないので、盤面が組む網の行き先を
// shim で手元の bare へ回す(spec #3595 の振る舞い 8)。

const REPO = "https://github.com/acme/lagoon.git";

/** `lagoon`(宣言の repo は GitHub の acme/lagoon)に、done の根を1つ持つ盤面。`setHeadRepo` は設定の扉で出元 repo を足し替える。 */
async function lagoonWithDoneRoot(merge?: MergeDial) {
  const { db, clock } = await openBoard();
  const { workspace: checkout } = await makeRemoteBackedWorkspace("lagoon");
  const origin = checkout.repo!;
  git(checkout.path, "remote", "set-url", "origin", REPO);
  const registryDir = await makeRegistry({ "workspaces.yaml": `lagoon:\n  path: ${JSON.stringify(checkout.path)}\n  repo: ${REPO}\n` });
  git(registryDir, "branch", "-M", "main");
  const broker = await startFakeBroker((request) => issuedToken(`token-for-${request.repo}`));
  onTestFinished(() => broker.close());
  const tokenFile = join(await tempDir("tidepool-token-"), "token");
  await writeFile(tokenFile, "gho_test\n");
  await chmod(tokenFile, 0o600);
  const githubAuth = new GitHubAuth(tokenFile, broker.url);
  const github = new FakeGitHubClient();
  // the fake reads a PR's base only from a declared repo on disk; this one is GitHub's, which the shim routes to `origin`
  const read = github.getPullRequestState.bind(github);
  github.getPullRequestState = async (ref) => {
    const state = await read(ref);
    return state.base ? state : { ...state, base: { branch: "main", sha: git(origin, "rev-parse", "main") } };
  };
  const admin = { registry: { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME }, workspacesBaseDir: await tempDir("tidepool-ws-base-") };
  const resolve = () => resolveExecutionWorkspace(loadRegistry(registryDir, "purely-local"), "lagoon", null, admin.workspacesBaseDir);
  await shimGit({ route: [REPO, origin] });
  const forks: Record<string, string> = {};
  /** `rejecting` の出元 repo は push を拒む(GitHub が拒む push の形)。扉の写しも拒まれるが、宣言は残る(issue #3563)。 */
  const setHeadRepo = async (fullName: string, { rejecting = false } = {}) => {
    if (!(fullName in forks)) {
      forks[fullName] = await tempDir("tidepool-fork-");
      git(forks[fullName], "clone", "--quiet", "--bare", origin, ".");
      if (rejecting) {
        const hook = join(forks[fullName], "hooks", "pre-receive");
        await writeFile(hook, "#!/bin/sh\necho denied >&2\nexit 1\n");
        await chmod(hook, 0o755);
      }
      await shimGit({ route: [`https://github.com/${fullName}.git`, forks[fullName]] });
      github.scriptRepositoryIdAndParent(fullName, "acme/lagoon");
    }
    await updateWorkspace({ name: "lagoon", head_repo: fullName, confirm: true }, { ...admin, db, github, githubAuth, clock }).catch((error: Error) => {
      if (!(rejecting && error instanceof HeadRepoTaskBranchesNotSentError)) throw error;
    });
  };
  const boot = (pickupIdle?: () => Promise<void>) => createLanding({ pickupIdle, defaultAgentName: "tako", db, clock, resolveWorkspace: resolve, github, githubAuth, resolveAuthority: merge && (() => profile(merge)) });
  const landing = boot();
  const work = landingWork(db, clock, "lagoon");
  await commitThroughTaskCheckout(db, clock, resolve(), work, "feature.txt", "ready\n");
  const root = finish(db, clock, work);
  const forkBranch = (fullName: string) => git(forks[fullName]!, "for-each-ref", "--format=%(objectname)", `refs/heads/task/${root.id}`);
  const answer = (option: "merge" | "hold") => {
    const question = listBoard(db).find((task) => task.status === "todo" && task.question_pending_merge_task_id === root.id)!;
    return submitAnswer(
      { db, pollNow: () => {}, landing, resolveWorkspace: resolve, github, workspacesDir: join(admin.workspacesBaseDir, "workbenches") },
      getTask(db, question.id)!, [option], undefined, () => clock.now(), "webui",
    );
  };
  return { db, clock, github, landing, boot, resolve, root, setHeadRepo, forkBranch, answer };
}

/** 根だけが、出元 repo の記録 acme/fork と今の宣言 another/fork を名指す PR 昇格失敗の question を1枚持つ(ADR 0399 決定5)。 */
const expectStoppedNamingBoth = (db: Parameters<typeof promotionFailures>[0], rootId: string) => {
  const [failure, ...rest] = promotionFailures(db, rootId);
  expect(rest).toEqual([]);
  expect(failure?.purpose).toContain("pushed to head repo acme/fork");
  expect(failure?.purpose).toContain("now declares head repo another/fork");
};

it("古い出元 repo に push して PR を開いた根は、扉で出元 repo を差し替えると、新しい出元 repo へ push せず記録と今の宣言を名指して止まる", async () => {
  const { db, clock, github, landing, resolve, root, setHeadRepo, forkBranch } = await lagoonWithDoneRoot();
  await setHeadRepo("acme/fork");
  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ form: "pull_request_opened", prNumber: 1 });
  await commitThroughTaskCheckout(db, clock, resolve(), root, "repair.txt", "repair\n");
  await setHeadRepo("another/fork");
  const mirrored = forkBranch("another/fork");

  await landing.converge();

  expect(github.pushes).toEqual([]);
  expect(forkBranch("another/fork")).toBe(mirrored);
  expectStoppedNamingBoth(db, root.id);
  expect(openQuarantineQuestion(db, "workspace", "lagoon")).toBeUndefined();
});

// 扉の写し(sendTaskBranches)は記録を書かない —— 写されただけで PR の無い根は、出元 repo を作り直しても止まらない(spec #3595 の user story 15)
it("出元 repo へ写されただけでまだ push していない根は、扉で出元 repo を差し替えても止まらず、新しい出元 repo へ push して PR を開く", async () => {
  const { db, github, landing, resolve, root, setHeadRepo, forkBranch } = await lagoonWithDoneRoot();
  await setHeadRepo("acme/fork");
  await setHeadRepo("another/fork");

  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ form: "pull_request_opened", prNumber: 1 });

  expect(forkBranch("another/fork")).toBe(git(resolve().path, "rev-parse", `task/${root.id}`));
  expect(github.requests.map(({ branch }) => branch)).toEqual([`task/${root.id}`]);
  expect(promotionFailures(db, root.id)).toEqual([]);
});

// fail-closed: 記録の書き漏れで守りが外れない。PR の記録は収束の外で刻む —— 盤面の経路は PR の前に必ず push して記録を書く
it.each([
  ["出元 repo を宣言している", true, "declares head repo acme/fork"],
  ["出元 repo を宣言していない", false, "declares no head repo"],
] as const)("PR を記録しているのに出元 repo の記録が無い根は、%s名前でも PR を読まずに止まる", async (_, declared, declares) => {
  const { db, clock, github, landing, root, setHeadRepo } = await lagoonWithDoneRoot();
  if (declared) await setHeadRepo("acme/fork");
  recordPrOpened(db, root, 1, "f".repeat(40), clock.now(), { merge: "external" }, undefined);

  await landing.converge();

  expect([github.stateChecks, github.pushes, github.requests]).toEqual([[], [], []]);
  const [failure, ...rest] = promotionFailures(db, root.id);
  expect(rest).toEqual([]);
  expect(failure?.purpose).toContain("the board has no record of the head repo its PR #1 was pushed from");
  expect(failure?.purpose).toContain(`now ${declares}`);
});

/** 出元 repo acme/fork へ push して PR #1 を開いた根(merge dial は `merge`)を残し、扉で出元 repo を another/fork へ差し替えた盤面。 */
async function prOnReplacedFork(merge: MergeDial) {
  const board = await lagoonWithDoneRoot(merge);
  await board.setHeadRepo("acme/fork");
  await expect(convergeOn(board.landing, board.root.id)).resolves.toMatchObject({ prNumber: 1 });
  await board.setHeadRepo("another/fork");
  return board;
}

// ADR 0399 決定3: 比べる所は根を運ぶ所だけでなく PR を読む所・merge する所の全部(#3600 と同じ場所)
it("無人 merge の tick は、出元 repo を差し替えた後の PR を読まずに、記録と今の宣言を名指して根を止める", async () => {
  const { db, github, landing, root } = await prOnReplacedFork("auto_if_ci_green");

  await landing.tick("auto_merge");

  expect([github.ciChecks, github.merged]).toEqual([[], []]);
  expect(rootPrOutcome(db, root.id)).toBeNull();
  expectStoppedNamingBoth(db, root.id);
});

it("外の merge の tick は、出元 repo を差し替えた後の PR を読まずに、記録と今の宣言を名指して根を止める", async () => {
  const { db, github, landing, root } = await prOnReplacedFork("escalate");
  const before = github.stateChecks.length;

  await landing.tick("outside_merge");

  expect(github.stateChecks).toHaveLength(before);
  expect(rootPrOutcome(db, root.id)).toBeNull();
  expectStoppedNamingBoth(db, root.id);
});

it("無人 merge の観測は、出元 repo を差し替えた後の PR を読まずに、記録と今の宣言を名指して根を止める", async () => {
  const { db, github, landing, root } = await prOnReplacedFork("auto_if_ci_green");
  const before = github.stateChecks.length;

  await landing.observeAutoMergeOutcomes("tako");

  expect(github.stateChecks).toHaveLength(before);
  expect(rootPrOutcome(db, root.id)).toBeNull();
  expectStoppedNamingBoth(db, root.id);
});

it("出元 repo を差し替えた後の merge の回答は、PR を読む前に記録と今の宣言を名指して拒み、hold は受ける(ADR 0394 決定5)", async () => {
  const { db, github, root, answer } = await prOnReplacedFork("escalate");
  const before = github.stateChecks.length;

  const refusal = await answer("merge").catch((error: Error) => error);

  expect(refusal).toBeInstanceOf(DomainError);
  expect((refusal as Error).message).toContain("pushed to head repo acme/fork");
  expect((refusal as Error).message).toContain("now declares head repo another/fork");
  expect(github.stateChecks).toHaveLength(before);
  expect([github.ciChecks, github.merged]).toEqual([[], []]);

  const held = await answer("hold");

  expect(getTask(db, held.id)?.status).toBe("done");
  expect(boardEvents(db, root.id, "landing_declined")).toHaveLength(1);
  expect(rootPrOutcome(db, root.id)).toBeNull();
});

// ADR 0399 Status 追記: 記録は push が届いた後に書く —— 届かなかった push は出元 repo に何も置かないので、差し替えで止める理由が無い
it("出元 repo への最初の push が拒まれた根は、扉で出元 repo を差し替えると、retry で新しい出元 repo へ push して PR を開く", async () => {
  const { db, clock, github, landing, resolve, root, setHeadRepo, forkBranch } = await lagoonWithDoneRoot();
  await setHeadRepo("acme/fork", { rejecting: true });
  await landing.converge();
  expect(forkBranch("acme/fork")).toBe("");
  await setHeadRepo("another/fork");
  const [question, ...rest] = promotionFailures(db, root.id);
  expect(rest).toEqual([]);

  await submitAnswer({ db, pollNow: () => {}, landing, resolveWorkspace: resolve, github }, getTask(db, question!.id)!, ["retry"], undefined, () => clock.now(), "webui");

  expect(github.requests.map(({ branch }) => branch)).toEqual([`task/${root.id}`]);
  expect(forkBranch("another/fork")).toBe(git(resolve().path, "rev-parse", `task/${root.id}`));
  expect(getTask(db, root.id)?.pr_number).toBe(1);
});

// 記録は最初の push が届いたときに書かれ、上書きされない —— PR の作成に落ちた根も記録を持ち、差し替えを重ねても最初の出元 repo を名指す
it("PR の作成に落ちても出元 repo へ push した根は記録を持ち、出元 repo を2度差し替えた後の retry は最初の出元 repo を名指して拒まれる", async () => {
  const { db, clock, github, landing, resolve, root, setHeadRepo } = await lagoonWithDoneRoot();
  await setHeadRepo("acme/fork");
  github.scriptFailure(new Error("PR creation unavailable"));
  await landing.converge();
  github.scriptFailure(null);
  await setHeadRepo("another/fork");
  await setHeadRepo("third/fork");
  const [question] = promotionFailures(db, root.id);

  const refusal = await submitAnswer({ db, pollNow: () => {}, landing, resolveWorkspace: resolve, github }, getTask(db, question!.id)!, ["retry"], undefined, () => clock.now(), "webui")
    .catch((error: Error) => error);

  expect((refusal as Error).message).toContain("pushed to head repo acme/fork");
  expect((refusal as Error).message).toContain("now declares head repo third/fork");
  expect(github.requests).toHaveLength(1);
});

// ADR 0399 決定5・6: 出元 repo の食い違いで止まった PR のある根にも「この根の着地を終える」を出す(#3604 のコメント)
it("出元 repo の食い違いで止まった PR のある根は「end landing」で着地を終え、下の子は閉じた根の子と同じく塞がれる(ADR 0265 決定6)", async () => {
  const { db, clock, github, landing, resolve, root } = await prOnReplacedFork("escalate");
  const child = attachUnsettledChild(db, clock, root.id);
  await landing.tick("outside_merge");
  const [failure] = promotionFailures(db, root.id);
  expect(failure?.question_items?.[0]?.options).toEqual(["retry", "end landing"]);
  expect(blockingRootOf(db, resolve)(child)).toBeNull();

  await submitAnswer({ db, pollNow: () => {}, landing, resolveWorkspace: resolve, github }, getTask(db, failure!.id)!, ["end landing"], undefined, () => clock.now(), "webui");

  expect(landingState(db, getTask(db, root.id)!)).toBe("pr_left");
  expect(blockingRootOf(db, resolve)(child)).toEqual({ task_id: root.id, pr_number: 1, kind: "landing_ended" });
  expect(nextSlotTask(db, "lagoon", undefined, undefined, undefined, undefined, blockingRootOf(db, resolve))).toBeUndefined();
});

it("収束が出元 repo の食い違いで止めた PR の根の question も、断念を出さず retry と「end landing」だけを出す(ADR 0399 決定5)", async () => {
  const { db, clock, landing, resolve, root, setHeadRepo } = await lagoonWithDoneRoot();
  await setHeadRepo("acme/fork");
  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ prNumber: 1 });
  await commitThroughTaskCheckout(db, clock, resolve(), root, "repair.txt", "repair\n");
  await setHeadRepo("another/fork");

  await landing.converge();

  expectStoppedNamingBoth(db, root.id);
  expect(promotionFailures(db, root.id)[0]?.question_items?.[0]?.options).toEqual(["retry", "end landing"]);
});

/** hold した PR #1 を持ち、出元 repo を acme/fork から another/fork へ差し替えた根 —— 収束は食い違いを問うかを、hold した内容と比べて決める。 */
async function heldPrOnReplacedFork() {
  const board = await lagoonWithDoneRoot("escalate");
  await board.setHeadRepo("acme/fork");
  await expect(convergeOn(board.landing, board.root.id)).resolves.toMatchObject({ prNumber: 1 });
  await board.answer("hold");
  await board.setHeadRepo("another/fork");
  return board;
}

// ADR 0419 決定6: することの無い根に問わない —— PR の hold が効き、盤面が運ぶ内容が変わっていなければ、食い違っていても収束は黙って通り過ぎる
it("hold した PR の根は、出元 repo を差し替えても内容が hold の時のままなら収束に問われず、修理が載れば断念を出さずに止まる", async () => {
  const { db, clock, landing, resolve, root } = await heldPrOnReplacedFork();

  await expect(landing.converge()).resolves.toEqual([]);

  expect(promotionFailures(db, root.id)).toEqual([]);

  await commitThroughTaskCheckout(db, clock, resolve(), root, "repair.txt", "repair\n");
  await landing.converge();

  expectStoppedNamingBoth(db, root.id);
  expect(promotionFailures(db, root.id)[0]?.question_items?.[0]?.options).toEqual(["retry", "end landing"]);
});

// ADR 0419 決定1 / ADR 0545 決定2
it.each(UNVERIFIED_REFS)("hold した PR の根の食い違いは、ref が%sで比べられなくても、両方の repo を名指し、断念を出さない1枚の question で止まる", async (_, arrange) => {
  const { db, landing, root } = await heldPrOnReplacedFork();
  await arrange(db);

  await convergeOn(landing, root.id);

  expectStoppedNamingBoth(db, root.id);
  expect(promotionFailures(db, root.id)).toEqual([expect.objectContaining({ question_pr_promotion_repo_mismatch: 1 })]);
  expect(promotionFailures(db, root.id)[0]?.question_items?.[0]?.options).toEqual(["retry", "end landing"]);
  expect(openQuarantineQuestion(db, "workspace", "lagoon")).toBeUndefined();
});

// ADR 0241 決定6
it("hold した PR の根の食い違いは、ref の比較が workspace を止めれば、その Quarantine に任せて question を立てない", async () => {
  const { db, landing, resolve, root } = await heldPrOnReplacedFork();
  git(resolve().path, "tag", "intruder");

  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ kind: "quarantined" });

  expect(promotionFailures(db, root.id)).toEqual([]);
  expect(openQuarantineQuestion(db, "workspace", "lagoon")).toBeDefined();
});

it("昇格を断念した PR の根は、出元 repo を差し替えても内容が断念の時のままなら収束に問われず、修理が載れば断念を出さずに止まる", async () => {
  const { db, clock, github, landing, resolve, root, setHeadRepo } = await lagoonWithDoneRoot("escalate");
  await setHeadRepo("acme/fork");
  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ prNumber: 1 });
  await commitThroughTaskCheckout(db, clock, resolve(), root, "first.txt", "first\n");
  vi.spyOn(github, "preparePush").mockRejectedValueOnce(new Error("push refused"));
  await landing.converge();
  const [failure] = promotionFailures(db, root.id);
  await submitAnswer({ db, pollNow: () => {}, landing, resolveWorkspace: resolve, github }, getTask(db, failure!.id)!, ["abandon promotion"], undefined, () => clock.now(), "webui");
  await setHeadRepo("another/fork");

  await expect(landing.converge()).resolves.toEqual([]);

  expect(promotionFailures(db, root.id).filter(({ status }) => status === "todo")).toEqual([]);

  await commitThroughTaskCheckout(db, clock, resolve(), root, "repair.txt", "repair\n");
  await landing.converge();

  const [asked, ...rest] = promotionFailures(db, root.id).filter(({ status }) => status === "todo");
  expect(rest).toEqual([]);
  expect(asked?.purpose).toContain("now declares head repo another/fork");
  expect(asked?.question_items?.[0]?.options).toEqual(["retry", "end landing"]);
});

it("出元 repo へ push の届いていない根の昇格失敗の question は retry と断念だけを出し、「end landing」を受けない(ADR 0431 決定2)", async () => {
  const { db, clock, github, landing, resolve, root, setHeadRepo } = await lagoonWithDoneRoot();
  await setHeadRepo("acme/fork", { rejecting: true });
  await landing.converge();
  const [failure] = promotionFailures(db, root.id);
  expect(failure?.question_items?.[0]?.options).toEqual(["retry", "abandon promotion"]);

  await expect(
    submitAnswer({ db, pollNow: () => {}, landing, resolveWorkspace: resolve, github }, getTask(db, failure!.id)!, ["end landing"], undefined, () => clock.now(), "webui"),
  ).rejects.toThrow(DomainError);

  expect(boardEvents(db, root.id, "landing_ended_pr_left")).toEqual([]);
  expect(getTask(db, failure!.id)?.status).toBe("todo");
});

// ADR 0431: PR 番号の無い根でも、出元 repo へ push していれば PR を持ちうる

/** 出元 repo acme/fork へ push して GitHub に PR #1 を作り、番号を記録する前に盤面が落ちた根と、起こし直した盤面。 */
async function crashedBeforeRecordingPr() {
  const board = await lagoonWithDoneRoot();
  const { db, github, root } = board;
  await board.setHeadRepo("acme/fork");
  const window = holdCreated(github);
  void board.landing.converge();
  await window.entered;
  expect(getTask(db, root.id)?.pr_number).toBeNull();
  return { ...board, landing: board.boot() };
}

/** `lagoonWithDoneRoot` の根の、開いている昇格失敗の question に答える。 */
function answerFailure({ db, clock, landing, resolve, root }: Pick<Awaited<ReturnType<typeof lagoonWithDoneRoot>>, "db" | "clock" | "landing" | "resolve" | "root">, option: string) {
  const question = promotionFailures(db, root.id).find(({ status }) => status === "todo")!;
  return submitAnswer({ db, pollNow: () => {}, landing, resolveWorkspace: resolve }, getTask(db, question.id)!, [option], undefined, () => clock.now(), "webui");
}

const failureOptions = (db: Parameters<typeof promotionFailures>[0], rootId: string) => promotionFailures(db, rootId).map((task) => task.question_items?.[0]?.options);

it("PR を作って番号を記録する前に盤面が落ちた根が出元 repo の食い違いで止まると、question は断念を出さず retry と「end landing」だけを出す", async () => {
  const { db, landing, root, setHeadRepo } = await crashedBeforeRecordingPr();
  await setHeadRepo("another/fork");

  await landing.converge();

  expectStoppedNamingBoth(db, root.id);
  expect(failureOptions(db, root.id)).toEqual([["retry", "end landing"]]);
});

/** 出元 repo acme/fork へ push は届き、PR の作成の要求が失敗と報告された根。`opened` なら GitHub は PR #1 を作っている。 */
async function creationReportedFailed({ opened = false } = {}) {
  const board = await lagoonWithDoneRoot();
  await board.setHeadRepo("acme/fork");
  if (opened) board.github.scriptPullRequestOnBranch(`task/${board.root.id}`, 1, "acme/fork");
  const find = board.github.findPullRequestByHead.bind(board.github);
  // 作る前の探索の時点では、PR はまだ無い
  board.github.findPullRequestByHead = async () => null;
  board.github.scriptFailure(new Error("PR creation unavailable"));
  await board.landing.converge();
  board.github.scriptFailure(null);
  board.github.findPullRequestByHead = find;
  return board;
}

it("出元 repo へ push した根が食い違い以外の失敗で止まると、PR 番号が無くても question は断念も「end landing」も出す", async () => {
  const { db, root } = await creationReportedFailed();

  expect(failureOptions(db, root.id)).toEqual([["retry", "abandon promotion", "end landing"]]);
});

it("PR 番号の無い根の断念は、タスクブランチに開いた PR が見つかれば retry を名指して拒まれ、その retry が PR を記録する", async () => {
  const board = await creationReportedFailed({ opened: true });
  const { db, root } = board;

  const refusal = await answerFailure(board, "abandon promotion").catch((error: Error) => error);

  expect(refusal).toBeInstanceOf(DomainError);
  expect((refusal as Error).message).toMatch(/PR #1 .*Answer `retry`/);
  expect(boardEvents(db, root.id, "landing_declined")).toEqual([]);
  expect(promotionFailures(db, root.id).map(({ status }) => status)).toEqual(["todo"]);

  await answerFailure(board, "retry");

  expect(getTask(db, root.id)?.pr_number).toBe(1);
});

it("PR 番号の無い根の断念は、GitHub で PR を探せなければ retry を名指して拒まれる", async () => {
  const board = await creationReportedFailed();
  board.github.findPullRequestByHead = async () => {
    throw new Error("HTTP 502");
  };

  await expect(answerFailure(board, "abandon promotion")).rejects.toThrow(/HTTP 502\. Answer `retry`/);

  expect(boardEvents(board.db, board.root.id, "landing_declined")).toEqual([]);
  expect(promotionFailures(board.db, board.root.id).map(({ status }) => status)).toEqual(["todo"]);
});

it("PR 番号の無い根の断念は、タスクブランチに PR が無いと確かめられれば受けられる", async () => {
  const board = await creationReportedFailed();

  await answerFailure(board, "abandon promotion");

  expect(boardEvents(board.db, board.root.id, "landing_declined")).toHaveLength(1);
  expect(promotionFailures(board.db, board.root.id)).toEqual([]);
});

// ADR 0236 決定2: 探索の答えは、収束がその間に PR を作れば古くなる
it("PR 番号の無い根の断念は、PR を探す間は根に処理中の印を持ち、印の付いた根では拒まれる", async () => {
  const board = await creationReportedFailed();
  const release = board.landing.takeInFlightMark(board.root.id)!;
  await expect(answerFailure(board, "abandon promotion")).rejects.toThrow("answer again in a moment");
  release();
  const window = holdFind(board.github);

  const answering = answerFailure(board, "abandon promotion");
  await window.entered;
  expect(board.landing.isMarked(board.root.id)).toBe(true);
  window.open();
  await answering;

  expect(board.landing.isMarked(board.root.id)).toBe(false);
});

it("PR を探す間に出元 repo を差し替えられた根の断念は、答える時点の食い違いを名指して拒まれる", async () => {
  const board = await creationReportedFailed();
  const window = holdFind(board.github);

  const answering = answerFailure(board, "abandon promotion").catch((error: Error) => error);
  await window.entered;
  await board.setHeadRepo("another/fork");
  window.open();

  expect((await answering as Error).message).toMatch(/pushed to head repo acme\/fork.*Answer `retry`/);
  expect(boardEvents(board.db, board.root.id, "landing_declined")).toEqual([]);
});

/** push が拒まれ、出元 repo も PR 番号も記録せずに `[retry, 断念]` の question が立った根。 */
async function pushRejected() {
  const board = await lagoonWithDoneRoot();
  await board.setHeadRepo("acme/fork");
  board.github.scriptPushFailure(new Error("push rejected"));
  await board.landing.converge();
  board.github.scriptPushFailure(null);
  expect(failureOptions(board.db, board.root.id)).toEqual([["retry", "abandon promotion"]]);
  return board;
}

/** push が拒まれて `[retry, 断念]` で立った question を開いたまま、`retry` の収束が PR #1 を作った根。`recorded` でなければ番号を記録する前に
 *  盤面が落ちている。 */
async function openedAfterQuestion({ recorded }: { recorded: boolean }) {
  const board = await pushRejected();
  const window = holdCreated(board.github);
  void answerFailure(board, "retry");
  await window.entered;
  if (recorded) recordPrOpened(board.db, getTask(board.db, board.root.id)!, 1, "f".repeat(40), board.clock.now(), { merge: "external" }, undefined);
  return { ...board, landing: board.boot() };
}

it("retry と断念だけで立った question でも、後の retry が PR を作って記録前に落ちた根の断念は、PR を探して拒まれる", async () => {
  const board = await openedAfterQuestion({ recorded: false });

  await expect(answerFailure(board, "abandon promotion")).rejects.toThrow(/PR #1 .*Answer `retry`/);

  expect(boardEvents(board.db, board.root.id, "landing_declined")).toEqual([]);
});

it("retry と断念だけで立った question でも、PR 番号を記録した後に出元 repo が食い違った根の断念は、PR を探さずに拒まれる", async () => {
  const board = await openedAfterQuestion({ recorded: true });
  await board.setHeadRepo("another/fork");
  board.github.findPullRequestByHead = async () => {
    throw new Error("unexpected search");
  };

  await expect(answerFailure(board, "abandon promotion")).rejects.toThrow(/pushed to head repo acme\/fork.*Answer `retry`/);

  expect(boardEvents(board.db, board.root.id, "landing_declined")).toEqual([]);
});

const SETTLED = "this question was settled while the answer was being checked";

it("retry の収束が根に届く前に断念が受けられると、その retry は閉じた question への回答として拒まれ、push も PR の作成もしない", async () => {
  const board = await creationReportedFailed();
  const { db, github, root } = board;
  const window = awaitWindow();
  const waiting = { ...board, landing: board.boot(window.hold) };
  const pushed = vi.spyOn(github, "preparePush");
  const created = vi.spyOn(github, "createPullRequest");

  const retrying = answerFailure(waiting, "retry").catch((error: Error) => error);
  await window.entered;
  await answerFailure(waiting, "abandon promotion");
  window.open();
  const refusal = await retrying;

  expect(pushed).not.toHaveBeenCalled();
  expect(created).not.toHaveBeenCalled();
  expect(refusal).toBeInstanceOf(DomainError);
  expect(String(refusal)).toContain(SETTLED);
  expect(boardEvents(db, root.id, "landing_declined")).toHaveLength(1);
});

it("PR のある根の retry が印を取る前の読みを待つ間に断念が受けられると、その retry は閉じた question への回答として拒まれ、push しない", async () => {
  const board = await lagoonWithDoneRoot();
  const { db, clock, github, landing, resolve, root } = board;
  await board.setHeadRepo("acme/fork");
  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ form: "pull_request_opened", prNumber: 1 });
  await commitThroughTaskCheckout(db, clock, resolve(), root, "repair.txt", "repair\n");
  vi.spyOn(github, "findPullRequestByHead").mockRejectedValueOnce(new Error("HTTP 502"));
  await landing.converge();
  const window = holdFind(github);

  const retrying = answerFailure(board, "retry").catch((error: Error) => error);
  await window.entered;
  await answerFailure(board, "abandon promotion");
  window.open();
  const refusal = await retrying;

  expect(boardEvents(db, root.id, "pr_branch_pushed")).toEqual([]);
  expect(String(refusal)).toContain(SETTLED);
});

it("出元 repo も PR 番号も記録の無い根の断念は、retry が処理中の印を持つ間は拒まれ、その retry が PR を開く", async () => {
  const board = await pushRejected();
  const { db, github, root } = board;
  const window = holdFind(github);

  const retrying = answerFailure(board, "retry");
  await window.entered;
  await expect(answerFailure(board, "abandon promotion")).rejects.toThrow("answer again in a moment");
  window.open();
  await retrying;

  expect(getTask(db, root.id)?.pr_number).toBe(1);
  expect(boardEvents(db, root.id, "landing_declined")).toEqual([]);
});

it("断念が PR を探す間の retry は、根が処理中であることを言って拒まれる", async () => {
  const board = await creationReportedFailed();
  const window = holdFind(board.github);

  const abandoning = answerFailure(board, "abandon promotion");
  await window.entered;
  await expect(answerFailure(board, "retry")).rejects.toThrow(`the board is looking for or opening the PR of task ${board.root.id} right now — answer again in a moment`);
  window.open();
  await abandoning;

  expect(boardEvents(board.db, board.root.id, "landing_declined")).toHaveLength(1);
});

it.each(["MERGED", "CLOSED"] as const)("PR 番号の無い根の断念は、探して見つけた PR が %s でも retry を名指して拒まれる", async (state) => {
  const board = await creationReportedFailed({ opened: true });
  if (state === "MERGED") board.github.scriptMergedOutside(1);
  else board.github.scriptClosedOutside(1);

  await expect(answerFailure(board, "abandon promotion")).rejects.toThrow(new RegExp(`PR #1 on GitHub \\(${state.toLowerCase()}\\).*Answer \`retry\``));

  expect(boardEvents(board.db, board.root.id, "landing_declined")).toEqual([]);
});

// ADR 0500 決定9: merge を記録した根の着地は断念に依らず終える
it.each([
  { mismatched: false, says: /is already merged\. Answer `retry`/ },
  { mismatched: true, says: /is already merged, and .*pushed to head repo acme\/fork.*Answer `retry`/ },
])("retry と断念だけで立った question でも、PR の merge を記録した根の断念は retry を名指して拒まれる(食い違い: $mismatched)", async ({ mismatched, says }) => {
  const board = await openedAfterQuestion({ recorded: true });
  const { db, clock, root } = board;
  writePrOutcome(db, root.id, { kind: "pr_merge_observed", pr_number: 1, head: "f".repeat(40) }, clock.now());
  if (mismatched) await board.setHeadRepo("another/fork");

  const refusal = await answerFailure(board, "abandon promotion").catch((error: Error) => error);

  expect(refusal).toBeInstanceOf(DomainError);
  expect(String(refusal)).toMatch(says);
  expect(String(refusal)).not.toContain("open PR");
  expect(boardEvents(db, root.id, "landing_declined")).toEqual([]);
});

it("PR 番号の無い根の「end landing」も下の子を塞ぎ、番号の代わりにタスクブランチを名指す告知を書く(ADR 0431 決定4)", async () => {
  const board = await creationReportedFailed();
  const { db, clock, resolve, root } = board;
  const child = attachUnsettledChild(db, clock, root.id);
  expect(blockingRootOf(db, resolve)(child)).toBeNull();

  await answerFailure(board, "end landing");

  expect(landingState(db, getTask(db, root.id)!)).toBe("pr_left");
  expect(blockingRootOf(db, resolve)(child)).toEqual({ task_id: root.id, pr_number: null, kind: "landing_ended" });
  const line =
    `Landing of this task was ended with its pushed branch task/${root.id} left as it was. Tasks under it that return to its branch will not run ` +
    "— the queue marks them skipped. Cancel them; register the work again if it is still wanted.";
  expect(boardEvents(db, root.id, "decision_logged").map(({ payload }) => payload)).toEqual([{ kind: "decision_logged", line }]);
});

async function lagoonWithPurelyLocalDoneRoot() {
  const { db, clock } = await openBoard();
  const checkout = await makeWorkspace("lagoon");
  const origin = await tempDir("tidepool-lagoon-origin-");
  git(origin, "init", "--quiet", "--bare", "-b", "main");
  const fork = await tempDir("tidepool-fork-");
  const registryDir = await makeRegistry({ "workspaces.yaml": `lagoon:\n  path: ${JSON.stringify(checkout.path)}\n` });
  git(registryDir, "branch", "-M", "main");
  const broker = await startFakeBroker((request) => issuedToken(`token-for-${request.repo}`));
  onTestFinished(() => broker.close());
  const tokenFile = join(await tempDir("tidepool-token-"), "token");
  await writeFile(tokenFile, "gho_test\n");
  await chmod(tokenFile, 0o600);
  const githubAuth = new GitHubAuth(tokenFile, broker.url);
  const github = new FakeGitHubClient();
  github.scriptRepositoryIdAndParent("acme/fork", "acme/lagoon");
  const admin = { registry: { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME }, workspacesBaseDir: await tempDir("tidepool-ws-base-"), clock };
  const doors = { ...admin, db, github, githubAuth };
  const resolve = (name?: string | null) => resolveExecutionWorkspace(loadRegistry(registryDir, "purely-local"), name ?? "lagoon", null, admin.workspacesBaseDir);
  await shimGit({ route: [REPO, origin] });
  await shimGit({ route: ["https://github.com/acme/fork.git", fork] });
  const work = landingWork(db, clock, "lagoon");
  await commitThroughTaskCheckout(db, clock, resolve(), work, "feature.txt", "ready\n");
  const root = finish(db, clock, work);
  const addFork = async () => {
    git(fork, "init", "--quiet", "--bare", "-b", "main");
    git(fork, "fetch", "--quiet", origin, "main:main");
    await updateWorkspace({ name: "lagoon", head_repo: "acme/fork", confirm: true }, doors);
  };
  const landing = createLanding({ defaultAgentName: "tako", db, clock, resolveWorkspace: resolve, github, githubAuth, resolveAuthority: () => profile("external") });
  const registerAgain = async (path: string) => {
    await deleteWorkspace({ name: "lagoon", confirm: true }, { ...doors, ...deletionReaders(db, resolve) });
    await createWorkspace({ name: "lagoon", mode: "register", path, confirm: true }, doors);
  };
  // 削除の扉は根の着地を終え(ADR 0421 決定1)、repo の手編集は名前の門が workspace の Quarantine で止めるので、base repo の食い違いの止まりは
  // 扉の外で registry の entry と workspace の状態を消した床で言う
  const reDeclareAgain = (path: string) => reDeclareOutsideDoor(db, { registryDir, admin, resolve }, { path }, { name: "lagoon", doors });
  return { addFork, db, doors, github, landing, registerAgain, reDeclareAgain, resolve, root };
}

it("purely-local で拾われた根は publish では宣言の repo を記録せず、着地の最初の push の直前に記録して PR を開く", async () => {
  const { addFork, db, doors, github, landing, resolve, root } = await lagoonWithPurelyLocalDoneRoot();
  const purelyLocal = resolve();
  await publishWorkspace({ name: "lagoon", repo: REPO }, doors);
  expect(resolve().repo).toBe(REPO);
  expect(declaredRepoDisagreement(db, root.id, purelyLocal)).toBeUndefined();
  await addFork();
  const preparePush = github.preparePush.bind(github);
  let startedPush = false;
  vi.spyOn(github, "preparePush").mockImplementationOnce(async (input) => {
    const push = await preparePush(input);
    expect(declaredRepoDisagreement(db, root.id, purelyLocal)).toBeUndefined();
    return (sha) => {
      startedPush = true;
      expect(declaredRepoDisagreement(db, root.id, purelyLocal)).toMatch(/repo acme\/lagoon/);
      push(sha);
    };
  });
  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ form: "pull_request_opened", prNumber: 1 });
  expect(startedPush).toBe(true);

  // ADR 0399 決定3: 宣言の repo が同じでも、設定の扉で出元 repo を外した名前では根だけが止まる。
  await updateWorkspace({ name: "lagoon", head_repo: "", confirm: true }, doors);
  expect(resolve()).toMatchObject({ repo: REPO });
  expect(resolve().head_repo).toBeUndefined();

  await landing.converge();

  const [failure, ...rest] = promotionFailures(db, root.id);
  expect(rest).toEqual([]);
  expect(failure?.purpose).toContain("pushed to head repo acme/fork");
  expect(failure?.purpose).toContain("now declares no head repo");
});

it("publish の後に PR を開いた根は、名前を扉の外で別の repo に登録し直すと、記録と今の宣言を名指して止まる", async () => {
  const { addFork, db, doors, github, landing, reDeclareAgain, resolve, root } = await lagoonWithPurelyLocalDoneRoot();
  await publishWorkspace({ name: "lagoon", repo: REPO }, doors);
  await addFork();
  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ form: "pull_request_opened", prNumber: 1 });
  const { workspace: replacement } = await makeRemoteBackedWorkspace("lagoon-replacement");
  const newRepo = "https://github.com/other/lagoon.git";
  await shimGit({ route: [newRepo, replacement.repo!] });
  git(replacement.path, "remote", "set-url", "origin", newRepo);
  await reDeclareAgain(replacement.path);
  expect(resolve().repo).toBe(newRepo);
  const previousReads = github.stateChecks.length;

  await landing.converge();

  const [failure, ...rest] = promotionFailures(db, root.id);
  expect(rest).toEqual([]);
  expect(failure?.purpose).toContain("the board recorded repo acme/lagoon for it");
  expect(failure?.purpose).toContain("now declares repo other/lagoon");
  expect(github.stateChecks).toHaveLength(previousReads);
  expect(openQuarantineQuestion(db, "workspace", "lagoon")).toBeUndefined();
});

/** `findPullRequestByHead` を、本来の結果を得た後で窓が開くまで待たせる —— その間に扉で名前を登録し直す題材。 */
function holdFind(github: FakeGitHubClient) {
  const window = awaitWindow();
  const find = github.findPullRequestByHead.bind(github);
  github.findPullRequestByHead = async (input) => {
    const found = await find(input);
    await window.hold();
    return found;
  };
  return window;
}

/** `createPullRequest` を、GitHub が PR を作った後・番号が盤面に返る前で窓が開くまで待たせる。 */
function holdCreated(github: FakeGitHubClient) {
  const window = awaitWindow();
  const create = github.createPullRequest.bind(github);
  github.createPullRequest = async (input) => {
    const created = await create(input);
    await window.hold();
    return created;
  };
  return window;
}

// #3643: 収束が PR 番号の記録が無い根の PR を探す await の間、名前を別の repo へ移す扉は削除の扉だけで、その扉はこの根を
// 着地待ちに数えて拒む(ADR 0241 決定6)。足し替えられる出元 repo は、記録の前に今の宣言と比べて刻まない(ADR 0399 決定3)
// ADR 0502 決定2 / ADR 0405 決定1・2: 盤面が external の PR を見つけたら、その番号・出元 repo・観測を一緒に刻む
it.each(["MERGED", "CLOSED"] as const)("PR 番号の記録が無い external の根は、探索中に削除の扉で名前を移せず、見つけた PR の番号と %s の観測を刻む", async (state) => {
  const { addFork, db, doors, github, landing, registerAgain, root } = await lagoonWithPurelyLocalDoneRoot();
  await publishWorkspace({ name: "lagoon", repo: REPO }, doors);
  await addFork();
  github.scriptPullRequestOnBranch(`task/${root.id}`, 7, "acme/fork");
  if (state === "MERGED") github.scriptMergedOutside(7);
  else github.scriptClosedOutside(7);
  const window = holdFind(github);
  const { workspace: replacement } = await makeRemoteBackedWorkspace("lagoon-replacement");

  const converging = convergeOn(landing, root.id);
  await window.entered;
  await expect(registerAgain(replacement.path)).rejects.toThrow(/still await landing through it/);
  window.open();
  await converging;

  expect(getTask(db, root.id)?.pr_number).toBe(7);
  expect(rootPrOutcome(db, root.id)).toMatchObject({ state, observed: true, prNumber: 7 });
  expect(boardEvents(db, root.id, state === "MERGED" ? "pr_merge_observed" : "pr_close_observed")).toHaveLength(1);
  expect(github.stateChecks).toEqual([]);
});

// ADR 0405 決定6: 観測の書き込みを失敗させ、見つけた PR の番号と出元 repo も巻き戻ることを確かめる
it("見つけた external の PR の観測を書けないと、PR 番号と出元 repo も残らない", async () => {
  const { addFork, db, doors, github, landing, resolve, root } = await lagoonWithPurelyLocalDoneRoot();
  await publishWorkspace({ name: "lagoon", repo: REPO }, doors);
  await addFork();
  github.scriptClosedOutside(github.scriptPullRequestOnBranch(`task/${root.id}`, 7, "acme/fork"));
  db.exec("CREATE TRIGGER fail_observed BEFORE INSERT ON events WHEN NEW.kind = 'pr_close_observed' BEGIN SELECT RAISE(ABORT, 'observed write failed'); END");

  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ kind: "failed", error: expect.stringContaining("observed write failed") });

  expect(getTask(db, root.id)?.pr_number).toBeNull();
  expect(declaredRepoDisagreement(db, root.id, { ...resolve(), head_repo: undefined })).toBeUndefined();
  expect(rootPrOutcome(db, root.id)).toBeNull();
});

it("PR 番号の記録が無い根は、作る前の探索を待つ間に設定の扉で出元 repo を差し替えると、旧い出元 repo で見つけた決着した PR を刻まない", async () => {
  const { db, github, landing, root, setHeadRepo } = await lagoonWithDoneRoot();
  await setHeadRepo("acme/fork");
  github.scriptMergedOutside(github.scriptPullRequestOnBranch(`task/${root.id}`, 7, "acme/fork"));
  const window = holdFind(github);

  const converging = convergeOn(landing, root.id);
  await window.entered;
  await setHeadRepo("another/fork");
  window.open();
  await expect(converging).resolves.toMatchObject({ kind: "failed", error: expect.stringContaining("head repo changed to another/fork during landing") });

  expect(getTask(db, root.id)?.pr_number).toBeNull();
  expect(rootPrOutcome(db, root.id)).toBeNull();
});
