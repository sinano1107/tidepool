import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { deflateSync } from "node:zlib";
import { expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { keptWorktreeRef, latestEventOfTask, listEvents, listEventsForHumans } from "../src/events.js";
import { git as boardGit, CheckoutUnreadableError } from "../src/git.js";
import { createLanding } from "../src/landing.js";
import { removeTree } from "../src/remove-tree.js";
import { completeTask, finishTask, getTask, listChildren, pickupTask, registerTask, type Task, type TaskType } from "../src/tasks.js";
import {
  acceptWorkerTip,
  boardRefWriter,
  NamedPlaceFetchError,
  quarantineWorkspace,
  type RunPlace,
  releaseWorkspace,
  type WorkspaceConfig,
  workspaceNeedsHuman,
} from "../src/workspace.js";
import { FakeClock } from "./fakes.js";
import {
  breakCheckoutStaging,
  commitWork,
  completeAsEarlierVersion,
  completeAtGate,
  completedInterviewRoot,
  completionTreePaths,
  deliverMergeBacksNow,
  failRemovalOf,
  fixGitDates,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  makeWorkspace,
  newTreePointsAtDamagedNamedBlob,
  pickedInterviewRoot,
  placeUngatedTip,
  prepareAtPickup,
  quarantineQuestion,
  REPORT_ONLY_COMPLETION,
  readOnlyResidues,
  SETUP_REF_WRITE,
  STAGING_FAILURES,
  seedTaskBranch,
  shimGit,
  WORK_COMPLETION,
  withHistoryOnlyBlob,
  withLooseSub,
} from "./harness.js";
import { failureQuestionOf, heldEvents, keptEvents, keptQuestions, worktreeSetAsides } from "./kept-work-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0486 決定2: 削除の手は木の中の mode では止まらない —— 削除の失敗は手の差し替え(`failRemovalOf`)で起こす
vi.mock("../src/remove-tree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/remove-tree.js")>();
  return { ...actual, removeTree: vi.fn(actual.removeTree) };
});
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// ADR 0359 決定2・3: 門が記録した tip を完了の解放で運び、worker の checkout では報告後の書き込みを観測する。

const NOW = new Date("2026-09-10T00:00:00.000Z");
/** `seed` は pickup の前に名前の場所へ置く setup。 */
async function pickedUpSession(type: TaskType = "work", seed?: (ws: WorkspaceConfig) => void): Promise<{
  db: Db;
  task: Task;
  ws: WorkspaceConfig;
  place: RunPlace;
}> {
  const db = openDb(":memory:");
  const ws = await makeWorkspace("sandbox");
  seed?.(ws);
  const registered = registerTask(
    db,
    { type, title: "one", purpose: "why", completion_criteria: "done" },
    NOW,
    ...HUMAN_WEBUI,
  );
  const task = pickupTask(db, registered, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, task);
  return { db, task, ws, place };
}

/** worker の tip を書く口を完了で呼び、名前の場所のタスクブランチになった tip を返す。 */
const gateFetch = (db: Db, place: RunPlace, task: Task) => acceptWorkerTip(db, place, task.id, NOW, "completion_gate").tip;

/** 完了経路の後始末そのもの(`runTeardown` が組み立てる引数と同じ形)と、それが突く収束の書く先の pass —— work タスクの完了だけが帰り先へ
 *  運ばれ、名前の場所の Quarantine が開いていれば運ばれない(ADR 0492 決定4)。 */
function releaseAfterCompletion(db: Db, place: RunPlace, task: Task): void {
  releaseWorkspace(db, place, task, NOW, task.type === "work", undefined, undefined, true);
  if (task.type === "work" && place.namedPlace) deliverMergeBacksNow(db, place.namedPlace, NOW);
}

/** `pickedUpSession` の形の完了した Interview の root(`completedInterviewRoot`)。`ws` は面接室。 */
async function completedCarryingSession(name: string): Promise<{ db: Db; task: Task; ws: WorkspaceConfig; place: RunPlace }> {
  const db = openDb(":memory:");
  const { root, room, place } = await completedInterviewRoot(db, name, NOW);
  return { db, task: root, ws: room, place };
}

const treeIsDirty = (db: Db, place: RunPlace, task: Task) => completionTreePaths(db, place, task.id).length > 0;

/** `earlierVersion` は完了の記録が記録の tip を持たない旧版の完了(ADR 0478 決定6)。 */
async function completedChild(earlierVersion = false) {
  const db = openDb(":memory:");
  const ws = await makeWorkspace("completed-child");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  const parentBranch = `task/${parent.id}`;
  seedTaskBranch(db, ws, parent.id, "main");
  const registered = registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);
  const task = pickupTask(db, registered, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, task);
  commitWork(place.path, "child.txt", "child work\n");
  const tip = gateFetch(db, place, task);
  if (earlierVersion) completeAsEarlierVersion(db, task, NOW);
  else completeAtGate(db, task, tip, NOW);
  return { db, ws, task: getTask(db, task.id)!, place, tip, parentBranch };
}

const writeObservations = (db: Db, task: Task) =>
  listEvents(db, task.id).map(({ payload }) => payload).filter(({ kind }) => kind === "task_checkout_written_after_completion");

it("records an empty diagnostic when release finds no hidden declarations", async () => {
  const { db, task, place } = await pickedUpSession();
  try {
    releaseWorkspace(db, place, task, NOW);

    expect(latestEventOfTask(db, task.id, "task_checkout_released")?.payload.hidden_gitignores).toEqual({ paths: [] });
  } finally {
    db.close();
  }
});

