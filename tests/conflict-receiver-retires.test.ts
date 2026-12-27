import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, listEvents } from "../src/events.js";
import { submitAnswer } from "../src/human-verbs.js";
import { judgedTip, judgeOwnInstructionChanges, raiseInstructionStop } from "../src/instruction-stop.js";
import { createLanding, settledByObservation } from "../src/landing.js";
import { exactProtectedBranchRef } from "../src/pickup-predicates.js";
import { getTask, listBoard, pickupTask, resolverMarkOf } from "../src/tasks.js";
import type { StopSession } from "../src/watchdog.js";
import { boardRefWriter, recordTaskCheckoutTip, taskRunPlaceForBoard, type WorkspaceConfig } from "../src/workspace.js";
import { BROKEN_LOOSE, type Break, danglingSymref, garbage, packedLine } from "./broken-ref.js";
import { unusedLanding } from "./fakes.js";
import { failRefWrite, GIT_FIXTURE_TEST_TIMEOUT, git, prepareAtPickup, quarantineQuestion, SETUP_REF_WRITE, shimGit } from "./harness.js";
import {
  answerPromotion,
  attachUnsettledChild,
  catchUpConflictRoot,
  commitOutOfBand,
  commitThroughTaskCheckout,
  completeResolver,
  completeThroughTaskCheckout,
  convergeOn,
  doneRoot,
  endRootLanding,
  escalatedRoot,
  handOffResolver,
  mergeBackResolverUnderRoot,
  profile,
  promotionFailures,
  resolversOf,
  settleConflictingRepair,
  settleRepairNotMergedBack,
  tearDownRepair,
} from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0504: conflict の受け手と、(書く先, 運ばれる側) を名指す question は、収束がその組を届いていない内容として導く間だけ生きる。
// 収束・完了の門の窓の外の場面と回答の扉はここで述べる(ADR 0107)。pickup の入口は tests/resolver-pickup-entrance.test.ts、MCP の complete_task と
// 指示の file の承認が通す完了は tests/open-pr-repair-push.test.ts。再現の土台は ADR 0500 の場面(tests/landing-landed-tip.test.ts)—— #4689 の観測。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const cancelOf = (db: Parameters<typeof listEvents>[0], taskId: string) => listEvents(db, taskId).find(({ kind }) => kind === "task_cancelled");

// ADR 0500 決定5: 書く先の pass は根の pass より前に走る —— 内容の出口では、根の着地を終える記録の前に、帰り先の判定が内容比較で根を着地済みと読む
it.each([
  [false, "nothing_to_land", 1],
  [true, "landing_finished", 2],
] as const)("根(PR: %s)の内容が盤面の外で保護ブランチに届いた後、todo のまま残った merge back の解き手は、次の収束で盤面の名義で cancel され、根は %s で着地を終え、修理は自分の PR を開く", async (pr, ended, prNumber) => {
  const scene = await mergeBackResolverUnderRoot(`receiver-retires-content-${pr ? "pr" : "no-pr"}`, { pr });
  const { db, landing, root, repair, resolver } = scene;
  await endRootLanding(scene, "content");

  await landing.converge();

  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
  expect(cancelOf(db, resolver.id)).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { reason: "content_compared" } } });
  expect(listEvents(db, root.id).map(({ kind }) => kind)).toContain(ended);
  await expect(repairOpensOwnPr(scene, repair)).resolves.toBe(prNumber);
});

/** 根の内容が保護ブランチに届いた後、自分で根になった修理の追いつきは根の file と conflict する —— 修理の下に立つ根の解き手は正当な受け手で、退かない。
 *  それが解いて完了した後の収束で修理が開いた PR の番号。 */
async function repairOpensOwnPr({ workspace, db, clock, landing }: Pick<Awaited<ReturnType<typeof doneRoot>>, "workspace" | "db" | "clock" | "landing">, repair: { id: string }) {
  const [own] = resolversOf(db, repair.id);
  expect(own?.status).toBe("todo");
  await completeResolver(db, clock, workspace, own!, (checkout) => writeFileSync(join(checkout, "repair.txt"), "from the root\nfixed\n"));
  await landing.converge();
  return getTask(db, repair.id)?.pr_number;
}

