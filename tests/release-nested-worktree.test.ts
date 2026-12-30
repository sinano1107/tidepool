import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import { keptNestedWorktreeRef, latestEventOfTask, listEvents } from "../src/events.js";
import { finishTask, getTask, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { commitRoomCopy, type RunPlace, releaseWorkspace, type WorkspaceConfig, workspaceNeedsHuman } from "../src/workspace.js";
import {
  addSubmodule,
  commitWork,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  makeWorkspace,
  openTestInterviewRoom,
  pickedInterviewRoot,
  pickUpInterviewRoot,
  poseAccepted,
  prepareAtPickup,
  submoduleSource,
  WORK_COMPLETION,
} from "./harness.js";
import { heldEvents, keptEvents, keptQuestions, leaveUntreeablePath, nestedRepo, releaseStoppedBefore } from "./kept-work-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0494 決定3: 門の無い解放は、記録が持てない入れ子の repo があれば task/<id> を動かさず作業を丸ごと取り置き、入れ子の worktree を
// 履歴の無い最後の状態として同じ取り置きの別の項目に入れる

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-13T00:00:00.000Z");


/** `seed` は pickup の前に名前の場所へ置く setup。 */
async function session(seed?: (ws: WorkspaceConfig) => void) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("nested-worktree");
  seed?.(ws);
  const task = pickupTask(db, registerTask(db, { type: "work", title: "w", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI), "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, task);
  return observed(db, ws, task, place);
}

function observed(db: ReturnType<typeof openDb>, ws: WorkspaceConfig, task: Task, place: RunPlace) {
  const branch = `task/${task.id}`;
  const keptRefs = () => git(ws.path, "for-each-ref", "--format=%(refname) %(objectname)", `refs/board/kept/${task.id}/`).split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]);
  const nestedRef = keptNestedWorktreeRef(task.id, latestEventOfTask(db, task.id, "task_picked_up")!.id);
  /** 入れ子の worktree の項目の ref の値。 */
  const nestedSha = () => keptRefs().find(([name]) => name === nestedRef)?.[1];
  return {
    db, ws, task, place, branch, keptRefs, nestedRef, nestedSha,
    namedTip: () => git(ws.path, "rev-parse", branch),
    kept: () => keptEvents(db, task.id),
    keptQuestions: () => keptQuestions(db, task.id),
    /** 入れ子の worktree の項目の tree の path(checkout からの相対)。 */
    nestedItem: () => {
      const sha = nestedSha();
      return sha ? git(ws.path, "ls-tree", "-r", "--name-only", sha).split("\n").filter(Boolean) : undefined;
    },
    release: (completed = false) => releaseWorkspace(db, place, getTask(db, task.id)!, NOW, false, undefined, undefined, completed),
  };
}

/** 拾った Interview の root —— `ws` は面接室。 */
async function interviewSession() {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const { root, room, place } = await pickedInterviewRoot(db, "nested-worktree-interview", NOW);
  return observed(db, room, root, place);
}