it("names a hidden declaration on an ungated release that records visible declarations in WIP", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    for (const [dir, rule] of [["visible", "notes.txt\n"], ["hidden", "*\n"]] as const) {
      mkdirSync(join(place.path, dir));
      writeFileSync(join(place.path, dir, ".gitignore"), rule);
      writeFileSync(join(place.path, dir, "notes.txt"), "ignored work\n");
    }

    releaseWorkspace(db, place, task, NOW);

    expect(git(ws.path, "ls-tree", "-r", "--name-only", `task/${task.id}`)).toBe("README.md\nvisible/.gitignore");
    expect(listEventsForHumans(db, task.id).map(({ payload }) => payload).find(({ kind }) => kind === "task_checkout_released"))
      .toEqual({ kind: "task_checkout_released", path: "<task checkout>", hidden_gitignores: { paths: ["hidden/.gitignore"] } });
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it("names a hidden declaration when a read-only release records visible residue", async () => {
  const { db, task, ws, place } = await pickedUpSession("review");
  try {
    const branch = `task/${task.id}`;
    const tip = git(ws.path, "rev-parse", branch);
    mkdirSync(join(place.path, "hidden"));
    writeFileSync(join(place.path, "hidden", ".gitignore"), "*\n");
    writeFileSync(join(place.path, ".gitignore"), "visible/notes.txt\n");

    releaseWorkspace(db, place, task, NOW);

    expect(latestEventOfTask(db, task.id, "task_checkout_read_only_residue")?.payload).toMatchObject({ observation: "uncommitted", paths: [".gitignore"] });
    expect(latestEventOfTask(db, task.id, "task_checkout_released")?.payload.hidden_gitignores).toEqual({ paths: ["hidden/.gitignore"] });
    expect(git(ws.path, "rev-parse", branch)).toBe(tip);
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it("完了報告後の commit は観測し、merge back は完了の門が記録した tip を運ぶ(ADR 0359 決定2・3)", async () => {
  const { db, task, ws, place, tip, parentBranch } = await completedChild();
  try {
    commitWork(place.path, "after-done.txt", "late commit\n");
    const workerTip = git(place.path, "rev-parse", "HEAD");

    releaseAfterCompletion(db, place, task);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expect(git(ws.path, "show", `${parentBranch}:child.txt`)).toBe("child work");
    expect(git(ws.path, "ls-tree", "--name-only", parentBranch, "--", "after-done.txt")).toBe("");
    expect(writeObservations(db, task)).toEqual([
      { kind: "task_checkout_written_after_completion", path: place.path, observation: "committed", worker_tip: workerTip },
    ]);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(listChildren(db, task.id)).toEqual([]);
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it("完了報告後に detach して積んだ commit は committed でなく HEAD の項目を持つ beyond_branch で観測し、運ばず取り置かない(ADR 0481 決定7)", async () => {
  const { db, task, ws, place, tip } = await completedChild();
  try {
    // タスクブランチも進める —— 進んだ tip だけなら committed だが、ブランチ外の作業が先に判じられる
    commitWork(place.path, "after-done.txt", "late commit\n");
    git(place.path, "switch", "--detach");
    commitWork(place.path, "detached.txt", "detached commit\n");
    const head = git(place.path, "rev-parse", "HEAD");

    releaseAfterCompletion(db, place, task);

    expect(writeObservations(db, task)).toEqual([
      { kind: "task_checkout_written_after_completion", path: place.path, observation: "beyond_branch", items: [{ kind: "head", sha: head }] },
    ]);
    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expect(git(ws.path, "for-each-ref", "--format=%(refname)", "refs/board/kept")).toBe("");
    expect(listChildren(db, task.id)).toEqual([]);
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it("完了報告後に worker の .git が無くなっても記録の tip を運び、checkout を削除する(ADR 0359 決定2・3)", async () => {
  const { db, task, ws, place, parentBranch } = await completedChild();
  try {
    rmSync(join(place.path, ".git"), { recursive: true });

    releaseAfterCompletion(db, place, task);

    expect(git(ws.path, "show", `${parentBranch}:child.txt`)).toBe("child work");
    const observation = { kind: "task_checkout_written_after_completion", path: place.path, observation: "unreadable", reason: expect.stringContaining("has no git repository") };
    expect(writeObservations(db, task)).toEqual([observation]);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(listChildren(db, task.id)).toEqual([]);
    expect(existsSync(place.path)).toBe(false);

    const events = listEvents(db, task.id);
    releaseAfterCompletion(db, place, task);
    expect(listEvents(db, task.id)).toEqual(events);
  } finally {
    db.close();
  }
});

it.each([["ブランチに無い作業は取り置く", true], ["ブランチに着いた作業だけなら何も取り置かない", false]] as const)("完了の記録が記録の tip を持たない旧版の完了の解放は、task/<id> を書かずに checkout を消し、%s —— workspace の Quarantine にしない(ADR 0485 決定1 / ADR 0478 決定6)", async (_, later) => {
  const { db, task, ws, place } = await completedChild(true);
  try {
    const branch = `task/${task.id}`;
    const before = git(ws.path, "rev-parse", branch);
    if (later) {
      commitWork(place.path, "later.txt", "later\n");
      writeFileSync(join(place.path, "wip.txt"), "in progress\n");
    }

    releaseAfterCompletion(db, place, task);

    expect(git(ws.path, "rev-parse", branch)).toBe(before);
    expect(writeObservations(db, task)).toEqual([]);
    expect(quarantineQuestion(db, "workspace", ws.name)).toBeUndefined();
    expect(existsSync(place.path)).toBe(false);
    const refs = keptEvents(db, task.id).flatMap((kept) => kept.refs);
    expect(refs.map(({ holds }) => holds)).toEqual(later ? ["HEAD", "the worktree's uncommitted changes"] : []);
    if (later) expect(git(ws.path, "show", `${refs[1]!.ref}:wip.txt`)).toBe("in progress");
    const questions = listChildren(db, task.id);
    expect(questions).toHaveLength(later ? 1 : 0);
    if (later) expect(questions[0]!.purpose).toContain("earlier board version");
  } finally {
    db.close();
  }
});

it.each([
  ["記録の tip の子孫なら運ぶ", true],
  ["記録の tip を持たなければ止まる", false],
] as const)("解放は基準の行でなく完了の記録の記録の tip で判じる —— 盤面が task/<id> を書いて基準の行が記録の tip と違っても、%s(ADR 0478 決定6)", async (_, descendant) => {
  const { db, task, ws, place, tip, parentBranch } = await completedChild();
  try {
    const ref = `refs/heads/task/${task.id}`;
    const base = descendant ? tip : git(ws.path, "rev-parse", "main");
    const moved = git(ws.path, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "the board moved the task branch");
    boardRefWriter(db, ws, SETUP_REF_WRITE)(ref, moved, () => git(ws.path, "update-ref", ref, moved, tip));

    releaseAfterCompletion(db, place, task);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(!descendant);
    if (descendant) expect(git(ws.path, "rev-parse", parentBranch)).toBe(moved);
    else expect(existsSync(place.path)).toBe(true);
  } finally {
    db.close();
  }
});

// ADR 0359 決定2・4 / ADR 0492 決定4: 帰り先へ運ぶ収束の書く先の pass は、基準と比べた値を運ぶ —— 比べた後に動いた ref は運ばない
it("基準比較の直後に人間がタスクブランチを動かしても、収束は確認済みの tip 以外を帰り先へ運ばず workspace の Quarantine で止まる(ADR 0359 決定2・4)", async () => {
  const { db, task, ws, place, tip, parentBranch } = await completedChild();
  try {
    releaseWorkspace(db, place, task, NOW, true, undefined, undefined, true);
    git(ws.path, "switch", "--detach", tip);
    commitWork(ws.path, "human.txt", "human work\n");
    const humanTip = git(ws.path, "rev-parse", "HEAD");
    git(ws.path, "switch", "main");
    const parentBefore = git(ws.path, "rev-parse", parentBranch);

    // 基準比較の後、merge back の帰り先を読む Git の呼び出しに人間の書き込みを挟む。
    const bin = await tempDir("tidepool-completion-ref-move-");
    const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
    writeFileSync(join(bin, "move-ref"), `${realGit}\nrefs/heads/task/${task.id}\n${humanTip}\nrefs/heads/${parentBranch}\n`);
    writeFileSync(join(bin, "git"), [
      "#!/bin/sh",
      '{ IFS= read -r git; IFS= read -r ref; IFS= read -r tip; IFS= read -r target; } < "${0%/*}/move-ref"',
      'if [ "$1" = rev-parse ] && [ "$2" = "$target" ]; then',
      '  "$git" update-ref "$ref" "$tip" || exit',
      "fi",
      'exec "$git" "$@"',
      "",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);

    await createLanding({ defaultAgentName: "tako", db, clock: new FakeClock(), workspace: ws, github: null, workspacesDir: await tempDir("tidepool-workbenches-") }).converge();
    vi.unstubAllEnvs();

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(humanTip);
    expect(git(ws.path, "rev-parse", parentBranch)).toBe(parentBefore);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    db.close();
  }
});

it("完了の門は worker の index や info/exclude で隠した変更を読み、.gitignore は尊重する(ADR 0356 決定3)", async () => {
  const { db, task, place } = await pickedUpSession();
  try {
    commitWork(place.path, ".gitignore", "ignored.txt\n");
    writeFileSync(join(place.path, "ignored.txt"), "generated\n");
    expect(completionTreePaths(db, place, task.id)).toEqual([]);

    git(place.path, "update-index", "--assume-unchanged", "--", "README.md");
    writeFileSync(join(place.path, "README.md"), "hidden tracked change\n");
    expect(git(place.path, "status", "--porcelain")).toBe("");
    expect(completionTreePaths(db, place, task.id)).toEqual(["README.md"]);

    mkdirSync(join(place.path, ".git", "info"), { recursive: true });
    writeFileSync(join(place.path, ".git/info/exclude"), "hidden.txt\n");
    writeFileSync(join(place.path, "hidden.txt"), "hidden untracked change\n");
    expect(git(place.path, "status", "--porcelain")).toBe("");
    expect(completionTreePaths(db, place, task.id)).toEqual(["README.md", "hidden.txt"]);
  } finally {
    db.close();
  }
});

it("worker が設定した fsmonitor は完了の門・退避・次の pickup で実行しない(ADR 0356 決定3)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const script = join(place.path, ".git", "fsmonitor-probe");
    const marker = join(place.path, ".git", "fsmonitor-ran");
    writeFileSync(script, '#!/bin/sh\ntouch "$(dirname "$0")/fsmonitor-ran"\nexit 1\n', { mode: 0o755 });
    git(place.path, "config", "core.fsmonitor", script);
    git(place.path, "status", "--porcelain");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    expect(treeIsDirty(db, place, task)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    writeFileSync(join(place.path, "work.txt"), "work in progress\n");
    releaseWorkspace(db, place, task, NOW);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(git(ws.path, "show", `task/${task.id}:work.txt`)).toBe("work in progress");

    const next = registerTask(db, { type: "work", title: "next", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
    await prepareAtPickup(db, ws, next);
    expect(existsSync(marker)).toBe(false);
  } finally {
    db.close();
  }
});

// 旧: 完了の門は作業ツリーを HEAD に戻した後も worker の index の staged な変更を読んだ(ADR 0084 決定1)。盤面は worker の index を
// 読まず、退避と同じ作業ツリーだけを読む —— staged だけの内容は WIP にも門にも現れない
it("完了の門は worker の index を読まず、作業ツリーを tip に戻した staged だけの変更を名指さない —— 退避が積むものと同じを読む(ADR 0356 決定3)", async () => {
  const { db, task, place } = await pickedUpSession();
  try {
    const path = join(place.path, "README.md");
    const original = git(place.path, "show", "HEAD:README.md");
    writeFileSync(path, "a staged edit\n");
    git(place.path, "add", "README.md");
    writeFileSync(path, `${original}\n`);

    expect(completionTreePaths(db, place, task.id)).toEqual([]);
  } finally {
    db.close();
  }
});

// 旧: 門は populated な submodule の中の未 commit の内容も読んだ。盤面は worker の入れ子の repo で git を撃たず(ADR 0356 決定3)、submodule は gitlink だけで読む
it("the gate reads a submodule by its gitlink only, without running Git in the worker's nested repo or its filters (ADR 0356 決定3)", async () => {
  const source = await makeWorkspace("nested-module-source");
  commitWork(source.path, ".gitattributes", "README.md filter=probe\n");
  // 門は task が足した gitlink を拒む(ADR 0365 決定2)—— submodule は base に在る
  const { db, task, place } = await pickedUpSession("work", (ws) => {
    git(ws.path, "-c", "protocol.file.allow=always", "submodule", "add", source.path, "module with space");
    git(ws.path, "commit", "-m", "add a submodule");
  });
  try {
    const submodule = join(place.path, "module with space");
    rmSync(submodule, { recursive: true, force: true });
    git(place.path, "-c", "protocol.file.allow=always", "clone", "--quiet", source.path, submodule);
    const marker = join(place.path, ".git", "submodule-filter-ran");
    const script = join(place.path, ".git", "submodule-filter");
    writeFileSync(script, '#!/bin/sh\ntouch "$(dirname "$0")/submodule-filter-ran"\ncat\n', { mode: 0o755 });
    git(submodule, "config", "filter.probe.clean", `"${script}"`);
    const readme = join(submodule, "README.md");
    const modified = readFileSync(readme);
    modified[0] = 0x78;
    writeFileSync(readme, modified);
    utimesSync(readme, new Date(0), new Date(0));
    git(submodule, "status", "--porcelain");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    expect(completionTreePaths(db, place, task.id)).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    git(submodule, "config", "--unset", "filter.probe.clean");
    git(submodule, "add", "README.md");
    git(submodule, "commit", "-m", "advance the submodule tip");
    expect(git(submodule, "status", "--porcelain")).toBe("");
    // ADR 0365 決定3: 進めた tip の値は worktree から読まない —— gitlink は記録の値のまま
    expect(completionTreePaths(db, place, task.id)).toEqual([]);
  } finally {
    db.close();
  }
});

// 完了の門はこの dir を入れ子の repo として拒む(ADR 0494 決定1、tests/nested-repo-completion-gate.test.ts)ので、同じ view を読む完了の後の観測で見る
it("無関係の repo を指す gitfile を持つ untracked の dir を、完了の後の観測は未 commit の変更に数えない(ADR 0365 決定3)", async () => {
  const { db, task, place } = await completedChild();
  try {
    const other = await makeWorkspace("gate-nested-gitfile-source");
    mkdirSync(join(place.path, "mod"));
    writeFileSync(join(place.path, "mod", ".git"), `gitdir: ${join(other.path, ".git")}\n`);

    releaseAfterCompletion(db, place, task);

    expect(writeObservations(db, task)).toEqual([]);
  } finally {
    db.close();
  }
});

// 旧: commit の無い入れ子の repo では退避の add -A が落ち、未決着なら task の失敗、完了済み review なら名前の場所の quarantine だった。その後
// (ADR 0365 決定3)は解放を落とさず記録にも入れず、WIP だけを task/<id> へ運んだ —— ADR 0494 決定3 の取り置きは tests/release-nested-worktree.test.ts

// 旧: unborn nested repo(tracked な file の path に置いた commit の無い入れ子の repo)も解放の失敗だった —— ADR 0494 決定3 で入れ子の worktree の項目になる
it.each(STAGING_FAILURES)("未決着の解放で $shape があれば task の失敗として symlink を含む worktree を取り置き、checkout を消す(ADR 0367 決定1・2 / ADR 0509 決定3)", async (failure) => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    breakCheckoutStaging(place.path, failure);

    releaseWorkspace(db, place, task, NOW);

    expect(latestEventOfTask(db, task.id, "task_checkout_held")).toBeUndefined();
    const kept = worktreeSetAsides(db, task.id);
    expect(kept).toEqual([expect.objectContaining({ excluded: [] })]);
    const ref = keptWorktreeRef(task.id, kept[0]!.pickup);
    expect(git(ws.path, "ls-tree", ref, "--", ".claude")).toMatch(/^120000 blob /);
    expect(git(ws.path, "show", `${ref}:.claude`)).toBe(failure.symlink);
    expect(failureQuestionOf(db, task.id)!.purpose).toContain(failure.reason);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it.each(STAGING_FAILURES)("完了した Interview root の解放で $shape があれば、観測でなく worktree を取り置いて checkout を消す(ADR 0485 決定1 —— ADR 0367 決定3 から変わる)", async (failure) => {
  const db = openDb(":memory:");
  try {
    const { root, room, place } = await pickedInterviewRoot(db, "release-staging-failure", NOW);
    const completed = finishTask(db, root, { completion_report: WORK_COMPLETION.completion_report, tree_context: null }, "worker", NOW, "worker");
    breakCheckoutStaging(place.path, failure);

    releaseAfterCompletion(db, place, completed);

    expect(writeObservations(db, root)).toEqual([]);
    expect(latestEventOfTask(db, root.id, "task_checkout_held")).toBeUndefined();
    const kept = worktreeSetAsides(db, root.id);
    expect(kept).toEqual([expect.objectContaining({ excluded: [] })]);
    const ref = keptWorktreeRef(root.id, kept[0]!.pickup);
    expect(git(room.path, "ls-tree", ref, "--", ".claude")).toMatch(/^120000 blob /);
    expect(git(room.path, "show", `${ref}:.claude`)).toBe(failure.symlink);
    expect(workspaceNeedsHuman(db, room.name)).toBe(false);
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it("門の無い完了の解放で .git が無ければ、worktree を取り置いて question を1つ立て、Quarantine にせず checkout を消す(ADR 0485 決定1)", async () => {
  const { db, task, ws, place } = await completedCarryingSession("release-gateless-no-git");
  try {
    writeFileSync(join(place.path, "wip.txt"), "in progress\n");
    rmSync(join(place.path, ".git"), { recursive: true });

    releaseAfterCompletion(db, place, task);

    const [kept] = worktreeSetAsides(db, task.id);
    expect(kept).toBeDefined();
    expect(git(ws.path, "show", `${kept!.refs[0]!.ref}:wip.txt`)).toBe("in progress");
    expect(keptQuestions(db, task.id)).toHaveLength(1);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it("holds an unreadable checkout when a symlink would replace the recorded parent's hidden settings", async () => {
  const { db, task, ws, place } = await pickedUpSession("work", (named) => {
    mkdirSync(join(named.path, ".claude"));
    commitWork(named.path, ".claude/settings.json", '{"permissions":{}}\n');
  });
  try {
    rmSync(join(place.path, ".claude"), { recursive: true });
    symlinkSync(".claude", join(place.path, ".claude"));
    rmSync(join(place.path, ".git"), { recursive: true });

    releaseWorkspace(db, place, task, NOW);

    expect(worktreeSetAsides(db, task.id)).toEqual([]);
    expect(latestEventOfTask(db, task.id, "task_checkout_held")?.payload).toMatchObject({ stage: "worktree", cause: "untreeable" });
    expect(readFileSync(join(ws.path, ".claude", "settings.json"), "utf8")).toBe('{"permissions":{}}\n');
    expect(existsSync(place.path)).toBe(true);
  } finally {
    db.close();
  }
});

it("退避の基準に使う名前の場所の tip が読めなければ checkout を残して quarantine する(ADR 0367 決定1)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const workerTip = git(place.path, "rev-parse", "HEAD");
    commitWork(place.path, "recorded.txt", "already recorded\n");
    const recorded = gateFetch(db, place, task);
    git(place.path, "reset", "--hard", workerTip);
    const tree = git(ws.path, "rev-parse", `${recorded}^{tree}`);
    rmSync(join(ws.path, ".git", "objects", tree.slice(0, 2), tree.slice(2)));

    releaseWorkspace(db, place, task, NOW);

    expect(quarantineQuestion(db, "workspace", ws.name)?.purpose).toContain(recorded);
    expect(listEvents(db, task.id).filter(({ kind }) => kind === "task_checkout_release_failed")).toEqual([]);
    expect(existsSync(place.path)).toBe(true);
  } finally {
    db.close();
  }
});

it("完了した Interview root の退避の基準にある nested tree が読めなければ面接室を quarantine して WIP を残す(ADR 0367 決定1)", async () => {
  const db = openDb(":memory:");
  try {
    const { root, room, place } = await pickedInterviewRoot(db, "release-corrupt-room-base", NOW);
    const workerTip = git(place.path, "rev-parse", "HEAD");
    mkdirSync(join(place.path, "nested"));
    commitWork(place.path, "nested/recorded.txt", "already recorded\n");
    const recorded = placeUngatedTip(db, place, root.id);
    git(place.path, "reset", "--hard", workerTip);
    const completed = finishTask(db, root, { completion_report: WORK_COMPLETION.completion_report, tree_context: null }, "worker", NOW, "worker");
    writeFileSync(join(place.path, "wip.txt"), "only worker copy\n");
    const tree = git(room.path, "rev-parse", `${recorded}:nested`);
    rmSync(join(room.path, ".git", "objects", tree.slice(0, 2), tree.slice(2)));

    releaseAfterCompletion(db, place, completed);

    expect(quarantineQuestion(db, "workspace", room.name)?.purpose).toContain(tree);
    expect(writeObservations(db, root)).toEqual([]);
    expect(readFileSync(join(place.path, "wip.txt"), "utf8")).toBe("only worker copy\n");
  } finally {
    db.close();
  }
});

it("gitlink の祖先を symlink に置き換えた完了済み Interview root の解放は、名前の場所を quarantine せず symlink を記録する(ADR 0365 決定3)", async () => {
  const { db, task, ws, place } = await completedCarryingSession("release-nested-ancestor");
  try {
    const source = await makeWorkspace("release-nested-ancestor-source");
    git(place.path, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source.path, "a/mod");
    git(place.path, "commit", "-m", "add the library as a nested submodule");
    rmSync(join(place.path, "a"), { recursive: true, force: true });
    const elsewhere = await tempDir("tidepool-release-nested-ancestor-");
    mkdirSync(join(elsewhere, "mod"));
    symlinkSync(elsewhere, join(place.path, "a"));

    releaseWorkspace(db, place, getTask(db, task.id)!, NOW, false, undefined, undefined, true);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(git(ws.path, "ls-tree", `task/${task.id}`, "--", "a")).toMatch(/^120000 /);
  } finally {
    db.close();
  }
});

// 旧: 完了の merge back は ignored の生成物と入れ子 repo を消してから帰った(ADR 0352 決定1・2)
it("完了の merge back は ignored の生成物と入れ子 repo を名前の場所へ運ばず、それらは task の checkout ごと消え、次のタスクは新しい checkout で clean に始まる(ADR 0356 決定2)", async () => {
  const db = openDb(":memory:");
  const ws = await makeWorkspace("ignored-completion");
  commitWork(ws.path, ".gitignore", "node_modules/\n");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  seedTaskBranch(db, ws, parent.id, "main");
  const registered = registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);
  const task = pickupTask(db, registered, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, task);
  commitWork(place.path, ".gitignore", "node_modules/\nbuild/\n");
  mkdirSync(join(place.path, "build", "nested"), { recursive: true });
  git(join(place.path, "build", "nested"), "init", "-q");
  writeFileSync(join(place.path, "build", "nested", "out.txt"), "generated\n");
  mkdirSync(join(place.path, "node_modules"));
  writeFileSync(join(place.path, "node_modules", "cache"), "shared ignore rule\n");
  expect(treeIsDirty(db, place, task)).toBe(false);
  completeAtGate(db, task, git(ws.path, "rev-parse", `task/${task.id}`), NOW);

  releaseAfterCompletion(db, place, getTask(db, task.id)!);

  expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  expect(existsSync(place.path)).toBe(false);
  expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(git(ws.path, "status", "--porcelain", "--ignored")).toBe("");
  expect(git(ws.path, "show", `task/${parent.id}:.gitignore`)).toContain("build/");

  const next = registerTask(db, { type: "work", title: "next", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  const pickedUpNext = pickupTask(db, next, "deckhand", NOW)!;
  const nextPlace = await prepareAtPickup(db, ws, pickedUpNext);

  expect(git(nextPlace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`task/${next.id}`);
  expect(treeIsDirty(db, nextPlace, pickedUpNext)).toBe(false);
});

// 旧: pickup のタスクブランチへの checkout は、離れる main だけが無視する生成物を名前の場所から消した(ADR 0352 決定1)
it("pickup は名前の場所の ignored の生成物を消さず、task の checkout にも運ばない(ADR 0356 決定1・7)", async () => {
  const db = openDb(":memory:");
  const ws = await makeWorkspace("ignored-pickup");
  commitWork(ws.path, ".gitignore", "build/\n");
  mkdirSync(join(ws.path, "build"));
  writeFileSync(join(ws.path, "build", "out.txt"), "generated at rest\n");
  const task = registerTask(db, { type: "work", title: "resume", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);

  const place = await prepareAtPickup(db, ws, task);

  expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(readFileSync(join(ws.path, "build", "out.txt"), "utf8")).toBe("generated at rest\n");
  expect(existsSync(join(place.path, "build"))).toBe(false);
  expect(treeIsDirty(db, place, task)).toBe(false);
});

it("完了報告後の未コミットの書き込みは退避せず、記録の tip を merge back する(ADR 0359 決定3)", async () => {
  const { db, task, ws, place, tip, parentBranch } = await completedChild();
  try {
    writeFileSync(join(place.path, "after-the-report.txt"), "written after completion\n");

    releaseAfterCompletion(db, place, task);

    expect(writeObservations(db, task)).toEqual([
      { kind: "task_checkout_written_after_completion", path: place.path, observation: "uncommitted", paths: ["after-the-report.txt"] },
    ]);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(listChildren(db, task.id)).toEqual([]);
    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expect(git(ws.path, "show", `${parentBranch}:child.txt`)).toBe("child work");
    expect(git(ws.path, "ls-tree", "--name-only", parentBranch, "--", "after-the-report.txt")).toBe("");
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it("完了と解放の間に別の理由で workspace が Quarantine になっても、観測を記録し、帰り先へは運ばない —— 運ぶのは受理の検査(ADR 0350 決定1 / ADR 0359 決定3 / ADR 0492 決定4)", async () => {
  const { db, task, ws, place, tip, parentBranch } = await completedChild();
  try {
    writeFileSync(join(place.path, "late.txt"), "written after completion\n");
    quarantineWorkspace(db, ws.name, new Error("unrelated workspace failure"), NOW);
    const question = quarantineQuestion(db, "workspace", ws.name)!;

    releaseAfterCompletion(db, place, task);

    expect(quarantineQuestion(db, "workspace", ws.name)).toMatchObject({ id: question.id, purpose: question.purpose });
    expect(listEvents(db, question.id).map((e) => e.kind)).not.toContain("quarantine_refired");
    expect(writeObservations(db, task)).toEqual([
      { kind: "task_checkout_written_after_completion", path: place.path, observation: "uncommitted", paths: ["late.txt"] },
    ]);
    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expect(git(ws.path, "ls-tree", "--name-only", parentBranch, "--", "child.txt")).toBe("");
    expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it("汚れが shadow 残骸の3条件だけを満たすなら、task の checkout ごと通常どおり完了する(ADR 0069 / ADR 0356 決定3)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  commitWork(place.path, "deliverable.txt", "the real work\n");
  completeAtGate(db, task, gateFetch(db, place, task), NOW);
  // ADR 0069 の3条件(既知パス・untracked・0バイト)—— サンドボックスの影であって
  // セッションの遺物ではない
  mkdirSync(join(place.path, ".claude"), { recursive: true });
  writeFileSync(join(place.path, ".claude", "agents"), "");

  releaseAfterCompletion(db, place, task);

  expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  expect(git(ws.path, "status", "--porcelain")).toBe("");
  expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(existsSync(place.path)).toBe(false);
});

// 受け取りより前の損傷は記録の手の入れ直し(ADR 0411 決定4)が直すので、tip の受け取りと view の読みの間に壊して測る
it("門の view は tip の写しを読み、受け取った後に壊れた名前の場所の tree を読まない(ADR 0412 決定1・4)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    mkdirSync(join(place.path, "nested"));
    commitWork(place.path, "nested/deliverable.txt", "the real work\n");

    const tree = git(place.path, "rev-parse", "HEAD^{tree}");
    // 口が最後に掛ける判定(入れ子の repo の列挙)の git で壊す —— 名前の場所の記録を読む判定は済み、未 commit の view はまだ始まっていない
    const bin = await tempDir("tidepool-view-damage-");
    const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
    writeFileSync(join(bin, "git"), [
      "#!/bin/sh",
      `case " $* " in *" ls-files --others "*) rm -f '${looseObject(ws.path, tree)}';; esac`,
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);

    expect(completionTreePaths(db, place, task.id)).toEqual([]);

    vi.unstubAllEnvs();
    expect(() => git(ws.path, "cat-file", "-e", tree)).toThrow();
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    db.close();
  }
});

it("未決着の解放は tip の写しを片付けられなければ task/<id> を書かない", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  onTestFinished(() => { db.close(); });
  const ref = `refs/heads/task/${task.id}`;
  const before = git(ws.path, "rev-parse", ref);
  const writes = listEvents(db, task.id).filter(({ kind }) => kind === "ref_written");
  commitWork(place.path, "work.txt", "work\n");
  const removal = vi.mocked(removeTree);
  const original = removal.getMockImplementation()!;
  removal.mockImplementation((path, options) => {
    original(path, options);
    if (basename(path).startsWith("tidepool-untrusted-tip-")) throw new Error("could not remove the verified tip copy");
  });
  onTestFinished(() => { removal.mockImplementation(original); });

  // 盤面の一時 dir を消せない型の無い失敗は、名前の場所を止めない(ADR 0433 決定2)
  expect(() => releaseWorkspace(db, place, task, NOW)).toThrow("could not remove the verified tip copy");

  expect(quarantineQuestion(db, "workspace", ws.name)).toBeUndefined();
  expect(git(ws.path, "rev-parse", ref)).toBe(before);
  expect(listEvents(db, task.id).filter(({ kind }) => kind === "ref_written")).toEqual(writes);
  expect(existsSync(place.path)).toBe(true);
});

it("完了以外の解放では、着地後の書き込みが従来どおり WIP としてタスクブランチに退避され、再開の checkout はその WIP に立つ(ADR 0356 決定2)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  commitWork(place.path, ".gitignore", "build/\nnode_modules/\n");
  for (const dir of ["build", "node_modules"]) {
    mkdirSync(join(place.path, dir));
    writeFileSync(join(place.path, dir, "cache"), "generated\n");
  }
  writeFileSync(join(place.path, "half-done.txt"), "work in flight\n");
  writeFileSync(join(place.path, "README.md"), "edited tracked file\n");

  // escalate / decompose は完了経路ではない —— 退避が生まれる従来の解放
  releaseWorkspace(db, place, task, NOW);

  expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  expect(git(ws.path, "log", "--oneline", `task/${task.id}`)).toContain("WIP");
  expect(git(ws.path, "show", `task/${task.id}:half-done.txt`)).toBe("work in flight");
  expect(git(ws.path, "show", `task/${task.id}:README.md`)).toBe("edited tracked file");
  expect(git(ws.path, "ls-tree", "--name-only", `task/${task.id}`).split("\n")).toEqual([".gitignore", "README.md", "half-done.txt"]);
  const wip = git(ws.path, "rev-parse", `task/${task.id}`);

  const resumed = await prepareAtPickup(db, ws, task);

  expect(git(resumed.path, "rev-parse", "HEAD")).toBe(wip);
  expect(treeIsDirty(db, resumed, task)).toBe(false);
  expect(existsSync(join(resumed.path, "build"))).toBe(false);
  expect(existsSync(join(resumed.path, "node_modules"))).toBe(false);
});

// #3129: worker が mode 000 のディレクトリを残しても、解放の削除は所有者の権限を足して消し切る
it("門を通った完了の task の checkout に mode 000 のディレクトリがあっても、解放は投げずに checkout を消す(ADR 0486 決定2)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  commitWork(place.path, ".gitignore", "build/\n");
  completeAtGate(db, task, gateFetch(db, place, task), NOW);
  const build = join(place.path, "build");
  mkdirSync(build);
  writeFileSync(join(build, "out.txt"), "generated\n");
  chmodSync(build, 0o000);
  onTestFinished(() => {
    if (existsSync(build)) chmodSync(build, 0o755);
  });

  releaseAfterCompletion(db, place, task);

  expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  expect(existsSync(place.path)).toBe(false);
});

// 旧: ignored の生成物を削除できなければ checkout を動かさず workspace Quarantine に落ちた(ADR 0352 / ADR 0069 決定4)
it("task の checkout を削除できなければ解放は quarantine に包まず投げ、後始末の再実行が消す(ADR 0356 決定2)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  commitWork(place.path, ".gitignore", "build/\n");
  completeAtGate(db, task, gateFetch(db, place, task), NOW);
  const build = join(place.path, "build");
  mkdirSync(build);
  writeFileSync(join(build, "out.txt"), "generated\n");
  failRemovalOf(place.path);

  expect(() => releaseAfterCompletion(db, place, task)).toThrow();

  expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(existsSync(join(build, "out.txt"))).toBe(true);

  releaseAfterCompletion(db, place, task);

  expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  expect(existsSync(place.path)).toBe(false);
});

it.each(["repository", "task branch"])("review の完了後に %s が無ければ read-only の残り物として記録して checkout を削除する(ADR 0359 決定5 / ADR 0463 決定2)", async (missing) => {
  const { db, task, ws, place } = await pickedUpSession("review");
  try {
    completeTask(db, task, REPORT_ONLY_COMPLETION, "worker", NOW, "worker");
    const branch = `task/${task.id}`;
    const tip = git(ws.path, "rev-parse", branch);
    writeFileSync(join(place.path, "reviewer-leavings.txt"), "notes\n");
    if (missing === "repository") {
      rmSync(join(place.path, ".git"), { recursive: true });
    } else {
      git(place.path, "switch", "-c", "elsewhere");
      git(place.path, "branch", "-D", branch);
    }

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(readOnlyResidues(db, task.id)).toEqual([
      { kind: "task_checkout_read_only_residue", path: place.path, observation: "unreadable", reason: expect.stringContaining(`has no ${missing === "repository" ? "git repository" : "branch"}`) },
    ]);
    expect(git(ws.path, "rev-parse", branch)).toBe(tip);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(listChildren(db, task.id)).toEqual([]);
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it("Interview root の完了で名前の場所への転送が落ちれば、名前の場所を quarantine して checkout を残す", async () => {
  const { db, task, ws, place } = await completedCarryingSession("release-completed-transfer");
  try {
    commitWork(place.path, "reviewer-leavings.txt", "only worker copy\n");
    git(ws.path, "config", "fetch.unpackLimit", "1");
    const packDir = join(ws.path, ".git", "objects", "pack");
    rmSync(packDir, { recursive: true });
    writeFileSync(packDir, "");

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(true);
    expect(writeObservations(db, task)).toEqual([]);
    expect(listEvents(db, task.id).some(({ kind }) => kind === "task_checkout_released")).toBe(false);
    expect(readFileSync(join(place.path, "reviewer-leavings.txt"), "utf8")).toBe("only worker copy\n");
  } finally {
    db.close();
  }
});

it("Interview root の完了で盤面のホストが写しも取り置きも作れなければ、名前の場所を quarantine せず盤面が checkout を持つ(ADR 0485 決定1・2)", async () => {
  const { db, task, ws, place } = await completedCarryingSession("release-completed-host");
  try {
    writeFileSync(join(place.path, "reviewer-leavings.txt"), "only worker copy\n");
    vi.stubEnv("TMPDIR", join(ws.path, "missing-temp-directory"));

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(heldEvents(db, task.id)).toEqual([expect.objectContaining({ cause: "host" })]);
    expect(keptQuestions(db, task.id)).toHaveLength(1);
    expect(readFileSync(join(place.path, "reviewer-leavings.txt"), "utf8")).toBe("only worker copy\n");
  } finally {
    vi.unstubAllEnvs();
    db.close();
  }
});

const looseObject = (repo: string, sha: string) => join(repo, ".git", "objects", sha.slice(0, 2), sha.slice(2));

/** 名前の場所の objects の下の、入れ直しが移した壊れた loose の path。 */
const damagedLoose = (ws: WorkspaceConfig): string[] => {
  const objects = join(ws.path, ".git", "objects");
  return readdirSync(objects).filter((name) => name.startsWith("tidepool-damaged-")).flatMap((dir) => readdirSync(join(objects, dir)).map((file) => join(objects, dir, file)));
};

/** 名前の場所での blob の損傷: 消す・同じ id の loose を zlib でない byte にする・loose の body を切り詰める(header は読めるので
 *  `cat-file --batch-check` は在ると言い、中身を読む手だけが落ちる)・別の blob の loose の byte にする(zlib として正しい)・そのまま残す。 */
const damages = {
  missing: () => undefined,
  corrupt: () => Buffer.from("not zlib"),
  truncated: (loose: Buffer) => loose.subarray(0, 15),
  renamed: (_loose: Buffer, ws: WorkspaceConfig) => readFileSync(looseObject(ws.path, git(ws.path, "rev-parse", "HEAD:README.md"))),
  intact: (loose: Buffer) => loose,
} as const;

/** 門で一度運んだ `sub/kept.txt` の blob を名前の場所で `damage` の形に外し、worker は自前の store に持ったまま root に1 commit 積む ——
 *  次の門の pack は除外(`--not --alternate-refs`)で blob も `sub` の tree も入れず、fetch も送らない。`behindPack` なら外す前に名前の場所で
 *  `repack -a` を `-d` 無しに撃ち、正しい pack の写しを足して loose も残す。blob の id を返す。 */
function damagedHeldByWorker(db: Db, place: RunPlace, task: Task, ws: WorkspaceConfig, damage: keyof typeof damages = "missing", { behindPack = false } = {}): string {
  mkdirSync(join(place.path, "sub"));
  commitWork(place.path, "sub/kept.txt", "kept by the worker\n");
  gateFetch(db, place, task);
  if (behindPack) git(ws.path, "repack", "-a", "--quiet");
  const blob = git(place.path, "rev-parse", "HEAD:sub/kept.txt");
  const loose = looseObject(ws.path, blob);
  const damaged = damages[damage](readFileSync(loose), ws);
  rmSync(loose);
  if (damaged) writeFileSync(loose, damaged);
  commitWork(place.path, "more.txt", "more\n");
  return blob;
}

it.each(["missing", "corrupt", "truncated"] as const)("名前の場所で %s の blob を worker が自前の store に持てば、完了の門の確かめが捕まえて入れ直し、名前の場所で読める(ADR 0388 決定1・2)", async (damage) => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const blob = damagedHeldByWorker(db, place, task, ws, damage);

    const tip = gateFetch(db, place, task);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expect(git(ws.path, "cat-file", "-p", blob)).toBe("kept by the worker");
    // loose を pack より先に開く読み手(git 2.53 / 2.56 の cat-file -p の stream)に、壊れた loose が入れ直した pack を覆わない —— 消さずに残す dir へ移す
    expect(existsSync(looseObject(ws.path, blob))).toBe(false);
    expect(damagedLoose(ws).map((path) => path.endsWith(`/${blob}`))).toEqual(damage === "missing" ? [] : [true]);
  } finally {
    db.close();
  }
});

it("入れ直しは、盤面が途中で落ちて名前の場所の objects に残した入れ直しの repo を消してから入れる(ADR 0388 決定2)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const blob = damagedHeldByWorker(db, place, task, ws);
    const stale = join(ws.path, ".git", "objects", "tidepool-reinsert-left");
    mkdirSync(join(stale, "objects"), { recursive: true });
    utimesSync(stale, new Date(0), new Date(0));
    // 移した壊れた loose は人間が調べるために残る —— 掃除は触らない
    const damaged = join(ws.path, ".git", "objects", "tidepool-damaged-kept");
    mkdirSync(damaged);
    writeFileSync(join(damaged, "0".repeat(40)), "kept for a human");
    utimesSync(damaged, new Date(0), new Date(0));

    gateFetch(db, place, task);

    expect(git(ws.path, "cat-file", "-p", blob)).toBe("kept by the worker");
    expect(readdirSync(join(ws.path, ".git", "objects")).filter((name) => name.startsWith("tidepool-reinsert-"))).toEqual([]);
    expect(readFileSync(join(damaged, "0".repeat(40)), "utf8")).toBe("kept for a human");
  } finally {
    db.close();
  }
});

/** 名前の場所の記録の失敗として拒まれ、読めない object を名指す。 */
const namedPlaceRefusal = (blob: string) => expect.objectContaining({ constructor: NamedPlaceFetchError, message: expect.stringContaining(blob) });

it.each(["missing", "truncated"] as const)("%s の blob の入れ直しが落ちれば完了の門は拒み、task/<id> を書かず done にもせず、理由が読めない object を名指す(ADR 0388 決定2 / ADR 0359 決定1)", async (damage) => {
  const { db, task, ws, place } = await pickedUpSession();
  const pack = join(ws.path, ".git", "objects", "pack");
  try {
    const blob = damagedHeldByWorker(db, place, task, ws, damage);
    const before = git(ws.path, "rev-parse", `task/${task.id}`);
    chmodSync(pack, 0o555);

    expect(() => gateFetch(db, place, task)).toThrow(namedPlaceRefusal(blob));

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(before);
    expect(getTask(db, task.id)?.status).toBe("in_progress");
  } finally {
    chmodSync(pack, 0o755);
    db.close();
  }
});

/** worker の自前の store の blob を壊す: zlib でない byte にするか、別の object の中身をその名で置く。 */
const workerCopyDamages = {
  corrupt: () => Buffer.from("not zlib"),
  renamed: (checkout: string) => readFileSync(looseObject(checkout, execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: checkout, input: "another object\n" }).toString().trim())),
} as const;

it.each(["corrupt", "renamed"] as const)("入れ直しに要る blob の worker の写しが %s なら、完了の門は名前の場所でなく worker の repo の故障で拒む(ADR 0388 決定2 / ADR 0364 決定2)", async (damage) => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    // 入れ直しに要る object は門の pack が除外した —— ADR 0364 の index-pack を通っていない
    const blob = damagedHeldByWorker(db, place, task, ws);
    const bytes = workerCopyDamages[damage](place.path);
    rmSync(looseObject(place.path, blob));
    writeFileSync(looseObject(place.path, blob), bytes);
    const before = git(ws.path, "rev-parse", `task/${task.id}`);

    expect(() => gateFetch(db, place, task)).toThrow(expect.objectContaining({ constructor: CheckoutUnreadableError, message: expect.stringContaining(place.path) }));

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(before);
  } finally {
    db.close();
  }
});

// ADR 0398 決定1 / #3501: worker が持ち、新しい tree が直に指す形は入れ直しへ進む —— task の checkout は閉包を全部持つ(ADR 0411 決定1・4)
it("未決着の work の commit が名前の場所で欠けた blob を直に指し worker が自前で持てば、解放は入れ直して運び、名前の場所でその blob が読め、quarantine しない(ADR 0398 決定1 / ADR 0411 決定4)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const { blob } = newTreePointsAtDamagedNamedBlob(ws.path, place.path);

    releaseWorkspace(db, place, task, NOW);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(listEvents(db, task.id).some(({ kind }) => kind === "task_checkout_release_failed")).toBe(false);
    expect(git(ws.path, "rev-parse", `task/${task.id}:copy.txt`)).toBe(blob);
    expect(git(ws.path, "cat-file", "-p", blob)).toBe("workspace");
  } finally {
    db.close();
  }
});

it("work の commit が名前の場所で欠けた blob を直に指し worker が自前で持てば、完了の門は入れ直して通り、名前の場所でその blob が読める(ADR 0398 決定1 / ADR 0411 決定4、#3501)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const { blob } = newTreePointsAtDamagedNamedBlob(ws.path, place.path);

    const tip = gateFetch(db, place, task);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expect(git(ws.path, "cat-file", "-p", blob)).toBe("workspace");
  } finally {
    db.close();
  }
});

it("完了済み Interview root の pack に入る blob の名前に worker が別の object の中身を置けば、--strict の文が名前の場所の欠けと同じでも worker の repo の故障で worktree を取り置き、名前の場所を quarantine しない(ADR 0364 決定2 / ADR 0485 決定1)", async () => {
  const { db, task, ws, place } = await completedCarryingSession("release-renamed-blob");
  try {
    commitWork(place.path, "only.txt", "only worker copy\n");
    const blob = git(place.path, "rev-parse", "HEAD:only.txt");
    const bytes = workerCopyDamages.renamed(place.path);
    rmSync(looseObject(place.path, blob));
    writeFileSync(looseObject(place.path, blob), bytes);

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(writeObservations(db, task)).toEqual([]);
    expect(worktreeSetAsides(db, task.id)).toHaveLength(1);
  } finally {
    db.close();
  }
});

it("完了済み Interview root の未 commit の不正な .gitmodules は、運ぶ枝の WIP の厳しい検査に落ちて盤面が checkout を持つ(ADR 0485 決定2)", async () => {
  const { db, task, place } = await completedCarryingSession("release-strict-wip");
  try {
    writeFileSync(join(place.path, ".gitmodules"), '[submodule "evil"]\n\tpath = evil\n\turl = --upload-pack=touch /tmp/pwned\n');

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(writeObservations(db, task)).toEqual([]);
    expect(heldEvents(db, task.id)).toEqual([expect.objectContaining({ cause: "strict_check" })]);
    expect(existsSync(place.path)).toBe(true);
  } finally {
    db.close();
  }
});

const treeEntry = (mode: string, name: string, id: string) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]);

/** worker が `hash-object --literally` で書いた root tree(`entries` は名前順)の commit を task branch に積む —— `git commit` の検査を通さない。 */
function commitLiteralRoot(checkout: string, entries: Buffer[]): void {
  const root = execFileSync("git", ["hash-object", "-t", "tree", "--literally", "-w", "--stdin"], { cwd: checkout, input: Buffer.concat(entries) }).toString().trim();
  git(checkout, "update-ref", "HEAD", git(checkout, "commit-tree", root, "-p", "HEAD", "-m", "literal root"));
}

it("完了済み Interview root の新しい tree が blob の mode で worker の tree を指せば、名前の場所は全部読めるので worker の repo の故障で worktree を取り置き、名前の場所を quarantine しない(ADR 0364 決定2 / ADR 0485 決定1)", async () => {
  const { db, task, ws, place } = await completedCarryingSession("release-blob-mode-tree");
  try {
    const inner = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: place.path, input: "inner\n" }).toString().trim();
    const tree = execFileSync("git", ["mktree"], { cwd: place.path, input: `100644 blob ${inner}\ta.txt\n` }).toString().trim();
    commitLiteralRoot(place.path, [treeEntry("100644", "README.md", git(place.path, "rev-parse", "HEAD:README.md")), treeEntry("100644", "weird", tree)]);

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(writeObservations(db, task)).toEqual([]);
    expect(worktreeSetAsides(db, task.id)).toHaveLength(1);
  } finally {
    db.close();
  }
});

it("完了済み Interview root の worker が作った tree の mode を 0 で詰めていれば、新しい tree が名前の場所で欠けた blob も指していても worker の repo の故障で worktree を取り置き、名前の場所を quarantine しない(ADR 0364 決定2 / ADR 0485 決定1)", async () => {
  const { db, task, ws, place } = await completedCarryingSession("release-zero-padded-mode");
  try {
    const { blob } = newTreePointsAtDamagedNamedBlob(ws.path, place.path);
    commitLiteralRoot(place.path, [treeEntry("100644", "README.md", blob), treeEntry("100644", "copy.txt", blob), treeEntry("0100644", "padded.txt", blob)]);

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(writeObservations(db, task)).toEqual([]);
    expect(worktreeSetAsides(db, task.id)).toHaveLength(1);
  } finally {
    db.close();
  }
});

/** #3588 の形: 名前の場所が loose で持つ `sub` の tree の id に、worker がどこにも無い id を entry に持つ偽の loose を書き、新しい root tree も
 *  その id を直に指す。どこにも無い id を返す。 */
function forgedLooseAtNamedTree(ws: WorkspaceConfig, checkout: string): string {
  const tree = git(ws.path, "rev-parse", "HEAD:sub");
  expect(existsSync(looseObject(ws.path, tree))).toBe(true);
  const nowhere = "1".repeat(40);
  const forged = treeEntry("100644", "a.txt", nowhere);
  // 複製は tree を pack で受け取る —— 偽の loose をその隣に置く
  mkdirSync(join(checkout, ".git", "objects", tree.slice(0, 2)), { recursive: true });
  rmSync(looseObject(checkout, tree), { force: true });
  writeFileSync(looseObject(checkout, tree), deflateSync(Buffer.concat([Buffer.from(`tree ${forged.length}\0`), forged])));
  commitLiteralRoot(checkout, [treeEntry("100644", "README.md", git(checkout, "rev-parse", "HEAD:README.md")), treeEntry("40000", "sub", tree), treeEntry("100644", "z.txt", nowhere)]);
  return nowhere;
}

// #3588: 借りない写しの中の検証が落ちれば checkout の故障 —— 名前の場所の object と混ざらない(ADR 0411 決定3)
it("worker が名前の場所の tree の id に偽の loose を書き新しい root tree がどこにも無い id を直に指せば、完了の門は task の checkout の故障で拒み、名前の場所の側にしない(ADR 0411 決定1・3、#3588)", async () => {
  const { db, task, ws, place } = await pickedUpSession("work", withLooseSub);
  try {
    forgedLooseAtNamedTree(ws, place.path);
    const before = git(ws.path, "rev-parse", `task/${task.id}`);

    expect(() => gateFetch(db, place, task)).toThrow(expect.objectContaining({ constructor: CheckoutUnreadableError, message: expect.stringContaining(place.path) }));

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(before);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  } finally {
    db.close();
  }
});

it("同じ #3588 の形で、未決着の解放は task の失敗にして worktree を取り置き、名前の場所の Quarantine を立てない(ADR 0411 決定1・3 / ADR 0485 決定1)", async () => {
  const { db, task, ws, place } = await pickedUpSession("work", withLooseSub);
  try {
    forgedLooseAtNamedTree(ws, place.path);

    releaseWorkspace(db, place, task, NOW);

    expect(worktreeSetAsides(db, task.id)).toHaveLength(1);
    expect(failureQuestionOf(db, task.id)!.purpose).toContain("cannot be read");
    expect(quarantineQuestion(db, "workspace", ws.name)).toBeUndefined();
  } finally {
    db.close();
  }
});

// ADR 0398 決定1 / #3501: worker が持ち、新しい tree が直に指す形は入れ直しへ進む —— task の checkout は閉包を全部持つ(ADR 0411 決定1・4)
it.each(["missing", "corrupt"] as const)("完了済み Interview root の commit が名前の場所で %s の blob を直に指し worker が自前で持てば、解放は入れ直して commit を運び、名前の場所でその blob が読め、quarantine しない(ADR 0398 決定1 / ADR 0411 決定4)", async (damage) => {
  const { db, task, ws, place } = await completedCarryingSession(`release-direct-${damage}-blob`);
  try {
    const { blob } = newTreePointsAtDamagedNamedBlob(ws.path, place.path, damage);
    const commit = git(place.path, "rev-parse", "HEAD");

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(listEvents(db, task.id).some(({ kind }) => kind === "task_checkout_released")).toBe(true);
    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(commit);
    expect(git(ws.path, "cat-file", "-p", blob)).toBe("workspace");
  } finally {
    db.close();
  }
});

it("退避の WIP が名前の場所に欠けた blob を持てば、staging repo の確かめが捕まえて入れ直し、名前の場所で読める(ADR 0388 決定1・2 / ADR 0367 決定5)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const blob = git(ws.path, "rev-parse", "HEAD:README.md");
    rmSync(looseObject(ws.path, blob));
    // 同じ中身の untracked file —— staging repo は名前の場所に無い blob を自前の store に書き、fetch は名前の場所の ref から届く blob を送らない
    writeFileSync(join(place.path, "copy.txt"), "workspace\n");

    releaseWorkspace(db, place, task, NOW);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(git(ws.path, "show", `task/${task.id}:copy.txt`)).toBe("workspace");
    expect(git(ws.path, "cat-file", "-p", blob)).toBe("workspace");
  } finally {
    db.close();
  }
});

it("集合の blob の名前の場所の loose が別の blob の中身なら、完了の門の確かめが破損に数えて入れ直し、差し替えた loose を残す dir へ移す(ADR 0398 決定1)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    // zlib として正しい別の object —— pack-objects は loose の中身を hash し直さない
    const blob = damagedHeldByWorker(db, place, task, ws, "renamed");

    gateFetch(db, place, task);

    expect(git(ws.path, "cat-file", "-p", blob)).toBe("kept by the worker");
    expect(damagedLoose(ws).map((path) => path.endsWith(`/${blob}`))).toEqual([true]);
  } finally {
    db.close();
  }
});

const packCount = (ws: WorkspaceConfig) => readdirSync(join(ws.path, ".git", "objects", "pack")).filter((name) => name.endsWith(".pack")).length;

// git 2.53 以降の blob の stream の読み手は loose を pack より先に開く —— 釘は `cat-file -p` の中身でなく退避で打つ(git 2.47 は直す前から正しい中身を返す)
it.each(["renamed", "truncated", "corrupt"] as const)("集合の blob が名前の場所で正しい pack の写しと %s の loose を両方持てば、完了の門の確かめが loose を読めないに数えて入れ直し、その loose を残す dir へ移す(ADR 0408 決定1 / ADR 0398 決定1)", async (damage) => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const blob = damagedHeldByWorker(db, place, task, ws, damage, { behindPack: true });

    const tip = gateFetch(db, place, task);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expect(existsSync(looseObject(ws.path, blob))).toBe(false);
    expect(damagedIds(ws)).toEqual([blob]);
  } finally {
    db.close();
  }
});

it("集合の blob が名前の場所で正しい pack の写しと健全な loose を両方持てば、完了の門は何も移さず、名前の場所に pack を足さない(ADR 0408 決定1)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const blob = damagedHeldByWorker(db, place, task, ws, "intact", { behindPack: true });
    const packs = packCount(ws);

    gateFetch(db, place, task);

    expect(existsSync(looseObject(ws.path, blob))).toBe(true);
    expect(damagedLoose(ws)).toEqual([]);
    expect(packCount(ws)).toBe(packs);
  } finally {
    db.close();
  }
});

