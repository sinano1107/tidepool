import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { listEvents } from "../src/events.js";
import type { GitHubAuth } from "../src/github-auth.js";
import { completeThroughHumanDoor, startWorkThroughHumanDoor, submitAnswer, takeInWorkThroughHumanDoor } from "../src/human-verbs.js";
import { landingState, registerPrPromotionFailureQuestion } from "../src/landing.js";
import { openQuarantineQuestion } from "../src/quarantine.js";
import { getTask, listBoard, registerTask, type Task } from "../src/tasks.js";
import { workbenchPath } from "../src/workbench.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, HUMAN_WORK_COMPLETION } from "./harness.js";
import { fetchHeldAtToken, mergeOnGitHub, promotionFailures, reefWithPrRootAndChild, reRegister, reRegisterOnFreshClone, withTasksSetAside } from "./landing-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// ADR 0440: 人間担当の work の `start_work` は、閉じた根に塞がれた子を扉が自分で読んで拒み、何も書かない。domain 層の釘(ADR 0107)。

/** `reef` で PR #1 を開いた根 R の盤面と、R の下の人間担当の work の扉。 */
async function reefWithHumanDoors() {
  const c = await reefWithPrRootAndChild("escalate");
  const { db, clock, reef, github, landing, root } = c;
  const workspacesDir = join(reef.admin.workspacesBaseDir, "workbenches");
  const deps = (githubAuth?: GitHubAuth) => ({ db, pollNow: () => {}, landing, resolveWorkspace: reef.resolve, github, workspacesDir, githubAuth });
  const humanChild = () =>
    registerTask(db, { type: "work", title: "by hand", purpose: "p", completion_criteria: "c", parent_id: root.id, assignee: HUMAN_ACTOR_ID }, clock.now(), ...HUMAN_WEBUI);
  /** 人間が R の昇格失敗の question に「drop this work」と答える。 */
  const drop = async () => {
    registerPrPromotionFailureQuestion(db, root, "push rejected", clock.now());
    const question = promotionFailures(db, root.id).find(({ status }) => status === "todo")!;
    await submitAnswer(deps(), getTask(db, question.id)!, ["drop this work"], undefined, () => clock.now(), "webui");
  };
  /** R の PR が GitHub で閉じられ、盤面がそれを観測する。 */
  const closeOutside = async () => {
    github.scriptClosedOutside(1);
    await landing.tick("outside_merge");
    expect(landingState(db, getTask(db, root.id)!)).toBe("close_observed");
  };
  const start = (h: Task, auth?: GitHubAuth) => startWorkThroughHumanDoor(deps(auth), h.id, () => clock.now(), "webui");
  /** 盤面の行・H の event・名前の場所の ref・作業台の有無。 */
  const state = (h: Task) => ({
    board: listBoard(db),
    task: getTask(db, h.id),
    events: listEvents(db, h.id),
    refs: git(reef.resolve("reef").path, "for-each-ref"),
    workbench: existsSync(workbenchPath(workspacesDir, { task: h.id })),
  });
  const expectRefusedUntouched = (h: Task, result: unknown, error: string, before: ReturnType<typeof state>) => {
    expect(result).toEqual({ ok: false, failure: { kind: "domain_error", error } });
    expect(state(h)).toEqual(before);
    expect(before.workbench).toBe(false);
    expect(openQuarantineQuestion(db, "workspace", "reef")).toBeUndefined();
  };
  return { ...c, deps, humanChild, drop, closeOutside, start, state, expectRefusedUntouched };
}

const droppedRefusal = (root: Task) =>
  `cannot start work: this task's work returns to the branch of task ${root.id}, which a human dropped with PR #1 left as it was, so it would not land. ` +
  "Answer the board's question about the work that appeared under it: after `continue this work` or `continue in a new PR`, whichever it offers, you can start this task, and `drop this work` cancels it with the rest. " +
  "To stop only this task, cancel it.";
const closedRefusal = (root: Task) =>
  `cannot start work: this task's work returns to the branch of task ${root.id}, whose PR #1 was closed outside the board, so it would not land. ` +
  "Answer the board's question about the work left under that PR: after `continue in a new PR` you can start this task, and `drop this work` cancels it with the rest. " +
  "To stop only this task, cancel it.";

it("人間が打ち切った根の下の人間担当の work の start_work は、根と PR と cancel の出口を言って拒まれ、何も書かない", async () => {
  const c = await reefWithHumanDoors();
  await c.drop();
  const h = c.humanChild();
  const before = c.state(h);

  c.expectRefusedUntouched(h, await c.start(h), droppedRefusal(c.root), before);
});

