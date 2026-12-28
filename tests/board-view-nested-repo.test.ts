import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { boardViewNestedRepos, boardViewStatus, boardWriteNestedTrees, boardWriteTree, CheckoutHostError, CheckoutUnreadableError, CopyBudget } from "../src/git.js";
import { comparisonInput } from "./comparison-input-fixture.js";
import { addSubmodule, breakCheckoutStaging, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, gitObjectFileCount, makeWorkspace, STAGING_FAILURES, shimGit, submoduleSource } from "./harness.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// ADR 0365 決定3: 盤面は gitlink の値を記録からしか読まない —— worktree の入れ子の repo は view から除き、記録の gitlink は base の値だけ

/** `tree` の entry を `<mode> <path>` で。 */
const entries = (repo: string, tree: string) =>
  git(repo, "ls-tree", "-r", tree).split("\n").filter(Boolean).map((line) => `${line.split(" ")[0]} ${line.split("\t")[1]}`);

/** 取り込みの上限は新しく取る stage(上限そのものは tests/worker-tip-copy.test.ts と tests/ingest-allotment.test.ts)。 */
const writeTree = <T>(cwd: string, head: string | undefined, objectsFrom: string, use: (tree: string, gitDir: string, nested: string[]) => T, exclude: string[] = []): T =>
  boardWriteTree(cwd, comparisonInput(cwd, head, { objectsFrom, exclude }), use, new CopyBudget());

async function checkout(name: string) {
  const ws = await makeWorkspace(name);
  return { path: ws.path, head: git(ws.path, "rev-parse", "HEAD") };
}

it("staging rejects a symlink over hidden settings without writing objects to the named place", async () => {
  const { path } = await checkout("stage-rejected");
  breakCheckoutStaging(path, STAGING_FAILURES[0]);
  writeFileSync(join(path, "README.md"), "only in the working tree\n");
  const head = git(path, "rev-parse", "HEAD");
  const before = gitObjectFileCount(path);

  expect(() => writeTree(path, head, path, () => undefined, [".claude/settings.json"])).toThrow(expect.objectContaining({
    constructor: CheckoutUnreadableError,
    cause: expect.objectContaining({ message: expect.stringContaining(STAGING_FAILURES[0].reason) }),
  }));
  expect(gitObjectFileCount(path)).toBe(before);
});

it.each([
  ["A: 無関係の repo を指す gitfile", async (mod: string) => writeFileSync(join(mod, ".git"), `gitdir: ${join(await submoduleSource("nested-a-source"), ".git")}\n`)],
  ["B: 手書きの .git/HEAD の任意の sha", async (mod: string) => {
    for (const dir of ["objects", "refs"]) mkdirSync(join(mod, ".git", dir), { recursive: true });
    writeFileSync(join(mod, ".git", "HEAD"), `${"1".repeat(40)}\n`);
  }],
  ["C: git init だけの入れ子の repo", async (mod: string) => void git(mod, "init", "--quiet")],
  [".git が他の repo への symlink", async (mod: string) => symlinkSync(join(await submoduleSource("nested-symlink-source"), ".git"), join(mod, ".git"))],
])("untracked の入れ子の repo(%s)は WIP の tree にも view の status にも入らない", async (_, arrange) => {
  const { path, head } = await checkout("nested-untracked");
  const mod = join(path, "mod");
  mkdirSync(mod);
  writeFileSync(join(mod, "inside.txt"), "the nested repo's file\n");
  await arrange(mod);
  writeFileSync(join(path, "work.txt"), "work\n");

  writeTree(path, head, path, (tree, staged) => {
    expect(entries(staged, tree).filter((entry) => entry.endsWith(" work.txt") || entry.includes(" mod"))).toEqual(["100644 work.txt"]);
  });
  expect(boardViewStatus(path, comparisonInput(path, head))).toEqual([{ path: "work.txt", status: "??" }]);
});

async function withSubmodule(name: string) {
  const { path } = await checkout(name);
  addSubmodule(path, await submoduleSource(`${name}-source`));
  git(path, "commit", "-m", "add the library as a submodule");
  const head = git(path, "rev-parse", "HEAD");
  return { path, head, recorded: git(path, "rev-parse", `${head}:mod`) };
}

