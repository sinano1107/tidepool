import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { appendEvent } from "../src/events.js";
import { registerAllotmentStop, registerQuarantine } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { markTeardown } from "../src/teardown.js";
import { FakeContainerRuntime } from "./fakes.js";
import { api, type BootOptions, bootTidepool, checkoutOf, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, QUIET_EXIT, questions, queueWork, sessionId, type Tidepool, WORKER_SPAWNED } from "./harness.js";

// 前提検査が落ちた再起動の後、人間がどの停止からどの順で抜けても、残った後始末の完走より前に worker は走らない(ADR 0254 決定2)
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

const MIN = 60_000;
const board = {
  watchdog: { timeLimits: { work: 90 * MIN }, grace: 30 * MIN, reclaimTimeout: 5 * MIN },
  harnessContainment: async () => ({ available: true }) as const,
};

const open = async () => (await questions(t)).filter((q) => q.status === "todo");
const openKinds = async () => (await open()).map((q) => q.question_quarantine_kind);
const send = (question: { id: string }, text: string) => api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: [text] });
async function answer(kind: string, text = "repaired by hand"): Promise<void> {
  const { status, json } = await send((await open()).find((q) => q.question_quarantine_kind === kind)!, text);
  expect({ status, error: json.error }).toEqual({ status: 200, error: undefined });
}
const waitForOpen = (kind: string) => vi.waitFor(async () => expect(await openKinds()).toContain(kind));
const teardown = async () => (await api(t.baseUrl, "GET", "/api/queue")).json.teardown;

const stopAllotment = () => registerAllotmentStop(t.db, { unit: "board_call", resource: "memory", amount: 1 }, "The probe Board call", t.clock.now());

/** task が1つ走っていて、commit していない `wip.txt` がある盤面。`next` は後ろに待つ task。 */
async function running(containerRuntime = new FakeContainerRuntime(), { queued = true } = {}) {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ ...board, workspace, containerRuntime });
  const task = queueWork(t, "interrupted");
  const next = queued ? queueWork(t, "waits behind it") : undefined;
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(t.worker.started.map((x) => x.id)).toEqual([task.id]));
  writeFileSync(join(checkoutOf(t.db, task.id), "wip.txt"), "unfinished\n");
  return { workspace, task, next };
}

