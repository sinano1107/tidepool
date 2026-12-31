import { expect, it, vi } from "vitest";
import { listEvents } from "../src/events.js";
import { GitHubCallError } from "../src/github.js";
import { blockingRootOf } from "../src/landing.js";
import { cancelTaskDirectly, getTask, listBoard, type Task } from "../src/tasks.js";
import { awaitWindow, holdAfterMerge } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git } from "./harness.js";
import {
  answerHoldOnPr, askedPr, attachUnsettledChild, autoMergeOutcomeEvents, boardEvents, completeThroughTaskCheckout, failForTenMinutes, finish, mergeOutside, openPushedPr, queuedPr,
  readOnNextTick, resolvedPr, resolversOf,
} from "./landing-fixture.js";

// ADR 0265 決定6 の Status 追記(2026-12-31): 走査は、下に未決着の task が残る根の PR の決着を、Merge ダイヤルと着地の面に依らず読む。
// domain 層の釘(ADR 0107)。閉じたと記録した後の PR は tests/landing-reopened-pr.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** merge question に `hold` と答えた PR #1 の根。 */
async function heldPr(name: string) {
  const pr = await askedPr(name);
  await answerHoldOnPr(pr);
  return pr;
}

type Pr = Pick<Awaited<ReturnType<typeof queuedPr>>, "db" | "workspace" | "github" | "work">;

const blocked = ({ db, workspace }: Pr, id: string) => blockingRootOf(db, () => workspace)(getTask(db, id)!)?.kind;
const outcomes = ({ db, work }: Pr) => autoMergeOutcomeEvents(db, work.id).map(({ payload }) => payload.kind);
const reads = ({ github }: Pr) => github.stateChecks.length;

/** 閉じたことが根に1回だけ刻まれて告知され、下の修理 `repair` が塞がれている。 */
function expectCloseAnnounced(pr: Pr, repair: Task) {
  expect(outcomes(pr)).toEqual(["pr_close_observed"]);
  expect(boardEvents(pr.db, pr.work.id, "decision_logged")).toMatchObject([
    { payload: { line: expect.stringContaining("PR #1 was closed outside the board") } },
  ]);
  expect(blocked(pr, repair.id)).toBe("pr_closed");
}

/** merge が merge された head つきで根に1回だけ刻まれて着地が終わり、下の修理 `repair` は自分の PR で着地する。 */
async function expectMergeLanded(pr: Awaited<ReturnType<typeof heldPr | typeof queuedPr>>, repair: Task) {
  const merged = git(pr.workspace.path, "rev-parse", `task/${pr.work.id}`).toString().trim();
  // 収束も決着を刻むので、走査が刻んだことはその前に見る
  expect(outcomes(pr)).toEqual(["pr_merge_observed"]);
  await pr.landing.converge();
  await completeThroughTaskCheckout(pr.db, pr.clock, pr.workspace, repair, "repair.txt", "fixed\n");
  await pr.landing.converge();

  expect(autoMergeOutcomeEvents(pr.db, pr.work.id)).toMatchObject([{ payload: { kind: "pr_merge_observed", pr_number: 1, head: merged } }]);
  expect(boardEvents(pr.db, pr.work.id, "landing_finished")).toHaveLength(1);
  expect(getTask(pr.db, repair.id)!.pr_number).toBe(2);
}

it.each([
  ["無人 merge のキューで門を待つ PR", queuedPr, "queued-closed"],
  ["hold と答えた PR", heldPr, "held-closed"],
])("%s が GitHub で閉じられれば、走査が閉じたことを1回だけ刻んで根に告知し、下の修理は塞がれる", async (_, open, name) => {
  const pr = await open(name);
  const repair = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  pr.github.scriptClosedOutside(1);

  await pr.landing.tick("outside_merge");
  await pr.landing.tick("outside_merge");

  expectCloseAnnounced(pr, repair);
  // 門が開いても、キューの行はもう無い
  cancelTaskDirectly(pr.db, repair, null, pr.clock.now(), {}, "webui");
  expect(await readOnNextTick(pr.landing, pr.github)).toEqual([]);
});

it.each([
  ["無人 merge のキューで門を待つ PR", queuedPr, "queued-merged"],
  ["hold と答えた PR", heldPr, "held-merged"],
])("%s が GitHub で merge されれば、走査が merge された head つきで1回だけ刻み、根の着地が終わり、下の修理は自分の PR で着地する", async (_, open, name) => {
  const pr = await open(name);
  const repair = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  await mergeOutside(pr.workspace, pr.github, pr.work.id, "squash");

  await pr.landing.tick("outside_merge");
  await pr.landing.tick("outside_merge");
  await expectMergeLanded(pr, repair);
});

/** `hold` と答えた PR #1 を `settle` が GitHub で決着させ、未決着の task が無い間の走査が読まずに過ぎた後、修理が立って走査が読む。 */
async function repairedLate(name: string, settle: (pr: Pr) => unknown) {
  const pr = await heldPr(name);
  await settle(pr);
  const before = reads(pr);
  await pr.landing.tick("outside_merge");
  expect(reads(pr)).toBe(before);
  const repair = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  await pr.landing.tick("outside_merge");
  return { pr, repair };
}

it("hold と答えた PR が閉じられた後に修理が立っても、走査が閉じたことを刻んで根に告知し、修理は塞がれる", async () => {
  const { pr, repair } = await repairedLate("held-late-closed", ({ github }) => github.scriptClosedOutside(1));

  expectCloseAnnounced(pr, repair);
});

it("hold と答えた PR が merge された後に修理が立っても、走査が merge された head つきで刻み、根の着地が終わり、修理は自分の PR で着地する", async () => {
  const { pr, repair } = await repairedLate("held-late-merged", ({ workspace, github, work }) => mergeOutside(workspace, github, work.id, "squash"));

  await expectMergeLanded(pr, repair);
});

