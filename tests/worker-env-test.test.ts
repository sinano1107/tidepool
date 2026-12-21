import { readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { workerTestEnv } from "../scripts/worker-env-test.js";
import { workerSpawnEnv } from "../src/claude-worker.js";
import { commandHome, resolveCodexExecutable, workerEnv } from "../src/codex-worker.js";
import { tempDir } from "./temp-dir.js";

type Paths = Record<"TMPDIR" | "HOME" | "CODEX_HOME" | "CLAUDE_CONFIG_DIR" | "GIT_CONFIG_GLOBAL", string>;

// ADR 0520 決定6: CI の job の env は worker の spawn の env を組む関数から取り、手で写さない
describe("workerTestEnv", () => {
  it("Codex は workerEnv を、worker のコマンドが受け取る形(GIT_DIR を外し、HOME はコマンドの HOME)で返す", async () => {
    const env = workerTestEnv("codex", await tempDir("tidepool-worker-env-"));
    const { TMPDIR, HOME, CODEX_HOME, GIT_CONFIG_GLOBAL } = env as Paths;
    const { GIT_DIR: _, ...spawned } = workerEnv(resolveCodexExecutable().executable, { codexHome: CODEX_HOME, home: "/unused" }, TMPDIR, GIT_CONFIG_GLOBAL);
    expect(env).toEqual({ ...spawned, HOME: commandHome(TMPDIR) });
    expect(statSync(HOME).isDirectory()).toBe(true);
    expect(readFileSync(GIT_CONFIG_GLOBAL, "utf8")).toContain("[user]");
  });

  it("Claude は workerSpawnEnv を返す", async () => {
    const env = workerTestEnv("claude", await tempDir("tidepool-worker-env-"));
    const { TMPDIR, CLAUDE_CONFIG_DIR, GIT_CONFIG_GLOBAL } = env as Paths;
    expect(env).toEqual(workerSpawnEnv({ provider: "anthropic", model: "opus", moonshotApiKey: undefined }, TMPDIR, CLAUDE_CONFIG_DIR, GIT_CONFIG_GLOBAL));
    expect(statSync(TMPDIR).isDirectory()).toBe(true);
    expect(readFileSync(GIT_CONFIG_GLOBAL, "utf8")).toContain("[user]");
  });
});
