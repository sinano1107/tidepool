import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { listEvents } from "../src/events.js";
import { type GitHubAuth, RemoteSideError } from "../src/github-auth.js";
import { completeThroughHumanDoor, startWorkThroughHumanDoor, takeInWorkThroughHumanDoor } from "../src/human-verbs.js";
import { openQuarantineQuestion } from "../src/quarantine.js";
import { getTask, listBoard } from "../src/tasks.js";
import { holdsBaseline } from "../src/workspace.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WORK_COMPLETION, makeRemoteBackedWorkspace, shimGit } from "./harness.js";
import { fetchHeldAtToken, landingWork, openBoard, registeredReef, reRegister, withTasksSetAside } from "./landing-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// ADR 0419 決定4(#3923、#3804): 人間担当の work の扉は、task の記録と今の宣言の食い違いを拒否で返し、何も書かない。domain 層の釘(ADR 0107)。

const VERBS = ["start work", "take in", "complete"] as const;

/** `reef` で書き始めて commit した人間担当の work と、`reef` を登録し直す先の別の repo。 */
async function startedOnReef() {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("human-old");
  const { workspace: moved } = await makeRemoteBackedWorkspace("human-moved");
  const reef = await registeredReef(old, clock);
  const deps = (githubAuth?: GitHubAuth) => ({ db, pollNow: () => {}, workspace: reef.resolve("reef"), workspacesDir: reef.admin.workspacesBaseDir, resolveWorkspace: reef.resolve, agentRegistered: () => true, githubAuth });
  const task = landingWork(db, clock, "reef", HUMAN_ACTOR_ID);
  const start = (auth?: GitHubAuth) => startWorkThroughHumanDoor(deps(auth), task.id, () => clock.now(), "webui");
  const started = await start();
  if (!started.ok) throw new Error(started.failure.error);
  writeFileSync(join(started.value.path, "work.txt"), "content for the old repo\n");
  git(started.value.path, "add", "work.txt");
  git(started.value.path, "commit", "-m", "work for the old repo");
  const doors = {
    "start work": start,
    "take in": (auth?: GitHubAuth) => takeInWorkThroughHumanDoor(deps(auth), task.id, () => clock.now(), "webui"),
    complete: (auth?: GitHubAuth) => completeThroughHumanDoor(deps(auth), task.id, HUMAN_WORK_COMPLETION, () => clock.now(), "webui"),
  };
  const calls = await shimGit();
  /** 盤面の行・task の event・両方の checkout の ref・作業台の tip。 */
  const state = () => ({
    board: listBoard(db),
    events: listEvents(db, task.id),
    refs: [old.path, moved.path].map((path) => git(path, "for-each-ref")),
    workbench: git(started.value.path, "rev-parse", "HEAD"),
  });
  return { db, reef, old, moved, task: getTask(db, task.id)!, doors, calls, state };
}

function expectRefusedUntouched(c: Awaited<ReturnType<typeof startedOnReef>>, verb: (typeof VERBS)[number], result: unknown, before: unknown) {
  expect(result).toEqual({
    ok: false,
    failure: {
      kind: "domain_error",
      error: `cannot ${verb}: task/${c.task.id} cannot be carried: the board recorded repo ${c.old.repo} for it, but workspace reef now declares repo ${c.moved.repo}, so the board does not carry it there.`,
    },
  });
  expect(c.state()).toEqual(before);
  expect(openQuarantineQuestion(c.db, "workspace", "reef")).toBeUndefined();
  // 新しい登録に最初の撮りも残さない(ADR 0399 決定5)
  expect(holdsBaseline(c.db, "reef")).toBe(false);
  expect(c.calls().filter(({ args }) => args.includes(c.moved.repo!) && (args.includes("ls-remote") || args.includes("fetch")))).toEqual([]);
}

it.each(VERBS)("別の repo で登録し直した名前で、タスクブランチを持つ人間担当の work の %s は、記録と今の宣言を名指して拒まれ、網に出ず何も書かない", async (verb) => {
  const c = await startedOnReef();
  await withTasksSetAside(c.db, [c.task], () => reRegister(c.db, c.reef, c.moved));
  const before = c.state();

  expectRefusedUntouched(c, verb, await c.doors[verb](), before);
});

it.each(VERBS)("%s の準備が token を待つ間に別の repo で登録し直しても、同じ拒否になり、workspace の Quarantine は立たない", async (verb) => {
  const c = await startedOnReef();
  const { window, githubAuth } = fetchHeldAtToken();

  const entering = c.doors[verb](githubAuth);
  await window.entered;
  try {
    await withTasksSetAside(c.db, [c.task], () => reRegister(c.db, c.reef, c.moved));
  } finally {
    window.open();
  }
  const before = c.state();

  expectRefusedUntouched(c, verb, await entering, before);
});

it("token を待つ間に別の repo で登録し直し、その token の取得が落ちても、token の失敗でなく同じ拒否になり、workspace の Quarantine は立たない", async () => {
  const c = await startedOnReef();
  const { window } = fetchHeldAtToken();
  const ensureToken = async () => {
    await window.hold();
    throw new RemoteSideError("no token");
  };

  const entering = c.doors["start work"]({ ensureToken, env: () => process.env } as unknown as GitHubAuth);
  await window.entered;
  try {
    await withTasksSetAside(c.db, [c.task], () => reRegister(c.db, c.reef, c.moved));
  } finally {
    window.open();
  }
  const before = c.state();

  expectRefusedUntouched(c, "start work", await entering, before);
});
