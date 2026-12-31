import { renameSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { RemoteSideError } from "../src/github-auth.js";
import type { ServerOptions } from "../src/server.js";
import { buildServerOptions } from "../src/server-options.js";
import { registerTask } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { composition } from "./board-composition.js";
import { awaitWindow } from "./fakes.js";
import {
  addTaskChange, api, bootTidepool, checkoutOf, checkoutTaskBranch, commitWork, completeIntegrationReviews, completeOnTaskBranch, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeLandingWorkspace,
  makeWorkspace, mcpClient, nextPoll, questions, queueWork, registerWork, settleReviews, type Tidepool, WORK_COMPLETION,
} from "./harness.js";
import { makeRemoteBackedRegistry } from "./registry-fixture.js";

// ADR 0553 のサーバー境界: registry の正本に届かない間は pickup だけが待ち、届けば盤面が自分で再開する。repo の question が用途を並べる規則は
// lasting-failures.test.ts、壊れた registry と手元の git の失敗がすぐ止まることは registry-unreadable-scheduler.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const MINUTE = 60_000;

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const registryOf = async () => {
  const { registryDir, publish } = await makeRemoteBackedRegistry();
  const remote = git(registryDir, "remote", "get-url", "origin");
  return {
    registryDir,
    publish,
    remote,
    down: () => renameSync(remote, `${remote}.down`),
    up: () => renameSync(`${remote}.down`, remote),
    copy: () => git(registryDir, "rev-parse", "refs/remotes/origin/main"),
  };
};

/** 合成 root が組んだ registry の口で動く、remote 正本を持つ盤面。`reads` は本物の読み直し、`probes` は終わった到達確認の回数。
 *  `holdProbe` は、撃たれた到達確認を remote に着く前で止める。 */
async function boot(registry: Awaited<ReturnType<typeof registryOf>>, { dir, workspace, holdProbe }: { dir?: string; workspace?: WorkspaceConfig; holdProbe?: () => Promise<void> } = {}) {
  const counted = { reads: 0, probes: 0 };
  const listeners: (() => void)[] = [];
  let compose!: (options: ServerOptions) => void;
  const composed = new Promise<ServerOptions>((resolve) => {
    compose = resolve;
  });
  t = await bootTidepool({
    dir,
    workspace,
    registryAvailability: async () => {
      const { registryAvailability } = await composed;
      counted.reads++;
      return registryAvailability!();
    },
    registryRemote: {
      repo: () => registry.remote,
      probe: async () => {
        try {
          await holdProbe?.();
          await (await composed).registryRemote!.probe();
        } finally {
          counted.probes++;
        }
      },
      onRefreshed: (listener) => void listeners.push(listener),
    },
  });
  const options = await buildServerOptions(
    { ...composition(), clock: t.clock, registryDir: registry.registryDir, registryMode: "remote-backed", workspaceName: "tidepool", defaultAgentName: "deckhand" },
    t.db,
  );
  expect(options.registryRemote!.repo()).toBe(registry.remote);
  for (const listener of listeners) options.registryRemote!.onRefreshed(listener);
  compose(options);
  return { counted, options };
}

/** 契機の後の、待つものの無い非同期の手が終わるまで。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** 1分ずつ進め、毎回その分の到達確認が終わるのを待つ。 */
async function minutes(count: number, { probes }: { probes: () => number }) {
  for (let i = 0; i < count; i++) {
    const before = probes();
    await t.clock.advance(MINUTE);
    await vi.waitFor(() => expect(probes()).toBe(before + 1));
    await settle();
  }
}

const halts = async () => (await api(t.baseUrl, "GET", "/api/queue")).json.halts;
const started = () => t.worker.started.map(({ id }) => id);
const open = async (kind: string) => (await questions(t)).filter((q: any) => q.question_quarantine_kind === kind && q.status === "todo");
const answer = (id: string) => api(t.baseUrl, "POST", `/api/tasks/${id}/answer`, { answers: ["repaired by hand"] });

/** registry の remote が落ち、登録した task の pickup が1回落ちた盤面。 */
async function waitingBoard(outage: (registry: Awaited<ReturnType<typeof registryOf>>) => void = ({ down }) => down(), workspace?: WorkspaceConfig) {
  const registry = await registryOf();
  const { counted, options } = await boot(registry, { workspace });
  outage(registry);
  const task = await registerWork(t, "waits for the registry");
  await vi.waitFor(async () => expect(await halts()).toHaveLength(1));
  return { ...registry, options, task, counted, pass: (count: number) => minutes(count, { probes: () => counted.probes }) };
}

it("remote に届かなければ、question を立てずにどの task も始めず、停止の一覧がいつから・なぜ待つかを言う。届けば回答なしで始まる", async () => {
  const board = await waitingBoard();
  const since = t.clock.now().toISOString();
  expect(await halts()).toEqual([{ kind: "registryRemoteWait", since, cause: expect.stringContaining("the registry remote main could not be refreshed") }]);
  expect((await api(t.baseUrl, "GET", "/api/pause")).json.halts).toEqual(await halts());

  await board.pass(1);
  expect(await halts()).toEqual([{ kind: "registryRemoteWait", since, cause: expect.stringMatching(/^`git ls-remote` failed/) }]);

  // 到達確認が落ちている間は、契機が来ても本物を撃たない
  await nextPoll(t);
  await settle();
  expect(board.counted.reads).toBe(1);
  expect({ started: started(), asked: await questions(t) }).toEqual({ started: [], asked: [] });

  board.up();
  await board.pass(1);
  await vi.waitFor(() => expect(started()).toEqual([board.task.id]));
  expect(await halts()).toEqual([]);
});

it("10分続くと registry の repo の question が1枚立ち、届かないうちの回答は原因つきで拒まれ、届けば回答なしで閉じる", async () => {
  const board = await waitingBoard();
  await board.pass(9);
  expect(await questions(t)).toEqual([]);

  await board.pass(2);
  const [question, ...rest] = await open("remoteFailure");
  expect(rest).toEqual([]);
  expect(question.title).toContain(board.remote);
  expect(question.purpose).toContain("The board's reads of the registry from its remote have failed 11 times since");
  expect(await open("registryUnreadable")).toEqual([]);

  const refused = await answer(question.id);
  expect({ status: refused.status, error: refused.json.error }).toEqual({ status: 409, error: expect.stringContaining("the board still gets no answer from the registry remote: `git ls-remote` failed") });

  board.up();
  await board.pass(1);
  await vi.waitFor(() => expect(started()).toEqual([board.task.id]));
  expect(await open("remoteFailure")).toEqual([]);
});

it("Pause の間に届くようになっても registry の写しは動かず、Pause の時間は続いた時間に数えない", async () => {
  const board = await waitingBoard();
  const copy = board.copy();
  await board.pass(5);
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });
  board.up();
  board.publish("workspaces.yaml", "tidepool:\n  path: /elsewhere\n", "move on while the board is paused");
  await board.pass(10);

  expect({ copy: board.copy(), reads: board.counted.reads, asked: await questions(t), halts: await halts() }).toEqual({ copy, reads: 1, asked: [], halts: [{ kind: "pause" }] });

  board.down();
  await board.pass(1);
  await api(t.baseUrl, "POST", "/api/pause", { paused: false });
  await board.pass(9);
  expect(await questions(t)).toEqual([]);
  await board.pass(1);
  expect(await open("remoteFailure")).toHaveLength(1);
});

