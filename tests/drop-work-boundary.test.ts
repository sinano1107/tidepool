import { afterEach, expect, it } from "vitest";
import { api, bootTidepool, managementMcpClient, runningUnderFailedPromotion, type Tidepool } from "./harness.js";

// ADR 0555 決定5: 停止承認を付けた「打ち切る」の、扉ごとの写像だけ(ADR 0107)。何が倒れるかは dropped-landing.test.ts が言う。

let t: Tidepool;
afterEach(() => t?.stop());
const MIN = 60 * 1000;
const DROP = ["drop this work"];

it("WebUI の API は走っている task を kind・id・題で名指して拒み、停止承認を付けた答えで session を畳む", async () => {
  t = await bootTidepool({ watchdog: { timeLimits: {}, grace: MIN } });
  const { question, running } = await runningUnderFailedPromotion(t);
  const answer = (more = {}) => api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: DROP, ...more });

  const refused = await answer();
  expect(refused.status).toBe(409);
  expect(refused.json).toMatchObject({ kind: "running_task", task_id: running.id, title: "late repair", error: expect.stringContaining("is running") });
  expect((await answer({ stop_approval: " " })).status).toBe(400);

  const answered = await answer({ stop_approval: running.id, comment: "no longer wanted" });
  expect(answered.status).toBe(200);
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toMatchObject({ taskId: running.id, humanStop: { reason: "no longer wanted" } });
});

it("管理 MCP は同じ道具で、走っている task の id を言って拒み、停止承認を付けた答えで session を畳む", async () => {
  t = await bootTidepool({ watchdog: { timeLimits: {}, grace: MIN } });
  const { question, running } = await runningUnderFailedPromotion(t);
  const client = await managementMcpClient(t.baseUrl);
  try {
    const refused = await client.callTool({ name: "answer_question", arguments: { task_id: question.id, answers: DROP } });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain(`stop_approval: ${running.id}`);

    const answered = await client.callTool({ name: "answer_question", arguments: { task_id: question.id, answers: DROP, stop_approval: running.id } });
    expect(answered.isError).not.toBe(true);
    expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toMatchObject({ taskId: running.id });
  } finally {
    await client.close();
  }
});
