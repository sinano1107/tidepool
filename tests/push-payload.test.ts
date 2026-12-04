import { describe, expect, it } from "vitest";
import { buildHumanTaskPushPayload, buildQuestionPushPayload } from "../src/push.js";
import { questionColumns } from "../src/question-kind.js";
import type { Task } from "../src/tasks.js";
import type { TierId } from "../src/tier.js";

function questionTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "q-1",
    type: "question",
    status: "todo",
    assignee: null,
    workspace: null,
    title: "workspace を quarantine 解除していい?",
    purpose: "registry に復活していることを確認済み",
    completion_criteria: "n/a",
    risk_flag: false,
    review_flag: false,
    parent_id: null,
    sort_key: 0,
    handoff_doc: null,
    pr_body: null,
    pr_number: null,
    question_items: [
      { title: "workspace を quarantine 解除していい?", options: ["approve", "reject"], recommendation: "approve" },
    ],
    question_answer: null,
    ...questionColumns({ kind: "escalation" }),
    created_at: new Date(0).toISOString(),
    ...overrides,
  } as Task;
}

describe("buildQuestionPushPayload(issue #14): 通知タップで単発回答ビューへのディープリンク", () => {
  it("タイトルにタスク名、本文に purpose、url に質問へのディープリンクを含む", () => {
    const task = questionTask();
    expect(buildQuestionPushPayload(task)).toEqual({
      title: "workspace を quarantine 解除していい?",
      body: "registry に復活していることを確認済み",
      url: "/?question=q-1",
    });
  });

  // ADR 0190: 着地 question の通知は単体の回答ビューへ開かず、流し読みの前にある盤面へ導く
  it.each([
    ["PR の merge question", questionColumns<TierId>({ kind: "pr_merge", task_id: "w-0", pr: 42, tip: "pushed-tip", outside: null, missingBranches: null, reason: "pr_opened" })],
    ["purely-local の land question", questionColumns<TierId>({ kind: "local_merge", task_id: "w-1", tip: "local-tip" })],
  ])("%s は url が盤面のルート、title / body は変わらない", (_label, landing) => {
    expect(buildQuestionPushPayload(questionTask(landing))).toEqual({
      title: "workspace を quarantine 解除していい?",
      body: "registry に復活していることを確認済み",
      url: "/",
    });
  });
});

describe("buildHumanTaskPushPayload(issue #116): 通知タップで your-tasks 着地", () => {
  it("タイトルにタスク名、本文に purpose、url は your-tasks ビューへ", () => {
    const task = questionTask({
      id: "h-1",
      type: "work",
      assignee: "human",
      title: "現地で植物を確認して",
      purpose: "センサーでは分からない",
      question_items: null,
    });
    expect(buildHumanTaskPushPayload(task)).toEqual({
      title: "現地で植物を確認して",
      body: "センサーでは分からない",
      // no dedicated your-tasks view yet (humanTasks slice empty in
      // index.html) — lands on the board root, like the digest's own "/"
      url: "/",
    });
  });
});