it("到達確認が通るのに断られ続ける読み直しは、契機が何度来ても10分に1回しか撃たれず、10分で question に載る。直した後の回答は、待たずに読み直す", async () => {
  // main の無い remote は ls-remote に答えるが、読み直しは落ちる
  const board = await waitingBoard(({ remote }) => git(remote, "branch", "-m", "main", "elsewhere"));
  await board.pass(1);
  expect(board.counted.reads).toBe(2);
  for (let minute = 2; minute < 10; minute++) {
    await nextPoll(t);
    await board.pass(1);
  }
  expect({ reads: board.counted.reads, asked: await open("remoteFailure") }).toEqual({ reads: 2, asked: [] });

  await board.pass(1);
  const [question] = await open("remoteFailure");
  expect(question).toBeDefined();
  await board.pass(1);
  expect(board.counted.reads).toBe(3);

  git(board.remote, "branch", "-m", "elsewhere", "main");
  expect((await answer(question.id)).status).toBe(200);
  await vi.waitFor(() => expect(started()).toEqual([board.task.id]));
});

it("始められる task が1つも無くなれば、届かないままでも question が閉じ、待ちが消える", async () => {
  const board = await waitingBoard();
  await board.pass(10);
  expect(await open("remoteFailure")).toHaveLength(1);

  await api(t.baseUrl, "POST", `/api/tasks/${board.task.id}/cancel`);
  await t.clock.advance(MINUTE);

  expect({ asked: await open("remoteFailure"), halts: await halts() }).toEqual({ asked: [], halts: [] });
});

