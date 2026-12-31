import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import type { RepoSlug } from "../src/github.js";
import type { GitHubAuth } from "../src/github-auth.js";
import { refireRetrospectiveCalls } from "../src/retrospective.js";
import { Slot } from "../src/slot.js";
import { answerQuestion, cancelTaskDirectly, getTask, listBoard, listChildren, pickupTask, registerTask, returnToQueue } from "../src/tasks.js";
import { liveSession, markTeardown, sessionInTeardown } from "../src/teardown.js";
import { recordHumanStop, spawnFailureHandler } from "../src/watchdog.js";
import {
  asBoardCall,
  closedCodexSkillsCall,
  FakeAttributionClient,
  FakeClock,
  FakeContainerRuntime,
  FakeGitHubClient,
  FakeTranslationClient,
  fakeContainers,
  healthyOpenai,
  noRetrospectiveCalls,
  recordingSpawn,
  withHealthyUsage,
} from "./fakes.js";
import {
  api,
  bootTidepool,
  checkoutOf,
  codexWorkerOnBoard,
  git,
  HOUR,
  HUMAN_WEBUI,
  makeRemoteBackedWorkspace,
  makeWorkspace,
  opensCheckoutAtWorkspace,
  questions,
  queueWork,
  sessionId,
  shimGit,
  type Tidepool,
  WORKER_SPAWNED,
} from "./harness.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

/** issue #1973: slot を取ってから `worker_spawned` を書くまでの窓に届いた停止に、spawn は譲る。 */

const at = new Date("2026-10-27T00:00:00Z");

function picked() {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const registered = registerTask(db, { type: "work", title: "parser", purpose: "parse", completion_criteria: "works" }, at, ...HUMAN_WEBUI);
  const task = pickupTask(db, registered, "deckhand", at)!;
  return { db, task };
}

describe("spawn の無い session の停止の決着(ADR 0118 決定1 / ADR 0274 決定3)", () => {
  it("spawn の前に人間が止めた session は never-ran として後始末に入る", () => {
    const { db, task } = picked();
    recordHumanStop(db, task.id, "wrong task", at, "webui");
    expect(sessionInTeardown(db)?.settlement).toBe("never_ran");
  });

  it("spawn の前に入口の後の登録し直しで止まった pickup も、spawn_failed を書かずに never-ran として後始末に入る (ADR 0118 決定5 / ADR 0419 決定1・2)", () => {
    const { db, task } = picked();
    const slot = new Slot();
    slot.occupy(task.id, sessionId(db, task.id));
    const clock = new FakeClock();
    spawnFailureHandler({ db, clock, slot, resolve: undefined, pollNow: () => {} }, fakeContainers())(
      task.id,
      sessionId(db, task.id),
      { error_code: null, message: "task/x cannot be carried: the board recorded repo a, but workspace reef now declares repo b.", kind: "repo-disagreement" },
    );
    expect(sessionInTeardown(db)?.settlement).toBe("never_ran");
    expect(listEvents(db, task.id).filter(({ kind }) => kind === "spawn_failed")).toEqual([]);
  });

  it("spawn の前の停止承認付き cancel も never-ran として後始末に入る", () => {
    const { db, task } = picked();
    cancelTaskDirectly(db, task, "not needed", at, {}, "webui", undefined, {
      taskId: task.id,
      stop: (cancel) => recordHumanStop(db, task.id, "not needed", at, "webui", cancel),
    });
    expect(sessionInTeardown(db)?.settlement).toBe("never_ran");
  });

  it("spawn の前の停止は理由 question を立てるが、process の無い停止に帰責するものは無いので停止の帰責には進まない(ADR 0310)", async () => {
    const { db, task } = picked();
    recordHumanStop(db, task.id, undefined, at, "webui");
    const reason = listBoard(db).find((q) => q.question_stop_reason_task_id === task.id)!;
    answerQuestion(db, getTask(db, reason.id)!, ["deleting unrelated files"], at, undefined, undefined, undefined, "webui");
    const client = new FakeAttributionClient();
    client.scriptStopJudgment({ cause: "capability", evidence: "deleted files outside the workspace" });

    refireRetrospectiveCalls(db, { ...noRetrospectiveCalls, attributionClient: client }, () => at);
    await settle();

    expect(client.stopCalls).toEqual([]);
    expect(listChildren(db, task.id).filter((child) => child.type === "review")).toEqual([]);
  });

  it("spawn の後の停止は今までどおり ended", () => {
    const { db, task } = picked();
    appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
    recordHumanStop(db, task.id, "wrong task", at, "webui");
    expect(sessionInTeardown(db)?.settlement).toBe("ended");
  });
});

