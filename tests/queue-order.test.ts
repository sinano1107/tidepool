import { expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { loadExecutionSettingTable } from "../src/execution-setting.js";
import { ProcessContainers } from "../src/process-container.js";
import { Slot } from "../src/slot.js";
import { getTask, latestChild, listBoard, moveTask, nextSlotTask, pickupTask, placeInAnotherWorkspace, type RegisterTaskInput, registerResolver, registerTask, rootResolversAhead, type Task } from "../src/tasks.js";
import { type TeardownDeps, teardownStep } from "../src/teardown.js";
import { RecordContainerError } from "../src/transcript-store.js";
import { closeTriageSessionOnly, commitTriage, stageFrontInsert, startTriage, triagePreview } from "../src/triage.js";
import { queueReturnHandler, recordContainerHaltHandler } from "../src/watchdog.js";
import { FakeClock, FakeContainerRuntime, FakeWorkerArea } from "./fakes.js";
import { completeOnTaskBranch, exitToWatchdog, HUMAN_WEBUI, humanDecomposeTaskViaWebui, POSED_HEAD, poseAccepted, sessionId, WORKER_SPAWNED } from "./harness.js";

/** キュー順(GLOSSARY.md / ADR 0333 決定1・2): 盤面が自分の都合で todo へ戻す task は位置を変えない —— 順を動かすのは登録と人間の行為だけ。 */

const settle = () => new Promise((resolve) => setImmediate(resolve));

type BoardReturn = (deps: TeardownDeps, containers: ProcessContainers, task: Task) => void;

const RETURNS: [string, BoardReturn][] = [
  ["cap_interrupted", (deps, _, task) => teardownStep(deps.db, task.id).transition!(task, deps.clock.now())],
  ["pickup_stopped", (deps, containers, task) => queueReturnHandler(deps, containers, { defaultWorkspaceName: "ghost" })(task.id, sessionId(deps.db, task.id), { kind: "pickup_stopped", quarantine: "workspace", value: "ghost", reason: "unknown workspace: ghost" })],
  ["record_container_unwritable", (deps, containers, task) => recordContainerHaltHandler(deps, containers)(task.id, sessionId(deps.db, task.id), new RecordContainerError(task.id, "/logs", "EACCES"))],
  ["session_stopped_by_resource", (deps, containers, task) => {
    const spawned = appendEvent(deps.db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: deps.clock.now() });
    exitToWatchdog({ ...deps, containers }, task.id, { turnRan: false, stop: { registered: { kind: "session_stopped_by_resource", quarantine: "providerAuth", value: "anthropic", reason: "401", worker_spawned_event_id: spawned } }, writes: [], classification: { capInterrupted: false } });
  }],
  ["row_refused", (deps, containers, task) => {
    const { provider, model } = loadExecutionSettingTable(deps.db)[0]!;
    const spawned = appendEvent(deps.db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: deps.clock.now() });
    exitToWatchdog({ ...deps, containers }, task.id, { turnRan: false, stop: { refusal: { provider, model, cause: "api_404", worker_spawned_event_id: spawned } }, writes: [], classification: { capInterrupted: false } });
  }],
];

it.each(RETURNS)("盤面が %s で todo へ戻した task は拾われる前の位置に居て、走行中に人間が先頭へ動かした task が先に拾われる(ADR 0333 決定1)", async (_, boardReturn) => {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const slot = new Slot();
  const containers = new ProcessContainers(new FakeContainerRuntime(), new FakeWorkerArea());
  const register = (title: string) => registerTask(db, { type: "work", title, purpose: "why", completion_criteria: "done" }, clock.now(), ...HUMAN_WEBUI);
  const [a, b, c] = [register("A"), register("B"), register("C")];
  const picked = pickupTask(db, b, "deckhand", clock.now())!;
  slot.occupy(picked.id, sessionId(db, picked.id));
  containers.open(String(sessionId(db, picked.id)), "worker_session");
  // 走行中に人間が C を先頭へ動かす
  moveTask(db, c, null, clock.now(), ...HUMAN_WEBUI);

  boardReturn({ db, clock, slot, resolve: undefined, pollNow: () => {} }, containers, picked);
  await settle();

  const ids = [a.id, b.id, c.id];
  const order = listBoard(db).filter((t) => ids.includes(t.id)).sort((x, y) => x.sort_key - y.sort_key).map((t) => t.title);
  expect(order).toEqual(["C", "A", "B"]);
  expect(nextSlotTask(db)?.id).toBe(c.id);
  const returned = getTask(db, b.id)!;
  expect(returned.status).toBe("todo");
  expect(returned.sort_key).toBe(b.sort_key);
  expect(listEvents(db, b.id).map((e) => e.kind)).not.toContain("task_moved");
  // task の移動の event の actor は常に人間(ADR 0333 決定2)
  expect(ids.flatMap((id) => listEvents(db, id)).filter((e) => e.kind === "task_moved" && e.actor_id === BOARD_ACTOR_ID)).toEqual([]);
});

