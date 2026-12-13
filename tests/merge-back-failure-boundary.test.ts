import { afterEach, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { getTask } from "../src/tasks.js";
import { releaseWorkspace, taskRunPlaceForBoard } from "../src/workspace.js";
import { api, bootTidepool, failRefWrite, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, questions, registerWork, type Tidepool } from "./harness.js";
import { settleRepairNotMergedBack } from "./landing-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
  vi.restoreAllMocks();
});

// ADR 0492 決定9: 配達を止めた question への `retry` の回答は、回答の後の poll が突く収束が撃ち直す —— 回答の経路と poll の配線はサーバー境界にしか
// 現れない。question の立ち方・`abandon` の効果・拒む条件・持ち主の表示は merge-back-delivery の domain 層が言う

// 書き始めた人間担当の根(pickup されない)の下の done の子の merge back が盤面のバグで落ち、配達を止める question が開いた盤面で答える
it("`retry` の回答は 200 で、回答が突く収束がその merge back を撃ち直して運ぶ", async () => {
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

  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["retry"] })).status).toBe(200);

  await vi.waitFor(() => git(workspace.path, "merge-base", "--is-ancestor", `task/${repair.id}`, `task/${root.id}`));
});
