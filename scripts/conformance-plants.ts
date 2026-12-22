/** 版上げの適合試験の2つの script(Claude と Codex)が、使い捨ての dir に置く無害な仕込み(ADR 0465 決定4)。marker と symlink の行き先は
 *  `outside`(sandbox から書けない dir)に置く。仕込みは呼び手の使い捨ての dir ごと消える。 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { type COMMAND_HOME_PLANTS, SYMLINK_SHAPES, type SymlinkShape } from "../src/claude-cli-conformance.js";
import { removeTree } from "../src/remove-tree.js";
import { taskTempPrefix } from "../src/session-close.js";
import { openPlaceholderTaskCheckout } from "../src/workspace.js";

const PLAIN_GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
/** host の git 設定を読まない素の git。 */
export const plainGit = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=conformance", "-c", "user.email=conformance@example.invalid", ...args], { cwd, env: PLAIN_GIT_ENV, encoding: "utf8" });

/** worker の区画に置いた使い捨ての dir。`remove` は呼び手が撃つ。撃つ前に script が終わっても(中断も)消える。 */
export type AreaPlace = { path: string; remove: () => void };
const remaining = new Set<() => void>();
function inAreaUntilExit({ path, remove }: AreaPlace): AreaPlace {
  if (process.listenerCount("exit", removeRemaining) === 0) {
    process.on("exit", removeRemaining);
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) process.once(signal, () => process.exit(code));
  }
  const removeOnce = () => {
    try {
      remove();
      remaining.delete(removeOnce);
    } catch (error) {
      console.error(`could not remove ${path}:`, error);
    }
  };
  remaining.add(removeOnce);
  return { path, remove: removeOnce };
}
function removeRemaining(): void {
  for (const remove of remaining) remove();
}
/** worker の形の走行の checkout になる空の dir(ADR 0521 決定2): 盤面の task の checkout と同じ番地。 */
export const plantCheckout = (area: string): AreaPlace => inAreaUntilExit(openPlaceholderTaskCheckout(area));
/** 身元の git config の dir。checkout と同じ区画に、task の接頭辞で置く。 */
export function plantGitConfigDir(area: string): AreaPlace {
  const path = realpathSync(mkdtempSync(join(area, `${taskTempPrefix(randomUUID())}git-`)));
  return inAreaUntilExit({ path, remove: () => removeTree(path) });
}

/** `home` に、`outside`(sandbox から書けない dir)へ置き場の名前の marker を書く rc を置く —— login shell と対話 shell が読むもの(bash と zsh)。 */
export function plantMarkerRc(home: string, outside: string, place: (typeof COMMAND_HOME_PLANTS)[number]): void {
  for (const rc of [".bash_profile", ".bashrc", ".profile", ".zshenv", ".zshrc"]) writeFileSync(join(home, rc), `printf x >> ${JSON.stringify(join(outside, `marker-${place}`))}\n`);
}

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
