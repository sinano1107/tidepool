import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import type { Db } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { isAncestor } from "../src/git.js";
import { startWorkThroughHumanDoor, submitAnswer } from "../src/human-verbs.js";
import { createLanding, lastPushedHead, mergedPrRootIdsWithUnfinishedLandingInWorkspace, registerPrPromotionFailureQuestion, taskIdsAwaitingLanding, yetToLand } from "../src/landing.js";
import { getTask, listBoard, registerTask, type Task, tasksLandingEndsOnDeletion } from "../src/tasks.js";
import { acceptWorkerTip, refreshProtectedBranch, restoreBaseline, taskDiff, type WorkspaceConfig } from "../src/workspace.js";
import { type FakeClock, FakeGitHubClient } from "./fakes.js";
import { checkoutTaskBranch, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeLandingWorkspace, makeWorkspace, prepareAtPickup, squashTaskIntoOrigin } from "./harness.js";
import {
  answerPromotion,
  attachUnsettledChild,
  boardEvents,
  commitThroughTaskCheckout,
  completeResolver,
  completeThroughTaskCheckout,
  convergeOn,
  doneRoot,
  escalatedRoot,
  finish,
  landingWork,
  type MergeMethod,
  mergeOutside,
  openBoard,
  openLocalMergeQuestions,
  profile,
  promotionFailures,
  pushOutsideBoard,
  recheckFor,
  resolversOf,
  settleRepairNotMergedBack,
  tearDownRepair,
} from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0500: 着地を終えた記録は着地した tip を持ち、盤面はそれを持つ根を内容で読み直さない —— その tip の外の子孫は自分で根になって運ぶ。
// 以下がこの規則を述べる唯一の場所(ADR 0107)。#4673 / #2120 の再現(server boundary)の場面を domain layer へ移したもの。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 人間が GitHub で保護ブランチの file を変える(merge の後の編集・revert)。 */
async function changeOnGitHub(workspace: WorkspaceConfig, change: (clone: string) => void) {
  const clone = await tempDir("tidepool-github-change-");
  git(clone, "clone", workspace.repo!, ".");
  change(clone);
  git(clone, "push", "origin", "main");
}

/** `taskId` のブランチが保護ブランチの写しに足す file —— 自分の差分だけの PR が出すもの(merge-base からの差分)。 */
const ownDiff = (workspace: WorkspaceConfig, taskId: string) =>
  git(workspace.path, "diff", "--name-only", `refs/remotes/origin/main...refs/heads/task/${taskId}`).split("\n").filter(Boolean);


// ADR 0500 決定3・4(#4673 run A3・A5): merge を記録する前に根へ merge back された修理は、記録の後に自分の PR を開く
it.each(["merge commit", "squash"] as const)("盤面が push する前に根へ merge back された修理は、GitHub が %s で PR を merge した後、merge を記録する回に自分の差分だけの PR を開き、根は失敗 question を立てずに merge した head で着地を終える", async (method) => {
  const { workspace, db, clock, github, landing, root } = await escalatedRoot(`landed-tip-merged-back-${method.replace(" ", "-")}`);
  const merged = lastPushedHead(db, root.id)!;
  const repair = attachUnsettledChild(db, clock, root.id);
  await completeThroughTaskCheckout(db, clock, workspace, repair, "repair.txt", "fixed\n");
  // 修理は根のブランチへ帰り、盤面が push する前に GitHub が PR(修理の前の head)を merge した —— 盤面はまだ記録していない
  expect(isAncestor(workspace, `task/${repair.id}`, `task/${root.id}`)).toBe(true);
  await mergeOutside(workspace, github, root.id, method);

  await expect(landing.converge()).resolves.toEqual([
    { taskId: root.id, verdict: { kind: "nothing_to_land", base: "refs/remotes/origin/main" } },
    { taskId: repair.id, verdict: { kind: "landed", form: "pull_request_opened", prNumber: 2 } },
  ]);

  expect(promotionFailures(db, root.id)).toEqual([]);
  // story 29: 着地を終えた記録は、着地した tip(GitHub が merge した head)を持つ
  expect(boardEvents(db, root.id, "landing_finished").map(({ payload }) => payload)).toEqual([
    { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: merged },
  ]);
  expect(github.requests.map(({ branch }) => branch)).toEqual([`task/${root.id}`, `task/${repair.id}`]);
  expect(ownDiff(workspace, repair.id)).toEqual(["repair.txt"]);
});

