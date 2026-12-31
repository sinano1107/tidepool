/** task の session が持つ盤面 verb の集合の正本。worker MCP の登録・Codex の宣言・spawn の文面が読む verb は、ここが返す完成した集合だけ。
 *  例外は記憶の節と指針の節の選び分け(memory.ts の buildMemoryInjection / injectsMemoryIndex)で、行の主題を読む(ADR 0283 決定1)。
 *  記憶・meta-review の module の述語を読むので、それらに import される tasks.ts には置けない。GitHub の verb と代理 MCP の tool は含まない。 */
import type { Db } from "./db.js";
import { memoryRepairKinds } from "./memory.js";
import { MEMORY_META_REVIEW_VERBS, MEMORY_REPAIR_VERBS, META_REVIEW_SUBJECTS, type ROUTING_META_REVIEW_VERBS, repairJudgments, WORKER_MEMORY_VERBS } from "./meta-review.js";
import {
  auditedPosedEventId,
  getTask,
  holdsReviewStage,
  interviewFields,
  isRca,
  lineageSubjectOf,
  META_REVIEW_COMPLETION,
  repairsLeft,
  resolverMarkOf,
  whyNoReturnDestination,
  writesTaskLog,
} from "./tasks.js";

/** 基本の一覧: task の無い接続の面で、task ごとの差し替えの土台。 */
export const BASE_BOARD_VERBS = [
  "get_current_task",
  "list_agents",
  "complete_task",
  "log_decision",
  "note",
  "decompose",
  "escalate",
  "declare_premise_breach",
  "continue_decomposition",
  "redecompose",
  "record_knowledge",
  "define_memory_branch",
  "browse_memory",
  "search_memory",
  "read_memory",
  "read_task_log",
  "propose_from_material",
] as const;

type BoardVerb =
  | (typeof BASE_BOARD_VERBS)[number]
  | (typeof MEMORY_META_REVIEW_VERBS)[number]
  | (typeof MEMORY_REPAIR_VERBS)[number]
  | (typeof ROUTING_META_REVIEW_VERBS)[number]
  | (typeof META_REVIEW_COMPLETION)[keyof typeof META_REVIEW_COMPLETION]
  | "complete_audit"
  | "complete_rca"
  | "pose_probe"
  | "complete_interview"
  | "report_broken_probe"
  | "hand_conflict_to_human"
  | "read_evidence_history";

export type BoardVerbs = ReadonlySet<BoardVerb>;

/** 基本の一覧からの差し替え。この module の外には出さない —— 出すと正本が2つになる。 */
interface VerbSwap {
  withheld: readonly (typeof BASE_BOARD_VERBS)[number][];
  added: readonly BoardVerb[];
}

/** `taskId` の task が今持つ盤面 verb(ADR 0122 決定2)。null は task の無い接続。session の途中で変わりうる(祖先の cancel が分解の verb を取り上げるなど
 *  —— whyNoReturnDestination)ので、worker MCP は要求のたびに引く。 */
export function boardVerbsOf(db: Db, taskId: string | null): BoardVerbs {
  if (taskId === null) return new Set(BASE_BOARD_VERBS);
  const { withheld, added } = verbSwapOf(db, taskId);
  const task = getTask(db, taskId);
  const hidden = new Set<BoardVerb>([
    ...withheld,
    // ADR 0438 決定1: 起草 verb は RCA にだけ見せる —— 床(retrospective.ts の proposeFromMaterial)と同じ isRca を読む(#2201)
    ...(isRca(db, taskId) ? [] : (["propose_from_material"] as const)),
    // メモの verb は実装とレビューの外(RCA・meta-review・出題の監査・修理子の type・interview の root)で伏せ、log_decision は決定を作業記録に書く
    // task で伏せる(ADR 0551 決定9)
    task && writesTaskLog(db, task) ? "log_decision" : "note",
  ]);
  return new Set([...BASE_BOARD_VERBS.filter((verb) => !hidden.has(verb)), ...added]);
}

/** task ごとの差し替え。
 *  受験者は分解の verb と記憶を書く verb を伏せる(ADR 0245 決定1 / ADR 0268 決定2)。interview の root の一覧は type で決まり(ADR 0273
 *  決定2・9): 出題・採点完了・破綻の報告・escalate・log_decision・記憶の verb・routing の読み口と、根拠があれば根拠の history の読み口。
 *  出題の前後の拒否は domain が持つ(ADR 0253 決定4・5 / ADR 0251 決定1・2)。
 *  帰り先の無い task(RCA・meta-review など。修理子の type は下の自分の差し替えが先に当たる)は分解の verb を伏せる —— 登録の床が拒む分解を見せない(ADR 0271 決定2 / ADR 0301 決定3)。
 *  memory_repair は分解の verb と新規の記憶の書き込みを伏せ(ADR 0272 決定3)、運ぶ行の種類ごとの記憶の verb を足す(ADR 0281)。
 *  routing_repair は基本の面(get_current_task / log_decision / escalate / complete_task)の外の worker の verb を伏せ、routing の判断の行を運べば
 *  routing の読み口と提案 verb を足す(ADR 0279 決定4)。
 *  meta-review は complete_task を伏せて主題ごとの完了の verb を足し(ADR 0278 決定1)、worker の記憶の verb を主題の専用 verb で置き換える(ADR 0122 決定2)。
 *  RCA は complete_task を伏せて complete_rca を足す。どれも帰り先の無い系譜で走りうるので、分解の verb の伏せと重ねる。
 *  行の主題を持つ修理子と RCA は親の主題の読み手で、worker の pull verb の代わりに指針の節の id 読み(read_memory_entries)を持つ(ADR 0283 決定3・追記1)。
 *  commit から作業記録を引く verb(ADR 0551 決定10)は、受験者・interview の root・出題の監査で伏せる —— 実際の workspace の記録が読めると、測定が
 *  見破られ、対象ごとに条件がずれる(ADR 0263)。routing_repair でも、基本の面の外なので伏せる(ADR 0279 決定4)。 */
