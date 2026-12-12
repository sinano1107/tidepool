import { realpathSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { DomainError } from "../src/domain-error.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { createLanding, registerPrPromotionFailureQuestion } from "../src/landing.js";
import { cancelTaskDirectly, completeTask, declarePremiseBreach, getTask, listBoard, logDecision, nextSlotTask, pickupTask, presentTask, registerTask, type Task } from "../src/tasks.js";
import { markTeardown } from "../src/teardown.js";
import { workbenchPath } from "../src/workbench.js";
import { quarantineWorkspace, releaseWorkspace, taskRunPlaceForBoard, type WorkspaceConfig } from "../src/workspace.js";
import { unusedLanding } from "./fakes.js";
import { failQuarantineQuestion, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, quarantineQuestion, WORK_COMPLETION } from "./harness.js";
import { finish, openPushedPr, promotionFailures, settleRepairNotMergedBack } from "./landing-fixture.js";
import { type Board, boardWithParent, childOf, completedChild, resolveInWorkbench } from "./workbench-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// ADR 0492 決定1・4・5: 子の内容を帰り先へ運ぶのは収束の書く先の pass —— 後始末は収束を突くだけで自分では merge back しない。
// ここが収束の継ぎ目(domain、実 git)で述べる唯一の場所(ADR 0107)。

afterEach(() => {
  vi.restoreAllMocks();
});

/** 完了の後始末そのもの(解放)—— 収束を突かない。帰り先へ運ぶのは収束だけ。 */
const tornDown = (b: Board) => (place: Parameters<typeof releaseWorkspace>[1], task: Task) => releaseWorkspace(b.db, place, task, b.clock.now(), true, undefined, undefined, true);

const convergence = ({ db, clock, ws, base }: Board) => createLanding({ defaultAgentName: "tako", db, clock, workspace: ws, workspacesDir: base, github: null });

/** `branch` が `task/<id>` の内容を履歴に持つか。 */
const holds = ({ ws }: { ws: Pick<WorkspaceConfig, "path"> }, branch: string, id: string) => {
  try {
    git(ws.path, "merge-base", "--is-ancestor", `task/${id}`, branch);
    return true;
  } catch {
    return false;
  }
};

it("後始末は帰り先へ merge back せず、その後の収束の書く先の pass が clean な内容を運ぶ", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b), file: "child.txt" });
  const target = `task/${b.parent.id}`;
  expect(holds(b, target, child.id)).toBe(false);

  await convergence(b).converge();

  expect(holds(b, target, child.id)).toBe(true);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  expect(getTask(b.db, b.parent.id)!.status).toBe("todo");
});

it("根に PR が開いていて failure question がある間も、その下の書く先への配達は走る", async () => {
  const { workspace, db, clock, work, landing } = await openPushedPr("deliver-under-stopped-root", "escalate");
  finish(db, clock, work);
  registerPrPromotionFailureQuestion(db, getTask(db, work.id)!, "push failed earlier", clock.now());
  const repair = await settleRepairNotMergedBack(db, clock, workspace, work.id);
  releaseWorkspace(db, taskRunPlaceForBoard(db, repair, () => workspace), getTask(db, repair.id)!, clock.now(), true, undefined, undefined, true);
  expect(holds({ ws: workspace }, `task/${work.id}`, repair.id)).toBe(false);

  await landing.converge();

  expect(holds({ ws: workspace }, `task/${work.id}`, repair.id)).toBe(true);
});

it("書く先への配達は同じ収束の根の push より前に走り、push した head が子の内容を持つ", async () => {
  const { workspace, db, clock, work, landing } = await openPushedPr("deliver-before-root-push", "escalate");
  finish(db, clock, work);
  const repair = await settleRepairNotMergedBack(db, clock, workspace, work.id);
  releaseWorkspace(db, taskRunPlaceForBoard(db, repair, () => workspace), getTask(db, repair.id)!, clock.now(), true, undefined, undefined, true);

  await expect(landing.converge()).resolves.toEqual([{ taskId: work.id, verdict: { kind: "landed", form: "open_pull_request_updated", prNumber: 1 } }]);

  const pushed = git(workspace.head_repo!, "rev-parse", `task/${work.id}`);
  expect(holds({ ws: workspace }, pushed, repair.id)).toBe(true);
  expect(promotionFailures(db, work.id)).toEqual([]);
});

