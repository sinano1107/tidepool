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

/** Harness ごとの違い(#4119 の実測)。`plumbing` は sandbox の下に居てもコマンドでない仕組みの process で、名指さない(Codex は bwrap の
 *  内側の codex-linux-sandbox、Claude は srt が張る proxy の橋)。`origin` は子 agent の起点を sandbox の環境変数で読めるか。 */
const HARNESS_SHAPE: Record<Harness, { plumbing: ReadonlySet<string>; origin: boolean }> = {
  codex: { plumbing: new Set(["codex-linux-sandbox"]), origin: true },
  "claude-code": { plumbing: new Set(["socat"]), origin: false },
};

const name = (p: ContainerProcess) => basename(p.argv[0] ?? "");

/** 容器の一覧から作業の process を選ぶ(ADR 0452 決定2)。sandbox(bwrap)はコマンドが走る間だけ居る(#4119: verb の時点の基線に bwrap は
 *  無い)ので、容器に bwrap が1つでも居れば作業が走っている —— CLI 本体・内部の process・hook は bwrap の外に居るので入らない。
 *  名指すのは、いちばん外の bwrap とその子孫のうち末端の process(いま走っているもの —— 上の wrapper や shell はそれのために居る)。
 *  子の無い bwrap(コマンドの始まりと終わりの一瞬)はそれ自身を名指す。名前は worker が偽れる(`exec -a bwrap`)ので、名前で末端を外さない
 *  (ADR 0452 決定5)—— 配管の名前は名指しから外すだけで、配管しか末端に残らなければ末端をそのまま名指す。 */
export function workProcesses(harness: Harness, listing: readonly ContainerProcess[]): WorkProcess[] {
  const shape = HARNESS_SHAPE[harness];
  const byPid = new Map(listing.map((p) => [p.pid, p]));
  const parents = new Set(listing.map((p) => p.ppid));
  /** 自分を含めて祖先を上る中で、いちばん外の bwrap。 */
  const outermostBwrap = (p: ContainerProcess): ContainerProcess | undefined => {
    let found: ContainerProcess | undefined;
    const seen = new Set<number>();
    for (let up: ContainerProcess | undefined = p; up && !seen.has(up.pid); up = byPid.get(up.ppid)) {
      if (name(up) === "bwrap") found = up;
      seen.add(up.pid);
    }
    return found;
  };
  const leaves = listing.flatMap((p) => {
    const sandbox = !parents.has(p.pid) && outermostBwrap(p);
    return sandbox ? [{ p, sandbox }] : [];
  });
  const named = leaves.filter(({ p }) => !shape.plumbing.has(name(p)));
  return (named.length > 0 ? named : leaves).map(({ p, sandbox }) => ({
    pid: p.pid,
    command: p.argv.join(" "),
    startedByChild: shape.origin ? startedByChild(sandbox) : undefined,
  }));
}

/** Codex: sandbox の `CODEX_THREAD_ID` が `CODEX_SESSION_ID` と違えば子 agent の thread が起こした(#4119 の実測)。読むのはいちばん外の
 *  bwrap —— Codex が起こしたもので、コマンド自身や、コマンドが自分で起こした内側の bwrap の環境変数は worker が偽れる(ADR 0452 決定5)。 */
function startedByChild({ env }: ContainerProcess): boolean | undefined {
  if (env.CODEX_THREAD_ID === undefined || env.CODEX_SESSION_ID === undefined) return undefined;
  return env.CODEX_THREAD_ID !== env.CODEX_SESSION_ID;
}