it("残る task が閉じた根に塞がれた子だけになっても、届かないままで question が閉じ、待ちが消える(ADR 0265 決定6)", async () => {
  const workspace = await makeWorkspace("closed-root-waits");
  const board = await waitingBoard(undefined, workspace);
  await board.pass(10);
  expect(await open("remoteFailure")).toHaveLength(1);

  const now = t.clock.now();
  const root = queueWork(t, "ship");
  checkoutTaskBranch(t.db, workspace, root.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  git(workspace.path, "checkout", "main");
  completeOnTaskBranch(t.db, root, "deckhand", now);
  settleReviews(t.db, now);
  appendEvent(t.db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_close_observed", pr_number: 1 }, at: now });
  registerTask(t.db, { type: "review", title: "second opinion", purpose: "p", completion_criteria: "c", parent_id: root.id }, now, ...HUMAN_WEBUI);
  await api(t.baseUrl, "POST", `/api/tasks/${board.task.id}/cancel`);
  await t.clock.advance(MINUTE);
  await settle();

  expect({ asked: await open("remoteFailure"), halts: await halts() }).toEqual({ asked: [], halts: [] });
});

it("pickup が使用量を読む間に到達確認が落ちれば、その pickup は本物を撃たずに止まる", async () => {
  const board = await waitingBoard();
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });
  board.up();
  await board.pass(1);
  const usage = awaitWindow();
  const checkUsage = t.worker.checkUsage.bind(t.worker);
  t.worker.checkUsage = async () => {
    await usage.hold();
    return checkUsage();
  };
  await api(t.baseUrl, "POST", "/api/pause", { paused: false });
  await usage.entered;
  board.down();
  await board.pass(1);
  usage.open();
  await settle();

  expect({ reads: board.counted.reads, started: started(), halts: (await halts()).map(({ kind }: any) => kind) }).toEqual({ reads: 1, started: [], halts: ["registryRemoteWait"] });
});

it("人間の registry の編集は届かなければ拒まれ、編集の中の読み直しが通れば、確かめ直しを待たずに pickup が始まる", async () => {
  const board = await waitingBoard();
  const edit = () => board.options.profileAdmin!.create!({ name: "careful", guidance: "g", assignable_to: [], merge: "escalate", outward_ceiling: "read" });

  await expect(edit()).rejects.toThrow("the registry remote main could not be refreshed");
  expect(started()).toEqual([]);

  board.up();
  await edit();
  await vi.waitFor(() => expect(started()).toEqual([board.task.id]));
  expect(await halts()).toEqual([]);
});

it("届いた registry が壊れていれば、remote の question は閉じ、registry の止まりが立つ", async () => {
  const board = await waitingBoard();
  await board.pass(10);
  board.up();
  board.publish("workspaces.yaml", "tidepool: [unclosed\n", "break workspaces.yaml");
  await board.pass(1);

  await vi.waitFor(async () => expect(await open("registryUnreadable")).toHaveLength(1));
  expect({ asked: await open("remoteFailure"), halts: await halts(), started: started() }).toEqual({ asked: [], halts: [{ kind: "registryUnreadable" }], started: [] });
});

