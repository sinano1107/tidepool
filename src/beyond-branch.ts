// ADR 0481 決定1・2: 「checkout の作業は書く先のブランチの tip で表せなければならない」の判定の核 —— 起点と到達の答えから、当たった項目を返す。
// 読み手(信頼しない checkout の読み)は src/untrusted-checkout.ts にある。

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

/** 判定の引数: 外す盤面の ref と HEAD の条件(task の checkout は HEAD の commit が tip と同じ、作業台は HEAD が書く先を指す symref)。 */
type BeyondBranchArgs = { boardRefs: readonly BoardRef[]; headOn: (head: HeadOrigin) => boolean };

/** ADR 0481 決定1: 基準(HEAD の条件・進行中の操作なし・linked worktree なし)と到達(どの起点の object も tip から辿れる)を判じる。
 *  `reached` は tip から辿れる sha の答え —— replace と grafts を効かせない答えを呼び手が渡す。 */
export function beyondBranch(origins: CheckoutOrigins, reached: (sha: string) => boolean, { boardRefs, headOn }: BeyondBranchArgs): BeyondBranchItem[] {
  // 進行中の操作が先 —— 止まった rebase の最初の直し方は、HEAD を戻すことでなく rebase を終えるか止めること
  const items: BeyondBranchItem[] = origins.operations.map(({ operation }) => ({ kind: "operation", operation }));
  if (!headOn(origins.head)) items.push({ kind: "head", ...origins.head });
  for (const [ref, sha] of originRefs(origins, origins.stash, writtenValues(boardRefs))) {
    if (!reached(sha)) items.push({ kind: "ref", ref, sha });
  }
  origins.stash.forEach((sha, entry) => {
    if (!reached(sha)) items.push({ kind: "stash", entry, sha });
  });
  for (const { name } of origins.worktrees) items.push({ kind: "linked_worktree", name });
  return items;
}

/** 盤面が書いた ref の名前 → 値。 */
const writtenValues = (boardRefs: readonly BoardRef[]) => new Map(boardRefs.map(({ ref, value }) => [ref, value]));

/** 起点として数える ref(名前の順 —— 拒否文が、worker が書いた順や packed-refs の行の順に依らない): 盤面が書いた ref は名前と値が合う間外し
 *  (ADR 0481 決定6)、`refs/stash` の値が stash の一番上の entry なら entry として1度だけ数える。 */
function originRefs({ refs }: GitDirOrigins, stash: readonly string[], written: ReadonlyMap<string, string>): [string, string][] {
  return [...refs]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .filter(([ref, sha]) => written.get(ref) !== sha && !(ref === "refs/stash" && stash[0] === sha));
}

/** ADR 0481 決定4: tip から辿れない起点の値(sha ごとに1度、最初に名指した起点の名前つき)—— 取り置きが ref を書くもの。判定(`beyondBranch`)と
 *  同じ起点と同じ外し方で数える: HEAD・ref・進行中の操作の印、stash の entry、linked worktree の HEAD・ref・印。 */
export function unreachedOrigins(origins: CheckoutOrigins, reached: (sha: string) => boolean, boardRefs: readonly BoardRef[]): { sha: string; holds: string; worktree?: string }[] {
  const kept: { sha: string; holds: string; worktree?: string }[] = [];
  const keep = (sha: string | undefined, holds: string, worktree?: string) => {
    if (sha !== undefined && !reached(sha) && !kept.some((origin) => origin.sha === sha)) kept.push({ sha, holds, ...(worktree !== undefined && { worktree }) });
  };
  const written = writtenValues(boardRefs);
  const walk = (dir: GitDirOrigins, where: string, worktree?: string) => {
    keep(dir.head.sha, `${where}HEAD`, worktree);
    for (const [ref, sha] of originRefs(dir, origins.stash, written)) keep(sha, `${where}${ref}`, worktree);
    for (const { operation, shas } of dir.operations) for (const sha of shas) keep(sha, `${where}the ${operation} in progress`, worktree);
  };
  walk(origins, "");
  origins.stash.forEach((sha, entry) => keep(sha, `stash@{${entry}}`));
  for (const worktree of origins.worktrees) walk(worktree, `the linked worktree ${worktree.name}: `, worktree.name);
  return kept;
}