it("GitHub で PR が merge されて根が着地を終えた後、todo のまま残った merge back の解き手は、次の収束で着地を終えた根を名指して盤面の名義で cancel され、修理は自分の PR を開く", async () => {
  const scene = await mergeBackResolverUnderRoot("receiver-retires-merged", { pr: true });
  const { db, landing, root, repair, resolver } = scene;
  await endRootLanding(scene, "merged");
  expect(getTask(db, resolver.id)?.status).toBe("todo");

  await landing.converge();

  expect(getTask(db, resolver.id)?.status).toBe("cancelled");
  expect(cancelOf(db, resolver.id)).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { reason: "landing_ended", task: root.id } } });
  expect(getTask(db, repair.id)?.pr_number).toBe(2);
  // 盤面の cancel は倒れでない —— 退いた後、(task/<root>, 修理) の作業台の question も新しい解き手も立たない
  await landing.converge();
  expect(resolversOf(db, root.id).map(({ status }) => status)).toEqual(["cancelled"]);
  expect(listBoard(db).filter((task) => task.question_merge_back_target === `task/${root.id}`)).toEqual([]);
});

// ADR 0504 決定4: ref が基準から動いた workspace、Quarantine が開いている workspace では判じない —— 比較が Quarantine を立て、受け手は残る
it.each([
  ["moved", "書く先のブランチが盤面の外で動いた", (workspace: WorkspaceConfig, rootId: string) => void commitOutOfBand(workspace, `task/${rootId}`)],
  ["deleted", "運ばれる側のブランチが盤面の外で消された", (workspace: WorkspaceConfig, _rootId: string, repairId: string) => void git(workspace.path, "update-ref", "-d", `refs/heads/task/${repairId}`)],
] as const)("%s: 書く先の根が着地を終えた後でも、%s収束の回は workspace の Quarantine を立て、merge back の解き手を残す", async (key, _, tamper) => {
  const scene = await mergeBackResolverUnderRoot(`receiver-retires-refs-${key}`, { pr: true });
  const { workspace, db, landing, root, repair, resolver } = scene;
  await endRootLanding(scene, "merged");
  vi.spyOn(console, "error").mockImplementation(() => {});
  tamper(workspace, root.id, repair.id);

  await landing.converge();
  await landing.converge();

  expect(quarantineQuestion(db, "workspace", workspace.name)).toBeDefined();
  expect(getTask(db, resolver.id)?.status).toBe("todo");
});

// ADR 0504 決定2: 走っている解き手は、その session を止める手の中でだけ cancel する —— 止められなければ cancel せず、次の回が読み直す
it("書く先が着地を終えた走っている解き手は、収束が session を止めて cancel し、止められなければ cancel せず次の収束で cancel する", async () => {
  const scene = await mergeBackResolverUnderRoot("receiver-retires-running", { pr: true });
  const { workspace, db, clock, github, root, resolver } = scene;
  await endRootLanding(scene, "merged");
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
  expect(cancelOf(db, resolver.id)).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { reason: "landing_ended", task: root.id } } });
});

/** PR #1 の根(dial は escalate)の `task/<root>` への修理の merge back を名指す question が開いた場面。`workbench` は conflict を作業台が受けた question
 *  (この区切りの解き手を人間が cancel した後)、`delivery stop` は盤面のバグが配達を止めた question。どちらも根は PR の head の後に内容を受けている。 */
