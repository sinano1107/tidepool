import { beforeEach, expect, it, vi } from "vitest";
import { RunRerunRefusedError } from "../src/github.js";
import { createLanding, lastPushedHead } from "../src/landing.js";
import { createProtectedBranchCiWatch } from "../src/protected-branch-ci.js";
import { listBoard } from "../src/tasks.js";
import { GIT_FIXTURE_TEST_TIMEOUT } from "./harness.js";
import { answerHoldOnPr, boardEvents, escalatedRoot, profile } from "./landing-fixture.js";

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

  await c.watchOver(createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, github: c.github, workspace: c.workspace, resolveAuthority: () => profile("escalate") })).tick();

  expect(c.questions()).toHaveLength(1);
  expect(c.github.failedJobReruns).toEqual([MAIN_RUN]);
});
