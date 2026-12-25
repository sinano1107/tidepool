import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { latestEventOfTask } from "../src/events.js";
import { git as boardGit, resolvedCommit, UnreadableRefError } from "../src/git.js";
import { judgedTip, judgeOwnInstructionChanges } from "../src/instruction-stop.js";
import { contentLeftBehindLocally } from "../src/landing.js";
import { taskBranchExists } from "../src/pickup-predicates.js";
import { getTask, registerTask, type Task } from "../src/tasks.js";
import { localLandingCommit, type WorkspaceConfig } from "../src/workspace.js";
import { BROKEN_LOOSE, type Break, danglingSymref, garbage, packedLine } from "./broken-ref.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, quarantineQuestion, seedTaskBranch } from "./harness.js";
import { answerLocalMerge, doneRoot, landLocally, settleRepairNotMergedBack } from "./landing-fixture.js";

// ADR 0427 / ADR 0526: the reads that ask whether one ref is there never answer "absent" for a ref git could not read, nor while another ref of
// the place is unreadable; and what the board does then. The baseline's comparison and the board's own writes are in unreadable-ref.test.ts.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-25T00:00:00.000Z");
const KEEP = "refs/heads/task/keep";
const ABSENT_SHA = "0123456789012345678901234567890123456789";

/** A named place with two task branches; `keep` is neither the first ref nor the last. */
async function place(): Promise<WorkspaceConfig> {
  const workspace = await makeWorkspace("reef");
  git(workspace.path, "branch", "aaa");
  git(workspace.path, "branch", "task/keep");
  git(workspace.path, "branch", "task/other");
  return workspace;
}

type Damage = [form: string, ref: string, breaks: Break];

const BROKEN: Damage[] = [
  ...BROKEN_LOOSE.map(([form, breaks]): Damage => [form, KEEP, breaks]),
  ["packed-refs の途中の壊れた行", KEEP, packedLine],
];
const PACKED_HEAD: Damage = ["packed-refs の先頭の壊れた行", "refs/heads/aaa", packedLine];
const DANGLING: Damage = ["行き先の無い symref", KEEP, danglingSymref];

function thrownBy(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("nothing was thrown");
}

/** The two reads, asked about the task branch `keep` or the one no one made. */
const READS: Array<[name: string, read: (workspace: WorkspaceConfig, id: string) => unknown, there: (sha: string) => unknown, absent: unknown]> = [
  ["タスクブランチが在るか", taskBranchExists, () => true, false],
  ["ref が commit に引けるか", (workspace, id) => resolvedCommit(workspace, `refs/heads/task/${id}`), (sha) => sha, undefined],
];

