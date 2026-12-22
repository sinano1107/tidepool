import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { git } from "./harness.js";
import { FIXTURE_WORKSPACE } from "./registry-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** 別の process が読み込んだときの値 —— module は読み込んだ時点の env で path を決める。 */
async function reloadedFixtureWorkspace(): Promise<string> {
  vi.resetModules();
  return (await import("./registry-fixture.js")).FIXTURE_WORKSPACE;
}

it("既定の workspace はこの run の dir の下の、空の commit を持つ repo で、書き込みを拒む", () => {
  expect(dirname(FIXTURE_WORKSPACE)).toBe(process.env.TIDEPOOL_TEST_RUN_DIR);
  expect(git(FIXTURE_WORKSPACE, "ls-tree", "main")).toBe("");
  expect(() => writeFileSync(join(FIXTURE_WORKSPACE, "leak"), "")).toThrow("EACCES");
});

it("同じ run の別の pool は別の repo を持つ", async () => {
  vi.stubEnv("VITEST_POOL_ID", "another-pool");

  const other = await reloadedFixtureWorkspace();

  expect(other).not.toBe(FIXTURE_WORKSPACE);
  expect(git(other, "rev-parse", "--absolute-git-dir")).toBe(join(other, ".git"));
});

// preview(scripts/preview-settings.ts)は vitest の外から読み込む
it("vitest の run の外で読み込んでも例外にならず、repo を作らない", async () => {
  vi.stubEnv("TIDEPOOL_TEST_RUN_DIR", undefined);
  vi.stubEnv("VITEST_POOL_ID", undefined);

  expect(existsSync(await reloadedFixtureWorkspace())).toBe(false);
});
