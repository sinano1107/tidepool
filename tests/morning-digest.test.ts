import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { buildMorningDigest, recordDigestSent } from "../src/push.js";
import { registerTask } from "../src/tasks.js";
import { recordDisplayedEntries } from "../src/triage.js";
import { answerQuestionViaWebui, HUMAN_WEBUI } from "./harness.js";

function registerQuestion(db: ReturnType<typeof openDb>, title: string) {
  return registerTask(
    db,
    {
      type: "question",
      title,
      purpose: `purpose of ${title}`,
      completion_criteria: "n/a",
      question: [{ title, options: ["yes", "no"], recommendation: "yes" }],
    },
    new Date(0),
    ...HUMAN_WEBUI,
  );
}

// issue #116: an agent-registered human task (actor_id != 'human') is a
// digest count of its own, alongside questions.
function registerHumanTask(
  db: ReturnType<typeof openDb>,
  title: string,
  actorId: string,
) {
  return registerTask(
    db,
    { type: "work", title, purpose: `purpose of ${title}`, completion_criteria: "n/a", assignee: "human" },
    new Date(0),
    actorId,
    "webui",
  );
}

const registerWork = (db: ReturnType<typeof openDb>, title: string) =>
  registerTask(db, { type: "work", title, purpose: `purpose of ${title}`, completion_criteria: "n/a" }, new Date(0), ...HUMAN_WEBUI);

function logDecision(db: ReturnType<typeof openDb>, taskId: string, line: string): number {
  return appendEvent(db, {
    taskId,
    actorId: "tidepool",
    origin: "webui",
    payload: { kind: "decision_logged", line },
    at: new Date(0),
  });
}

describe("buildMorningDigest(issue #14 / #116): quiet hours 中に溜まった件数をまとめる", () => {
  it("未通知の question 件数・human タスク件数・未読の発言が増えた会話の数を集計し、3件数のまとめ文言を作る", () => {
    const db = openDb(":memory:");
    const q1 = registerQuestion(db, "質問1");
    registerQuestion(db, "質問2");
    const [task, other] = [registerHumanTask(db, "水やりして", "planner"), registerWork(db, "鉢を替える")];
    logDecision(db, task.id, "decision A");
    logDecision(db, task.id, "decision B");
    logDecision(db, other.id, "decision C");
    // どの根にも属さない question の行は、どの会話のものでもない
    logDecision(db, q1.id, "decision D");

    expect(buildMorningDigest(db)).toEqual({
      questionCount: 2,
      yourTaskCount: 1,
      conversationCount: 2,
      text: "2 questions · 1 your tasks · 2 conversations with new messages",
    });
  });

  it("human 自身の操作で登録された human タスク(actor_id = 'human')は件数に数えない", () => {
    const db = openDb(":memory:");
    registerHumanTask(db, "agent が委譲", "planner");
    registerHumanTask(db, "自分でメモ", "human");

    expect(buildMorningDigest(db).yourTaskCount).toBe(1);
  });

  it("recordDigestSent の後は同じ件数を二重に数えない(question も human タスクも)", () => {
    const db = openDb(":memory:");
    registerQuestion(db, "質問1");
    const task = registerHumanTask(db, "水やりして", "planner");
    logDecision(db, task.id, "decision A");

    recordDigestSent(db, new Date(0));

    expect(buildMorningDigest(db)).toEqual({
      questionCount: 0,
      yourTaskCount: 0,
      conversationCount: 0,
      text: "0 questions · 0 your tasks · 0 conversations with new messages",
    });

    // 読まれずに残る会話は、新しい発言が増えたときだけもう1度数える
    registerWork(db, "鉢を替える");
    expect(buildMorningDigest(db).conversationCount).toBe(0);
    const read = logDecision(db, task.id, "decision B");
    expect(buildMorningDigest(db).conversationCount).toBe(1);
    recordDisplayedEntries(db, [read], new Date(0));
    expect(buildMorningDigest(db).conversationCount).toBe(0);
  });

  it("digest が発火する前にボードで直接回答済みの question は件数に数えない(code review 指摘)", () => {
    const db = openDb(":memory:");
    const answered = registerQuestion(db, "回答済み");
    registerQuestion(db, "未回答");
    answerQuestionViaWebui(db, answered, ["yes"], new Date(0));

    expect(buildMorningDigest(db).questionCount).toBe(1);
  });
});
