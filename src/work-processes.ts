import { basename } from "node:path";
import type { ContainerProcess } from "./process-container.js";
import type { Harness } from "./registry.js";

/** 成果を記録する verb の門が名指す作業の process(ADR 0452 決定2)。`startedByChild` は子 agent が起こしたか ——
 *  undefined は盤面から分からない(Claude は常に、Codex は起点の環境変数が無いとき)。 */
export interface WorkProcess {
  pid: number;
  command: string;
  startedByChild: boolean | undefined;
}

/** 名指さない配管: sandbox の下に居ても、コマンドではなく sandbox の仕組みの process(#4119 の実測)。
 *  Codex は bwrap の内側の codex-linux-sandbox、Claude は srt が張る proxy の橋。 */
const PLUMBING: Record<Harness, ReadonlySet<string>> = {
  codex: new Set(["codex-linux-sandbox"]),
  "claude-code": new Set(["socat"]),
};

const name = (p: ContainerProcess) => basename(p.argv[0] ?? "");

/** 容器の一覧から作業の process を選ぶ(ADR 0452 決定2)。作業の process は Harness の sandbox(bwrap)の子孫 —— CLI 本体・
 *  内部の process・hook は bwrap の外に居るので入らない。bwrap はコマンドが走る間だけ居る(#4119: verb の時点の基線に bwrap は無い)。
 *  名指すのは子孫のうち末端の process(いま走っているもの —— 上の wrapper や shell はそれのために居る)で、配管の末端は
 *  名指さない。配管しか末端に残らなくても sandbox は居るので、そのときは末端をそのまま名指す(名指しが空の拒否を作らない)。 */
export function workProcesses(harness: Harness, listing: readonly ContainerProcess[]): WorkProcess[] {
  const byPid = new Map(listing.map((p) => [p.pid, p]));
  const parents = new Set(listing.map((p) => p.ppid));
  /** いちばん近い祖先の bwrap。コマンド自身の環境変数は worker が消せるが、Codex の起こす bwrap のものは消せない(#4118 の実測コメント)。 */
  const nearestBwrap = (p: ContainerProcess): ContainerProcess | undefined => {
    const seen = new Set<number>();
    for (let up = byPid.get(p.ppid); up && !seen.has(up.pid); up = byPid.get(up.ppid)) {
      if (name(up) === "bwrap") return up;
      seen.add(up.pid);
    }
    return undefined;
  };
  const leaves = listing.filter((p) => name(p) !== "bwrap" && !parents.has(p.pid) && nearestBwrap(p));
  const named = leaves.filter((p) => !PLUMBING[harness].has(name(p)));
  return (named.length > 0 ? named : leaves).map((p) => ({
    pid: p.pid,
    command: p.argv.join(" "),
    startedByChild: harness === "codex" ? startedByChild(nearestBwrap(p)!) : undefined,
  }));
}

/** Codex: bwrap から下の `CODEX_THREAD_ID` が `CODEX_SESSION_ID` と違えば子 agent の thread が起こした(#4119 の実測)。 */
function startedByChild({ env }: ContainerProcess): boolean | undefined {
  if (env.CODEX_THREAD_ID === undefined || env.CODEX_SESSION_ID === undefined) return undefined;
  return env.CODEX_THREAD_ID !== env.CODEX_SESSION_ID;
}