// ADR 0500 決定2・3: merge された head に含まれる子孫は、PR を開かずに着地済み —— squash の後に保護ブランチが根の file を変えても内容で読み直さない
it("merge された head に含まれる修理は、squash の後に保護ブランチが根の file を変えても、PR を開かずに着地済みと刻まれ、着地を待つと読まれなくなる", async () => {
  const { workspace, db, clock, github, landing, root } = await escalatedRoot("landed-tip-descendant-inside");
  const repair = attachUnsettledChild(db, clock, root.id);
  await completeThroughTaskCheckout(db, clock, workspace, repair, "repair.txt", "fixed\n");
  await landing.converge();
  const merged = lastPushedHead(db, root.id)!;
  expect(isAncestor(workspace, `task/${repair.id}`, merged)).toBe(true);
  const waitingToLand = () => [root, repair].map(({ id }) => yetToLand(db, id));
  expect(waitingToLand()).toEqual([true, true]);
  await mergeOutside(workspace, github, root.id, "squash");
  await changeOnGitHub(workspace, (clone) => commitWork(clone, "feature.txt", "edited on main\n"));
  await landing.tick("outside_merge");

  await expect(landing.converge()).resolves.toEqual([
    { taskId: root.id, verdict: { kind: "nothing_to_land", base: "refs/remotes/origin/main" } },
    { taskId: repair.id, verdict: { kind: "nothing_to_land", base: "refs/remotes/origin/main" } },
  ]);

  expect(github.requests).toHaveLength(1);
  expect(boardEvents(db, repair.id, "nothing_to_land").map(({ payload }) => payload)).toEqual([
    { kind: "nothing_to_land", base: "refs/remotes/origin/main", landed_tip: git(workspace.path, "rev-parse", `task/${repair.id}`) },
  ]);
  expect(waitingToLand()).toEqual([false, false]);
});

// ADR 0500 決定3(#4673 run B / #2120 の編集の入口): squash の後に保護ブランチが根の file を変えた場面 —— 修理は根へ帰らず、追いつきの conflict は解き手が受ける
it("squash の後に保護ブランチが根の file を変えた場面で根へ merge back された修理は、記録の後に自分で根になり、追いつきの conflict は解き手が受け、着地を待つ完了タスクに数えられる", async () => {
  const { workspace, db, clock, github, landing, root } = await escalatedRoot("landed-tip-squash-edit");
  const repair = attachUnsettledChild(db, clock, root.id);
  await mergeOutside(workspace, github, root.id, "squash");
  await changeOnGitHub(workspace, (clone) => commitWork(clone, "feature.txt", "edited on main\n"));
  await completeThroughTaskCheckout(db, clock, workspace, repair, "repair.txt", "fixed\n");
  expect(isAncestor(workspace, `task/${repair.id}`, `task/${root.id}`)).toBe(true);

  await landing.converge();

  expect(promotionFailures(db, root.id)).toEqual([]);
  expect(boardEvents(db, root.id, "landing_finished")).toHaveLength(1);
  expect(resolversOf(db, repair.id).map(({ status }) => status)).toEqual(["todo"]);
  expect(github.requests.map(({ branch }) => branch)).toEqual([`task/${root.id}`]);
  // story 27: 自分で根になった子孫は、着地を待つ完了タスクに数えられる —— 削除の扉と agent の Quarantine の解除が読む
  expect(taskIdsAwaitingLanding(db, () => workspace, "tako", "tako")).toEqual([repair.id]);
});

// ADR 0500 決定8: merge back の解き手も自分で根にならない —— 書く先が着地を終えた後、その解決は運ばれず、運ばれる側の修理が自分で根になる
it("根へ merge back する修理の conflict を解いた解き手は、根の PR が merge されて着地を終えた後、根にならず PR も開かず、修理は自分の PR を開く", async () => {
  const { workspace, db, clock, github, landing, root } = await escalatedRoot("landed-tip-merge-back-resolver");
  const repair = await settleRepairNotMergedBack(db, clock, workspace, root.id);
  await commitThroughTaskCheckout(db, clock, workspace, root, "repair.txt", "from the root\n");
  tearDownRepair(db, clock, workspace, repair);
  const [resolver] = resolversOf(db, root.id);
  expect(resolver).toBeDefined();
  await completeResolver(db, clock, workspace, resolver!, (checkout) => writeFileSync(join(checkout, "repair.txt"), "from the root\nfixed\n"));
  expect(isAncestor(workspace, `task/${resolver!.id}`, `task/${root.id}`)).toBe(true);
  await mergeOutside(workspace, github, root.id, "merge commit");
  await landing.tick("outside_merge");

  await expect(landing.converge()).resolves.toEqual([
    { taskId: root.id, verdict: { kind: "nothing_to_land", base: "refs/remotes/origin/main" } },
    { taskId: repair.id, verdict: { kind: "landed", form: "pull_request_opened", prNumber: 2 } },
  ]);
  expect(github.requests.map(({ branch }) => branch)).toEqual([`task/${root.id}`, `task/${repair.id}`]);
  expect(ownDiff(workspace, repair.id)).toEqual(["repair.txt"]);
  // 解き手は着地の候補でなく、削除の扉が着地を終える一覧にも載らない
  expect(tasksLandingEndsOnDeletion(db, workspace.name).map(({ id }) => id)).not.toContain(resolver!.id);
});

