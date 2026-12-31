import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { authedPush, GIT_NETWORK_TIMEOUT_MS, HEAD_REPO_REMOTE, RemoteSideError } from "../src/github-auth.js";
import { createLanding, landingWait, settledByObservation } from "../src/landing.js";
import { getTask } from "../src/tasks.js";
import { quarantineWorkspace, type WorkspaceConfig } from "../src/workspace.js";
import type { FakeGitHubClient } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, quarantineQuestion } from "./harness.js";
import {
  answerPromotion, answerWorkspaceQuarantine, boardEvents, doneRoot, escalatedRoot, mergeOutside, openPromotionQuestions, profile, promotionFailures, queuedPr, recheckFor,
} from "./landing-fixture.js";

// ADR 0553 決定2〜4・7・10: 着地が remote から答えを得られなければ、盤面が確かめ直して撃ち直し、10分続けばその根に question を立て、届けば閉じる。
// domain 層の釘(ADR 0107): 収束と確かめ直しを、fake の GitHub と時計、消したり戻したりできる本物の git で回す。到達確認そのものは github-auth.test.ts、
// 1分ごとの契機と人間面の応答は remote-recheck.test.ts、失敗の型ごとの行き先は landing-convergence-failures.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type Scene = Awaited<ReturnType<typeof doneRoot>>;

/** remote の repo を消す・戻す。 */
const takeDown = (repo: string) => renameSync(repo, `${repo}.down`);
const bringBack = (repo: string) => renameSync(`${repo}.down`, repo);

/** 出元 repo に届かず、着地が1回落ちた根。 */
async function unreached(name: string) {
  const scene = await doneRoot(name);
  takeDown(scene.workspace.head_repo);
  await scene.landing.converge();
  return scene;
}

/** 障害が10分続き、question が立った根。 */
async function asked(name: string) {
  const scene = await unreached(name);
  await recheckFor(scene, 10);
  const [question] = openPromotionQuestions(scene.db, scene.root.id);
  return { ...scene, question: question! };
}

const open = ({ db, root }: Pick<Scene, "db" | "root">) => openPromotionQuestions(db, root.id);
const prOf = ({ db, root }: Pick<Scene, "db" | "root">) => getTask(db, root.id)!.pr_number;

/** push を本物の経路で撃ち、撃った数を数える(fake の push は、断られたときに本物の型を持たない)。 */
function pushForReal(github: FakeGitHubClient) {
  const pushes: string[] = [];
  github.preparePush = async ({ workspace, branch, expected }) => (sha) => {
    pushes.push(sha);
    authedPush(undefined, workspace, GIT_NETWORK_TIMEOUT_MS, [[branch, sha, expected]], HEAD_REPO_REMOTE);
  };
  return pushes;
}