/** worker が `sub/a.txt` と `sub/b.txt` を自前で持って門で一度運び、root に1 commit 積む。2つの blob の id を返す。 */
function twoHeldByWorker(db: Db, place: RunPlace, task: Task): [string, string] {
  mkdirSync(join(place.path, "sub"));
  commitWork(place.path, "sub/a.txt", "a by the worker\n");
  commitWork(place.path, "sub/b.txt", "b by the worker\n");
  gateFetch(db, place, task);
  commitWork(place.path, "more.txt", "more\n");
  return [git(place.path, "rev-parse", "HEAD:sub/a.txt"), git(place.path, "rev-parse", "HEAD:sub/b.txt")];
}

/** 名前の場所の objects の下の残す dir へ移された loose の id。 */
const damagedIds = (ws: WorkspaceConfig) => damagedLoose(ws).map((path) => path.slice(path.lastIndexOf("/") + 1)).sort();

it("集合の2つの blob の名前の場所の loose が互いの中身なら、完了の門の確かめが両方を破損に数えて入れ直し、両方の loose を残す dir へ移す(ADR 0398 決定1)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const [a, b] = twoHeldByWorker(db, place, task);
    const [bytesA, bytesB] = [readFileSync(looseObject(ws.path, a)), readFileSync(looseObject(ws.path, b))];
    // 名前の集合は揃ったまま —— object ごとに照合しないと素通しする
    rmSync(looseObject(ws.path, a));
    rmSync(looseObject(ws.path, b));
    writeFileSync(looseObject(ws.path, a), bytesB);
    writeFileSync(looseObject(ws.path, b), bytesA);

    gateFetch(db, place, task);

    expect(git(ws.path, "cat-file", "-p", a)).toBe("a by the worker");
    expect(git(ws.path, "cat-file", "-p", b)).toBe("b by the worker");
    expect(damagedIds(ws)).toEqual([a, b].sort());
  } finally {
    db.close();
  }
});

