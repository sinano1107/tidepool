import { afterEach, expect, it, vi } from "vitest";
import { TASK_LOG_VERBS } from "../src/task-log.js";
import { api, bootTidepool, callAsTask, failTeardownMark, GIT_FIXTURE_TEST_TIMEOUT, makeWorkspace, type Tidepool, WORK_COMPLETION } from "./harness.js";
import { type Arrange, answered, breached, decomposedChild, interview, POSE, spec, working } from "./releasing-verb-arrangements.js";

// issue #2025: 最終 verb の記録と後始末の印は同じ transaction —— 印が落ちれば記録も巻き戻り、印の無い決着済み session は残らない。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

/** 盤面の全 task と、その event の全部 —— 盤面の ref の書き込みの記録は除く: 名前の場所に書いた事実は verb が巻き戻っても真なので残る
 *  (ADR 0478 決定2、CODING_STANDARDS.md 2つ目の外の書き込みの記録)。 */
async function boardRecord() {
  const tasks = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const events = await Promise.all(
    tasks.map(async (task: any) => ((await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json as any[]).filter(({ kind }) => kind !== "ref_written")),
  );
  return { tasks, events };
}

it.each<[string, Arrange, Record<string, unknown>]>([
  ["complete_task", working, WORK_COMPLETION],
  ["escalate", working, { context: "c", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] }],
  ["decompose", working, { reason: "split T", children: [spec("X")] }],
  ["declare_premise_breach", decomposedChild, { reason: "module M is broken" }],
  ["continue_decomposition", breached, { line: "M is fine" }],
  ["redecompose", breached, { reason: "replan", children: [spec("X")] }],
  ["pose_probe", interview, POSE],
  ["complete_interview", answered, {}],
  ["report_broken_probe", async (t) => ({ id: (await answered(t)).id }), { reason: "the probe was broken", recommendation: "retry" }],
])("%s: 後始末の印の書き込みが落ちると verb の記録も残らず、タスクは in_progress のまま印も無い", async (verb, arrange, args) => {
  t = await bootTidepool({ workspace: await makeWorkspace("teardown-mark") });
  const arranged = await arrange(t);
  // 作業記録を書く verb は1回目(ADR 0551 決定3)を済ませておく —— 「何も残らない」を2回目だけで測る
  if ((TASK_LOG_VERBS as readonly string[]).includes(verb)) await callAsTask(t, arranged.id, verb, {});
  const before = await boardRecord();
  failTeardownMark(t.db); // setup(ADR 0107 決定4)

  const res = await callAsTask(t, arranged.id, verb, { ...arranged.args, ...args });

  // verb は印の書き込みまで届いている(domain の拒否ではない)
  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("teardown mark failed");
  expect((await boardRecord()).tasks.find((task: any) => task.id === arranged.id).status).toBe("in_progress");
  expect(await boardRecord()).toEqual(before);
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined();
});
