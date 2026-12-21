// ADR 0520 決定6: worker の spawn の env の下で `npm test` を走らせる —— spawn の env が原因で落ちるテスト(#4881)を、env を変える PR の CI で落とす。
// 床(sandbox)は組まない。CI の job が harness ごとに走らせる:
//   node --import tsx scripts/worker-env-test.ts <codex|claude> [npm test に渡す引数...]
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerSpawnEnv } from "../src/claude-worker.js";
import { commandHome, HARNESS_ONLY_ENV, makeCommandHome, resolveCodexExecutable, workerEnv } from "../src/codex-worker.js";
import { removeTree } from "../src/remove-tree.js";
import { writeAgentGitConfig } from "../src/worker.js";

/** `dir` の下に task temp と身元の git config を作り、その harness の worker のコマンドが受け取る env を返す。 */
export function workerTestEnv(harness: "codex" | "claude", dir: string): NodeJS.ProcessEnv {
  const made = (name: string) => {
    const path = join(dir, name);
    mkdirSync(path);
    return path;
  };
  const taskTemp = made("temp");
  const gitConfig = writeAgentGitConfig(made("git"), "worker-env-test");
  if (harness === "claude") {
    // anthropic の認証は盤面の env の token の pass-through だけ —— テストは model を呼ばないので、無ければ鍵ごと載らないままでよい
    return workerSpawnEnv({ provider: "anthropic", model: "opus", moonshotApiKey: undefined }, taskTemp, made("claude-config"), gitConfig);
  }
  makeCommandHome(taskTemp);
  const env = workerEnv(resolveCodexExecutable().executable, { codexHome: made("codex-home"), home: made("home") }, taskTemp, gitConfig);
  // spawnConfig の shell_environment_policy の写し: コマンドには HARNESS_ONLY_ENV を戻さず(ADR 0465 決定2)、HOME は task temp の下(ADR 0518 決定1)
  for (const name of Object.keys(HARNESS_ONLY_ENV)) delete env[name];
  return { ...env, HOME: commandHome(taskTemp) };
}

if (process.argv[1] === import.meta.filename) {
  const [harness, ...args] = process.argv.slice(2);
  if (harness !== "codex" && harness !== "claude") throw new Error(`usage: worker-env-test.ts <codex|claude> [args...], got ${harness}`);
  // 盤面と同じく実体の path に作る(ADR 0257 決定2)
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "tidepool-worker-env-"));
  try {
    // npm は env の PATH で引く —— Codex の PATH の盤面の node の dir に npm も並ぶ
    const run = spawnSync("npm", ["test", "--", ...args], { env: workerTestEnv(harness, dir), stdio: "inherit" });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  } finally {
    // テストが temp に置く読みだけの fixture(tests/registry-fixture.ts)も、盤面の task temp と同じ消し方で消す
    removeTree(dir);
  }
}
