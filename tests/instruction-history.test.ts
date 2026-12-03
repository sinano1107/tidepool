import { expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { judgedTip, judgeOwnInstructionChanges } from "../src/instruction-stop.js";
import { registerTask } from "../src/tasks.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

it("an ordinary merge is the writer of its instruction entry (ADR 0454)", async () => {
  const ws = await makeWorkspace("instruction-merge-history");
  const base = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "switch", "-c", "guide");
  commitWork(ws.path, "CLAUDE.md", "Use sentence case for headings.\n");
  git(ws.path, "switch", "main");
  commitWork(ws.path, "example.txt", "An example.\n");
  git(ws.path, "merge", "--no-ff", "guide");
  const merge = git(ws.path, "rev-parse", "HEAD");
  commitWork(ws.path, "another.txt", "Additional notes.\n");
  const tip = git(ws.path, "rev-parse", "HEAD");

  const db = openDb(":memory:");
  try {
    const task = registerTask(db, { type: "work", title: "Update the guide", purpose: "p", completion_criteria: "c" }, new Date(0), ...HUMAN_WEBUI);

    const judged = judgeOwnInstructionChanges(db, ws, task, "kelp", judgedTip(ws, base, tip), () => new Set());

    expect(judged.untrusted).toMatchObject([{ path: "CLAUDE.md", commit: merge }]);
  } finally {
    db.close();
  }
});
