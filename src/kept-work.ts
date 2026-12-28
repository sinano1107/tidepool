import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { keptWorktreeRef } from "./events.js";
import { gitAnswers, recordedDiff, refsOrAbsent, treePathsFit, workerRepoGitWithoutHistoryOverridesUntil } from "./git.js";
import type { Task } from "./tasks.js";
import type { WireContract } from "./wire-contract.js";
import { WORKER_TREE_GIT_TIMEOUT_MS, WorkerTreeGitTimeoutError } from "./worker-tree-git-timeout.js";
import { diffForkSource, keptWorktreeRecord, NoReturnLineageError, pickupKeptRefs, taskBranch, type WorkspaceConfig } from "./workspace.js";

// ADR 0485 決定3: 取り置きは、盤面が名前の場所で計算した差分として人間に見せる —— 人間の checkout には出さない。

/** 差分の byte 数の上限の初期値 —— 超えれば先頭だけ。 */
const KEPT_DIFF_LIMIT = 1024 * 1024;
/** 差分の片側の tree の path の、byte 数の合計の上限の初期値 —— diff-tree は変わった path を全部 memory に並べてから書くので、超えれば読まない。
 *  実測(git 2.47)で約 8 MiB の短い path(117 万個)の差分が 317 MB を使う。 */
const KEPT_PATHS_LIMIT = 8 * 1024 * 1024;

type KeptWork = WireContract["GET /api/tasks/:id/kept-work/diff"];
type KeptDiffBase = Extract<KeptWork, { type: "commit" }>["base"];

/** 取り置きの question の pickup が取り置いた ref の名前。 */
export const listKeptWork = (named: WorkspaceConfig, ownerId: string, pickup: number): string[] => pickupKeptRefs(named, ownerId, pickup).map(({ ref }) => ref);

/** 取り置きの ref 1つ —— 一覧が出す ref だけを受ける。commit なら始点からの差分、commit でない object は種類と大きさだけ。object は replace ref と
 *  graft を通さずに読む(ADR 0369 決定7)。名前の場所の確かめ済みの byte の読みは普段は上限を持たない(ADR 0423 決定2・3)が、worker は読むのに時間の
 *  掛かる object を作れるので、object を読む手は全部で1つの上限を分け合う(spec #4533)。ref の一覧と fork 元の解決は今どおり上限を持たない。 */
export function readKeptWork(db: Db, named: WorkspaceConfig, owner: Task, pickup: number, ref: string, now: () => Date): KeptWork {
  const kept = pickupKeptRefs(named, owner.id, pickup).find((listed) => listed.ref === ref);
  if (!kept) throw new DomainError(`${JSON.stringify(ref)} is not a ref of this kept work`);
  const branch = `refs/heads/${taskBranch(owner.id)}`;
  const tip = refsOrAbsent(named.path, [branch]).get(branch);
  const forkSource = tip ? undefined : forkSourceForReading(db, named, owner, now);
  const deadline = Date.now() + WORKER_TREE_GIT_TIMEOUT_MS;
  const read = (...args: string[]) => workerRepoGitWithoutHistoryOverridesUntil(deadline, named.path, ...args);
  try {
    const type = read("cat-file", "-t", kept.sha) as KeptWork["type"];
    if (type !== "commit") return { ref, type, size: Number(read("cat-file", "-s", kept.sha)) };
    const base = diffBase(tip ? { from: "task_branch", commit: tip } : { from: "fork_source", commit: forkSource }, kept.sha, read);
    const excluded = ref === keptWorktreeRef(owner.id, pickup) ? keptWorktreeRecord(named, kept.sha).excluded : [];
    return { ref, type, base, excluded, ...keptDiff(named, base.commit, kept.sha, read, deadline) };
  } catch (err) {
    throw err instanceof WorkerTreeGitTimeoutError ? new DomainError(err.about("the kept work")) : err;
  }
}

/** `sha` までの差分。`git stash -u` の stash は untracked な file を3つ目の親(親の無い commit)だけに持つので、その差分を同じ上限の中で後ろに足す。 */
function keptDiff(named: WorkspaceConfig, base: string | undefined, sha: string, read: (...args: string[]) => string, deadline: number): { truncated: boolean; diff: string } {
  const parentsOf = (commit: string) => read("rev-list", "--parents", "-n", "1", commit).split(" ").slice(1);
  const parents = parentsOf(sha);
  const untracked = parents.length === 3 && parentsOf(parents[2]!).length === 0 ? parents[2] : undefined;
  for (const side of [base, sha, untracked]) {
    if (side !== undefined && !treePathsFit(named.path, side, KEPT_PATHS_LIMIT, deadline)) throw new DomainError("this kept work has too many files to show");
  }
  const tracked = recordedDiff(named.path, base, sha, KEPT_DIFF_LIMIT, deadline);
  const left = KEPT_DIFF_LIMIT - tracked.head.length;
  if (untracked === undefined || tracked.truncated || left === 0) return { truncated: tracked.truncated || untracked !== undefined, diff: tracked.head.toString() };
  const rest = recordedDiff(named.path, undefined, untracked, left, deadline);
  return { truncated: rest.truncated, diff: Buffer.concat([tracked.head, rest.head]).toString() };
}

/** 差分の始点: `against` —— タスクブランチの tip か、失われていれば fork 元 —— と `sha` の merge-base。無ければ空の tree。 */
function diffBase(against: { from: "task_branch" | "fork_source"; commit: string | undefined }, sha: string, read: (...args: string[]) => string): KeptDiffBase {
  const tip = against.commit;
  let commit: string | undefined;
  if (tip !== undefined) gitAnswers(() => (commit = read("merge-base", tip, sha)));
  return commit === undefined ? { from: "empty_tree" } : { from: against.from, commit };
}

/** 帰り先を失った task には fork 元が無い(ADR 0421 決定3)が、人間はその取り置きも読む —— undefined。人間の読みは覚えた repo を照らさない:
 *  照らしは記録を書き、食い違えば Quarantine を立てる(ADR 0378 決定8)。 */
function forkSourceForReading(db: Db, named: WorkspaceConfig, owner: Task, now: () => Date): string | undefined {
  try {
    return diffForkSource(db, { ...named, checkRememberedRepo: (place) => place }, owner, now);
  } catch (err) {
    if (!(err instanceof NoReturnLineageError)) throw err;
    return undefined;
  }
}
