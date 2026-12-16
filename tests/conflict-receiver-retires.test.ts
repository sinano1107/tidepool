import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { listEvents } from "../src/events.js";
import { submitAnswer } from "../src/human-verbs.js";
import { createLanding, settledByObservation } from "../src/landing.js";
import { getTask, listBoard, listChildren, pickupTask, resolverMarkOf } from "../src/tasks.js";
import type { StopSession } from "../src/watchdog.js";
import { prepareConflictHandoff, recordTaskCheckoutTip, refreshProtectedBranch, releaseWorkspace, resolverRetiredAtCompletion } from "../src/workspace.js";
import { FakeGitHubClient, unusedLanding } from "./fakes.js";
import { checkoutTaskBranch, commitWork, failRefWrite, GIT_FIXTURE_TEST_TIMEOUT, git, makeLandingWorkspace, prepareAtPickup, shimGit, squashTaskIntoOrigin } from "./harness.js";
import {
  attachUnsettledChild,
  catchUpConflictRoot,
  commitThroughTaskCheckout,
  completeResolver,
  completeThroughTaskCheckout,
  convergeOn,
  escalatedRoot,
  finish,
  landingWork,
  mergeBackResolverUnderPrRoot,
  mergeOutside,
  openBoard,
  profile,
  resolversOf,
  settleConflictingRepair,
  settleRepairNotMergedBack,
  tearDownRepair,
} from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0504: conflict の受け手は、収束がその (書く先, 運ばれる側) を届いていない内容として導く間だけ生きる。
// 以下がこの規則を述べる唯一の場所(ADR 0107)。再現の土台は ADR 0500 の場面(tests/landing-landed-tip.test.ts)—— #4689 の観測。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const cancelOf = (db: Parameters<typeof listEvents>[0], taskId: string) => listEvents(db, taskId).find(({ kind }) => kind === "task_cancelled");

/** 根の file を変える修理が根へ merge back すると conflict し、その解き手が `todo` のまま根の内容が盤面の外で保護ブランチに届いた場面(PR の無い根)。 */
async function rootReachedProtectedUnderTodoResolver(name: string) {
  const { workspace } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github: new FakeGitHubClient() });
  const root = landingWork(db, clock);
  checkoutTaskBranch(db, workspace, root.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  git(workspace.path, "checkout", "main");
  finish(db, clock, root);
  const repair = await settleRepairNotMergedBack(db, clock, workspace, root.id);
  await commitThroughTaskCheckout(db, clock, workspace, getTask(db, root.id)!, "repair.txt", "from the root\n");
  tearDownRepair(db, clock, workspace, repair);
  const [resolver] = resolversOf(db, root.id);
  expect(resolver?.status).toBe("todo");
  await squashTaskIntoOrigin(workspace, root.id);
  await refreshProtectedBranch(db, workspace, undefined, () => clock.now(), null);
  return { workspace, db, clock, landing, root, repair, resolver: resolver! };
}

it("運ぶ内容が無かった根の下で todo のまま残った merge back の解き手は、次の収束で盤面の名義で cancel され、修理は自分の PR を開く", async () => {
  const { workspace, db, clock, landing, root, repair, resolver } = await rootReachedProtectedUnderTodoResolver("receiver-retires-nothing-to-land");
  await landing.converge();

  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
  // 書く先の pass は根の pass より前に走る —— 根の着地を終える記録の前で、帰り先は内容比較が保護ブランチと読んだ(ADR 0500 決定5)ので、記録を持つ task は無い
  expect(cancelOf(db, resolver.id)).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { landing_ended: null } } });
  expect(listEvents(db, root.id).map(({ kind }) => kind)).toContain("nothing_to_land");
  await expect(repairOpensOwnPr({ workspace, db, clock, landing }, repair)).resolves.toBe(1);
});

/** 根の内容が保護ブランチに届いた後、自分で根になった修理の追いつきは根の file と conflict する —— 修理の下に立つ根の解き手は正当な受け手で、退かない。
 *  それが解いて完了した後の収束で修理が開いた PR の番号。 */
async function repairOpensOwnPr({ workspace, db, clock, landing }: Pick<Awaited<ReturnType<typeof escalatedRoot>>, "workspace" | "db" | "clock" | "landing">, repair: { id: string }) {
  const [own] = resolversOf(db, repair.id);
  expect(own?.status).toBe("todo");
  await completeResolver(db, clock, workspace, own!, (checkout) => writeFileSync(join(checkout, "repair.txt"), "from the root\nfixed\n"));
  await landing.converge();
  return getTask(db, repair.id)?.pr_number;
}