// ADR 0500 決定6(#2120): 保護ブランチで外された根の内容も着地したと読み、運び直さない —— 下の修理は自分の差分だけを出す
it("着地の後に保護ブランチで revert された根の下に足した修理は、根の内容を運び直さず、自分の差分だけの PR を開く", async () => {
  const { workspace, db, clock, github, landing, root } = await escalatedRoot("landed-tip-reverted");
  await mergeOutside(workspace, github, root.id, "squash");
  await landing.tick("outside_merge");
  await landing.converge();
  await changeOnGitHub(workspace, (clone) => git(clone, "revert", "--no-edit", "HEAD"));
  const repair = attachUnsettledChild(db, clock, root.id);
  await completeThroughTaskCheckout(db, clock, workspace, repair, "repair.txt", "fixed\n");

  await expect(landing.converge()).resolves.toEqual([{ taskId: repair.id, verdict: { kind: "landed", form: "pull_request_opened", prNumber: 2 } }]);

  expect(ownDiff(workspace, repair.id)).toEqual(["repair.txt"]);
});

// ADR 0500 決定5 / story 19: 着地を終えた記録は写しを読み直した後に書かれる —— 記録の後に登録した子は、根の内容を持つ保護ブランチから切られる
it("merge を記録して着地を終えた根の下に後から登録した子は、読み直した保護ブランチ(根の内容を含む)から切られる", async () => {
  const { workspace, db, clock, github, landing, root } = await escalatedRoot("landed-tip-child-after");
  await mergeOutside(workspace, github, root.id, "squash");
  await landing.tick("outside_merge");
  await landing.converge();
  const child = attachUnsettledChild(db, clock, root.id);

  const place = await prepareAtPickup(db, workspace, child);

  expect(git(workspace.path, "rev-parse", `task/${child.id}`)).toBe(git(workspace.path, "rev-parse", "refs/remotes/origin/main"));
  expect(git(place.path, "show", "HEAD:feature.txt")).toBe("ready");
});

// ADR 0500 決定2: 途中の祖先 —— 根の PR に載った子の下の孫は根の着地した tip で読まれ、着地の後に内容を受けた子は帰り先になり自分で根になる
/** 子 `child` を持つ根の PR が `method` で GitHub に merge された盤面 —— 子の内容は根の PR に載っている。盤面はまだ merge を記録していない。 */
async function rootWithChildMergedOutside(name: string, method: MergeMethod) {
  const c = await escalatedRoot(name);
  const child = attachUnsettledChild(c.db, c.clock, c.root.id);
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, child, "child.txt", "child\n");
  await c.landing.converge();
  expect(isAncestor(c.workspace, `task/${child.id}`, lastPushedHead(c.db, c.root.id)!)).toBe(true);
  await mergeOutside(c.workspace, c.github, c.root.id, method);
  return { ...c, child: getTask(c.db, child.id)! };
}

it("squash の後に保護ブランチが子の file を変えても、根の PR に載った子の下に足した孫は、根の着地した tip で読まれて子へ帰らず、自分で根になって自分の差分だけの PR を開く", async () => {
  const { workspace, db, clock, github, landing, root, child } = await rootWithChildMergedOutside("landed-tip-grandchild", "squash");
  await changeOnGitHub(workspace, (clone) => commitWork(clone, "child.txt", "edited on main\n"));
  await landing.tick("outside_merge");
  await expect(landing.converge()).resolves.toEqual([
    { taskId: root.id, verdict: { kind: "nothing_to_land", base: "refs/remotes/origin/main" } },
    { taskId: child.id, verdict: { kind: "nothing_to_land", base: "refs/remotes/origin/main" } },
  ]);
  const grandchild = attachUnsettledChild(db, clock, child.id);
  await completeThroughTaskCheckout(db, clock, workspace, grandchild, "grandchild.txt", "grandchild\n");

  await expect(landing.converge()).resolves.toEqual([
    { taskId: grandchild.id, verdict: { kind: "landed", form: "pull_request_opened", prNumber: 2 } },
  ]);
  expect(github.requests.map(({ branch }) => branch).slice(1)).toEqual([`task/${grandchild.id}`]);
  expect(ownDiff(workspace, grandchild.id)).toEqual(["grandchild.txt"]);
});

