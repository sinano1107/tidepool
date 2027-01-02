import { RESOLVER_COUNTERPART_REF, RESOLVER_OURS_LABEL } from "./events.js";
import { boardGit, conflictedEntries, entryAt, entryPath, runMergeTree, versionAt, withBoardGit } from "./git.js";

/** 合わせた始点(ADR 0561 決定2)の入力1つ —— 盤面が保証した commit と、conflict の印に出す名前(ref の名前か、その commit)。`protected` は保護ブランチの値。 */
export type DiffStartInput = { value: string; label: string; protected?: true };

/** 入力の機械的な merge が conflict した path と、盤面が戻す版(ADR 0561 決定5): 保護ブランチが関わる conflict ではその版、関わらなければ fork 元の版。
 *  null は、その側に無い(戻すときは消す)。`renamedTo` は、もう片側が名前を変えたので conflict が新しい名前の側に出た、`side` の側の元の path。 */
export type StartConflict = { path: string; version: string | null; side: "protected" | "fork_source"; gitlink: boolean; renamedTo?: string };

/** 始点が合わせたものであるときの入力(合わせる順)と conflict。 */
export type MergedStart = { inputs: DiffStartInput[]; conflicts: StartConflict[] };

/** 印は共通の祖先つき(`zdiff3`)、祖先のラベルの長さは repo の object の数に依らない。 */
export const MARKED_MERGE_CONFIG = ["-c", "merge.conflictStyle=zdiff3", "-c", "core.abbrev=12"];

/** `ours` へ `theirs` を機械的に merge した tree と、conflict の entry(`<mode> <object> <stage>\t<path>`)。終了 1 の conflict でも印の付いた tree は
 *  書かれている。印のラベルは checkout で打つ `git merge` と同じ名前。`config` は設定の上書き。 */
export function markedMergeTree(repo: string, ours: string, theirs: Pick<DiffStartInput, "value" | "label">, config: string[] = []): { tree: string; entries: string[] } {
  const args = [...MARKED_MERGE_CONFIG, ...config, "merge-tree", "--write-tree", "--no-messages", "-z", RESOLVER_OURS_LABEL, theirs.label];
  const refs = { [RESOLVER_OURS_LABEL]: ours, ...(theirs.label !== theirs.value && { [theirs.label]: theirs.value }) };
  const [tree, ...entries] = runMergeTree(repo, args, refs).listed.split("\0");
  return { tree: tree!.trim(), entries: entries.filter(Boolean) };
}

/** ADR 0482 決定6 / ADR 0561 決定2: 入力を順に機械的に merge した tree を、入力を親に持つ commit にして `repo` の objects に書く。時刻は固定で、名前の場所(門)・
 *  checkout(始点の ref)・承認 question の答えが、同じ入力から同じ commit を得る —— どの ref からも辿れないので、無くなっていても作り直せる。 */
export function writeMergedStart(repo: string, inputs: readonly DiffStartInput[]): { start: string; merged: MergedStart } {
  const conflicts = new Map<string, StartConflict>();
  let start = inputs[0]!.value;
  for (const [i, theirs] of inputs.entries()) {
    if (i === 0) continue;
    const { tree, entries } = markedMergeTree(repo, start, theirs);
    for (const conflict of conflictsOf(repo, tree, entries, inputs[0]!, theirs)) conflicts.set(conflict.path, conflict);
    const message = `Merge ${theirs.label} (the ${theirs.label === RESOLVER_COUNTERPART_REF ? "resolver's" : "task's"} diff start)`;
    const parents = inputs.slice(0, i + 1).flatMap(({ value }) => ["-p", value]);
    const fixed = { GIT_AUTHOR_DATE: "@0 +0000", GIT_COMMITTER_DATE: "@0 +0000" };
    start = withBoardGit(repo, (view) => view(["commit-tree", tree, ...parents, "-m", message], fixed).trim());
  }
  return { start, merged: { inputs: [...inputs], conflicts: [...conflicts.values()] } };
}

function conflictsOf(repo: string, tree: string, entries: string[], first: DiffStartInput, theirs: DiffStartInput): StartConflict[] {
  if (entries.length === 0) return [];
  const [kept, stage] = theirs.protected ? [theirs, "3"] : [first, "2"];
  const side = kept.protected ? "protected" as const : "fork_source" as const;
  let listed: string[] | undefined;
  return conflictedEntries(entries).flatMap(({ path, gitlink }): StartConflict[] => {
    const conflict = { path, version: versionAt(repo, kept.value, path), side, gitlink };
    const staged = entries.find((entry) => entryPath(entry) === path && entry.slice(0, entry.indexOf("\t")).endsWith(` ${stage}`))?.split(" ")[1];
    if (conflict.version !== null || staged === undefined) return [conflict];
    // もう片側が名前を変えた file は、新しい名前の側だけが conflict と出て、元の名前は黙って消える —— 戻すときは元の名前に戻す
    const origins = (listed ??= boardGit(repo, "ls-tree", "-r", "-z", kept.value).split("\0")).filter((line) => line.split("\t")[0]!.endsWith(` ${staged}`)).map(entryPath);
    return [conflict, ...origins.filter((origin) => entryAt(repo, tree, origin) === undefined)
      .map((origin) => ({ path: origin, version: versionAt(repo, kept.value, origin), side, gitlink, renamedTo: path }))];
  });
}
