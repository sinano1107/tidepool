import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isLightRun, killChildren } from "../scripts/test-lock.js";
import { tempDir } from "./temp-dir.js";

// 壁時計の上限が切れた run は、イベントループに戻らない worker も落とせなければ lock を手放したことにならない
it("killChildren は親の直下の子を SIGKILL で落とす —— 子を wait している親はそれで終われる", async () => {
  const parent = spawn("sh", ["-c", "sleep 60 & sleep 60 & wait"], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const exited = once(parent, "exit");

  killChildren(parent.pid!);

  await exited;
  expect(parent.exitCode ?? parent.signalCode).not.toBeNull();
});

// 引数は `vitest` より後ろの argv(`process.argv.slice(2)` 相当)
describe("isLightRun: 既存テストファイルちょうど1つの指定と文書のテストだけが lock を取らない", () => {
  it("引数なしの run は重い", () => {
    expect(isLightRun(["run"], {})).toBe(false);
  });

  it("既存テストファイル1つの run は軽い", () => {
    expect(isLightRun(["run", "tests/test-lock.test.ts"])).toBe(true);
  });

  it("既存テストファイル1つを -t で名前まで絞っても軽い", () => {
    expect(isLightRun(["run", "tests/test-lock.test.ts", "-t", "some name"])).toBe(true);
  });

  it("ファイルが2つなら重い", () => {
    expect(isLightRun(["run", "tests/test-lock.test.ts", "vitest.config.ts"], {})).toBe(false);
  });

  it("既存ファイルでない部分一致パターンは重い", () => {
    expect(isLightRun(["run", "test-lock"], {})).toBe(false);
  });

  it("scripts/test-documents.sh の run は、ファイルをいくつ並べても軽い", async () => {
    const dir = await tempDir("test-documents-");
    const script = "scripts/test-documents.sh";
    const vitest = "node_modules/.bin/vitest";
    for (const sub of ["scripts", "tests", "node_modules/.bin"]) mkdirSync(join(dir, sub), { recursive: true });
    cpSync(script, join(dir, script));
    for (const file of readFileSync(script, "utf8").match(/tests\/[\w-]+\.test\.ts/g)!) writeFileSync(join(dir, file), "");
    // vitest の代わりに、受け取った引数と env を JSON で返す
    writeFileSync(join(dir, vitest), `#!${process.execPath}\nconsole.log(JSON.stringify({ args: process.argv.slice(2), env: process.env }));\n`);
    chmodSync(join(dir, vitest), 0o755);
    const { TIDEPOOL_DOCUMENT_TESTS: _, ...env } = process.env;

    const run = JSON.parse(spawnSync("sh", [script], { cwd: dir, env, encoding: "utf8" }).stdout);

    expect(run.args.length).toBeGreaterThan(2);
    expect(isLightRun(run.args, run.env)).toBe(true);
    expect(isLightRun(run.args, env)).toBe(false);
  });
});