function verbSwapOf(db: Db, taskId: string): VerbSwap {
  const task = getTask(db, taskId);
  // ADR 0482 決定11: a resolver completes the merge or hands it off for human judgment.
  if (resolverMarkOf(db, taskId)) {
    return { withheld: ["escalate", "declare_premise_breach", "decompose", "redecompose", "continue_decomposition"], added: ["hand_conflict_to_human"] };
  }
  // 祖先の cancel の下でも同じなので、帰り先より先に見る
  if (task?.type === "memory_repair") {
    const subjectReader = lineageSubjectOf(db, taskId) !== null;
    const { writes, judgments } = memoryRepairKinds(db, taskId);
    return {
      withheld: ["decompose", "redecompose", "continue_decomposition", "declare_premise_breach", ...(subjectReader ? WORKER_MEMORY_VERBS : (["record_knowledge", "define_memory_branch"] as const))],
      added: [...(writes ? MEMORY_REPAIR_VERBS : []), ...(judgments ? MEMORY_META_REVIEW_VERBS : []), ...(subjectReader ? (["read_memory_entries"] as const) : [])],
    };
  }
  if (task?.type === "routing_repair") {
    return {
      withheld: ["list_agents", "decompose", "redecompose", "continue_decomposition", "declare_premise_breach", ...WORKER_MEMORY_VERBS, "read_task_log"],
      added: repairJudgments(db, taskId, "routing").length === 0 ? [] : META_REVIEW_SUBJECTS.routing.verbs,
    };
  }
  if (task?.interview_target_id != null) return { withheld: ["decompose", "redecompose", "record_knowledge", "define_memory_branch", "read_task_log"], added: [] };
  // Interview の監査(ADR 0273 決定3・4): review の読み系と、受理 / 却下の専用の完了 verb
  if (task && auditedPosedEventId(db, task.id) !== undefined) {
    return {
      withheld: ["complete_task", "decompose", "redecompose", "continue_decomposition", "declare_premise_breach", "record_knowledge", "define_memory_branch", "list_agents", "read_task_log"],
      added: ["complete_audit"],
    };
  }
  if (task?.type === "interview") {
    return {
      withheld: ["decompose", "redecompose", "complete_task", "list_agents", "declare_premise_breach", "continue_decomposition", "read_task_log"],
      added: [
        "pose_probe",
        "complete_interview",
        "report_broken_probe",
        "list_routing_shadow",
        "list_allocations",
        "list_precedents",
        ...(interviewFields(db, taskId)?.evidence_task_ids?.length ? (["read_evidence_history"] as const) : []),
      ],
    };
  }
  // 帰り先の無い task(その task を親として問う)は分解の verb を伏せる —— 床が拒む分解を見せない(ADR 0301 決定3)。
  // ADR 0551 決定6: 修理が2回に達した review は continue_decomposition も伏せる(段階を持つ review は帰り先を持つので、上の伏せとは重ならない)
  const splitVerbs =
    task && holdsReviewStage(db, task) && repairsLeft(db, task.id) === 0 ? (["decompose", "redecompose", "continue_decomposition"] as const)
    : whyNoReturnDestination(db, taskId) === undefined ? []
    : (["decompose", "redecompose"] as const);
  if (isRca(db, taskId)) {
    const subjectReader = lineageSubjectOf(db, taskId) !== null;
    return {
      withheld: [...splitVerbs, "complete_task", ...(subjectReader ? WORKER_MEMORY_VERBS : [])],
      added: [...(subjectReader ? (["read_memory_entries"] as const) : []), "complete_rca"],
    };
  }
  // 自身の列: 問いは「この task は meta-review か」で、行の主題ではない(ADR 0283 決定1)
  if (task?.meta_review_subject) {
    return {
      withheld: [...splitVerbs, "complete_task", ...WORKER_MEMORY_VERBS],
      added: [...META_REVIEW_SUBJECTS[task.meta_review_subject].verbs, META_REVIEW_COMPLETION[task.meta_review_subject]],
    };
  }
  return { withheld: splitVerbs, added: [] };
}