/** 出元 repo が push の中身を断る。 */
function refusePushes(workspace: WorkspaceConfig) {
  const hook = join(workspace.head_repo!, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho 'secret found in the push' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
}

it("10分に届かない障害では question が立たず、remote が戻れば、次の確かめ直しが回答なしで着地させる", async () => {
  const scene = await unreached("remote-short");
  await recheckFor(scene, 9);
  expect(promotionFailures(scene.db, scene.root.id)).toEqual([]);

  bringBack(scene.workspace.head_repo);
  await recheckFor(scene, 1);

  expect(prOf(scene)).toBe(1);
  expect(promotionFailures(scene.db, scene.root.id)).toEqual([]);
});

it("障害が10分続けば、`retry` と「この根の着地を終える」を選べる question が1枚だけ立ち、いつから・何回・最初と最新の原因を言う", async () => {
  const scene = await asked("remote-lasting");
  await recheckFor(scene, 15);

  expect(promotionFailures(scene.db, scene.root.id)).toHaveLength(1);
  expect(scene.question.question_items).toEqual([expect.objectContaining({ options: ["retry", "end landing"], recommendation: "retry" })]);
  for (const said of ["11 times since", "First failure: could not read head repo", "Latest failure: `git ls-remote` failed", "closes this question without an answer"]) expect(scene.question.purpose).toContain(said);
  expect(boardEvents(scene.db, scene.root.id, "landing_failure_asked").map(({ payload }) => payload)).toEqual([{ kind: "landing_failure_asked", question_id: scene.question.id, by: "convergence" }]);
});

it("question が開いている間も盤面が撃ち直し、届けば着地して question が閉じる", async () => {
  const scene = await asked("remote-back");
  bringBack(scene.workspace.head_repo);
  await recheckFor(scene, 1);

  expect(prOf(scene)).toBe(1);
  expect(open(scene)).toEqual([]);
  expect(settledByObservation(scene.db, getTask(scene.db, scene.question.id)!)).toBe("pr_promotion_observed");
});

it("merge を記録した根の着地も、保護ブランチの写しを読み直せない間は question を立てずに待ち、remote が戻れば終わる", async () => {
  const scene = await escalatedRoot("remote-merged");
  await mergeOutside(scene.workspace, scene.github, scene.root.id, "merge commit");
  takeDown(scene.workspace.repo!);
  await scene.landing.tick("outside_merge");
  await scene.landing.converge();
  await recheckFor(scene, 9);
  expect(boardEvents(scene.db, scene.root.id, "landing_finished")).toEqual([]);
  expect(promotionFailures(scene.db, scene.root.id)).toEqual([]);

  bringBack(scene.workspace.repo!);
  await recheckFor(scene, 1);

  expect(boardEvents(scene.db, scene.root.id, "landing_finished")).toHaveLength(1);
});

it("到達確認が落ちている間は、契機が何度来ても本物の通信を撃たない", async () => {
  const scene = await unreached("remote-gated");
  const finds = vi.spyOn(scene.github, "findPullRequestByHead");
  for (let n = 0; n < 12; n++) {
    await scene.landing.converge();
    await recheckFor(scene, 1);
  }

  expect(finds).not.toHaveBeenCalled();
  expect(open(scene)).toHaveLength(1);
});

it("到達確認が通るのに断られ続ける push は question になり、その間、契機が何度来ても push は10分に1回より増えない", async () => {
  const scene = await doneRoot("remote-refused");
  const pushes = pushForReal(scene.github);
  refusePushes(scene.workspace);
  const triggered = async (minutes: number) => {
    for (let n = 0; n < minutes; n++) {
      await scene.landing.converge();
      await recheckFor(scene, 1);
      await scene.landing.converge();
    }
  };

  await triggered(10);
  // 1回目と、最初の到達確認が通った直後
  expect(pushes).toHaveLength(2);
  expect(open(scene)).toEqual([]);

  await triggered(1);
  expect(pushes).toHaveLength(3);
  expect(open(scene)).toEqual([expect.objectContaining({ purpose: expect.stringContaining("secret found in the push") })]);

  await triggered(9);
  expect(pushes).toHaveLength(3);
  await triggered(1);
  expect(pushes).toHaveLength(4);
});

const DOWN = new RemoteSideError("HTTP 502: Bad Gateway");

/** 宛先は答えるのに、PR の探索が落ち続けて question が立った根。 */
async function searchFailing(name: string) {
  const scene = await doneRoot(name);
  scene.github.scriptFindFailure(DOWN);
  await scene.landing.converge();
  await recheckFor(scene, 11);
  const [question] = open(scene);
  return { ...scene, question: question! };
}

it("到達確認が通ったのに盤面の都合で撃てなかった時間は、続いた時間に数えない", async () => {
  const scene = await doneRoot("remote-board-busy");
  scene.github.scriptFindFailure(DOWN);
  await scene.landing.converge();
  quarantineWorkspace(scene.db, scene.workspace.name, new Error("broken by hand"), scene.clock.now());
  await recheckFor(scene, 12);
  await answerWorkspaceQuarantine(scene, quarantineQuestion(scene.db, "workspace", scene.workspace.name)!);

  await recheckFor(scene, 1);
  expect(open(scene)).toEqual([]);

  // 数え直した計測が10分に届けば立つ
  await recheckFor(scene, 10);
  expect(open(scene)).toHaveLength(1);
});

it("question が開いた根で remote の側でない失敗が起きると、その question が閉じ、今どおりの昇格失敗 question が立つ", async () => {
  const scene = await searchFailing("remote-other-failure");
  scene.github.scriptFindFailure(new TypeError("a board bug"));
  await recheckFor(scene, 10);

  expect(open(scene)).toEqual([expect.objectContaining({
    purpose: 'Landing completed task "ship" failed: a board bug', question_items: [expect.objectContaining({ options: ["retry", "abandon promotion"] })],
  })]);
  expect(settledByObservation(scene.db, getTask(scene.db, scene.question.id)!)).toBe("landing_failure_replaced");
});

it("remote を待つ間に remote の側でない失敗が起きれば、10分を待たずに問う", async () => {
  const scene = await doneRoot("remote-then-bug");
  scene.github.scriptFindFailure(DOWN);
  await scene.landing.converge();
  scene.github.scriptFindFailure(new TypeError("a board bug"));
  await recheckFor(scene, 1);

  expect(open(scene)).toEqual([expect.objectContaining({ purpose: 'Landing completed task "ship" failed: a board bug' })]);
});

it("人間が答えている途中は、remote が戻っても question を閉じず、根も撃たない", async () => {
  const scene = await asked("remote-answering");
  const endAnswer = scene.landing.beginAnswer(scene.question.id);
  bringBack(scene.workspace.head_repo);
  await recheckFor(scene, 1);
  expect(prOf(scene)).toBeNull();
  expect(open(scene).map(({ id }) => id)).toEqual([scene.question.id]);

  endAnswer();
  await recheckFor(scene, 1);

  expect(prOf(scene)).toBe(1);
  expect(open(scene)).toEqual([]);
});

it("`retry` は到達確認を待たずにその場で撃ち、落ちれば理由を付けて拒んで question を残し、届けば受理する", async () => {
  const scene = await asked("remote-retry");
  const retry = () => answerPromotion(scene.db, scene.clock, scene.landing, scene.workspace, scene.question, "retry");
  await expect(retry()).rejects.toThrow(/could not read head repo .*so the board did not push/s);
  expect(open(scene).map(({ id }) => id)).toEqual([scene.question.id]);

  bringBack(scene.workspace.head_repo);
  await retry();

  expect(prOf(scene)).toBe(1);
  expect(getTask(scene.db, scene.question.id)).toMatchObject({ status: "done", question_answer: ["retry"] });
});

/** 根の行が運ぶ、着地が動いていない理由。 */
const shown = ({ db, root, workspace, landing }: Pick<Scene, "db" | "root" | "workspace" | "landing">) => landingWait(db, getTask(db, root.id)!, () => workspace, landing);

it("「この根の着地を終える」と答えた根は、remote が戻っても撃たれず、remote を待っているとも言わない", async () => {
  const scene = await asked("remote-ended");
  await answerPromotion(scene.db, scene.clock, scene.landing, scene.workspace, scene.question, "end landing");
  bringBack(scene.workspace.head_repo);
  await recheckFor(scene, 1);

  expect(prOf(scene)).toBeNull();
  expect(open(scene)).toEqual([]);
  expect(shown(scene)).toBeNull();
});

it("根の行は、いつから remote を待っているかと最新の原因を言い、question と同じく資格情報を持たない", async () => {
  const scene = await doneRoot("remote-row");
  const since = scene.clock.now().toISOString();
  scene.github.scriptFindFailure(new RemoteSideError("unable to access 'https://bob:s3cret@git.example.com/o/r.git/': timed out"));
  await scene.landing.converge();
  expect(shown(scene)).toEqual({ remote: { since, cause: "unable to access 'https://git.example.com/o/r.git/': timed out" } });
  await recheckFor(scene, 11);
  expect(open(scene)[0]!.purpose).toContain("https://git.example.com/o/r.git/");
  expect(open(scene)[0]!.purpose).not.toContain("s3cret");

  scene.github.scriptFindFailure(null);
  await recheckFor(scene, 10);
  expect(shown(scene)).toBeNull();
});

it.each([
  ["戻っていれば、起動の収束が着地させて question を閉じる", true],
  ["戻っていなければ、question を重ねず、戻った後の確かめ直しが閉じる", false],
])("再起動の後、remote が%s", async (_, back) => {
  const scene = await asked("remote-restarted");
  if (back) bringBack(scene.workspace.head_repo);
  const landing = createLanding({ defaultAgentName: "tako", db: scene.db, clock: scene.clock, workspace: scene.workspace, github: scene.github, resolveAuthority: () => profile("escalate") });
  await landing.converge();
  if (!back) {
    await recheckFor({ ...scene, landing }, 12);
    expect(promotionFailures(scene.db, scene.root.id)).toHaveLength(1);
    bringBack(scene.workspace.head_repo);
    await recheckFor({ ...scene, landing }, 1);
  }

  expect(prOf(scene)).toBe(1);
  expect(open(scene)).toEqual([]);
});

/** 無人 merge のキューの PR で、追いつきの push が PR の探索の失敗に止められ、収束の question が立った根。 */
async function catchUpAsked(name: string) {
  const pr = await queuedPr(name);
  pr.publish("direct.txt", "advanced\n", "commit on main");
  pr.github.scriptMergeable(1, "CONFLICTING");
  pr.github.scriptFindFailure(DOWN);
  await pr.landing.tick("auto_merge");
  await recheckFor(pr, 11);
  const scene = { ...pr, root: pr.work };
  const [question] = open(scene);
  return { ...scene, question: question! };
}

it("収束の question が開いていても、キューの PR は答えを待つと言わず、PR が読めても question は閉じず、復旧すれば追いつきの push が出て閉じる", async () => {
  const scene = await catchUpAsked("remote-catch-up");
  await scene.landing.tick("auto_merge");
  await scene.landing.tick("outside_merge");
  expect(shown(scene)).toMatchObject({ queue_reason: { waiting: "conflict" }, remote: { cause: DOWN.message } });
  expect(open(scene).map(({ id }) => id)).toEqual([scene.question.id]);
  expect(scene.github.pushes).toEqual([]);

  scene.github.scriptFindFailure(null);
  await recheckFor(scene, 10);

  expect(scene.github.pushes).toHaveLength(1);
  expect(git(scene.workspace.head_repo!, "ls-tree", "--name-only", `task/${scene.root.id}`)).toContain("direct.txt");
  expect(open(scene)).toEqual([]);
});
