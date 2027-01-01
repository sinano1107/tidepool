import { expect, it, onTestFinished } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { openDb } from "../src/db.js";
import { type QuestionKind, questionColumns, questionKindOf } from "../src/question-kind.js";
import { registerTask } from "../src/tasks.js";
import { HUMAN_WEBUI } from "./harness.js";

// question の種類の写し(ADR 0246 決定2・3)と、種類で分かれる登録の門の肢の数(ADR 0310 決定7)を domain 層で述べる。
// それ以外の書き手・分岐の振る舞いは既存のテストが見る。

// 種類で鍵を張るので、union に種類を足すとここが tsc のエラーになり、往復のテストが読む側の腕の書き漏れを捕まえる
const examples: { [K in QuestionKind["kind"]]: Extract<QuestionKind, { kind: K }>[] } = {
  stop_reason: [{ kind: "stop_reason", task_id: "stopped-task" }],
  escalation: [{ kind: "escalation" }],
  failure: [{ kind: "failure", cancel_option: "abandon" }],
  premise_breach: [{ kind: "premise_breach", cancel_option: "abandon", breached_decision: 7 }],
  broken_probe: [{ kind: "broken_probe", reason: "the probe leaks the expected output" }],
  approval: [{ kind: "approval", pending_child: { title: "B", purpose: "p", completion_criteria: "c", risk_flag: true } }],
  recipient: [
    { kind: "recipient", pending_child: { title: "B", purpose: "p", completion_criteria: "c" }, reason: { name: "kani", message: "unknown agent: kani", from_lineage: true } },
    { kind: "recipient", pending_child: { title: "B", purpose: "p", completion_criteria: "c" }, reason: { not_executed: true } },
  ],
  pr_merge: [{ kind: "pr_merge", task_id: "t-0", pr: 12, tip: null, outside: null, missingBranches: null, reason: "pr_opened" }],
  local_merge: [{ kind: "local_merge", task_id: "t-1", tip: null }],
  pr_promotion_retry: [
    { kind: "pr_promotion_retry", task_id: "t-2", tip: null },
    // 食い違いの記録は tick(tip なし)と収束(tip あり)の両方が書く(ADR 0456 決定3)
    { kind: "pr_promotion_retry", task_id: "t-2", tip: null, repo_mismatch: true },
    { kind: "pr_promotion_retry", task_id: "t-2", tip: "c".repeat(40), repo_mismatch: true },
    // 積み残しの question は tip を読めなくても立つ(ADR 0403 決定1)
    { kind: "pr_promotion_retry", task_id: "t-2", tip: null, left_behind: true },
    { kind: "pr_promotion_retry", task_id: "t-2", tip: "c".repeat(40), left_behind: true },
    { kind: "pr_promotion_retry", task_id: "t-2", tip: null, pr_closed: true },
    { kind: "pr_promotion_retry", task_id: "t-2", tip: "c".repeat(40), pr_closed: true },
  ],
  proposal: [{ kind: "proposal", proposal: { kind: "memory", op: "approve", candidate_id: 1, replaces: [] } }],
  quarantine: [
    { kind: "quarantine", quarantine: "agent", value: "navigator" },
    { kind: "quarantine", quarantine: "registryUnreadable", value: null },
  ],
  intake: [{ kind: "intake", workspace: "sandbox" }],
  cli_auth_expiry_warning: [{ kind: "cli_auth_expiry_warning", expiry: 1_800_000_000_000 }],
  instruction_approval: [
    {
      kind: "instruction_approval",
      stop: { raised_at: "completion_gate", task_id: "t-3", workspace: "sandbox", tip: "b".repeat(40), base: "a".repeat(40), entries: [{ path: "CLAUDE.md", version: null, commit: "b".repeat(40) }], moves: [], completion_records: { completion_report: "o", tree_context: null } },
    },
    // ③は failure question と同じ cancel option の列を持つ(held と abandon の範囲)
    {
      kind: "instruction_approval",
      stop: { raised_at: "spawn_line_ancestor", task_id: "t-4", workspace: "sandbox", tip: "b".repeat(40), base: "a".repeat(40), entries: [{ path: "CLAUDE.md", version: null, commit: "b".repeat(40) }], moves: [] },
    },
  ],
  issue_version_approval: [
    { kind: "issue_version_approval", version: { title: null, body: { by: "stranger", at: null } } },
    { kind: "issue_version_approval", version: { title: { by: null, at: "2026-12-03T00:00:00Z" }, body: { by: "stranger", at: "2026-12-03T00:00:00Z" } } },
  ],
  kept_work: [{ kind: "kept_work", pickup: 42 }],
  merge_back_workbench: [{ kind: "merge_back_workbench", target: "task/t-3", carried: "task/t-4" }],
  merge_back_failure: [{ kind: "merge_back_failure", target: "task/t-3", carried: "task/t-4" }],
};
const kinds: QuestionKind[] = Object.values(examples).flat();