/** 出題された受験者の task の checkout —— `ws` は面接室。 */
async function examineeSession() {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("nested-worktree-examinee");
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", workspace: ws.name, interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }] }, NOW, ...HUMAN_WEBUI);
  openTestInterviewRoom(db, root);
  const { room, base, place: rootPlace } = await pickUpInterviewRoot(db, root, ws);
  const [posed] = poseAccepted(db, root, { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" }, "auditor", NOW, "worker", commitRoomCopy(db, rootPlace, root.id, NOW)) as [Task];
  releaseWorkspace(db, rootPlace, root, NOW);
  const task = pickupTask(db, posed, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, room, task, { workspacesBaseDir: base, now: NOW });
  return observed(db, room, task, place);
}


it("未決着の解放は入れ子の repo があれば task/<id> を動かさず、commit・WIP・入れ子の worktree を同じ取り置きに入れる", async () => {
  const s = await session();
  const before = s.namedTip();
  commitWork(s.place.path, "work.txt", "work\n");
  const head = git(s.place.path, "rev-parse", "HEAD");
  writeFileSync(join(s.place.path, "wip.txt"), "wip\n");
  nestedRepo(join(s.place.path, "scaffold"));

  s.release();

  expect(s.namedTip()).toBe(before);
  const shas = s.keptRefs().map(([, sha]) => sha);
  expect(git(s.ws.path, "rev-list", "--objects", "--no-object-names", ...shas).split("\n")).toContain(head);
  expect(shas.some((sha) => git(s.ws.path, "ls-tree", "--name-only", sha, "--", "wip.txt") === "wip.txt")).toBe(true);
  expect(s.nestedItem()).toEqual(["scaffold/a.txt", "scaffold/untracked.txt"]);
  const nested = s.nestedSha()!;
  expect(git(s.ws.path, "show", `${nested}:scaffold/a.txt`)).toBe("edited");
  expect(git(s.ws.path, "rev-list", "--count", nested)).toBe("1");
  expect(s.keptQuestions()).toHaveLength(1);
  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
  expect(existsSync(s.place.path)).toBe(false);
});

type Session = Awaited<ReturnType<typeof session>>;

/** 取り置きが `task/<id>` を動かさず、入れ子の worktree の項目を `paths` で持ち、question を1つ立てたこと。 */
function expectNestedKept(s: Session, before: string, paths: string[]) {
  expect(s.namedTip()).toBe(before);
  expect(s.nestedItem()).toEqual(paths);
  expect(s.keptQuestions()).toHaveLength(1);
  expect(listEvents(s.db, s.task.id).filter(({ kind }) => kind === "task_checkout_release_failed")).toEqual([]);
}

// 受験者は work で、完了は門を通る(入れ子の repo は門が拒む、#4645)—— 門の無い解放は未決着の解放
it.each([
  ["未決着の受験者", examineeSession, () => false],
  ["Interview の root の完了", interviewSession, (s: Session) => {
    finishTask(s.db, s.task, { completion_report: WORK_COMPLETION.completion.conclusion, tree_context: null }, "worker", NOW, "worker");
    return true;
  }],
] as const)("%sの解放も入れ子の repo があれば task/<id> を動かさず、入れ子の worktree を取り置く", async (_, make, complete) => {
  const s = await make();
  const before = s.namedTip();
  commitWork(s.place.path, "answer.txt", "answer\n");
  nestedRepo(join(s.place.path, "scaffold"));

  s.release(complete(s));

  expectNestedKept(s, before, ["scaffold/a.txt", "scaffold/untracked.txt"]);
});

it("入れ子の worktree の項目は入れ子の中の入れ子も取り、親の規則と入れ子自身の規則で ignore された file と .git を入れない", async () => {
  const s = await session((ws) => commitWork(ws.path, ".gitignore", "*.log\nscaffold/build/\n/top.txt\n"));
  const before = s.namedTip();
  const scaffold = join(s.place.path, "scaffold");
  nestedRepo(scaffold);
  writeFileSync(join(scaffold, ".gitignore"), "own.tmp\n");
  for (const [file, body] of [["x.log", "parent rule\n"], ["own.tmp", "own rule\n"], ["top.txt", "anchored at the parent's root, so kept\n"]]) writeFileSync(join(scaffold, file!), body!);
  mkdirSync(join(scaffold, "build"));
  writeFileSync(join(scaffold, "build", "out.txt"), "parent rule on a directory\n");
  nestedRepo(join(scaffold, "inner"));
  writeFileSync(join(scaffold, "inner", "deep.log"), "parent rule reaches the inner repo\n");

  s.release();

  expectNestedKept(s, before, ["scaffold/.gitignore", "scaffold/a.txt", "scaffold/inner/a.txt", "scaffold/inner/untracked.txt", "scaffold/top.txt", "scaffold/untracked.txt"]);
  expect(s.kept()[0]!.nested_repos).toEqual(["scaffold", "scaffold/inner"]);
  expect(s.kept()[0]!.refs.find(({ ref }) => ref === s.nestedRef)!.holds).toBe("the last state of the nested repositories scaffold, scaffold/inner, with no history");
});

it.each([
  ["無関係の repo を指す gitfile", async (mod: string) => writeFileSync(join(mod, ".git"), `gitdir: ${join(await submoduleSource("nested-item-a-source"), ".git")}\n`)],
  ["手書きの .git/HEAD の任意の sha", async (mod: string) => {
    for (const dir of ["objects", "refs"]) mkdirSync(join(mod, ".git", dir), { recursive: true });
    writeFileSync(join(mod, ".git", "HEAD"), `${"1".repeat(40)}\n`);
  }],
  ["git init だけ", async (mod: string) => void git(mod, "init", "--quiet")],
  ["他の repo への symlink の .git", async (mod: string) => symlinkSync(join(await submoduleSource("nested-item-symlink-source"), ".git"), join(mod, ".git"))],
])("旧: untracked の入れ子の repo(%s)は WIP にも記録にも入らなかった —— 中の file を入れ子の worktree の項目に取る", async (_, arrange) => {
  const s = await session();
  const before = s.namedTip();
  const mod = join(s.place.path, "mod");
  mkdirSync(mod);
  writeFileSync(join(mod, "inside.txt"), "the nested repo's file\n");
  await arrange(mod);

  s.release();

  expectNestedKept(s, before, ["mod/inside.txt"]);
});

it("旧: tracked な dir を入れ子の repo にすると中の編集が WIP の blob で運ばれた —— 取り置きの WIP は head のままで、編集は入れ子の worktree の項目に入る", async () => {
  const s = await session();
  mkdirSync(join(s.place.path, "mod"));
  commitWork(s.place.path, "mod/a.txt", "v1\n");
  const before = s.namedTip();
  git(join(s.place.path, "mod"), "init", "--quiet");
  writeFileSync(join(s.place.path, "mod", "a.txt"), "v2\n");
  writeFileSync(join(s.place.path, "wip.txt"), "wip\n");

  s.release();

  expectNestedKept(s, before, ["mod/a.txt"]);
  const wip = s.keptRefs().map(([, sha]) => sha).find((sha) => git(s.ws.path, "ls-tree", "--name-only", sha, "--", "wip.txt") === "wip.txt")!;
  expect(git(s.ws.path, "show", `${wip}:mod/a.txt`)).toBe("v1");
  const nested = s.nestedSha()!;
  expect(git(s.ws.path, "show", `${nested}:mod/a.txt`)).toBe("v2");
});

it("ブランチ外の作業で取り置く解放と門が拒む entry で取り置く解放も、入れ子の worktree を同じ取り置きに入れ、理由を並べて名指す", async () => {
  const beyond = await session();
  git(beyond.place.path, "switch", "--quiet", "-c", "side");
  commitWork(beyond.place.path, "side.txt", "side\n");
  git(beyond.place.path, "switch", "--quiet", beyond.branch);
  nestedRepo(join(beyond.place.path, "scaffold"));
  const refused = await session();
  commitWork(refused.place.path, ".mcp.json", "{}\n");
  nestedRepo(join(refused.place.path, "scaffold"));

  for (const s of [beyond, refused]) s.release();

  expect(beyond.kept()).toEqual([expect.objectContaining({ items: [expect.objectContaining({ kind: "ref", ref: "refs/heads/side" })] })]);
  expect(refused.kept()).toEqual([expect.objectContaining({ refused: expect.objectContaining({ entries: [{ axis: "human_only", path: ".mcp.json" }] }) })]);
  for (const s of [beyond, refused]) {
    expect(s.nestedItem()).toEqual(["scaffold/a.txt", "scaffold/untracked.txt"]);
    expect(s.keptQuestions()[0]!.purpose).toContain("Also, the task checkout holds git repositories of its own, whose history the record cannot hold.");
  }
});

it("event と取り置きの question は入れ子の worktree の項目を path と履歴の無い最後の状態で名指し、checkout の在り処を出さない", async () => {
  const s = await session();
  nestedRepo(join(s.place.path, "scaffold"));

  s.release();

  const [kept] = s.kept();
  const holds = "the last state of the nested repository scaffold, with no history";
  expect(kept).toEqual(expect.objectContaining({ items: [], nested_repos: ["scaffold"], refs: expect.arrayContaining([expect.objectContaining({ ref: s.nestedRef, holds })]) }));
  expect(kept!.refused).toBeUndefined();
  const [question] = s.keptQuestions();
  expect(question!.title).toBe(`work with nested repositories, kept off the task branch of task ${s.task.id}`);
  expect(question!.purpose).toContain(
    `without carrying its work onto its task branch ${s.branch}, because the task checkout holds git repositories of its own, whose history the record cannot hold.`,
  );
  expect(question!.purpose).toContain(`: ${holds}`);
  expect(question!.purpose).not.toContain(s.place.path);
});

it("入れ子の .git/config の filter.*.clean と hook は stage の間に走らない", async () => {
  const s = await session();
  const marker = join(await tempDir("tidepool-nested-marker-"), "ran");
  const scaffold = join(s.place.path, "scaffold");
  nestedRepo(scaffold);
  writeFileSync(join(scaffold, ".gitattributes"), "* filter=probe\n");
  git(scaffold, "config", "filter.probe.clean", `touch ${marker}; cat`);
  git(scaffold, "config", "core.fsmonitor", `touch ${marker}`);
  for (const hook of ["post-index-change", "pre-commit", "post-commit"]) writeFileSync(join(scaffold, ".git", "hooks", hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });

  s.release();

  expect(s.nestedItem()).toContain("scaffold/a.txt");
  expect(existsSync(marker)).toBe(false);
});

it("旧: base の file の path に置いた commit のある入れ子の repo は gitlink として門が拒む entry で取り置いた —— 入れ子の worktree の項目になる", async () => {
  const s = await session();
  commitWork(s.place.path, "mod", "a file\n");
  const before = s.namedTip();
  rmSync(join(s.place.path, "mod"));
  git(s.place.path, "clone", "--quiet", await submoduleSource("nested-item-over-file-source"), "mod");

  s.release();

  expectNestedKept(s, before, ["mod/README.md", "mod/lib.txt"]);
  expect(s.kept()[0]!.refused).toBeUndefined();
});

it("取り置きの event を書く前に落ちた解放のやり直しは、読み直さずに入れ子の worktree の項目の path を取り置きの commit から補う(ADR 0481 決定4)", async () => {
  const s = await session();
  nestedRepo(join(s.place.path, "scaffold"));
  releaseStoppedBefore(s.db, "task_checkout_beyond_branch_kept", () => s.release());
  const refs = s.keptRefs();
  expect(refs.map(([name]) => name)).toContain(s.nestedRef);
  // 取り置き直せば項目の文が変わる worktree —— やり直しは worktree を読まない
  nestedRepo(join(s.place.path, "another"));

  s.release();

  expect(s.keptRefs()).toEqual(refs);
  expect(s.kept()[0]).toEqual(expect.objectContaining({ nested_repos: ["scaffold"] }));
  expect(s.kept()[0]!.refs).toContainEqual(expect.objectContaining({ ref: s.nestedRef, holds: "the last state of the nested repository scaffold, with no history" }));
  expect(s.keptQuestions()[0]!.title).toBe(`work with nested repositories, kept off the task branch of task ${s.task.id}`);
});

it("旧: tracked な file の path に置いた commit の無い入れ子の repo は add -A が落ちて解放の失敗だった —— 入れ子の worktree の項目になる", async () => {
  const s = await session();
  commitWork(s.place.path, "mod", "a file\n");
  const before = s.namedTip();
  rmSync(join(s.place.path, "mod"));
  mkdirSync(join(s.place.path, "mod"));
  git(join(s.place.path, "mod"), "init", "--quiet");
  writeFileSync(join(s.place.path, "mod", "inside.txt"), "unborn\n");

  s.release();

  expectNestedKept(s, before, ["mod/inside.txt"]);
});

it("pathspec の magic に読める名前(`:x`)の入れ子の repo も、名前どおりに取る", async () => {
  const s = await session();
  const before = s.namedTip();
  nestedRepo(join(s.place.path, ":(glob)x"));

  s.release();

  expectNestedKept(s, before, [":(glob)x/a.txt", ":(glob)x/untracked.txt"]);
});

it("tracked な dir を入れ子にした repo の中に入れ子の repo があっても、どちらも1度ずつ取る", async () => {
  const s = await session();
  mkdirSync(join(s.place.path, "mod"));
  commitWork(s.place.path, "mod/x.txt", "v1\n");
  const before = s.namedTip();
  git(join(s.place.path, "mod"), "init", "--quiet");
  nestedRepo(join(s.place.path, "mod", "inner"));

  s.release();

  expectNestedKept(s, before, ["mod/inner/a.txt", "mod/inner/untracked.txt", "mod/x.txt"]);
});

it.each([
  ["親の規則", (s: Session) => commitWork(s.place.path, ".gitignore", "*.log\n")],
  ["入れ子自身の規則", (s: Session) => commitWork(s.place.path, "mod/.gitignore", "*.log\n")],
])("head が追う file は、%sが当たっても入れ子の worktree の項目に入る", async (_, ignore) => {
  const s = await session();
  mkdirSync(join(s.place.path, "mod"));
  ignore(s);
  writeFileSync(join(s.place.path, "mod", "build.log"), "v1\n");
  git(s.place.path, "add", "-f", "mod/build.log");
  git(s.place.path, "commit", "--quiet", "-m", "track an ignored file");
  const before = s.namedTip();
  git(join(s.place.path, "mod"), "init", "--quiet");
  writeFileSync(join(s.place.path, "mod", "build.log"), "v2\n");
  writeFileSync(join(s.place.path, "mod", "fresh.log"), "untracked and ignored\n");

  s.release();

  expect(s.namedTip()).toBe(before);
  expect(s.nestedItem()).toContain("mod/build.log");
  expect(s.nestedItem()).not.toContain("mod/fresh.log");
  const nested = s.nestedSha()!;
  expect(git(s.ws.path, "show", `${nested}:mod/build.log`)).toBe("v2");
});

it("入れ子の repo の中に git が tree に持てない path があれば、黙って欠いた項目にせず、盤面が checkout を持つ", async () => {
  const s = await session();
  const before = s.namedTip();
  nestedRepo(join(s.place.path, "scaffold"));
  leaveUntreeablePath(join(s.place.path, "scaffold"));

  s.release();

  expect(s.namedTip()).toBe(before);
  expect(s.keptRefs()).toEqual([]);
  expect(existsSync(join(s.place.path, "scaffold", "git~1", "x"))).toBe(true);
  expect(heldEvents(s.db, s.task.id)).toEqual([expect.objectContaining({ cause: "untreeable" })]);
  expect(keptQuestions(s.db, s.task.id)[0]!.purpose).toContain("git cannot hold scaffold/git~1/x in a tree");
});

// #4693 / ADR 0494 決定1・3: checkout の中の linked worktree の段で外れた入れ子の repo も、同じ入れ子の worktree の項目に入る

/** checkout の中に linked worktree `wt`(ブランチ `side`)を作る。 */
function linkedWorktree(s: Session): string {
  const wt = join(s.place.path, "wt");
  git(s.place.path, "worktree", "add", "--quiet", "-b", "side", wt);
  return wt;
}

it("旧: linked worktree の中の untracked な入れ子の repo は取り置きのどこにも入らず消えた —— 入れ子の worktree の項目に wt/lib として入り、wt の WIP には入らない", async () => {
  const s = await session();
  const before = s.namedTip();
  const wt = linkedWorktree(s);
  nestedRepo(join(wt, "lib"));

  s.release();

  expectNestedKept(s, before, ["wt/lib/a.txt", "wt/lib/untracked.txt"]);
  expect(git(s.ws.path, "show", `${s.nestedSha()!}:wt/lib/a.txt`)).toBe("edited");
  expect(s.kept()[0]!.nested_repos).toEqual(["wt/lib"]);
  expect(s.keptQuestions()[0]!.purpose).toContain("the last state of the nested repository wt/lib, with no history");
  for (const [ref, sha] of s.keptRefs()) {
    if (ref !== s.nestedRef) expect(git(s.ws.path, "ls-tree", "-r", "--name-only", sha).split("\n")).not.toContainEqual(expect.stringMatching(/^lib\//));
  }
});

it("旧: linked worktree で tracked な dir を入れ子の repo にすると中が wt の WIP に blob で入った —— wt の WIP は wt の HEAD のままで、中は入れ子の worktree の項目に wt/lib として入る", async () => {
  const s = await session();
  const before = s.namedTip();
  const wt = linkedWorktree(s);
  mkdirSync(join(wt, "lib"));
  commitWork(wt, "lib/a.txt", "v1\n");
  git(join(wt, "lib"), "init", "--quiet");
  writeFileSync(join(wt, "lib", "a.txt"), "v2\n");
  writeFileSync(join(wt, "lib", "untracked.txt"), "untracked\n");
  writeFileSync(join(wt, "wip.txt"), "wip\n");

  s.release();

  expectNestedKept(s, before, ["wt/lib/a.txt", "wt/lib/untracked.txt"]);
  expect(git(s.ws.path, "show", `${s.nestedSha()!}:wt/lib/a.txt`)).toBe("v2");
  const wip = s.keptRefs().map(([, sha]) => sha).find((sha) => git(s.ws.path, "ls-tree", "--name-only", sha, "--", "wip.txt") === "wip.txt")!;
  expect(git(s.ws.path, "ls-tree", "-r", "--name-only", wip, "--", "lib")).toBe("lib/a.txt");
  expect(git(s.ws.path, "show", `${wip}:lib/a.txt`)).toBe("v1");
});

it("linked worktree の中の入れ子は wt の規則で取る —— wt の .gitignore が当たる file は入らず、checkout の根の .gitignore だけが当たる file と wt の HEAD が追う file は入る", async () => {
  const s = await session();
  const before = s.namedTip();
  const wt = linkedWorktree(s);
  commitWork(wt, ".gitignore", "wt-only.txt\n*.log\n");
  mkdirSync(join(wt, "lib"));
  writeFileSync(join(wt, "lib", "kept.log"), "v1\n");
  git(wt, "add", "-f", "lib/kept.log");
  git(wt, "commit", "--quiet", "-m", "track an ignored file");
  git(join(wt, "lib"), "init", "--quiet");
  writeFileSync(join(wt, "lib", "kept.log"), "v2\n");
  for (const file of ["fresh.log", "wt-only.txt", "root-only.txt"]) writeFileSync(join(wt, "lib", file), `${file}\n`);
  writeFileSync(join(s.place.path, ".gitignore"), "root-only.txt\n");

  s.release();

  expectNestedKept(s, before, ["wt/lib/kept.log", "wt/lib/root-only.txt"]);
  expect(git(s.ws.path, "show", `${s.nestedSha()!}:wt/lib/kept.log`)).toBe("v2");
});

it("本体の worktree の入れ子と wt の中の入れ子は1つの入れ子の worktree の項目に入り、その worktree_paths は両方の worktree を名指す —— ref を書いた後に止まった解放のやり直しでも同じ", async () => {
  const s = await session();
  const before = s.namedTip();
  const wt = linkedWorktree(s);
  nestedRepo(join(s.place.path, "scaffold"));
  nestedRepo(join(wt, "lib"));
  releaseStoppedBefore(s.db, "task_checkout_beyond_branch_kept", () => s.release());

  s.release();

  expectNestedKept(s, before, ["scaffold/a.txt", "scaffold/untracked.txt", "wt/lib/a.txt", "wt/lib/untracked.txt"]);
  expect(s.keptRefs().filter(([ref]) => ref === s.nestedRef)).toHaveLength(1);
  expect(s.kept()[0]!.nested_repos).toEqual(["scaffold", "wt/lib"]);
  expect(s.kept()[0]!.refs.find(({ ref }) => ref === s.nestedRef)!.worktree_paths).toEqual(["", "wt"]);
});

it("wt の中だけに入れ子があれば、入れ子の worktree の項目の worktree_paths は wt を名指す", async () => {
  const s = await session();
  nestedRepo(join(linkedWorktree(s), "lib"));

  s.release();

  expect(s.kept()[0]!.refs.find(({ ref }) => ref === s.nestedRef)!.worktree_paths).toEqual(["wt"]);
});

it("checkout の中の linked worktree そのもの(wt と、wt の中の linked worktree)は入れ子の repo に数えず、各自の WIP だけを取り置く", async () => {
  const s = await session();
  const wt = linkedWorktree(s);
  git(s.place.path, "worktree", "add", "--quiet", "-b", "inner-side", join(wt, "wt2"));
  writeFileSync(join(wt, "wip.txt"), "wt\n");
  writeFileSync(join(wt, "wt2", "wip.txt"), "wt2\n");

  s.release();

  expect(s.nestedSha()).toBeUndefined();
  expect(s.kept()[0]!.nested_repos).toBeUndefined();
  const wips = s.kept()[0]!.refs.filter(({ holds }) => holds?.endsWith("uncommitted changes"));
  expect(wips.map(({ worktree_paths }) => worktree_paths)).toEqual([["wt"], ["wt/wt2"]]);
  expect(s.keptQuestions()).toHaveLength(1);
});

it("tracked な file の path に置いた linked worktree も入れ子の repo に数えず、その WIP を取り置く", async () => {
  const s = await session();
  const readme = join(s.place.path, "README.md");
  rmSync(readme);
  git(s.place.path, "worktree", "add", "--quiet", "-b", "side", readme);
  writeFileSync(join(readme, "wip.txt"), "wt\n");

  s.release();

  expect(s.nestedSha()).toBeUndefined();
  expect(s.kept()[0]!.nested_repos).toBeUndefined();
  const wips = s.kept()[0]!.refs.filter(({ holds }) => holds?.endsWith("uncommitted changes"));
  expect(wips.map(({ worktree_paths }) => worktree_paths)).toEqual([["README.md"]]);
});

it("linked worktree の登録が残る path に作り直した入れ子の repo は、linked worktree とせず入れ子の worktree の項目に取り置く", async () => {
  const s = await session();
  const wt = linkedWorktree(s);
  rmSync(wt, { recursive: true });
  nestedRepo(wt);

  s.release();

  expect(s.kept()).toEqual([expect.objectContaining({ nested_repos: ["wt"] })]);
  expect(s.nestedItem()).toEqual(["wt/a.txt", "wt/untracked.txt"]);
});

it("base の gitlink に当たる populated な submodule は、本体の worktree でも linked worktree の中でも入れ子の repo に数えない", async () => {
  const source = await submoduleSource("nested-worktree-submodule-source");
  const s = await session((ws) => {
    addSubmodule(ws.path, source);
    git(ws.path, "commit", "--quiet", "-m", "add the library as a submodule");
  });
  const wt = linkedWorktree(s);
  for (const at of [s.place.path, wt]) {
    rmSync(join(at, "mod"), { recursive: true, force: true });
    git(at, "-c", "protocol.file.allow=always", "clone", "--quiet", source, "mod");
  }
  writeFileSync(join(wt, "wip.txt"), "wt\n");

  s.release();

  expect(s.nestedSha()).toBeUndefined();
  expect(s.kept()[0]!.nested_repos).toBeUndefined();
});

it("wt の中の dir が入れ子の repo に変わっても、wt の base の tree が持つ自分を隠す .gitignore は記録にあるので、隠れた宣言と名指さない(ADR 0511 決定2)", async () => {
  const s = await session((ws) => {
    mkdirSync(join(ws.path, "lib"));
    writeFileSync(join(ws.path, "lib", ".gitignore"), ".gitignore\n");
    git(ws.path, "add", "-f", "lib/.gitignore");
    git(ws.path, "commit", "--quiet", "-m", "a self-ignoring declaration");
  });
  const wt = join(s.place.path, "wt");
  git(s.place.path, "worktree", "add", "--quiet", "--detach", wt);
  git(join(wt, "lib"), "init", "--quiet");

  s.release();

  expect(s.nestedItem()).toEqual(["wt/lib/.gitignore"]);
  expect(latestEventOfTask(s.db, s.task.id, "task_checkout_released")?.payload.hidden_gitignores).toEqual({ paths: [] });
});

it("wt の中の linked worktree wt2 の中の入れ子は wt2 の規則で取り、その worktree_paths は wt/wt2 を名指す", async () => {
  const s = await session();
  const before = s.namedTip();
  const wt2 = join(linkedWorktree(s), "wt2");
  git(s.place.path, "worktree", "add", "--quiet", "-b", "inner-side", wt2);
  writeFileSync(join(wt2, ".gitignore"), "wt2-only.txt\n");
  nestedRepo(join(wt2, "lib"));
  writeFileSync(join(wt2, "lib", "wt2-only.txt"), "ignored by wt2\n");

  s.release();

  expectNestedKept(s, before, ["wt/wt2/lib/a.txt", "wt/wt2/lib/untracked.txt"]);
  expect(s.kept()[0]!.nested_repos).toEqual(["wt/wt2/lib"]);
  expect(s.kept()[0]!.refs.find(({ ref }) => ref === s.nestedRef)!.worktree_paths).toEqual(["wt/wt2"]);
});

it("HEAD に commit の無い linked worktree の中の入れ子は、追う file が無いので wt の規則がそのまま効く", async () => {
  const s = await session();
  const before = s.namedTip();
  const wt = join(s.place.path, "wt");
  git(s.place.path, "worktree", "add", "--quiet", "--orphan", "-b", "fresh", wt);
  writeFileSync(join(wt, ".gitignore"), "*.log\n");
  nestedRepo(join(wt, "lib"));
  writeFileSync(join(wt, "lib", "build.log"), "ignored by wt\n");

  s.release();

  expectNestedKept(s, before, ["wt/lib/a.txt", "wt/lib/untracked.txt"]);
  expect(s.kept()[0]!.refs.find(({ ref }) => ref === s.nestedRef)!.worktree_paths).toEqual(["wt"]);
});