// ---- 子は親についていく(ADR 0524 決定1〜3) ----

const NOW = new Date("2026-12-24T00:00:00.000Z");
const board = () => openDb(":memory:");
type Fields = Omit<Partial<RegisterTaskInput>, "type">;
const add = (db: Db, title: string, fields: Fields = {}): Task =>
  registerTask(db, { type: "work", title, purpose: "why", completion_criteria: "done", ...fields }, NOW, ...HUMAN_WEBUI);
const child = (db: Db, title: string, parent: Task): Task => add(db, title, { parent_id: parent.id });
const split = (db: Db, parent: Task, titles: string[]): Task[] => {
  const children = titles.map((title) => ({ title, purpose: "why", completion_criteria: "done" }));
  return humanDecomposeTaskViaWebui(db, getTask(db, parent.id)!, { reason: "split it", children }, NOW);
};
const move = (db: Db, task: Task, after: Task | null): Task => moveTask(db, task, after, NOW, ...HUMAN_WEBUI);
const finish = (db: Db, task: Task): Task => completeOnTaskBranch(db, task, "deckhand", NOW);
/** 盤面の順の題(系譜ごと決着した task は盤面に出ない)。 */
const titles = (db: Db): string[] => listBoard(db).map((t) => t.title);
const next = (db: Db): string | undefined => nextSlotTask(db)?.title;

it("先の根の完了時レビューは後ろの根より先に走り、そのレビューが立てる修理子も後ろの根より先(ADR 0524 決定1)", () => {
  const db = board();
  const a = add(db, "A");
  add(db, "B");

  finish(db, a);
  const review = nextSlotTask(db)!;
  expect(review.parent_id).toBe(a.id);

  split(db, review, ["repair"]);
  expect(next(db)).toBe("repair");
});

it("decompose の子は登録順に並んで後ろの根より先に走り、返す Task は保存した位置を持つ", () => {
  const db = board();
  const a = add(db, "A");
  add(db, "B");

  const children = split(db, a, ["a1", "a2", "a3"]);

  expect(titles(db)).toEqual(["A", "a1", "a2", "a3", "B"]);
  expect(children.map((c) => c.sort_key)).toEqual(children.map((c) => getTask(db, c.id)!.sort_key));
  expect(next(db)).toBe("a1");
});

it("review_by が複数の完了時レビューは、指名の順に、後ろの根より前に並ぶ", () => {
  const db = board();
  const a = add(db, "A", { review_by: ["kani", "fugu", "ebi"] });
  add(db, "B");

  finish(db, a);

  expect(listBoard(db).map((t) => (t.type === "review" ? t.assignee : t.title))).toEqual(["A", "kani", "fugu", "ebi", "B"]);
});

it("人間が親より前に動かした task は、子の登録の後も前にある", () => {
  const db = board();
  const a = add(db, "A");
  const urgent = add(db, "urgent");
  add(db, "B");
  move(db, urgent, null);

  split(db, a, ["a1"]);

  expect(titles(db)).toEqual(["urgent", "A", "a1", "B"]);
});

it("後ろに根が無ければ子は末尾に入り、親の無い task は子を持つ根の後でも末尾に入る", () => {
  const db = board();
  add(db, "A");
  const b = add(db, "B");

  split(db, b, ["b1"]);
  expect(titles(db)).toEqual(["A", "B", "b1"]);

  add(db, "C");
  expect(titles(db)).toEqual(["A", "B", "b1", "C"]);
});

it("決着した子の下の孫も親の系譜に数え、次の子はその後ろに入る", () => {
  const db = board();
  const a = add(db, "A");
  const [a1] = split(db, a, ["a1"]);
  add(db, "B");
  finish(db, a1!);
  child(db, "under a1", a1!);

  child(db, "a2", a);

  expect(titles(db)).toEqual(["A", "a1", "under a1", "a2", "B"]);
});

it("別の workspace に置いた根は分解元についていき、その根の子も同じ系譜に並ぶ(ADR 0524 決定2)", () => {
  const db = board();
  const a = add(db, "A");
  add(db, "B");

  const placed = placeInAnotherWorkspace(db, a, { reason: "it lives elsewhere", root: { title: "placed", purpose: "why", completion_criteria: "done", workspace: "elsewhere" } }, NOW, "webui");
  split(db, placed, ["p1"]);
  child(db, "a1", a);

  expect(titles(db)).toEqual(["A", "placed", "p1", "a1", "B"]);
});