async function openQuestionOnRoot(name: string, kind: "workbench" | "delivery stop") {
  const scene = await escalatedRoot(name);
  const { workspace, db, clock, root } = scene;
  const repair = kind === "workbench" ? await settleConflictingRepair(db, clock, workspace, root) : await settleRepairNotMergedBack(db, clock, workspace, root.id);
  if (kind === "workbench") tearDownRepair(db, clock, workspace, repair);
  else {
    const restore = failRefWrite(db, `refs/heads/task/${root.id}`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    tearDownRepair(db, clock, workspace, repair);
    restore();
    await commitThroughTaskCheckout(db, clock, workspace, root, "later.txt", "later\n");
  }
  const question = listBoard(db).find((q) => q.type === "question" && (q.question_merge_back_target ?? q.question_merge_back_failure_target) === `task/${root.id}`)!;
  expect(question.status).toBe("todo");
  return { ...scene, repair, question };
}

/** `openQuestionOnRoot` の後、GitHub で PR が merge されて根が着地を終えた場面 —— 着地を終える回の書く先の pass ではまだ導かれるので、question は開いている。 */
async function landedRootWithOpenQuestion(name: string, kind: "workbench" | "delivery stop") {
  const scene = await openQuestionOnRoot(name, kind);
  await endRootLanding(scene, "merged");
  expect(getTask(scene.db, scene.question.id)?.status).toBe("todo");
  return scene;
}

/** 配達を止めた question に人間が答える(回答の経路)。 */
const answerQuestion = async ({ db, clock, workspace }: Awaited<ReturnType<typeof openQuestionOnRoot>>, question: { id: string }, answers: string[]) =>
  submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, workspace, workspacesDir: await tempDir("receiver-retires-workbenches-") }, getTask(db, question.id)!, answers, undefined, () => clock.now(), "webui");

it.each(["workbench", "delivery stop"] as const)("書く先の根が着地を終えた後の収束で、%s の question は着地を終えた根を名指して閉じ、作業台の question も解き手も立て直さない", async (kind) => {
  const { db, landing, root, question } = await landedRootWithOpenQuestion(`receiver-retires-question-${kind.replace(" ", "-")}`, kind);

  await landing.converge();
  await landing.converge();

  expect(getTask(db, question.id)?.status).toBe("done");
  expect(settledByObservation(db, question)).toBe("pair_retired_observed");
  expect(listEvents(db, question.id).find(({ kind }) => kind === "pair_retired_observed")?.payload).toEqual({ kind: "pair_retired_observed", retired: { reason: "landing_ended", task: root.id } });
  expect(listBoard(db).filter((task) => task.status === "todo" && (task.question_merge_back_target !== null || resolverMarkOf(db, task.id) !== undefined))).toEqual([]);
});

// ADR 0504 決定3: 収束が閉じる前の窓の回答 —— 運ばれない書く先には書かず、question を閉じ、運ばれないことを回答の結果で返す
it.each([
  ["workbench", "take in"],
  ["delivery stop", "retry"],
  ["delivery stop", "abandon"],
] as const)("書く先の根が着地を終えた後、収束が閉じる前の %s の question への `%s` は、根のブランチに書かず question を閉じ、運ばれないことを返す", async (kind, answer) => {
  const scene = await landedRootWithOpenQuestion(`receiver-retires-door-${answer.replace(" ", "-")}`, kind);
  const { workspace, db, root, question } = scene;
  const rootTip = git(workspace.path, "rev-parse", `task/${root.id}`);

  const answered = await answerQuestion(scene, question, [answer]);

  expect(answered.notice).toContain(`is no longer carried into task/${root.id}`);
  expect(getTask(db, question.id)?.status).toBe("done");
  expect(git(workspace.path, "rev-parse", `task/${root.id}`)).toBe(rootTip);
});

/** 追いつきの作業台の question が開いたまま、根の着地が終わった場面。 */
async function endedRootWithCatchUpQuestion(name: string) {
  const c = await catchUpConflictRoot(name, { fallen: true });
  await convergeOn(c.landing, c.repair.id);
  const [question] = promotionFailures(c.db, c.repair.id);
  appendEvent(c.db, {
    taskId: c.repair.id, actorId: BOARD_ACTOR_ID, origin: "board", at: c.clock.now(),
    payload: { kind: "nothing_to_land", base: "main", landed_tip: git(c.workspace.path, "rev-parse", c.target) },
  });
  return { ...c, question: question! };
}

// ADR 0504 決定1: 追いつきの作業台の question も、根の着地が終わるまでの間だけ生きる
it("根の着地が終わった後の収束で、追いつきの作業台の question は閉じる", async () => {
  const c = await endedRootWithCatchUpQuestion("receiver-retires-catch-up-question-converge");

  await c.landing.converge();

  expect(settledByObservation(c.db, getTask(c.db, c.question.id)!)).toBe("pair_retired_observed");
});

