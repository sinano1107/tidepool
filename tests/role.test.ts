import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { type AuthorityProfile, REVIEWER_AUTHORITY_PROFILE } from "../src/registry.js";
import { effectiveAuthority, effectiveGitHubOperations, type Role, roleOfTask } from "../src/role.js";
import { completeAudit, getTask, listExaminees, MEMORY_REPAIR_NOTICE, poseProbe, ROUTING_REPAIR_NOTICE, registerTask } from "../src/tasks.js";
import { HUMAN_WEBUI, POSED_HEAD } from "./harness.js";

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
// guidance: review・Interview の側は空(executor の profile の文を通さない —— ADR 0461 決定1)、修理子は修理の1行、work と受験者は profile の文。
// GitHub の操作の上限: profile の外向きの上限と役の上限の小さいほう。役の上限は work が無し、review が external_append(ADR 0495 決定5)、
// Interview の root と出題の監査が read、受験者・修理子は none(何も届かない —— profile が取れない値)。
// 代理 MCP の上限: 同じく小さいほう。役の上限の既定は work が無し、review が external_append(ADR 0495 決定5)、ほかの役は read(ADR 0450 決定5)。
const table: Array<[string, AuthorityProfile | undefined, Role, ReturnType<typeof effectiveAuthority>]> = [
  ["work", WORKER, "work", { guidance: WORKER.guidance, assignable_to: ["*"], merge: "auto_if_ci_green", github_operation_ceiling: "workspace_or_host_write", proxied_mcp_ceiling: "workspace_or_host_write" }],
  ["review", WORKER, "review", { guidance: "", assignable_to: [], merge: undefined, github_operation_ceiling: "external_append", proxied_mcp_ceiling: "external_append" }],
  ["Interview の root", WORKER, "interview_root", { guidance: "", assignable_to: [], merge: undefined, github_operation_ceiling: "read", proxied_mcp_ceiling: "read" }],
  ["出題の監査", WORKER, "probe_audit", { guidance: "", assignable_to: [], merge: undefined, github_operation_ceiling: "read", proxied_mcp_ceiling: "read" }],
  ["受験者", WORKER, "examinee", { guidance: WORKER.guidance, assignable_to: ["*"], merge: "auto_if_ci_green", github_operation_ceiling: "none", proxied_mcp_ceiling: "read" }],
  ["記憶の修理子", WORKER, "memory_repair", { guidance: MEMORY_REPAIR_NOTICE, assignable_to: ["*"], merge: "auto_if_ci_green", github_operation_ceiling: "none", proxied_mcp_ceiling: "read" }],
  ["routing の修理子", WORKER, "routing_repair", { guidance: ROUTING_REPAIR_NOTICE, assignable_to: ["*"], merge: "auto_if_ci_green", github_operation_ceiling: "none", proxied_mcp_ceiling: "read" }],
  ["上限の低い profile の review", READ_ONLY_WORKER, "review", { guidance: "", assignable_to: [], merge: undefined, github_operation_ceiling: "read", proxied_mcp_ceiling: "read" }],
  ["registry の reviewer の review", FUGU, "review", { guidance: "", assignable_to: [], merge: undefined, github_operation_ceiling: "external_append", proxied_mcp_ceiling: "external_append" }],
  ["registry の reviewer の出題の監査", FUGU, "probe_audit", { guidance: "", assignable_to: [], merge: undefined, github_operation_ceiling: "read", proxied_mcp_ceiling: "read" }],
  ["組み込み agent の review", REVIEWER_AUTHORITY_PROFILE, "review", { guidance: "", assignable_to: [], merge: undefined, github_operation_ceiling: "read", proxied_mcp_ceiling: "read" }],
  ["組み込み agent の Interview の root", REVIEWER_AUTHORITY_PROFILE, "interview_root", { guidance: "", assignable_to: [], merge: undefined, github_operation_ceiling: "read", proxied_mcp_ceiling: "read" }],
  ["組み込み agent の記憶の修理子", REVIEWER_AUTHORITY_PROFILE, "memory_repair", { guidance: MEMORY_REPAIR_NOTICE, assignable_to: [], merge: undefined, github_operation_ceiling: "none", proxied_mcp_ceiling: "read" }],
  // registry の無い盤面(profile 無し): assignable_to は無制限のまま、review だけ空。外へは何も届かない
  ["profile の無い work", undefined, "work", { guidance: "", assignable_to: undefined, merge: undefined, github_operation_ceiling: "none", proxied_mcp_ceiling: "none" }],
  ["profile の無い review", undefined, "review", { guidance: "", assignable_to: [], merge: undefined, github_operation_ceiling: "none", proxied_mcp_ceiling: "none" }],
];

it.each(table)("役ごとの効く authority: %s(ADR 0450 決定5 の交わりの表)", (_label, profile, role, expected) => {
  expect(effectiveAuthority(profile, role)).toEqual(expected);
});

