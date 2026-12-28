import { beforeEach, expect, it, vi } from "vitest";
import { RunRerunRefusedError } from "../src/github.js";
import { createLanding, lastPushedHead } from "../src/landing.js";
import { createProtectedBranchCiWatch } from "../src/protected-branch-ci.js";
import { listBoard } from "../src/tasks.js";
import { GIT_FIXTURE_TEST_TIMEOUT } from "./harness.js";
import { answerHoldOnPr, boardEvents, completeThroughTaskCheckout, escalatedRoot, landingWork, profile } from "./landing-fixture.js";

// ADR 0535 決定4: 保護ブランチの CI が cancel か未報告のために PR が待ち、盤面にできることが尽きたら、赤と同じ question で知らせる。
// domain 層の釘(ADR 0107): 着地の tick が刻んだ本物の待ちの上で見張りを撃ち、盤面の question を読む。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const MINUTE = 60_000;
const [LATER, BASE, OLDER] = ["c", "b", "a"].map((digit) => digit.repeat(40)) as [string, string, string];
const MAIN_RUN = "201";
const commit = (sha: string, verdict?: string | null, runId = "299") => ({ sha, checks: verdict === undefined ? [] : [{ name: "test", verdict, runId }] });

/** PR #1 の CI が、保護ブランチの commit `BASE` との組で落ちた根と、その盤面の見張り。 */
async function waitingRoot(name: string) {
  const scene = await escalatedRoot(name);
  const { db, clock, github, workspace, root } = scene;
  const head = lastPushedHead(db, root.id)!;
  github.scriptChecks([{ name: "test", verdict: "FAILURE", runId: "101", jobId: "9001" }]);
  github.scriptJobLogs({ "9001": `test\tRun actions/checkout@v7\t2026-12-21T02:17:01.3023041Z HEAD is now at 0ecf3fe Merge ${head} into ${BASE}` });
  const watchOver = (landing = scene.landing) => createProtectedBranchCiWatch({ db, clock, github, resolveWorkspace: () => workspace, landing });
  const watch = watchOver();
  /** 着地の10分の tick と、その後の見張りの1回。 */
  const pass = async () => {
    await scene.landing.tick("outside_merge");
    await watch.tick();
  };
  const questions = () => listBoard(db).filter((task) => task.question_quarantine_kind === "protectedBranchCi" && task.status === "todo");
  return { ...scene, watch, watchOver, pass, questions };
}

/** base の run の1回の再実行が済み、また cancel された。 */
async function cancelledTwice(name: string) {
  const c = await waitingRoot(name);
  c.github.scriptProtectedBranchCommits([commit(BASE, "CANCELLED", MAIN_RUN), commit(OLDER, "SUCCESS")]);
  await c.pass();
  expect(c.questions()).toEqual([]);
  await c.clock.advance(10 * MINUTE);
  await c.pass();
  return c;
}

it("PR が待つ base の cancel された run を1回再実行してもまた cancel されれば、より古い commit が緑でも question を立て、待つ PR と run を名指す", async () => {
  const c = await cancelledTwice("ci-wait-cancelled");

  expect(c.github.failedJobReruns).toEqual([MAIN_RUN]);
  const [question, ...rest] = c.questions();
  expect(rest).toEqual([]);
  expect(question!.title).toBe(`CI on main of workspace ${c.workspace.name} was cancelled`);
  for (const said of [BASE, `/actions/runs/${MAIN_RUN}`, "PR #1", "no PR waits for it any more"]) expect(question!.purpose).toContain(said);
});

it("GitHub が base の run の再実行を断れば、手は尽きている", async () => {
  const c = await waitingRoot("ci-wait-refused");
  c.github.scriptProtectedBranchCommits([commit(BASE, "CANCELLED", MAIN_RUN)]);
  c.github.scriptRerunFailures({ [MAIN_RUN]: new RunRerunRefusedError(MAIN_RUN, "Resource not accessible by integration") });

  await c.pass();

  expect(c.questions()).toHaveLength(1);
});