it("集合の blob の名前の場所の loose が集合の別の blob の中身なら、その loose だけを残す dir へ移し、別の blob の健全な loose は残す(ADR 0398 決定1)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const [a, b] = twoHeldByWorker(db, place, task);
    const bytesB = readFileSync(looseObject(ws.path, b));
    rmSync(looseObject(ws.path, a));
    writeFileSync(looseObject(ws.path, a), bytesB);

    gateFetch(db, place, task);

    expect(git(ws.path, "cat-file", "-p", a)).toBe("a by the worker");
    expect(damagedIds(ws)).toEqual([a]);
    expect(readFileSync(looseObject(ws.path, b))).toEqual(bytesB);
  } finally {
    db.close();
  }
});

// #3589: 名前の場所の履歴にだけある blob を worker が復元する形 —— 検証は借りない写しの中で済み、運んだ後の確かめが閉包の全部を入れ直す(ADR 0411 決定1・4)
/** 名前の場所の履歴にだけある `old.txt` の blob を名前の場所で `damage` の形にする。blob の id を返す。 */
function damagedHistoryOnlyBlob(ws: WorkspaceConfig, damage: "missing" | "corrupt"): string {
  const blob = git(ws.path, "rev-parse", "HEAD~1:old.txt");
  rmSync(looseObject(ws.path, blob));
  if (damage === "corrupt") writeFileSync(looseObject(ws.path, blob), "not zlib");
  return blob;
}

