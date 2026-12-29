import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

// ADR 0427 決定6 の lint(no-plain-git-ref-read.grit)。外すファイルは biome.json の override の `includes` が決めるので、本物の設定と plugin を
// 一時ディレクトリへ写して、その除外ごと測る(先例 tests/git-spawn-point-lint.test.ts)
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
// worktree では node_modules が親ディレクトリにしか無いので、固定パスでなく Node の解決で bin を見つける
const biome = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");

let workdir: string | undefined;
afterEach(() => {
  if (workdir) rmSync(workdir, { recursive: true, force: true });
  workdir = undefined;
});

/** The lines of `source` the plugin reports, each once, in order. */
function reportedLines(path: string, source: string): string[] {
  workdir = mkdtempSync(join(tmpdir(), "plain-git-ref-read-lint-"));
  copyFileSync(join(repoRoot, "biome.json"), join(workdir, "biome.json"));
  for (const name of readdirSync(repoRoot).filter((n) => n.endsWith(".grit"))) copyFileSync(join(repoRoot, name), join(workdir, name));
  mkdirSync(join(workdir, path, ".."), { recursive: true });
  writeFileSync(join(workdir, path), source);

  const run = spawnSync(process.execPath, [biome, "lint", "--vcs-enabled=false", "--reporter=json", "--max-diagnostics=none", path], { cwd: workdir, encoding: "utf8" });
  // 起動失敗(ENOENT 等)や空の stdout は、JSON.parse の SyntaxError でなくここで理由つきで落とす
  expect(run.error, run.stderr).toBeUndefined();
  expect(run.stdout, `status ${run.status}, signal ${run.signal}: ${run.stderr}`).not.toBe("");
  const { diagnostics } = JSON.parse(run.stdout) as { diagnostics: { category: string; message: string; location: { start: { line: number } } }[] };
  const lines = source.split("\n");
  return diagnostics.filter((d) => d.category === "plugin" && d.message.includes("shared readers")).map((d) => lines[d.location.start.line - 1]!);
}

const READS = [
  'git(path, "rev-parse", "--verify", ref);',
  'git(path, "rev-parse", "HEAD");',
  "git(path, `rev-parse`, ref);",
  'git(path, "rev-parse", "--verify", `${ref}^{commit}`);',
  'git(path, "rev-parse", "--abbrev-ref", "HEAD");',
  'gitWithoutHistoryOverrides(path, "rev-parse", ref);',
  'workerRepoGit(path, "rev-parse", ref);',
  'workerRepoGitUntil(deadline, path, ["rev-parse", ref]);',
  'readGit(path, "rev-parse", ref);',
  'view(["rev-parse", ref]);',
  'runAuthedGit(call, ["show-ref", ref]);',
  'gitListing(path, ["for-each-ref"]);',
  'git(path, "show-ref", "--verify", ref);',
  'git(path, "reflog", "exists", ref);',
  'git(path, "symbolic-ref", "HEAD");',
  'git(path, "symbolic-ref", "--quiet", "HEAD");',
  'view(["symbolic-ref", "-q", "HEAD"]);',
  'git(path, "symbolic-ref", "HEAD", "--short");',
  'view(["symbolic-ref", "HEAD", "--short"]);',
  'git(path, "branch", "--list");',
  'gitListing(path, ["branch", "--list"]);',
  'workerRepoGitUntil(deadline, path, ["stash", "list"]);',
  'gitModule.runAuthedGit(call, ["tag"]);',
  'gitModule.git(path, "tag");',
  'const args = ["for-each-ref"];',
  'git(path, "fetch", from, "+refs/heads/*:refs/copies/*");',
  "const refspecs = [`+refs/heads/*:${COPIES}*`];",
  "git(path, `fetch`, from, `+${a ?? b}*:${c}*`);",
  "git(path, `fetch`, from, `+${a}*:${b ? c : d}*`);",
];

it("git の module の外で、どの口でも ref を素の git で読むか wildcard refspec で fetch すると、plugin が落とす", () => {
  expect(reportedLines("src/probe.ts", READS.join("\n"))).toEqual(READS);
});

it("囲む呼び出しが path を訊いていても、中で ref を読む呼び出しは落とす", () => {
  const nested = 'join(git(path, "rev-parse", "--show-toplevel"), git(path, "rev-parse", ref));';

  expect(reportedLines("src/probe.ts", nested)).toEqual([nested]);
});

it("path・repo の性質・object の形式・tree や sha を引く `rev-parse` と、symref の書き込みと、1つの ref の fetch は落とさない", () => {
  expect(reportedLines("src/probe.ts", [
    'git(path, "rev-parse", "--path-format=absolute", "--git-path", "objects");',
    'git(path, "rev-parse", "--show-toplevel");',
    'git(path, "rev-parse", "--git-dir");',
    'git(path, "rev-parse", "--absolute-git-dir");',
    'view(["rev-parse", "--absolute-git-dir"]);',
    'git(path, "rev-parse", "--shared-index-path");',
    'git(path, "rev-parse", "--is-shallow-repository");',
    'git(path, "rev-parse", "--show-object-format");',
    'git(path, "rev-parse", "--verify", `${sha}^{tree}`);',
    'git(path, "rev-parse", `${sha}^1`);',
    "readGit(path, \"rev-parse\", `--disambiguate=${prefix}`);",
    'git(path, "symbolic-ref", "HEAD", "refs/heads/main");',
    'git(path, "symbolic-ref", ref, target);',
    'view(["symbolic-ref", "HEAD", `refs/heads/${branch}`]);',
    'git(path, "fetch", from, `${sha}:refs/heads/${branch}`);',
    'pick(task, "branch");',
    'pick(task, ["branch", "tag"]);',
  ].join("\n"))).toEqual([]);
});

it.each([["共通の読み口を定義する git の module", "src/git.ts"], ["テスト", "tests/probe.test.ts"]])("%sの中の素の読みは落とさない", (_, path) => {
  expect(reportedLines(path, READS.join("\n"))).toEqual([]);
});
