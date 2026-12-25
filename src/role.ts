import type { Db } from "./db.js";
import { type AuthorityProfile, EDIT_OPERATIONS, GITHUB_OPERATION_CLASSES, type GitHubOperation, OUTWARD_CEILING_VALUES, type OutwardCeiling } from "./registry.js";
import { auditedPosedEventId, interviewRole, REPAIR_NOTICES, type Task, type TaskType } from "./tasks.js";

/** 盤面が上限を掛ける単位としての task の区分(GLOSSARY.md「役(Role)」、ADR 0450 決定5)。type から引くが type と同じではない。 */
export type Role = "work" | "review" | "interview_root" | "probe_audit" | "examinee" | "memory_repair" | "routing_repair";

/** GitHub の操作に効く上限(ADR 0450 決定5 の役の上限、単位は ADR 0495 決定2 —— 代理 MCP の役の上限は別、#2710)。
 *  `none` は何も届かない役の値で、profile は取れない(OUTWARD_CEILING_VALUES の下に置く)。 */
export type GitHubOperationCeiling = "none" | OutwardCeiling;
const GITHUB_OPERATION_CEILING_ORDER: readonly GitHubOperationCeiling[] = ["none", ...OUTWARD_CEILING_VALUES];

/** 役ごとの上限(ADR 0450 決定5)。`guidance` / `assignable_to` が無い役は profile の値を通す。
 *  Merge ダイヤルは順序の無い3値で交わりを取れない。review の側の役(review・Interview の root・出題の監査)は今どおり reviewer の定数の
 *  値 —— ダイヤル無し(PR を開かない)—— を持ち(`noMerge`)、他の役は profile の値を通す。修理子が通すのは、今の MCP の経路が修理子に
 *  定数を当てず executor の profile を引いていたから。着地(landing.ts)は work の executor の profile のダイヤルを直に読む。
 *  `githubOperation` は GitHub の操作の役の上限(コードの定数、review の値は ADR 0495 決定5)。 */
const ROLE_CEILINGS: Record<Role, { guidance?: string; assignable_to?: string[]; noMerge?: true; githubOperation: GitHubOperationCeiling }> = {
  work: { githubOperation: "workspace_or_host_write" },
  // ADR 0013: review の分解の宛先は空。Executor と担い手(ADR 0459 決定4)への修理だけは assigneeNeedsApproval が例外にする(ADR 0056: profile に焼かない)
  // ADR 0461 決定1: 指摘の扱いは review の purpose と完了基準が言う —— guidance は空文字で上限を掛け、executor の profile の文を通さない
  review: { guidance: "", assignable_to: [], noMerge: true, githubOperation: "external_append" },
  interview_root: { guidance: "", assignable_to: [], noMerge: true, githubOperation: "read" },
  probe_audit: { guidance: "", assignable_to: [], noMerge: true, githubOperation: "read" },
  examinee: { githubOperation: "none" },
  memory_repair: { guidance: REPAIR_NOTICES.memory_repair, githubOperation: "none" },
  routing_repair: { guidance: REPAIR_NOTICES.routing_repair, githubOperation: "none" },
};

export interface EffectiveAuthority {
  guidance: string;
  assignable_to: string[] | undefined;
  merge: AuthorityProfile["merge"];
  /** GitHub の操作にだけ効く上限 —— 代理 MCP の効く上限ではない(#2710)。 */
  github_operation_ceiling: GitHubOperationCeiling;
}

/** profile × 役の効く authority(ADR 0450 決定5、ADR 0013 の言い直し)。profile が無い(registry の無い盤面)ときは
 *  assignable_to が無制限のまま、GitHub の操作は何も届かない。 */
export function effectiveAuthority(profile: AuthorityProfile | undefined, role: Role): EffectiveAuthority {
  const ceiling = ROLE_CEILINGS[role];
  const own = profile?.outward_ceiling ?? "none";
  return {
    guidance: ceiling.guidance ?? profile?.guidance ?? "",
    assignable_to: ceiling.assignable_to ?? profile?.assignable_to,
    merge: ceiling.noMerge ? undefined : profile?.merge,
    github_operation_ceiling:
      GITHUB_OPERATION_CEILING_ORDER[Math.min(GITHUB_OPERATION_CEILING_ORDER.indexOf(own), GITHUB_OPERATION_CEILING_ORDER.indexOf(ceiling.githubOperation))]!,
  };
}

/** task の役(ADR 0450 決定5): 出題の監査は review の type だが Interview の側に引き(印は登録の event の audited_probe)、受験者は
 *  type でなく Interview の役で引く(ADR 0263 決定1 —— 受験者の type は作らない)。 */
export function roleOfTask(db: Db, task: Pick<Task, "id" | "type" | "interview_target_id">): Role {
  if (task.type === "question") throw new Error("question tasks have no role");
  if (task.type === "interview") return "interview_root";
  if (task.type === "review" && auditedPosedEventId(db, task.id) !== undefined) return "probe_audit";
  if (interviewRole(db, task) === "examinee") return "examinee";
  return task.type;
}

/** 開く GitHub の操作(ADR 0450 決定4 / ADR 0495 決定2): agent 定義の要求のうち、分類が効く上限(外向きの上限と役の上限の交わり)以下のもの。
 *  組み込み agent は何も要求しないので空。 */
export function effectiveGitHubOperations(requested: readonly string[] | undefined, ceiling: GitHubOperationCeiling): GitHubOperation[] {
  const limit = GITHUB_OPERATION_CEILING_ORDER.indexOf(ceiling);
  const wanted = new Set(requested);
  for (const operation of EDIT_OPERATIONS) {
    if (wanted.has(`${operation}:any`) && ceiling === "external_append") wanted.add(`${operation}:agent`);
  }
  return (Object.keys(GITHUB_OPERATION_CLASSES) as GitHubOperation[]).filter(
    (operation) => wanted.has(operation) && GITHUB_OPERATION_CEILING_ORDER.indexOf(GITHUB_OPERATION_CLASSES[operation]) <= limit,
  );
}

/** task を縛る効く authority(ADR 0450 決定5): その task を走らせる agent `executor` の profile —— `resolve` があればそれ、無ければ盤面の固定の
 *  `fallback` —— と役の交わり。worker の MCP と、回答の側の③の割り当て直せる保守役(ADR 0448 決定4)が同じこれを読む。registry が解けない
 *  executor は `resolve` の例外のまま投げる —— 意味は呼び手が決める。 */
export function taskEffectiveAuthority(
  db: Db,
  task: Pick<Task, "id" | "type" | "interview_target_id">,
  executor: string,
  resolve: ((assignee: string | null, taskType: TaskType) => AuthorityProfile | undefined) | undefined,
  fallback?: AuthorityProfile,
): EffectiveAuthority {
  return effectiveAuthority(resolve?.(executor, task.type) ?? fallback, roleOfTask(db, task));
}
