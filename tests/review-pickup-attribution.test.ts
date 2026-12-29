import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { listEvents } from "../src/events.js";
import { HOURLY, startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { registerTask } from "../src/tasks.js";
import {
  FakeClock,
  fakeContainers,
  noRetrospectiveCalls,
  ScriptedWorker,
} from "./fakes.js";
import { HUMAN_WEBUI } from "./harness.js";

it("startScheduler を直接構築しても、省略された Auditor は既定ポインタへ解決される(issue #223)", async () => {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const worker = new ScriptedWorker(clock);
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot: new Slot(),
    worker,
    containers: fakeContainers(),
    onSpawnFailed: () => {},
    onRecordContainerFailed: () => {},
    onPickupStopped: () => {},
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
  });
  const review = registerTask(
    db,
    {
      type: "review",
      title: "review with the implicit Auditor",
      purpose: "preserve attribution outside the server composition root",
      completion_criteria: "pickup is attributed to the default Auditor pointer",
    },
    clock.now(),
    ...HUMAN_WEBUI,
  );

  await clock.advance(HOURLY);

  const pickedUp = listEvents(db, review.id).find((event) => event.kind === "task_picked_up");
  scheduler.stop();
  db.close();
  expect(pickedUp?.actor_id).toBe(DEFAULT_AUDITOR_NAME);
});
