import { afterEach, expect, it, vi } from "vitest";
import { latestEventOfTask } from "../src/events.js";
import { getTask, raiseKeptWorkQuestion } from "../src/tasks.js";
import { api, bootTidepool, callAsTask, checkoutOf, commitWork, completedInterviewRoot, driftable, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, registerWork, type Tidepool } from "./harness.js";
import { keptQuestions } from "./kept-work-fixture.js";

// ADR 0485 決定3: 取り置きの一覧と差分の読み口の配線 —— 差分の始点・上限・拒否の規則は tests/kept-work-read.test.ts(読みの module)が言う。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

const list = (board: Tidepool, id: string) => api(board.baseUrl, "GET", `/api/tasks/${id}/kept-work`);
const diff = (board: Tidepool, id: string, ref: string) => api(board.baseUrl, "GET", `/api/tasks/${id}/kept-work/diff?ref=${encodeURIComponent(ref)}`);

it("取り置きの question から、その pickup の ref の一覧と差分を読む —— 取り置きの question でないものと一覧に無い ref と外した workspace は 409 で理由を返す", async () => {
  const registry = driftable(await makeWorkspace("kept-read-api"));
  const board = (t = await bootTidepool({ workspace: registry.resolveWorkspace(null), resolveWorkspace: registry.resolveWorkspace }));
  const task = await registerWork(board, "a task");
  await board.clock.advance(HOUR);
  const checkout = checkoutOf(board.db, task.id);
  git(checkout, "switch", "--quiet", "-c", "side");
  commitWork(checkout, "side.txt", "side\n");
  git(checkout, "switch", "--quiet", `task/${task.id}`);
  await callAsTask(board, task.id, "escalate", { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] });
  board.worker.exit(task.id);
  const question = await vi.waitFor(() => {
    const [raised] = keptQuestions(board.db, task.id);
    expect(raised).toBeDefined();
    return raised!;
  }, { timeout: GIT_FIXTURE_TEST_TIMEOUT });

  const { refs } = (await list(board, question.id)).json;
  expect(refs).toEqual([`refs/board/kept/${task.id}/${question.question_kept_pickup}/0`]);
  const read = await diff(board, question.id, refs[0]);
  expect(read.status).toBe(200);
  expect(read.json).toMatchObject({ ref: refs[0], type: "commit", base: { from: "task_branch" }, truncated: false, diff: expect.stringContaining("+side\n") });

  expect((await diff(board, question.id, "refs/heads/main")).status).toBe(409);
  for (const answer of [await list(board, task.id), await diff(board, task.id, refs[0])]) {
    expect(answer).toMatchObject({ status: 409, json: { error: "this is not a kept-work question" } });
  }
  expect((await list(board, "no-such-task")).status).toBe(404);
  registry.drifted = true;
  expect(await list(board, question.id)).toMatchObject({ status: 409, json: { error: expect.stringContaining("no workspace is registered") } });
});

it("Interview の root の取り置きは面接室から読む", async () => {
  const board = (t = await bootTidepool({ workspace: await makeWorkspace("kept-read-api-default") }));
  const { root, room } = await completedInterviewRoot(board.db, "kept-read-api-interview", board.clock.now());
  const pickup = latestEventOfTask(board.db, root.id, "task_picked_up")!.id;
  const ref = `refs/board/kept/${root.id}/${pickup}/1`;
  git(room.path, "update-ref", ref, git(room.path, "commit-tree", "HEAD^{tree}", "-m", "kept"));
  raiseKeptWorkQuestion(board.db, getTask(board.db, root.id)!, pickup, "kept", "the board kept it", board.clock.now());
  const [question] = keptQuestions(board.db, root.id);

  expect((await list(board, question!.id)).json).toEqual({ refs: [ref] });
  expect((await diff(board, question!.id, ref)).json).toMatchObject({ base: { from: "empty_tree" }, diff: expect.stringContaining("+++ b/README.md") });
});