// ADR 0450 決定4: 開く GitHub の操作 = agent 定義の要求 ∩ 分類 ≤ 外向きの上限 ∩ 分類 ≤ 役の上限。一覧・閲覧の分類は read、起票・コメント・依存の追加は external_append(ADR 0495 決定4)。
// 組み込み agent は何も要求しない(定義に github_operations が無い)ので、どの役でも空。
const BOTH = ["issue_list", "issue_view"];
const ALL = [...BOTH, "issue_create", "issue_comment", "dependency_add"];
const WRITER: AuthorityProfile = { ...WORKER, name: "writer", outward_ceiling: "external_write" };
const APPENDER: AuthorityProfile = { ...WORKER, name: "appender", outward_ceiling: "external_append" };
const operationTable: Array<[string, string[] | undefined, AuthorityProfile | undefined, Role, string[]]> = [
  ["review は他の書き手を除く編集まで", ["comment_edit:any", "issue_edit:any"], WRITER, "review", ["comment_edit:agent", "issue_edit:agent"]],
  ["work が両方を要求", BOTH, WORKER, "work", BOTH],
  ["review が両方を要求", BOTH, WORKER, "review", BOTH],
  ["Interview の root が両方を要求", BOTH, WORKER, "interview_root", BOTH],
  ["出題の監査が両方を要求", BOTH, WORKER, "probe_audit", BOTH],
  ["受験者が両方を要求", BOTH, WORKER, "examinee", []],
  ["記憶の修理子が両方を要求", BOTH, WORKER, "memory_repair", []],
  ["routing の修理子が両方を要求", BOTH, WORKER, "routing_repair", []],
  ["外向きの上限 read の work", BOTH, READ_ONLY_WORKER, "work", BOTH],
  ["外向きの上限 external_write の review", BOTH, WRITER, "review", BOTH],
  ["外向きの上限 read の出題の監査", BOTH, READ_ONLY_WORKER, "probe_audit", BOTH],
  ["外向きの上限 read の受験者", BOTH, READ_ONLY_WORKER, "examinee", []],
  ["一覧だけを要求する work", ["issue_list"], WORKER, "work", ["issue_list"]],
  ["何も要求しない work", undefined, WORKER, "work", []],
  ["知らない名前だけを要求する work(門が先に拒む)", ["pr_merge"], WORKER, "work", []],
  // 起票・コメント・依存の追加の分類は external_append —— review は起票でき、Interview の root と出題の監査は読むだけ、受験者と修理子には何も届かない
  ["work がすべてを要求", ALL, WORKER, "work", ALL],
  ["review がすべてを要求", ALL, WORKER, "review", ALL],
  ["registry の reviewer の review がすべてを要求", ALL, FUGU, "review", ALL],
  ["外向きの上限 read の review がすべてを要求", ALL, READ_ONLY_WORKER, "review", BOTH],
  ["Interview の root がすべてを要求", ALL, WORKER, "interview_root", BOTH],
  ["出題の監査がすべてを要求", ALL, FUGU, "probe_audit", BOTH],
  ["受験者がすべてを要求", ALL, WORKER, "examinee", []],
  ["記憶の修理子がすべてを要求", ALL, WORKER, "memory_repair", []],
  ["routing の修理子がすべてを要求", ALL, WORKER, "routing_repair", []],
  ["外向きの上限 external_write の work がすべてを要求", ALL, WRITER, "work", ALL],
  ["外向きの上限 external_append の work がすべてを要求", ALL, APPENDER, "work", ALL],
  ["profile の無い盤面の work", BOTH, undefined, "work", []],
  ["組み込み agent の review", undefined, REVIEWER_AUTHORITY_PROFILE, "review", []],
  ["組み込み agent の Interview の root", undefined, REVIEWER_AUTHORITY_PROFILE, "interview_root", []],
  ["組み込み agent の出題の監査", undefined, REVIEWER_AUTHORITY_PROFILE, "probe_audit", []],
  ["組み込み agent の記憶の修理子", undefined, REVIEWER_AUTHORITY_PROFILE, "memory_repair", []],
  ["組み込み agent の routing の修理子", undefined, REVIEWER_AUTHORITY_PROFILE, "routing_repair", []],
];

it.each(operationTable)("開く GitHub の操作: %s(ADR 0450 決定4 / ADR 0495 決定2 の交わりの表)", (_label, requested, profile, role, expected) => {
  expect(effectiveGitHubOperations(requested, effectiveAuthority(profile, role).github_operation_ceiling)).toEqual(expected);
});

// ADR 0450 決定5: 役は task から引く —— 出題の監査は review の type でも Interview の側、受験者は type でなく Interview の役で
it("task の役: 出題の監査は probe_audit、受験者は examinee、Interview の root は interview_root、それ以外は type のまま", () => {
  const db = openDb(":memory:");
  const plain = { title: "t", purpose: "p", completion_criteria: "c" };
  const work = registerTask(db, { type: "work", ...plain }, new Date(0), ...HUMAN_WEBUI);
  const review = registerTask(db, { type: "review", ...plain }, new Date(0), ...HUMAN_WEBUI);
  const root = registerTask(
    db,
    { type: "interview", title: "interview", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }] as never },
    new Date(0),
    ...HUMAN_WEBUI,
  );
  const probe = { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "it runs" };
  const audit = poseProbe(db, root, probe, "suzumedai", new Date(0), "worker", POSED_HEAD);
  expect([work, review, root, audit].map((task) => roleOfTask(db, task))).toEqual(["work", "review", "interview_root", "probe_audit"]);
  completeAudit(db, getTask(db, audit.id)!, { verdict: "accepted", findings: "ok" }, "fugu", new Date(1), "worker");
  const [examinee] = listExaminees(db, root.id);
  expect(examinee!.type).toBe("work");
  expect(roleOfTask(db, examinee!)).toBe("examinee");
});