// ADR 0504 決定3: 収束が閉じる前の窓の回答
it("根の着地が終わった後、収束が閉じる前の追いつきの作業台の question への `abandon promotion` は、断念を刻まず question を閉じ、運ばれないことを返す", async () => {
  const c = await endedRootWithCatchUpQuestion("receiver-retires-catch-up-question-abandon");

  const answered = await answerPromotion(c.db, c.clock, c.landing, c.workspace, c.question, "abandon promotion");

  expect(answered.notice).toContain(`is no longer carried into ${c.target}`);
  expect(listEvents(c.db, c.repair.id).map(({ kind }) => kind)).not.toContain("landing_declined");
  expect(getTask(c.db, c.question.id)?.status).toBe("done");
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
  expect(cancelOf(c.db, resolver!.id)).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { reason: "landing_ended", task: c.repair.id } } });
});

// ADR 0504 決定1: 根の解き手が託した question(`task/<root>` と解き手のブランチを名指す作業台)も、根が内容で着地を終えた後は導かれず閉じる ——
// 昇格の失敗の question の着地の終わりの閉じ(ADR 0079 決定3)はこれを閉じない
it("根の解き手が人間に託した question は、根の内容が盤面の外で保護ブランチに届いて根が着地を終えた後の収束で閉じる", async () => {
  const c = await catchUpConflictRoot("receiver-retires-handoff");
  await convergeOn(c.landing, c.repair.id);
  const question = await handOffResolver(c, resolversOf(c.db, c.repair.id)[0]!);
  await c.advanceOrigin("repair.txt", "task version\n");

  await c.landing.converge();
  await c.landing.converge();

  expect(listEvents(c.db, c.repair.id).map(({ kind }) => kind)).toContain("nothing_to_land");
  expect(getTask(c.db, question.id)?.status).toBe("done");
  expect(settledByObservation(c.db, question)).toBe("pair_retired_observed");
});

/** PR の無い根の下の子 D(`settled` なら完了して根へ帰った、でなければ未決着)の `task/<D>` へ、D の file を変える修理 C が merge back すると conflict し、
 *  その解き手が `todo` のまま、根の内容が盤面の外で保護ブランチに届いた場面。 */
async function resolverOnChildBranch(name: string, settled: boolean) {
  const scene = await doneRoot(name);
  const { workspace, db, clock, root } = scene;
  const child = attachUnsettledChild(db, clock, root.id);
  if (settled) await completeThroughTaskCheckout(db, clock, workspace, child, "child.txt", "child\n");
  const repair = await settleRepairNotMergedBack(db, clock, workspace, child.id);
  await commitThroughTaskCheckout(db, clock, workspace, getTask(db, child.id)!, "repair.txt", "from the child\n");
  // 完了した D の変更は根へ帰り、C は D と conflict して D の下に解き手が立つ
  tearDownRepair(db, clock, workspace, repair);
  const [resolver] = resolversOf(db, child.id);
  expect(resolver?.status).toBe("todo");
  await endRootLanding(scene, "content");
  return { ...scene, resolver: resolver! };
}

// ADR 0053 決定1: 帰り先の判定は未決着の祖先を常に帰り先にする(ADR 0504 決定1 の導出がそれを読む) —— 根が着地を終えても、未決着の D の `task/<D>` の受け手は残る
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
  const scene = await mergeBackResolverUnderRoot("receiver-retires-unjudged", { pr: true });
  const { db, landing, root, repair, resolver } = scene;
  await endRootLanding(scene, "merged");
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  await shimGit({ fails: ["--is-ancestor", "fatal: the board cannot read the object store"] });

  await landing.converge();

  expect(getTask(db, resolver.id)?.status).toBe("todo");
  expect(logged.mock.calls.map(([message]) => String(message))).toContainEqual(expect.stringContaining(`could not judge whether refs/heads/task/${repair.id} is still carried into task/${root.id}`));
});