it("GitHub で PR が merge されて根が着地を終えた後、todo のまま残った merge back の解き手は、次の収束で着地を終えた根を名指して盤面の名義で cancel され、修理は自分の PR を開く", async () => {
  const { workspace, db, github, landing, root, repair, resolver } = await mergeBackResolverUnderPrRoot("receiver-retires-merged");
  await mergeOutside(workspace, github, root.id, "merge commit");
  await landing.tick("outside_merge");
  await landing.converge();
  expect(listEvents(db, root.id).map(({ kind }) => kind)).toContain("landing_finished");
  expect(getTask(db, resolver.id)?.status).toBe("todo");

  await landing.converge();

  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
  expect(cancelOf(db, resolver.id)).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { landing_ended: root.id } } });
  expect(getTask(db, repair.id)?.pr_number).toBe(2);
  // 盤面の cancel は倒れでない —— 退いた後、(task/<root>, 修理) の作業台の question も新しい解き手も立たない
  await landing.converge();
  expect(resolversOf(db, root.id).map(({ status }) => status)).toEqual(["cancelled"]);
  expect(listBoard(db).filter((task) => task.question_merge_back_target === `task/${root.id}`)).toEqual([]);
});

it("PR のある根が内容で着地を終えた後、todo のまま残った merge back の解き手は、次の収束で盤面の名義で cancel され、修理は自分の PR を開く", async () => {
  const { workspace, db, clock, landing, root, repair, resolver } = await mergeBackResolverUnderPrRoot("receiver-retires-content");
  await squashTaskIntoOrigin(workspace, root.id);
  await refreshProtectedBranch(db, workspace, undefined, () => clock.now(), null);

  await landing.converge();

  expect(listEvents(db, root.id).find(({ kind }) => kind === "landing_finished")?.payload).toMatchObject({ basis: "content" });
  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
  expect(cancelOf(db, resolver.id)).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { landing_ended: null } } });
  await expect(repairOpensOwnPr({ workspace, db, clock, landing }, repair)).resolves.toBe(2);
});

// ADR 0504 決定2: 走っている解き手は、その session を止める手の中でだけ cancel する —— 止められなければ cancel せず、次の回が読み直す
it("書く先が着地を終えた走っている解き手は、収束が session を止めて cancel し、止められなければ cancel せず次の収束で cancel する", async () => {
  const { workspace, db, clock, github, landing, root, resolver } = await mergeBackResolverUnderPrRoot("receiver-retires-running");
  await mergeOutside(workspace, github, root.id, "merge commit");
  await landing.tick("outside_merge");
  await landing.converge();
  pickupTask(db, resolver, "worker", clock.now());
  const stopped: string[] = [];
  const stopSession: StopSession = (taskId, recordStop) => {
    stopped.push(taskId);
    if (stopped.length === 1) return "already ending";
    recordStop();
    return undefined;
  };
  const stopping = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, stopSession, resolveAuthority: () => profile("escalate") });

  await stopping.converge();
  expect(stopped).toEqual([resolver.id]);
  expect(getTask(db, resolver.id)?.status).toBe("in_progress");

  await stopping.converge();
  expect(stopped).toEqual([resolver.id, resolver.id]);
  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
  expect(cancelOf(db, resolver.id)).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { landing_ended: root.id } } });
});

// ADR 0504 決定3: 解き手の完了の門 —— 書く先が着地を終えた後の完了は、merge back も review もせず、盤面の名義で cancel して終える
it("書く先の根が着地を終えた後に解き手が完了しても、根のブランチへ merge back されず、review が付かず、盤面の名義で cancel される", async () => {
  const { workspace, db, clock, github, landing, root, resolver } = await mergeBackResolverUnderPrRoot("receiver-retires-completion");
  const place = await prepareAtPickup(db, workspace, pickupTask(db, resolver, "worker", clock.now())!);
  writeFileSync(join(place.path, "repair.txt"), "from the root\nfixed\n");
  git(place.path, "add", "-A");
  git(place.path, "commit", "--quiet", "--no-edit");
  await mergeOutside(workspace, github, root.id, "merge commit");
  await landing.tick("outside_merge");
  await landing.converge();
  expect(getTask(db, resolver.id)?.status).toBe("in_progress");
  const rootTip = git(workspace.path, "rev-parse", `task/${root.id}`);

  // complete_task の門と同じく、tip を記録してから判じる
  recordTaskCheckoutTip(db, place, resolver.id, clock.now());
  const retire = resolverRetiredAtCompletion(db, workspace, getTask(db, resolver.id)!, () => clock.now());
  expect(retire).toBeDefined();
  retire!(clock.now());
  releaseWorkspace(db, place, getTask(db, resolver.id)!, clock.now(), true, undefined, undefined, true);
  await landing.converge();

  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
  expect(cancelOf(db, resolver.id)).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { landing_ended: root.id } } });
  expect(git(workspace.path, "rev-parse", `task/${root.id}`)).toBe(rootTip);
  expect(listChildren(db, resolver.id)).toEqual([]);
});

