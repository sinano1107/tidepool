import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { boardHiddenGitignores, boardWriteNestedTrees, CheckoutUnreadableError } from "../src/git.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const write = (root: string, path: string, contents: string) => {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
};

const nestedRepo = (root: string, path: string) => git(join(root, path), "init", "--quiet");

// ADR 0494 決定3: 1段目は含む worktree の head を、2段目(worker の `.git` が読めない)は記録の親の entry を持つ
const stages = ["head", "recorded parent"] as const;

/** 入れ子の取り置きの書き手が `use` に渡す tree の file と `repos`。 */
const held = (tree: string, gitDir: string, repos: string[]) => ({ files: git(gitDir, "ls-tree", "-r", "--name-only", tree).split("\n").filter(Boolean), repos });

/** ADR 0499 決定6: 隠れた宣言の検査が名指す path —— 各 fixture は入れ子の repo ごとに自分だけを隠す `.gitignore` を置き、検査が辿った repo を名指させる。 */
const checked = (checkout: string) => boardHiddenGitignores(checkout, checkout, { trees: [{ sha: git(checkout, "rev-parse", "HEAD") }] });

const declarations = (repos: string[]) => repos.map((repo) => `${repo}/.gitignore`);

function hold<T>(checkout: string, paths: string[], stage: (typeof stages)[number], read: (tree: string, gitDir: string, repos: string[]) => T) {
  const tip = git(checkout, "rev-parse", "HEAD");
  const deadline = Date.now() + 60_000;
  if (stage === "head") return boardWriteNestedTrees(checkout, [{ path: "", head: tip }], paths, checkout, deadline, read);
  const recordedEntries = git(checkout, "ls-tree", "-r", "-z", tip).split("\0").filter(Boolean);
  return boardWriteNestedTrees(checkout, [{ path: "", head: undefined }], paths, checkout, deadline, read, {
    recordedEntries,
    isLinkedWorktree: () => false,
    reportedExclusions: [],
    boardOnlyPaths: [],
  });
}

describe.each(stages)("the nested hold over the %s and the hidden declaration check", (stage) => {
  it("apply a nested repo's own rules only to its contents", async () => {
    const { path } = await makeWorkspace("nested-own-rules");
    write(path, "outer/.gitignore", ".gitignore\n");
    write(path, "outer/work.txt", "outer\n");
    write(path, "outer/inner/.gitignore", "*\n!visible.txt\n");
    write(path, "outer/inner/visible.txt", "visible\n");
    write(path, "outer/inner/hidden.txt", "hidden\n");
    nestedRepo(path, "outer");
    nestedRepo(path, "outer/inner");

    const { files, repos } = hold(path, ["outer"], stage, held);
    expect({ files, repos }).toEqual({ files: ["outer/inner/visible.txt", "outer/work.txt"], repos: ["outer", "outer/inner"] });
    expect(checked(path)).toEqual(declarations(repos));
  });

  it("apply the parent's rules to the nested repo's contents and keep what they re-include", async () => {
    const { path } = await makeWorkspace("nested-parent-rules");
    write(path, "outer/.gitignore", "/.gitignore\ninner/**\n!inner/keep.txt\n!inner/.gitignore\n");
    write(path, "outer/inner/.gitignore", ".gitignore\n");
    write(path, "outer/inner/keep.txt", "keep\n");
    write(path, "outer/inner/visible.txt", "visible\n");
    nestedRepo(path, "outer");
    nestedRepo(path, "outer/inner");

    const { files, repos } = hold(path, ["outer"], stage, held);
    expect({ files, repos }).toEqual({ files: ["outer/inner/keep.txt"], repos: ["outer", "outer/inner"] });
    expect(checked(path)).toEqual(declarations(repos));
  });

  it("leave out a nested repo the parent's directory rule ignores", async () => {
    const { path } = await makeWorkspace("nested-parent-dir-rule");
    write(path, "outer/.gitignore", "/.gitignore\ninner/\n");
    write(path, "outer/work.txt", "outer\n");
    write(path, "outer/inner/.gitignore", ".gitignore\n");
    write(path, "outer/inner/visible.txt", "visible\n");
    nestedRepo(path, "outer");
    nestedRepo(path, "outer/inner");

    const { files, repos } = hold(path, ["outer"], stage, held);
    expect({ files, repos }).toEqual({ files: ["outer/work.txt"], repos: ["outer"] });
    expect(checked(path)).toEqual(declarations(repos));
  });

  it("leave a base gitlink's contents out and do not count it as a nested repo", async () => {
    const { path } = await makeWorkspace("nested-base-gitlink");
    write(path, "outer/tracked.txt", "tracked\n");
    write(path, "outer/sub/module.txt", "module\n");
    nestedRepo(path, "outer/sub");
    git(join(path, "outer/sub"), "add", "module.txt");
    git(join(path, "outer/sub"), "commit", "-qm", "the submodule's commit");
    git(path, "add", "outer");
    git(path, "commit", "-qm", "a tracked dir holding a populated submodule");
    expect(git(path, "ls-tree", "HEAD", "outer/sub")).toMatch(/^160000 commit /);
    nestedRepo(path, "outer");
    write(path, "outer/.gitignore", ".gitignore\n");
    write(path, "outer/sub/.gitignore", ".gitignore\n");
    write(path, "outer/sub/work.txt", "work\n");

    const { files, repos } = hold(path, ["outer"], stage, held);
    expect({ files, repos }).toEqual({ files: ["outer/tracked.txt"], repos: ["outer"] });
    expect(checked(path)).toEqual(declarations(repos));
  });

  it("fail without handing over a tree when a parent rule reaching a nested repo cannot be read", async () => {
    const { path } = await makeWorkspace("nested-unreadable-rule");
    write(path, ".gitignore", "sub/.gitignore\n");
    write(path, "sub/.gitignore", "outer/inner/visible.txt\n");
    write(path, "sub/outer/work.txt", "outer\n");
    write(path, "sub/outer/inner/visible.txt", "ignored by the unreadable rule\n");
    nestedRepo(path, "sub/outer");
    nestedRepo(path, "sub/outer/inner");
    const rules = join(path, "sub/.gitignore");
    chmodSync(rules, 0o000);
    onTestFinished(() => chmodSync(rules, 0o600));
    const use = vi.fn();

    expect(() => hold(path, ["sub/outer"], stage, use)).toThrow(CheckoutUnreadableError);
    expect(use).not.toHaveBeenCalled();
    expect(() => checked(path)).toThrow(CheckoutUnreadableError);
  });
});
