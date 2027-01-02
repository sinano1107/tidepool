import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { gateWorkerCompletion } from "../src/completion-gate.js";
import { type Db, openDb } from "../src/db.js";
import { writeMergedStart } from "../src/diff-start.js";
import { latestEventOfTask } from "../src/events.js";
import { submitAnswer } from "../src/human-verbs.js";
import { ITEMS_TO_ANSWER } from "../src/task-log.js";
import { getTask, listChildren, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { acceptWorkerTip, boardRefWriter, type RunPlace, releaseWorkspace, type TaskCheckoutPlace, taskDiff } from "../src/workspace.js";
import { unusedLanding } from "./fakes.js";
import { addSubmodule, checkoutTaskBranch, commitWork, completeOnTaskBranch, deliverMergeBacksNow, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, SETUP_REF_WRITE, submoduleSource, WORK_COMPLETION } from "./harness.js";
import { keptEvents } from "./kept-work-fixture.js";
import { conflictedResolver, type Files, resolveConflict } from "./resolver-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0561: task の差分の始点は、tip が含む盤面が保証した値をすべて機械的に合わせたもの。domain 層の釘(ADR 0107)。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-12T00:00:00.000Z");
const START = "refs/board/diff-start";
const PROTECTED = "refs/board/protected";

function board(): Db {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  return db;
}

/** `files` を1つの commit にする。undefined の path は消す。 */
function commitFiles(repo: string, files: Files, message = "change files"): void {
  for (const [path, body] of Object.entries(files)) {
    if (body === undefined) git(repo, "rm", "--quiet", "--", path);
    else {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), body);
      git(repo, "add", "-f", "--", path);
    }
  }
  git(repo, "commit", "--quiet", "-m", message);
}

type Arrange = (repo: string) => void;
type Sides = { base?: Files; parent?: Files; landed?: Files; arrange?: Arrange; arrangeBase?: Arrange; arrangeParent?: Arrange };

/** 親のブランチを切った後に保護ブランチへ `landed`(と `arrange`)が着地し、その親から分解した子を拾った盤面。`parent` は親自身の commit。`arrange*` は file で書けない形を commit する。 */
async function landedAfterCut({ base = { "CLAUDE.md": "old\n" }, parent, landed = { "CLAUDE.md": "landed\n" }, arrange, arrangeBase, arrangeParent }: Sides) {
  const db = board();
  const ws = await makeWorkspace("merged-start");
  commitFiles(ws.path, base);
  arrangeBase?.(ws.path);
  const register = (title: string, parent_id?: string) =>
    registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...(parent_id === undefined ? { workspace: ws.name } : { parent_id }) }, NOW, ...HUMAN_WEBUI);
  const root = register("root");
  checkoutTaskBranch(db, ws, root.id);
  if (parent) commitFiles(ws.path, parent, "the parent's change");
  arrangeParent?.(ws.path);
  git(ws.path, "checkout", "--quiet", "main");
  commitFiles(ws.path, landed, "land a change");
  arrange?.(ws.path);
  const pickUp = async (parentId: string) => {
    const task = pickupTask(db, register("child", parentId), "deckhand", NOW)!;
    return { task, place: await prepareAtPickup(db, ws, task) };
  };
  const { task: child, place } = await pickUp(root.id);
  const at = (path: string, rev = `task/${child.id}`) => git(ws.path, "show", `${rev}:${path}`);
  return { db, ws, root, child, place, at, pickUp };
}

type Board = Awaited<ReturnType<typeof landedAfterCut>>;

const mergeProtected = ({ path }: Pick<RunPlace, "path">, ...args: string[]) => git(path, "merge", "--quiet", "--no-edit", ...args, PROTECTED);

/** conflict する merge を `files` で解いて commit する。 */
function resolveMerge({ path }: Pick<RunPlace, "path">, files: Files): void {
  expect(() => mergeProtected({ path })).toThrow();
  for (const [file, body] of Object.entries(files)) {
    if (body === undefined) git(path, "rm", "--quiet", "--force", "--ignore-unmatch", "--", file);
    else {
      writeFileSync(join(path, file), body);
      git(path, "add", "-f", "--", file);
    }
  }
  git(path, "commit", "--quiet", "--no-edit");
}

