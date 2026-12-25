import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { judgedTip, judgeIntakeInstructions, judgeOwnInstructionChanges, lastTrustedVersions, recordBoardMerge, recordInstructionTrust } from "../src/instruction-stop.js";
import { registerTask } from "../src/tasks.js";
import { boardRefWriter, commitTrustedVersions } from "../src/workspace.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, SETUP_REF_WRITE } from "./harness.js";
import { tempDir } from "./temp-dir.js";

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
  commitWork(ws.path, "AGENTS.md", "Use short notes.\n");
  const linear = git(ws.path, "rev-parse", "HEAD");
  for (let commit = 0; commit < 128; commit++) {
    git(ws.path, "commit", "--allow-empty", "-m", `Record progress ${commit}`);
  }
  const tip = git(ws.path, "rev-parse", "HEAD");

  const db = openDb(":memory:");
  try {
    const task = registerTask(db, { type: "work", title: "Update the guide", purpose: "p", completion_criteria: "c" }, new Date(0), ...HUMAN_WEBUI);

    const judged = judgeOwnInstructionChanges(db, ws, task, "kelp", judgedTip(ws, base, tip), () => new Set());

    expect(judged.untrusted).toMatchObject([{ path: "AGENTS.md", commit: linear }, { path: "CLAUDE.md", commit: merge }]);
  } finally {
    db.close();
  }
});

it("a board revert records only its requested path when the tree is unchanged (ADR 0448)", async () => {
  const ws = await makeWorkspace("instruction-revert-provenance");
  const base = git(ws.path, "rev-parse", "HEAD");
  commitWork(ws.path, "CLAUDE.md", "Style guide.\n");
  commitWork(ws.path, "AGENTS.md", "Examples.\n");
  const tip = git(ws.path, "rev-parse", "HEAD");
  const db = openDb(":memory:");
  try {
    const task = registerTask(db, { type: "work", title: "Update the guide", purpose: "p", completion_criteria: "c" }, new Date(0), ...HUMAN_WEBUI);
    const ref = `refs/heads/task/${task.id}`;
    boardRefWriter(db, ws, SETUP_REF_WRITE)(ref, tip, () => git(ws.path, "update-ref", ref, tip));
    const version = `100644 ${git(ws.path, "rev-parse", `${tip}:CLAUDE.md`)}`;

    const reverted = commitTrustedVersions(db, ws, task.id, [{ path: "CLAUDE.md", version }], "Restore trusted style", new Date(0));

    expect(reverted).toBeDefined();
    expect(git(ws.path, "rev-parse", `${reverted}^{tree}`)).toBe(git(ws.path, "rev-parse", `${tip}^{tree}`));
    const diff = judgedTip(ws, base, reverted!);
    const judged = judgeOwnInstructionChanges(db, ws, task, "kelp", diff, () => new Set());
    expect(judged.hits.find(({ path }) => path === "CLAUDE.md")).toMatchObject({ commit: reverted });
    expect(judged.untrusted.map(({ path }) => path)).toEqual(["AGENTS.md"]);
    expect(judgeIntakeInstructions(db, ws, ws.path, reverted!, [base], diff.delta, false).untrusted).toEqual(["AGENTS.md"]);

    commitWork(ws.path, "example.txt", "A new example.\n");
    git(ws.path, "merge", "--no-ff", ref);
    const merged = git(ws.path, "rev-parse", "HEAD");
    recordBoardMerge(db, ws.name, merged);
    const afterMerge = judgeOwnInstructionChanges(db, ws, task, "kelp", judgedTip(ws, base, merged), () => new Set());
    expect(afterMerge.hits.find(({ path }) => path === "CLAUDE.md")).toMatchObject({ commit: reverted });
    expect(afterMerge.untrusted.map(({ path }) => path)).toEqual(["AGENTS.md"]);
  } finally {
    db.close();
  }
});

it.each(["receiving", "transporting"] as const)("revert can select the prior trusted %s parent of a board merge (ADR 0448)", async (trustedSide) => {
  const ws = await makeWorkspace("instruction-merge-revert");
  const path = "CLAUDE.md";
  const body = (head: string, tail: string) => `${head}\n\nHeading A\n\nHeading B\n\nHeading C\n\n${tail}\n`;
  commitWork(ws.path, path, body("Intro", "Summary"));
  const base = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "switch", "-c", "guide");
  commitWork(ws.path, path, body("Intro", "Guide summary"));
  const transporting = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "switch", "main");
  commitWork(ws.path, path, body("Project intro", "Summary"));
  const receiving = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "merge", "--no-ff", "guide");
  const tip = git(ws.path, "rev-parse", "HEAD");

  const db = openDb(":memory:");
  try {
    const task = registerTask(db, { type: "work", title: "Update the guide", purpose: "p", completion_criteria: "c" }, new Date(0), ...HUMAN_WEBUI);
    recordBoardMerge(db, ws.name, tip);
    const trusted = trustedSide === "receiving" ? receiving : transporting;
    recordInstructionTrust(db, ws.name, [{ path, commit: trusted }], "approved", task.id, new Date(0));
    const judged = judgeOwnInstructionChanges(db, ws, task, "kelp", judgedTip(ws, base, tip), () => new Set());

    expect(lastTrustedVersions(db, ws, { task_id: task.id, base, tip, entries: judged.untrusted })).toEqual([
      { path, version: `100644 ${git(ws.path, "rev-parse", `${trusted}:${path}`)}` },
    ]);
  } finally {
    db.close();
  }
});

// ADR 0425 決定1: 記録済みの tree は名前の場所から読み、git が 128 で落ちたときだけ、検証済みの写しで同じ入力を読む
it("記録済みの tree を名前の場所でも写しでも読めなければ名前の場所の失敗を投げ、128 でない失敗はその場のまま投げる", async () => {
  const db = openDb(":memory:");
  const named = await makeWorkspace("intake-input-named");
  const head = git(named.path, "rev-parse", "HEAD");
  const absent = "f".repeat(40);
  const noRepo = await tempDir("intake-input-no-repo-");
  const gone = join(noRepo, "gone");
  const judge = (path: string, verified: string, input: string) => () =>
    judgeIntakeInstructions(db, { ...named, path }, verified, head, [input], [{ dstMode: "100644", path: "AGENTS.md" }], false);

  expect(judge(noRepo, named.path, head)).not.toThrow();
  expect(judge(named.path, noRepo, absent)).toThrow(absent);
  expect(judge(named.path, noRepo, absent)).not.toThrow("not a git repository");
  expect(judge(named.path, gone, absent)).toThrow(`the directory ${gone} does not exist`);
  expect(judge(gone, named.path, head)).toThrow(`the directory ${gone} does not exist`);
});
