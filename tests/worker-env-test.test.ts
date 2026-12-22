import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { workerTestEnv } from "../scripts/worker-env-test.js";
import { workerSpawnEnv } from "../src/claude-worker.js";
import { commandEnvPolicy, resolveCodexExecutable, workerEnv } from "../src/codex-worker.js";
import { tempDir } from "./temp-dir.js";

type Paths = Record<"TMPDIR" | "HOME" | "CODEX_HOME" | "CLAUDE_CONFIG_DIR" | "CLAUDE_ENV_FILE" | "GIT_CONFIG_GLOBAL", string>;

// ADR 0520 決定6: CI の job の env は worker の spawn の env を組む関数から取り、手で写さない
describe("workerTestEnv", () => {
  it("Codex は workerEnv を、spawnConfig と同じコマンドの env の方針を通した形で返す", async () => {
    const env = workerTestEnv("codex", await tempDir("tidepool-worker-env-"));
    const { TMPDIR, HOME, CODEX_HOME, GIT_CONFIG_GLOBAL } = env as Paths;
    const spawned = workerEnv(resolveCodexExecutable().executable, { codexHome: CODEX_HOME, home: "/unused" }, TMPDIR, GIT_CONFIG_GLOBAL);
    const { exclude, set } = commandEnvPolicy(TMPDIR);
    expect(env).toEqual({ ...Object.fromEntries(Object.entries(spawned).filter(([name]) => !exclude.includes(name))), ...set });
    expect(statSync(HOME).isDirectory()).toBe(true);
    expect(readFileSync(GIT_CONFIG_GLOBAL, "utf8")).toContain("[user]");
  });

  it("Claude は workerSpawnEnv を、コマンドが受け取る HOME(<task temp>/home)に替えた形で返す(ADR 0521 決定1)", async () => {
    const env = workerTestEnv("claude-code", await tempDir("tidepool-worker-env-"));
    const { TMPDIR, CLAUDE_CONFIG_DIR, CLAUDE_ENV_FILE, GIT_CONFIG_GLOBAL } = env as Paths;
    const spawned = workerSpawnEnv({ provider: "anthropic", model: "opus", moonshotApiKey: undefined }, TMPDIR, CLAUDE_CONFIG_DIR, CLAUDE_ENV_FILE, GIT_CONFIG_GLOBAL);
    expect(env).toEqual({ ...spawned, HOME: join(TMPDIR, "home") });
    expect(readdirSync(join(TMPDIR, "home"))).toEqual([]);
    expect(readFileSync(GIT_CONFIG_GLOBAL, "utf8")).toContain("[user]");
  });
});
