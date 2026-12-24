import { expect, it, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, listEventsOfKinds } from "../src/events.js";
import { applyExecutionSettingsChange, readExecutionSettings } from "../src/execution-setting.js";
import { type HumanSettingsDoorDeps, humanSettingsDoor } from "../src/human-settings-door.js";
import { openQuarantineQuestion, registerQuarantine, tableRowValue } from "../src/quarantine.js";
import { proposeRoutingChange } from "../src/routing-review.js";
import { registerTask } from "../src/tasks.js";
import { tierIdOf } from "../src/tier.js";
import { declared } from "./declared.js";
import { FakeClock } from "./fakes.js";
import { DECKHAND_AGENT, HUMAN_WEBUI, settleReview, WORKER_SPAWNED } from "./harness.js";

/** 人間の設定の書き込みの扉(ADR 0525 決定4・5)の domain 層: 書く → pickup を促す → 返す の順と、拒否が促さないこと。門と書き込みそのものは
 *  tests/execution-setting.test.ts と tests/first-meta-review.test.ts、口の写し(応答・status・tool error・経路)はその endpoint のテストが言う。 */
function board(onPoll: (db: Db) => void = () => {}, agentAdmin?: HumanSettingsDoorDeps["agentAdmin"]) {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const pollNow = vi.fn(() => onPoll(db));
  return { db, clock, pollNow, door: humanSettingsDoor({ db, clock, pollNow, agentAdmin }, "mcp") };
}

it("実行設定の変更の扉は、書いてから pickup を1回促し、促した後の設定を Quarantine の印つきで返す", () => {
  const [row] = readExecutionSettings(openDb(":memory:")).table;
  const value = tableRowValue(row!.provider, row!.model);
  const seen: string[] = [];
  const { db, clock, pollNow, door } = board((db) => {
    seen.push(readExecutionSettings(db).priority);
    registerQuarantine(db, "tableRow", value, "refused in a test", clock.now());
  });

  const settings = door.changeExecutionSettings({ setting: "priority", value: "cost" });

  expect(seen).toEqual(["cost"]);
  expect(pollNow).toHaveBeenCalledTimes(1);
  expect(settings).toMatchObject({ priority: "cost" });
  expect(settings.table[0]).toEqual({ ...row, quarantine_question_id: openQuarantineQuestion(db, "tableRow", value)!.id });
});

it("実行設定の変更の扉は、拒否を DomainError のまま通し、pickup を促さない", () => {
  const { pollNow, door } = board();

  expect(() => door.changeExecutionSettings({ setting: "delete_tier", name: "standard" })).toThrow(DomainError);

  expect(pollNow).not.toHaveBeenCalled();
});

/** routing の材料を1つ(人間の行の編集)。 */
function routingMaterial(db: Db, now: Date) {
  const [row] = readExecutionSettings(db).table;
  applyExecutionSettingsChange(db, { setting: "row", key: row, row: { ...row!, price_in: row!.price_in + 1 } }, "webui", now);
}
const registered = (db: Db) => listEventsOfKinds(db, ["meta_review_registered"]).map(({ task_id }) => task_id);

it("初回の meta-review の扉は、登録してから pickup を1回促し、id だけを返す", () => {
  const seen: Array<string | null> = [];
  const { db, clock, pollNow, door } = board((db) => seen.push(...registered(db)));
  routingMaterial(db, clock.now());

  const started = door.startFirstMetaReview({ subject: "routing" });

  expect(pollNow).toHaveBeenCalledTimes(1);
  expect(started).toEqual({ id: registered(db)[0] });
  expect(seen).toEqual([started.id]);
});

it("初回の meta-review の扉は、拒否を DomainError のまま通し、pickup を促さない", () => {
  const { pollNow, door } = board();

  expect(() => door.startFirstMetaReview({ subject: "routing" })).toThrow(DomainError);

  expect(pollNow).not.toHaveBeenCalled();
});

// 扉が registry の agent 一覧を渡さなければ、提案は決着せず、未決着の門に当たる
it("初回の routing の meta-review の扉は、agent が registry から消えた段の提案を先に決着させる", () => {
  const { db, clock, door } = board(undefined, { list: () => [] });
  const now = clock.now();
  const review = registerTask(db, { type: "review", title: "t", purpose: "p", completion_criteria: "c", meta_review_subject: "routing" }, now, ...HUMAN_WEBUI);
  const session = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, now, ...HUMAN_WEBUI);
  const evidence = appendEvent(db, {
    taskId: session.id,
    actorId: "deckhand",
    origin: "board",
    at: now,
    payload: { ...WORKER_SPAWNED, provider: "openai", model: "gpt-6.2-astra", effort: "medium", tier_id: tierIdOf(db, "frontier"), source: { tier: "agent", provider: "only" }, harness: "codex" },
  });
  const listAgents = () => [{ ...DECKHAND_AGENT, provider: "openai" }];
  applyExecutionSettingsChange(db, { setting: "agent_tier", agent: "deckhand", tier: "frontier" }, "webui", now, { listAgents });
  proposeRoutingChange(db, review.id, { op: "agent_tier", agent: "deckhand", to: "standard", evidence: [evidence], rationale: "r" }, "auditor", now, declared, listAgents);
  settleReview(db, review, "auditor", now);
  routingMaterial(db, now);

  expect(door.startFirstMetaReview({ subject: "routing" })).toEqual({ id: expect.any(String) });
});
