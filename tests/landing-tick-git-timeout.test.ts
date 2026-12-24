import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { GIT_FIXTURE_TEST_TIMEOUT } from "./harness.js";
import { finish, mergeQuestions, openPushedPr, promotionFailures, readOnNextTick } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// The git time limit (ADR 0357) in the auto-merge tick's reference check. A file of its own: the short limit holds for every git in the file.
vi.mock("../src/worker-tree-git-timeout.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/worker-tree-git-timeout.js")>(),
  WORKER_TREE_GIT_TIMEOUT_MS: 1000,
}));
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// Copied behaviour: #3946 decides the cell (src/failure-table.ts)
it("merge の直前の履歴の検査が git の上限を超えれば、昇格失敗の question を1枚だけ立て、merge せずキューに残す", async () => {
  const { db, clock, work, landing, github } = await openPushedPr("references-timeout", "auto_if_ci_green");
  finish(db, clock, work);
  const bin = await tempDir("tidepool-git-slow-references-");
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" log --no-show-signature "*) exec sleep 30;; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  onTestFinished(() => void vi.unstubAllEnvs());

  await landing.tick("auto_merge");
  expect(await readOnNextTick(landing, github)).toEqual([1]);

  expect(promotionFailures(db, work.id).map(({ purpose }) => purpose)).toEqual([expect.stringContaining("did not finish within 1 s")]);
  expect(promotionFailures(db, work.id)[0]!.purpose).toContain("Could not inspect PR #1's head");
  expect(mergeQuestions(db)).toEqual([]);
  expect(github.merged).toEqual([]);
});
