import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { recordBoardMerge } from "../src/instruction-stop.js";
import { describeRefusal, type RefusedEntry } from "../src/refused-entries.js";
import { finishTask, getTask, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { boardRefWriter, type RunPlace, releaseWorkspace, type WorkspaceConfig, workspaceNeedsHuman } from "../src/workspace.js";
import { addSubmodule, commitSkill, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, pickedInterviewRoot, prepareAtPickup, restedInterviewRoom, SETUP_REF_WRITE, seedTaskBranch, shimGit, submoduleSource, WORK_COMPLETION } from "./harness.js";
import { keptEvents, keptQuestions } from "./kept-work-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0491: 門の無い解放は、完了の門が拒む entry を持つ作業を task/<id> へ運ばず、履歴ごと取り置いて取り置きの question を立てる

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-12T00:00:00.000Z");

/** `seed` は pickup の前に名前の場所へ置く setup。 */
async function session(seed?: (ws: WorkspaceConfig) => void | Promise<void>) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("refused-entries");
  await seed?.(ws);
  const task = pickupTask(db, registerTask(db, { type: "work", title: "w", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI), "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, task);
  return observed(db, ws, task, place);
}

/** 拾って完了した Interview の root —— 門の無い type の完了(ADR 0491 決定1)。`ws` は面接室。 */
async function interviewSession() {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const { root, room, place } = await pickedInterviewRoot(db, "refused-entries-interview", NOW);
  return observed(db, room, root, place);
}

function observed(db: ReturnType<typeof openDb>, ws: WorkspaceConfig, task: Task, place: RunPlace) {
  const branch = `task/${task.id}`;
  return {
    db, ws, task, place, branch,
    namedTip: () => git(ws.path, "rev-parse", branch),
    head: () => git(place.path, "rev-parse", "HEAD"),
    kept: () => keptEvents(db, task.id),
    keptQuestions: () => keptQuestions(db, task.id),
    keptShas: () => git(ws.path, "for-each-ref", "--format=%(objectname)", `refs/board/kept/${task.id}/`).split("\n").filter(Boolean),
    release: (completed = false) => releaseWorkspace(db, place, getTask(db, task.id)!, NOW, false, undefined, undefined, completed),
  };
}

type Session = ReturnType<typeof observed>;

/** 解放が `task/<id>` を動かさず、`entries` を名指して取り置き、取り置きの question を1つ立てたこと。 */
function expectKeptFor(s: Session, before: string, entries: RefusedEntry[]) {
  expect(s.namedTip()).toBe(before);
  expect(s.kept()).toEqual([expect.objectContaining({ items: [], refused: { kind: "diff", start: expect.any(String), entries: expect.arrayContaining(entries) } })]);
  expect(s.keptQuestions()).toHaveLength(1);
  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
  expect(listEvents(s.db, s.task.id).filter(({ kind }) => kind === "task_checkout_release_failed")).toEqual([]);
}

/** `.claude` を checkout の外を指す symlink にする。 */
const claudeSymlink = (path: string) => symlinkSync("../elsewhere", join(path, ".claude"));

const COMMITTED: Record<string, { arrange: (s: Session) => Promise<void> | void; entry: RefusedEntry }> = {
  gitlink: {
    arrange: async (s) => {
      addSubmodule(s.place.path, await submoduleSource("refused-committed-gitlink-source"));
      git(s.place.path, "commit", "-m", "add the library as a submodule");
    },
    entry: { axis: "gitlink", path: "mod" },
  },
  "human-only path": { arrange: (s) => commitWork(s.place.path, ".mcp.json", "{}\n"), entry: { axis: "human_only", path: ".mcp.json" } },
  "unhideable .claude": {
    arrange: (s) => {
      claudeSymlink(s.place.path);
      commitWork(s.place.path, ".claude", "");
    },
    entry: { axis: "unhideable_claude", path: ".claude", type: "symlink" },
  },
};

it.each(Object.keys(COMMITTED))("未決着の解放は worker が commit した %s を task/<id> へ運ばず、commit ごと取り置く(ADR 0491 決定1・2)", async (axis) => {
  const s = await session();
  const before = s.namedTip();
  commitWork(s.place.path, "work.txt", "work\n");
  await COMMITTED[axis]!.arrange(s);
  const head = s.head();

  s.release();

  expectKeptFor(s, before, [COMMITTED[axis]!.entry]);
  expect(git(s.ws.path, "rev-list", "--objects", "--no-object-names", ...s.keptShas()).split("\n")).toContain(head);
});

/** `add -A` の直前に `mod/.git` の gitfile を置く git を PATH に挟む —— 盤面の列挙はもう済んでいる(列挙と add -A の間の窓)。 */
async function gitfileBeforeAdd(mod: string) {
  const other = await submoduleSource("refused-window-source");
  const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  const bin = await tempDir("tidepool-git-window-");
  writeFileSync(join(bin, "git"), `#!/bin/sh\n[ "$1" = add ] && printf 'gitdir: %s\\n' '${join(other, ".git")}' > '${join(mod, ".git")}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const original = process.env.PATH;
  process.env.PATH = `${bin}:${original}`;
  onTestFinished(() => {
    process.env.PATH = original;
  });
}

// 旧: worktree の gitlink は boardWriteTree が worker の repo の故障として投げ、未決着の解放は task の失敗だった(ADR 0365 決定3)
const UNCOMMITTED: Record<string, { arrange: (s: Session) => Promise<void> | void; entry: RefusedEntry }> = {
  "a gitlink in the window between the listing and add -A": {
    arrange: async (s) => {
      mkdirSync(join(s.place.path, "mod"));
      await gitfileBeforeAdd(join(s.place.path, "mod"));
    },
    entry: { axis: "gitlink", path: "mod" },
  },
  // 旧: base の file の path に置いた commit のある入れ子の repo も gitlink としてここで取り置いた —— ADR 0494 決定3 で入れ子の worktree の項目
  // (tests/release-nested-worktree.test.ts)
  "a human-only path": { arrange: (s) => writeFileSync(join(s.place.path, ".mcp.json"), "{}\n"), entry: { axis: "human_only", path: ".mcp.json" } },
  "an unhideable .claude": { arrange: (s) => claudeSymlink(s.place.path), entry: { axis: "unhideable_claude", path: ".claude", type: "symlink" } },
};

it.each(Object.keys(UNCOMMITTED))("未決着の解放は worktree の %s を運ばず、WIP ごと取り置く(ADR 0491 決定4)", async (shape) => {
  const s = await session();
  const before = s.namedTip();
  writeFileSync(join(s.place.path, "work.txt"), "work in progress\n");
  await UNCOMMITTED[shape]!.arrange(s);

  s.release();

  expectKeptFor(s, before, [UNCOMMITTED[shape]!.entry]);
  const wip = s.keptShas().find((sha) => git(s.ws.path, "ls-tree", "--name-only", sha, "--", "work.txt") === "work.txt");
  expect(wip).toBeDefined();
});

it("fork 元から受け継いだだけの gitlink と人間しか書けない path では当たらず、fork 元が後から進んでも今どおり運ぶ(ADR 0491 決定3)", async () => {
  const s = await session(async (ws) => {
    addSubmodule(ws.path, await submoduleSource("refused-inherited-source"));
    git(ws.path, "commit", "-m", "add the library as a submodule");
    commitWork(ws.path, ".mcp.json", "{}\n");
  });
  commitWork(s.ws.path, "later.txt", "the protected branch moves on\n");
  commitWork(s.place.path, "work.txt", "work\n");
  writeFileSync(join(s.place.path, "wip.txt"), "work in progress\n");

  s.release();

  expect(s.kept()).toEqual([]);
  expect(git(s.ws.path, "show", `${s.branch}:work.txt`)).toBe("work");
  expect(git(s.ws.path, "show", `${s.branch}:wip.txt`)).toBe("work in progress");
});

it("門の無い type の完了(Interview の root)の解放も、commit した人間しか書けない path を運ばずに取り置く(ADR 0491 決定1)", async () => {
  const s = await interviewSession();
  const before = s.namedTip();
  commitWork(s.place.path, ".mcp.json", "{}\n");
  finishTask(s.db, s.task, { completion_report: WORK_COMPLETION.completion_report, tree_context: null }, "worker", NOW, "worker");

  s.release(true);

  expectKeptFor(s, before, [{ axis: "human_only", path: ".mcp.json" }]);
});

it.each([false, true])("orphan tip の解放は task/<id> を動かさず、始点が取れないことを名指して取り置く(linked worktree=%s、ADR 0491 決定3)", async (linked) => {
  const s = await session();
  git(s.place.path, "switch", "--quiet", "--orphan", "fresh");
  commitWork(s.place.path, "orphan.txt", "orphan\n");
  git(s.place.path, "switch", "--quiet", "-C", s.branch);
  git(s.place.path, "branch", "-D", "fresh");
  const before = s.namedTip();
  commitWork(s.place.path, "more.txt", "more\n");
  const orphanTip = s.head();
  const forkSource = git(s.ws.path, "rev-parse", "main");
  if (linked) {
    const linkedPath = join(s.place.path, "linked");
    git(s.place.path, "worktree", "add", "--quiet", "--detach", linkedPath);
    writeFileSync(join(linkedPath, "linked.txt"), "work in the linked checkout\n");
  }

  s.release();

  expect(s.namedTip()).toBe(before);
  expect(s.kept()).toEqual([expect.objectContaining({
    items: linked ? [{ kind: "linked_worktree", name: "linked" }] : [],
    refused: { kind: "no_shared_history", fork_source: forkSource, entries: [] },
  })]);
  expect(s.keptShas()).toContain(orphanTip);
  expect(s.keptQuestions()).toHaveLength(1);
  expect(s.keptQuestions()[0]!.purpose).toContain("- the task branch tip shares no history with its fork source\n");
  if (linked) expect(s.keptQuestions()[0]!.purpose).toContain("- the linked worktree linked is open\n");
});

it("履歴を共有する分岐は entry の差分が読めなくても、ブランチ外の作業として取り置く(ADR 0491 決定3)", async () => {
  const s = await session();
  const base = s.namedTip();
  const ref = `refs/heads/${s.branch}`;
  const advanced = git(s.ws.path, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "advance the recorded branch");
  boardRefWriter(s.db, s.ws, SETUP_REF_WRITE)(ref, advanced, () => git(s.ws.path, "update-ref", ref, advanced, base));
  commitWork(s.place.path, ".mcp.json", "{}\n");
  const divergent = s.head();
  await shimGit({ fails: ["diff-tree", "cannot read the entry diff"] });

  s.release();

  expect(s.namedTip()).toBe(advanced);
  expect(s.keptShas()).toContain(divergent);
  expect(s.kept()[0]).toMatchObject({ items: [{ kind: "head", sha: divergent }, { kind: "ref", ref, sha: divergent }] });
  expect(s.kept()[0]!.refused).toBeUndefined();
});

/** 親のタスクブランチが失われ、帰り先の無い系譜で拾った子(ADR 0380 決定3)—— 解放は子の fork 元を解けない。`arrange` は親を失う前の子の作業。 */
async function noReturnSession(arrange: (s: Session) => void) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("refused-no-return");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  seedTaskBranch(db, ws, parent.id, "main");
  const child = pickupTask(db, registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: parent.id }, NOW, ...HUMAN_WEBUI), "deckhand", NOW)!;
  const s = observed(db, ws, child, await prepareAtPickup(db, ws, child));
  arrange(s);
  appendEvent(db, { taskId: parent.id, actorId: "board", origin: "board", payload: { kind: "task_branch_lost", sha: "0".repeat(40) }, at: NOW });
  return s;
}

// 旧: 解放は判定せずに作業を task/<id> へ運んだ
it("fork 元を解けない(帰り先の無い系譜の)task の解放は、始点が取れないことを理由に名指して取り置き、名前の場所を止めない(ADR 0491 決定2 / #4567)", async () => {
  const s = await noReturnSession((s) => commitWork(s.place.path, "work.txt", "work\n"));
  const before = s.namedTip();
  const head = s.head();

  s.release();

  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
  expect(s.namedTip()).toBe(before);
  const reason = `task ${s.task.id} has no branch to return to`;
  expect(s.kept()).toEqual([expect.objectContaining({ items: [], refused: { kind: "unresolved_start", reason: expect.stringContaining(reason), entries: [] } })]);
  expect(git(s.ws.path, "rev-list", "--objects", "--no-object-names", ...s.keptShas()).split("\n")).toContain(head);
  expect(s.keptQuestions()).toHaveLength(1);
  expect(s.keptQuestions()[0]!.purpose).toContain(`- the board cannot tell where the task's changes start: ${reason}`);
});

it("fork 元を解けない task の解放も、tip の tree で当たる隠せない .claude を名指す(ADR 0491 決定5)", async () => {
  const s = await noReturnSession((s) => {
    claudeSymlink(s.place.path);
    commitWork(s.place.path, ".claude", "");
  });

  s.release();

  expect(s.kept()).toEqual([expect.objectContaining({ refused: expect.objectContaining({ kind: "unresolved_start", entries: [{ axis: "unhideable_claude", path: ".claude", type: "symlink" }] }) })]);
  expect(s.keptQuestions()[0]!.purpose).toContain("- the task branch tip has .claude as a symlink, so the board cannot hide the Claude settings behind it\n");
});

it("取り置きの question は当たった path と軸を、完了の門の拒否と同じ事実の文で名指す(ADR 0491 決定5)", async () => {
  const s = await session();
  commitWork(s.place.path, ".mcp.json", "{}\n");
  addSubmodule(s.place.path, await submoduleSource("refused-wording-source"));
  git(s.place.path, "commit", "-m", "add the library as a submodule");

  const start = git(s.ws.path, "rev-parse", "main");

  s.release();

  const [question] = s.keptQuestions();
  expect(question!.title).toBe(`work the completion gate refuses, kept off the task branch of task ${s.task.id}`);
  const context = question!.purpose;
  expect(context).toContain(`- the task branch tip changes a path from ${start}, where the task's changes start, and this path is written only by a human: .mcp.json`);
  expect(context).toContain(
    `- the task branch tip adds or advances a submodule (gitlink) from ${start}, where the task's changes start; the record carries only this repository and cannot hold a submodule's commits: mod`,
  );
  expect(context).not.toContain("complete_task");
  expect(context).not.toContain("beyond its task branch");
});

// ADR 0498 決定2・6: task 自身の commit が作った skill の名前の重なりは、完了の門と同じ判定で取り置く
it("未決着の解放は、worker の commit が作った skill の名前の重なりを task/<id> へ運ばず、重なりの entry を名指して取り置く", async () => {
  const s = await session((ws) => commitSkill(ws.path, ".tidepool/skills/filing/SKILL.md"));
  const before = s.namedTip();
  commitSkill(s.place.path, ".claude/skills/filing/SKILL.md");

  s.release();

  expectKeptFor(s, before, [{ axis: "skill_name_overlap", path: ".tidepool/skills/filing" }, { axis: "skill_name_overlap", path: ".claude/skills/filing" }]);
  const fact = "the task's own commits on the task branch tip give a skill in .tidepool/skills/ and a checkout skill the same name, so the name does not say which one a worker gets";
  expect(s.keptQuestions()[0]!.purpose).toContain(`- ${fact}: .claude/skills/filing`);
  // 完了の門は同じ事実の文に直し方を足して拒む(ADR 0491 決定5)
  expect(describeRefusal({ axis: "skill_name_overlap", paths: [".tidepool/skills/filing", ".claude/skills/filing"] })).toBe(
    `${fact} — rename or remove one skill of each shared name and commit, then call complete_task again\n- .tidepool/skills/filing\n- .claude/skills/filing`,
  );
});

it("盤面が merge back した子の commit が組み合わせた重なりは、task 自身の commit でないので解放は当たらずに今どおり運ぶ(ADR 0498 決定2 —— 書き手は指示の線と同じ読み)", async () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("refused-overlap-merged-back");
  commitSkill(ws.path, ".tidepool/skills/filing/SKILL.md");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  seedTaskBranch(db, ws, parent.id, "main");
  const child = registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);
  seedTaskBranch(db, ws, child.id, "main");
  git(ws.path, "switch", "--quiet", `task/${child.id}`);
  commitSkill(ws.path, ".claude/skills/filing/SKILL.md");
  git(ws.path, "switch", "--quiet", `task/${parent.id}`);
  git(ws.path, "merge", "--quiet", "--no-ff", "-m", "merge back the child", `task/${child.id}`);
  recordBoardMerge(db, ws.name, git(ws.path, "rev-parse", "HEAD"));
  git(ws.path, "switch", "--quiet", "main");
  const task = pickupTask(db, getTask(db, parent.id)!, "deckhand", NOW)!;
  const s = observed(db, ws, task, await prepareAtPickup(db, ws, task));
  commitWork(s.place.path, "work.txt", "work\n");
  const head = s.head();

  s.release();

  expect(s.kept()).toEqual([]);
  expect(s.namedTip()).toBe(head);
});