it("深い書く先から運ぶ —— 孫を子へ運んでから子を親へ運び、親への merge は1回で済む", async () => {
  const b = await boardWithParent();
  const register = (title: string, parent_id: string) => registerTask(b.db, { type: "work", title, purpose: "why", completion_criteria: "done", parent_id }, b.clock.now(), ...HUMAN_WEBUI);
  const child = register("child", b.parent.id);
  const grandchild = register("grandchild", child.id);
  git(b.ws.path, "branch", `task/${child.id}`, "main");
  git(b.ws.path, "branch", `task/${grandchild.id}`, "main");
  await completedChild(b, { release: tornDown(b), child: grandchild, file: "grandchild.txt" });
  await completedChild(b, { release: tornDown(b), child, file: "child.txt" });
  const target = `task/${b.parent.id}`;
  const before = git(b.ws.path, "rev-parse", target);

  await convergence(b).converge();

  expect(holds(b, target, grandchild.id)).toBe(true);
  expect(git(b.ws.path, "rev-list", "--count", "--merges", "--first-parent", `${before}..${target}`)).toBe("1");
});

it.each([
  ["走っている", (b: Board) => void pickupTask(b.db, b.parent, "deckhand", b.clock.now())],
  ["後始末の途中の", (b: Board) => markTeardown(b.db, b.parent.id, b.clock.now())],
])("持ち主が%s書く先には、clean な内容も運ばない", async (_, hold) => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b), file: "child.txt" });
  hold(b);

  await convergence(b).converge();

  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(false);
});

/** 書く先 `target` の開いている merge back の作業台の question。 */
const receivers = (db: Board["db"], target: string) =>
  listBoard(db).filter((task) => task.type === "question" && task.status === "todo" && task.question_merge_back_target === target);

it("conflict すれば Quarantine を立てず、書く先の持ち主に作業台と question を受け手として立て、次の収束は受け手を重ねない", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  const target = `task/${b.parent.id}`;
  const source = `task/${child.id}`;

  await convergence(b).converge();
  await convergence(b).converge();

  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  const [question, ...more] = receivers(b.db, target);
  expect(more).toEqual([]);
  expect(question).toMatchObject({ parent_id: b.parent.id, question_merge_back_carried: source });
  const workbench = realpathSync(workbenchPath(b.base, { task: b.parent.id }, source));
  expect(question!.purpose).toBe(
    `${source} does not merge cleanly into '${target}'. The board opened the workbench at ${workbench} for it. There, on ${target}, run \`git merge board/${source}\` ` +
      `and resolve the conflict (or, in your own clone with the workbench as a remote: fetch it, \`git merge <remote>/board/${source}\`, and push ${target} to it). ` +
      `Your tip must contain both ${target} as the board has it now (\`board/${target}\`) and ${source}, with nothing uncommitted. ` +
      `To discard ${source}'s work instead, record that with \`git merge -s ours board/${source}\`. Then answer \`take in\`.`,
  );
  expect(holds(b, target, child.id)).toBe(false);
});

it("受け手が生きている書く先には、別の子の clean な内容も運ばない", async () => {
  const b = await boardWithParent();
  const conflicting = childOf(b);
  // 新しい行から運ぶので、受け手が無ければこの clean な子が先に運ばれる
  const clean = childOf(b);
  await completedChild(b, { release: tornDown(b), child: conflicting });
  await convergence(b).converge();
  await completedChild(b, { release: tornDown(b), child: clean, file: "clean.txt" });

  await convergence(b).converge();

  expect(holds(b, `task/${b.parent.id}`, clean.id)).toBe(false);
});

// pickup と blocked の継ぎ目: 受け手は書く先の持ち主が待つ子なので、共有の blocked 述語が表示・pickup・完了の門・早期統合のどれでも塞ぐ
it("受け手が生きている間、書く先の持ち主は表示・pickup・完了の門・早期統合のどれでも blocked", async () => {
  const b = await boardWithParent();
  const decision = logDecision(b.db, b.parent, "split the parent", HUMAN_ACTOR_ID, b.clock.now(), "worker");
  const breached = registerTask(
    b.db,
    { type: "work", title: "breached", purpose: "why", completion_criteria: "done", parent_id: b.parent.id, based_on_decision: decision },
    b.clock.now(),
    ...HUMAN_WEBUI,
  );
  await completedChild(b, { release: tornDown(b) });
  await convergence(b).converge();
  // 早期統合: 待っている子のうち破綻の範囲の外に残るのは受け手の question だけ
  declarePremiseBreach(b.db, getTask(b.db, breached.id)!, "the premise is broken", "tako", b.clock.now(), "worker");

  expect(presentTask(b.db, getTask(b.db, b.parent.id)!).status).toBe("blocked");
  expect(nextSlotTask(b.db)).toBeUndefined();
  expect(() => completeTask(b.db, getTask(b.db, b.parent.id)!, WORK_COMPLETION, "tako", b.clock.now(), "worker")).toThrow(DomainError);
});

