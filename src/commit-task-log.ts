/** commit の id から、それを書いた task の作業記録を引く(ADR 0551 決定10)。commit には何も書かず、盤面の ref の書き込みの記録(ADR 0478)から導く。 */
import { revertedFiles } from "./completion-records.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { listEvents, passedCompletionId, type RefWriteReason } from "./events.js";
import { boardGit, GitToolError, isAncestor, requiredRef } from "./git.js";
import { citedCommitObject } from "./github-auth.js";
import { exactProtectedBranchRef } from "./pickup-predicates.js";
import { answerWithFinding } from "./task-log-rows.js";
import { type BoardTask, getTask, presentTask, type Task } from "./tasks.js";
import { resolverValuesOf, type WorkspaceConfig } from "./workspace.js";

/** task 自身の書き込み —— worker の tip を `task/<id>` に書く理由。merge back・追いつき・取り込み・戻しは、ほかの手が書いた commit を運ぶ。 */
const OWN_WRITES: readonly RefWriteReason[] = ["completion_gate", "conflict_handoff", "release"];

type LogRecord = { id: number; [field: string]: unknown };

type CommitTaskLog =
  | { kind: "written_by"; commit: string; task: Pick<BoardTask, "id" | "title" | "status">; records: LogRecord[] }
  | { kind: "ambiguous" }
  | { kind: "not_a_task_commit" }
  | { kind: "could_not_check" };

/** git が見せる形の commit の id —— 短い形と、`git blame` が境の commit の前に付ける `^` を受ける。 */
export function commitIdOf(given: string): string {
  const id = /^\^?([0-9a-f]{4,64})$/i.exec(given.trim())?.[1];
  if (id === undefined) throw new DomainError(`not a commit id: ${given}`);
  return id.toLowerCase();
}

export function taskLogOfCommit(db: Db, place: WorkspaceConfig, given: string): CommitTaskLog {
  const id = commitIdOf(given);
  const writes = taskBranchWrites(db, place.name);
  if (writes.length === 0) return { kind: "not_a_task_commit" };
  const history = historyOf(place, writes);
  // 書き直しの前の値が消えていれば、その task の1つ前の書き込みの始点から数える
  const starts = new Map<string, string>();
  const spans = writes.map((write) => {
    const start = history.parents.has(write.old) ? write.old : (starts.get(write.task_id) ?? write.old);
    starts.set(write.task_id, start);
    return { ...write, start };
  });
  const commit = citedCommitObject(place.path, id);
  if (commit === null) return { kind: "ambiguous" };
  if (commit === undefined) return goneCommit(db, writes, id);
  const added = (span: (typeof spans)[number]) => wrote(db, place, history, span, commit);
  const writer = spans.find((span) => span.own && added(span));
  if (writer) return writtenBy(db, writer.task_id, commit);
  // 書いた手を知らない書き込みは、盤面自身の merge だったかもしれない
  return { kind: spans.some((span) => !span.own && added(span)) ? "could_not_check" : "not_a_task_commit" };
}

/** git にもう無い id の答え —— 書いた値の記録とだけ照らす。 */
function goneCommit(db: Db, writes: readonly TaskBranchWrite[], id: string): CommitTaskLog {
  const recorded = writes.filter((write) => write.new.startsWith(id));
  if (recorded.length === 0) return { kind: "not_a_task_commit" };
  if (new Set(recorded.map((write) => write.new)).size > 1) return { kind: "ambiguous" };
  const writers = new Set(recorded.filter((write) => write.own).map((write) => write.task_id));
  return writers.size === 1 ? writtenBy(db, [...writers][0]!, recorded[0]!.new) : { kind: "could_not_check" };
}

function writtenBy(db: Db, taskId: string, commit: string): CommitTaskLog {
  const { id, title, status } = presentTask(db, { id: taskId });
  return { kind: "written_by", commit, task: { id, title, status }, records: taskLogRecords(db, getTask(db, id)!) };
}

/** task の全部の session の作業記録を、書いた順に。答えた項目の名前と、別の task には渡さないメモ(ADR 0551 決定5)の id は外す。完了には、通ったかと、
 *  報告の後に盤面が戻した指示の file(ADR 0466 決定9)を付ける。 */
function taskLogRecords(db: Db, task: Task): LogRecord[] {
  const passed = passedCompletionId(db, task);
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
      case "finding_answered":
        return [{ id, ...forReader(answerWithFinding(db, payload)) }];
      case "completion_reported":
        if (!payload.completion) return [];
        return [{ id, ...forReader(payload.completion), accepted: id === passed, ...(id === passed && revertedFiles(task)) }];
      default:
        return [];
    }
  });
}

