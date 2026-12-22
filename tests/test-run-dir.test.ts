import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import makeTestRunDir from "../scripts/test-run-dir.js";
import { tempDir } from "./temp-dir.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

// 入れ子の run(repo-location-git-env.test.ts の子)は親の env を受け継ぐ —— 使い回すと、子の後始末が親の fixture を消す
it("run の dir は受け継いだ値を使い回さず新しく作り、後始末は読み取り専用の中身ごと自分の dir だけを消す", async () => {
  const inherited = await tempDir("tidepool-inherited-run-");
  vi.stubEnv("TIDEPOOL_TEST_RUN_DIR", inherited);

  const teardown = makeTestRunDir();
  const own = process.env.TIDEPOOL_TEST_RUN_DIR!;
  expect(own).not.toBe(inherited);
  const fixture = join(own, "fixture");
  mkdirSync(fixture);
  writeFileSync(join(fixture, "file"), "");
  chmodSync(fixture, 0o555);

  teardown();

  expect(existsSync(own)).toBe(false);
  expect(existsSync(inherited)).toBe(true);
});