it("根の PR が merge された後に新しい内容を受けた子は、記録の後も孫の帰り先で、自分で根になって両方の内容の PR を開く", async () => {
  const { workspace, db, clock, github, landing, root, child } = await rootWithChildMergedOutside("landed-tip-intermediate", "merge commit");
  await commitThroughTaskCheckout(db, clock, workspace, child, "child-more.txt", "after the merge\n");
  const grandchild = attachUnsettledChild(db, clock, child.id);
  await completeThroughTaskCheckout(db, clock, workspace, grandchild, "grandchild.txt", "grandchild\n");
  expect(isAncestor(workspace, `task/${grandchild.id}`, `task/${child.id}`)).toBe(true);
  await landing.tick("outside_merge");

  await expect(landing.converge()).resolves.toEqual([
    { taskId: root.id, verdict: { kind: "nothing_to_land", base: "refs/remotes/origin/main" } },
    { taskId: child.id, verdict: { kind: "landed", form: "pull_request_opened", prNumber: 2 } },
  ]);
  expect(github.requests.map(({ branch }) => branch).slice(1)).toEqual([`task/${child.id}`]);
  expect(ownDiff(workspace, child.id).sort()).toEqual(["child-more.txt", "grandchild.txt"]);
});

// ADR 0500 決定1・2(story 23): ローカル着地の根の下でも同じ規則 —— 置いた commit に含まれる子孫は着地済み、含まれない子孫は自分で根になる
it("ローカル着地した根の下で、着地に含まれた修理は着地済みと刻まれ、着地の後に足して完了した修理は自分の local merge question を立てる", async () => {
  const workspace = await makeWorkspace("landed-tip-local");
  const { db, clock } = await openBoard();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github: null });
  const root = await completeThroughTaskCheckout(db, clock, workspace, landingWork(db, clock, workspace.name), "feature.txt", "ready\n");
  const inside = attachUnsettledChild(db, clock, root.id);
  await completeThroughTaskCheckout(db, clock, workspace, inside, "inside.txt", "inside\n");
  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ form: "local_merge_question" });
  const [question] = openLocalMergeQuestions(db, root.id);
  const base = await tempDir("tidepool-task-checkouts-");
  await submitAnswer({ db, pollNow: () => {}, landing, workspace, workspacesDir: base }, getTask(db, question!.id)!, ["merge"], undefined, () => clock.now(), "webui");
  const after = attachUnsettledChild(db, clock, root.id);
  await completeThroughTaskCheckout(db, clock, workspace, after, "after.txt", "after the landing\n");

  await expect(landing.converge()).resolves.toEqual([
    { taskId: inside.id, verdict: { kind: "nothing_to_land", base: "main" } },
    { taskId: after.id, verdict: { kind: "landed", form: "local_merge_question" } },
  ]);
  expect(boardEvents(db, inside.id, "nothing_to_land").map(({ payload }) => payload)).toEqual([
    { kind: "nothing_to_land", base: "main", landed_tip: git(workspace.path, "rev-parse", `task/${inside.id}`) },
  ]);
});

