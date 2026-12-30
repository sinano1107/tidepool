import { renameSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { taskVerbSwap } from "../src/tasks.js";
import { boardReaders } from "./board-term-check.js";
import { bootTidepool, callAsTask, checkoutOf, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, mcpClient, RESPONSE_BUDGET_BYTES, readFollowingNext, registerWork, runNow, type Tidepool, WORK_COMPLETION } from "./harness.js";

// read_task_log の応答(ADR 0551 決定10)。どの commit がどの task に引けるかは tests/commit-task-log.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

const payload = (result: any) => JSON.parse(result.content[0].text);
const read = async (taskId: string, commit: string) => {
  const result: any = await callAsTask(t, taskId, "read_task_log", { commit });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  return payload(result);
};

/** `log` で完了した task と、その commit と、別の木で走っている読み手。 */
async function completedAndReader(name: string, log: Record<string, unknown>) {
  const workspace = await makeWorkspace(name);
  t = await bootTidepool({ workspace });
  const writer = await registerWork(t, "chart the shoals");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, writer.id);
  commitWork(checkout, "chart.txt", "shoals\n");
  const commit = git(checkout, "rev-parse", "HEAD");
  await callAsTask(t, writer.id, "note", { body: "Which datum?" });
  await callAsTask(t, writer.id, "log_decision", { line: "Leave the harbor out." });
  const done: any = await callAsTask(t, writer.id, "complete_task", { ...WORK_COMPLETION, ...log });
  expect(done.isError, JSON.stringify(done)).not.toBe(true);
  const reader = await registerWork(t, "chart the reef");
  await runNow(t, reader.id);
  return { workspace, writer, commit, reader };
}

it("read_task_log は、別の木の worker が渡した短い commit の id から、書いた task の作業記録を書いた順に返す。メモは渡さない", async () => {
  const { writer, commit, reader } = await completedAndReader("reads-a-task-log", {
    facts: [{ name: "f1", fact: "The old chart uses the mean datum." }],
    decisions: [{ decision: "Use the low-water datum.", why: "Ships read depths at low water.", based_on: ["f1"], rejected: [{ option: "Mean datum", why: "It hides the shoals." }], caution: "The old chart differs." }],
    findings: [{ finding: "The pier is missing from the chart.", handling: "tracked", where: "TODO.md" }],
  });

  const answer = await read(reader.id, commit.slice(0, 8));
  const id = expect.any(Number);
  expect(answer).toEqual({
    commit,
    task: { id: writer.id, title: "chart the shoals", status: "done" },
    task_log: [
      { id, decision: "Leave the harbor out." },
      { id, fact: "The old chart uses the mean datum." },
      {
        id, decision: "Use the low-water datum.", why: "Ships read depths at low water.", based_on: [answer.task_log[1].id],
        rejected: [{ option: "Mean datum", why: "It hides the shoals." }], caution: "The old chart differs.",
      },
      { id, finding: "The pier is missing from the chart.", handling: "tracked", where: "TODO.md" },
      { id, conclusion: WORK_COMPLETION.completion.conclusion, checked: WORK_COMPLETION.completion.checked, not_done: WORK_COMPLETION.completion.not_done, accepted: true },
    ],
  });
});

it("task の commit でなければそう答えて squash と rebase の限界を添え、確かめられなければ別の答えを返して session は続き、commit の id でない引数は拒む", async () => {
  const { workspace, commit, reader } = await completedAndReader("tells-the-answers-apart", {});

  const human = await read(reader.id, git(workspace.path, "rev-parse", "main~0"));
  const unknown = await read(reader.id, "0123456789");
  for (const answer of [human, unknown]) expect(answer).toEqual({ not_a_task_commit: expect.stringMatching(/squash or a rebase/) });

  renameSync(workspace.path, `${workspace.path}-away`);
  try {
    const answer = await read(reader.id, commit);
    expect(answer).toEqual({ could_not_check: expect.any(String) });
    expect(JSON.stringify(answer)).not.toContain(workspace.path);
  } finally {
    renameSync(`${workspace.path}-away`, workspace.path);
  }
  expect((await read(reader.id, commit)).commit).toBe(commit);

  const refused: any = await callAsTask(t, reader.id, "read_task_log", { commit: "main" });
  expect([refused.isError, refused.content[0].text]).toEqual([true, expect.stringContaining("not a commit id")]);
});

it("応答予算を超える作業記録は next で読み終えられる", async () => {
  const facts = Array.from({ length: 200 }, (_, i) => ({ fact: `${i} ${"x".repeat(190)}` }));
  const { commit, reader } = await completedAndReader("pages-a-task-log", { facts });
  const client = await mcpClient(t.mcpBaseUrl, reader.id);
  try {
    const responses = await readFollowingNext(client, "read_task_log", { commit });
    expect(responses.length).toBeGreaterThan(1);
    for (const { bytes } of responses) expect(bytes).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES);
    expect(responses.flatMap(({ payload }) => payload.task_log).filter((row: any) => "fact" in row).map((row: any) => row.fact)).toEqual(facts.map(({ fact }) => fact));
  } finally {
    await client.close();
  }
});

it("read_task_log を持たないのは、Interview の受験者・root・出題の監査と、基本の面だけの routing_repair(ADR 0263 / ADR 0279 決定4)", () => {
  const db = openDb(":memory:");
  const without = boardReaders(db, new Date("2026-12-30T00:00:00.000Z")).filter(([, task]) => taskVerbSwap(db, task.id).withheld.includes("read_task_log"));
  expect(without.map(([reader]) => reader)).toEqual(["interview root", "posed interview root", "examinee", "audit", "routing_repair"]);
});
