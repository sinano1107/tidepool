// ADR 0481 決定1・2: 「checkout の作業は書く先のブランチの tip で表せなければならない」の判定の核 —— 起点と到達の答えから、当たった項目を返す。
// 読み手(信頼しない checkout の読み)は src/workspace.ts にある。

import { displayWorktreePath } from "./git.js";

/** HEAD: 書く先を指す symref(`symref`)か detached の sha。symref の先が commit を持たなければ(orphan)`sha` は無い。 */
export type HeadOrigin = { symref?: string; sha?: string };

/** 進行中の操作の印(ADR 0481 決定1 —— `MERGE_HEAD`・`CHERRY_PICK_HEAD`・`REVERT_HEAD`・`rebase-merge/`・`rebase-apply/`)。 */
export type Operation = "merge" | "cherry-pick" | "revert" | "rebase" | "am";

/** 1つの git dir(本体か linked worktree)の起点。`refs` は名前 → 値(通常の symref は先の ref が数える)、`shas` は値の読めた印の sha。 */
export type GitDirOrigins = { head: HeadOrigin; refs: Map<string, string>; operations: { operation: Operation; shas: string[] }[] };

/** checkout の起点: 本体の git dir、stash の reflog の全 entry(新しい順 —— `stash@{n}` の n)、linked worktree。 */
export type CheckoutOrigins = GitDirOrigins & { stash: string[]; worktrees: (GitDirOrigins & { name: string })[] };

/** 盤面が checkout に書いた ref —— 名前と書いた値が両方合う間だけ起点から外す(ADR 0481 決定6)。 */
export type BoardRef = { ref: string; value: string };

/** 当たった項目。 */
export type BeyondBranchItem =
  | ({ kind: "head" } & HeadOrigin)
  | { kind: "ref"; ref: string; sha: string }
  | { kind: "stash"; entry: number; sha: string }
  | { kind: "operation"; operation: Operation }
  | { kind: "linked_worktree"; name: string };

/** 判定の引数: 外す盤面の ref と HEAD の条件(task の checkout は HEAD の commit が tip と同じ)。 */
type BeyondBranchArgs = { boardRefs: readonly BoardRef[]; headOn: (head: HeadOrigin) => boolean };

/** ADR 0481 決定1: 基準(HEAD の条件・進行中の操作なし・linked worktree なし)と到達(どの起点の object も tip から辿れる)を判じる。
 *  `reached` は tip から辿れる sha の答え —— replace と grafts を効かせない答えを呼び手が渡す。 */
export function beyondBranch(origins: CheckoutOrigins, reached: (sha: string) => boolean, { boardRefs, headOn }: BeyondBranchArgs): BeyondBranchItem[] {
  // 進行中の操作が先 —— 止まった rebase の最初の直し方は、HEAD を戻すことでなく rebase を終えるか止めること
  const items: BeyondBranchItem[] = origins.operations.map(({ operation }) => ({ kind: "operation", operation }));
  if (!headOn(origins.head)) items.push({ kind: "head", ...origins.head });
  for (const [ref, sha] of originRefs(origins, origins.stash, boardRefs)) {
    if (!reached(sha)) items.push({ kind: "ref", ref, sha });
  }
  origins.stash.forEach((sha, entry) => {
    if (!reached(sha)) items.push({ kind: "stash", entry, sha });
  });
  for (const { name } of origins.worktrees) items.push({ kind: "linked_worktree", name });
  return items;
}

/** 起点として数える ref(名前の順 —— 拒否文が、worker が書いた順や packed-refs の行の順に依らない): 盤面が書いた ref は名前と値が合う間外し
 *  (ADR 0481 決定6)、`refs/stash` の値が stash の一番上の entry なら entry として1度だけ数える。 */
function originRefs({ refs }: GitDirOrigins, stash: readonly string[], boardRefs: readonly BoardRef[]): [string, string][] {
  return [...refs]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .filter(([ref, sha]) => !boardRefs.some((board) => board.ref === ref && board.value === sha) && !(ref === "refs/stash" && stash[0] === sha));
}

/** ADR 0481 決定4: tip から辿れない起点の値(sha ごとに1度、最初に名指した起点の名前つき)—— 取り置きが ref を書くもの。判定(`beyondBranch`)と
 *  同じ起点と同じ外し方で数える: HEAD・ref・進行中の操作の印、stash の entry、linked worktree の HEAD・ref・印。 */
export function unreachedOrigins(origins: CheckoutOrigins, reached: (sha: string) => boolean, boardRefs: readonly BoardRef[]): { sha: string; holds: string }[] {
  const kept: { sha: string; holds: string }[] = [];
  const keep = (sha: string | undefined, holds: string) => {
    if (sha !== undefined && !reached(sha) && !kept.some((origin) => origin.sha === sha)) kept.push({ sha, holds });
  };
  const walk = (dir: GitDirOrigins, where: string) => {
    keep(dir.head.sha, `${where}HEAD`);
    for (const [ref, sha] of originRefs(dir, origins.stash, boardRefs)) keep(sha, `${where}${ref}`);
    for (const { operation, shas } of dir.operations) for (const sha of shas) keep(sha, `${where}the ${operation} in progress`);
  };
  walk(origins, "");
  origins.stash.forEach((sha, entry) => keep(sha, `stash@{${entry}}`));
  for (const worktree of origins.worktrees) walk(worktree, `the linked worktree ${worktree.name}: `);
  return kept;
}

