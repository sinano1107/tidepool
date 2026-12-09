import { dirname } from "node:path";
import { git, isAncestor, resolvedCommit, withBoardGit } from "./git.js";

/** 盤面の版(ADR 0476 決定1・2): 盤面の実行 checkout の HEAD の commit。dirty なら追跡済みの変更の snapshot と、未追跡のパスの一覧(中身は持たない)。 */
export interface BoardRevision {
  commit: string;
  snapshot: string | null;
  untracked: string[];
}

const ORIGIN_MAIN = "refs/remotes/origin/main";

/** snapshot の commit を状態だけで決める —— 同じ状態の起動が同じ sha を作り、keep-around を増やさない(ADR 0476 決定3)。 */
const SNAPSHOT_DATE = { GIT_AUTHOR_DATE: "@0 +0000", GIT_COMMITTER_DATE: "@0 +0000" };

/** 盤面の版を読み、origin の main から辿れない分(未 push の commit と snapshot)を保管用 repo `keepRepo` の `refs/keep-around/<sha>` に留める
 *  (ADR 0476 決定3)。checkout には書かない: 読みは一時の index の view で、object は保管用 repo へ書き、保管用 repo は checkout から fetch する。
 *  保管用 repo は commit の履歴ごと持ち、checkout 無しで版を取り出せる。読めない・作れない・書けないときは理由を名指して投げる(決定4)。 */
export function captureBoardRevision(checkout: string, keepRepo: string): BoardRevision {
  const at = { path: checkout };
  const { commit, onMain } = step(`cannot read the commit of its checkout at ${checkout}`, () => {
    const commit = git(checkout, "rev-parse", "--verify", "HEAD^{commit}");
    // origin の main の ref が無い clone は、辿れる分が無い(全部を留める)。ネットワークには出ない
    return { commit, onMain: resolvedCommit(at, ORIGIN_MAIN) !== undefined && isAncestor(at, commit, ORIGIN_MAIN) };
  });
  // ADR 0476 決定2: 追跡済み = HEAD の tree のパス。view の index は HEAD から作るので、index にだけある新規ファイルも未追跡に数える
  const changes = step(`cannot read the working tree of its checkout at ${checkout}`, () =>
    withBoardGit(checkout, (view) => {
      view(["update-ref", "--no-deref", "HEAD", commit]);
      view(["read-tree", commit]);
      return view(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"]).split("\0").filter(Boolean);
    }),
  );
  const untracked = changes.filter((line) => line.startsWith("?? ")).map((line) => line.slice(3));
  const dirty = changes.length > untracked.length;
  if (onMain && !dirty) return { commit, snapshot: null, untracked };
  const keep = (sha: string) => git(keepRepo, "update-ref", `refs/keep-around/${sha}`, sha);
  step(`cannot write its revision keep repo at ${keepRepo}`, () => {
    git(dirname(keepRepo), "init", "--bare", "--quiet", keepRepo);
    git(keepRepo, "fetch", "--no-tags", "--no-write-fetch-head", "--quiet", checkout, commit);
    if (!onMain) keep(commit);
  });
  if (!dirty) return { commit, snapshot: null, untracked };
  const snapshot = step(`cannot snapshot the uncommitted changes of its checkout at ${checkout}`, () =>
    withBoardGit(
      checkout,
      (view) => {
        view(["read-tree", commit]);
        view(["add", "--update"]);
        const tree = view(["write-tree"]).trim();
        return view(["commit-tree", tree, "-p", commit, "-m", `board revision: uncommitted changes on ${commit}`], SNAPSHOT_DATE).trim();
      },
      keepRepo,
    ),
  );
  step(`cannot write its revision keep repo at ${keepRepo}`, () => keep(snapshot));
  return { commit, snapshot, untracked };
}

/** 起動を拒む理由(ADR 0476 決定4)。 */
function step<T>(reason: string, run: () => T): T {
  try {
    return run();
  } catch (cause) {
    throw new Error(`the board cannot record its revision: it ${reason}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}