it.each(["missing", "corrupt"] as const)("名前の場所の履歴にだけある blob が名前の場所で %s でも、worker がそれを復元して commit すれば完了の門は通り、名前の場所でその blob が読める(ADR 0411 決定1・4、#3589)", async (damage) => {
  const { db, task, ws, place } = await pickedUpSession("work", withHistoryOnlyBlob);
  try {
    const blob = damagedHistoryOnlyBlob(ws, damage);
    commitWork(place.path, "old.txt", "only in the history\n");

    const tip = gateFetch(db, place, task);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(git(ws.path, "cat-file", "-p", blob)).toBe("only in the history");
  } finally {
    db.close();
  }
});

it.each(["missing", "corrupt"] as const)("名前の場所の履歴にだけある blob が名前の場所で %s でも、worker がそれを WIP で復元すれば未決着の解放は通って checkout を消し、名前の場所でその blob が読める(ADR 0411 決定1・4、#3589)", async (damage) => {
  const { db, task, ws, place } = await pickedUpSession("work", withHistoryOnlyBlob);
  try {
    const blob = damagedHistoryOnlyBlob(ws, damage);
    writeFileSync(join(place.path, "old.txt"), "only in the history\n");

    releaseWorkspace(db, place, task, NOW);

    expect(listEvents(db, task.id).some(({ kind }) => kind === "task_checkout_release_failed")).toBe(false);
    expect(existsSync(place.path)).toBe(false);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(git(ws.path, "cat-file", "-p", blob)).toBe("only in the history");
  } finally {
    db.close();
  }
});