/** PR #1 の根(dial は escalate)の `task/<root>` への修理の merge back を名指す question が開いたまま、GitHub で PR が merge されて根が着地を終えた場面。
 *  `workbench` は conflict を作業台が受けた question(この区切りの解き手を人間が cancel した後)、`delivery stop` は盤面のバグが配達を止めた question。
 *  どちらも根は PR の head の後に内容を受けているので、着地を終える回の書く先の pass ではまだ導かれる —— question は開いている。 */
async function landedRootWithOpenQuestion(name: string, kind: "workbench" | "delivery stop") {
  const scene = await escalatedRoot(name);
  const { workspace, db, clock, github, landing, root } = scene;
  if (kind === "workbench") tearDownRepair(db, clock, workspace, await settleConflictingRepair(db, clock, workspace, root));
  else {
    const repair = await settleRepairNotMergedBack(db, clock, workspace, root.id);
    const restore = failRefWrite(db, `refs/heads/task/${root.id}`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    tearDownRepair(db, clock, workspace, repair);
    restore();
    await commitThroughTaskCheckout(db, clock, workspace, root, "later.txt", "later\n");
  }
  const question = () => listBoard(db).find((q) => q.type === "question" && (q.question_merge_back_target ?? q.question_merge_back_failure_target) === `task/${root.id}`)!;
  expect(question().status).toBe("todo");
  await mergeOutside(workspace, github, root.id, "merge commit");
  await landing.tick("outside_merge");
  await landing.converge();
  expect(listEvents(db, root.id).map(({ kind }) => kind)).toContain("landing_finished");
  expect(question().status).toBe("todo");
  return { ...scene, question: question() };
}

it.each(["workbench", "delivery stop"] as const)("書く先の根が着地を終えた後の収束で、%s の question は独自の理由で閉じ、作業台の question も解き手も立て直さない", async (kind) => {
  const { db, landing, root, question } = await landedRootWithOpenQuestion(`receiver-retires-question-${kind.replace(" ", "-")}`, kind);

  await landing.converge();
  await landing.converge();

  expect(getTask(db, question.id)?.status).toBe("done");
  expect(settledByObservation(db, question)).toBe("receiver_retired_observed");
  expect(listEvents(db, question.id).find(({ kind }) => kind === "receiver_retired_observed")?.payload).toEqual({ kind: "receiver_retired_observed", landing_ended: root.id });
  expect(listBoard(db).filter((task) => task.status === "todo" && (task.question_merge_back_target !== null || resolverMarkOf(db, task.id) !== undefined))).toEqual([]);
});

// ADR 0504 決定3: 収束が閉じる前の窓の回答 —— 運ばれない書く先には書かず、question を閉じ、運ばれないことを回答の結果で返す
it.each([
  ["workbench", "take in"],
  ["delivery stop", "retry"],
  ["delivery stop", "abandon"],
] as const)("書く先の根が着地を終えた後、収束が閉じる前の %s の question への `%s` は、根のブランチに書かず question を閉じ、運ばれないことを返す", async (kind, answer) => {
  const { workspace, db, clock, root, question } = await landedRootWithOpenQuestion(`receiver-retires-door-${answer.replace(" ", "-")}`, kind);
  const rootTip = git(workspace.path, "rev-parse", `task/${root.id}`);

  const answered = await submitAnswer(
    { db, pollNow: () => {}, landing: unusedLanding, workspace, workspacesDir: await tempDir("receiver-retires-workbenches-") },
    getTask(db, question.id)!,
    [answer],
    undefined,
    () => clock.now(),
    "webui",
  );

  expect(answered.notice).toContain(`is no longer carried into task/${root.id}`);
  expect(getTask(db, question.id)?.status).toBe("done");
  expect(git(workspace.path, "rev-parse", `task/${root.id}`)).toBe(rootTip);
});

// ADR 0504 決定1: 根の追いつき (`task/<root>`, 保護ブランチ) は根の着地が終わるまで導かれる —— 内容の出口で終えた根の解き手は退く
it("保護ブランチとの conflict に立った根の解き手は、根の内容が盤面の外で保護ブランチに届いて根が着地を終えた後の収束で退く", async () => {
  const c = await catchUpConflictRoot("receiver-retires-root-catch-up");
  await convergeOn(c.landing, c.repair.id);
  const [resolver] = resolversOf(c.db, c.repair.id);
  expect(resolver?.status).toBe("todo");
  // 根の側の内容がそのまま保護ブランチに入った —— 運ぶ内容は無い
  await c.advanceOrigin("repair.txt", "task version\n");

  await expect(convergeOn(c.landing, c.repair.id)).resolves.toMatchObject({ kind: "nothing_to_land" });
  await c.landing.converge();

  expect(getTask(c.db, resolver!.id)?.status).toBe("cancelled");
  expect(cancelOf(c.db, resolver!.id)).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { landing_ended: c.repair.id } } });
});