// ADR 0504 決定5: 運ばれる側がもう書く先に入っていれば、配達を止めた question への回答は今どおり何も言わずに閉じる —— 運ばれないとは言わない
it.each(["retry", "abandon"])("運ばれる側がもう書く先に入った後の、配達を止めた question への `%s` は、書かず、運ばれないと言わずに閉じる", async (answer) => {
  const scene = await openQuestionOnRoot(`receiver-retires-delivered-${answer}`, "delivery stop");
  const { workspace, db, root, repair, question } = scene;
  // setup: 修理の内容が盤面の口を通って根のブランチへ入った
  const [rootTip, repairTip] = [`task/${root.id}`, `task/${repair.id}`].map((branch) => git(workspace.path, "rev-parse", branch));
  const tree = git(workspace.path, "merge-tree", "--write-tree", rootTip!, repairTip!);
  const merged = git(workspace.path, "commit-tree", tree, "-p", rootTip!, "-p", repairTip!, "-m", "merge the repair");
  boardRefWriter(db, workspace, SETUP_REF_WRITE)(`refs/heads/task/${root.id}`, merged, () => git(workspace.path, "update-ref", `refs/heads/task/${root.id}`, merged));

  const answered = await answerQuestion(scene, question, [answer]);

  expect(answered.notice).toBeUndefined();
  expect(getTask(db, question.id)?.status).toBe("done");
  expect(git(workspace.path, "rev-parse", `task/${root.id}`)).toBe(merged);
});

/** 運ばれる側のブランチの壊れ方(ADR 0427 / ADR 0526)—— 1つの ref を読む git は、どれにも「無い」と同じ答えを返しうる。 */
const BROKEN_CARRIED: Array<[form: string, breaks: Break]> = [...BROKEN_LOOSE, ["packed-refs の壊れた行", packedLine], ["行き先の無い symref", danglingSymref]];

const REFUSED_ANSWERS = [["take in", "workbench"], ["abandon", "delivery stop"]] as const;

// ADR 0427 決定1・3: 読めない運ばれる側を「ブランチが無い」と読んで、何もせずに question を閉じない
it.each(REFUSED_ANSWERS.flatMap(([answer, kind]) => BROKEN_CARRIED.map(([form, breaks]) => [answer, form, kind, breaks] as const)))(
  "`%s` は、運ばれる側のブランチが壊れていれば(%s)、壊れた ref を名指して拒まれ、書く先に書かず、question は開いたままで workspace の Quarantine は立たない",
  async (answer, _, kind, breaks) => {
    const scene = await openQuestionOnRoot("receiver-retires-broken-carried", kind);
    const { workspace, db, root, repair, question } = scene;
    const rootTip = git(workspace.path, "rev-parse", `task/${root.id}`);
    const repairByHand = breaks(workspace, `refs/heads/task/${repair.id}`);

    const refused = (await answerQuestion(scene, question, [answer]).catch((err: unknown) => err)) as Error;

    expect(refused).toBeInstanceOf(DomainError);
    expect(refused.message).toMatch(/^git could not read /);
    expect(refused.message).toContain(`refs/heads/task/${repair.id}`);
    expect(refused.message).toContain(workspace.path);
    expect(getTask(db, question.id)?.status).toBe("todo");
    expect(quarantineQuestion(db, "workspace", workspace.name)).toBeUndefined();
    repairByHand();
    expect(git(workspace.path, "rev-parse", `task/${root.id}`)).toBe(rootTip);
  },
);

// 書く先が壊れていれば、git は「Not a valid object name」とだけ言う —— 扉は場所に訊いて、壊れた ref を名指す。行き先の無い symref は場所の並びに
// 出ないので、git が読めなかった ref 自身に訊く(ADR 0526 決定3)
it.each(REFUSED_ANSWERS.flatMap(([answer, kind]) => [
  [answer, "ゴミの入った loose ref", kind, garbage, /^git could not read a ref in /] as const,
  [answer, "行き先の無い symref", kind, danglingSymref, /^git could not read refs\/heads\/task\/\S+ in /] as const,
]))("書く先のブランチが壊れている間の `%s` も(%s)、壊れた ref を名指して拒まれ、question は開いたままで workspace の Quarantine は立たない", async (answer, _, kind, breaks, lead) => {
  const scene = await openQuestionOnRoot("receiver-retires-broken-target", kind);
  const { workspace, db, root, question } = scene;
  breaks(workspace, `refs/heads/task/${root.id}`);

  const refused = (await answerQuestion(scene, question, [answer]).catch((err: unknown) => err)) as Error;

  expect(refused).toBeInstanceOf(DomainError);
  expect(refused.message).toMatch(lead);
  expect(refused.message).toContain(`refs/heads/task/${root.id}`);
  expect(refused.message).toContain(workspace.path);
  expect(getTask(db, question.id)?.status).toBe("todo");
  expect(quarantineQuestion(db, "workspace", workspace.name)).toBeUndefined();
});