it("PR が待つ base が未報告なら、待ちの記録から5分の猶予を過ぎてから question を立てる", async () => {
  const c = await waitingRoot("ci-wait-unreported");
  c.github.scriptProtectedBranchCommits([commit(BASE), commit(OLDER, "SUCCESS")]);
  await c.pass();
  await c.clock.advance(5 * MINUTE - 1);
  await c.pass();
  expect(c.questions()).toEqual([]);

  await c.clock.advance(1);
  await c.pass();

  expect(c.questions().map(({ title }) => title)).toEqual([`CI on main of workspace ${c.workspace.name} was not reported`]);
});

it("base より後の commit に実行中のものがある間は、その結果を待って question を立てない", async () => {
  const c = await waitingRoot("ci-wait-later-running");
  c.github.scriptProtectedBranchCommits([commit(LATER, null), commit(BASE)]);
  await c.pass();
  await c.clock.advance(10 * MINUTE);
  await c.pass();
  expect(c.questions()).toEqual([]);

  c.github.scriptProtectedBranchCommits([commit(LATER, "CANCELLED"), commit(BASE)]);
  await c.pass();
  expect(c.questions()).toHaveLength(1);
});

it("cancel と未報告は、待つ PR が無ければ知らせない", async () => {
  const c = await escalatedRoot("ci-wait-nobody");
  c.github.scriptProtectedBranchCommits([commit(BASE, "CANCELLED", MAIN_RUN), commit(OLDER)]);
  await c.clock.advance(10 * MINUTE);

  await createProtectedBranchCiWatch({ db: c.db, clock: c.clock, github: c.github, resolveWorkspace: () => c.workspace, landing: c.landing }).tick();

  expect(listBoard(c.db).filter((task) => task.question_quarantine_kind !== null)).toEqual([]);
  expect(c.github.failedJobReruns).toEqual([]);
});

type Scene = Awaited<ReturnType<typeof waitingRoot>>;
const settled: Array<[string, string, (c: Scene) => unknown]> = [
  ["GitHub で merge された", "merged", (c) => c.github.scriptMergedOutside(1)],
  ["GitHub で閉じられた", "closed", (c) => c.github.scriptClosedOutside(1)],
  ["人間が hold で断った", "held", (c) => answerHoldOnPr(c)],
  ["外の push で head が動いた", "moved", (c) => c.github.scriptHead(1, "e".repeat(40))],
];

it.each(settled)("待っていた PR が%sなら、待ちの記録があっても question は立たない", async (_, slug, settle) => {
  const c = await waitingRoot(`ci-wait-gone-${slug}`);
  c.github.scriptProtectedBranchCommits([commit(BASE), commit(OLDER, "SUCCESS")]);
  await c.pass();
  await c.clock.advance(10 * MINUTE);

  await settle(c);
  await c.watch.tick();

  expect(c.questions()).toEqual([]);
});

it.each(settled)("待っていた PR が%sなら、開いていた question は回答なしで閉じる", async (_, slug, settle) => {
  const c = await cancelledTwice(`ci-wait-ended-${slug}`);
  const [question] = c.questions();

  await settle(c);
  await c.watch.tick();

  expect(c.questions()).toEqual([]);
  expect(boardEvents(c.db, question!.id, "quarantine_released")).toHaveLength(1);
});

it("base より後の commit の緑を読めば閉じる", async () => {
  const c = await cancelledTwice("ci-wait-later-green");

  c.github.scriptProtectedBranchCommits([commit(LATER, "SUCCESS"), commit(BASE, "CANCELLED", MAIN_RUN)]);
  await c.watch.tick();

  expect(c.questions()).toEqual([]);
});

it("知らせた後に保護ブランチの赤が確定すれば、赤の question に立て直す —— 開いているのは1枚のまま", async () => {
  const c = await cancelledTwice("ci-wait-turns-red");
  const [cancelled] = c.questions();
  c.github.scriptProtectedBranchCommits([commit(LATER, "FAILURE", "301"), commit(BASE, "CANCELLED", MAIN_RUN)]);
  c.github.scriptRunAttempts({ "301": 2 });

  await c.watch.tick();

  expect(c.questions().map(({ title }) => title)).toEqual([`CI on main of workspace ${c.workspace.name} is red`]);
  expect(boardEvents(c.db, cancelled!.id, "quarantine_released")).toHaveLength(1);
});

