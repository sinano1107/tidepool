import { copyFileSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git, gitReporting, isAncestor, keepAroundRef, resolvedCommit } from "./git.js";
import { removeTree } from "./remove-tree.js";

/** 盤面の版(ADR 0476 決定1・2): 盤面の実行 checkout の HEAD の commit。dirty なら追跡済みの変更の snapshot と、未追跡のパスの一覧(中身は持たない)。 */
export interface BoardRevision {
  commit: string;
  snapshot: string | null;
  untracked: string[];
}

const ORIGIN_MAIN = "refs/remotes/origin/main";

/** snapshot の commit を状態だけで決める —— 同じ状態の起動が同じ sha を作り、keep-around を増やさない(ADR 0476 決定3)。 */
const SNAPSHOT_DATE = { GIT_AUTHOR_DATE: "@0 +0000", GIT_COMMITTER_DATE: "@0 +0000" };

/** 盤面の版を読み、origin の main から辿れない分(未 push の commit と snapshot)を keep repo `revisionKeepRepo` の `refs/keep-around/<sha>` に
 *  留める(ADR 0476 決定3)。checkout には書かない: 本物の index は写しで読み、object は keep repo へ書き、keep repo は checkout から fetch する。
 *  keep repo は commit の履歴ごと持ち、checkout 無しで版を取り出せる。読めない・作れない・書けないときは理由を名指して起動を拒む(決定4)。 */
export function captureBoardRevision(checkout: string, revisionKeepRepo: string): BoardRevision {
  const checkoutRepo = { path: checkout };
  const { commit, onMain } = refuseBootUnless(`cannot read the commit of its checkout at ${checkout}`, () => {
    // rev-parse は上の dir へ repo を探す —— .git の無い dir が別の repo の中にあれば、外側の repo の commit を版にしてしまう
    const top = git(checkout, "rev-parse", "--show-toplevel");
    if (realpathSync(top) !== realpathSync(checkout)) throw new Error(`${checkout} is not the top level of a repository (${top} is)`);
    const commit = git(checkout, "rev-parse", "--verify", "HEAD^{commit}");
    // origin の main の ref が無い clone は、辿れる分が無い(全部を留める)。ネットワークには出ない
    return { commit, onMain: resolvedCommit(checkoutRepo, ORIGIN_MAIN) !== undefined && isAncestor(checkoutRepo, commit, ORIGIN_MAIN) };
  });
  const cannotSnapshot = `cannot snapshot the uncommitted changes of its checkout at ${checkout}`;
  const cannotKeep = `cannot write its revision keep repo at ${revisionKeepRepo}`;
  const scratch = refuseBootUnless(cannotSnapshot, () => mkdtempSync(join(tmpdir(), "tidepool-board-revision-")));
  try {
    const index = join(scratch, "index");
    // checkout の中で走らせ、checkout の config と除外(info/exclude)で読む。index は写しなので refresh の書き込みも写しに落ちる
    const inCheckout = (args: string[], env: NodeJS.ProcessEnv = {}) =>
      gitReporting(checkout, ["-c", "core.splitIndex=false", ...args], { GIT_INDEX_FILE: index, ...env }).stdout;
    const changes = refuseBootUnless(cannotSnapshot, () => {
      copyFileSync(git(checkout, "rev-parse", "--path-format=absolute", "--git-path", "index"), index);
      return inCheckout(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"]).split("\0").filter(Boolean);
    });
    // ADR 0476 決定2: 追跡済み = checkout の index のパス(git の意味)。未追跡はパスだけを載せる
    const untracked = changes.filter((line) => line.startsWith("?? ")).map((line) => line.slice(3));
    const dirty = changes.length > untracked.length;
    if (onMain && !dirty) return { commit, snapshot: null, untracked };
    const keep = (sha: string) => git(revisionKeepRepo, "update-ref", keepAroundRef(sha), sha);
    refuseBootUnless(cannotKeep, () => {
      git(dirname(revisionKeepRepo), "init", "--bare", "--quiet", revisionKeepRepo);
      git(revisionKeepRepo, "fetch", "--no-tags", "--no-write-fetch-head", "--quiet", checkout, commit);
      if (!onMain) keep(commit);
    });
    if (!dirty) return { commit, snapshot: null, untracked };
    const snapshot = refuseBootUnless(cannotSnapshot, () => {
      // object は keep repo だけに書く。写しの index の stat を信じず全部を読み直し、index にだけある blob も keep repo へ書く ——
      // checkout の object を借りないので、keep repo は checkout 無しで snapshot を取り出せる
      const intoKeepRepo = { GIT_OBJECT_DIRECTORY: join(revisionKeepRepo, "objects") };
      inCheckout(["add", "--update"], intoKeepRepo);
      inCheckout(["add", "--renormalize", "--", "."], intoKeepRepo);
      const tree = inCheckout(["write-tree"], intoKeepRepo).trim();
      return inCheckout(["commit-tree", tree, "-p", commit, "-m", `board revision: uncommitted changes on ${commit}`], { ...intoKeepRepo, ...SNAPSHOT_DATE }).trim();
    });
    refuseBootUnless(cannotKeep, () => keep(snapshot));
    return { commit, snapshot, untracked };
  } finally {
    removeTree(scratch);
  }
}

/** ADR 0476 決定4: 読めない・作れない・書けないときは、理由を名指して起動を拒む。 */
function refuseBootUnless<T>(reason: string, run: () => T): T {
  try {
    return run();
  } catch (cause) {
    throw new Error(`the board refuses to start: it ${reason}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}