// ADR 0504 決定4: 判じられない組への `retry` は今どおり閉じ、収束に任せる —— ブランチが無いとは言わない
it("運ばれる側のブランチが壊れている間の `retry` は、諦められたともブランチが消えたとも言わずに閉じ、次の収束が ref を名指す workspace の Quarantine を立てる", async () => {
  const scene = await openQuestionOnRoot("receiver-retires-broken-retry", "delivery stop");
  const { workspace, db, landing, repair, question } = scene;
  garbage(workspace, `refs/heads/task/${repair.id}`);

  const answered = await answerQuestion(scene, question, ["retry"]);

  expect(answered.notice).toBeUndefined();
  expect(getTask(db, question.id)?.status).toBe("done");
  expect(quarantineQuestion(db, "workspace", workspace.name)).toBeUndefined();
  await landing.converge();
  expect(quarantineQuestion(db, "workspace", workspace.name)?.purpose).toContain(`refs/heads/task/${repair.id}`);
});

// ADR 0504 決定3・4: 指示の file の承認が通す完了の門も、判じられない組の解き手を退かせない
it("指示の file を変えて完了が止まった解き手への `approve` は、運ばれる側のブランチが壊れていても、`side_lost` で cancel せずに完了を通す", async () => {
  const { workspace, db, clock, repair, resolver } = await mergeBackResolverUnderRoot("receiver-retires-broken-approve", { pr: false });
  const { path: checkout } = await prepareAtPickup(db, workspace, resolver);
  writeFileSync(join(checkout, "repair.txt"), "from the root\nfixed\n");
  writeFileSync(join(checkout, "CLAUDE.md"), "A rule the resolver wrote.\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "--quiet", "--no-edit");
  const place = taskRunPlaceForBoard(db, resolver, () => workspace);
  const tip = recordTaskCheckoutTip(db, place, resolver.id, clock.now());
  const base = git(workspace.path, "merge-base", exactProtectedBranchRef(workspace), tip);
  const judged = judgeOwnInstructionChanges(db, workspace, resolver, "worker", judgedTip(workspace, base, tip), () => new Set());
  const question = raiseInstructionStop(db, getTask(db, resolver.id)!, workspace, judged, "completion_gate", { completion_report: "done", tree_context: null }, clock.now());
  vi.spyOn(console, "error").mockImplementation(() => {});
  garbage(workspace, `refs/heads/task/${repair.id}`);

  await submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, workspace, workspacesDir: await tempDir("receiver-retires-workbenches-") }, getTask(db, question.id)!, ["approve"], undefined, () => clock.now(), "webui");

  expect(getTask(db, resolver.id)?.status).toBe("done");
  expect(cancelOf(db, resolver.id)).toBeUndefined();
});

// ADR 0504 決定4 / ADR 0526: `side_lost` は、ブランチが無いと確かめられたときだけの理由
it("pickup の直前の読み直しは、運ばれる側のブランチが壊れていれば解き手を `side_lost` で退かせず、本当に無ければ退かせる", async () => {
  const { workspace, db, landing, repair, resolver } = await mergeBackResolverUnderRoot("receiver-retires-broken-pickup", { pr: false });
  const ref = `refs/heads/task/${repair.id}`;
  vi.spyOn(console, "error").mockImplementation(() => {});
  const repairByHand = garbage(workspace, ref);

  await expect(landing.cancelResolverBeforePickup(resolver)).resolves.toBe(false);
  expect(getTask(db, resolver.id)?.status).toBe("todo");

  repairByHand();
  git(workspace.path, "update-ref", "-d", ref);
  await expect(landing.cancelResolverBeforePickup(resolver)).resolves.toBe(true);
  expect(cancelOf(db, resolver.id)?.payload).toMatchObject({ resolver_retired: { reason: "side_lost" } });
});