for (const [name, read, there, absent] of READS) {
  it.each([...BROKEN, DANGLING])(`${name}の読みは、その ref が%sなら「無い」と答えず、ref と場所を名指して投げる`, async (_, ref, breaks) => {
    const reef = await place();
    breaks(reef, ref);

    const failure = thrownBy(() => read(reef, "keep"));

    expect(failure).toBeInstanceOf(UnreadableRefError);
    expect(failure.message).toContain(ref);
    expect(failure.message).toContain(reef.path);
  });

  it.each([...BROKEN, PACKED_HEAD])(`${name}の読みは、ref が本当に無くても、別の ref が%sなら、壊れた ref を名指して投げる(ADR 0526 決定2)`, async (_, ref, breaks) => {
    const reef = await place();
    breaks(reef, ref);

    const failure = thrownBy(() => read(reef, "never-made"));

    expect(failure).toBeInstanceOf(UnreadableRefError);
    expect(failure.message).toContain(ref);
  });

  it(`${name}の読みは、在って読める ref には別の ref が壊れていてもそのまま答え、行き先の無い \`origin/HEAD\` の隣で無い ref は「無い」と答える`, async () => {
    const reef = await place();
    git(reef.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/renamed-away");
    expect(read(reef, "never-made")).toBe(absent);
    garbage(reef, "refs/heads/aaa");

    expect(read(reef, "keep")).toEqual(there(git(reef.path, "rev-parse", "main")));
  });
}

it("sha を引く読みは、場所に壊れた ref があっても ref の確かめを掛けず、引けない sha を「引けない」と答える", async () => {
  const reef = await place();
  garbage(reef, KEEP);
  const calls: string[] = [];
  const counted = (cwd: string, ...args: string[]) => (calls.push(args[0]!), boardGit(cwd, ...args));

  expect(resolvedCommit(reef, ABSENT_SHA, counted)).toBeUndefined();
  expect(resolvedCommit(reef, git(reef.path, "rev-parse", "main"), counted)).toBe(git(reef.path, "rev-parse", "main"));
  expect(calls).toEqual(["rev-parse", "rev-parse"]);
});

// ADR 0242 決定3: 壊れたブランチを落とすと、運ぶ内容の残る根が「全部届いた」になる
it("積み残しの読みは、子孫のブランチが壊れていれば「運ぶ内容が無い」と数えずに、壊れた ref を名指して投げる", async () => {
  const { workspace, db, clock, root } = await doneRoot("unreadable-left-behind");
  const repair = await settleRepairNotMergedBack(db, clock, workspace, root.id);
  const leftBehind = () => contentLeftBehindLocally(db, workspace, root.id, `refs/heads/task/${root.id}`, "board");
  expect(leftBehind()).toEqual([repair.id]);

  garbage(workspace, `refs/heads/task/${repair.id}`);

  expect(thrownBy(leftBehind).message).toContain(`refs/heads/task/${repair.id}`);
});

// #5078 がこの question を持つ: 着地したかを読めない `hold` は、着地済みとも未着地とも言わずに通る
it("ローカル merge への `hold` は、タスクブランチが壊れて着地済みかを読めなくても、今どおり断念として記録される", async () => {
  const scene = await landLocally("unreadable-hold");
  garbage(scene.workspace, `refs/heads/task/${scene.work.id}`);
  expect(thrownBy(() => localLandingCommit(scene.workspace, scene.work.id))).toBeInstanceOf(UnreadableRefError);

  await answerLocalMerge(scene, "hold");

  expect(getTask(scene.db, scene.question.id)?.status).toBe("done");
  expect(latestEventOfTask(scene.db, scene.work.id, "landing_declined")).toBeDefined();
  expect(quarantineQuestion(scene.db, "workspace", scene.workspace.name)).toBeUndefined();
});

// ADR 0424 決定2: 拒否文(DomainError)でない失敗なので、完了の門は failure question を登録して session を回収する —— その写像は complete-task-reclaim が言う
it("完了の門が指示の file の書き手を引く読みは、木の別のブランチが壊れていれば、止めた task の書いたものと取り違えずに投げる", async () => {
  const reef = await makeWorkspace("reef");
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  const register = (title: string, parent?: Task) =>
    registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...(parent && { parent_id: parent.id }) }, NOW, ...HUMAN_WEBUI);
  const task = register("task");
  const child = register("child", task);
  for (const { id } of [task, child]) seedTaskBranch(db, reef, id, "main");
  // the child wrote the file, and its commit reached the task's branch
  git(reef.path, "switch", "--quiet", `task/${child.id}`);
  commitWork(reef.path, "CLAUDE.md", "The child's rule.\n");
  git(reef.path, "switch", "--quiet", "main");
  const tip = git(reef.path, "rev-parse", `task/${child.id}`);
  git(reef.path, "update-ref", `refs/heads/task/${task.id}`, tip);
  const judge = () => judgeOwnInstructionChanges(db, reef, task, "deckhand", judgedTip(reef, "main", tip), () => new Set());
  expect(judge().untrusted.map(({ writer }) => writer)).toEqual([expect.objectContaining({ kind: "task", id: child.id })]);

  garbage(reef, `refs/heads/task/${child.id}`);

  const failure = thrownBy(judge);
  expect(failure).toBeInstanceOf(UnreadableRefError);
  expect(failure).not.toBeInstanceOf(DomainError);
  expect(failure.message).toContain(`refs/heads/task/${child.id}`);
});
