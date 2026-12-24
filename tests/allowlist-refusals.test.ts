import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { allowlistRefusalSummary } from "../src/allowlist-refusals.js";
import { type Db, openDb } from "../src/db.js";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { type AllowlistRefusals, appendEvent } from "../src/events.js";
import type { QuestionKind } from "../src/question-kind.js";
import { registerTask } from "../src/tasks.js";
import { api, bootTidepool, HOUR, HUMAN_WEBUI, mcpClient, QUIET_EXIT, quarantineTestAgent, registerWork, type Tidepool } from "./harness.js";

// ADR 0490 決定5: 許可リストの拒否は task の全 session を床ごとにまとめ、完了報告の行と worker の session を持つ task についての question に載る。
// まとめ方は domain の継ぎ目(allowlistRefusalSummary)で、どの行と question に載るかは server の境界で言う(ADR 0107)。

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

const at = new Date("2026-12-14T00:00:00.000Z");
const VITEST = "npx vitest run tests/claude-nested-discovery-probe.test.ts";
const GH = "gh issue view 4438 --comments";

/** setup: 盤面の記録に task の session の閉じた事実を1つ置く。 */
function exited(db: Db, taskId: string, allowlist_refusals?: AllowlistRefusals) {
  appendEvent(db, {
    taskId, actorId: "deckhand", origin: "board", at,
    payload: { kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: 0, output_closed: true, usage: null, ...(allowlist_refusals && { allowlist_refusals }) },
  });
}

function summaryOf(...sessions: (AllowlistRefusals | undefined)[]) {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "review", title: "r", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  for (const session of sessions) exited(db, task.id, session);
  return allowlistRefusalSummary(db, task.id);
}

it("まとめは全 session の拒否を床ごとに同じ文の回数で出た順に並べ、観測していない session のあった床に印を付ける", () => {
  expect(summaryOf(
    { command: [{ subject: VITEST }, { subject: GH }, { subject: VITEST }], domain: null },
    { command: [{ subject: VITEST }], domain: null },
    { command: null, domain: null },
  )).toEqual({
    command: { refused: [{ subject: VITEST, count: 3 }, { subject: GH, count: 1 }], unobserved: true },
    domain: { refused: [], unobserved: true },
  });
});

it("まとめはどの session にも無い床の鍵を持たない", () => {
  expect(summaryOf({ command: [{ subject: GH }] })).toEqual({ command: { refused: [{ subject: GH, count: 1 }], unobserved: false } });
});

it("拒否が1件も無い task のまとめは null —— 観測していない床と、欄の無い古い行だけでは出さない", () => {
  expect(summaryOf({ command: [], domain: null }, { command: null, domain: null }, undefined)).toBeNull();
});

const ONE_REFUSAL = { command: [{ subject: GH }], domain: null } satisfies AllowlistRefusals;
const ONE_SUMMARY = { command: { refused: [{ subject: GH, count: 1 }], unobserved: false }, domain: { refused: [], unobserved: true } };

async function complete(tidepool: Tidepool, taskId: string) {
  const client = await mcpClient(tidepool.mcpBaseUrl, taskId);
  await client.callTool({ name: "complete_task", arguments: { completion_report: "criteria met", tree_context: { verification: "checked", known_issues: "none" } } });
  await client.close();
}

it("完了報告の行はその task のまとめを載せ、拒否の無い task の完了報告と判断の行は null を載せる", async () => {
  t = await bootTidepool();
  // refused の完了時レビューは clean より先に枠を取る(ADR 0524 決定1)
  quarantineTestAgent(t.db, DEFAULT_AUDITOR_NAME);
  const refused = await registerWork(t, "review the parser");
  const clean = await registerWork(t, "review the printer");
  await t.clock.advance(HOUR);
  await complete(t, refused.id);
  exited(t.db, refused.id, ONE_REFUSAL);
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, clean.id);
  await client.callTool({ name: "log_decision", arguments: { line: "kept the printer pure" } });
  await client.close();
  await complete(t, clean.id);
  exited(t.db, clean.id, { command: [], domain: null });

  const { entries } = (await api(t.baseUrl, "GET", "/api/log")).json;

  expect(entries.map((e: any) => [e.task_id, e.payload.kind, e.allowlist_refusals])).toEqual([
    [refused.id, "completion_reported", ONE_SUMMARY],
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
  ["escalation", ONE_SUMMARY],
  ["failure", ONE_SUMMARY],
  ["premise_breach", ONE_SUMMARY],
  ["stop_reason", ONE_SUMMARY],
  ["approval", null],
] as const)("%s の question は結ばれた task(停止の理由は止められた task、ほかは親)のまとめを載せる —— 承認などほかの question は null", async (kind, expected) => {
  t = await bootTidepool();
  const target = registerTask(t.db, { type: "work", title: "parser", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  exited(t.db, target.id, ONE_REFUSAL);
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
