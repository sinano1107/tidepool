import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { completeTask, getTask, registerTask } from "../src/tasks.js";
import { HUMAN_WEBUI } from "./harness.js";

describe("completeTask はタスクブランチを持たない human 宛て work タスクの完了記録必須チェックを免除する(issue #13 / ADR 0374 決定1)", () => {
  it("タスクブランチを持たない human 宛てタスクは完了記録なしで complete でき、他 assignee はこれまで通り必須のまま", () => {
    const db = openDb(":memory:");
    const human = registerTask(
      db,
      {
        type: "work",
        title: "physically water the greenhouse",
        purpose: "p",
        completion_criteria: "c",
        assignee: "human",
      },
      new Date(0),
      ...HUMAN_WEBUI,
    );
    const agent = registerTask(
      db,
      {
        type: "work",
        title: "agent-executable todo",
        purpose: "p",
        completion_criteria: "c",
        assignee: "reef-crab",
      },
      new Date(1),
      ...HUMAN_WEBUI,
    );

    const done = completeTask(db, human, undefined, "human", new Date(2), "worker");
    expect(done.status).toBe("done");
    expect(getTask(db, human.id)?.status).toBe("done");

    expect(() => completeTask(db, agent, undefined, "reef-crab", new Date(3), "worker")).toThrow(
      /completion requires: completion_report, verification/,
    );
  });
});