/** 盤面を落とし、前提検査の落ちるホストで起動し直す。`firstStart` は最初に走った worker と、その瞬間に作業がタスクブランチにあったか。 */
async function rebootUnproven({ workspace, task }: Pick<Awaited<ReturnType<typeof running>>, "workspace" | "task">, options: BootOptions = {}) {
  await t.stopServer();
  const containerRuntime = new FakeContainerRuntime();
  containerRuntime.scriptPreflight("previous session may still be alive");
  t = await bootTidepool({ ...board, dir: t.dir, workspace, containerRuntime, ...options });
  const starts: Array<{ id: string; recovered: boolean }> = [];
  const start = t.worker.start.bind(t.worker);
  t.worker.start = (started, ...rest) => {
    starts.push({ id: started.id, recovered: git(workspace.path, "ls-tree", "--name-only", `task/${task.id}`).includes("wip.txt") });
    start(started, ...rest);
  };
  const firstStart = async () => {
    await vi.waitFor(() => expect(starts).not.toEqual([]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
    return starts[0];
  };
  return { containerRuntime, firstStart };
}

/** 後始末の途中(印だけが残る)で盤面が落ち、前提検査の落ちる再起動をした盤面。 */
async function interruptedInTeardown(beforeStop: (taskId: string) => void, options: BootOptions = {}, queue: { queued?: boolean } = {}) {
  const left = await running(undefined, queue);
  markTeardown(t.db, left.task.id, t.clock.now());
  beforeStop(left.task.id);
  return { ...left, ...(await rebootUnproven(left, options)) };
}

it("task を名指さない取り分の停止が開いていても、修理の後に開いている question へ答えれば、後始末が完走してから worker が走る", async () => {
  const { task, containerRuntime, firstStart } = await interruptedInTeardown(stopAllotment);
  await waitForOpen("containment");

  containerRuntime.scriptPreflight(); // 修理済み
  await answer("workerAllotment", "resume pickup");
  await answer("containment");

  expect(await firstStart()).toEqual({ id: task.id, recovered: true });
  expect(await teardown()).toBeUndefined();
});

it.each([
  ["do not run this task", "next"],
  ["the limit was raised", "task"],
] as const)("取り分の停止がその task を名指していれば、修理の次の poll で後始末は停止が開いたまま完走し、「%s」が受理される", async (text, runs) => {
  const hit = new FakeContainerRuntime();
  const left = await running(hit);
  hit.hold(String(sessionId(t.db, left.task.id))); // 空を観測する前に盤面が落ちる
  hit.hitAllotment(left.task.id, "memory");
  t.worker.exitWith(left.task.id, { ...QUIET_EXIT, exit_code: null, signal: "SIGKILL" });
  await waitForOpen("workerAllotment");
  const { containerRuntime, firstStart } = await rebootUnproven(left);
  expect(await teardown()).toMatchObject({ taskId: left.task.id });

  containerRuntime.scriptPreflight(); // 修理済み
  containerRuntime.allotments.worker_session = { memory: 8192 * 1024 ** 2, pids: 4096 };
  await t.clock.advance(HOUR);
  await vi.waitFor(async () => expect(await teardown()).toBeUndefined());
  expect(await openKinds()).toContain("workerAllotment");

  await answer("containment");
  await answer("workerAllotment", text);

  expect(await firstStart()).toEqual({ id: left[runs]!.id, recovered: true });
});

it.each([
  ["盤面の測り直しの合格が閉じても", () => t.clock.advance(5 * MIN)],
  ["人間が答えても", () => answer("harnessContainmentUnobservable")],
] as const)("封じ込めの観測不能の question と取り分の停止が開いていて、観測不能の question を%s、後始末が完走してから worker が走る", async (_, release) => {
  const { task, containerRuntime, firstStart } = await interruptedInTeardown(() => {
    registerQuarantine(t.db, "harnessContainmentUnobservable", "claude-code", "no answer", t.clock.now());
    stopAllotment();
  });
  await waitForOpen("containment");

  containerRuntime.scriptPreflight(); // 修理済み
  await answer("workerAllotment", "resume pickup");
  await answer("containment");
  await release();

  expect(await firstStart()).toEqual({ id: task.id, recovered: true });
});

it("前提検査が落ちたまま、queue が空のうちに registry の停止へ答えると containment の question が開いていて、修理の後に登録した task は後始末の完走より前に走らない", async () => {
  const unreadable = { quarantine: "registryUnreadable", value: null, reason: "agents.yaml does not parse" } as const;
  let readable = false;
  const { task, containerRuntime, firstStart } = await interruptedInTeardown(
    () => registerQuarantine(t.db, unreadable.quarantine, unreadable.value, unreadable.reason, t.clock.now()),
    {
      registryAvailability: async () => (readable ? { available: true } : { available: false, reason: unreadable.reason }),
      quarantineResolvers: {
        harnessContainment: () => {
          if (readable) return ["deckhand"];
          throw new RegistryUnreadableError(unreadable);
        },
      },
    },
    { queued: false },
  );

  readable = true;
  await answer("registryUnreadable");
  await waitForOpen("containment");
  containerRuntime.scriptPreflight(); // 修理済み
  queueWork(t, "registered after the repair");
  await t.clock.advance(HOUR);
  await answer("containment");

  expect(await firstStart()).toEqual({ id: task.id, recovered: true });
});

it("session の途中で盤面が落ち、修理より前に failure question へ retry と答えても、その task は後始末の完走より前に走らない", async () => {
  const left = await running();
  stopAllotment();
  const { containerRuntime, firstStart } = await rebootUnproven(left);
  await waitForOpen("containment");

  const failure = (await open()).find((q) => !q.question_quarantine_kind)!;
  expect((await send(failure, "retry")).status).toBe(200);
  containerRuntime.scriptPreflight(); // 修理済み
  await answer("workerAllotment", "resume pickup");
  await answer("containment");

  expect(await firstStart()).toEqual({ id: left.task.id, recovered: true });
});

/** 次の毎時の poll を撃ち、門が前提検査を読むのを待つ。 */
async function pollOnce(containerRuntime: FakeContainerRuntime): Promise<void> {
  const read = vi.spyOn(containerRuntime, "preflight");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  read.mockRestore();
}

it("落ちた前提検査の harnessContainment の question が既に開いていれば、poll は containment の question を重ねない", async () => {
  const { containerRuntime } = await interruptedInTeardown(() => {});

  await pollOnce(containerRuntime);

  expect(await openKinds()).toEqual(["harnessContainment", "harnessContainment"]);
});

it.each(["failedTeardown", "unclosedSession"] as const)("後始末の残る session の %s の question が開いている間、poll は後始末も session の閉じ直しも撃ち直さない", async (kind) => {
  const { task, containerRuntime } = await interruptedInTeardown((taskId) => {
    const spawn = appendEvent(t.db, { taskId, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: t.clock.now() });
    registerQuarantine(t.db, kind, kind === "failedTeardown" ? taskId : String(spawn), "it threw", t.clock.now());
  });
  containerRuntime.scriptPreflight(); // 修理済み

  for (let polls = 0; polls < 3; polls++) await pollOnce(containerRuntime);

  expect(await teardown()).toMatchObject({ taskId: task.id });
  const kinds = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json.map((e: any) => e.kind);
  expect(kinds).toContain("worker_spawned");
  expect(kinds).not.toContain("worker_exited");
});