// ADR 0500 決定5(story 16〜18): 決着の記録は必ず書き、着地を終える記録は写しを読み直し merge された head を取り込めてから書く。書けない回は書かず、次の回が書く
it.each([
  ["保護ブランチの写しを読み直せない", "refresh"],
  ["merge された head の commit を取り込めない", "fetch"],
] as const)("%s回は、決着の記録を残して着地を終える記録を書かず、次の回が書いて失敗 question を閉じる", async (_, broken) => {
  const { workspace, db, clock, github, landing, root } = await escalatedRoot(`landed-tip-unfinished-${broken}`);
  // GitHub が merge した head は、出元 repo にだけある(盤面の外の push)
  const head = await pushOutsideBoard(workspace, root.id);
  await mergeOutside(workspace, github, root.id, "squash");
  await landing.tick("outside_merge");
  expect(boardEvents(db, root.id, "pr_merge_observed").map(({ payload }) => payload)).toEqual([{ kind: "pr_merge_observed", pr_number: 1, head }]);
  const unreachable = broken === "refresh" ? workspace.repo! : workspace.head_repo!;
  renameSync(unreachable, `${unreachable}.away`);

  await expect(landing.converge()).resolves.toMatchObject([{ taskId: root.id, verdict: { kind: "failed" } }]);
  await recheckFor({ clock, landing }, 11);
  expect(boardEvents(db, root.id, "landing_finished")).toEqual([]);
  // 10分落ち続けても、失敗 question は1つ —— merge を記録した根の着地は断念に依らないので、出口は `retry` と `drop this work` だけ(ADR 0500 決定9)
  const open = promotionFailures(db, root.id).filter(({ status }) => status === "todo");
  expect(open.map(({ question_items }) => question_items?.[0]?.options)).toEqual([["retry", "drop this work"]]);
  expect(mergedPrRootIdsWithUnfinishedLandingInWorkspace(db, workspace.name)).toEqual([root.id]);

  renameSync(`${unreachable}.away`, unreachable);
  await recheckFor({ clock, landing }, 1);

  expect(boardEvents(db, root.id, "landing_finished").map(({ payload }) => payload)).toEqual([
    { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: head },
  ]);
  expect(mergedPrRootIdsWithUnfinishedLandingInWorkspace(db, workspace.name)).toEqual([]);
  expect(listBoard(db).filter((q) => q.question_pending_pr_promotion_task_id === root.id && q.status === "todo")).toEqual([]);
});

// ADR 0508 決定1・3: merge を記録した根の着地した tip は、刻む前に名前の場所の `refs/keep-around/<head>` で持つ —— 盤面の最後の push と同じ head でも
it.each([
  ["盤面の最後に push した値", false],
  ["盤面の外で push された値", true],
] as const)("squash で merge された根の着地を終えた後、merge された head(%s)は名前の場所の keep-around から辿れる", async (_, outside) => {
  const { workspace, db, github, landing, root } = await escalatedRoot(`landed-tip-keep-around-${outside ? "outside" : "pushed"}`);
  const head = outside ? await pushOutsideBoard(workspace, root.id) : lastPushedHead(db, root.id)!;
  await mergeOutside(workspace, github, root.id, "squash");
  await landing.tick("outside_merge");

  await landing.converge();

  expect(boardEvents(db, root.id, "landing_finished").map(({ payload }) => payload)).toEqual([
    { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: head },
  ]);
  expect(git(workspace.path, "for-each-ref", "--format=%(refname)", "--contains", head, "refs/keep-around/")).toBe(`refs/keep-around/${head}`);
});

// ADR 0508 決定3: keep-around が書けない回は着地を終える記録を書かずに投げ、次の回が書く
it("merge された head の keep-around を書けない回は着地を終える記録を書かず、書けるようになった次の回が書く", async () => {
  const { workspace, db, github, landing, root } = await escalatedRoot("landed-tip-keep-around-fails");
  const head = lastPushedHead(db, root.id)!;
  await mergeOutside(workspace, github, root.id, "squash");
  await landing.tick("outside_merge");
  const lock = join(workspace.path, ".git", "refs", "keep-around", `${head}.lock`);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, "");

  await expect(landing.converge()).resolves.toMatchObject([{ taskId: root.id, verdict: { kind: "failed", error: expect.stringContaining("cannot lock ref") } }]);
  expect(boardEvents(db, root.id, "landing_finished")).toEqual([]);

  rmSync(lock);
  await landing.converge();
  expect(boardEvents(db, root.id, "landing_finished")).toHaveLength(1);
  expect(git(workspace.path, "rev-parse", `refs/keep-around/${head}`)).toBe(head);
});

// ADR 0508 決定1・2 / ADR 0373 決定3: keep-around は基準に畳まれている —— 書き戻しは違いとして外さず、そのまま残る
it("merge された head の keep-around は、名前の場所の基準の書き戻しの後も残り、書き戻しが外した値に数えられない", async () => {
  const { workspace, db, clock, github, landing, root } = await escalatedRoot("landed-tip-keep-around-restore");
  const head = lastPushedHead(db, root.id)!;
  await mergeOutside(workspace, github, root.id, "squash");
  await landing.tick("outside_merge");
  await landing.converge();
  const stray = git(workspace.path, "rev-parse", "main");
  git(workspace.path, "update-ref", "refs/heads/stray", stray);

  expect(restoreBaseline(db, workspace, clock.now())).toEqual([{ ref: "refs/heads/stray", sha: stray }]);

  expect(git(workspace.path, "rev-parse", `refs/keep-around/${head}`)).toBe(head);
});

