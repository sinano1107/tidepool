import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { gitAnswers, recordedDiff, refsOrAbsent, workerRepoGitWithoutHistoryOverrides } from "./git.js";
import type { Task } from "./tasks.js";
import type { WireContract } from "./wire-contract.js";
import { WorkerTreeGitTimeoutError } from "./worker-tree-git-timeout.js";
import { diffForkSource, NoReturnLineageError, pickupKeptRefs, taskBranch, type WorkspaceConfig } from "./workspace.js";

// ADR 0485 決定3: 取り置きは、盤面が名前の場所で計算した差分として人間に見せる —— 人間の checkout には出さない。

/** 差分の byte 数の上限の初期値 —— 超えれば先頭だけ。 */
const KEPT_DIFF_LIMIT = 1024 * 1024;

type KeptWork = WireContract["GET /api/tasks/:id/kept-work/diff"];
type KeptDiffBase = Extract<KeptWork, { type: "commit" }>["base"];

/** 取り置きの question の pickup が取り置いた ref の名前。 */
export const listKeptWork = (named: WorkspaceConfig, ownerId: string, pickup: number): string[] => pickupKeptRefs(named, ownerId, pickup).map(({ ref }) => ref);

/** 取り置きの ref 1つ —— 一覧が出す ref だけを受ける。commit なら始点からの差分、commit でない object は種類と大きさだけ。object は replace ref と
 *  graft を通さずに読み(ADR 0369 決定7)、時間は ADR 0357 の上限。 */
export function readKeptWork(db: Db, named: WorkspaceConfig, owner: Task, pickup: number, ref: string, now: () => Date): KeptWork {
  const kept = pickupKeptRefs(named, owner.id, pickup).find((listed) => listed.ref === ref);
  if (!kept) throw new DomainError(`${JSON.stringify(ref)} is not a ref of this kept work`);
  const read = (...args: string[]) => workerRepoGitWithoutHistoryOverrides(named.path, ...args);
  try {
    const type = read("cat-file", "-t", kept.sha) as KeptWork["type"];
    if (type !== "commit") return { ref, type, size: Number(read("cat-file", "-s", kept.sha)) };
    const base = diffBase(db, named, owner, kept.sha, read, now);
    const { head, truncated } = recordedDiff(named.path, base.commit, kept.sha, KEPT_DIFF_LIMIT);
    return { ref, type, base, truncated, diff: head.toString() };
  } catch (err) {
    throw err instanceof WorkerTreeGitTimeoutError ? new DomainError(err.about("the kept work")) : err;
  }
}

/** 差分の始点: タスクブランチの tip(失われていれば fork 元)との merge-base。履歴を共有しなければ空の tree。 */
function diffBase(db: Db, named: WorkspaceConfig, owner: Task, sha: string, read: (...args: string[]) => string, now: () => Date): KeptDiffBase {
  const branch = `refs/heads/${taskBranch(owner.id)}`;
  const tip = refsOrAbsent(named.path, [branch]).get(branch);
  const against = tip || forkSourceForReading(db, named, owner, now);
  let commit: string | undefined;
  if (against !== undefined) gitAnswers(() => (commit = read("merge-base", against, sha)));
  return commit === undefined ? { from: "empty_tree" } : { from: tip ? "task_branch" : "fork_source", commit };
}

/** 帰り先を失った task には fork 元が無い(ADR 0421 決定3)が、人間はその取り置きも読む —— undefined。人間の読みは覚えた repo を照らさない:
 *  照らしは記録を書き、食い違えば Quarantine を立てる(ADR 0378 決定6)。 */
function forkSourceForReading(db: Db, named: WorkspaceConfig, owner: Task, now: () => Date): string | undefined {
  try {
    return diffForkSource(db, { ...named, checkRememberedRepo: (place) => place }, owner, now);
  } catch (err) {
    if (!(err instanceof NoReturnLineageError)) throw err;
    return undefined;
  }
}
