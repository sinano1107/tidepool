import { type AuthorityProfile, OUTWARD_CEILING_VALUES, type OutwardCeiling, REVIEWER_AUTHORITY_PROFILE } from "./registry.js";
import { REPAIR_NOTICES, type TaskType } from "./tasks.js";

/** 盤面が上限を掛ける単位としての task の区分(GLOSSARY.md「役(Role)」、ADR 0450 決定5)。type から引くが type と同じではない。 */
export type Role = "work" | "review" | "interview_root" | "probe_audit" | "examinee" | "memory_repair" | "routing_repair";

/** 効く外向きの上限。`none` は何も届かない役の値で、profile は取れない(OUTWARD_CEILING_VALUES の下に置く)。 */
export type EffectiveOutwardCeiling = "none" | OutwardCeiling;
const EFFECTIVE_OUTWARD_ORDER: readonly EffectiveOutwardCeiling[] = ["none", ...OUTWARD_CEILING_VALUES];

/** 役ごとの上限(ADR 0450 決定5)。`guidance` / `assignable_to` が無い役は profile の値を通す。
 *  Merge ダイヤルは順序の無い3値で交わりを取れないので、どの役も上限を持たず profile の値を通す —— PR を開くのは work だけで、
 *  着地(landing.ts)は executor の profile のダイヤルを読む。外向きの上限は GitHub の verb の役の上限(コードの定数)。 */
const ROLE_CEILINGS: Record<Role, { guidance?: string; assignable_to?: string[]; outward: EffectiveOutwardCeiling }> = {
  work: { outward: "workspace_or_host_write" },
  // ADR 0013: review の分解の宛先は空。Executor への修理だけは assigneeNeedsApproval が例外にする(ADR 0056: profile に焼かない)
  review: { guidance: REVIEWER_AUTHORITY_PROFILE.guidance, assignable_to: [], outward: "external_write" },
  interview_root: { guidance: REVIEWER_AUTHORITY_PROFILE.guidance, assignable_to: [], outward: "read" },
  probe_audit: { guidance: REVIEWER_AUTHORITY_PROFILE.guidance, assignable_to: [], outward: "read" },
  examinee: { outward: "none" },
  memory_repair: { guidance: REPAIR_NOTICES.memory_repair, outward: "none" },
  routing_repair: { guidance: REPAIR_NOTICES.routing_repair, outward: "none" },
};

export interface EffectiveAuthority {
  guidance: string;
  assignable_to: string[] | undefined;
  merge: AuthorityProfile["merge"];
  outward_ceiling: EffectiveOutwardCeiling;
}

/** profile × 役の効く authority(ADR 0450 決定5、ADR 0013 の言い直し)。profile が無い(registry の無い盤面)ときは
 *  assignable_to が無制限のまま、外向きの上限は何も届かない。 */
export function effectiveAuthority(profile: AuthorityProfile | undefined, role: Role): EffectiveAuthority {
  const ceiling = ROLE_CEILINGS[role];
  const own = profile?.outward_ceiling ?? "none";
  return {
    guidance: ceiling.guidance ?? profile?.guidance ?? "",
    assignable_to: ceiling.assignable_to ?? profile?.assignable_to,
    merge: profile?.merge,
    outward_ceiling: EFFECTIVE_OUTWARD_ORDER[Math.min(EFFECTIVE_OUTWARD_ORDER.indexOf(own), EFFECTIVE_OUTWARD_ORDER.indexOf(ceiling.outward))]!,
  };
}

/** task の type だけから引く役。
 *  shortcut: 出題の監査(review)と受験者(work)を type で見分けられず review / work に落ちる、#4079 が task から役を引く形に置き換える。 */
export function roleOfTaskType(type: TaskType): Role {
  if (type === "question") throw new Error("question tasks have no role");
  return type === "interview" ? "interview_root" : type;
}
