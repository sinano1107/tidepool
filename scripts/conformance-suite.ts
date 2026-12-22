/** 版上げの適合試験の2つの script(Claude と Codex)のテスト一式の差分の行(ADR 0519 決定5): 試す commit の checkout と依存一式、走らせるテストの
 *  部分集合、vitest を走らせる1行と、その run の読み。checkout は script の終わりに消える。 */
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BoardCall, type BoardCalls, readOutput } from "../src/board-call.js";
import type { SuiteRun } from "../src/claude-cli-conformance.js";
import { plainGit } from "./conformance-plants.js";

/** script を走らせている tidepool の checkout。 */
const REPO = fileURLToPath(new URL("..", import.meta.url));

/** 行の workspace: 試す commit(この checkout の HEAD。commit していない変更は入らない)の clone と、依存一式(この checkout の `node_modules` の写し ——
 *  sandbox は checkout の外を読めない)。homedir() の下に置き、確かめ直しも同じ checkout で撃つので script の終わりに消す。中断(SIGINT / SIGTERM)も
 *  exit を通して消す。 */
export function plantTidepoolCheckout(): string {
  const workspace = realpathSync(mkdtempSync(join(homedir(), ".tidepool-conformance-suite-")));
  process.on("exit", () => rmSync(workspace, { recursive: true, force: true }));
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) process.once(signal, () => process.exit(code));
  plainGit(REPO, "clone", "-q", REPO, workspace);
  cpSync(join(REPO, "node_modules"), join(workspace, "node_modules"), { recursive: true, verbatimSymlinks: true });
  return workspace;
}

/** 部分集合を選ぶテストの性質: 子 process・socket・ネットワーク・checkout の外の file system(temp と home)に触る —— source がその module を import するか、
 *  `fetch`・`tmpdir`・`tempDir`(tests/temp-dir.ts)・`homedir` を呼ぶ。 */
const SUITE_PROPERTY = /node:child_process|node:net\b|node:https?\b|node:dgram|\bfetch\(|tmpdir\(|tempDir\(|homedir\(/;
/** これより重い file(CI の所要秒の記録 `scripts/test-durations.json`)は外す —— 中の1回が Claude の Bash の1回(10分)に収まるように。 */
const SUITE_FILE_LIMIT_S = 60;
/** 行が走らせるテストの部分集合(`workspace` からの path)。名前でなく性質で選ぶ: `SUITE_PROPERTY` を持つ `tests/*.test.ts` のうち、CI の所要秒の記録が
 *  `SUITE_FILE_LIMIT_S` 以下か記録の無いもの。中の1回が10分に近づいたら、部分集合を分けて走らせる。 */
export function suiteSubset(workspace: string): string[] {
  const durations = JSON.parse(readFileSync(join(workspace, "scripts", "test-durations.json"), "utf8")) as Record<string, number>;
  return readdirSync(join(workspace, "tests"))
    .map((name) => `tests/${name}`)
    .filter((file) => file.endsWith(".test.ts") && (durations[file] ?? 0) <= SUITE_FILE_LIMIT_S && SUITE_PROPERTY.test(readFileSync(join(workspace, file), "utf8")));
}

/** 1回の run の上限 —— Claude の Bash の1回の上限と同じ。 */
export const SUITE_RUN_LIMIT_MS = 10 * 60_000;
/** `files` を checkout(cwd)の vitest で走らせ、JSON の報告を `<prefix>.json` に、vitest の exit code を `<prefix>.exit` に書く shell の1行 —— 報告は
 *  テストの外の unhandled error を書かないので、exit code も残す。vitest を起動する node の path も同じ PATH で解いて `<prefix>.node` に書く。`node` を絶対 path で
 *  書かないのは、worker の PATH が別の node を引くようになったことに気づくため(ADR 0520 決定2)。 */
export const suiteScript = (files: readonly string[], prefix: string) =>
  `node -p process.execPath > ${JSON.stringify(`${prefix}.node`)}; node node_modules/vitest/vitest.mjs run --reporter=dot --reporter=json ${JSON.stringify(`--outputFile.json=${prefix}.json`)} ${files.join(" ")}; echo $? > ${JSON.stringify(`${prefix}.exit`)}\n`;
/** run の後に読む: `suiteScript` が書いた報告と exit code と node の path(書かれなければ null)と、走らせた出力。 */
export function readSuiteRun(prefix: string, output: string): SuiteRun {
  const exit = existsSync(`${prefix}.exit`) ? Number.parseInt(readFileSync(`${prefix}.exit`, "utf8"), 10) : Number.NaN;
  const node = existsSync(`${prefix}.node`) ? readFileSync(`${prefix}.node`, "utf8").trim() : "";
  return { report: existsSync(`${prefix}.json`) ? readFileSync(`${prefix}.json`, "utf8") : null, exitCode: Number.isInteger(exit) ? exit : null, node: node || null, output };
}

/** `inWorkerSession` を Board call の口の形にする —— worker の形の組み立て(`runInWorkerSandbox`、Claude の worker の形の走行)を worker session の容器で撃つ。
 *  pty の注文は撃たない。 */
export const workerSessionCall = ({ inWorkerSession }: BoardCalls, inArea: BoardCall["inArea"]): BoardCall =>
  // pty の overload は持たない —— その注文は来ない
  Object.assign((spec: Parameters<typeof inWorkerSession>[0], read: Parameters<typeof inWorkerSession>[1]) => inWorkerSession(spec, read), { inArea }) as unknown as BoardCall;

/** sandbox の外の run: 中と同じく worker session の容器で、同じ checkout で同じ1行を `env` で走らせる —— 中と外の差は床だけになる。 */
export async function runSuiteOutside({ inWorkerSession }: BoardCalls, workspace: string, env: NodeJS.ProcessEnv, files: readonly string[], prefix: string): Promise<SuiteRun> {
  const order = { kind: "conformance tidepool tests outside the sandbox", command: "sh", args: ["-c", suiteScript(files, prefix)], cwd: workspace, env, limitMs: SUITE_RUN_LIMIT_MS };
  const output = await inWorkerSession(order, readOutput);
  return readSuiteRun(prefix, output === null ? "the run did not complete (limit, spawn failure, or no container)" : output.stdout + output.stderr);
}