describe("生きた session の述語(継続が冒頭で取った pickup がまだ生きているか)", () => {
  it("pickup のまま何も起きていなければ開いている", () => {
    const { db, task } = picked();
    expect(liveSession(db, task.id)()).toBe(true);
  });

  it("後始末の印が置かれると閉じる", () => {
    const { db, task } = picked();
    const live = liveSession(db, task.id);
    markTeardown(db, task.id, at);
    expect(live()).toBe(false);
  });

  it("status が in_progress を離れると閉じる", () => {
    const { db, task } = picked();
    const live = liveSession(db, task.id);
    returnToQueue(db, task, { kind: "cap_interrupted" }, at);
    expect(live()).toBe(false);
  });

  it("停止 → 解放 → 同じ task の retry の後、旧い継続は閉じたまま、新しい継続は開いている", () => {
    const { db, task } = picked();
    const old = liveSession(db, task.id);
    recordHumanStop(db, task.id, "wrong task", at, "webui");
    db.prepare("UPDATE tasks SET status = 'todo', teardown_started_at = NULL WHERE id = ?").run(task.id);
    pickupTask(db, getTask(db, task.id)!, "deckhand", at);
    expect(old()).toBe(false);
    expect(liveSession(db, task.id)()).toBe(true);
  });
});

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const MIN = 60 * 1000;
const WATCHDOG = { timeLimits: { work: 90 * MIN }, grace: 30 * MIN, reclaimTimeout: 5 * MIN };
const settle = () => new Promise((resolve) => setImmediate(resolve));
const events = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json as Array<{ id: number; kind: string }>;
const teardown = async () => (await api(t.baseUrl, "GET", "/api/queue")).json.teardown;

/** 1回目の呼び出しだけ保留する口。他(retry の pickup など)はすぐ通す。`fail` は保留を落とす。 */
function holdFirst() {
  let release!: () => void;
  let fail!: (err: Error) => void;
  const held = new Promise<void>((resolve, reject) => ((release = resolve), (fail = reject)));
  let calls = 0;
  return { release, fail, calls: () => calls, wait: () => (++calls === 1 ? held : Promise.resolve()) };
}

it("Codex の skill 列挙の間に session が終われば、検査はそこで止まり、封じ込めの観測の Board call を撃たない(#1973)", async () => {
  const workspace = await tempDir("spawn-yields-codex-ws-");
  git(workspace, "init", "-b", "main");
  const registryDir = await makeRegistry({
    "agents/codex-agent.md":
      "---\ndescription: Codex agent\nversion: 1.2.3\nauthority: standard\n" +
      "provider: openai\nskills: []\n---\nYou are the Codex worker.",
    "workspaces.yaml": `work:\n  path: ${workspace}\n`,
  });
  const codexHome = await tempDir("spawn-yields-codex-home-");
  const codexHomesDir = await tempDir("spawn-yields-codex-homes-");
  const hold = holdFirst();
  const inner = closedCodexSkillsCall();
  const boardCall = asBoardCall(async (...args: Parameters<typeof inner>) => {
    await hold.wait();
    return inner(...args);
  });
  const proc = recordingSpawn();
  t = await bootTidepool({
    watchdog: WATCHDOG,
    taskExecutionCandidates: (task) => executionSettingsFor(t.db, { provider: ["openai"] }, task),
    openaiUsage: healthyOpenai,
    containerRuntime: new FakeContainerRuntime(proc.spawn),
    workerAdapter: (deps) =>
      withHealthyUsage(
        opensCheckoutAtWorkspace(
          codexWorkerOnBoard(deps, {
            registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME },
            agent: "codex-agent",
            workspace: "work",
            workspacesDir: tmpdir(),
            mcpUrl: "http://127.0.0.1:1/mcp",
            codexHome,
            codexHomesDir,
            cliVersion: "codex-cli 0.147.0",
            executable: "/opt/tidepool/bin/codex",
            boardCall,
          }),
          deps.db,
          { dir: registryDir, workspace: "work", workspacesDir: tmpdir() },
        ),
        deps.clock,
      ),
  });
  const task = queueWork(t, "stopped in the window");
  await t.clock.advance(HOUR);
  await settle();
  expect(hold.calls()).toBe(1);

  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/stop`, { reason: "wrong direction" })).status).toBe(200);
  hold.release();
  await settle();
  await settle();

  expect(hold.calls()).toBe(1);
  expect(proc.calls).toEqual([]);
});

/** 停止の記録(failure question)以外に、窓の継続が何も書いていないこと。 */
async function expectNothingWrittenByTheWindow(taskId: string, title: string) {
  const kinds = (await events(taskId)).map((e) => e.kind);
  for (const kind of ["worker_spawned", "spawn_failed", "pickup_stopped"]) expect(kinds).not.toContain(kind);
  expect((await questions(t)).map((q) => q.title)).toEqual([`stopped by human: ${title}`]);
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.halts).toEqual([]);
}

/** 1回目の訳を保留する注入 query の翻訳(scheduler の pickup の最後の await)。 */
class HeldTranslationClient extends FakeTranslationClient {
  readonly hold = holdFirst();
  override async translate(fragments: string[], language: string) {
    await this.hold.wait();
    return super.translate(fragments, language);
  }
}

// 旧: 名前の場所の HEAD がタスクブランチに乗った checkout を退避して休止位置へ戻した
it("scheduler の pickup の窓(注入 query の翻訳)に届いた停止の後、worker は start されず、窓の継続は何も書かない —— 開いた task の checkout は今日どおり退避して消え、名前の場所は休止位置に居る(ADR 0356 決定1・2)", async () => {
  const workspace = await makeWorkspace("sandbox");
  const translationClient = new HeldTranslationClient();
  t = await bootTidepool({ workspace, resolveWorkspace: () => workspace, translationClient, watchdog: WATCHDOG });
  const title = "潮汐グラフのずれを直す";
  const task = queueWork(t, title);
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  expect(git(checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`task/${task.id}`);
  expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");

  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/stop`, { reason: "wrong direction" })).status).toBe(200);
  await t.clock.advance(WATCHDOG.grace);
  await settle();
  translationClient.hold.release();
  await settle();

  expect(t.worker.started).toEqual([]);
  await expectNothingWrittenByTheWindow(task.id, title);
  expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(existsSync(checkout)).toBe(false);
  expect(await teardown()).toBeUndefined();
});

