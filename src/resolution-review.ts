import { RESOLVER_COUNTERPART_REF, RESOLVER_OURS_LABEL } from "./events.js";

/** 解き手の解決の1つの path。内容が null なのは、無いか行で比べられないとき —— regular file の blob でない、mode が変わった、NUL か UTF-8 で読めない
 *  byte(U+FFFD に潰れて違う行が同じに見える)を含む。どれも review が要る。 */
interface ResolvedPath {
  path: string;
  /** 機械的な merge が conflict した path か。 */
  conflicted: boolean;
  /** 始点(記録した2つの値の機械的な merge、zdiff3 の conflict の印つき)の内容。 */
  start: string | null;
  tip: string | null;
  /** 同じ merge を diff3 の印で書いた内容 —— zdiff3 は両側に共通の行を hunk の外へ出すので、片側が本当に行を消したかはこちらで読む。 */
  untrimmed: string | null;
}

interface Hunk {
  ours: string[];
  base: string[];
  theirs: string[];
}

type Segment = string | Hunk;

/** ADR 0482 決定8: review が要る path —— 両側の変更を保って選び・並べるだけの解決でないもの。解決は、始点の conflict していない行をそのまま持ち、
 *  hunk ごとに ours と theirs の行をちょうど全部(並びは問わない)持つときだけ選び・並べると読む。それ以外 —— どちらの側にも無い行、片側の行を
 *  落とした・片側だけで解いた hunk、conflict していない箇所の違い —— と、判じられない path(fail-closed)は review が要る。 */
export function pathsNeedingReview(paths: readonly ResolvedPath[]): string[] {
  return paths.filter((resolved) => !selectsAndArranges(resolved)).map(({ path }) => path);
}

function selectsAndArranges({ conflicted, start, tip, untrimmed }: ResolvedPath): boolean {
  if (start === null || tip === null) return false;
  if (!conflicted) return start === tip;
  const segments = parseConflicts(start);
  const hunks = segments?.filter(isHunk) ?? [];
  const full = untrimmed === null ? undefined : parseConflicts(untrimmed)?.filter(isHunk);
  // conflict したのに印の無い path(binary・modify/delete)は判じられない。片側が本当に行を消した hunk は、どう解いても片側の解決になる
  if (!segments || hunks.length === 0 || full?.length !== hunks.length) return false;
  if (hunks.some((hunk, k) => !liftsCommonLines(full[k]!, hunk) || full[k]!.ours.length === 0 || full[k]!.theirs.length === 0)) return false;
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

const isHunk = (segment: Segment): segment is Hunk => typeof segment !== "string";
const sameSequence = (left: string[], right: string[]) => left.length === right.length && left.every((line, i) => line === right[i]);
const sameLines = (left: string[], right: string[]) => sameSequence([...left].sort(), [...right].sort());

/** zdiff3 の hunk `trimmed` が diff3 の hunk `full` から両側に共通の先頭と末尾の行を外しただけのものか —— 対応を確かめられなければ判じない。 */
function liftsCommonLines(full: Hunk, trimmed: Hunk): boolean {
  const lifted = full.ours.length - trimmed.ours.length;
  if (!sameSequence(full.base, trimmed.base) || lifted < 0 || full.theirs.length - trimmed.theirs.length !== lifted) return false;
  for (let head = 0; head <= lifted; head++) {
    const tail = lifted - head;
    const middle = (side: string[], length: number) => side.slice(head, head + length);
    if (
      sameSequence(full.ours.slice(0, head), full.theirs.slice(0, head)) &&
      sameSequence(full.ours.slice(full.ours.length - tail), full.theirs.slice(full.theirs.length - tail)) &&
      sameSequence(middle(full.ours, trimmed.ours.length), trimmed.ours) &&
      sameSequence(middle(full.theirs, trimmed.theirs.length), trimmed.theirs)
    ) return true;
  }
  return false;
}

const OPEN = `<<<<<<< ${RESOLVER_OURS_LABEL}`;
const CLOSE = `>>>>>>> ${RESOLVER_COUNTERPART_REF}`;
const isBase = (marker: string) => marker === "|||||||" || marker.startsWith("||||||| ");

/** Match the board's labels even when conflict-marker-size varies by path. Git appends `:<path>` to a label when a side renamed the file, and
 *  writes `ours` / `theirs` when `git checkout --conflict` or `-m` makes the markers again. */
export function hasResolverConflictMarkers(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const marker = /^(<+|>+) (.*)$/.exec(line);
    if (marker === null) return false;
    const labels = marker[1]![0] === "<" ? [RESOLVER_OURS_LABEL, "ours"] : [RESOLVER_COUNTERPART_REF, "theirs"];
    return labels.some((label) => marker[2] === label || marker[2]!.startsWith(`${label}:`));
  });
}

/** 内容を、conflict していない行と hunk の並びに読む。印のラベルは盤面が打つ merge のもの。CRLF の file の印は行末に `\r` を持つので、印の照合だけ
 *  1つ外す(内容の行はそのまま)。hunk の中の印に似た行・入れ子・閉じていない印は読めない(undefined)。 */
function parseConflicts(text: string): Segment[] | undefined {
  const segments: Segment[] = [];
  let hunk: (Hunk & { section: keyof Hunk }) | undefined;
  for (const line of text.split("\n")) {
    const marker = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!hunk) {
      if (marker === OPEN) hunk = { ours: [], base: [], theirs: [], section: "ours" };
      else segments.push(line);
      continue;
    }
    if (marker === OPEN) return undefined;
    if (isBase(marker)) {
      if (hunk.section !== "ours") return undefined;
      hunk.section = "base";
    } else if (marker === "=======") {
      if (hunk.section === "theirs") return undefined;
      hunk.section = "theirs";
    } else if (marker === CLOSE) {
      if (hunk.section !== "theirs") return undefined;
      segments.push({ ours: hunk.ours, base: hunk.base, theirs: hunk.theirs });
      hunk = undefined;
    } else {
      hunk[hunk.section].push(line);
    }
  }
  return hunk ? undefined : segments;
}
