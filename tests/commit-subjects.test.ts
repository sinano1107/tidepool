import { expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import type { RefWriteReason } from "../src/events.js";
import { commitSubjects, UnknownWorkspaceError } from "../src/workspace.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace } from "./harness.js";

// spec #5662「後の worker と判事」・ADR 0551 決定10: 盤面の書き込み1つが task/<id> に運んだ commit の題。どの書き込みを読むかは tests/task-log-history.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

async function harbor() {
  const workspace = await makeWorkspace("harbor");
  const { path } = workspace;
  const read = commitSubjects(openDb(":memory:"), (name) => {
    if (name !== "harbor") throw new UnknownWorkspaceError(name ?? "default");
    return workspace;
  });
  const tip = () => git(path, "rev-parse", "HEAD");
  const subjects = (old: string, value: string, reason: RefWriteReason = "completion_gate", name = "harbor") =>
    read({ kind: "ref_written", workspace: name, ref: "refs/heads/task/t", old, new: value, reason });
  return { path, tip, subjects };
}

it("書き込みが運んだ commit の題だけを古い順に1行ずつ返し、本文と、取り込んだ main の commit は返さない", async () => {
  const { path, tip, subjects } = await harbor();
  const old = tip();
  git(path, "checkout", "-q", "-b", "elsewhere");
  commitWork(path, "main.txt", "someone else's\n");
  git(path, "checkout", "-q", "-b", "task", old);
  git(path, "commit", "-q", "--allow-empty", "-m", "sound the bar", "-m", "the body stays out");
  git(path, "merge", "-q", "--no-ff", "-m", "take in main", "elsewhere");
  commitWork(path, "chart.txt", "chart\n");

  expect(subjects(old, tip())).toBe("sound the bar\ntake in main\nadd chart.txt");
  expect(subjects(tip(), tip())).toBe("");
});

it("人間の作業台の取り込みは、盤面の包む commit でなく、人間の commit の題を返す", async () => {
  const { path, tip, subjects } = await harbor();
  const old = tip();
  git(path, "checkout", "-q", "-b", "workbench");
  commitWork(path, "by-hand.txt", "chart\n");
  git(path, "checkout", "-q", "-b", "task", old);
  git(path, "merge", "-q", "--no-ff", "-m", "Take in task from the workbench", "workbench");

  expect(subjects(old, tip(), "take_in")).toBe("add by-hand.txt");
});

it("commit が失われていても、workspace の名前が registry に無くても、投げずに null を返す", async () => {
  const { tip, subjects } = await harbor();

  expect(subjects(tip(), "f".repeat(40))).toBeNull();
  expect(subjects(tip(), tip(), "release", "gone")).toBeNull();
});