it("回答の検査は、待つ PR に手が尽きたままなら拒み、結果待ちになれば通す", async () => {
  const c = await cancelledTwice("ci-wait-recheck");
  const value = c.questions()[0]!.question_quarantine_value!;

  await expect(c.watch.recheck(value)).rejects.toThrow(`the CI of commit ${BASE} on main still holds back PR #1`);
  c.github.scriptProtectedBranchCommits([commit(LATER, null), commit(BASE, "CANCELLED", MAIN_RUN)]);
  await expect(c.watch.recheck(value)).resolves.toBeUndefined();
});

it("起動し直した盤面も、記録した1回の再実行を済んだと数える", async () => {
  const c = await waitingRoot("ci-wait-restart");
  c.github.scriptProtectedBranchCommits([commit(BASE, "CANCELLED", MAIN_RUN)]);
  await c.pass();
  await c.clock.advance(10 * MINUTE);

  await c.watchOver(restartedLanding(c)).tick();

  expect(c.questions()).toHaveLength(1);
  expect(c.github.failedJobReruns).toEqual([MAIN_RUN]);
});

/** 見張りが赤い base の run を再実行させた後、その run が cancel された。 */
async function redThenCancelled(name: string) {
  const c = await waitingRoot(name);
  c.github.scriptProtectedBranchCommits([commit(BASE, "FAILURE", MAIN_RUN), commit(OLDER, "SUCCESS")]);
  await c.pass();
  expect(c.github.failedJobReruns).toEqual([MAIN_RUN]);
  c.github.scriptProtectedBranchCommits([commit(BASE, "CANCELLED", MAIN_RUN), commit(OLDER, "SUCCESS")]);
  await c.clock.advance(10 * MINUTE);
  return c;
}

/** `c` と同じ DB と GitHub の上で起動し直した盤面の着地。 */
const restartedLanding = ({ db, clock, github, workspace }: Scene) =>
  createLanding({ defaultAgentName: "tako", db, clock, github, workspace, resolveAuthority: () => profile("escalate") });

it.each<[string, (c: Scene) => Scene["landing"]]>([
  ["動き続けた盤面", (c) => c.landing],
  ["起動し直した盤面", restartedLanding],
])("赤を理由に再実行した run が cancel されれば、%sは3回目の attempt を撃たず、手は尽きたと知らせる", async (_, landingOf) => {
  const c = await redThenCancelled("ci-wait-red-cancelled");
  const landing = landingOf(c);

  await landing.tick("outside_merge");
  await c.watchOver(landing).tick();

  expect(c.github.failedJobReruns).toEqual([MAIN_RUN]);
  expect(c.questions().map(({ title }) => title)).toEqual([`CI on main of workspace ${c.workspace.name} was cancelled`]);
});

it("赤を理由に再実行した run の cancel を知らせた後に起動し直しても、着地の tick より前の回答を拒む", async () => {
  const c = await redThenCancelled("ci-wait-red-cancelled-recheck");
  await c.pass();
  const value = c.questions()[0]!.question_quarantine_value!;

  await expect(c.watchOver(restartedLanding(c)).recheck(value)).rejects.toThrow("still holds back PR #1");
});

it("より古い commit の赤がまだ確定していなくても、手の尽きた待ちを知らせ、赤が確定すれば赤の question に立て直す", async () => {
  const c = await waitingRoot("ci-wait-over-unconfirmed-red");
  c.github.scriptProtectedBranchCommits([commit(BASE, "CANCELLED", MAIN_RUN), commit(OLDER, "FAILURE", "301")]);
  c.github.scriptRunAttempts({ "301": new Error("HTTP 502: Bad Gateway") });
  await c.pass();
  await c.clock.advance(10 * MINUTE);
  await c.pass();
  expect(c.questions().map(({ title }) => title)).toEqual([`CI on main of workspace ${c.workspace.name} was cancelled`]);

  c.github.scriptRunAttempts({ "301": 2 });
  await c.pass();
  expect(c.questions().map(({ title }) => title)).toEqual([`CI on main of workspace ${c.workspace.name} is red`]);
});

it("base より後の commit の赤がまだ確定していない間は、その再実行の結果を待って question を立てない", async () => {
  const c = await waitingRoot("ci-wait-under-unconfirmed-red");
  c.github.scriptProtectedBranchCommits([commit(LATER, "FAILURE", "301"), commit(BASE, "CANCELLED", MAIN_RUN)]);
  c.github.scriptRunAttempts({ "301": new Error("HTTP 502: Bad Gateway") });
  await c.pass();
  await c.clock.advance(10 * MINUTE);
  await c.pass();

  expect(c.questions()).toEqual([]);
});

