import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { type McpDeps, runVerb } from "../src/mcp.js";
import { Slot } from "../src/slot.js";
import { listBoard, pickupTask, registerTask } from "../src/tasks.js";
import { FakeClock, FakeContainerRuntime, fakeBoardSandboxes, fakeContainers } from "./fakes.js";
import { HUMAN_WEBUI, sessionId } from "./harness.js";

/** `pickUp` した task が枠を握る盤面。 */
function board() {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const slot = new Slot();
  const runtime = new FakeContainerRuntime();
  const containers = fakeContainers(runtime);
  const deps: McpDeps = { db, clock, slot, containers, boardSandboxes: fakeBoardSandboxes(containers, clock), defaultAgentName: "deckhand", pollNow: () => {} };
  const pickUp = (title: string) => {
    const task = registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c" }, clock.now(), ...HUMAN_WEBUI);
    pickupTask(db, task, "deckhand", clock.now());
    slot.occupy(task.id, sessionId(db, task.id));
    containers.open(String(sessionId(db, task.id)), "worker_session");
    return task.id;
  };
  const questions = () => listBoard(db).filter((task) => task.type === "question");
  const failures = () => questions().map((task) => task.title);
  return { deps, runtime, containers, slot, pickUp, questions, failures };
}

/** GitHub を待つ verb のように、`fail` を呼ぶまで投げない verb を走らせる。 */
function lateVerb(deps: McpDeps, id: string) {
  let fail!: () => void;
  const waiting = new Promise<void>((resolve) => (fail = resolve));
  const response = runVerb(deps, id, "gh_issue_view", async () => {
    await waiting;
    throw new Error("GitHub is down");
  });
  return { fail, response };
}

const over = { isError: true, content: [{ type: "text", text: expect.stringMatching(/^this session is over/) }] };

it.each([
  ["CONSTRAINT", new Database.SqliteError("UNIQUE constraint failed: events.id", "SQLITE_CONSTRAINT_UNIQUE")],
  ["BUSY", new Database.SqliteError("database is locked", "SQLITE_BUSY")],
])("記録の %s は、その失敗の文を載せた failure question と session の強制回収になる(ADR 0442 決定3)", async (_code, cause) => {
  const { deps, runtime, slot, pickUp, questions } = board();
  const id = pickUp("one");
  const session = String(slot.currentSessionId);

  const response = await runVerb(deps, id, "log_decision", () => {
    throw cause;
  });

  expect(response).toEqual(over);
  expect(questions()).toEqual([expect.objectContaining({ parent_id: id, title: "log_decision failed: one", purpose: expect.stringContaining(cause.message) })]);
  expect(runtime.forceReclaims).toEqual([session]);
});

it("回収の後に別の verb の throw が届いても、応答は session の終わりだけで、failure question は1枚のまま(ADR 0442 決定4)", async () => {
  const { deps, pickUp, failures } = board();
  const id = pickUp("one");
  const late = lateVerb(deps, id);

  const first = await runVerb(deps, id, "log_decision", () => {
    throw new Error("database is locked");
  });
  late.fail();

  expect([first, await late.response]).toEqual([over, over]);
  expect(failures()).toEqual(["log_decision failed: one"]);
});

it("次の session が枠を握った後に届いた前の session の throw は、次の session を回収しない(ADR 0442 決定4)", async () => {
  const { deps, slot, pickUp, failures } = board();
  const late = lateVerb(deps, pickUp("one"));
  slot.release();
  pickUp("two");
  late.fail();

  expect(await late.response).toEqual(over);
  expect(failures()).toEqual([]);
  expect(slot.inTeardown).toBe(false);
});

// ADR 0477 決定6: 取り分に当たった session の記録は exit の決定が立てる停止
it("取り分に当たって回収された session の verb の throw は、failure question を足さない(ADR 0442 決定4)", async () => {
  const { deps, containers, slot, pickUp, failures } = board();
  const id = pickUp("one");
  containers.reportAllotmentHit(String(slot.currentSessionId), { unit: "worker_session", resource: "tip", amount: 1 });

  const response = await runVerb(deps, id, "log_decision", () => {
    throw new Error("disk full");
  });

  expect(response).toEqual(over);
  expect(failures()).toEqual([]);
});
