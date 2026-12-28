import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { createLanding } from "../src/landing.js";
import { Slot } from "../src/slot.js";
import { getTask, listBoard, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { markTeardown, runTeardown, teardownStep } from "../src/teardown.js";
import { workbenchPath } from "../src/workbench.js";
import { acceptWorkerTip, openHumanContentWorkbench, openIntakeQuestionId, type WorkspaceConfig } from "../src/workspace.js";
import { FakeClock, unusedLanding } from "./fakes.js";
import { checkoutTaskBranch, commitWork, completeAtGate, deliverMergeBacksNow, git, HUMAN_WEBUI, makeWorkspace, placeUngatedTip, prepareAtPickup, quarantineQuestion, sessionId, WORKER_SPAWNED } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// 作業台の試験の場(spec #3273 group A): merge back が conflict する子と、その workspace の Quarantine への回答。

export type Board = { db: Db; clock: FakeClock; ws: WorkspaceConfig; base: string; parent: Task };

/** 未決着の親の work と、その `task/<親>` に `work.txt` の内容を持つ purely-local の workspace。task の checkout の基点 `base` は
 *  解放と受理が同じものを読む —— 作業台はその下に開く。`assignee` は親の担当 —— 人間担当の親の書く先の conflict は作業台と question が受け、
 *  agent の親(既定)の書く先の conflict は解き手が受ける(ADR 0492 決定2・7)。 */
export async function boardWithParent({ assignee }: { assignee?: string } = {}): Promise<Board> {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const ws = await makeWorkspace("workbench");
  const base = await tempDir("tidepool-task-checkouts-");
  const registered = registerTask(db, { type: "work", title: "parent", purpose: "why", completion_criteria: "done", ...(assignee && { assignee }) }, clock.now(), ...HUMAN_WEBUI);
  checkoutTaskBranch(db, ws, registered.id);
  commitWork(ws.path, "work.txt", "from the parent\n");
  git(ws.path, "checkout", "main");
  return { db, clock, ws, base, parent: getTask(db, registered.id)! };
}

/** 親の子を登録し、そのタスクブランチを main から切る —— 2つ目の子のブランチは最初の pickup の前に切る(後から名前の場所に書くと、
 *  休止の間に ref が動いたと読まれる)。 */
export function childOf({ db, clock, ws, parent }: Board): Task {
  const registered = registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: parent.id }, clock.now(), ...HUMAN_WEBUI);
  git(ws.path, "branch", `task/${registered.id}`, "main");
  return registered;
}

/** 親の子(`child`、既定は新しく `childOf`)を main から切り(親の `work.txt` を持たない)、task の checkout で `file`(既定は `work.txt`)を書いて完了させる。`ungated` なら完了の門を通さずに tip を置く —— 門の拒む内容のとき(ADR 0539 決定1)。`release` が後始末を撃つ ——
 *  既定は完了の後始末の runner と、それが突く収束の書く先の pass で、merge back が conflict すれば受け手を立てる(人間担当の親なら作業台と question、agent の親なら解き手 —— ADR 0492 決定2・4・7)。 */
export async function completedChild(b: Board, { child, file = "work.txt", body = "from the child\n", work, ungated = false, release }: { child?: Task; file?: string; body?: string; work?: (checkout: string, task: Task) => void; ungated?: boolean; release?: (place: Awaited<ReturnType<typeof prepareAtPickup>>, task: Task) => void } = {}) {
  const { db, clock, ws, base } = b;
  const registered = child ?? childOf(b);
  const task = pickupTask(db, registered, "deckhand", clock.now())!;
  const place = await prepareAtPickup(db, ws, task, { now: clock.now(), workspacesBaseDir: base });
  appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: clock.now() });
  commitWork(place.path, file, body);
  work?.(place.path, task);
  const tip = ungated ? placeUngatedTip(db, place, task.id) : acceptWorkerTip(db, place, task.id, clock.now(), "completion_gate").tip;
  completeAtGate(db, task, tip, clock.now());
  if (release) {
    release(place, getTask(db, task.id)!);
  } else {
    markTeardown(db, task.id, clock.now());
    const slot = new Slot();
    slot.occupy(task.id, sessionId(db, task.id));
    slot.enterTeardown();
    await runTeardown({ db, clock, slot, resolve: () => ws, pollNow: () => {} }, task.id, teardownStep(db, task.id));
    deliverMergeBacksNow(db, ws, clock.now(), realpathSync(base));
  }
  return getTask(db, task.id)!;
}