// ADR 0411 決定4: tip の閉包の中は守る —— task の checkout は閉包を全部持つので、集合の walk は `sub` の下まで届く(ADR 0398 決定2・3 を置き換え)
it("tip の閉包の中の object は守る: `sub` の下の blob が名前の場所で欠けていても、root に WIP を足した未決着の解放は入れ直して運び、checkout を消す(ADR 0411 決定4)", async () => {
  const { db, task, ws, place } = await pickedUpSession("work", (named) => {
    mkdirSync(join(named.path, "sub"));
    commitWork(named.path, "sub/kept.txt", "kept by the named place\n");
  });
  try {
    const blob = git(ws.path, "rev-parse", "HEAD:sub/kept.txt");
    rmSync(looseObject(ws.path, blob));
    writeFileSync(join(place.path, "more.txt"), "more\n");

    releaseWorkspace(db, place, task, NOW);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(git(ws.path, "show", `task/${task.id}:more.txt`)).toBe("more");
    expect(existsSync(place.path)).toBe(false);
    expect(git(ws.path, "cat-file", "-p", blob)).toBe("kept by the named place");
  } finally {
    db.close();
  }
});

// ADR 0411 決定4: 運ぶ前に名前の場所で壊れた object も、tip の閉包の中なら守る(ADR 0398 決定3 を置き換え)
it("運ぶ前に名前の場所で壊れた tip の閉包の object は守る: 同じ中身の WIP を積んだ未決着の解放は入れ直して運び、checkout を消す(ADR 0411 決定4)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const blob = git(ws.path, "rev-parse", "HEAD:README.md");
    rmSync(looseObject(ws.path, blob));
    writeFileSync(looseObject(ws.path, blob), "not zlib");
    writeFileSync(join(place.path, "copy.txt"), "workspace\n");

    releaseWorkspace(db, place, task, NOW);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(git(ws.path, "rev-parse", `task/${task.id}:copy.txt`)).toBe(blob);
    expect(existsSync(place.path)).toBe(false);
    expect(git(ws.path, "cat-file", "-p", blob)).toBe("workspace");
  } finally {
    db.close();
  }
});