const forReader = <T extends { answers?: unknown; notes?: unknown }>({ answers: _, notes: __, ...record }: T) => record;

/** `own` が 0 なら、書いた手を知らない書き込み。 */
type TaskBranchWrite = { task_id: string; old: string; new: string; own: 0 | 1 };

/** この workspace の `task/<id>` への、task 自身の書き込みと、落ちた盤面が残した書いた手を知らない書き込み(ADR 0478 決定4)を、書いた順に。ref を作った
 *  だけか消しただけの後者は、commit を足していないので除く。task から引くのは、events の index が task で始まるため。 */
function taskBranchWrites(db: Db, workspace: string): TaskBranchWrite[] {
  return db
    .prepare(
      `SELECT e.id, e.task_id, e.payload ->> '$.old' AS old, e.payload ->> '$.new' AS new, 1 AS own
       FROM tasks t CROSS JOIN events e ON e.task_id = t.id AND e.kind = 'ref_written'
       WHERE e.payload ->> '$.workspace' = :workspace AND e.payload ->> '$.ref' = 'refs/heads/task/' || t.id
         AND e.payload ->> '$.reason' IN (SELECT value FROM json_each(:own))
       UNION ALL
       SELECT e.id, substr(e.payload ->> '$.ref', length('refs/heads/task/') + 1), e.payload ->> '$.old', e.payload ->> '$.new', 0
       FROM events e
       WHERE e.task_id IS NULL AND e.kind = 'ref_written_without_task' AND e.payload ->> '$.reason' = 'unknown'
         AND e.payload ->> '$.workspace' = :workspace AND e.payload ->> '$.ref' LIKE 'refs/heads/task/%'
         AND e.payload ->> '$.old' <> '' AND e.payload ->> '$.new' <> ''
       ORDER BY 1`,
    )
    .all({ workspace, own: JSON.stringify(OWN_WRITES) }) as TaskBranchWrite[];
}

/** 各 commit の親と、保護ブランチの first-parent の列。 */
type History = { parents: Map<string, string[]>; onProtected: Set<string> };

/** 書いた値と保護ブランチからたどれる履歴。書き込みごとに git を起こすと数秒かかるので、1回でまとめて読む(#5247 の実測)。 */
function historyOf(place: WorkspaceConfig, writes: readonly TaskBranchWrite[]): History {
  const recorded = [...new Set(writes.flatMap((write) => [write.old, write.new]))];
  const protectedTip = requiredRef(place.path, exactProtectedBranchRef(place), boardGit);
  // 書き直された commit は、いずれ git が消す —— 残りは引けるので、無い tip は飛ばす。1つも無ければ、記録と違う repo か壊れた repo を読んでいる
  const listed = boardGit(place.path, "rev-list", "--parents", "--ignore-missing", protectedTip, ...recorded);
  const parents = new Map(listed.split("\n").map((line): [string, string[]] => {
    const [sha, ...of] = line.split(" ");
    return [sha!, of];
  }));
  if (!recorded.some((sha) => parents.has(sha))) throw new GitToolError(`none of the commits the board recorded are in ${place.path}`);
  const onProtected = new Set<string>();
  for (let at: string | undefined = protectedTip; at !== undefined; at = parents.get(at)?.[0]) onProtected.add(at);
  return { parents, onProtected };
}

/** `span` の書き込みが `commit` を task のブランチに足したか。取り込んだ commit を数えないように first-parent をたどり、保護ブランチの列には入らない ——
 *  盤面の着地はいつも merge commit を書く(ADR 0418 決定1)ので、task の commit はその列に無い。親を逆にした merge では第1親がその列にあるので、
 *  次の親へ進む。解き手の merge は親の順を問われない(ADR 0482 決定6)ので、相手側の値にある commit も外す。 */
function wrote(db: Db, place: WorkspaceConfig, { parents, onProtected }: History, span: TaskBranchWrite & { start: string }, commit: string): boolean {
  if (onProtected.has(commit)) return false;
  const next = (sha: string) => parents.get(sha)?.find((parent) => parent === span.start || !onProtected.has(parent));
  for (let at: string | undefined = span.new; at !== undefined && at !== span.start && !onProtected.has(at); at = next(at)) {
    if (at !== commit) continue;
    const counterpart = resolverValuesOf(db, span.task_id)?.counterpart;
    return ![span.start, counterpart].some((held) => held !== undefined && isAncestor(place, commit, held, boardGit));
  }
  return false;
}