it("登録の途中で根になった issue つきの子も、分解元についていく(ADR 0524 決定2)", () => {
  const db = board();
  const a = add(db, "A");
  add(db, "B");

  const issue = registerTask(
    db,
    { type: "work", workspace: "elsewhere", github_issue_number: 49, issue_repo: "acme/elsewhere", parent_id: a.id, decompose_reason: "it is filed already" },
    NOW,
    ...HUMAN_WEBUI,
  );

  expect(issue).toMatchObject({ parent_id: null, origin_task_id: a.id });
  expect(listBoard(db).map((t) => t.id).indexOf(issue.id)).toBe(1);
});

it("受験者は Interview の root についていく(ADR 0524 決定2)", () => {
  const db = board();
  const root = registerTask(
    db,
    {
      type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard",
      interview_targets: [{ provider: "anthropic", model: "claude-opus-5-6", effort: "high" }, { provider: "anthropic", model: "claude-haiku-4-5", effort: null }],
    },
    NOW,
    ...HUMAN_WEBUI,
  );
  add(db, "B");

  poseAccepted(db, root, { title: "probe", probe: "write it", completion_criteria: "done", rubric: "it parses" }, "fugu", NOW, "worker", POSED_HEAD);

  expect(titles(db).filter((title) => ["interview", "probe", "B"].includes(title))).toEqual(["interview", "probe", "probe", "B"]);
});

it("子を待つ根を動かすと、決着した子の下も含む未決着の子孫が互いの順を保ってついてくる —— task_moved は動かした task の1件だけ(ADR 0524 決定3)", () => {
  const db = board();
  add(db, "A");
  const b = add(db, "B");
  const [b1, , b3] = split(db, b, ["b1", "b2", "b3"]);
  finish(db, b1!);
  const deep = child(db, "under b1", b1!);
  const last = add(db, "C");
  // b3 を b2 の前へ —— ついてくる子は登録順でなく今の順を保つ
  move(db, b3!, deep);

  move(db, b, null);

  // 決着した b1 は動かない
  expect(titles(db)).toEqual(["B", "under b1", "b3", "b2", "A", "b1", "C"]);
  expect(next(db)).toBe("under b1");

  move(db, b, last);

  expect(titles(db)).toEqual(["A", "b1", "C", "B", "under b1", "b3", "b2"]);
  const moved = listBoard(db).flatMap((t) => listEvents(db, t.id)).filter((e) => e.kind === "task_moved" && e.task_id !== b3!.id);
  expect(moved.map((e) => [e.task_id, e.actor_id, e.payload])).toEqual([
    [b.id, "human", { kind: "task_moved", after: null }],
    [b.id, "human", { kind: "task_moved", after: last.id }],
  ]);
});

it("親を自分の子孫の直後へ動かすと、その1行だけが動く —— 決着した子孫の直後でも同じ(ADR 0524 決定3)", () => {
  const db = board();
  const a = add(db, "A");
  const [a1, a2] = split(db, a, ["a1", "a2", "a3"]);
  add(db, "B");

  move(db, a, a2!);
  expect(titles(db)).toEqual(["a1", "a2", "A", "a3", "B"]);

  finish(db, a1!);
  move(db, a, a1!);
  expect(titles(db)).toEqual(["a1", "A", "a2", "a3", "B"]);
});

it("複数の親を続けて先頭へ戻した後、最初の親の完了時レビューは次の親より先に走る", () => {
  const db = board();
  add(db, "other");
  const [p1, p2] = [add(db, "P1"), add(db, "P2")];
  move(db, p2, null);
  move(db, p1, null);

  finish(db, p1);

  expect(nextSlotTask(db)?.parent_id).toBe(p1.id);
});

it("動かした task を分解元に持つ根もついてくる", () => {
  const db = board();
  add(db, "A");
  const b = add(db, "B");
  placeInAnotherWorkspace(db, b, { reason: "it lives elsewhere", root: { title: "placed", purpose: "why", completion_criteria: "done", workspace: "elsewhere" } }, NOW, "webui");

  move(db, b, null);

  expect(titles(db)).toEqual(["B", "placed", "A"]);
});