/** 子の merge back を収束が conflict させ、作業台と question を受け手に立てた盤面 —— 書く先の持ち主は人間担当(書き始める前)なので解き手は立たない(ADR 0492 決定7)。 */
export async function conflicted(options?: Parameters<typeof completedChild>[1]) {
  const b = await boardWithParent({ assignee: HUMAN_ACTOR_ID });
  const child = await completedChild(b, options);
  const target = `task/${b.parent.id}`;
  const source = `task/${child.id}`;
  return { ...b, child, target, source, workbench: () => realpathSync(workbenchPath(b.base, { task: b.parent.id }, source)) };
}

export type Conflicted = Awaited<ReturnType<typeof conflicted>>;

/** 開いた merge back の作業台の question があれば `take in` と、無ければ開いた workspace の Quarantine に人間が答える(回答の経路、作業台の基点は
 *  解放と同じ)。 */
export function answer(board: Omit<Board, "parent">) {
  const { db, clock, ws, base } = board;
  const receiver = openReceiver(db);
  if (receiver) return takeInReceiver(board, receiver.id);
  return submitAnswer(
    { db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db, clock, workspace: ws, workspacesDir: base }) },
    quarantineQuestion(db, "workspace", ws.name)!,
    ["repaired by hand"],
    undefined,
    () => clock.now(),
    "webui",
  );
}

/** 開いている merge back の作業台の question(生きている受け手、ADR 0492 決定6)—— `match` の書く先・運ばれる側(`task/<id>`)のもの。 */
export const openReceivers = (db: Db, match: { target?: string; carried?: string } = {}) =>
  listBoard(db).filter(
    (task) =>
      task.status === "todo" &&
      task.question_merge_back_target !== null &&
      (match.target === undefined || task.question_merge_back_target === match.target) &&
      (match.carried === undefined || task.question_merge_back_carried === match.carried),
  );

export const openReceiver = (db: Db, match: { target?: string; carried?: string } = {}) => openReceivers(db, match)[0];

/** 作業台の question `questionId`(merge back の受け手か、人間自身の内容の intake)に人間が `take in` と答える(取り込みの回答、作業台の基点は `base`)。 */
export function takeInReceiver({ db, clock, ws, base }: Omit<Board, "parent">, questionId: string) {
  return submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, workspace: ws, workspacesDir: base }, getTask(db, questionId)!, ["take in"], undefined, () => clock.now(), "webui");
}

/** 人間自身の内容の作業台を開いた盤面。 */
export async function openedWorkbench(name: string) {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  const clock = new FakeClock();
  const ws = await makeWorkspace(name);
  const base = await tempDir("tidepool-workbenches-");
  const open = () => openHumanContentWorkbench(db, ws, base, { actorId: HUMAN_ACTOR_ID, origin: "webui" }, () => clock.now(), { resolveRegistered: undefined });
  await open();
  const workbench = realpathSync(workbenchPath(base, { workspace: ws.name }));
  /** `place` は回答が読む workspace の宣言。 */
  const takeIn = (place: WorkspaceConfig = ws) => takeInReceiver({ db, clock, ws: place, base }, openIntakeQuestionId(db, ws.name)!);
  /** 人間が作業台で commit し、その tip を返す。 */
  const commit = () => {
    commitWork(workbench, "notes.txt", "the human's\n");
    return git(workbench, "rev-parse", "main");
  };
  return { ws, base, open, workbench, takeIn, commit };
}

/** spec #3273 text C6。 */
export const tookIn = (tip: string, commit: string, target = "main") =>
  `took ${tip} in as ${commit} on ${target}. In a clone, fetch the workbench and fast-forward to \`board/${target}\` before you write on.`;

/** 作業台の branch を進められなかった取り込みの応答が、text C6 に足す文。 */
export const mergeFirst = (target = "main") => ` Merge \`board/${target}\` into your branch before the next take-in.`;

/** 書く先の pass を持つ収束(作業台は `base` の下)。 */
export const receivingLanding = ({ db, clock, ws, base }: Omit<Board, "parent">) =>
  createLanding({ defaultAgentName: "tako", db, clock, workspace: ws, github: null, workspacesDir: base });

/** 作業台の書く先の branch の上で子を merge し、conflict を両方の行で解いて commit する(人間の手)。 */
export function resolveInWorkbench(workbench: string, source: string): void {
  expect(() => git(workbench, "merge", `board/${source}`)).toThrow();
  writeFileSync(join(workbench, "work.txt"), "from the parent\nfrom the child\n");
  git(workbench, "add", "work.txt");
  git(workbench, "commit", "--no-edit");
}

/** 名前の場所の全 ref(HEAD を含む)。 */