// ADR 0411 決定5: shallow な名前の場所は pickup で止まるが、登録済みの shallow な workspace の merge back は止めない —— merge-tree の隔離 view は
// shallow の境界を引き継ぐ。session の途中で名前の場所が shallow になった形で、pickup を通らずに merge back へ届かせる
it("名前の場所が shallow でも、完了した子の merge back は分かれた帰り先へ merge-tree で通る(ADR 0411 決定5 / ADR 0356 決定5)", async () => {
  const db = openDb(":memory:");
  const ws = await makeWorkspace("shallow-merge-back");
  try {
    const root = git(ws.path, "rev-parse", "HEAD");
    commitWork(ws.path, "base.txt", "base\n");
    const base = git(ws.path, "rev-parse", "HEAD");
    const parent = registerTask(db, { type: "work", title: "parent", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
    seedTaskBranch(db, ws, parent.id, "main");
    const registered = registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);
    const task = pickupTask(db, registered, "deckhand", NOW)!;
    const place = await prepareAtPickup(db, ws, task);
    commitWork(place.path, "child.txt", "child work\n");
    gateFetch(db, place, task);
    completeAtGate(db, task, git(ws.path, "rev-parse", `task/${task.id}`), NOW);
    // 帰り先が盤面の口を通って進む —— merge back は早送りでなく merge-tree
    const parentRef = `refs/heads/task/${parent.id}`;
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: ws.path, input: "parent\n" }).toString().trim();
    const tree = execFileSync("git", ["mktree"], { cwd: ws.path, input: `${git(ws.path, "ls-tree", parentRef)}\n100644 blob ${blob}\tparent.txt\n` }).toString().trim();
    const moved = git(ws.path, "commit-tree", tree, "-p", parentRef, "-m", "parent moved on");
    boardRefWriter(db, ws, SETUP_REF_WRITE)(parentRef, moved, () => git(ws.path, "update-ref", parentRef, moved));
    // 名前の場所を shallow にする: 共通の祖先を境界にし、その親の commit を消す
    writeFileSync(join(ws.path, ".git", "shallow"), `${base}\n`);
    rmSync(looseObject(ws.path, root));

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(git(ws.path, "rev-parse", "--is-shallow-repository")).toBe("true");
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(git(ws.path, "show", `${parentRef}:parent.txt`)).toBe("parent");
    expect(git(ws.path, "show", `${parentRef}:child.txt`)).toBe("child work");
    expect(git(ws.path, "rev-parse", `${parentRef}^1`)).toBe(moved);
  } finally {
    db.close();
  }
});