it("hold と答えた PR は、下の最後の未決着の task を cancel すれば読まれなくなる", async () => {
  const pr = await heldPr("held-cancelled");
  const repair = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  const before = reads(pr);
  await pr.landing.tick("outside_merge");
  expect(reads(pr)).toBe(before + 1);

  cancelTaskDirectly(pr.db, repair, null, pr.clock.now(), {}, "webui");
  await pr.landing.tick("outside_merge");

  expect(reads(pr)).toBe(before + 1);
});

it.each([
  ["無人 merge のキューで門を待つ PR", queuedPr, "queued-open"],
  ["hold と答えた PR", heldPr, "held-open"],
])("開いたままの%sは、CI が赤で conflict していても、1回の走査に1度読まれるだけで何も起こさない", async (_, open, name) => {
  const pr = await open(name);
  attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  pr.github.scriptCiStatus("failure");
  pr.github.scriptMergeable(1, "CONFLICTING");
  const board = listBoard(pr.db);
  const events = listEvents(pr.db, pr.work.id);
  const before = reads(pr);

  await pr.landing.tick("outside_merge");

  expect(reads(pr)).toBe(before + 1);
  expect(listBoard(pr.db)).toEqual(board);
  expect(listEvents(pr.db, pr.work.id)).toEqual(events);
});

/** CI が緑になる前の conflict で解き手が立った後、merge question に `hold` と答えた PR #1 の根。 */
async function heldResolvedPr(name: string) {
  const pr = await openPushedPr(name, "escalate");
  git(pr.workspace.path, "checkout", "main");
  finish(pr.db, pr.clock, pr.work);
  await pr.landing.converge();
  pr.publish("feature.txt", "protected version\n", "move main on GitHub");
  pr.github.scriptCiStatus("pending");
  pr.github.scriptMergeable(1, "CONFLICTING");
  await pr.landing.tick("outside_merge");
  await answerHoldOnPr(pr);
  return pr;
}

const resolverStatuses = ({ db, work }: Pr) => resolversOf(db, work.id).map(({ status }) => status);

it.each<[string, string, typeof resolvedPr | typeof heldResolvedPr, (pr: Pr) => unknown, string]>([
  ["無人 merge のキューの PR", "閉じられた", resolvedPr, ({ github }) => github.scriptClosedOutside(1), "pr_close_observed"],
  ["無人 merge のキューの PR", "merge された", resolvedPr, ({ github }) => github.scriptMergedOutside(1), "pr_merge_observed"],
  ["hold と答えた PR", "閉じられた", heldResolvedPr, ({ github }) => github.scriptClosedOutside(1), "pr_close_observed"],
  ["hold と答えた PR", "merge された", heldResolvedPr, ({ github }) => github.scriptMergedOutside(1), "pr_merge_observed"],
])("未決着の task が解き手だけの%sが GitHub で%sら、解き手を cancel する読みで決着も1回だけ刻まれ、読み直されない", async (_, __, open, settle, expected) => {
  const pr = await open("only-resolver");
  expect(resolverStatuses(pr)).toEqual(["todo"]);
  settle(pr);
  const before = reads(pr);

  await pr.landing.tick("outside_merge");
  expect(outcomes(pr)).toEqual([expected]);
  await pr.landing.tick("outside_merge");

  expect(resolverStatuses(pr)).toEqual(["cancelled"]);
  expect(outcomes(pr)).toEqual([expected]);
  expect(reads(pr)).toBe(before + 1);
});

it("閉じたと記録した根の、最後の未決着の task だった解き手を走査が cancel すれば、その走査から PR は読まれない", async () => {
  const pr = await resolvedPr("recorded-resolver");
  pr.github.scriptClosedOutside(1);
  await pr.landing.observeAutoMergeOutcomes("tako");
  expect(outcomes(pr)).toEqual(["pr_close_observed"]);
  const before = reads(pr);

  await pr.landing.tick("outside_merge");

  expect(resolverStatuses(pr)).toEqual(["cancelled"]);
  expect(reads(pr)).toBe(before);
});

it("盤面が merge している間に修理が立っても、走査は決着を刻まず、盤面の merge だけが残る", async () => {
  const pr = await queuedPr("queued-merging");
  pr.github.scriptCiStatus("success");
  const window = awaitWindow();
  holdAfterMerge(pr.github, window.hold);
  const merging = pr.landing.tick("auto_merge");
  await window.entered;
  try {
    attachUnsettledChild(pr.db, pr.clock, pr.work.id);
    const before = reads(pr);
    await pr.landing.tick("outside_merge");
    expect(reads(pr)).toBe(before + 1);
    expect(outcomes(pr)).toEqual([]);
  } finally {
    window.open();
    await merging;
  }
  expect(outcomes(pr)).toEqual(["pr_merged"]);
});

it("hold と答えた PR の読みが GitHub の側で10分落ち続ければ question が立ち、決着とは読まれず、読めれば閉じる", async () => {
  const pr = await heldPr("held-unreadable");
  attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  const asked = () => listBoard(pr.db).filter((task) => task.question_quarantine_kind === "remoteFailure" && task.status === "todo");
  pr.github.scriptStateReadFailure(1, new GitHubCallError(new Error("HTTP 502: Bad Gateway")));

  await failForTenMinutes(pr, "outside_merge");
  expect(asked()).toHaveLength(1);
  expect(outcomes(pr)).toEqual([]);

  pr.github.scriptStateReadFailure(1, null);
  await pr.landing.tick("outside_merge");
  expect(asked()).toEqual([]);
});