/** 書く先の受け手の question に `take in` と答える(回答の経路、作業台の基点は収束と同じ)。 */
const takeIn = ({ db, clock, ws, base }: Board, question: { id: string }) =>
  submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, workspace: ws, workspacesDir: base }, getTask(db, question.id)!, ["take in"], undefined, () => clock.now(), "webui");

it("question に答えて作業台の tip を取り込むと受け手が閉じ、持ち主は pickup される", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  await convergence(b).converge();
  const target = `task/${b.parent.id}`;
  const [question] = receivers(b.db, target);
  resolveInWorkbench(realpathSync(workbenchPath(b.base, { task: b.parent.id }, `task/${child.id}`)), `task/${child.id}`);

  await takeIn(b, question!);

  expect(getTask(b.db, question!.id)!.status).toBe("done");
  expect(holds(b, target, child.id)).toBe(true);
  expect(nextSlotTask(b.db)?.id).toBe(b.parent.id);
});

it("作業台の tip が運ばれる側を含まない `take in` は作業台の在り処を言って拒まれ、受け手は開いたまま", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  await convergence(b).converge();
  const [question] = receivers(b.db, `task/${b.parent.id}`);

  await expect(takeIn(b, question!)).rejects.toThrow(`task/${child.id} does not merge cleanly into 'task/${b.parent.id}'. The board opened the workbench at`);

  expect(getTask(b.db, question!.id)!.status).toBe("todo");
});

it("書く先の持ち主を cancel すると、その merge back の作業台の question も閉じる", async () => {
  const b = await boardWithParent();
  await completedChild(b, { release: tornDown(b) });
  await convergence(b).converge();
  const [question] = receivers(b.db, `task/${b.parent.id}`);

  cancelTaskDirectly(b.db, getTask(b.db, b.parent.id)!, null, b.clock.now(), {}, "webui");

  expect(getTask(b.db, question!.id)!.status).toBe("cancelled");
});

// ADR 0492 決定4: 受け手は conflict に当たった事象でなく記録と内容から導く —— 立てる前に盤面が落ちても、起動の収束が立てる
it("conflict を見つけてから受け手を立てる前に盤面が落ちても、次の(起動の)収束が受け手を立てる", async () => {
  const b = await boardWithParent();
  await completedChild(b, { release: tornDown(b) });
  const restore = failQuarantineQuestion(b.db);
  await convergence(b).converge();
  restore();
  expect(receivers(b.db, `task/${b.parent.id}`)).toEqual([]);

  await convergence(b).converge();

  expect(receivers(b.db, `task/${b.parent.id}`)).toHaveLength(1);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
});

// ADR 0492 決定5: 受け手を2つにしない —— 受理のやり直しは生きている受け手のいる書く先を飛ばし、conflict で拒まない
it("別の理由の Quarantine の受理は、生きている受け手のいる書く先を撃ち直さずに受理され、受け手は開いたまま", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  await convergence(b).converge();
  const [question] = receivers(b.db, `task/${b.parent.id}`);
  const before = git(b.ws.path, "rev-parse", `task/${b.parent.id}`);
  quarantineWorkspace(b.db, b.ws.name, new Error("an unrelated failure"), b.clock.now());

  await submitAnswer(
    { db: b.db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db: b.db, workspace: b.ws, workspacesDir: b.base }) },
    quarantineQuestion(b.db, "workspace", b.ws.name)!, ["repaired by hand"], undefined, () => b.clock.now(), "webui",
  );

  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  expect(git(b.ws.path, "rev-parse", `task/${b.parent.id}`)).toBe(before);
  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(false);
  expect(getTask(b.db, question!.id)!.status).toBe("todo");
});

it("cancel 済みの持ち主の書く先への conflict には受け手を立てず、Quarantine も立てない", async () => {
  const b = await boardWithParent();
  await completedChild(b, { release: tornDown(b) });
  cancelTaskDirectly(b.db, getTask(b.db, b.parent.id)!, null, b.clock.now(), {}, "webui");

  await convergence(b).converge();

  expect(receivers(b.db, `task/${b.parent.id}`)).toEqual([]);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
});