// 受け入れた限界(ADR 0388 決定4): 運び終えた後に名前の場所に起きる外からの損傷は守らない —— 消す側は確かめず、blob の最後の写しごと checkout が消える
it("運び終えた後の外からの損傷は守らない: 門の後に名前の場所から持ち込んだ blob を消しても、完了の解放は今どおり checkout を消す(ADR 0388 決定4)", async () => {
  const { db, task, ws, place } = await completedChild();
  try {
    rmSync(looseObject(ws.path, git(ws.path, "rev-parse", `task/${task.id}:child.txt`)));

    releaseAfterCompletion(db, place, task);

    expect(listEvents(db, task.id).some(({ kind }) => kind === "task_checkout_released")).toBe(true);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

// ADR 0412 決定1: task の checkout を読む view は worker の tip を写して検証した盤面所有の写しを借り、名前の場所の blob を読まない ——
// 名前の場所の損傷は worker の故障として刻まれない。`* text=auto` の file を CRLF に編集すると、view の add / status は index の blob を読む
const seedCrlf = (named: WorkspaceConfig) => {
  commitWork(named.path, ".gitattributes", "* text=auto\n");
  commitWork(named.path, "a.txt", "one\ntwo\n");
};
const corruptLoose = (ws: WorkspaceConfig, rev: string) => {
  const loose = looseObject(ws.path, git(ws.path, "rev-parse", rev));
  rmSync(loose);
  writeFileSync(loose, "not zlib");
};
const crlfEdit = (place: RunPlace) => writeFileSync(join(place.path, "a.txt"), "one\r\ntwo\r\nthree\r\n");

it("完了の後に名前の場所の text=auto の file の blob が壊れても、門付きの完了解放は CRLF に編集した worktree を uncommitted と path で観測し、名前の場所を quarantine しない(ADR 0412 決定1・5)", async () => {
  const { db, task, ws, place } = await pickedUpSession("work", seedCrlf);
  try {
    commitWork(place.path, "w.txt", "work\n");
    gateFetch(db, place, task);
    completeAtGate(db, task, git(ws.path, "rev-parse", `task/${task.id}`), NOW);
    corruptLoose(ws, "HEAD:a.txt");
    crlfEdit(place);

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(writeObservations(db, task)).toEqual([{ kind: "task_checkout_written_after_completion", path: place.path, observation: "uncommitted", paths: ["a.txt"] }]);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  } finally {
    db.close();
  }
});

it("完了の後に worker が自分の記録の tip の blob を壊せば、門付きの完了解放は「読めない」観測を1つ残し、名前の場所を quarantine しない(ADR 0412 決定5)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    commitWork(place.path, "w.txt", "work\n");
    gateFetch(db, place, task);
    completeAtGate(db, task, git(ws.path, "rev-parse", `task/${task.id}`), NOW);
    const loose = looseObject(place.path, git(place.path, "rev-parse", "HEAD:w.txt"));
    rmSync(loose);
    writeFileSync(loose, "not zlib");
    writeFileSync(join(place.path, "after.txt"), "written after completion\n");

    releaseAfterCompletion(db, place, getTask(db, task.id)!);

    expect(writeObservations(db, task)).toEqual([{ kind: "task_checkout_written_after_completion", path: place.path, observation: "unreadable", reason: expect.any(String) }]);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  } finally {
    db.close();
  }
});

// 運べない形(dirty・分岐・別の起点)の取り置きは tests/kept-work.test.ts が述べる
it("名前の場所が先で worker の作業が何も無い解放は、名前の場所の ref を保ち何も書かずに checkout を消す(ADR 0481 決定4)", async () => {
  const { db, task, ws, place } = await pickedUpSession("work", seedCrlf);
  try {
    const first = git(place.path, "rev-parse", "HEAD");
    commitWork(place.path, "a.txt", "one\ntwo\nrecorded\n");
    const namedTip = gateFetch(db, place, task);
    const branch = `task/${task.id}`;
    git(place.path, "switch", "--detach", first);

    releaseWorkspace(db, place, task, NOW);

    expect(git(ws.path, "rev-parse", branch)).toBe(namedTip);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(existsSync(place.path)).toBe(false);
    expect(listChildren(db, task.id)).toEqual([]);
    expect(listEvents(db, task.id).map(({ kind }) => kind)).toContain("task_checkout_released");
  } finally {
    db.close();
  }
});

it("完了した Interview root の checkout も、detached HEAD を面接室に履歴ごと運ぶ(ADR 0481 決定4)", async () => {
  const { db, task, ws, place } = await completedCarryingSession("release-interview-detached");
  try {
    git(place.path, "switch", "--detach");
    commitWork(place.path, "notes.txt", "root notes\n");
    const detached = git(place.path, "rev-parse", "HEAD");

    releaseAfterCompletion(db, place, task);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(detached);
    expect(writeObservations(db, task)).toEqual([]);
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

it("名前の場所より手前の clean な HEAD を解放するとき、名前の場所で壊れた共通の blob を先に入れ直す(ADR 0398 決定1 / ADR 0481 決定4)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    commitWork(place.path, "shared.txt", "healthy in the checkout\n");
    const ancestor = git(place.path, "rev-parse", "HEAD");
    commitWork(place.path, "ahead.txt", "already recorded\n");
    const namedTip = gateFetch(db, place, task);
    git(place.path, "switch", "--detach", ancestor);
    corruptLoose(ws, `${ancestor}:shared.txt`);

    releaseWorkspace(db, place, task, NOW);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(namedTip);
    expect(git(ws.path, "show", `${namedTip}:shared.txt`)).toBe("healthy in the checkout");
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expect(existsSync(place.path)).toBe(false);
  } finally {
    db.close();
  }
});

// ADR 0425 決定1・3: 運ぶ手は、閉包の中の名前の場所の損傷で落ちる前に入れ直しへ届く —— 運ぶ手が読む tree・commit の壊れた loose でも
/** 名前の場所の `rev` の loose を消す(`missing`)か zlib でない byte に置き換える(`corrupt`)。id を返す。 */
function damageNamedLoose(ws: WorkspaceConfig, rev: string, damage: "missing" | "corrupt"): string {
  const id = git(ws.path, "rev-parse", rev);
  rmSync(looseObject(ws.path, id));
  if (damage === "corrupt") writeFileSync(looseObject(ws.path, id), "not zlib");
  return id;
}

/** 損傷した `id` が名前の場所で読め、壊れた loose は消さずに残す dir にある。 */
function expectReinserted(ws: WorkspaceConfig, id: string, damage: "missing" | "corrupt"): void {
  git(ws.path, "cat-file", "-p", id);
  expect(damagedLoose(ws).map((path) => path.endsWith(`/${id}`))).toEqual(damage === "missing" ? [] : [true]);
}

it.each(["missing", "corrupt"] as const)("worker の tip が名前の場所の履歴の tree を再現し、名前の場所のその tree が %s なら、完了の門は入れ直して通る(ADR 0425 決定1)", async (damage) => {
  const { db, task, ws, place } = await pickedUpSession("work", withHistoryOnlyBlob);
  try {
    const tree = damageNamedLoose(ws, "HEAD~1^{tree}", damage);
    commitWork(place.path, "old.txt", "only in the history\n");

    const tip = gateFetch(db, place, task);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expectReinserted(ws, tree, damage);
  } finally {
    db.close();
  }
});

// ADR 0425 決定4: 損傷と関係の無い fetch の失敗は今どおり運ぶ段の失敗 —— 運ぶはずの新しい object の欠けは損傷に数えず、worker の object を
// 名前の場所に書かない
it("名前の場所への fetch が損傷と関係なく落ちれば、完了の門は今どおり拒み、名前の場所に pack も tip も足さない(ADR 0425 決定4)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  const pack = join(ws.path, ".git", "objects", "pack");
  try {
    commitWork(place.path, "work.txt", "work\n");
    const tip = git(place.path, "rev-parse", "HEAD");
    const before = git(ws.path, "rev-parse", `task/${task.id}`);
    const packs = readdirSync(pack);
    await shimGit({ fails: ["fetch", "fatal: the named place refused the fetch"] });

    const failure = (() => {
      try {
        gateFetch(db, place, task);
      } catch (err) {
        return err;
      }
    })();

    expect(failure).toBeInstanceOf(NamedPlaceFetchError);
    expect((failure as Error).message).not.toContain("reinsert");
    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(before);
    expect(readdirSync(pack)).toEqual(packs);
    expect(() => git(ws.path, "cat-file", "-e", tip)).toThrow();
  } finally {
    db.close();
  }
});

// ADR 0425 決定4(spec #3909 の user story 16・17): 撃ち直しは1度だけ —— 入れ直した後も fetch が落ちれば、今どおり運ぶ段の失敗で、最初の失敗も文に残る
it("入れ直した後の fetch も落ちれば、完了の門は1度目の失敗を添えて拒み、task/<id> を書かない(ADR 0425 決定4)", async () => {
  const { db, task, ws, place } = await pickedUpSession("work", withHistoryOnlyBlob);
  try {
    const tree = damageNamedLoose(ws, "HEAD~1^{tree}", "corrupt");
    commitWork(place.path, "old.txt", "only in the history\n");
    const before = git(ws.path, "rev-parse", `task/${task.id}`);
    await shimGit({ fails: ["fetch", "fatal: the named place refused the fetch"] });

    const failure = (() => {
      try {
        gateFetch(db, place, task);
      } catch (err) {
        return err;
      }
    })();

    expect(failure).toBeInstanceOf(NamedPlaceFetchError);
    expect((failure as Error).message).toMatch(/refused the fetch[\s\S]*Before the board reinserted[\s\S]*refused the fetch/);
    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(before);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expectReinserted(ws, tree, "corrupt");
  } finally {
    db.close();
  }
});

// ADR 0425 決定2: 運ぶ tip が名前の場所に既にあっても(門の撃ち直し)、閉包の中の損傷を入れ直す
it("一度運んだ tip の tree が名前の場所で壊れていれば、同じ tip の完了の門は入れ直して通る(ADR 0425 決定2)", async () => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    commitWork(place.path, "work.txt", "work\n");
    const tip = gateFetch(db, place, task);
    const tree = damageNamedLoose(ws, `${tip}^{tree}`, "corrupt");

    expect(gateFetch(db, place, task)).toBe(tip);

    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expectReinserted(ws, tree, "corrupt");
  } finally {
    db.close();
  }
});

// ADR 0425 決定1: 複製の集合は閉包の全部(ADR 0411 決定4)—— 祖先の commit も運ぶ手が読む
it.each(["missing", "corrupt"] as const)("worker の tip の祖先の commit が名前の場所で %s なら、完了の門は入れ直して通り、その commit が名前の場所で読める(ADR 0425 決定1)", async (damage) => {
  const { db, task, ws, place } = await pickedUpSession();
  try {
    const ancestor = damageNamedLoose(ws, "HEAD", damage);
    commitWork(place.path, "work.txt", "work\n");

    const tip = gateFetch(db, place, task);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
    expectReinserted(ws, ancestor, damage);
  } finally {
    db.close();
  }
});

/** 未決着の解放が運び終え、checkout を消し、名前の場所を quarantine していない。 */
function expectReleased(db: Db, task: Task, ws: WorkspaceConfig, place: RunPlace): void {
  expect(listEvents(db, task.id).some(({ kind }) => kind === "task_checkout_release_failed")).toBe(false);
  expect(workspaceNeedsHuman(db, ws.name)).toBe(false);
  expect(existsSync(place.path)).toBe(false);
}

// ADR 0425 決定3: 退避の tip の取り込みも同じ1つの段を通る
it.each([
  ["名前の場所の履歴から再現した tree", "missing"],
  ["名前の場所の履歴から再現した tree", "corrupt"],
  ["門が一度運んだ tip の tree", "corrupt"],
  ["祖先の commit", "missing"],
  ["祖先の commit", "corrupt"],
] as const)("worker が commit した tip の%sが名前の場所で %s なら、未決着の解放は入れ直して tip を運び、checkout を消す(ADR 0425 決定1〜3)", async (target, damage) => {
  const { db, task, ws, place } = await pickedUpSession("work", withHistoryOnlyBlob);
  try {
    const ancestor = target === "祖先の commit" ? damageNamedLoose(ws, "HEAD", damage) : undefined;
    commitWork(place.path, "old.txt", "only in the history\n");
    if (target === "門が一度運んだ tip の tree") gateFetch(db, place, task);
    const tip = git(place.path, "rev-parse", "HEAD");
    const damaged = ancestor ?? damageNamedLoose(ws, target === "門が一度運んだ tip の tree" ? `${tip}^{tree}` : "HEAD~1^{tree}", damage);

    releaseWorkspace(db, place, task, NOW);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
    expectReleased(db, task, ws, place);
    expectReinserted(ws, damaged, damage);
  } finally {
    db.close();
  }
});

/** 名前の場所の `side` に `named.txt` を1 commit 置く —— その tree は task の checkout(保護ブランチの閉包の複製)の外にある。 */
function withSideTree(named: WorkspaceConfig): void {
  git(named.path, "checkout", "--quiet", "-b", "side");
  commitWork(named.path, "named.txt", "only in the named place\n");
  git(named.path, "checkout", "--quiet", "main");
}

// ADR 0425 決定1・3: 退避の WIP も同じ段 —— WIP の tree が、worker の tip の閉包の外にある名前の場所の tree を再現する形
it.each(["missing", "corrupt"] as const)("退避の WIP の tree が名前の場所にだけある tree を再現し、その tree が %s なら、未決着の解放は入れ直して WIP を運ぶ(ADR 0425 決定1)", async (damage) => {
  const { db, task, ws, place } = await pickedUpSession("work", withSideTree);
  try {
    const tip = git(ws.path, "rev-parse", `task/${task.id}`);
    writeFileSync(join(place.path, "named.txt"), "only in the named place\n");
    const tree = damageNamedLoose(ws, "side^{tree}", damage);

    releaseWorkspace(db, place, task, NOW);

    expect(git(ws.path, "rev-parse", `task/${task.id}^`)).toBe(tip);
    expect(git(ws.path, "rev-parse", `task/${task.id}^{tree}`)).toBe(tree);
    expectReleased(db, task, ws, place);
    expectReinserted(ws, tree, damage);
  } finally {
    db.close();
  }
});

// ADR 0425 決定2: 同じ秒・同じ tree・同じ親の WIP は名前の場所に既にある commit になる —— その tree の損傷も入れ直す
it("退避の WIP が名前の場所に既にある commit と同じで、その tree が名前の場所で壊れていれば、未決着の解放は入れ直して運ぶ(ADR 0425 決定2)", async () => {
  await fixGitDates();
  const { db, task, ws, place } = await pickedUpSession("work", withSideTree);
  try {
    const tip = git(ws.path, "rev-parse", `task/${task.id}`);
    writeFileSync(join(place.path, "named.txt"), "only in the named place\n");
    const tree = git(ws.path, "rev-parse", "side^{tree}");
    // 前に同じ秒で運んだ WIP —— 盤面と同じ名義・日付・件名で書く
    const wip = boardGit(ws.path, "commit-tree", tree, "-p", tip, "-m", `WIP: task ${task.id} — ${task.title}`);
    damageNamedLoose(ws, tree, "corrupt");

    releaseWorkspace(db, place, task, NOW);

    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(wip);
    expectReleased(db, task, ws, place);
    expectReinserted(ws, tree, "corrupt");
  } finally {
    db.close();
  }
});