it("待っている間に手元の git の失敗で読み直せなければ、すぐ registry の止まりが立ち、remote の question は残る", async () => {
  const board = await waitingBoard();
  await board.pass(10);
  board.up();
  git(board.registryDir, "remote", "remove", "origin");
  await board.pass(1);

  await vi.waitFor(async () => expect(await open("registryUnreadable")).toHaveLength(1));
  expect(await open("remoteFailure")).toHaveLength(1);
});

it.each([
  ["届かないままなら question は残って待ちが始まり、届けば閉じる", true],
  ["届いていれば question は回答なしで閉じる", false],
])("再起動の後、開いている registry の question を確かめ直す: %s", async (_, stillDown) => {
  const registry = await registryOf();
  const first = await boot(registry);
  registry.down();
  const task = await registerWork(t, "waits for the registry");
  await vi.waitFor(async () => expect(await halts()).toHaveLength(1));
  await minutes(10, { probes: () => first.counted.probes });
  expect(await open("remoteFailure")).toHaveLength(1);
  await t.stopServer();
  if (!stillDown) registry.up();

  const { counted } = await boot(registry, { dir: t.dir });
  if (stillDown) {
    await vi.waitFor(async () => expect(await halts()).toHaveLength(1));
    await settle();
    expect(await open("remoteFailure")).toHaveLength(1);
    registry.up();
    await minutes(1, { probes: () => counted.probes });
  }

  await vi.waitFor(() => expect(started()).toEqual([task.id]));
  await vi.waitFor(async () => expect(await open("remoteFailure")).toEqual([]));
});

it("起動時の到達確認の間に本物の読み直しが通れば、後から落ちた到達確認は待ちを始めない", async () => {
  const registry = await registryOf();
  const first = await boot(registry);
  registry.down();
  const task = await registerWork(t, "waits for the registry");
  await vi.waitFor(async () => expect(await halts()).toHaveLength(1));
  await minutes(10, { probes: () => first.counted.probes });
  await t.stopServer();
  registry.up();

  const probe = awaitWindow();
  const { counted } = await boot(registry, { dir: t.dir, holdProbe: probe.hold });
  await probe.entered;
  await vi.waitFor(() => expect(started()).toEqual([task.id]));
  registry.down();
  probe.open();
  await vi.waitFor(() => expect(counted.probes).toBe(1));
  await settle();

  expect(await halts()).toEqual([]);
});

it("registry の remote が答えない間も、終わった成果は PR になり、無人 merge される", async () => {
  const { workspace } = await makeLandingWorkspace("lands-meanwhile");
  let answers = true;
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
    registryAvailability: async () => (answers ? { available: true } : { available: false, unanswered: true, reason: "HTTP 502" }),
    registryRemote: { repo: () => "acme/registry", probe: async () => { throw new RemoteSideError("HTTP 502"); }, onRefreshed: () => {} },
  });
  t.github.scriptCiStatus("success");
  const work = await registerWork(t, "ship it");
  await vi.waitFor(() => expect(started()).toEqual([work.id]));
  addTaskChange(checkoutOf(t.db, work.id), work.id);
  const client = await mcpClient(t.mcpBaseUrl, work.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  // 統合レビューを拾った後に落ちる —— 着地の前に、次の task が待ちを始める
  answers = false;
  queueWork(t, "waits for the registry");
  await completeIntegrationReviews(t, work.id);

  await vi.waitFor(async () => expect((await halts()).map(({ kind }: any) => kind)).toEqual(["registryRemoteWait"]));
  await vi.waitFor(() => expect(t.github.requests).toHaveLength(1));
  await t.clock.advance(2 * MINUTE);
  await vi.waitFor(async () => expect((await api(t.baseUrl, "GET", `/api/tasks/${work.id}`)).json.landing_state).toBe("merged"));
  expect((await halts()).map(({ kind }: any) => kind)).toEqual(["registryRemoteWait"]);
});