/** 完了の門を通す。返すのは、門が立てた承認 question(立たなければ undefined)。 */
function complete(db: Db, place: RunPlace, task: Task): Task | undefined {
  gateWorkerCompletion(db, place as TaskCheckoutPlace, getTask(db, task.id)!, "deckhand", () => NOW, () => new Set(), { items: ITEMS_TO_ANSWER })(WORK_COMPLETION, NOW);
  return listChildren(db, task.id).find(({ type, status }) => type === "question" && status === "todo");
}

/** 完了して帰り先へ運ぶ。 */
function completeAndReturn({ db, ws }: Pick<Board, "db" | "ws">, place: RunPlace, task: Task): void {
  expect(complete(db, place, task)).toBeUndefined();
  releaseWorkspace(db, place, getTask(db, task.id)!, NOW, true, undefined, undefined, true);
  deliverMergeBacksNow(db, ws, NOW);
}

const gate = ({ db, place, child }: Board) => acceptWorkerTip(db, place, child.id, NOW, "completion_gate");
const refusal = (b: Board): string => {
  try {
    gate(b);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("the gate accepted the tip");
};

const answer = async ({ db, ws }: Pick<Board, "db" | "ws">, question: Task, option: string) =>
  submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, workspace: ws, workspacesDir: await tempDir("tidepool-checkouts-") }, getTask(db, question.id)!, [option], undefined, () => NOW, "webui");

/** `task` のブランチの今の差分が名指す path。 */
function diffPaths({ db, ws }: Pick<Board, "db" | "ws">, task: Task): string[] {
  const tip = git(ws.path, "rev-parse", `task/${task.id}`);
  return git(ws.path, "diff", "--name-only", taskDiff(db, ws, getTask(db, task.id)!, () => NOW, tip).start!, tip).split("\n");
}

/** setup のみ: 名前の場所の保護ブランチを `rev` へ動かす。 */
function moveMain({ db, ws }: Pick<Board, "db" | "ws">, rev: string): void {
  const sha = git(ws.path, "rev-parse", rev);
  boardRefWriter(db, ws, SETUP_REF_WRITE)("refs/heads/main", sha, () => git(ws.path, "reset", "--quiet", "--hard", sha));
}

const PARENT_FILE = { "parent.txt": "parent\n" };

it.each<[string, Files | undefined, string[]]>([
  ["fast-forward", undefined, []],
  ["親に commit の無い merge commit", undefined, ["--no-ff"]],
  ["親に commit のある merge commit", PARENT_FILE, []],
])("分解の子が着地済みの CLAUDE.md を %s で取り込んだだけなら、承認 question を立てずに完了する(ADR 0561 決定1)", async (_, parent, args) => {
  const { db, child, place } = await landedAfterCut({ parent });
  mergeProtected(place, ...args);
  commitWork(place.path, "mine.txt", "mine\n");

  expect(complete(db, place, child)).toBeUndefined();
  expect(getTask(db, child.id)!.status).toBe("done");
});

const DISCARDS: Record<string, (place: RunPlace) => void> = {
  "古い版へ書き戻す": (place) => {
    mergeProtected(place);
    commitWork(place.path, "CLAUDE.md", "old\n");
  },
  "-s ours で捨てる": (place) => { mergeProtected(place, "-s", "ours"); },
  "自分で編集する": (place) => {
    mergeProtected(place);
    commitWork(place.path, "CLAUDE.md", "mine\n");
  },
};
it.each(Object.keys(DISCARDS).flatMap((how) => [undefined, PARENT_FILE].map((parent) => [how, parent === undefined ? "無い" : "ある", parent] as const)))(
  "子が着地済みの CLAUDE.md を%sと(親の commit が%s)承認 question が立ち、`revert and continue` は着地済みの版へ戻す",
  async (how, _, parent) => {
    const b = await landedAfterCut({ parent });
    DISCARDS[how]!(b.place);

    await answer(b, complete(b.db, b.place, b.child)!, "revert and continue");

    expect(b.at("CLAUDE.md")).toBe("landed");
  },
);