// ADR 0508 決定4: 名前の場所に無い着地した tip の下は内容比較で読み、着地を終えた祖先に `landed_tip_missing` を (祖先, tip) ごとに1度だけ刻む
// 別の checkout で登録し直した名前の記録の形 —— 盤面が書いた keep-around を消すと基準の違反になるので、名前の場所に一度も無い sha で刻む
const MISSING_TIP = "1".repeat(40);
const finishWithTip = (db: Db, clock: FakeClock, rootId: string, tip: string) =>
  appendEvent(db, { taskId: rootId, actorId: BOARD_ACTOR_ID, origin: "board", at: clock.now(), payload: { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: tip } });
const missingTipRecord = [{ actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "landed_tip_missing", landed_tip: MISSING_TIP } }];

/** 着地を終えた根の下に、内容を持って完了した子 —— 子の内容は保護ブランチに無い。`tip` は根の記録の着地した tip(`child` なら子の tip)。 */
async function landedRootWithDoneChild(name: string, tip: "missing" | "child") {
  const scene = await doneRoot(name);
  const child = attachUnsettledChild(scene.db, scene.clock, scene.root.id);
  await completeThroughTaskCheckout(scene.db, scene.clock, scene.workspace, child, "child.txt", "child\n");
  finishWithTip(scene.db, scene.clock, scene.root.id, tip === "missing" ? MISSING_TIP : git(scene.workspace.path, "rev-parse", `task/${child.id}`));
  return { ...scene, child: getTask(scene.db, child.id)! };
}

it("着地した tip が名前の場所に無い根の下の修理を収束が読むと、根に landed_tip_missing が2回の収束でも1件だけ刻まれる", async () => {
  const { workspace, db, clock, landing, root } = await doneRoot("landed-tip-missing");
  const repair = attachUnsettledChild(db, clock, root.id);
  await completeThroughTaskCheckout(db, clock, workspace, repair, "repair.txt", "fixed\n");
  finishWithTip(db, clock, root.id, MISSING_TIP);

  await expect(landing.converge()).resolves.toEqual([{ taskId: repair.id, verdict: { kind: "landed", form: "pull_request_opened", prNumber: 1 } }]);
  await landing.converge();

  expect(boardEvents(db, root.id, "landed_tip_missing")).toEqual(missingTipRecord);
});

it.each([
  ["拾い", "tako", (db: Db, workspace: WorkspaceConfig, task: Task) => prepareAtPickup(db, workspace, task)],
  ["start_work", "human", async (db: Db, workspace: WorkspaceConfig, task: Task, clock: FakeClock, workspacesDir: string) =>
    expect(await startWorkThroughHumanDoor({ db, pollNow: () => {}, workspace, workspacesDir }, task.id, () => clock.now(), "webui")).toMatchObject({ ok: true })],
] as const)("着地した tip が名前の場所に無い根の下の完了した子に足した孫は、%sで子の内容を内容比較で読んで子のブランチから切られ、根に landed_tip_missing が1件刻まれ、2つ目の孫でも増えない", async (door, assignee, start) => {
  const { workspace, db, clock, root, child } = await landedRootWithDoneChild(`landed-tip-missing-${assignee}`, "missing");
  const workspacesDir = await tempDir("tidepool-task-checkouts-");

  for (const _n of [1, 2]) {
    const grandchild = registerTask(db, { type: "work", title: door, purpose: "p", completion_criteria: "c", parent_id: child.id, assignee }, clock.now(), ...HUMAN_WEBUI);
    await start(db, workspace, grandchild, clock, workspacesDir);
    expect(git(workspace.path, "rev-parse", `task/${grandchild.id}`)).toBe(git(workspace.path, "rev-parse", `task/${child.id}`));
    expect(boardEvents(db, root.id, "landed_tip_missing")).toEqual(missingTipRecord);
  }
});

