import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type AllowlistRefusals, appendEvent } from "../src/events.js";
import type { QuestionKind } from "../src/question-kind.js";
import { registerTask } from "../src/tasks.js";
import { api, bootTidepool, HOUR, HUMAN_WEBUI, mcpClient, QUIET_EXIT, registerWork, type Tidepool } from "./harness.js";

// ADR 0490 決定5: 許可リストの拒否は、完了報告の行と worker の session を持つ task についての question に、task の全 session を床ごとにまとめて載る。

let t: Tidepool;
afterEach(() => t?.stop());

const at = new Date("2026-12-14T00:00:00.000Z");
const VITEST = "npx vitest run tests/claude-nested-discovery-probe.test.ts";
const GH = "gh issue view 4438 --comments";

/** setup: 盤面の記録に task の session の閉じた事実を1つ置く。 */
function exited(taskId: string, allowlist_refusals?: AllowlistRefusals) {
  appendEvent(t.db, {
    taskId, actorId: "deckhand", origin: "board", at,
    payload: { kind: "worker_exited", advisor: null, model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: 0, output_closed: true, usage: null, ...(allowlist_refusals && { allowlist_refusals }) },
  });
}

async function complete(taskId: string) {
  const client = await mcpClient(t.mcpBaseUrl, taskId);
  await client.callTool({ name: "complete_task", arguments: { completion_report: "criteria met", tree_context: { verification: "checked", known_issues: "none" } } });
  await client.close();
}

/** 3つの session: 2つが同じ文を撃ち直し、1つは結果の行を持たずに終わった —— 通信先はどれも観測していない。 */
const REFUSED_ACROSS_SESSIONS = [
  { command: [{ subject: VITEST }, { subject: GH }, { subject: VITEST }], domain: null },
  { command: [{ subject: VITEST }], domain: null },
  { command: null, domain: null },
] satisfies AllowlistRefusals[];
const SUMMARY = {
  command: { refusals: [{ subject: VITEST, count: 3 }, { subject: GH, count: 1 }], unobserved: true },
  domain: { refusals: [], unobserved: true },
};

it("完了報告の行は task の全 session の許可リストの拒否を、同じ文の回数と観測していない床ごとにまとめて載せ、拒否の無い task と判断の行には何も載せない", async () => {
  t = await bootTidepool();
  const refused = await registerWork(t, "review the parser");
  const clean = await registerWork(t, "review the printer");
  await t.clock.advance(HOUR);
  await complete(refused.id);
  for (const refusals of REFUSED_ACROSS_SESSIONS) exited(refused.id, refusals);
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, clean.id);
  await client.callTool({ name: "log_decision", arguments: { line: "kept the printer pure" } });
  await client.close();
  await complete(clean.id);
  // 観測していない床だけの session と、欄の無い古い行
  exited(clean.id, { command: [], domain: null });
  exited(clean.id);

  const { entries } = (await api(t.baseUrl, "GET", "/api/log")).json;

  expect(entries.map((e: any) => [e.task_id, e.payload.kind, e.allowlist_refusals])).toEqual([
    [refused.id, "completion_reported", SUMMARY],
    [clean.id, "decision_logged", null],
    [clean.id, "completion_reported", null],
  ]);
});

const QUESTIONS: Record<string, (target: string) => { parent_id?: string; question_kind?: QuestionKind; options: string[] }> = {
  escalation: (target) => ({ parent_id: target, options: ["a", "b"] }),
  failure: (target) => ({ parent_id: target, question_kind: { kind: "failure", cancel_option: "abandon" }, options: ["retry", "abandon"] }),
  premise_breach: (target) => ({ parent_id: target, question_kind: { kind: "premise_breach", cancel_option: "abandon", breached_decision: 1 }, options: ["retry", "abandon"] }),
  stop_reason: (target) => ({ question_kind: { kind: "stop_reason", task_id: target }, options: [] }),
  approval: (target) => ({ parent_id: target, question_kind: { kind: "approval", pending_child: { title: "B", purpose: "p", completion_criteria: "c" } }, options: ["approve", "reject"] }),
};

it.each([
  ["escalation", SUMMARY],
  ["failure", SUMMARY],
  ["premise_breach", SUMMARY],
  ["stop_reason", SUMMARY],
  ["approval", null],
] as const)("%s の question は、結ばれた task の許可リストの拒否のまとめを載せる(承認などほかの question には載せない)", async (kind, expected) => {
  t = await bootTidepool();
  const target = registerTask(t.db, { type: "work", title: "parser", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  for (const refusals of REFUSED_ACROSS_SESSIONS) exited(target.id, refusals);
  const { options, ...fields } = QUESTIONS[kind]!(target.id);
  const question = registerTask(
    t.db,
    { type: "question", title: "q", purpose: "p", completion_criteria: "a human answer is recorded", question: [{ title: "t", options, ...(options[0] !== undefined && { recommendation: options[0] }) }], ...fields },
    at,
    BOARD_ACTOR_ID,
    "board",
  );

  const listed = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((x: any) => x.id === question.id);
  const shown = (await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json;

  expect([listed.allowlist_refusals, shown.allowlist_refusals]).toEqual([expected, expected]);
});
