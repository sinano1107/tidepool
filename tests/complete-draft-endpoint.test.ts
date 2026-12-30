import { afterEach, expect, it } from "vitest";
import { FakeDraftClient } from "./fakes.js";
import { api, bootTidepool, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("POST /api/tasks/:id/complete/draft は下書きの記録と欠けた名前を返し、タスク自体は完了しない(issue #13)", async () => {
  const draftClient = new FakeDraftClient();
  draftClient.scriptCompletionDraft({
    conclusion: "sensor mounted and reading",
    checked: ["read the dashboard"],
    answers: { known_issues: "greenhouse, north wall" },
  });
  t = await bootTidepool({ draftClient });

  const human = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "physically install the sensor",
      purpose: "p",
      completion_criteria: "c",
      assignee: "human",
    })
  ).json;

  const res = await api(t.baseUrl, "POST", `/api/tasks/${human.id}/complete/draft`, {
    dump: "mounted the sensor on the north wall",
  });
  expect(res.status).toBe(200);
  // missing の中身は tests/draft.test.ts が言う —— ここは応答の写像だけ
  expect(res.json).toMatchObject({ conclusion: "sensor mounted and reading", checked: ["read the dashboard"], answers: { known_issues: "greenhouse, north wall" }, missing: expect.any(Array) });

  // 下書きは complete させない — 人間が確認/編集してから /complete を別途呼ぶ
  expect((await api(t.baseUrl, "GET", `/api/tasks/${human.id}`)).json.status).toBe("todo");
  expect(draftClient.completionDumps).toEqual(["mounted the sensor on the north wall"]);
});

it("assignee が human 以外のタスクは /complete/draft を叩けない(issue #13 code review)", async () => {
  const draftClient = new FakeDraftClient();
  t = await bootTidepool({ draftClient });
  const agentTask = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "agent-executable todo",
      purpose: "p",
      completion_criteria: "c",
      assignee: "reef-crab",
    })
  ).json;

  const res = await api(t.baseUrl, "POST", `/api/tasks/${agentTask.id}/complete/draft`, {
    dump: "did the thing",
  });
  expect(res.status).toBe(409);
  expect(draftClient.completionDumps).toEqual([]);
});

it("draftClient は設定済みだが draftCompletion が失敗する場合も 503 を返す — 出力不能と同じシグナル(issue #13 code review, #12 の draftTask 障害フォールバックと対称)", async () => {
  const draftClient = new FakeDraftClient();
  draftClient.scriptCompletionFailure(new Error("claude CLI timed out"));
  t = await bootTidepool({ draftClient });
  const human = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "physically install the sensor",
      purpose: "p",
      completion_criteria: "c",
      assignee: "human",
    })
  ).json;

  const res = await api(t.baseUrl, "POST", `/api/tasks/${human.id}/complete/draft`, {
    dump: "mounted the sensor",
  });
  expect(res.status).toBe(503);
});

it("LLM draft client が未設定なら 503 を返す(#12 の draftTask と同じフォールバック)", async () => {
  t = await bootTidepool();
  const human = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "approve the invoice",
      purpose: "p",
      completion_criteria: "c",
      assignee: "human",
    })
  ).json;

  const res = await api(t.baseUrl, "POST", `/api/tasks/${human.id}/complete/draft`, {
    dump: "approved it, no changes needed",
  });
  expect(res.status).toBe(503);
});