it("着地した tip が名前の場所で引ければ、それに含まれる完了した子の下に足した孫は保護ブランチから切られ、landed_tip_missing を刻まない", async () => {
  const { workspace, db, clock, root, child } = await landedRootWithDoneChild("landed-tip-resolved-pickup", "child");
  const grandchild = attachUnsettledChild(db, clock, child.id);

  await prepareAtPickup(db, workspace, grandchild);

  expect(git(workspace.path, "rev-parse", `task/${grandchild.id}`)).toBe(git(workspace.path, "rev-parse", "refs/remotes/origin/main"));
  expect(boardEvents(db, root.id, "landed_tip_missing")).toEqual([]);
});

it("着地を待つ完了タスクの数えは、着地した tip が名前の場所に無い根の下の完了した子の系譜を読んでも landed_tip_missing を刻まない", async () => {
  const { workspace, db, root, child } = await landedRootWithDoneChild("landed-tip-missing-count", "missing");

  expect(taskIdsAwaitingLanding(db, () => workspace, "tako", "tako")).toEqual([child.id]);

  expect(boardEvents(db, root.id, "landed_tip_missing")).toEqual([]);
});

// ADR 0500 決定9: merge の記録は、昇格の断念が効いていても根の着地を終える —— 削除の扉もそれまで断念に依らず拒む
it("昇格を断念した後に外で merge された根は、削除の扉に拒まれ続け、次の収束で着地を終える", async () => {
  const { workspace, db, clock, github, landing, root } = await escalatedRoot("landed-tip-abandoned-then-merged");
  registerPrPromotionFailureQuestion(db, root, "push rejected", clock.now());
  await answerPromotion(db, clock, landing, workspace, promotionFailures(db, root.id)[0]!, "abandon promotion");
  await mergeOutside(workspace, github, root.id, "merge commit");
  await landing.tick("outside_merge");
  expect(mergedPrRootIdsWithUnfinishedLandingInWorkspace(db, workspace.name)).toEqual([root.id]);

  await expect(convergeOn(landing, root.id)).resolves.toMatchObject({ kind: "nothing_to_land" });

  expect(boardEvents(db, root.id, "landing_finished")).toHaveLength(1);
  expect(mergedPrRootIdsWithUnfinishedLandingInWorkspace(db, workspace.name)).toEqual([]);
});

// ADR 0500 決定5 / ADR 0482 決定7: 収束の外で merge の決着を書いた口は収束を突き、収束の回の中で書いた決着は突かない
it("外の merge を観測した tick は収束を1回突き、収束の回が読んで刻んだ merge は突かない", async () => {
  const { workspace } = await makeLandingWorkspace("landed-tip-poke");
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const pollNow = vi.fn();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, pollNow, resolveAuthority: () => profile("escalate") });
  const roots = await Promise.all(["first", "second"].map(async (file) => {
    const root = landingWork(db, clock);
    checkoutTaskBranch(db, workspace, root.id, "main");
    commitWork(workspace.path, `${file}.txt`, "ready\n");
    git(workspace.path, "checkout", "main");
    return finish(db, clock, root);
  }));
  await landing.converge();
  const [first, second] = roots.map(({ id }) => getTask(db, id)!);

  github.scriptMergedOutside(first!.pr_number!);
  await landing.tick("outside_merge");
  expect(pollNow).toHaveBeenCalledOnce();

  // 修理が帰った根は収束が PR を読み、その回の中で決着を刻む
  await completeThroughTaskCheckout(db, clock, workspace, attachUnsettledChild(db, clock, second!.id), "repair.txt", "fixed\n");
  github.scriptMergedOutside(second!.pr_number!);
  pollNow.mockClear();
  await landing.converge();
  expect(boardEvents(db, second!.id, "pr_merge_observed")).toHaveLength(1);
  expect(pollNow).not.toHaveBeenCalled();
});