// ADR 0504 決定1: 根の解き手が託した question(`task/<root>` と解き手のブランチを名指す作業台)も、根が内容で着地を終えた後は導かれず閉じる ——
// 昇格の失敗の question の着地の終わりの閉じ(ADR 0079 決定3)はこれを閉じない
it("根の解き手が人間に託した question は、根の内容が盤面の外で保護ブランチに届いて根が着地を終えた後の収束で閉じる", async () => {
  const c = await catchUpConflictRoot("receiver-retires-handoff");
  await convergeOn(c.landing, c.repair.id);
  const [raised] = resolversOf(c.db, c.repair.id);
  const resolver = pickupTask(c.db, raised!, "worker", c.clock.now())!;
  const place = await prepareAtPickup(c.db, c.workspace, resolver);
  git(place.path, "add", "-A");
  git(place.path, "commit", "--quiet", "--no-edit");
  const question = prepareConflictHandoff(c.db, resolver, place, c.workbenchBase, "both sides changed the same line", c.clock.now())("worker", c.clock.now());
  await c.advanceOrigin("repair.txt", "task version\n");

  await c.landing.converge();
  await c.landing.converge();

  expect(listEvents(c.db, c.repair.id).map(({ kind }) => kind)).toContain("nothing_to_land");
  expect(getTask(c.db, question.id)?.status).toBe("done");
  expect(settledByObservation(c.db, question)).toBe("receiver_retired_observed");
});

/** PR の無い根の下の子 D(`settled` なら完了して根へ帰った、でなければ未決着)の `task/<D>` へ、D の file を変える修理 C が merge back すると conflict し、
 *  その解き手が `todo` のまま、根の内容が盤面の外で保護ブランチに届いた場面。 */
async function resolverOnChildBranch(name: string, settled: boolean) {
  const { workspace } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github: new FakeGitHubClient() });
  const root = landingWork(db, clock);
  checkoutTaskBranch(db, workspace, root.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  git(workspace.path, "checkout", "main");
  finish(db, clock, root);
  const child = attachUnsettledChild(db, clock, root.id);
  if (settled) await completeThroughTaskCheckout(db, clock, workspace, child, "child.txt", "child\n");
  const repair = await settleRepairNotMergedBack(db, clock, workspace, child.id);
  await commitThroughTaskCheckout(db, clock, workspace, getTask(db, child.id)!, "repair.txt", "from the child\n");
  // 完了した D の変更は根へ帰り、C は D と conflict して D の下に解き手が立つ
  tearDownRepair(db, clock, workspace, repair);
  const [resolver] = resolversOf(db, child.id);
  expect(resolver?.status).toBe("todo");
  await squashTaskIntoOrigin(workspace, root.id);
  await refreshProtectedBranch(db, workspace, undefined, () => clock.now(), null);
  return { db, landing, root, resolver: resolver! };
}

// ADR 0504 の invariant: 帰り先の判定は未決着の祖先を常に帰り先にする —— 根が着地を終えても、未決着の D の `task/<D>` の受け手は残る
it.each([
  [true, "cancelled"],
  [false, "todo"],
] as const)("根が着地を終えた後、根の内容に含まれる子 D の書く先の解き手は退き、未決着の D の書く先の解き手は残る(D が完了済み: %s)", async (settled, status) => {
  const { db, landing, root, resolver } = await resolverOnChildBranch(`receiver-retires-child-${settled ? "settled" : "unsettled"}`, settled);

  await landing.converge();
  await landing.converge();

  expect(listEvents(db, root.id).map(({ kind }) => kind)).toContain("nothing_to_land");
  expect(getTask(db, resolver.id)?.status).toBe(status);
});

// ADR 0504 決定4: 判じられなければ退かせない —— 帰り先の判定の git の読みが落ちた回は受け手を残し、次の回が読み直す
it("書く先の根が着地を終えた後でも、帰り先の判定の git の読みが落ちる収束の回は、merge back の解き手を残す", async () => {
  const { workspace, db, github, landing, root, resolver } = await mergeBackResolverUnderPrRoot("receiver-retires-unjudged");
  await mergeOutside(workspace, github, root.id, "merge commit");
  await landing.tick("outside_merge");
  await landing.converge();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  await shimGit({ fails: ["--is-ancestor", "fatal: the board cannot read the object store"] });

  await landing.converge();

  expect(getTask(db, resolver.id)?.status).toBe("todo");
  expect(logged.mock.calls.map(([message]) => String(message))).toContainEqual(expect.stringContaining(`receiver ${resolver.id} stays`));
});
