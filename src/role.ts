import { type AuthorityProfile, OUTWARD_CEILING_VALUES, type OutwardCeiling, REVIEWER_AUTHORITY_PROFILE } from "./registry.js";
import { REPAIR_NOTICES, type TaskType } from "./tasks.js";

/** 盤面が上限を掛ける単位としての task の区分(GLOSSARY.md「役(Role)」、ADR 0450 決定5)。type から引くが type と同じではない。 */
export type Role = "work" | "review" | "interview_root" | "probe_audit" | "examinee" | "memory_repair" | "routing_repair";

/** GitHub の verb に効く上限(ADR 0450 決定5 の GitHub の verb の役の上限 —— 代理 MCP の役の上限は別、#2710)。
 *  `none` は何も届かない役の値で、profile は取れない(OUTWARD_CEILING_VALUES の下に置く)。 */
type GitHubVerbCeiling = "none" | OutwardCeiling;
const GITHUB_VERB_CEILING_ORDER: readonly GitHubVerbCeiling[] = ["none", ...OUTWARD_CEILING_VALUES];

/** 役ごとの上限(ADR 0450 決定5)。`guidance` / `assignable_to` が無い役は profile の値を通す。
 *  Merge ダイヤルは順序の無い3値で交わりを取れない。review の側の役(review・Interview の root・出題の監査)は今どおり reviewer の定数の
 *  値 —— ダイヤル無し(PR を開かない)—— を持ち(`noMerge`)、他の役は profile の値を通す。修理子が通すのは、今の MCP の経路が修理子に
 *  定数を当てず executor の profile を引いていたから。着地(landing.ts)は work の executor の profile のダイヤルを直に読む。
 *  `githubVerb` は GitHub の verb の役の上限(コードの定数)。 */
const ROLE_CEILINGS: Record<Role, { guidance?: string; assignable_to?: string[]; noMerge?: true; githubVerb: GitHubVerbCeiling }> = {
  work: { githubVerb: "workspace_or_host_write" },
  // ADR 0013: review の分解の宛先は空。Executor への修理だけは assigneeNeedsApproval が例外にする(ADR 0056: profile に焼かない)
  review: { guidance: REVIEWER_AUTHORITY_PROFILE.guidance, assignable_to: [], noMerge: true, githubVerb: "external_write" },
  interview_root: { guidance: REVIEWER_AUTHORITY_PROFILE.guidance, assignable_to: [], noMerge: true, githubVerb: "read" },
  probe_audit: { guidance: REVIEWER_AUTHORITY_PROFILE.guidance, assignable_to: [], noMerge: true, githubVerb: "read" },
  examinee: { githubVerb: "none" },
  memory_repair: { guidance: REPAIR_NOTICES.memory_repair, githubVerb: "none" },
  routing_repair: { guidance: REPAIR_NOTICES.routing_repair, githubVerb: "none" },
};

export interface EffectiveAuthority {
  guidance: string;
  assignable_to: string[] | undefined;
  merge: AuthorityProfile["merge"];
  /** GitHub の verb にだけ効く上限 —— 代理 MCP の効く上限ではない(#2710)。 */
  github_verb_ceiling: GitHubVerbCeiling;
}

/** profile × 役の効く authority(ADR 0450 決定5、ADR 0013 の言い直し)。profile が無い(registry の無い盤面)ときは
 *  assignable_to が無制限のまま、GitHub の verb には何も届かない。 */
export function effectiveAuthority(profile: AuthorityProfile | undefined, role: Role): EffectiveAuthority {
  const ceiling = ROLE_CEILINGS[role];
  const own = profile?.outward_ceiling ?? "none";
  return {
    guidance: ceiling.guidance ?? profile?.guidance ?? "",
    assignable_to: ceiling.assignable_to ?? profile?.assignable_to,
    merge: ceiling.noMerge ? undefined : profile?.merge,
    github_verb_ceiling:
      GITHUB_VERB_CEILING_ORDER[Math.min(GITHUB_VERB_CEILING_ORDER.indexOf(own), GITHUB_VERB_CEILING_ORDER.indexOf(ceiling.githubVerb))]!,
  };
}

/** task の type だけから引く役。
 *  shortcut: 出題の監査(review)と受験者(work)を type で見分けられず review / work に落ちる、#4079 が task から役を引く形に置き換える。 */
export function roleOfTaskType(type: TaskType): Role {
  if (type === "question") throw new Error("question tasks have no role");
  return type === "interview" ? "interview_root" : type;
}

/** task を縛る効く authority(ADR 0450 決定5): その task を走らせる agent `executor` の profile —— `resolve` があればそれ、無ければ盤面の固定の
 *  `fallback` —— と役の交わり。worker の MCP と、回答の側の③の割り当て直せる保守役(ADR 0448 決定4)が同じこれを読む。registry が解けない
 *  executor は `resolve` の例外のまま投げる —— 意味は呼び手が決める。 */
export function taskEffectiveAuthority(
  task: { type: TaskType },
  executor: string,
  resolve: ((assignee: string | null, taskType: TaskType) => AuthorityProfile | undefined) | undefined,
  fallback?: AuthorityProfile,
): EffectiveAuthority {
  return effectiveAuthority(resolve?.(executor, task.type) ?? fallback, roleOfTaskType(task.type));
}
