import { afterEach, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { getTask } from "../src/tasks.js";
import { markTeardown } from "../src/teardown.js";
import { releaseWorkspace, taskRunPlaceForBoard } from "../src/workspace.js";
import { api, bootTidepool, failRefWrite, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, questions, registerWork, type Tidepool } from "./harness.js";
import { settleRepairNotMergedBack } from "./landing-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
  vi.restoreAllMocks();
});

// ADR 0492 決定9: 書く先の pass の盤面のバグが配達を止めた question の、HTTP への写し —— 持ち主の task の読みの名指し、回答の受理と拒否、
// `retry` の回答が突く収束の撃ち直し。question の立ち方・`abandon` の効果・拒む条件は merge-back-delivery の domain 層が言う

/** 書き始めた人間担当の根(pickup されない)の下の done の子の merge back が盤面のバグで落ち、配達を止める question が開いた盤面。 */
async function stoppedUnder() {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const root = await registerWork(t, "ship the feature", undefined, HUMAN_ACTOR_ID);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${root.id}/start-work`, {})).status).toBe(200);
  const repair = await settleRepairNotMergedBack(t.db, t.clock, workspace, root.id);
  releaseWorkspace(t.db, taskRunPlaceForBoard(t.db, repair, () => workspace), getTask(t.db, repair.id)!, t.clock.now(), true, undefined, undefined, true);
  const restore = failRefWrite(t.db, `refs/heads/task/${root.id}`);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await t.clock.advance(HOUR);
  const question = await vi.waitFor(async () => {
    const [found] = (await questions(t)).filter((q: any) => q.status === "todo" && q.question_merge_back_failure_target === `task/${root.id}`);
    expect(found).toBeDefined();
    return found;
  });
  restore();
  const answer = (choice: "retry" | "abandon") => api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: [choice] });
  return { workspace, root, repair, question, answer };
}

it("持ち主の task の読みは配達を止めた question を名指し、`abandon` の回答は 200 で閉じて名指しが消える", async () => {
  const { root, question, answer } = await stoppedUnder();
  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json).toMatchObject({ status: "todo", delivery_stopped_by: question.id });

  expect((await answer("abandon")).status).toBe(200);

  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.delivery_stopped_by).toBeNull();
});

it("書く先の持ち主の後始末の途中の `abandon` は 409 の拒否文で返り、question は開いたまま", async () => {
  const { root, question, answer } = await stoppedUnder();
  markTeardown(t.db, root.id, t.clock.now());

  expect(await answer("abandon")).toMatchObject({ status: 409, json: { error: expect.stringContaining(`task/${root.id} is held by another hand`) } });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("todo");
});

it("`retry` の回答は 200 で、回答が突く収束がその merge back を撃ち直して運ぶ", async () => {
  const { workspace, root, repair, answer } = await stoppedUnder();

  expect((await answer("retry")).status).toBe(200);

  await vi.waitFor(() => git(workspace.path, "merge-base", "--is-ancestor", `task/${repair.id}`, `task/${root.id}`));
});
