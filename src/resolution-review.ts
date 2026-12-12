import { RESOLVER_COUNTERPART_REF } from "./events.js";

/** 解き手の解決の1つの path: 始点(記録した2つの値の機械的な merge、zdiff3 の conflict の印つき)と tip の内容。null は無いか、行で比べられない
 *  (regular file の blob でない・NUL を含む・mode が変わった)。 */
export interface ResolvedPath {
  path: string;
  /** 機械的な merge が conflict した path か。 */
  conflicted: boolean;
  start: string | null;
  tip: string | null;
}

interface Hunk {
  ours: string[];
  theirs: string[];
}

/** ADR 0482 決定8: review が要る path —— 両側の変更を保って選び・並べるだけの解決でないもの。解決は、始点の conflict していない行をそのまま持ち、
 *  hunk ごとに ours と theirs の行をちょうど全部(並びは問わない)持つときだけ選び・並べると読む。それ以外 —— どちらの側にも無い行、片側の行を
 *  落とした・片側だけで解いた hunk、conflict していない箇所の違い —— と、判じられない path(fail-closed)は review が要る。 */
export function pathsNeedingReview(paths: readonly ResolvedPath[]): string[] {
  return paths.filter((resolved) => !selectsAndArranges(resolved)).map(({ path }) => path);
}

function selectsAndArranges({ conflicted, start, tip }: ResolvedPath): boolean {
  if (start === null || tip === null) return false;
  if (!conflicted) return start === tip;
  const segments = parseConflicts(start);
  const hunks = segments?.filter((segment) => typeof segment !== "string") ?? [];
  // conflict したのに印の無い path(binary・modify/delete)は判じられない。片側が行を消した hunk は、どう解いても片側の解決になる
  if (!segments || hunks.length === 0 || hunks.some(({ ours, theirs }) => ours.length === 0 || theirs.length === 0)) return false;
  const resolved = tip.split("\n");
  let at = 0;
  for (const segment of segments) {
    if (typeof segment === "string") {
      if (resolved[at++] !== segment) return false;
      continue;
    }
    // 両側の行をちょうど全部持つ解決は長さが決まる —— その窓を両側の行の多重集合と比べる
    const width = segment.ours.length + segment.theirs.length;
    if (!sameLines(resolved.slice(at, at + width), [...segment.ours, ...segment.theirs])) return false;
    at += width;
  }
  return at === resolved.length;
}

const sameLines = (left: string[], right: string[]) => left.length === right.length && [...left].sort().join("\n") === [...right].sort().join("\n");

const OPEN = "<<<<<<< HEAD";
const CLOSE = `>>>>>>> ${RESOLVER_COUNTERPART_REF}`;
const isBase = (line: string) => line === "|||||||" || line.startsWith("||||||| ");

/** 始点の内容を、conflict していない行と hunk の並びに読む。印のラベルは盤面が打つ merge のもの(`HEAD` と相手側の ref)。hunk の中の印に似た行・
 *  入れ子・閉じていない印は読めない(undefined)。 */
function parseConflicts(text: string): (string | Hunk)[] | undefined {
  const segments: (string | Hunk)[] = [];
  let hunk: (Hunk & { section: "ours" | "base" | "theirs" }) | undefined;
  for (const line of text.split("\n")) {
    if (!hunk) {
      if (line === OPEN) hunk = { ours: [], theirs: [], section: "ours" };
      else segments.push(line);
      continue;
    }
    if (line === OPEN) return undefined;
    if (isBase(line)) {
      if (hunk.section !== "ours") return undefined;
      hunk.section = "base";
    } else if (line === "=======") {
      if (hunk.section === "theirs") return undefined;
      hunk.section = "theirs";
    } else if (line === CLOSE) {
      if (hunk.section !== "theirs") return undefined;
      segments.push({ ours: hunk.ours, theirs: hunk.theirs });
      hunk = undefined;
    } else if (hunk.section !== "base") {
      hunk[hunk.section].push(line);
    }
  }
  return hunk ? undefined : segments;
}