it("同じ2行の間への登録と移動を100回ずつ続けても、sort_key は重複せず順は保たれる(ADR 0524 決定1・3)", () => {
  const db = board();
  const a = add(db, "A");
  const b = add(db, "B");
  const registered = Array.from({ length: 100 }, (_, i) => child(db, `a${i}`, a).title);
  expect(titles(db)).toEqual(["A", ...registered, "B"]);

  // 呼び手が持つ Task は振り直しの前のもの —— 位置は渡された sort_key でなく盤面から読む
  const movers = Array.from({ length: 100 }, (_, i) => add(db, `m${i}`));
  for (const mover of movers) move(db, mover, b);

  expect(titles(db)).toEqual(["A", ...registered, "B", ...movers.map((m) => m.title).reverse()]);
  const keys = listBoard(db).map((t) => t.sort_key);
  expect(new Set(keys).size).toBe(keys.length);
});

it("子孫を持つ task を同じ隙間へ続けて動かして振り直しが要っても、系譜ごとの順は保たれ sort_key は重複しない(ADR 0524 決定3)", () => {
  const db = board();
  const a = add(db, "A");
  const families = Array.from({ length: 40 }, (_, i) => {
    const root = add(db, `f${i}`);
    split(db, root, [`f${i}a`, `f${i}b`, `f${i}c`]);
    return root;
  });

  for (const root of families) move(db, root, a);

  expect(titles(db)).toEqual(["A", ...families.map(({ title }) => [title, `${title}a`, `${title}b`, `${title}c`]).reverse().flat()]);
  const keys = listBoard(db).map((t) => t.sort_key);
  expect(new Set(keys).size).toBe(keys.length);
});

it("人間が子を動かした後でも、最後に登録した子は今登録した子", () => {
  const db = board();
  const a = add(db, "A");
  const [a1] = split(db, a, ["a1"]);
  move(db, a1!, add(db, "B"));

  const latest = child(db, "a2", a);

  expect(titles(db)).toEqual(["A", "a2", "B", "a1"]);
  expect(latestChild(db, a.id)?.id).toBe(latest.id);
});

it("前にいる根の解き手は、sort_key を振り直した後も人間が動かした後も、盤面の今の順で決まる(ADR 0482 決定7)", () => {
  const db = board();
  const target = "refs/heads/main";
  const resolverOf = (root: Task): Task =>
    registerResolver(db, root, { mark: { target: `task/${root.id}`, counterpart: target }, conflicted: ["shared.txt"], prNumber: null }, NOW)!;
  const [a, b] = [add(db, "A"), add(db, "B")];
  const [ra, rb] = [resolverOf(a), resolverOf(b)];
  // 同じ2行の間へ続けて入れて、盤面の全行を振り直させる
  for (let i = 0; i < 60; i++) child(db, `a${i}`, a);
  expect(getTask(db, rb.id)!.sort_key).not.toBe(rb.sort_key);

  expect(rootResolversAhead(db, rb.id, target)).toEqual([ra.id]);
  expect(rootResolversAhead(db, ra.id, target)).toEqual([]);

  move(db, b, null);
  expect(rootResolversAhead(db, ra.id, target)).toEqual([rb.id]);
  expect(rootResolversAhead(db, rb.id, target)).toEqual([]);
});

it.each([
  ["commit", (db: Db) => commitTriage(db, NOW)],
  ["timeout", (db: Db) => closeTriageSessionOnly(db, NOW, "timeout")],
] as const)("triage のプレビューは、%s が残すキューの順と一致する —— 先頭へ戻る親に未決着の RCA が付いていても(ADR 0524 決定3)", (_, close) => {
  const db = board();
  add(db, "A");
  const p1 = add(db, "P1");
  const p2 = add(db, "P2");
  const [p2a] = split(db, p2, ["p2a", "p2b"]);
  const gone = add(db, "gone");
  registerTask(db, { type: "review", title: "rca of P1", purpose: "why", completion_criteria: "done", parent_id: p1.id }, NOW, BOARD_ACTOR_ID, "board");
  add(db, "B");
  const session = startTriage(db, NOW);
  // 子を親より先に staging すれば子だけが親の前に残る。走れない(決着した)行は動かない
  for (const task of [p1, p2a!, p2, gone]) stageFrontInsert(db, session.id, task.id);
  finish(db, gone);

  const preview = triagePreview(db, session.id);
  expect(preview.filter((t) => t.front_inserted).map((t) => t.title)).toEqual(["P1", "p2a", "P2"]);
  expect(preview.map((t) => t.title)).toEqual(["P1", "rca of P1", "p2a", "P2", "p2b", "A", "review: gone", "B"]);

  close(db);

  expect(triagePreview(db, undefined).map((t) => t.id)).toEqual(preview.map((t) => t.id));
});
