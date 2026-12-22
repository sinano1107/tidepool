// ADR 0520 決定6: worker の spawn の env の下で `npm test` を走らせる —— spawn の env が原因で落ちるテスト(#4881)を、env を変える PR の CI で落とす。
// 床(sandbox)は組まない。CI の job が harness ごとに走らせる:
//   node --import tsx scripts/worker-env-test.ts <codex|claude-code> [npm test に渡す引数...]
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareClaudeCommandHome, workerSpawnEnv } from "../src/claude-worker.js";
import { commandEnvPolicy, resolveCodexExecutable, workerEnv } from "../src/codex-worker.js";
import type { Harness } from "../src/registry.js";
import { removeTree } from "../src/remove-tree.js";
import { commandHome, makeCommandHome, writeAgentGitConfig } from "../src/worker.js";

/** `dir` の下に task temp と身元の git config を作り、その harness の worker のコマンドが受け取る env を返す。 */
export function workerTestEnv(harness: Harness, dir: string): NodeJS.ProcessEnv {
  const made = (name: string) => {
    const path = join(dir, name);
    mkdirSync(path);
    return path;
  };
  const taskTemp = made("temp");
  const gitConfig = writeAgentGitConfig(made("git"), "worker-env-test");
  if (harness === "claude-code") {
    // anthropic の認証は盤面の env の token の pass-through だけ —— テストは model を呼ばないので、無ければ鍵ごと載らないままでよい
    const configDir = made("claude-config");
    const env = workerSpawnEnv({ provider: "anthropic", model: "opus", moonshotApiKey: undefined }, taskTemp, configDir, prepareClaudeCommandHome(taskTemp, configDir), gitConfig);
    // ADR 0521 決定1: コマンドが受け取る形 —— CLI が CLAUDE_ENV_FILE のファイルをコマンドの前に足して替える
    return { ...env, HOME: commandHome(taskTemp) };
  }
  makeCommandHome(taskTemp);
  const env = workerEnv(resolveCodexExecutable().executable, { codexHome: made("codex-home"), home: made("home") }, taskTemp, gitConfig);
  // コマンドが受け取る形 —— spawnConfig が shell_environment_policy に書くのと同じ方針
  const { exclude, set } = commandEnvPolicy(taskTemp);
  for (const name of exclude) delete env[name];
  return { ...env, ...set };
}

if (process.argv[1] === import.meta.filename) {
  const [harness, ...args] = process.argv.slice(2);
  if (harness !== "codex" && harness !== "claude-code") throw new Error(`usage: worker-env-test.ts <codex|claude-code> [args...], got ${harness}`);
  const dir = mkdtempSync(join(tmpdir(), "tidepool-worker-env-"));
  try {
    // npm は env の PATH で引く —— Codex は道具立ての node の dir(CI の job が install-toolchain-node.sh で入れておく)、Claude は受け継いだ PATH の先頭の npm
    const run = spawnSync("npm", ["test", "--", ...args], { env: workerTestEnv(harness, dir), stdio: "inherit" });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  } finally {
    // テストが temp に置く読みだけの fixture(tests/registry-fixture.ts)も、盤面の task temp と同じ消し方で消す
    removeTree(dir);
  }
}