/** ADR 0481 決定3: 当たった項目を名指す事実(`fact`)と直し方(`fix`)—— 同じ項目は門でも作業台の入口でも取り置きの question でも同じ言い方をし、
 *  人間に向ける question は直し方を見せない。`branch` は書く先。 */
export function beyondBranchWording(item: BeyondBranchItem, branch: string): { fact: string; fix: string } {
  switch (item.kind) {
    case "head":
      return item.sha === undefined
        ? { fact: `HEAD is on ${item.symref}, which has no commit`, fix: `check out ${branch} (\`git checkout ${branch}\`) and commit your work there` }
        : {
            fact: `HEAD is ${item.symref ? `on ${item.symref}` : "detached"} at ${item.sha}, not at the tip of ${branch}`,
            fix: `check out ${branch} (\`git checkout ${branch}\`) and bring onto it the commits you need from ${item.sha} (\`git merge\` or \`git cherry-pick\`)`,
          };
    case "ref":
      return {
        fact: `${item.ref} points at ${item.sha}, which ${branch} does not contain`,
        fix: `delete it (\`git update-ref --no-deref -d ${item.ref}\`), first bringing onto ${branch} what it holds if it holds commits you need (\`git merge\` or \`git cherry-pick\`)`,
      };
    case "stash":
      return {
        fact: `stash@{${item.entry}} holds work that ${branch} does not have`,
        fix: `apply it on ${branch} and commit (\`git stash pop stash@{${item.entry}}\`) or drop it (\`git stash drop stash@{${item.entry}}\`)`,
      };
    case "operation":
      return { fact: `a \`git ${item.operation}\` is in progress`, fix: `finish it (\`git ${item.operation} --continue\`) or abort it (\`git ${item.operation} --abort\`)` };
    case "linked_worktree":
      return { fact: `the linked worktree ${item.name} is open`, fix: `commit what it holds on ${branch}, then remove it (\`git worktree remove ${item.name}\`)` };
  }
}

/** ADR 0481 決定3: 当たった項目を直し方とともに名指す1行(門と作業台の入口)。 */
export function describeBeyondBranch(item: BeyondBranchItem, branch: string): string {
  const { fact, fix } = beyondBranchWording(item, branch);
  return `${fact} — ${fix}`;
}

/** ADR 0491 決定1・5: 完了の門が拒む entry —— 軸と path。ブランチ外の作業の項目(`BeyondBranchItem`)とは別の項目で、作業はブランチの上にある。
 *  `.claude` の形は門の文が名指す object の種類も持つ。 */
export type RefusedEntry =
  | { axis: "unhideable_claude"; path: string; type: "symlink" | "gitlink" | "blob" }
  | { axis: "human_only"; path: string }
  | { axis: "gitlink"; path: string };

/** ADR 0491 決定3: 門が拒む entry の判定 —— fork 元、task の差分の始点(取れなければ無い)、当たった entry(門の順)。始点が無いか entry が
 *  あれば当たり。解放が fork 元を解けなければ(帰り先の無い系譜)fork 元は無く、`cause` が解けない理由(#4567 の spec 追記2)。 */
export type RefusedWork = { fork_source?: string; cause?: string; start?: string; entries: RefusedEntry[] };

/** ADR 0491 決定3・5: 門が拒む entry を名指す事実 —— 完了の門の拒否と、取り置きの event の読み手(question・次の pickup の注入)が同じ文で言う。
 *  直し方は門だけが足す。 */
export const refusedEntryFact = {
  unhideable: (path: string, type: string) => `the task branch tip has ${path} as a ${type}, so the board cannot hide the Claude settings behind it`,
  noSharedHistory: (forkSource: string) => `the task branch tip shares no history with its fork source ${forkSource}`,
  unresolvedStart: (cause: string) => `the board cannot tell where the task's changes start: ${cause}`,
  humanOnly: (start: string) => `the task branch tip changes a path from ${start}, where the task's changes start, and this path is written only by a human`,
  gitlink: (start: string) =>
    `the task branch tip adds or advances a submodule (gitlink) from ${start}, where the task's changes start; the record carries only this repository and cannot hold a submodule's commits`,
};

/** ADR 0491 決定5: 取り置きの理由として門が拒む entry を名指す行 —— 1 entry 1行、差分の軸は事実の後に path。始点が取れなければその事実の行。 */
export function refusedWorkFacts({ fork_source, cause, start, entries }: RefusedWork): string[] {
  const lines = entries.map((entry) => {
    if (entry.axis === "unhideable_claude") return refusedEntryFact.unhideable(entry.path, entry.type);
    const fact = entry.axis === "human_only" ? refusedEntryFact.humanOnly : refusedEntryFact.gitlink;
    return `${fact(start!)}: ${displayWorktreePath(entry.path)}`;
  });
  if (start !== undefined) return lines;
  return [...lines, fork_source === undefined ? refusedEntryFact.unresolvedStart(cause ?? "") : refusedEntryFact.noSharedHistory(fork_source)];
}