// ADR 0500 決定1・2(story 23): 運ぶ内容が無かった根の下でも同じ規則 —— その着地した tip に含まれる子孫は着地済み、含まれない子孫は自分で根になる
it("運ぶ内容が無かった根の下で、根の tip に含まれた修理は着地済みと刻まれ、その後に足した修理は自分の PR を開く", async () => {
  const { workspace } = await makeLandingWorkspace("landed-tip-nothing-to-land");
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github });
  const root = landingWork(db, clock);
  checkoutTaskBranch(db, workspace, root.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  git(workspace.path, "checkout", "main");
  finish(db, clock, root);
  const inside = attachUnsettledChild(db, clock, root.id);
  await completeThroughTaskCheckout(db, clock, workspace, inside, "inside.txt", "inside\n");
  // 根の内容(修理を含む)は盤面の外で保護ブランチに届いた —— 根に運ぶ内容は無い
  await squashTaskIntoOrigin(workspace, root.id);
  await refreshProtectedBranch(db, workspace, undefined, () => clock.now(), null);
  await expect(landing.converge()).resolves.toEqual([
    { taskId: root.id, verdict: { kind: "nothing_to_land", base: "refs/remotes/origin/main" } },
    { taskId: inside.id, verdict: { kind: "nothing_to_land", base: "refs/remotes/origin/main" } },
  ]);
  expect(boardEvents(db, root.id, "nothing_to_land").map(({ payload }) => payload)).toEqual([
    { kind: "nothing_to_land", base: "refs/remotes/origin/main", landed_tip: git(workspace.path, "rev-parse", `task/${root.id}`) },
  ]);
  const after = attachUnsettledChild(db, clock, root.id);
  await completeThroughTaskCheckout(db, clock, workspace, after, "after.txt", "after\n");

  await expect(landing.converge()).resolves.toEqual([{ taskId: after.id, verdict: { kind: "landed", form: "pull_request_opened", prNumber: 1 } }]);
  expect(ownDiff(workspace, after.id)).toEqual(["after.txt"]);
});

// ADR 0500 決定3 / ADR 0502 決定3: `external` の根も、外で merge された head で着地を終え、head の外の子孫は自分で根になる
it("external の根が外で merge された head で着地を終えたら、その head の外で根へ帰った修理は自分の PR を開く", async () => {
  const { workspace } = await makeLandingWorkspace("landed-tip-external");
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: () => profile("external") });
  const root = landingWork(db, clock);
  checkoutTaskBranch(db, workspace, root.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  git(workspace.path, "checkout", "main");
  finish(db, clock, root);
  await landing.converge();
  const merged = lastPushedHead(db, root.id)!;
  const repair = attachUnsettledChild(db, clock, root.id);
  await completeThroughTaskCheckout(db, clock, workspace, repair, "repair.txt", "fixed\n");
  expect(isAncestor(workspace, `task/${repair.id}`, `task/${root.id}`)).toBe(true);
  await mergeOutside(workspace, github, root.id, "squash");
  await landing.tick("outside_merge");

  await expect(landing.converge()).resolves.toEqual([
    { taskId: root.id, verdict: { kind: "nothing_to_land", base: "refs/remotes/origin/main" } },
    { taskId: repair.id, verdict: { kind: "landed", form: "pull_request_opened", prNumber: 2 } },
  ]);
  expect(boardEvents(db, root.id, "pr_merge_observed").map(({ payload }) => payload)).toEqual([{ kind: "pr_merge_observed", pr_number: 1, head: merged }]);
  expect(boardEvents(db, root.id, "landing_finished").map(({ payload }) => payload)).toEqual([
    { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: merged },
  ]);
  expect(ownDiff(workspace, repair.id)).toEqual(["repair.txt"]);
});

// ADR 0479 決定2(story 20): 走っている子孫の差分の始点は、帰り先が根から保護ブランチへ変わっても、ブランチを切った commit の記録から変わらない
it("根のブランチから切って走っている修理の差分の始点は、根の merge を記録して帰り先が保護ブランチに変わっても、切った commit のまま", async () => {
  const { workspace, db, clock, github, landing, root } = await escalatedRoot("landed-tip-diff-start");
  const rootTip = git(workspace.path, "rev-parse", `task/${root.id}`);
  const repair = attachUnsettledChild(db, clock, root.id);
  const place = await prepareAtPickup(db, workspace, repair);
  commitWork(place.path, "repair.txt", "fixed\n");
  // 完了の門の前半と同じく、盤面が tip を名前の場所へ引く(ADR 0356 決定3)
  const tip = acceptWorkerTip(db, place, repair.id, clock.now(), "completion_gate").tip;
  const running = (): Task => getTask(db, repair.id)!;
  expect(taskDiff(db, workspace, running(), () => clock.now(), tip)).toEqual({ forkSource: rootTip, start: rootTip });

  await mergeOutside(workspace, github, root.id, "squash");
  await landing.tick("outside_merge");
  await landing.converge();
  expect(boardEvents(db, root.id, "landing_finished")).toHaveLength(1);

  expect(taskDiff(db, workspace, running(), () => clock.now(), tip)).toEqual({
    forkSource: git(workspace.path, "rev-parse", "refs/remotes/origin/main"),
    start: rootTip,
  });
});