/** remote 正本を持つ checkout を盤面が追跡し、pickup の追従(token の取得)を保留して止める。返す `token` で保留を解くか落とす。 */
async function stoppedWhileFreshening() {
  const { workspace, publish } = await makeRemoteBackedWorkspace("sandbox");
  const token = holdFirst();
  const githubAuth = { ensureToken: token.wait } as unknown as GitHubAuth;
  t = await bootTidepool({ workspace, resolveWorkspace: () => workspace, githubAuth, watchdog: WATCHDOG });
  const task = queueWork(t, "stopped while freshening");
  await t.clock.advance(HOUR);
  expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/stop`, { reason: "wrong direction" })).status).toBe(200);
  return { workspace, publish, task, token };
}

it("remote 正本の追従の窓で止めた session の準備の失敗は捨てられ、後始末は休止位置の checkout に触れず workspace を quarantine しない", async () => {
  const { workspace, task, token } = await stoppedWhileFreshening();
  token.fail(new Error("fatal: could not read from remote repository"));
  await settle();
  await t.clock.advance(WATCHDOG.grace);
  await settle();

  expect(t.worker.started).toEqual([]);
  await expectNothingWrittenByTheWindow(task.id, task.title);
  expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(await teardown()).toBeUndefined();
});

it("追従の token が停止の後に届いても、準備は git に進まない —— fetch も task ブランチも無く、checkout は休止位置のまま", async () => {
  const { workspace, publish, task, token } = await stoppedWhileFreshening();
  const before = git(workspace.path, "rev-parse", "refs/remotes/origin/main");
  publish("merged.txt", "landed on the remote\n", "merge on the remote");
  token.release();
  await settle();
  await t.clock.advance(WATCHDOG.grace);
  await settle();

  expect(t.worker.started).toEqual([]);
  await expectNothingWrittenByTheWindow(task.id, task.title);
  expect(git(workspace.path, "rev-parse", "refs/remotes/origin/main")).toBe(before);
  expect(git(workspace.path, "branch", "--list", `task/${task.id}`)).toBe("");
  expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(await teardown()).toBeUndefined();
});

/** 準備の失敗の修復の問い合わせ(`tokenRefusal`)を保留する GitHub。 */
class HeldRefusalGitHub extends FakeGitHubClient {
  readonly hold = holdFirst();
  override async tokenRefusal(ref: RepoSlug) {
    await this.hold.wait();
    return super.tokenRefusal(ref);
  }
}

it("準備の失敗の修復の問い合わせの間に止めた session は、その問い合わせが落ちても spawn_failed も quarantine も書かない", async () => {
  const workspace = { ...(await makeWorkspace("sandbox")), repo: "https://github.com/acme/sandbox.git" };
  git(workspace.path, "remote", "add", "origin", workspace.repo);
  const github = new HeldRefusalGitHub();
  t = await bootTidepool({ workspace, resolveWorkspace: () => workspace, github, watchdog: WATCHDOG });
  // 修復案内を引くのは、remote でなく名前の場所の git が落ちたとき
  await shimGit({ fails: ["for-each-ref", "fatal: the ref store cannot be read", workspace.path] });
  const task = queueWork(t, "stopped while repairing");
  await t.clock.advance(HOUR);
  expect(github.hold.calls()).toBe(1);

  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/stop`, { reason: "wrong direction" })).status).toBe(200);
  github.hold.fail(new Error("broker unreachable"));
  await settle();
  await t.clock.advance(WATCHDOG.grace);
  await settle();

  expect(t.worker.started).toEqual([]);
  await expectNothingWrittenByTheWindow(task.id, task.title);
  expect(await teardown()).toBeUndefined();
});