const MID = "d".repeat(40);

/** `BASE` を待つ PR #1 と `base` を待つ PR #2 が、どちらの run も1回の再実行の後にまた cancel されて待つ盤面。question は PR #1 の待ちを名指す。 */
async function twoWaits(name: string, base: string) {
  const c = await waitingRoot(name);
  const task = landingWork(c.db, c.clock);
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, task, "second.txt", "ready\n");
  await c.landing.converge();
  const merges = [[c.root.id, BASE], [task.id, base]].map(([root, into]) =>
    `test\tRun actions/checkout@v7\t2026-12-21T02:17:01.3023041Z HEAD is now at 0ecf3fe Merge ${lastPushedHead(c.db, root!)} into ${into}`);
  c.github.scriptJobLogs({ "9001": merges.join("\n") });
  c.github.scriptProtectedBranchCommits([commit(LATER, "CANCELLED", "301"), commit(MID, "CANCELLED", "302"), commit(BASE, "CANCELLED", MAIN_RUN)]);
  await c.pass();
  await c.clock.advance(10 * MINUTE);
  await c.pass();
  const [question, ...rest] = c.questions();
  expect(rest).toEqual([]);
  expect(question!.purpose).toContain(`Commit ${BASE}`);
  return { ...c, question: question! };
}

it("名指した待ちが終わり、別の commit を待つ PR が残れば、その待ちの question に立て直し、回答の検査も今の待ちだけを見る", async () => {
  const c = await twoWaits("ci-wait-other-base", LATER);
  c.github.scriptClosedOutside(1);
  await expect(c.watch.recheck(c.question.question_quarantine_value!)).resolves.toBeUndefined();

  await c.pass();

  const [next, ...rest] = c.questions();
  expect(rest).toEqual([]);
  expect(next!.purpose).toContain(`Commit ${LATER}`);
  expect(next!.purpose).toContain("Waiting for it: PR #2.");
  expect(boardEvents(c.db, c.question.id, "quarantine_released")).toHaveLength(1);
  await expect(c.watch.recheck(next!.question_quarantine_value!)).rejects.toThrow(`the CI of commit ${LATER} on main still holds back PR #2`);
});

it("名指した待ちが結果待ちに戻り、別の commit の待ちに手が尽きていれば、その待ちの question に立て直す", async () => {
  const c = await twoWaits("ci-wait-other-stuck", LATER);
  c.github.scriptProtectedBranchCommits([commit(LATER, "CANCELLED", "301"), commit(MID, null, "302"), commit(BASE, "CANCELLED", MAIN_RUN)]);

  await c.pass();

  expect(c.questions().map(({ purpose }) => purpose)).toEqual([expect.stringContaining(`Commit ${LATER}`)]);
});

it("同じ commit を待つ PR の一方だけが閉じれば、同じ question が残りの PR だけを名指す", async () => {
  const c = await twoWaits("ci-wait-same-base", BASE);
  expect(c.question.purpose).toContain("Waiting for it: PR #1, PR #2.");
  c.github.scriptClosedOutside(1);

  await c.pass();

  expect(c.questions().map(({ id }) => id)).toEqual([c.question.id]);
  expect(c.questions()[0]!.purpose).toContain("Waiting for it: PR #2.");
});

it("待つ理由が cancel から未報告に変われば、cancel の question を閉じ、未報告の猶予が過ぎてから立て直す", async () => {
  const c = await cancelledTwice("ci-wait-reason-changed");
  const [cancelled] = c.questions();
  c.github.scriptProtectedBranchCommits([commit(BASE), commit(OLDER, "SUCCESS")]);
  await expect(c.watch.recheck(cancelled!.question_quarantine_value!)).resolves.toBeUndefined();

  await c.pass();
  expect(c.questions()).toEqual([]);

  await c.clock.advance(5 * MINUTE);
  await c.pass();
  expect(c.questions().map(({ title }) => title)).toEqual([`CI on main of workspace ${c.workspace.name} was not reported`]);
  await expect(c.watch.recheck(c.questions()[0]!.question_quarantine_value!)).rejects.toThrow("still holds back PR #1");
});
