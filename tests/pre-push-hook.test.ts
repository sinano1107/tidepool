import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "./temp-dir.js";

const ROOT = join(import.meta.dirname, "..");
const HOOK = ".githooks/pre-push";
const RUN_LISTED = "scripts/test-documents.sh";
const LISTED = readFileSync(join(ROOT, RUN_LISTED), "utf8").match(/tests\/[\w-]+\.test\.ts/g) ?? [];
const GLOSSARY_TEST = "tests/board-terms.test.ts";

// Stands in for vitest: records each run, and fails the listed files whose content says "broken".
const RUNNER = `#!/bin/sh
echo "GIT_DIR=$GIT_DIR" >> "$RUNNER_LOG"
[ "$1" = run ] && [ -d "$TMPDIR" ] || exit 2
shift
status=0
for file; do
  if grep -q broken "$file"; then echo "FAIL $file"; status=1; fi
done
exit $status
`;

function put(cwd: string, path: string, contents: string) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), contents);
}
function installPackages(checkout: string) {
  put(checkout, "node_modules/.bin/vitest", RUNNER);
  chmodSync(join(checkout, "node_modules/.bin/vitest"), 0o755);
}

/** A checkout whose first commit is already on the bare remote's main. A relative `tmpdir` is read from the checkout. */
async function fixture(tmpdir?: string) {
  const dir = await tempDir("pre-push-");
  const repo = join(dir, "repo");
  const remote = join(dir, "remote.git");
  const tmp = join(dir, "tmp");
  const log = join(dir, "runs.log");
  mkdirSync(repo);
  mkdirSync(tmp);
  const run = (cwd: string, ...args: string[]) =>
    spawnSync("git", args, {
      cwd, encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", TMPDIR: tmpdir ?? tmp, RUNNER_LOG: log },
    });
  const git = (cwd: string, ...args: string[]) => {
    const result = run(cwd, ...args);
    if (result.status !== 0) throw new Error(`${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const commit = (cwd: string, path: string, contents: string) => {
    put(cwd, path, contents);
    git(cwd, "add", path);
    git(cwd, "commit", "-qm", `change ${path}`);
  };
  // HEAD is not main, so the remote accepts deleting main
  git(dir, "init", "-q", "--bare", "-b", "trunk", remote);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Push test");
  git(repo, "config", "user.email", "push@example.test");
  git(repo, "remote", "add", "origin", remote);
  put(repo, ".gitignore", "node_modules\n");
  for (const file of LISTED) put(repo, file, "fine\n");
  for (const file of [HOOK, RUN_LISTED]) cpSync(join(ROOT, file), join(repo, file));
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "initial");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "config", "core.hooksPath", ".githooks");
  installPackages(repo);
  return {
    dir, repo, git, commit,
    /** Pushes, and checks that the hook left no temp dir behind whatever the outcome. */
    push: (cwd: string, ...args: string[]) => {
      const result = run(cwd, "push", "origin", ...args);
      expect(readdirSync(tmp)).toEqual([]);
      return result;
    },
    remoteMain: () => git(remote, "rev-parse", "main"),
    runs: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

describe("main への push の前に、文書を読むテストを送る commit で走らせる", () => {
  it("送る commit で落ちれば拒み、作業中の file の直しでは通さず、直しを commit すれば通す", async () => {
    const { repo, git, commit, push, remoteMain } = await fixture();
    const before = remoteMain();
    commit(repo, GLOSSARY_TEST, "broken\n");
    const refused = push(repo, "main");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(`FAIL ${GLOSSARY_TEST}`);
    expect(remoteMain()).toBe(before);

    put(repo, GLOSSARY_TEST, "fixed\n");
    expect(push(repo, "main").status).not.toBe(0);
    expect(remoteMain()).toBe(before);

    commit(repo, GLOSSARY_TEST, "fixed\n");
    expect(push(repo, "main").status).toBe(0);
    expect(remoteMain()).toBe(git(repo, "rev-parse", "HEAD"));
  }, 30_000);

  it.each([
    ["通った", "fixed\n", 0, ""],
    ["落ちた", "broken\n", 1, `FAIL ${GLOSSARY_TEST}`],
  ])("TMPDIR が相対 path でも、テストが%sあとに一時 dir を残さない", async (_name, contents, status, output) => {
    const { repo, commit, push } = await fixture("../tmp");
    commit(repo, GLOSSARY_TEST, contents);
    const result = push(repo, "main");
    expect(result.status).toBe(status);
    expect(result.stderr).toContain(output);
  }, 30_000);

  it.each([
    ["別の branch への push", ["main:topic"]],
    ["main の削除", ["--delete", "main"]],
  ])("%s ではテストを走らせずに通す", async (_name, args) => {
    const { repo, commit, push, runs } = await fixture();
    commit(repo, GLOSSARY_TEST, "broken\n");
    expect(push(repo, ...args).status).toBe(0);
    expect(runs()).toEqual([]);
  }, 30_000);

  it("linked worktree からの push は、hook が main checkout のものでも、その worktree の commit を push 元の repo の外で試す", async () => {
    const { dir, repo, git, commit, push, remoteMain, runs } = await fixture();
    git(repo, "config", "core.hooksPath", join(repo, ".githooks"));
    const linked = join(dir, "linked");
    git(repo, "worktree", "add", "-qb", "linked", linked);
    installPackages(linked);
    commit(repo, GLOSSARY_TEST, "broken\n");
    commit(linked, "GLOSSARY.md", "a new term\n");
    expect(push(linked, "linked:main").status).toBe(0);
    expect(remoteMain()).toBe(git(linked, "rev-parse", "HEAD"));
    expect(runs()).toEqual(["GIT_DIR="]);

    commit(linked, GLOSSARY_TEST, "broken\n");
    expect(push(linked, "linked:main").status).not.toBe(0);
  }, 30_000);

  it("一覧の file が送る commit に無ければ、名前を出して拒む", async () => {
    const { repo, git, push, remoteMain, runs } = await fixture();
    const before = remoteMain();
    git(repo, "mv", GLOSSARY_TEST, "tests/renamed.test.ts");
    git(repo, "commit", "-qm", "rename");
    const refused = push(repo, "main");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(`missing from this commit: ${GLOSSARY_TEST}`);
    expect(remoteMain()).toBe(before);
    expect(runs()).toEqual([]);
  }, 30_000);

  it("依存の package が無い checkout からは、npm ci を案内して拒む", async () => {
    const { repo, commit, push, remoteMain } = await fixture();
    const before = remoteMain();
    rmSync(join(repo, "node_modules"), { recursive: true });
    commit(repo, "GLOSSARY.md", "a new term\n");
    const refused = push(repo, "main");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("npm ci");
    expect(remoteMain()).toBe(before);
  }, 30_000);
});
