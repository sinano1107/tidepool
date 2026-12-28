import { BOARD_ACTOR_ID } from "./actor-id.js";
import type { CompletionInput } from "./completion-records.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { displayWorktreePath } from "./git.js";
import type { InstructionStop } from "./instruction-files.js";
import { judgeOwnInstructionChanges, raiseInstructionStop, recordInstructionTrust } from "./instruction-stop.js";
import { hasContentToLand } from "./landing.js";
import { protectedBranchRef } from "./pickup-predicates.js";
import { assertCompletable, completeReportedTask, finishTask, getTask, inInterviewRoomTree, reportCompletion, resolverMarkOf, type Task } from "./tasks.js";
import type { CompletionDeclaration } from "./tree-context-fields.js";
import { acceptWorkerTip, resolutionNeedsReview, resolverRetirement, type TaskCheckoutPlace, type WorkspaceConfig } from "./workspace.js";

/** 門を通った完了を記録し、verb が返す status を答える。呼び手は後始末の印と同じ transaction の中で呼ぶ
 *  (ADR 0539 決定2)。門との間に await を挟まない —— 挟むと、門が判じた後に盤面が動いた状態で記録する。 */
export type RecordCompletion = (input: CompletionInput, at: Date) => Pick<Task, "id" | "status">;

/** worker の完了の門(ADR 0539 決定2)。`acceptWorkerTip` が判じて `task/<id>` に書いた tip について、完了してよいかを続けて判じる。worker に直せる
 *  当たりは DomainError で拒み、ほかの失敗はそのまま投げる —— 拒否か回収かは呼び手が分ける(ADR 0424)。`maintainers` は指示の file に当たりが
 *  あるときだけ呼ぶ(ADR 0448 決定3)—— 当たらない完了を registry の読みの失敗で回収しない。呼ぶのは記録の transaction の外 —— 読みの失敗は
 *  session を回収するので、中で呼ぶと回収の書き込みが巻き戻る(ADR 0424 決定2)。最後の引数は spawn の時点の宣言(ADR 0453 決定4)。 */
export function gateWorkerCompletion(
  db: Db,
  place: TaskCheckoutPlace,
  task: Task,
  agent: string,
  now: () => Date,
  maintainers: () => ReadonlySet<string>,
  { fields, prBody }: CompletionDeclaration,
): RecordCompletion {
  const { namedPlace } = place;
  const { tip, forkSource, judged, uncommitted } = acceptWorkerTip(db, place, task.id, now(), "completion_gate");
  if (uncommitted.length > 0) {
    throw new DomainError(
      "the task workspace has uncommitted changes — commit them on the task branch first, " +
        "with a message whose body says what changed and why in a few lines, readable from " +
        `the git history alone, then call complete_task again\n${uncommitted.map((path) => `- ${displayWorktreePath(path)}`).join("\n")}`,
    );
  }
  // ADR 0504 決定3: 書く先と運ばれる側がもう導かれない解き手は、完了させずに盤面の名義で cancel する
  const retire = resolverRetirement(db, namedPlace, task, now);
  if (retire) {
    return (_input, at) => {
      retire(at);
      return { id: task.id, status: "cancelled" };
    };
  }
  // ADR 0482 決定8: 解き手の解決に review が要るかは門が通した tip で判じ、完了の記録に載せる —— 承認 question で止めた完了もこの記録で完了する
  const needsReview = resolutionNeedsReview(db, namedPlace, task.id, judged);
  // ADR 0448 決定4・8: ①は未 commit の検査の後に掛ける(先に掛けると未 commit の作業が解放の退避に入る)。面接室の木には掛けない
  const instructions = inInterviewRoomTree(db, task) ? undefined : judgeOwnInstructionChanges(db, namedPlace, task, agent, judged, maintainers);
  // ADR 0453 決定6: 門が通した tip に着地する中身があれば、形を渡された根は PR 本文を書く
  const prBodyDemand = prBody && (hasContentToLand(namedPlace, tip, protectedBranchRef(namedPlace)) ? "required" : "optional");
  return (input, at) => {
    // ADR 0457 決定2: 門が判じた fork 元を完了の記録に凍らせる
    const records = { ...assertCompletable(db, task, input, fields, prBodyDemand), fork_source: forkSource, ...(needsReview && { resolution_review: true as const }) };
    if (instructions && instructions.untrusted.length > 0) {
      // ADR 0448 決定4 ①: 拒まず承認 question に —— 完了の拒否(記録の欠け・未完了の子)は先に掛け、worker には今の成功の応答を返す(worker は待たない)。
      // ADR 0466 決定1・2: 完了を出した記録は受け取ったここで書く。ADR 0478 決定5: 記録の tip は載せない(答えの時点の値を書く)
      reportCompletion(db, task, records, agent, at, "worker");
      raiseInstructionStop(db, task, namedPlace, instructions, "completion_gate", records, at);
      return { id: task.id, status: "done" };
    }
    const { id, status } = finishTask(db, task, { ...records, recorded_tip: tip }, agent, at, "worker");
    // ADR 0448 決定3: 保守役の門が通した entry は、書き換えられない限り祖先の門も通す —— 完了と同じ transaction で記録する
    if (instructions?.maintainer) recordInstructionTrust(db, namedPlace.name, instructions.hits, "maintainer", task.id, at);
    return { id, status };
  };
}

/** 承認 question が止めた完了を盤面が通す(ADR 0448 決定4 / ADR 0539 決定3): worker が出した記録で完了させる —— merge back は撃たず、回答が突く
 *  収束が運ぶ(ADR 0492 決定4)。tip は判じ直さない。呼び手の transaction の中で。
 *  ADR 0466 決定2: 完了を出した記録は止めたときに worker の session の中で書いてある —— 盤面は task が完了した記録だけを書く。
 *  ADR 0478 決定5: 記録の tip は答えの時点の `task/<id>`(`tip`)—— 止めた時点の記録からは取らない。
 *  #4516: 解き手の解決に review が要るかは門が判じた tip でだけ分かる —— 盤面が戻した版(revert and continue)で tip が動いた解き手は、判じていない
 *  解決として review に回す(fail-closed)。 */
export function passStoppedCompletion(db: Db, named: WorkspaceConfig, stop: InstructionStop, tip: string, now: () => Date): void {
  if (!stop.completion_records) throw new DomainError("completion records are missing from this instruction stop");
  // ADR 0504 決定3: worker の完了の門と同じ判定
  const retire = resolverRetirement(db, named, { id: stop.task_id }, now);
  if (retire) {
    retire(now());
    return;
  }
  const unjudged = tip !== stop.tip && resolverMarkOf(db, stop.task_id) !== undefined;
  completeReportedTask(db, getTask(db, stop.task_id)!, { ...stop.completion_records, recorded_tip: tip, ...(unjudged && { resolution_review: true as const }) }, BOARD_ACTOR_ID, now(), "board");
}
