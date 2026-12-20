import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { boardHiddenGitignores, boardWriteNestedTrees, boardWriteWorktree, CheckoutUnreadableError, CopyBudget } from "../src/git.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const write = (root: string, path: string, contents: string) => {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
};

const initRepo = (root: string, path: string) => git(join(root, path), "init", "--quiet");

// ADR 0485 決定1: 取り置きの1段目は含む worktree の head を読み、2段目(worker の `.git` が読めない)は ADR 0509 決定1 どおり記録の親で代用する
const stages = ["head", "recorded parent"] as const;

const treeFiles = (gitDir: string, tree: string) => git(gitDir, "ls-tree", "-r", "--name-only", tree).split("\n").filter(Boolean);

/** 入れ子の worktree の項目の書き手が `use` に渡す tree の file と `repos`。 */
const keptContents = (tree: string, gitDir: string, repos: string[]) => ({ files: treeFiles(gitDir, tree), repos });

/** ADR 0499 決定6: 隠れた宣言の検査が名指す path —— 各 fixture は入れ子の repo ごとに自分だけを隠す `.gitignore` を置き、検査が辿った repo を名指させる。 */
const checked = (checkout: string) => {
  const head = git(checkout, "rev-parse", "HEAD");
  return boardHiddenGitignores(checkout, checkout, { bases: [{ path: "", head }] });
};

const declarations = (repos: string[]) => repos.map((repo) => `${repo}/.gitignore`);

/** `excluded` は2段目が名指して外した path を受け取る。 */
function keepNested<T>(checkout: string, paths: string[], stage: (typeof stages)[number], read: (tree: string, gitDir: string, repos: string[]) => T, excluded: string[] = []) {
  const tip = git(checkout, "rev-parse", "HEAD");
  const deadline = Date.now() + 60_000;
  if (stage === "head") return boardWriteNestedTrees(checkout, [{ path: "", head: tip }], paths, checkout, deadline, read, new CopyBudget());
  const recordedEntries = git(checkout, "ls-tree", "-r", "-z", tip).split("\0").filter(Boolean);
  return boardWriteNestedTrees(checkout, [{ path: "", head: tip }], paths, checkout, deadline, read, new CopyBudget(), {
    recorded: { parent: tip, entries: recordedEntries },
    isLinkedWorktree: () => false,
    reportedExclusions: excluded,
    boardOnlyPaths: [],
  });
}