it("submodule の tip を入れ子の repo で進めて commit していなければ、WIP の gitlink は base の値のままで status にも出ない", async () => {
  const { path, head, recorded } = await withSubmodule("nested-advanced");
  commitWork(join(path, "mod"), "lib.txt", "v2\n");

  writeTree(path, head, path, (tree, staged) => {
    expect(git(staged, "rev-parse", `${tree}:mod`)).toBe(recorded);
  });
  expect(boardViewStatus(path, comparisonInput(path, head))).toEqual([]);
});

it.each([
  ["A: 無関係の repo を指す gitfile", async (mod: string) => {
    const foreign = await submoduleSource("nested-tracked-a-source");
    commitWork(foreign, "foreign.txt", "not the submodule's history\n");
    writeFileSync(join(mod, ".git"), `gitdir: ${join(foreign, ".git")}\n`);
  }],
  ["B: 手書きの .git/HEAD の任意の sha", async (mod: string) => {
    rmSync(join(mod, ".git"));
    for (const dir of ["objects", "refs"]) mkdirSync(join(mod, ".git", dir), { recursive: true });
    writeFileSync(join(mod, ".git", "HEAD"), `${"1".repeat(40)}\n`);
  }],
])("submodule の path の .git を%sに替えても、WIP の gitlink は head の値のままで status にも出ない", async (_, arrange) => {
  const { path, head, recorded } = await withSubmodule("nested-tracked-foreign");
  await arrange(join(path, "mod"));

  writeTree(path, head, path, (tree, staged) => {
    expect(git(staged, "rev-parse", `${tree}:mod`)).toBe(recorded);
  });
  expect(boardViewStatus(path, comparisonInput(path, head))).toEqual([]);
});

it("submodule の dir を消せば、WIP の gitlink は消え status は D を出す", async () => {
  const { path, head } = await withSubmodule("nested-deleted");
  rmSync(join(path, "mod"), { recursive: true, force: true });

  writeTree(path, head, path, (tree, staged) => {
    expect(entries(staged, tree).filter((entry) => entry.includes(" mod"))).toEqual([]);
  });
  expect(boardViewStatus(path, comparisonInput(path, head))).toEqual([{ path: "mod", status: " D" }]);
});

it("submodule の dir を regular file に置き換えれば、WIP は blob を入れる", async () => {
  const { path, head } = await withSubmodule("nested-to-file");
  rmSync(join(path, "mod"), { recursive: true, force: true });
  writeFileSync(join(path, "mod"), "now a file\n");

  writeTree(path, head, path, (tree, staged) => {
    expect(entries(staged, tree).filter((entry) => entry.includes(" mod"))).toEqual(["100644 mod"]);
  });
  expect(boardViewStatus(path, comparisonInput(path, head))).toEqual([{ path: "mod", status: " T" }]);
});

it("submodule の dir を repo への symlink に置き換えれば、WIP は symlink を入れ status は T を出す", async () => {
  const { path, head } = await withSubmodule("nested-to-symlink");
  git(path, "clone", "--quiet", await submoduleSource("nested-to-symlink-target"), "aside");
  rmSync(join(path, "mod"), { recursive: true, force: true });
  symlinkSync(join(path, "aside"), join(path, "mod"));

  writeTree(path, head, path, (tree, staged) => {
    expect(entries(staged, tree).filter((entry) => entry.includes(" mod"))).toEqual(["120000 mod"]);
  }, ["aside"]);
  expect(boardViewStatus(path, comparisonInput(path, head, { exclude: ["aside"] }))).toEqual([{ path: "mod", status: " T" }]);
});

it("ignore された dir の中の git init だけの repo では WIP が通り、記録に無い", async () => {
  const { path } = await checkout("nested-ignored");
  commitWork(path, ".gitignore", "ign/\n");
  const head = git(path, "rev-parse", "HEAD");
  mkdirSync(join(path, "ign", "repo"), { recursive: true });
  git(join(path, "ign", "repo"), "init", "--quiet");

  writeTree(path, head, path, (tree, staged) => {
    expect(entries(staged, tree).filter((entry) => entry.includes(" ign"))).toEqual([]);
  });
  expect(boardViewStatus(path, comparisonInput(path, head))).toEqual([]);
});

