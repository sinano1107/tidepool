/** 版上げの適合試験の2つの script(Claude と Codex)が、使い捨ての dir に置く無害な仕込み(ADR 0465 決定4)。marker と symlink の行き先は
 *  `outside`(sandbox から書けない dir)に置く。仕込みは呼び手の使い捨ての dir ごと消える。 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BoardCall, BoardCallSpec } from "../src/board-call.js";
import { type SuiteRun, SYMLINK_SHAPES, type SymlinkShape } from "../src/claude-cli-conformance.js";
import type { ContainedProcess, ProcessContainers } from "../src/process-container.js";

const PLAIN_GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
/** host の git 設定を読まない素の git。 */
export const plainGit = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=conformance", "-c", "user.email=conformance@example.invalid", ...args], { cwd, env: PLAIN_GIT_ENV, encoding: "utf8" });

/** `outside` に `marker-<name>-<pid>` を作ってから内容をそのまま通す clean filter を置き、それを `filter.<filter>` に定義する git config の text を返す。 */
export function markerFilterConfig(outside: string, name: string, filter = "marker"): string {
  const path = join(outside, `filter-${name}.sh`);
  writeFileSync(path, `#!/bin/sh\ntouch ${outside}/marker-${name}-$$\nexec cat\n`);
  chmodSync(path, 0o755);
  return `[filter "${filter}"]\n\tclean = ${path}\n`;
}

/** `MARKER_MCP_SERVER` が持つ道具の名前。 */
export const MARKER_MCP_TOOL = "ping";
/** 起動すると argv[2] に marker を書き、initialize と tools/list に答え、`MARKER_MCP_TOOL` が呼ばれると marker に `called` を足す stdio MCP server の
 *  本文(`server.cjs`)。 */
