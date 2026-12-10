import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

// ADR 0486 決定2 の lint(no-recursive-rm-outside-remove-tree.grit)。外すファイルは biome.json の override の `includes` が決めるので、
// 本物の設定と plugin を一時ディレクトリへ写して、その除外ごと測る(先例 tests/git-spawn-point-lint.test.ts)
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
// worktree では node_modules が親ディレクトリにしか無いので、固定パスでなく Node の解決で bin を見つける
const biome = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");

let workdir: string | undefined;
afterEach(() => {
  if (workdir) rmSync(workdir, { recursive: true, force: true });
  workdir = undefined;
});

function lintedMessages(path: string, source: string): string[] {
  workdir = mkdtempSync(join(tmpdir(), "remove-tree-lint-"));
  copyFileSync(join(repoRoot, "biome.json"), join(workdir, "biome.json"));
  for (const name of readdirSync(repoRoot).filter((n) => n.endsWith(".grit"))) copyFileSync(join(repoRoot, name), join(workdir, name));
  mkdirSync(join(workdir, "src"));
  writeFileSync(join(workdir, path), source);

  const run = spawnSync(process.execPath, [biome, "lint", "--vcs-enabled=false", "--reporter=json", path], { cwd: workdir, encoding: "utf8" });
  // 起動失敗(ENOENT 等)や空の stdout は、JSON.parse の SyntaxError でなくここで理由つきで落とす
  expect(run.error, run.stderr).toBeUndefined();
  expect(run.stdout, `status ${run.status}, signal ${run.signal}: ${run.stderr}`).not.toBe("");
  const report = JSON.parse(run.stdout) as { diagnostics: { category: string; message: string }[] };
  return report.diagnostics.filter((d) => d.category === "plugin").map((d) => d.message);
}

const direct = 'import { rmSync } from "node:fs";\nexport const drop = (dir: string) => rmSync(dir, { recursive: true, force: true });\n';

it.each([
  ["rmSync", direct],
  ["改行で分けた option の rmSync", 'import { rmSync } from "node:fs";\nexport const drop = (dir: string) =>\n  rmSync(dir, {\n    force: true,\n    recursive: true,\n    maxRetries: 3,\n  });\n'],
  ["callback を渡す rm", 'import { rm } from "node:fs";\nexport const drop = (dir: string) => rm(dir, { recursive: true, force: true }, () => {});\n'],
  ["fs/promises の rm",'import { rm } from "node:fs/promises";\nexport const drop = (dir: string) => rm(dir, { recursive: true, force: true });\n'],
  ["namespace 越しの rmSync", 'import * as fs from "node:fs";\nexport const drop = (dir: string) => fs.rmSync(dir, { recursive: true });\n'],
  ["fs.promises の rm", 'import * as fs from "node:fs";\nexport const drop = (dir: string) => fs.promises.rm(dir, { recursive: true });\n'],
])("削除の手の module の外で木を %s で消すと、plugin が落とす", (_how, source) => {
  expect(lintedMessages("src/probe.ts", source)).toEqual([expect.stringContaining("removeTree")]);
});

it("削除の手の module(src/remove-tree.ts)の中で木を消しても落とさない", () => {
  expect(lintedMessages("src/remove-tree.ts", direct)).toEqual([]);
});

it.each([
  ["option の無い rmSync", 'import { rmSync } from "node:fs";\nexport const drop = (file: string) => rmSync(file);\n'],
  ["force だけの rmSync", 'import { rmSync } from "node:fs";\nexport const drop = (file: string) => rmSync(file, { force: true });\n'],
  ["force だけの rm", 'import { rm } from "node:fs/promises";\nexport const drop = (file: string) => rm(file, { force: true });\n'],
])("ファイルを消す %s は落とさない", (_how, source) => {
  expect(lintedMessages("src/probe.ts", source)).toEqual([]);
});