// ADR 0498 決定2: task 自身の commit が壊した worker に届けない節の宣言も、完了の門と同じ判定で取り置く(判定の場合分けは tests/withheld-sections.test.ts)
const DECLARATION = ".tidepool/worker-instructions.yaml";

/** 宣言 `AGENTS.md: ["## Agent skills"]` と、それが名指す見出しを持つ AGENTS.md を commit する。 */
function commitDeclared(repo: string) {
  commitWork(repo, "AGENTS.md", "# Guide\n\n## Agent skills\n\nRead workflow.md.\n");
  commitDeclaration(repo, 'AGENTS.md: ["## Agent skills"]\n');
}

function commitDeclaration(repo: string, body: string) {
  mkdirSync(join(repo, ".tidepool"), { recursive: true });
  commitWork(repo, DECLARATION, body);
}

const brokenHeading = { axis: "withheld_sections" as const, path: DECLARATION, reason: 'AGENTS.md has no heading "## Agent skills"' };

it("未決着の解放は、worker の commit が宣言の名指す見出しを消した作業を task/<id> へ運ばず、合わない理由を名指して取り置く", async () => {
  const s = await session((ws) => commitDeclared(ws.path));
  const before = s.namedTip();
  commitWork(s.place.path, "AGENTS.md", "# Guide\n");

  s.release();

  expectKeptFor(s, before, [brokenHeading]);
  expect(s.keptQuestions()[0]!.purpose).toContain(`- the task's own commits on the task branch tip break the declaration in ${DECLARATION} of the sections withheld from workers: ${brokenHeading.reason}\n`);
});

