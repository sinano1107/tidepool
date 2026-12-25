import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { git } from "../src/git.js";
import { commitToRegistry, RegistryPushFailedError } from "../src/registry-write.js";
import { shimGit } from "./harness.js";
import { makeRegistry, makeRemoteBackedRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

describe("commitToRegistry", () => {
  it("returns the base SHA without a commit when nothing changes", async () => {
    const dir = await makeRegistry();
    git(dir, "branch", "-M", "main");
    git(dir, "config", "status.showUntrackedFiles", "no");
    const base = git(dir, "rev-parse", "main");

    const landed = commitToRegistry(
      { dir, mode: "purely-local", homeId: TEST_BOARD_HOME },
      undefined,
      () => {},
      "no change",
    );

    expect(landed).toBe(base);
    expect(git(dir, "rev-parse", "main")).toBe(base);
  }, 15_000);

  it("lands a new file even when Git is configured to hide untracked files", async () => {
    const dir = await makeRegistry();
    git(dir, "branch", "-M", "main");
    git(dir, "config", "status.showUntrackedFiles", "no");
    const base = git(dir, "rev-parse", "main");

    const landed = commitToRegistry(
      { dir, mode: "purely-local", homeId: TEST_BOARD_HOME },
      undefined,
      (worktree) => writeFileSync(join(worktree, "new-file.txt"), "new content\n"),
      "add new file",
    );

    expect(landed).not.toBe(base);
    expect(git(dir, "rev-parse", "main")).toBe(landed);
    expect(git(dir, "show", `${landed}:new-file.txt`)).toBe("new content");
  }, 15_000);

  // ADR 0427 決定1: 着地の後なので拒まないが、読めない HEAD を「別の所に居る」と読んで黙らない
  it("着地の後に clone の HEAD を読めなければ、着地は成り立ち、作業ツリーを揃えなかったことを警告に出す", async () => {
    const dir = await makeRegistry();
    git(dir, "branch", "-M", "main");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    await shimGit({ fails: ["symbolic-ref", "fatal: unable to read HEAD"] });

    const landed = commitToRegistry(
      { dir, mode: "purely-local", homeId: TEST_BOARD_HOME },
      undefined,
      (worktree) => writeFileSync(join(worktree, "new-file.txt"), "new content\n"),
      "add new file",
    );

    expect(git(dir, "rev-parse", "main")).toBe(landed);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("checkout sync skipped"), expect.objectContaining({ message: expect.stringContaining("unable to read HEAD") }));
  }, 15_000);

  // ADR 0436 決定3・4: 扉の読みの後に base が動いても(create / clone の await の間)、別の家の registry には着地しない
  it.each([
    ["別の家を指す", "another-board-home"],
    ["無い", null],
  ] as const)("base の registry の印が%sと、着地せずに拒む —— remote の main も動かない", async (_case, mark) => {
    const { registryDir } = await makeRemoteBackedRegistry(mark);
    const base = git(registryDir, "rev-parse", "origin/main");

    expect(() =>
      commitToRegistry(
        { dir: registryDir, mode: "remote-backed", homeId: TEST_BOARD_HOME },
        undefined,
        (worktree) => writeFileSync(join(worktree, "new-file.txt"), "new content\n"),
        "add new file",
      ),
    ).toThrow(RegistryPushFailedError);
    expect(git(registryDir, "ls-remote", "origin", "main").split("\t")[0]).toBe(base);
  }, 15_000);
});