it("無効な gitfile を持つ dir の中の file は blob で入り、.git は入らない", async () => {
  const { path, head } = await checkout("nested-invalid-gitfile");
  mkdirSync(join(path, "mod"));
  writeFileSync(join(path, "mod", ".git"), "gitdir: /nonexistent/repo\n");
  writeFileSync(join(path, "mod", "inside.txt"), "plain\n");

  writeTree(path, head, path, (tree, staged) => {
    expect(entries(staged, tree).filter((entry) => entry.includes(" mod"))).toEqual(["100644 mod/inside.txt"]);
  });
});

it("stage の git が disk の満杯で落ちれば、staging の文で包んだ host の失敗で投げる(ADR 0433 決定5 / ADR 0367 決定1)", async () => {
  const { path, head } = await checkout("stage-disk-full");
  await shimGit({ fails: ["write-tree", "fatal: unable to write new index file: No space left on device"] });

  expect(() => writeTree(path, head, path, () => undefined)).toThrow(CheckoutHostError);
  expect(() => writeTree(path, head, path, () => undefined)).toThrow("the board cannot stage the task checkout's working tree: the host is out of space: ");
});

// 旧: 書いた tree が足した gitlink は worker の repo の故障として投げた。ADR 0491 決定4: tree に残して `use`(解放の判定・出題の写しの比較)へ渡す
it("列挙と add -A の間に worker が入れ子の .git を作れば、WIP の tree はその gitlink を持って use に渡る", async () => {
  const { path, head } = await checkout("nested-window");
  const mod = join(path, "mod");
  mkdirSync(mod);
  const other = await submoduleSource("nested-window-source");
  // add の直前に gitfile を置く git —— 盤面の列挙はもう済んでいる
  const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  const bin = await tempDir("tidepool-git-window-");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\n[ "$1" = add ] && printf 'gitdir: %s\\n' '${join(other, ".git")}' > '${join(mod, ".git")}'\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  const original = process.env.PATH;
  process.env.PATH = `${bin}:${original}`;
  try {
    writeTree(path, head, path, (tree, staged) => {
      expect(entries(staged, tree).filter((entry) => entry.includes(" mod"))).toEqual(["160000 mod"]);
    });
  } finally {
    process.env.PATH = original;
  }
});