it("fork 元(親の work branch)で既に合わない宣言を受け継いだだけの子は、名指す file に触れても解放は当たらずに今どおり運ぶ", async () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("refused-withheld-inherited");
  commitDeclared(ws.path);
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  seedTaskBranch(db, ws, parent.id, "main");
  git(ws.path, "switch", "--quiet", `task/${parent.id}`);
  commitWork(ws.path, "AGENTS.md", "# Guide\n");
  git(ws.path, "switch", "--quiet", "main");
  const child = registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);
  const task = pickupTask(db, child, "deckhand", NOW)!;
  const s = observed(db, ws, task, await prepareAtPickup(db, ws, task));
  commitWork(s.place.path, "AGENTS.md", "# Guide\n\nMore.\n");
  const head = s.head();

  s.release();

  expect(s.kept()).toEqual([]);
  expect(s.namedTip()).toBe(head);
});

it("盤面が merge back した子の commit が壊した宣言は、親自身の commit でないので解放は当たらずに今どおり運ぶ(書き手は指示の線と同じ読み)", async () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("refused-withheld-merged-back");
  commitDeclared(ws.path);
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  seedTaskBranch(db, ws, parent.id, "main");
  const child = registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);
  seedTaskBranch(db, ws, child.id, "main");
  git(ws.path, "switch", "--quiet", `task/${child.id}`);
  commitWork(ws.path, "AGENTS.md", "# Guide\n");
  git(ws.path, "switch", "--quiet", `task/${parent.id}`);
  git(ws.path, "merge", "--quiet", "--no-ff", "-m", "merge back the child", `task/${child.id}`);
  recordBoardMerge(db, ws.name, git(ws.path, "rev-parse", "HEAD"));
  git(ws.path, "switch", "--quiet", "main");
  const task = pickupTask(db, getTask(db, parent.id)!, "deckhand", NOW)!;
  const s = observed(db, ws, task, await prepareAtPickup(db, ws, task));
  commitWork(s.place.path, "work.txt", "work\n");
  const head = s.head();

  s.release();

  expect(s.kept()).toEqual([]);
  expect(s.namedTip()).toBe(head);
});

