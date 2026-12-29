import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { DomainError } from "../src/domain-error.js";
import { GitHubAuth } from "../src/github-auth.js";
import { submitAnswer } from "../src/human-verbs.js";
import { blockingRootOf, createLanding, landingState, rootPrOutcome } from "../src/landing.js";
import { openQuarantineQuestion } from "../src/quarantine.js";
import type { MergeDial } from "../src/registry.js";
import { loadRegistry } from "../src/registry.js";
import { getTask, listBoard, nextSlotTask, recordPrOpened } from "../src/tasks.js";
import { declaredRepoDisagreement, resolveExecutionWorkspace } from "../src/workspace.js";
import { createWorkspace, deleteWorkspace, HeadRepoTaskBranchesNotSentError, publishWorkspace, updateWorkspace } from "../src/workspace-create.js";
import { issuedToken, startFakeBroker } from "./fake-broker.js";
import { awaitWindow, FakeGitHubClient } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, makeRemoteBackedWorkspace, makeWorkspace, shimGit } from "./harness.js";
import { attachUnsettledChild, boardEvents, commitThroughTaskCheckout, convergeOn, deletionReaders, finish, landingWork, openBoard, profile, promotionFailures, reDeclareOutsideDoor } from "./landing-fixture.js";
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
  const landing = createLanding({ defaultAgentName: "tako", db, clock, resolveWorkspace: resolve, github, githubAuth, resolveAuthority: merge && (() => profile(merge)) });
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
  return { db, clock, github, landing, resolve, root, setHeadRepo, forkBranch, answer };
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

// ADR 0419 決定6: することの無い根に問わない —— PR の hold が効き、盤面が運ぶ内容が変わっていなければ、食い違っていても収束は黙って通り過ぎる
it("hold した PR の根は、出元 repo を差し替えても内容が hold の時のままなら収束に問われず、修理が載れば断念を出さずに止まる", async () => {
  const { db, clock, landing, resolve, root, setHeadRepo, answer } = await lagoonWithDoneRoot("escalate");
  await setHeadRepo("acme/fork");
  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ prNumber: 1 });
  await answer("hold");
  await setHeadRepo("another/fork");

  await expect(landing.converge()).resolves.toEqual([]);

  expect(promotionFailures(db, root.id)).toEqual([]);

  await commitThroughTaskCheckout(db, clock, resolve(), root, "repair.txt", "repair\n");
  await landing.converge();

  expectStoppedNamingBoth(db, root.id);
  expect(promotionFailures(db, root.id)[0]?.question_items?.[0]?.options).toEqual(["retry", "end landing"]);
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

// ADR 0419 決定2: 出元 repo の head の読みは、途中の食い違いを読めない head に畳まない —— 畳めば PR のある根に断念が出る
it.each([
  ["push の前に PR の head を手元へ取る", (github: FakeGitHubClient, swap: () => Promise<void>) => {
    github.scriptHead(1, "f".repeat(40));
    const find = github.findPullRequestByHead.bind(github);
    vi.spyOn(github, "findPullRequestByHead").mockImplementationOnce(async (input) => {
      const found = await find(input);
      await swap();
      return found;
    });
  }],
  ["落ちた push の後に head を読む", (github: FakeGitHubClient, swap: () => Promise<void>) => {
    vi.spyOn(github, "preparePush").mockImplementationOnce(async () => {
      await swap();
      throw new Error("push refused");
    });
  }],
] as const)("%s 所で出元 repo の差し替えが見つかっても、PR のある根は両方を名指して止まり、断念を出さない", async (_, during) => {
  const { db, clock, github, landing, resolve, root, setHeadRepo } = await lagoonWithDoneRoot();
  await setHeadRepo("acme/fork");
  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ prNumber: 1 });
  await commitThroughTaskCheckout(db, clock, resolve(), root, "repair.txt", "repair\n");
  during(github, () => setHeadRepo("another/fork"));

  await landing.converge();

  expectStoppedNamingBoth(db, root.id);
  expect(promotionFailures(db, root.id)[0]?.question_items?.[0]?.options).toEqual(["retry", "end landing"]);
});

it("PR の無い根の昇格失敗の question は今どおり retry と断念だけを出し、「end landing」を受けない(ADR 0399 決定5)", async () => {
  const { db, clock, github, landing, resolve, root, setHeadRepo } = await lagoonWithDoneRoot();
  await setHeadRepo("acme/fork");
  github.scriptFailure(new Error("PR creation unavailable"));
  await landing.converge();
  const [failure] = promotionFailures(db, root.id);
  expect(failure?.question_items?.[0]?.options).toEqual(["retry", "abandon promotion"]);

  await expect(
    submitAnswer({ db, pollNow: () => {}, landing, resolveWorkspace: resolve, github }, getTask(db, failure!.id)!, ["end landing"], undefined, () => clock.now(), "webui"),
  ).rejects.toThrow(DomainError);

  expect(boardEvents(db, root.id, "landing_ended_pr_left")).toEqual([]);
  expect(getTask(db, failure!.id)?.status).toBe("todo");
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
