import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// ADR 0429 決定1・4 の lint(no-unread-stop-root-question.grit)。当てるファイルは biome.json の override の `includes` が決めるので、
// 本物の設定と plugin を一時ディレクトリへ写して測る(先例 tests/remove-tree-lint.test.ts)
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
// worktree では node_modules が親ディレクトリにしか無いので、固定パスでなく Node の解決で bin を見つける
const biome = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");

let workdir: string | undefined;
afterEach(() => {
  if (workdir) rmSync(workdir, { recursive: true, force: true });
  workdir = undefined;
});

function lintedMessages(source: string): string[] {
  workdir = mkdtempSync(join(tmpdir(), "no-unread-stop-root-question-"));
  copyFileSync(join(repoRoot, "biome.json"), join(workdir, "biome.json"));
  for (const name of readdirSync(repoRoot).filter((n) => n.endsWith(".grit"))) copyFileSync(join(repoRoot, name), join(workdir, name));
  mkdirSync(join(workdir, "src"));
  writeFileSync(join(workdir, "src/landing.ts"), source);

  const run = spawnSync(process.execPath, [biome, "lint", "--vcs-enabled=false", "--reporter=json", "src/landing.ts"], { cwd: workdir, encoding: "utf8" });
  // 起動失敗(ENOENT 等)や空の stdout は、JSON.parse の SyntaxError でなくここで理由つきで落とす
  expect(run.error, run.stderr).toBeUndefined();
  expect(run.stdout, `status ${run.status}, signal ${run.signal}: ${run.stderr}`).not.toBe("");
  const report = JSON.parse(run.stdout) as { diagnostics: { category: string; message: string }[] };
  return report.diagnostics.filter((d) => d.category === "plugin").map((d) => d.message);
}

it.each([
  "registerPrPromotionQuestion", "registerPrPromotionFailureQuestion", "registerLocalMergeQuestion", "registerMergeQuestion", "recordPrOpened", "refuseUnaskedHead", "askMerge",
])("収束が根の止まりを読まずに %s で根に question を書くと、plugin が落とす", (writer) => {
  expect(lintedMessages(`export const land = () => {\n  ${writer}(deps.db, task);\n};\n`)).toEqual([expect.stringContaining("writeUnlessStopped")]);
});

it.each([
  ["writeUnlessStopped", "writeUnlessStopped(task.id, name, () => deps.db.transaction(() => { recordPrOpened(deps.db, task); })())"],
  ["writeOutsideQuestion", "writeOutsideQuestion(workspace, task, 1, (now) => askMerge(deps.db, workspace, task, 1, now))"],
  ["stopOrAsk", "stopOrAsk(task.id, name, false, () => registerPrPromotionFailureQuestion(deps.db, task, message))"],
  ["writeUnlessStopped の block の callback", "writeUnlessStopped(task.id, name, () => { if (due) askMerge(deps.db, task); })"],
])("止まりを読む口 %s に渡した書き手は落とさない", (_, call) => {
  expect(lintedMessages(`export const land = async () => ${call};\n`)).toEqual([]);
});

// ADR 0429 決定1: 口の引数の中にあるだけでは足りない —— 止まりを読んだ後の同じ同期区間で書くのは、口に渡した同期の callback だけ
describe.each([
  ["writeUnlessStopped", "task.id, name"],
  ["writeOutsideQuestion", "workspace, task, 1"],
  ["stopOrAsk", "task.id, name, false"],
])("止まりを読む口 %s", (guard, args) => {
  it.each([
    ["止まりを読む前に評価される引数", "askMerge(deps.db, task)"],
    ["await を挟める async の callback", "async () => { await read(); askMerge(deps.db, task); }"],
    ["callback の中から後で呼ばれる関数", "() => { setImmediate(() => askMerge(deps.db, task)); }"],
    ["callback が返す関数", "() => () => askMerge(deps.db, task)"],
    ["callback の中の async の関数", "() => { void (async () => { await read(); askMerge(deps.db, task); })(); }"],
    ["callback の中の async の function", "() => { async function later() { await read(); askMerge(deps.db, task); } void later(); }"],
    ["async の transaction の callback", "() => deps.db.transaction(async () => { await read(); askMerge(deps.db, task); })()"],
    ["その場で走らせない transaction", "() => deps.db.transaction(() => askMerge(deps.db, task))"],
    ["callback より前に走る transaction", "deps.db.transaction(() => askMerge(deps.db, task))()"],
  ])("%s で書くと、plugin が落とす", (_, write) => {
    expect(lintedMessages(`export const land = async () => ${guard}(${args}, ${write});\n`)).toEqual([expect.stringContaining("writeUnlessStopped")]);
  });
});
