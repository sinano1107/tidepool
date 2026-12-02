import { expect, it } from "vitest";
import { type AuthorityProfile, REVIEWER_AUTHORITY_PROFILE } from "../src/registry.js";
import { effectiveAuthority, type Role } from "../src/role.js";
import { MEMORY_REPAIR_NOTICE, ROUTING_REPAIR_NOTICE } from "../src/tasks.js";

const REVIEWER_GUIDANCE = REVIEWER_AUTHORITY_PROFILE.guidance;

/** registry の work 向けの広い profile。 */
const WORKER: AuthorityProfile = {
  name: "standard",
  guidance: "Prefer reversible actions.",
  assignable_to: ["*"],
  merge: "auto_if_ci_green",
  outward_ceiling: "workspace_or_host_write",
};

/** registry の reviewer(agents/fugu.md のような)が持つ自分の profile。 */
const FUGU: AuthorityProfile = {
  name: "auditor",
  guidance: "",
  assignable_to: [],
  merge: "escalate",
  outward_ceiling: "external_write",
};

const READ_ONLY_WORKER: AuthorityProfile = { ...WORKER, name: "reader", outward_ceiling: "read" };

// ADR 0450 決定5 / ADR 0013 の言い直し: 役は profile を置き換えず欄ごとに上限を掛ける。
// assignable_to: review・Interview の root・出題の監査は空(review の Executor の例外は assigneeNeedsApproval が持つ)、他は profile の値。
// Merge ダイヤル: 順序の無い3値なので交わりは取らない。review の側(review・Interview の root・出題の監査)は今どおり reviewer の定数の
// ダイヤル無し(PR を開かない)、work・受験者・修理子は profile の値を通す(修理子は今の MCP の経路が executor の profile を引いていた)。
// guidance: review・Interview の側は reviewer の文、修理子は修理の1行、work と受験者は profile の文。
// GitHub の verb の上限: profile の外向きの上限と役の上限の小さいほう。役の上限は work が無し、review が external_write、
// Interview の root と出題の監査が read、受験者・修理子は none(何も届かない —— profile が取れない値)。
const table: Array<[string, AuthorityProfile | undefined, Role, ReturnType<typeof effectiveAuthority>]> = [
  ["work", WORKER, "work", { guidance: WORKER.guidance, assignable_to: ["*"], merge: "auto_if_ci_green", github_verb_ceiling: "workspace_or_host_write" }],
  ["review", WORKER, "review", { guidance: REVIEWER_GUIDANCE, assignable_to: [], merge: undefined, github_verb_ceiling: "external_write" }],
  ["Interview の root", WORKER, "interview_root", { guidance: REVIEWER_GUIDANCE, assignable_to: [], merge: undefined, github_verb_ceiling: "read" }],
  ["出題の監査", WORKER, "probe_audit", { guidance: REVIEWER_GUIDANCE, assignable_to: [], merge: undefined, github_verb_ceiling: "read" }],
  ["受験者", WORKER, "examinee", { guidance: WORKER.guidance, assignable_to: ["*"], merge: "auto_if_ci_green", github_verb_ceiling: "none" }],
  ["記憶の修理子", WORKER, "memory_repair", { guidance: MEMORY_REPAIR_NOTICE, assignable_to: ["*"], merge: "auto_if_ci_green", github_verb_ceiling: "none" }],
  ["routing の修理子", WORKER, "routing_repair", { guidance: ROUTING_REPAIR_NOTICE, assignable_to: ["*"], merge: "auto_if_ci_green", github_verb_ceiling: "none" }],
  ["上限の低い profile の review", READ_ONLY_WORKER, "review", { guidance: REVIEWER_GUIDANCE, assignable_to: [], merge: undefined, github_verb_ceiling: "read" }],
  ["registry の reviewer の review", FUGU, "review", { guidance: REVIEWER_GUIDANCE, assignable_to: [], merge: undefined, github_verb_ceiling: "external_write" }],
  ["registry の reviewer の出題の監査", FUGU, "probe_audit", { guidance: REVIEWER_GUIDANCE, assignable_to: [], merge: undefined, github_verb_ceiling: "read" }],
  ["組み込み agent の review", REVIEWER_AUTHORITY_PROFILE, "review", { guidance: REVIEWER_GUIDANCE, assignable_to: [], merge: undefined, github_verb_ceiling: "read" }],
  ["組み込み agent の Interview の root", REVIEWER_AUTHORITY_PROFILE, "interview_root", { guidance: REVIEWER_GUIDANCE, assignable_to: [], merge: undefined, github_verb_ceiling: "read" }],
  ["組み込み agent の記憶の修理子", REVIEWER_AUTHORITY_PROFILE, "memory_repair", { guidance: MEMORY_REPAIR_NOTICE, assignable_to: [], merge: undefined, github_verb_ceiling: "none" }],
  // registry の無い盤面(profile 無し): assignable_to は無制限のまま、review だけ空。外へは何も届かない
  ["profile の無い work", undefined, "work", { guidance: "", assignable_to: undefined, merge: undefined, github_verb_ceiling: "none" }],
  ["profile の無い review", undefined, "review", { guidance: REVIEWER_GUIDANCE, assignable_to: [], merge: undefined, github_verb_ceiling: "none" }],
];

it.each(table)("役ごとの効く authority: %s(ADR 0450 決定5 の交わりの表)", (_label, profile, role, expected) => {
  expect(effectiveAuthority(profile, role)).toEqual(expected);
});