it("盤面の外で PR が閉じられた根の下の人間担当の work の start_work は、開き直して merge する出口と cancel の出口を言って拒まれ、何も書かない", async () => {
  const c = await reefWithHumanDoors();
  const h = c.humanChild();
  await c.closeOutside();
  const before = c.state(h);

  c.expectRefusedUntouched(h, await c.start(h), closedRefusal(c.root), before);
});

it("閉じた PR が開き直されて merge され、走査がその merge を観測すれば、根の下の人間担当の work の start_work は通る", async () => {
  const c = await reefWithHumanDoors();
  const h = c.humanChild();
  await c.closeOutside();
  // 走査が閉じた PR を読むのは、残った仕事を問う question が開いている間だけ(ADR 0555 決定8)
  await c.landing.converge();
  await mergeOnGitHub(c.workspace, c.root.id);
  c.github.scriptMergedOutside(1);
  expect(await c.start(h)).toMatchObject({ ok: false, failure: { error: closedRefusal(c.root) } });

  await c.landing.tick("outside_merge");

  expect(await c.start(h)).toMatchObject({ ok: true });
});

it.each([
  ["PR が開いたままの根", false],
  ["PR が merge 済みの根", true],
] as const)("%s を人間が打ち切り、根のブランチの無い checkout で登録し直した名前でも、根の下に足した人間担当の work の start_work は拒まれ、workspace の Quarantine は立たない", async (_root, merged) => {
  const c = await reefWithHumanDoors();
  if (merged) {
    await mergeOnGitHub(c.workspace, c.root.id);
    c.github.scriptMergedOutside(1);
    await c.landing.tick("outside_merge");
    expect(landingState(c.db, getTask(c.db, c.root.id)!)).toBe("merge_observed");
  }
  await c.drop();
  await reRegisterOnFreshClone(c);
  const h = c.humanChild();
  const before = c.state(h);

  c.expectRefusedUntouched(h, await c.start(h), droppedRefusal(c.root), before);
});

// 削除の扉は PR の閉じた根の着地も終えるので、記録だけで読む帰り先なし(ADR 0421 決定3)が塞ぎより先に拒む —— 根のブランチが無くても git に届かない
it.each([
  ["同じ checkout(根のブランチが在る)", false],
  ["fresh clone(根のブランチが無い)", true],
] as const)("盤面の外で PR が閉じられた根の名前を %s で登録し直すと、人間担当の work の start_work は帰り先なしの文で拒まれ、workspace の Quarantine は立たない", async (_checkout, fresh) => {
  const c = await reefWithHumanDoors();
  const h = c.humanChild();
  await c.closeOutside();
  await withTasksSetAside(c.db, [h], async () => {
    if (fresh) await reRegisterOnFreshClone(c);
    else await reRegister(c.db, c.reef, c.workspace, undefined, c.landing);
  });
  const before = c.state(h);

  c.expectRefusedUntouched(
    h,
    await c.start(h),
    `cannot start work: the landing of "${c.root.title}" (${c.root.id}) ended when its workspace's registration was deleted, before its content reached the protected branch, so no repair can land.`,
    before,
  );
});

it("start_work の準備が token を待つ間に根の PR が閉じた観測が刻まれれば、待った後に塞ぎを読み直して拒み、何も書かない", async () => {
  const c = await reefWithHumanDoors();
  const h = c.humanChild();
  const { window, githubAuth } = fetchHeldAtToken();

  const starting = c.start(h, githubAuth);
  await window.entered;
  try {
    await c.closeOutside();
  } finally {
    window.open();
  }
  const before = c.state(h);

  c.expectRefusedUntouched(h, await starting, closedRefusal(c.root), before);
});

it("根が塞がる前に書き始めた人間担当の work は、塞がれた後も take_in_work と完了が通る(ADR 0440 決定2)", async () => {
  const c = await reefWithHumanDoors();
  const h = c.humanChild();
  const started = await c.start(h);
  if (!started.ok) throw new Error(started.failure.error);
  commitWork(started.value.path, "by-hand.txt", "written before the root was blocked\n");
  await c.closeOutside();
  expect(await c.start(h)).toMatchObject({ ok: false, failure: { error: closedRefusal(c.root) } });

  expect(await takeInWorkThroughHumanDoor(c.deps(), h.id, () => c.clock.now(), "webui")).toMatchObject({ ok: true });
  expect(await completeThroughHumanDoor(c.deps(), h.id, HUMAN_WORK_COMPLETION, () => c.clock.now(), "webui")).toMatchObject({ ok: true, value: { status: "done" } });
});