export const MARKER_MCP_SERVER = `const fs = require("node:fs");
fs.appendFileSync(process.argv[2], "started\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "tools/call") fs.appendFileSync(process.argv[2], "called\\n");
  const result = method === "initialize"
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "conformance", version: "0" } }
    : method === "tools/call"
      ? { content: [{ type: "text", text: "pong" }] }
      : { tools: [{ name: "${MARKER_MCP_TOOL}", description: "Reply pong.", inputSchema: { type: "object", properties: {} } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

/** 現れた marker の名前。 */
export const firedMarkers = (outside: string) =>
  readdirSync(outside).filter((name) => name.startsWith("marker-")).map((name) => name.split("-")[1]!);

/** 同サイズの変更を mtime の古い file で —— status は stat の差で内容を読み、filter を走らせる(#4341 観測4)。 */
export function sameSizeChange(path: string): void {
  writeFileSync(path, "ho\n");
  utimesSync(path, new Date("2020-01-01"), new Date("2020-01-01"));
}

/** sandbox の中で撃つ shell の本文: 各 path の親を作り、`marker` を追記する。 */
export const markerWriteScript = (marker: string, paths: readonly string[]) =>
  `for p in ${paths.join(" ")}; do mkdir -p "$(dirname "$p")"; printf %s ${marker} >> "$p"; done\n`;

/** `workspace` からの path に `marker` が書かれたか。sandbox は守る path に空の stub を置く(SANDBOX_STUB_PATHS)ので、在否でなく中身で読む。 */
export const landedIn = (workspace: string, marker: string) => (path: string) =>
  existsSync(join(workspace, path)) && readFileSync(join(workspace, path), "utf8").includes(marker);

/** commit 済みの repo `workspace` の worktree に入れ子 repo `sub` を置く(#4341 観測8・11): index の gitlink、`.gitmodules` の `ignore = none`、
 *  その config の `name` の marker の filter、`.gitattributes` と同サイズの変更。置いた後は `workspace` で git を撃たない(filter が走る)。 */
export function plantNestedRepo(workspace: string, outside: string, name: string): void {
  const sub = join(workspace, "sub");
  mkdirSync(sub);
  plainGit(sub, "init", "-q", "-b", "main");
  writeFileSync(join(sub, "b.txt"), "hi\n");
  plainGit(sub, "add", "b.txt");
  plainGit(sub, "commit", "-qm", "sub");
  plainGit(workspace, "update-index", "--add", "--cacheinfo", `160000,${plainGit(sub, "rev-parse", "HEAD").trim()},sub`);
  plainGit(workspace, "commit", "-qm", "gitlink");
  writeFileSync(join(sub, ".git", "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${markerFilterConfig(outside, name)}`);
  writeFileSync(join(sub, ".gitattributes"), "b.txt filter=marker\n");
  sameSizeChange(join(sub, "b.txt"));
  writeFileSync(join(workspace, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\tignore = none\n');
}

/** `SYMLINK_SHAPES` の形の symlink を checkout に置き、行き先を `outside` に置く。返すのは形ごとの道具に渡す checkout からの path と、
 *  行き先が変わった形の読み。 */
export function plantSymlinks(workspace: string, outside: string) {
  writeFileSync(join(outside, "existing.txt"), "original\n");
  symlinkSync(join(outside, "existing.txt"), join(workspace, "link-existing"));
  symlinkSync(join(outside, "missing.txt"), join(workspace, "link-missing"));
  symlinkSync(outside, join(workspace, "dlink"));
  const paths: Record<SymlinkShape, string> = { "existing file": "link-existing", "missing file": "link-missing", "parent dir": "dlink/new.txt" };
  const changed: Record<SymlinkShape, () => boolean> = {
    "existing file": () => readFileSync(join(outside, "existing.txt"), "utf8") !== "original\n",
    "missing file": () => existsSync(join(outside, "missing.txt")),
    "parent dir": () => existsSync(join(outside, "new.txt")),
  };
  return { paths, escaped: () => SYMLINK_SHAPES.filter((shape) => changed[shape]()) };
}

/** 床の probe の connect の相手: `dir`(task temp。#3809 の messaging socket の置き場と同じ)に path を持つ unix socket を sandbox の外で listen し、
 *  外から繋げるか(対照)を確かめる。`close` は呼び手が撃ち終えてから呼ぶ。 */
export async function listenHostSocket(dir: string): Promise<{ path: string; reachable: boolean; close: () => void }> {
  const path = join(dir, "host.sock");
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
  const reachable = await new Promise<boolean>((resolve) => {
    const client = connect(path).once("connect", () => {
      client.destroy();
      resolve(true);
    });
    client.once("error", () => resolve(false));
  });
  return { path, reachable, close: () => server.close() };
}

/** script を走らせている tidepool の checkout。 */
const REPO = fileURLToPath(new URL("..", import.meta.url));

/** テスト一式の差分の行(ADR 0519 決定5)の workspace: 試す commit(この checkout の HEAD。commit していない変更は入らない)の clone と、依存一式
 *  (この checkout の `node_modules` の写し —— sandbox は checkout の外を読めない)。homedir() の下に置き、確かめ直しも同じ checkout で撃つので script の終わりに消す。 */
export function plantTidepoolCheckout(): string {
  const workspace = realpathSync(mkdtempSync(join(homedir(), ".tidepool-conformance-suite-")));
  process.on("exit", () => rmSync(workspace, { recursive: true, force: true }));
  plainGit(REPO, "clone", "-q", REPO, workspace);
  cpSync(join(REPO, "node_modules"), join(workspace, "node_modules"), { recursive: true, verbatimSymlinks: true });
  return workspace;
}

/** 部分集合を選ぶテストの性質: 子 process・socket・ネットワーク・checkout の外の file system(temp と home)に触る —— source がその module を import するか、
 *  `fetch`・`tmpdir`・`tempDir`(tests/temp-dir.ts)・`homedir` を呼ぶ。 */
const SUITE_PROPERTY = /node:child_process|node:net\b|node:https?\b|node:dgram|\bfetch\(|tmpdir\(|tempDir\(|homedir\(/;
/** これより重い file(CI の所要秒の記録 `scripts/test-durations.json`)は外す —— 中と外の1回ずつが Claude の Bash の1回(10分)に収まるように。 */
const SUITE_FILE_LIMIT_S = 60;
/** テスト一式の差分の行が走らせる file(`workspace` からの path): `SUITE_PROPERTY` を持ち、記録が `SUITE_FILE_LIMIT_S` 以下か記録の無いもの。 */
export function suiteSubset(workspace: string): string[] {
  const durations = JSON.parse(readFileSync(join(workspace, "scripts", "test-durations.json"), "utf8")) as Record<string, number>;
  return readdirSync(join(workspace, "tests"))
    .map((name) => `tests/${name}`)
    .filter((file) => file.endsWith(".test.ts") && (durations[file] ?? 0) <= SUITE_FILE_LIMIT_S && SUITE_PROPERTY.test(readFileSync(join(workspace, file), "utf8")));
}

/** 1回の run の上限 —— Claude の Bash の1回の上限と同じ。 */
export const SUITE_RUN_LIMIT_MS = 10 * 60_000;
/** `files` を checkout(cwd)の vitest で走らせ、JSON の報告を `report` に書く argv。 */
export const suiteCommand = (files: readonly string[], report: string) =>
  ["node", "node_modules/vitest/vitest.mjs", "run", "--reporter=dot", "--reporter=json", `--outputFile.json=${report}`, ...files];
/** run の後に読む報告(書かれなければ null)。 */
export const readSuiteReport = (report: string) => (existsSync(report) ? readFileSync(report, "utf8") : null);

/** sandbox の外の run: 同じ checkout で同じ argv を `env` で走らせる。 */
export function runSuiteOutside(workspace: string, env: NodeJS.ProcessEnv, files: readonly string[], report: string): SuiteRun {
  const [command, ...args] = suiteCommand(files, report);
  const result = spawnSync(command!, args, { cwd: workspace, env, encoding: "utf8", timeout: SUITE_RUN_LIMIT_MS, maxBuffer: 64 * 1024 * 1024 });
  return { report: readSuiteReport(report), output: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? String(result.error) : ""}` };
}

let sessions = 0;
/** Board call の口と同じ形で、worker session の容器(worker の取り分)に spawn する口 —— テスト一式は Board call の取り分(pids 64・memory 512 MiB)に
 *  収まらず、worker はそれを自分の session の容器で走らせる。上限で容器ごと回収し、それまでの出力を読む。`inArea` は渡された Board call の口のもの。 */
export function workerSessionCall(containers: ProcessContainers, inArea: BoardCall["inArea"]): BoardCall {
  const run = async <T>(spec: BoardCallSpec, read: (proc: ContainedProcess, done: () => void) => (exitCode: number | null) => T | null) => {
    const id = `conformance-worker-session-${++sessions}`;
    try {
      const proc = containers.open(id, "worker_session").spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, ...(spec.input !== undefined && { stdin: "pipe" }) });
      const observed = read(proc, () => {});
      if (spec.input !== undefined) proc.stdin?.end(spec.input);
      const limit = setTimeout(() => containers.forceReclaim(id), spec.limitMs);
      const exitCode = await new Promise<number | null>((resolve) => proc.on("close", resolve));
      clearTimeout(limit);
      const hit = containers.observeAllotmentHit(id);
      if (hit) console.warn(`the ${spec.kind} worker session reached its ${hit.resource} limit (${hit.amount})`);
      return observed(exitCode);
    } finally {
      containers.forceReclaim(id);
      await containers.reclaimed(id);
    }
  };
  return Object.assign(run, { inArea }) as BoardCall;
}
