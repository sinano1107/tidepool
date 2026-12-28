import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { quarantineStops } from "../src/quarantine.js";
import { nextSlotTask, registerTask } from "../src/tasks.js";
import { quarantineWorkspace } from "../src/workspace.js";
import { HUMAN_WEBUI } from "./harness.js";

function quarantine(db: ReturnType<typeof openDb>, name: string): void {
  quarantineWorkspace(db, name, "test quarantine", new Date(0));
}

describe("nextSlotTask の per-task workspace ゲート", () => {
  it("停止を立てた question を持たない停止は型で拒む(ADR 0543 決定1)", () => {
    // @ts-expect-error —— 理由の無い停止は型が通らない
    nextSlotTask(openDb(":memory:"), "sandbox", undefined, undefined, [{ scope: "workspace", name: "prod", by: {} }]);
  });

  it("quarantine 済み workspace の todo タスクは飛ばされ、他 workspace の todo タスクが返る", () => {
    const db = openDb(":memory:");
    quarantine(db, "prod");
    const stuck = registerTask(
      db,
      {
        type: "work",
        title: "stuck in prod",
        purpose: "p",
        completion_criteria: "c",
        workspace: "prod",
      },
      new Date(0),
      ...HUMAN_WEBUI,
    );
    const runnable = registerTask(
      db,
      {
        type: "work",
        title: "runs in sandbox",
        purpose: "p",
        completion_criteria: "c",
        workspace: "sandbox",
      },
      new Date(1),
      ...HUMAN_WEBUI,
    );

    const head = nextSlotTask(db, "sandbox", undefined, undefined, quarantineStops(db));
    expect(head?.id).toBe(runnable.id);
    expect(head?.id).not.toBe(stuck.id);
  });

  it("task.workspace が null なら盤面既定名で quarantine 判定される", () => {
    const db = openDb(":memory:");
    quarantine(db, "sandbox");
    registerTask(
      db,
      { type: "work", title: "inherits default", purpose: "p", completion_criteria: "c" },
      new Date(0),
      ...HUMAN_WEBUI,
    );

    expect(nextSlotTask(db, "sandbox", undefined, undefined, quarantineStops(db))).toBeUndefined();
  });

  it("workspace の指定も盤面の既定名も無い task は、別の名前の Quarantine があっても拾える", () => {
    const db = openDb(":memory:");
    quarantine(db, "sandbox");
    const task = registerTask(
      db,
      { type: "work", title: "no workspace tracking", purpose: "p", completion_criteria: "c" },
      new Date(0),
      ...HUMAN_WEBUI,
    );

    expect(nextSlotTask(db, undefined, undefined, undefined, quarantineStops(db))?.id).toBe(task.id);
  });
});
