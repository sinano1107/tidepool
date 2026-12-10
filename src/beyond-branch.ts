// ADR 0481 決定1・2: 「checkout の作業は書く先のブランチの tip で表せなければならない」の判定の核 —— 起点と到達の答えから、当たった項目を返す。
// 読み手(信頼しない checkout の読み)は src/workspace.ts にある。

/** HEAD: 書く先を指す symref(`symref`)か detached の sha。symref の先が commit を持たなければ(orphan)`sha` は無い。 */
export type HeadOrigin = { symref?: string; sha?: string };

/** 進行中の操作の印(ADR 0481 決定1 —— `MERGE_HEAD`・`CHERRY_PICK_HEAD`・`REVERT_HEAD`・`rebase-merge/`・`rebase-apply/`)。 */
export type Operation = "merge" | "cherry-pick" | "revert" | "rebase" | "am";

/** 1つの git dir(本体か linked worktree)の起点。`refs` は名前 → 値(symref は先の ref が数えるので持たない)、`shas` は値の読めた印の sha。 */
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
  // ref は名前の順 —— 拒否文が、worker が書いた順や packed-refs の行の順に依らない
  for (const [ref, sha] of [...origins.refs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (boardRefs.some((board) => board.ref === ref && board.value === sha)) continue;
    // `refs/stash` の値は stash の一番上の entry —— entry として1度だけ名指す
    if (ref === "refs/stash" && origins.stash[0] === sha) continue;
    if (!reached(sha)) items.push({ kind: "ref", ref, sha });
  }
  origins.stash.forEach((sha, entry) => {
    if (!reached(sha)) items.push({ kind: "stash", entry, sha });
  });
  for (const { name } of origins.worktrees) items.push({ kind: "linked_worktree", name });
  return items;
}

/** ADR 0481 決定3: 当たった項目を直し方とともに名指す1行 —— 同じ項目は門でも作業台の入口でも同じ言い方をする。`branch` は書く先。 */
export function describeBeyondBranch(item: BeyondBranchItem, branch: string): string {
  switch (item.kind) {
    case "head":
      return item.sha === undefined
        ? `HEAD is on ${item.symref}, which has no commit — check out ${branch} (\`git checkout ${branch}\`) and commit your work there`
        : `HEAD is ${item.symref ? `on ${item.symref}` : "detached"} at ${item.sha}, not at the tip of ${branch} — check out ${branch} (\`git checkout ${branch}\`) ` +
            `and bring onto it the commits you need from ${item.sha} (\`git merge\` or \`git cherry-pick\`)`;
    case "ref":
      return `${item.ref} points at ${item.sha}, which ${branch} does not contain — delete it (\`git update-ref -d ${item.ref}\`), ` +
        `first bringing onto ${branch} what it holds if it holds commits you need (\`git merge\` or \`git cherry-pick\`)`;
    case "stash":
      return `stash@{${item.entry}} holds work that ${branch} does not have — apply it on ${branch} and commit (\`git stash pop stash@{${item.entry}}\`) or drop it (\`git stash drop stash@{${item.entry}}\`)`;
    case "operation":
      return `a \`git ${item.operation}\` is in progress — finish it (\`git ${item.operation} --continue\`) or abort it (\`git ${item.operation} --abort\`)`;
    case "linked_worktree":
      return `the linked worktree ${item.name} is open — commit what it holds on ${branch}, then remove it (\`git worktree remove ${item.name}\`)`;
  }
}