it("子が着地済みの .mcp.json を消すと、門は checkout の中で解ける名前で直し方を言って拒み、そのとおりに直せば通る", async () => {
  const b = await landedAfterCut({ parent: PARENT_FILE, landed: { ".mcp.json": "{}\n" } });
  const { path } = b.place;
  mergeProtected(b.place);
  git(path, "rm", "--quiet", "--", ".mcp.json");
  git(path, "commit", "--quiet", "-m", "drop the config");

  const text = refusal(b);

  expect(text).toMatch(/this path is written only by a human;[^\n]*\n- \.mcp\.json$/);
  expect(text).toContain(`git checkout ${PROTECTED} -- <path>`);
  for (const sha of text.match(/[0-9a-f]{40}/g)!) expect(git(path, "cat-file", "-t", sha)).toBe("commit");
  git(path, "checkout", PROTECTED, "--", ".mcp.json");
  git(path, "commit", "--quiet", "-m", "put the config back");
  expect(() => gate(b)).not.toThrow();
});

it("子が着地済みの gitlink を進めると、門は checkout の中で解ける名前で直し方を言って拒む", async () => {
  const source = await submoduleSource("merged-start-gitlink-source");
  const b = await landedAfterCut({
    parent: PARENT_FILE,
    arrange: (repo) => {
      addSubmodule(repo, source);
      git(repo, "commit", "--quiet", "-m", "add the library as a submodule");
    },
  });
  const { path } = b.place;
  mergeProtected(b.place);
  git(path, "update-index", "--cacheinfo", `160000,${git(path, "rev-parse", "HEAD")},mod`);
  git(path, "commit", "--quiet", "-m", "advance the library");

  const text = refusal(b);

  expect(text).toMatch(/adds or advances a submodule \(gitlink\)[^\n]*\n- mod$/);
  expect(text).toContain(`git checkout ${PROTECTED} -- <path>`);
});

const LINES = (fourth: string) => `1\n2\n3\n${fourth}\n5\n6\n7\n8\n`;
/** CLAUDE.md が親の側と保護ブランチで conflict する形。`choices` は子の解決、`reverted` は戻した後の版(undefined は無い)。 */
const CONFLICTS: Record<string, { sides: Sides; choices: Record<string, Files>; reverted: Files }> = {
  "内容の衝突": {
    sides: { parent: { "CLAUDE.md": "parent\n" } },
    choices: { "親の版": { "CLAUDE.md": "parent\n" }, "保護ブランチの版": { "CLAUDE.md": "landed\n" }, "両方": { "CLAUDE.md": "parent\nlanded\n" } },
    reverted: { "CLAUDE.md": "landed" },
  },
  "親の側の削除": {
    sides: { parent: { "CLAUDE.md": undefined } },
    choices: { "親の版": { "CLAUDE.md": undefined }, "保護ブランチの版": { "CLAUDE.md": "landed\n" } },
    reverted: { "CLAUDE.md": "landed" },
  },
  "保護ブランチの側の削除": {
    sides: { parent: { "CLAUDE.md": "parent\n" }, landed: { "CLAUDE.md": undefined } },
    choices: { "親の版": { "CLAUDE.md": "parent\n" }, "保護ブランチの版": { "CLAUDE.md": undefined } },
    reverted: { "CLAUDE.md": undefined },
  },
  "親の側の名前の変更": {
    sides: { base: { "CLAUDE.md": LINES("4") }, parent: { "CLAUDE.md": undefined, "AGENTS.md": LINES("parent") }, landed: { "CLAUDE.md": LINES("landed") } },
    choices: { "親の版": { "AGENTS.md": LINES("parent") }, "保護ブランチの版": { "AGENTS.md": undefined, "CLAUDE.md": LINES("landed") }, "両方": { "AGENTS.md": LINES("parent\nlanded") } },
    reverted: { "CLAUDE.md": LINES("landed").trim(), "AGENTS.md": undefined },
  },
};
it.each(Object.entries(CONFLICTS).flatMap(([form, { choices }]) => Object.keys(choices).flatMap((choice) => (["revert and continue", "rework"] as const).map((option) => [form, choice, option] as const))))(
  "CLAUDE.md の%sで子が%sを選んでも承認 question が立ち、`%s` は保護ブランチの版へ戻す(ADR 0561 決定5・6)",
  async (form, choice, option) => {
    const { sides, choices, reverted } = CONFLICTS[form]!;
    const b = await landedAfterCut(sides);
    resolveMerge(b.place, choices[choice]!);

    const question = complete(b.db, b.place, b.child)!;

    expect(question.purpose).toContain("the change that the branch this task was cut from made to these files is lost");
    await answer(b, question, option);
    for (const [path, body] of Object.entries(reverted)) {
      if (body === undefined) expect(git(b.ws.path, "ls-tree", `task/${b.child.id}`, "--", path)).toBe("");
      else expect(b.at(path)).toBe(body);
    }
  },
);