it.each(kinds.map((kind) => [kind.kind, kind] as const))("%s は 列 → 種類 で元に戻る", (_, kind) => {
  expect(questionKindOf(questionColumns(kind))).toEqual(kind);
});

it("どの種類にも当てはまらない列の組み合わせは、埋まっている列を名指して投げる", () => {
  const none = questionColumns({ kind: "escalation" });
  const merge = questionColumns(examples.pr_merge[0]!);

  expect(() => questionKindOf({ ...none, question_breached_decision: 7 })).toThrow("question_breached_decision");
  expect(() =>
    questionKindOf({ ...merge, question_proposal: { kind: "memory", op: "approve", candidate_id: 1, replaces: [] } }),
  ).toThrow("question_proposal + question_pending_merge_pr");
  expect(() => questionKindOf({ ...none, question_quarantine_value: "navigator" })).toThrow("question_quarantine_value");
  // cancel option は③の止まりだけ —— ①の止まりが持てば写しの不具合
  expect(() => questionKindOf({ ...questionColumns(examples.instruction_approval[0]!), question_cancel_option: "rework" })).toThrow("question_cancel_option + question_instruction_stop");
});

// 肢 0 個は stop_reason だけの例外(ADR 0310 決定7)—— 他の種別は従来どおり拒み、stop_reason も肢を持てば拒む
function registerQuestion(kind: QuestionKind | undefined, options: string[]) {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const parent = registerTask(db, { type: "work", title: "w", purpose: "p", completion_criteria: "c" }, new Date(0), ...HUMAN_WEBUI);
  return () => registerTask(db, {
    type: "question", title: "q", purpose: "p", completion_criteria: "c", parent_id: parent.id,
    question: [{ title: "q", options, ...(options.length > 0 && { recommendation: options[0] }) }],
    ...(kind && { question_kind: kind }),
  }, new Date(0), BOARD_ACTOR_ID, "board");
}

it.each([
  ["escalation", undefined],
  ["failure", { kind: "failure", cancel_option: "abandon" }],
] as const)("%s の項目は肢 0 個では登録できない", (_, kind) => {
  expect(registerQuestion(kind, [])).toThrow("a question item carries 2 to 4 options");
});

it("failure の項目は、ただ1つの肢が cancel option のときだけ肢1個で登録できる(issue #3289)", () => {
  expect(registerQuestion({ kind: "failure", cancel_option: "abandon" }, ["abandon"])).not.toThrow();
  expect(registerQuestion({ kind: "failure", cancel_option: "abandon" }, ["retry"])).toThrow("a question item carries 2 to 4 options");
});

it.each([
  ["escalation", undefined],
  ["premise_breach", { kind: "premise_breach", cancel_option: "abandon", breached_decision: 7 }],
] as const)("%s の項目は肢1個では登録できない", (_, kind) => {
  expect(registerQuestion(kind, ["abandon"])).toThrow("a question item carries 2 to 4 options");
});

it("閉じた PR に残った仕事を問う昇格失敗の question だけが、肢1個で推奨なしに登録できる(ADR 0555)", () => {
  const register = (kind: QuestionKind, options: string[]) => () =>
    registerTask(openDb(":memory:"), {
      type: "question", title: "q", purpose: "p", completion_criteria: "c", question: [{ title: "q", options }], question_kind: kind,
    }, new Date(0), BOARD_ACTOR_ID, "board");
  const failed = { kind: "pr_promotion_retry", task_id: "t", tip: null } as const;

  expect(register({ ...failed, pr_closed: true }, ["drop this work"])).not.toThrow();
  expect(register(failed, ["drop this work"])).toThrow("a question item carries 2 to 4 options");
  expect(register(failed, ["retry", "drop this work"])).toThrow("a question item carries the registrant's recommendation");
});

it("stop_reason の項目は肢を持つと登録できない", () => {
  expect(registerQuestion({ kind: "stop_reason", task_id: "t" }, ["a", "b"])).toThrow("a stop reason question item carries no options and no recommendation");
});
