import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { boardHiddenGitignores, CheckoutUnreadableError } from "../src/git.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const write = (root: string, path: string, contents: string) => {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
};

it("names a self-hidden declaration, including a venv, unless a recorded declaration already ignores its directory", async () => {
  const { path } = await makeWorkspace("hidden-gitignore");
  write(path, ".gitignore", "recorded/\n");
  git(path, "add", ".gitignore");
  git(path, "commit", "-qm", "record the ignore");
  const tip = git(path, "rev-parse", "HEAD");
  for (const dir of [".venv", "foo", "recorded"]) {
    write(path, `${dir}/.gitignore`, "*\n");
    write(path, `${dir}/notes.txt`, "ignored work\n");
  }

  expect(boardHiddenGitignores(path, path, { trees: [{ sha: tip }], bases: [{ path: "", head: tip }] })).toEqual([".venv/.gitignore", "foo/.gitignore"]);
});

it("uses nested worktrees through the board view and skips repos under an already hidden directory", async () => {
  const { path } = await makeWorkspace("hidden-nested-gitignore");
  const tip = git(path, "rev-parse", "HEAD");
  write(path, "nested/.gitignore", ".gitignore\nnotes.txt\n");
  git(join(path, "nested"), "init", "--quiet");
  git(join(path, "nested"), "add", "-f", ".gitignore");
  git(join(path, "nested"), "commit", "-qm", "nested HEAD does not count as the release record");
  write(path, "nested/.git/info/exclude", "deeper/\n");
  write(path, "nested/deeper/.gitignore", "*\n");
  git(join(path, "nested/deeper"), "init", "--quiet");
  write(path, "outer/.gitignore", "*\n");
  write(path, "outer/nested/.gitignore", "*\n");
  git(join(path, "outer/nested"), "init", "--quiet");

  expect(boardHiddenGitignores(path, path, { trees: [{ sha: tip }], bases: [{ path: "", head: tip }] })).toEqual(["nested/.gitignore", "nested/deeper/.gitignore", "outer/.gitignore"]);
});

it("honors an inherited rule that already ignores a directory within a nested repo", async () => {
  const { path } = await makeWorkspace("inherited-nested-ignore");
  write(path, ".gitignore", "/nested/excluded/\n");
  git(path, "add", ".gitignore");
  git(path, "commit", "-qm", "record the inherited rule");
  const tip = git(path, "rev-parse", "HEAD");
  write(path, "nested/excluded/.gitignore", "*\n");
  write(path, "nested/visible/.gitignore", "*\n");
  git(join(path, "nested"), "init", "--quiet");

  expect(boardHiddenGitignores(path, path, { trees: [{ sha: tip }], bases: [{ path: "", head: tip }] })).toEqual(["nested/visible/.gitignore"]);
});

it("keeps relative path spelling and reads a child directory left visible by a partial rule", async () => {
  const { path } = await makeWorkspace("partial-hidden-gitignore");
  const tip = git(path, "rev-parse", "HEAD");
  const dir = ":(glob)space\twith\nnewline";
  write(path, `${dir}/.gitignore`, ".gitignore\nsecret.txt\nexcluded/\n");
  write(path, `${dir}/secret.txt`, "hidden\n");
  write(path, `${dir}/excluded/.gitignore`, "*\n");
  write(path, `${dir}/visible/.gitignore`, "*\n");
  write(path, "visible/.gitignore", "child/.gitignore\n");
  write(path, "visible/child/.gitignore", "notes.txt\n");

  expect(boardHiddenGitignores(path, path, { trees: [{ sha: tip }], bases: [{ path: "", head: tip }] })).toEqual([`${dir}/.gitignore`, `${dir}/visible/.gitignore`]);
});

it("reports an unreadable ignore file even when Git exits successfully after warning", async () => {
  const { path } = await makeWorkspace("unreadable-hidden-gitignore");
  const tip = git(path, "rev-parse", "HEAD");
  write(path, "blocked/.gitignore", "*\n");
  const blocked = join(path, "blocked", ".gitignore");
  chmodSync(blocked, 0o000);
  onTestFinished(() => chmodSync(blocked, 0o600));

  expect(() => boardHiddenGitignores(path, path, { trees: [{ sha: tip }], bases: [{ path: "", head: tip }] })).toThrow(CheckoutUnreadableError);
});