it("普通の file の conflict で子が片側の版を丸ごと選んでも、その path は review の読む差分に出る", async () => {
  const b = await landedAfterCut({ base: { "notes.txt": "old\n" }, parent: { "notes.txt": "parent\n" }, landed: { "notes.txt": "landed\n" } });
  resolveMerge(b.place, { "notes.txt": "landed\n" });
  gate(b);

  expect(diffPaths(b, b.child)).toEqual(["notes.txt"]);
});

it(".mcp.json の conflict では、門は merge を外すか escalate するかを案内して拒み、merge を外して積み直した tip は通る", async () => {
  const b = await landedAfterCut({ base: { ".mcp.json": "{}\n" }, parent: { ".mcp.json": "{\"a\":1}\n" }, landed: { ".mcp.json": "{\"b\":1}\n" } });
  const { path } = b.place;
  const cut = git(path, "rev-parse", "HEAD");
  resolveMerge(b.place, { ".mcp.json": "{\"b\":1}\n" });
  commitWork(path, "mine.txt", "mine\n");
  const mine = git(path, "rev-parse", "HEAD");

  const text = refusal(b);

  expect(text).toMatch(new RegExp(`git reset --hard ${cut}.*git cherry-pick.*escalate[^\n]*\n- \\.mcp\\.json$`));
  git(path, "reset", "--quiet", "--hard", cut);
  git(path, "cherry-pick", mine);
  expect(() => gate(b)).not.toThrow();
});

it(".mcp.json の削除と変更の conflict は、子が始点にある版を残して始点との差が無くても、門が2つの直し方を案内して拒む", async () => {
  const b = await landedAfterCut({ base: { ".mcp.json": "{}\n" }, parent: { ".mcp.json": undefined }, landed: { ".mcp.json": "{\"b\":1}\n" } });
  const cut = git(b.place.path, "rev-parse", "HEAD");
  resolveMerge(b.place, { ".mcp.json": "{\"b\":1}\n" });

  expect(refusal(b)).toMatch(new RegExp(`git reset --hard ${cut}.*git cherry-pick.*escalate[^\n]*\n- \\.mcp\\.json$`));
});