/** HEAD だけが持つ commit の運び方 —— 門と作業台の入口が同じ文を使う(ADR 0481 決定3)。 */
export const bringOntoIt = (sha: string) => `bring onto it the commits you need from ${sha} (\`git merge\` or \`git cherry-pick\`)`;

/** ADR 0481 決定3: 当たった項目を名指す事実(`fact`)と直し方(`fix`)—— 同じ項目は門でも作業台の入口でも取り置きの question でも同じ言い方をし、
 *  人間に向ける question は直し方を見せない。例外は作業台の入口の merge・branch・stash と HEAD の書き出しで、`humanWorkLeft`(src/workbench.ts)が
 *  作業台の言い方をする。linked worktree も例外で、完了の門と出題の門は確かめた path か、確かめられないこと(`null`)を `linkedPath` に渡し、
 *  直し方(path があれば事実も)がほかの読み手と違う。`branch` は書く先。 */
export function beyondBranchWording(item: BeyondBranchItem, branch: string, linkedPath?: string | null): { fact: string; fix: string } {
  switch (item.kind) {
    case "head":
      return item.sha === undefined
        ? { fact: `HEAD is on ${item.symref}, which has no commit`, fix: `check out ${branch} (\`git checkout ${branch}\`) and commit your work there` }
        : {
            fact: `HEAD is ${item.symref ? `on ${item.symref}` : "detached"} at ${item.sha}, not at the tip of ${branch}`,
            fix: `check out ${branch} (\`git checkout ${branch}\`) and ${bringOntoIt(item.sha)}`,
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
    case "linked_worktree": {
      const fact = `the linked worktree ${item.name} is open`;
      const preserve = `bring its commits and uncommitted work onto ${branch}`;
      // Only the completion gate and the probe gate supply a path or report that no path could be confirmed.
      if (linkedPath === undefined) return { fact, fix: `${preserve}, then remove it by path (\`git worktree remove <path>\`; \`git worktree list\` shows the path)` };
      const registration = markdownCommand(`rm -r -- ${shellWord(`./.git/worktrees/${item.name}`)}`);
      if (linkedPath !== null) {
        const path = shellWord(`./${linkedPath}`);
        return {
          fact: `${fact} at ${path}`,
          fix: `unlock it if locked and remove it (${markdownCommand(`git worktree remove --force -- ${path}`)}). If Git cannot remove it, remove just its registration (${registration}). Clear the remaining directory only after removing any linked worktrees underneath it`,
        };
      }
      return {
        fact,
        fix: `${preserve} if it still has work. From the task checkout, unlock and remove an accessible worktree by path (\`git worktree remove --force -- <path>\`), or prune a missing worktree (\`git worktree prune --expire now\`). If the registration remains, remove just that registration (${registration})`,
      };
    }
  }
}

const shellWord = (word: string) => /[\r\n\t]/.test(word)
  ? `$'${word.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\r", "\\r").replaceAll("\n", "\\n").replaceAll("\t", "\\t")}'`
  : `'${word.replaceAll("'", "'\\''")}'`;

function markdownCommand(command: string): string {
  const fence = "`".repeat(1 + Math.max(0, ...(command.match(/`+/g) ?? []).map((run) => run.length)));
  return `${fence}${command}${fence}`;
}

/** ADR 0481 決定3: 当たった項目を直し方とともに名指す1行(門と作業台の入口)。 */
export function describeBeyondBranch(item: BeyondBranchItem, branch: string, linkedPath?: string | null): string {
  const { fact, fix } = beyondBranchWording(item, branch, linkedPath);
  return `${fact} — ${fix}`;
}