describe.each(stages)("the kept nested worktrees over the %s and the hidden declaration check", (stage) => {
  it("apply a nested repo's own rules only to its contents", async () => {
    const { path } = await makeWorkspace("nested-own-rules");
    write(path, "outer/.gitignore", ".gitignore\n");
    write(path, "outer/work.txt", "outer\n");
    write(path, "outer/inner/.gitignore", "*\n!visible.txt\n");
    write(path, "outer/inner/visible.txt", "visible\n");
    write(path, "outer/inner/hidden.txt", "hidden\n");
    initRepo(path, "outer");
    initRepo(path, "outer/inner");

    const { files, repos } = keepNested(path, ["outer"], stage, keptContents);
    expect({ files, repos }).toEqual({ files: ["outer/inner/visible.txt", "outer/work.txt"], repos: ["outer", "outer/inner"] });
    expect(checked(path)).toEqual(declarations(repos));
  });

  it("apply the parent's rules to the nested repo's contents and keep what they re-include", async () => {
    const { path } = await makeWorkspace("nested-parent-rules");
    write(path, "outer/.gitignore", "/.gitignore\ninner/**\n!inner/keep.txt\n!inner/.gitignore\n");
    write(path, "outer/inner/.gitignore", ".gitignore\n");
    write(path, "outer/inner/keep.txt", "keep\n");
    write(path, "outer/inner/visible.txt", "visible\n");
    initRepo(path, "outer");
    initRepo(path, "outer/inner");

    const { files, repos } = keepNested(path, ["outer"], stage, keptContents);
    expect({ files, repos }).toEqual({ files: ["outer/inner/keep.txt"], repos: ["outer", "outer/inner"] });
    expect(checked(path)).toEqual(declarations(repos));
  });

  it("leave out a nested repo the parent's directory rule ignores", async () => {
    const { path } = await makeWorkspace("nested-parent-dir-rule");
    write(path, "outer/.gitignore", "/.gitignore\ninner/\n");
    write(path, "outer/work.txt", "outer\n");
    write(path, "outer/inner/.gitignore", ".gitignore\n");
    write(path, "outer/inner/visible.txt", "visible\n");
    initRepo(path, "outer");
    initRepo(path, "outer/inner");

    const { files, repos } = keepNested(path, ["outer"], stage, keptContents);
    expect({ files, repos }).toEqual({ files: ["outer/work.txt"], repos: ["outer"] });
    expect(checked(path)).toEqual(declarations(repos));
  });

  it("leave out a nested repo a directory rule of the checkout root ignores", async () => {
    const { path } = await makeWorkspace("nested-root-dir-rule");
    write(path, ".gitignore", "outer/inner/\n");
    write(path, "outer/.gitignore", ".gitignore\n");
    write(path, "outer/work.txt", "outer\n");
    write(path, "outer/inner/.gitignore", ".gitignore\n");
    write(path, "outer/inner/visible.txt", "visible\n");
    initRepo(path, "outer");
    initRepo(path, "outer/inner");

    const { files, repos } = keepNested(path, ["outer"], stage, keptContents);
    expect({ files, repos }).toEqual({ files: ["outer/work.txt"], repos: ["outer"] });
    expect(checked(path)).toEqual(declarations(repos));
  });

  it.each(["populated", "left without its .git"])("leave a base gitlink's contents out when it is %s and do not count it as a nested repo", async (submodule) => {
    const { path } = await makeWorkspace("nested-base-gitlink");
    write(path, "outer/tracked.txt", "tracked\n");
    write(path, "outer/sub/module.txt", "module\n");
    initRepo(path, "outer/sub");
    git(join(path, "outer/sub"), "add", "module.txt");
    git(join(path, "outer/sub"), "commit", "-qm", "the submodule's commit");
    git(path, "add", "outer");
    git(path, "commit", "-qm", "a tracked dir holding a populated submodule");
    expect(git(path, "ls-tree", "HEAD", "outer/sub")).toMatch(/^160000 commit /);
    initRepo(path, "outer");
    if (submodule !== "populated") rmSync(join(path, "outer/sub/.git"), { recursive: true });
    write(path, "outer/.gitignore", ".gitignore\n");
    write(path, "outer/sub/.gitignore", ".gitignore\n");
    write(path, "outer/sub/work.txt", "work\n");
    const excluded: string[] = [];

    const { files, repos } = keepNested(path, ["outer"], stage, keptContents, excluded);
    expect({ files, repos }).toEqual({ files: ["outer/tracked.txt"], repos: ["outer"] });
    // ADR 0509 決定1: 2段目は外した記録の gitlink を名指す
    expect(excluded).toEqual(stage === "head" ? [] : ["outer/sub"]);
    expect(checked(path)).toEqual(declarations(repos));
  });

  it("read a symlinked .gitignore as no rules, as git does", async () => {
    const { path } = await makeWorkspace("nested-symlinked-rules");
    write(path, "outer/rules.txt", "x.txt\n");
    symlinkSync("rules.txt", join(path, "outer/.gitignore"));
    write(path, "outer/x.txt", "x\n");
    initRepo(path, "outer");

    expect(keepNested(path, ["outer"], stage, keptContents)).toEqual({ files: ["outer/.gitignore", "outer/rules.txt", "outer/x.txt"], repos: ["outer"] });
    expect(checked(path)).toEqual([]);
  });

  it("fail without handing over a tree when a parent rule reaching a nested repo cannot be read", async () => {
    const { path } = await makeWorkspace("nested-unreadable-rule");
    write(path, ".gitignore", "sub/.gitignore\n");
    write(path, "sub/.gitignore", "outer/inner/visible.txt\n");
    write(path, "sub/outer/work.txt", "outer\n");
    write(path, "sub/outer/inner/visible.txt", "ignored by the unreadable rule\n");
    initRepo(path, "sub/outer");
    initRepo(path, "sub/outer/inner");
    const rules = join(path, "sub/.gitignore");
    chmodSync(rules, 0o000);
    onTestFinished(() => chmodSync(rules, 0o600));
    const use = vi.fn();

    expect(() => keepNested(path, ["sub/outer"], stage, use)).toThrow(CheckoutUnreadableError);
    expect(use).not.toHaveBeenCalled();
    expect(() => checked(path)).toThrow(CheckoutUnreadableError);
  });
});

it("keeps the top level of the second stage reading an unreadable rule as no rules, as the first stage does", async () => {
  const { path } = await makeWorkspace("top-level-unreadable-rule");
  write(path, ".gitignore", "sub/.gitignore\n");
  write(path, "sub/.gitignore", "*.log\n");
  write(path, "sub/x.log", "log\n");
  const rules = join(path, "sub/.gitignore");
  chmodSync(rules, 0o000);
  onTestFinished(() => chmodSync(rules, 0o600));
  const recordedEntries = git(path, "ls-tree", "-r", "-z", "HEAD").split("\0").filter(Boolean);

  const recorded = { parent: git(path, "rev-parse", "HEAD"), entries: recordedEntries };
  const files = boardWriteWorktree(path, path, Date.now() + 60_000, recorded, (tree, gitDir) => treeFiles(gitDir, tree), { boardOnlyPaths: [], isLinkedWorktree: () => false }, new CopyBudget());
  expect(files).toContain("sub/x.log");
});