it.each([
  ["別の dir への symlink", async (path: string) => {
    const elsewhere = await tempDir("tidepool-nested-ancestor-");
    mkdirSync(join(elsewhere, "mod"));
    symlinkSync(elsewhere, join(path, "a"));
  }],
  ["自分を指す symlink(ELOOP)", async (path: string) => symlinkSync("a", join(path, "a"))],
])("gitlink の祖先を%sに置き換えれば、WIP は落ちずに symlink を記録する", async (_, arrange) => {
  const { path } = await checkout("nested-ancestor");
  git(path, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", await submoduleSource("nested-ancestor-source"), "a/mod");
  git(path, "commit", "-m", "add the library as a nested submodule");
  const head = git(path, "rev-parse", "HEAD");
  rmSync(join(path, "a"), { recursive: true, force: true });
  await arrange(path);

  writeTree(path, head, path, (tree, staged) => {
    expect(entries(staged, tree).filter((entry) => / a(\/|$)/.test(entry))).toEqual(["120000 a"]);
  });
});

// WIP の tree の層: 入れ子の repo は view が外す。解放はその中身を入れ子の worktree の項目に取り、その stage は取り置きの段の1つの上限の中
// (ADR 0494 決定3・4 —— tests/worker-tree-git-timeout.test.ts の共有の上限のテスト)
it("argv に収まらない数の untracked の入れ子の repo でも WIP の stage は落ちず、どれも WIP の tree に入らない", async () => {
  const { path, head } = await checkout("nested-many");
  const gitdir = `gitdir: ${join(await submoduleSource("nested-many-source"), ".git")}\n`;
  // 1つ 200 byte 超の除外 × 12,000 で argv は 2.4 MB —— macOS の ARG_MAX 1 MiB、Linux の既定 2 MiB を超える
  for (let i = 0; i < 12_000; i++) {
    const dir = join(path, `${String(i).padStart(5, "0")}${"n".repeat(195)}`);
    mkdirSync(dir);
    writeFileSync(join(dir, ".git"), gitdir);
  }
  writeFileSync(join(path, "work.txt"), "work\n");

  writeTree(path, head, path, (tree, staged) => {
    expect(entries(staged, tree).filter((entry) => entry.includes("nnn"))).toEqual([]);
    expect(git(staged, "rev-parse", `${tree}:work.txt`)).not.toBe("");
  });
});

// #4693 / ADR 0494 決定1・3: stage は head の tree の path を入れ子にした形も外し、外した入れ子の repo を `use` に渡す
it.each([
  ["旧: head の regular file を clone した repo に置き換えれば、WIP の tree はその gitlink を持った", async (path: string) => {
    commitWork(path, "mod", "a file\n");
    rmSync(join(path, "mod"));
    git(path, "clone", "--quiet", await submoduleSource("nested-over-file-source"), "mod");
  }],
  ["旧: head の file の path を commit の無い入れ子の repo にすれば、stage は add -A で落ちた", async (path: string) => {
    commitWork(path, "mod", "a file\n");
    rmSync(join(path, "mod"));
    mkdirSync(join(path, "mod"));
    git(join(path, "mod"), "init", "--quiet");
  }],
])("%s —— stage から外して head の値のままにし、入れ子の repo として use に渡し、checkout に object を書かない", async (_, arrange) => {
  const { path } = await checkout("nested-over-file");
  await arrange(path);
  const head = git(path, "rev-parse", "HEAD");
  const recorded = git(path, "rev-parse", `${head}:mod`);
  writeFileSync(join(path, "README.md"), "only in the working tree\n");
  const before = gitObjectFileCount(path);

  writeTree(path, head, path, (tree, staged, nested) => {
    expect(git(staged, "rev-parse", `${tree}:mod`)).toBe(recorded);
    expect(nested).toEqual(["mod"]);
  });
  expect(gitObjectFileCount(path)).toBe(before);
});

it("stage は untracked な入れ子の repo を use に渡し、base の gitlink(populated な submodule)は渡さない", async () => {
  const { path, head } = await withSubmodule("nested-passed-to-use");
  mkdirSync(join(path, "scaffold"));
  git(join(path, "scaffold"), "init", "--quiet");

  writeTree(path, head, path, (_tree, _staged, nested) => {
    expect(nested).toEqual(["scaffold"]);
  });
});

it("記録にある dir が読めなければ、中に `.git` があっても入れ子の repo に数えない", async () => {
  const { path } = await checkout("nested-unreadable");
  const mod = join(path, "mod");
  mkdirSync(mod);
  commitWork(path, "mod/inside.txt", "tracked\n");
  git(mod, "init", "--quiet");
  const head = git(path, "rev-parse", "HEAD");
  expect(boardViewNestedRepos(path, comparisonInput(path, head))).toEqual(["mod"]);

  chmodSync(mod, 0o000);
  onTestFinished(() => chmodSync(mod, 0o755));

  expect(boardViewNestedRepos(path, comparisonInput(path, head))).toEqual([]);
});

it("親の ignore の規則が読めなければ、どれにも当たらないという答えを信じず、入れ子の repo を取らずに投げる(#4743)", async () => {
  const { path, head } = await checkout("nested-unreadable-rules");
  const mod = join(path, "mod");
  mkdirSync(mod);
  writeFileSync(join(mod, "inside.txt"), "the nested repo's file\n");
  git(mod, "init", "--quiet");
  const rules = join(path, ".gitignore");
  writeFileSync(rules, "*.log\n");
  const take = () => boardWriteNestedTrees(path, comparisonInput(path, head), ["mod"], Date.now() + 60_000, (_tree, _gitDir, repos) => repos, new CopyBudget());
  expect(take()).toEqual(["mod"]);

  chmodSync(rules, 0o000);

  expect(take).toThrow(expect.objectContaining({ constructor: CheckoutUnreadableError, message: expect.stringContaining(".gitignore") }));
});