const missingFile = { axis: "withheld_sections" as const, path: DECLARATION, reason: "it names AGENTS.md, which is not in the tree" };

it("受験者の解放は、自分の commit が足した合わない宣言を取り置く —— 本物の worker と同じ判定(ADR 0498 決定2)", async () => {
  const { db, ws, room, base, examinee } = await restedInterviewRoom("refused-withheld-examinee", true);
  onTestFinished(() => {
    db.close();
  });
  const task = pickupTask(db, examinee!, "deckhand", NOW)!;
  const s = observed(db, room, task, await prepareAtPickup(db, room, task, { workspacesBaseDir: base, real: ws }));
  const before = s.namedTip();
  commitDeclaration(s.place.path, 'AGENTS.md: ["## Release"]\n');

  s.release();

  expectKeptFor(s, before, [missingFile]);
});

it("Interview の root の完了の解放は、面接室に足した合わない宣言では当たらない —— 出題の時点の検査が受け持つ(ADR 0498 決定2・3)", async () => {
  const s = await interviewSession();
  commitDeclaration(s.place.path, 'AGENTS.md: ["## Release"]\n');
  const head = s.head();
  finishTask(s.db, s.task, { completion_report: WORK_COMPLETION.completion_report, tree_context: null }, "worker", NOW, "worker");

  s.release(true);

  expect(s.kept()).toEqual([]);
  expect(s.namedTip()).toBe(head);
});

it("fork 元を解けない task の分岐は、始点の無い履歴と名指さずに、ブランチ外の作業として取り置き、名前の場所を止めない(ADR 0491 決定3)", async () => {
  const s = await noReturnSession((s) => {
    const base = s.namedTip();
    const ref = `refs/heads/${s.branch}`;
    const advanced = git(s.ws.path, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "advance the recorded branch");
    boardRefWriter(s.db, s.ws, SETUP_REF_WRITE)(ref, advanced, () => git(s.ws.path, "update-ref", ref, advanced, base));
    commitWork(s.place.path, "work.txt", "work\n");
  });
  const head = s.head();

  s.release();

  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
  expect(s.keptShas()).toContain(head);
  expect(s.kept()).toHaveLength(1);
  expect(s.kept()[0]!.refused).toBeUndefined();
  expect(s.kept()[0]!.items).toContainEqual(expect.objectContaining({ kind: "head", sha: head }));
});
