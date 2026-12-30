/** commit の id から、それを書いた task の作業記録を引く(ADR 0551 決定10)。commit には何も書かず、盤面の ref の書き込みの記録(ADR 0478)から導く。 */
import { passedCompletionView } from "./completion-records.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { listEvents, type RefWriteReason } from "./events.js";
import { boardGit, GitToolError, isAncestor } from "./git.js";
import { citedCommitObject } from "./github-auth.js";
import { type BoardTask, getTask, passedCompletionId, presentTask, type Task } from "./tasks.js";
import { resolverValuesOf, type WorkspaceConfig } from "./workspace.js";

/** task 自身の書き込み —— worker の tip を `task/<id>` に書く理由。merge back・追いつき・取り込み・戻しは、ほかの手が書いた commit を運ぶ。 */
const OWN_WRITES: readonly RefWriteReason[] = ["completion_gate", "conflict_handoff", "release"];

type LogRecord = { id: number; [field: string]: unknown };

type CommitTaskLog =
  | { kind: "written_by"; commit: string; task: Pick<BoardTask, "id" | "title" | "status">; records: LogRecord[] }
  | { kind: "ambiguous" }
  | { kind: "not_a_task_commit" };

/** git が見せる形の commit の id —— 短い形と、`git blame` が境の commit の前に付ける `^` を受ける。 */
export function commitIdOf(given: string): string {
  const id = /^\^?([0-9a-f]{4,64})$/i.exec(given.trim())?.[1];
  if (id === undefined) throw new DomainError(`not a commit id: ${given}`);
  return id.toLowerCase();
}

export function taskLogOfCommit(db: Db, place: Pick<WorkspaceConfig, "name" | "path">, given: string): CommitTaskLog {
  const id = commitIdOf(given);
  const writes = ownWrites(db, place.name);
  if (writes.length === 0) return { kind: "not_a_task_commit" };
  const firstParent = firstParents(place.path, writes);
  // 書き直しの前の値が消えていれば、その task の1つ前の書き込みの始点から数える
  const starts = new Map<string, string>();
  for (const write of writes) {
    if (!firstParent.has(write.old)) write.old = starts.get(write.task_id) ?? write.old;
    starts.set(write.task_id, write.old);
  }
  const commit = citedCommitObject(place.path, id);
  if (commit === null) return { kind: "ambiguous" };
  const writer = commit && writes.find((write) => wrote(db, place, firstParent, write, commit));
  if (!writer) return { kind: "not_a_task_commit" };
  const { id: taskId, title, status } = presentTask(db, { id: writer.task_id });
  return { kind: "written_by", commit, task: { id: taskId, title, status }, records: taskLogRecords(db, getTask(db, taskId)!) };
}

/** task の全部の session の作業記録を、書いた順に。答えた項目の名前と、別の task には渡さないメモ(ADR 0551 決定5)の id は外す。完了には、通ったかと、
 *  報告の後に盤面が戻した指示の file(ADR 0466 決定9)を付ける。 */
function taskLogRecords(db: Db, task: Task): LogRecord[] {
  const passed = passedCompletionId(db, task);
  const { instruction_files_reverted_by_board } = passedCompletionView(task);
  return listEvents(db, task.id).flatMap(({ id, payload }): LogRecord[] => {
    switch (payload.kind) {
      case "fact_recorded":
        return [{ id, fact: payload.fact }];
      case "decision_logged":
        return [{ id, ...(payload.decision ? forReader(payload.decision) : { decision: payload.line }) }];
      case "finding_recorded": {
        const { kind: _, ...finding } = payload;
        return [{ id, ...forReader(finding) }];
      }
      case "completion_reported":
        if (!payload.completion) return [];
        return [{ id, ...forReader(payload.completion), accepted: id === passed, ...(id === passed && instruction_files_reverted_by_board && { instruction_files_reverted_by_board }) }];
      default:
        return [];
    }
  });
}

const forReader = <T extends { answers?: unknown; notes?: unknown }>({ answers: _, notes: __, ...record }: T) => record;

type OwnWrite = { task_id: string; old: string; new: string };

/** この workspace の task 自身の書き込みを、書いた順に。task から引くのは、events の index が task で始まるため。 */
function ownWrites(db: Db, workspace: string): OwnWrite[] {
  return db
    .prepare(
      `SELECT e.task_id, e.payload ->> '$.old' AS old, e.payload ->> '$.new' AS new
       FROM tasks t CROSS JOIN events e ON e.task_id = t.id AND e.kind = 'ref_written'
       WHERE e.payload ->> '$.workspace' = ? AND e.payload ->> '$.ref' = 'refs/heads/task/' || t.id
         AND e.payload ->> '$.reason' IN (SELECT value FROM json_each(?))
       ORDER BY e.id`,
    )
    .all(workspace, JSON.stringify(OWN_WRITES)) as OwnWrite[];
}

/** 書いた値から first-parent でたどれる commit と、その第1親。書き込みごとに git を起こすと数秒かかるので、1回でまとめて読む(#5247 の実測)。 */
function firstParents(repo: string, writes: readonly OwnWrite[]): Map<string, string | undefined> {
  const tips = [...new Set(writes.flatMap((write) => [write.old, write.new]))];
  // 書き直された commit は、いずれ git が消す —— 残りは引けるので、無い tip は飛ばす。1つも無ければ、記録と違う repo か壊れた repo を読んでいる
  const listed = boardGit(repo, "rev-list", "--first-parent", "--parents", "--ignore-missing", ...tips);
  if (listed === "") throw new GitToolError(`none of the commits the board recorded are in ${repo}`);
  return new Map(listed.split("\n").map((line) => line.split(" ") as [string, string | undefined]));
}

/** `write` が `commit` を task のブランチに足したか。取り込んだ `main` を数えないように、first-parent だけをたどる。解き手の merge は親の順を
 *  問われない(ADR 0482 決定6)ので、相手側の値にある commit も外す。 */
function wrote(db: Db, place: { path: string }, firstParent: Map<string, string | undefined>, write: OwnWrite, commit: string): boolean {
  for (let at: string | undefined = write.new; at !== undefined && at !== write.old; at = firstParent.get(at)) {
    if (at !== commit) continue;
    const counterpart = resolverValuesOf(db, write.task_id)?.counterpart;
    return ![write.old, counterpart].some((held) => held !== undefined && isAncestor(place, commit, held, boardGit));
  }
  return false;
}