/** `mod` の gitlink を `digit` を並べた sha にする commit —— gitlink の指す commit の object は要らない。 */
const setGitlink = (digit: string): Arrange => (repo) => {
  mkdirSync(join(repo, "mod"), { recursive: true });
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${digit.repeat(40)},mod`);
  git(repo, "commit", "--quiet", "-m", "set the library");
};

it.each([
  ["片側の commit を選んでも", ["--cacheinfo", `160000,${"3".repeat(40)},mod`]],
  ["消しても", ["--force-remove", "mod"]],
])("親の側と保護ブランチが別の commit を指す gitlink の conflict では、子が%s、門は2つの直し方を案内して拒む", async (_, resolution) => {
  const b = await landedAfterCut({ arrangeBase: setGitlink("1"), arrangeParent: setGitlink("2"), arrange: setGitlink("3") });
  const { path } = b.place;
  const cut = git(path, "rev-parse", "HEAD");
  expect(() => mergeProtected(b.place)).toThrow();
  git(path, "update-index", ...resolution);
  git(path, "commit", "--quiet", "--no-edit");

  expect(refusal(b)).toMatch(new RegExp(`git reset --hard ${cut}.*git cherry-pick.*escalate[^\n]*\n- mod$`));
});

const DECLARATION = ".tidepool/worker-instructions.yaml";
it.each<[string, Sides, Files]>([
  ["宣言", { base: { "CLAUDE.md": "# A\n\n# B\n", [DECLARATION]: "CLAUDE.md: [\"# A\"]\n" }, parent: { [DECLARATION]: "CLAUDE.md: [\"# B\"]\n" }, landed: { [DECLARATION]: "{}\n" } }, { [DECLARATION]: "CLAUDE.md: [\"# C\"]\n" }],
  ["宣言が名指す file", { base: { "CLAUDE.md": "# A\n\nold\n", [DECLARATION]: "CLAUDE.md: [\"# A\"]\n" }, parent: { "CLAUDE.md": "# A\n\nparent\n" }, landed: { "CLAUDE.md": "# A\n\nlanded\n" } }, { "CLAUDE.md": "parent\n" }],
])("%sが conflict し、子の解決が worker に届けない節の宣言を壊していれば、完了は拒まれる", async (_, sides, resolution) => {
  const b = await landedAfterCut(sides);
  resolveMerge(b.place, resolution);

  expect(refusal(b)).toContain("break the declaration in .tidepool/worker-instructions.yaml");
});

const skill = (name: string) => `---\nname: ${name}\n---\nbody\n`;
const TIDEPOOL_SKILL = { ".tidepool/skills/filing/SKILL.md": skill("filing") };

it("親の側にあった skill の名前の重なりは、保護ブランチとの conflict で始点から読めなくても、重なりを残した子を拒まない", async () => {
  const file = ".agents/skills/guide/SKILL.md";
  const b = await landedAfterCut({ base: { ...TIDEPOOL_SKILL, [file]: skill("guide") }, parent: { [file]: skill("filing") }, landed: { [file]: skill("other") } });
  resolveMerge(b.place, { [file]: skill("filing") });

  expect(() => gate(b)).not.toThrow();
});

it("conflict の印で frontmatter が外れた始点だけが持つ skill の名前の重なりを、子が作れば拒まれる", async () => {
  // Codex は frontmatter の無い SKILL.md を dir 名(filing)で呼ぶ —— 入力はどちらも BOM か CRLF の frontmatter を読めて、印が1行目に来た始点だけが読めない
  const file = ".agents/skills/pack/filing/SKILL.md";
  const b = await landedAfterCut({ base: { ...TIDEPOOL_SKILL, [file]: skill("other") }, parent: { [file]: `\uFEFF${skill("other")}` }, landed: { [file]: skill("other").replaceAll("\n", "\r\n") } });
  resolveMerge(b.place, { [file]: skill("filing") });

  expect(refusal(b)).toContain("give a skill in .tidepool/skills/ and a checkout skill the same name");
});

it("記録した保護ブランチの値の object が名前の場所に無ければ、その値を始点に入れず、門は落ちない", async () => {
  const b = await landedAfterCut({ parent: PARENT_FILE });
  commitWork(b.place.path, "mine.txt", "mine\n");
  const landed = git(b.ws.path, "rev-parse", "main");
  moveMain(b, `${landed}~1`);
  git(b.ws.path, "reflog", "expire", "--expire=now", "--all");
  git(b.ws.path, "prune", "--expire=now");
  expect(() => git(b.ws.path, "cat-file", "-e", landed)).toThrow();

  expect(gate(b).judged.base).toBe(git(b.ws.path, "rev-parse", `task/${b.root.id}`));
});

it("fork 元・切った commit・保護ブランチが3つとも並ばなければ、始点はこの順に合わせた1つの commit で、別の repo でも同じ sha になる", async () => {
  const b = await landedAfterCut({ parent: PARENT_FILE });
  const { ws, db, child, root } = b;
  const cut = git(ws.path, "rev-parse", `task/${root.id}`);
  const landed = git(ws.path, "rev-parse", "main");
  const fork = git(ws.path, "commit-tree", `${cut}^{tree}`, "-p", `${cut}^`, "-m", "rewrite the parent branch");
  boardRefWriter(db, ws, SETUP_REF_WRITE)(`refs/heads/task/${root.id}`, fork, () => git(ws.path, "update-ref", `refs/heads/task/${root.id}`, fork));
  const tip = git(ws.path, "commit-tree", `${landed}^{tree}`, "-p", cut, "-p", fork, "-p", landed, "-m", "merge everything");

  const { start, merged } = taskDiff(db, ws, getTask(db, child.id)!, () => NOW, tip);

  expect(git(ws.path, "show", "-s", "--format=%P", start!)).toBe(`${fork} ${cut} ${landed}`);
  const other = await tempDir("merged-start-other-");
  git(other, "init", "--quiet");
  for (const sha of [fork, cut, landed]) git(other, "fetch", "--quiet", ws.path, sha);
  expect(writeMergedStart(other, merged!.inputs).start).toBe(start);
});

it.each([false, true])("門の無い解放は、着地済みの .mcp.json を merge しただけの作業を取り置かず、それを消した作業(%s)だけを取り置く", async (drops) => {
  const { db, place, child } = await landedAfterCut({ parent: PARENT_FILE, landed: { ".mcp.json": "{}\n" } });
  mergeProtected(place);
  if (drops) {
    git(place.path, "rm", "--quiet", "--", ".mcp.json");
    git(place.path, "commit", "--quiet", "-m", "drop the config");
  }

  releaseWorkspace(db, place, getTask(db, child.id)!, NOW);

  expect(keptEvents(db, child.id)).toHaveLength(drops ? 1 : 0);
});

it("保護ブランチを merge した子の再 pickup と、その子を読む review の checkout は、始点の ref に門と同じ commit を持ち、保護ブランチから来た file を差分に出さない", async () => {
  const b = await landedAfterCut({ parent: PARENT_FILE });
  const { db, ws, child, place } = b;
  mergeProtected(place);
  commitWork(place.path, "mine.txt", "mine\n");
  releaseWorkspace(db, place, getTask(db, child.id)!, NOW);

  const again = await prepareAtPickup(db, ws, getTask(db, child.id)!);

  const { judged } = acceptWorkerTip(db, again, child.id, NOW, "completion_gate");
  expect(git(again.path, "rev-parse", START)).toBe(judged.base);
  expect(git(again.path, "diff", "--name-only", START, "HEAD")).toBe("mine.txt");
  completeAndReturn(b, again, child);
  const review = registerTask(db, { type: "review", parent_id: child.id, title: "review", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const reviewPlace = await prepareAtPickup(db, ws, pickupTask(db, review, "deckhand", NOW)!);
  expect(git(reviewPlace.path, "rev-parse", START)).toBe(judged.base);
  for (const id of [child.id, review.id]) {
    expect(latestEventOfTask(db, id, "task_checkout_opened")!.payload.task_diff).toEqual({ task: child.id, start: judged.base, merge: true });
  }
});

it("子が保護ブランチを取り込んで親へ戻った後、親の差分に保護ブランチから来た file は出ない(ADR 0561 決定4)", async () => {
  const b = await landedAfterCut({ parent: PARENT_FILE });
  mergeProtected(b.place);
  commitWork(b.place.path, "mine.txt", "mine\n");
  completeAndReturn(b, b.place, b.child);

  expect(diffPaths(b, b.root)).toEqual(["mine.txt", "parent.txt"]);
});

it("完了した親の修理子が保護ブランチを取り込んで戻っても、親の差分に保護ブランチから来た file は出ない", async () => {
  const b = await landedAfterCut({ parent: PARENT_FILE });
  commitWork(b.place.path, "mine.txt", "mine\n");
  completeAndReturn(b, b.place, b.child);
  completeOnTaskBranch(b.db, getTask(b.db, b.root.id)!, "deckhand", NOW);
  const repair = await b.pickUp(b.root.id);
  mergeProtected(repair.place);
  commitWork(repair.place.path, "repair.txt", "repair\n");
  completeAndReturn(b, repair.place, repair.task);

  expect(diffPaths(b, b.root)).toEqual(["mine.txt", "parent.txt", "repair.txt"]);
});

it("完了した task の tip が保護ブランチへ fast-forward で着地した後に review を拾っても、始点は変わらない", async () => {
  const b = await landedAfterCut({ parent: PARENT_FILE });
  const { db, ws, child, place } = b;
  mergeProtected(place);
  commitWork(place.path, "mine.txt", "mine\n");
  const start = gate(b).judged.base;
  completeAndReturn(b, place, child);
  const tip = git(ws.path, "rev-parse", `task/${child.id}`);
  moveMain(b, tip);
  const review = registerTask(db, { type: "review", parent_id: child.id, title: "review", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  await prepareAtPickup(db, ws, pickupTask(db, review, "deckhand", NOW)!);

  expect(taskDiff(db, ws, getTask(db, child.id)!, () => NOW, tip).start).toBe(start);
});

it("保護ブランチの古い commit だけを merge した子では、その commit までが始点に入る", async () => {
  const b = await landedAfterCut({ parent: PARENT_FILE, arrange: (repo) => commitWork(repo, "later.txt", "later\n") });
  git(b.place.path, "merge", "--quiet", "--no-edit", `${PROTECTED}~1`);
  commitWork(b.place.path, "mine.txt", "mine\n");

  const { judged } = gate(b);

  expect(judged.merged?.inputs.at(-1)?.value).toBe(git(b.ws.path, "rev-parse", "main~1"));
  expect(judged.delta.map(({ path }) => path)).toEqual(["mine.txt"]);
});

it("合わせた始点の commit が名前の場所から消えていても、承認 question に答えられる", async () => {
  const b = await landedAfterCut({ parent: { "CLAUDE.md": "parent\n" } });
  resolveMerge(b.place, { "CLAUDE.md": "both\n" });
  const question = complete(b.db, b.place, b.child)!;
  const { base } = question.question_instruction_stop!;
  git(b.ws.path, "prune", "--expire=now");
  expect(() => git(b.ws.path, "cat-file", "-e", base)).toThrow();

  await answer(b, question, "revert and continue");

  expect(b.at("CLAUDE.md")).toBe("landed");
});

it("保護ブランチを merge していない子の始点は、先に着地があっても、切った commit のまま", async () => {
  const b = await landedAfterCut({ parent: PARENT_FILE });
  commitWork(b.place.path, "mine.txt", "mine\n");

  const { judged } = gate(b);

  expect(judged.base).toBe(git(b.ws.path, "rev-parse", `task/${b.root.id}`));
  expect(judged.merged).toBeUndefined();
});

it.each(["revert and continue", "rework"])("解き手の CLAUDE.md の conflict に `%s` と答えると、盤面は印の入った版でなく保護ブランチの版へ戻す(ADR 0561 決定5、#5919)", async (option) => {
  const db = board();
  const ws = await makeWorkspace("merged-start-resolver-revert");
  const resolver = pickupTask(db, conflictedResolver(db, ws, NOW, { base: { "CLAUDE.md": "old\n" }, ours: { "CLAUDE.md": "ours\n" }, theirs: { "CLAUDE.md": "landed\n" } }), "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, resolver);
  writeFileSync(join(place.path, "CLAUDE.md"), "ours\nlanded\n");
  resolveConflict(place);

  await answer({ db, ws }, complete(db, place, resolver)!, option);

  expect(git(ws.path, "show", `task/${resolver.id}:CLAUDE.md`)).toBe("landed");
});

it("merge back の解き手の CLAUDE.md の conflict では、戻す先は書く先(fork 元)の版である(ADR 0561 決定5)", async () => {
  const db = board();
  const ws = await makeWorkspace("merged-start-merge-back-revert");
  const resolver = pickupTask(db, conflictedResolver(db, ws, NOW, { base: { "CLAUDE.md": "old\n" }, ours: { "CLAUDE.md": "ours\n" }, theirs: { "CLAUDE.md": "child's\n" }, counterpart: "child" }), "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, resolver);
  writeFileSync(join(place.path, "CLAUDE.md"), "both\n");
  resolveConflict(place);

  await answer({ db, ws }, complete(db, place, resolver)!, "revert and continue");

  expect(git(ws.path, "show", `task/${resolver.id}:CLAUDE.md`)).toBe("ours");
});
