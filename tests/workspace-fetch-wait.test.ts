import { renameSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listEvents } from "../src/events.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { api, bootTidepool, GIT_FIXTURE_TEST_TIMEOUT, makeRemoteBackedWorkspace, nextPoll, questions, registerWork, type Tidepool } from "./harness.js";

// ADR 0553 決定2〜4・9・10 のサーバー境界: pickup の workspace の fetch が remote から答えを得られない間、その場所を開く task だけが待ち、remote が戻れば
// 自分で始まる。確かめ直しの間隔と計測の規則は workspace-fetch-recheck.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const MINUTE = 60_000;
const up = ({ repo }: WorkspaceConfig) => renameSync(`${repo}.down`, repo!);
const down = ({ repo }: WorkspaceConfig) => renameSync(repo!, `${repo}.down`);
const eventsOf = (id: string, kind: string) => listEvents(t.db, id).filter((event) => event.kind === kind);
const started = () => t.worker.started.map(({ id }) => id);
const openQuestions = async () => (await questions(t)).filter((q: any) => q.status === "todo");
const rowOf = async (id: string) => (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.find((row: any) => row.id === id);
/** `id` の pickup が remote を待って `todo` へ戻るまで。 */
const returned = (id: string) => vi.waitFor(async () => {
  expect(eventsOf(id, "pickup_stopped")).toHaveLength(1);
  expect((await rowOf(id)).status).toBe("skipped");
});

/** remote の落ちた reef(既定)と、届く lagoon。 */
async function reefDown() {
  const { workspace: reef } = await makeRemoteBackedWorkspace("reef");
  const { workspace: lagoon } = await makeRemoteBackedWorkspace("lagoon");
  const byName: Record<string, WorkspaceConfig> = { reef, lagoon };
  t = await bootTidepool({ workspace: reef, resolveWorkspace: (name) => byName[name ?? "reef"]! });
  down(reef);
  return { reef, lagoon, byName };
}

it("fetch が remote に届かなければ、question を立てずに task を元の位置へ戻し、その workspace の task だけが待つ。待つ間、拾って戻した記録は増えない", async () => {
  const { reef } = await reefDown();
  const first = await registerWork(t, "first", "reef");
  await returned(first.id);
  const second = await registerWork(t, "second", "reef");
  await nextPoll(t);
  await t.clock.advance(3 * MINUTE);

  expect(await openQuestions()).toEqual([]);
  expect(eventsOf(first.id, "task_picked_up")).toHaveLength(1);
  expect(eventsOf(second.id, "task_picked_up")).toHaveLength(0);
  expect(eventsOf(first.id, "pickup_stopped").map(({ payload }) => payload)).toEqual([
    { kind: "pickup_stopped", waits_for: "remote", workspace: "reef", repo: reef.repo, reason: expect.stringContaining(reef.repo!) },
  ]);
  const wait = { kind: "remote", reason: "workspace_fetch", repo: reef.repo, since: expect.any(String), cause: expect.stringContaining(reef.repo!), question_id: null };
  const rows = [await rowOf(first.id), await rowOf(second.id)];
  expect(rows.map(({ waiting_on }) => waiting_on)).toEqual([[wait], [wait]]);
  expect(rows[0].waiting_on[0].since).toBe(eventsOf(first.id, "pickup_stopped")[0]!.created_at);

  const elsewhere = await registerWork(t, "elsewhere", "lagoon");
  await vi.waitFor(() => expect(started()).toEqual([elsewhere.id]));
});

it("remote が戻れば、1分ごとの確かめ直しが pickup を撃ち、task は回答なしで元の順に始まる", async () => {
  const { reef } = await reefDown();
  const first = await registerWork(t, "first", "reef");
  await returned(first.id);
  await registerWork(t, "second", "reef");

  up(reef);
  await t.clock.advance(MINUTE);

  await vi.waitFor(() => expect(started()).toEqual([first.id]));
  expect((await rowOf(first.id)).waiting_on).toBeUndefined();
});

it("人間の start_work の fetch が同じ場所で通れば、確かめ直しを待たずに待っている task が始まる", async () => {
  const { reef } = await reefDown();
  const waiting = await registerWork(t, "waiting", "reef");
  await returned(waiting.id);
  const byHand = await registerWork(t, "by hand", "reef", "human");

  up(reef);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${byHand.id}/start-work`, {})).status).toBe(200);

  await vi.waitFor(() => expect(started()).toEqual([waiting.id]));
});

/** 10分落ち続けた reef の question。 */
async function lastingQuestion() {
  const places = await reefDown();
  const task = await registerWork(t, "waiting", "reef");
  await returned(task.id);
  await t.clock.advance(11 * MINUTE);
  await vi.waitFor(async () => expect((await openQuestions()).map((q: any) => q.question_quarantine_value)).toEqual([places.reef.repo]));
  const [question] = await openQuestions();
  return { ...places, task, question };
}
const answer = (id: string) => api(t.baseUrl, "POST", `/api/tasks/${id}/answer`, { answers: ["repaired by hand"] });

it("question への回答は workspace の remote を確かめ、届かなければ原因つきで拒み、届けば受理して、その場で task が始まる", async () => {
  const { reef, task, question } = await lastingQuestion();

  const refused = await answer(question.id);
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain("the board still cannot reach the remote of workspace reef: ");
  expect(refused.json.error).toContain(reef.repo);
  expect((await openQuestions()).map(({ id }: any) => id)).toEqual([question.id]);

  up(reef);
  expect((await answer(question.id)).status).toBe(200);
  await vi.waitFor(() => expect(started()).toEqual([task.id]));
});

it("再起動の後、remote が戻っていれば、開いている question は回答なしで閉じて task が始まる", async () => {
  const { reef, byName, task, question } = await lastingQuestion();
  const first = t;
  up(reef);
  await first.stopServer();
  t = await bootTidepool({ dir: first.dir, workspace: reef, resolveWorkspace: (name) => byName[name ?? "reef"]! });

  await vi.waitFor(async () => expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("done"));
  await vi.waitFor(() => expect(started()).toEqual([task.id]));
});
