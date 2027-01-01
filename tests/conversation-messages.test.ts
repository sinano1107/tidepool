import { describe, expect, it } from "vitest";
import { type ConversationEntry, conversationBlocks, displayedToReport, messageIds } from "../src/conversation-messages.js";

// 会話の記録を発言にまとめる規則と、画面に出た記録のうちどこまで表示済みと言えるか(ADR 0552 決定2・4・6)。WebUI が bundle で読む。

const row = { created_at: "2026-12-31T00:00:00.000Z", task_id: "root", actor_id: "deckhand", unread: true };
const notes = { objections: [], cause: null, wrong_memory_entries: null, evidence: null, worker_spawned_event_id: 1, no_work_repair: false };
type More = Partial<Pick<ConversationEntry, "task_id" | "actor_id">> & { worker_spawned_event_id?: number | null };
const fact = (id: number, more: More = {}): ConversationEntry => ({ ...row, id, kind: "fact", fact: `fact ${id}`, worker_spawned_event_id: 1, ...more });
const decision = (id: number, based_on?: number[], more: More = {}): ConversationEntry => ({ ...row, ...notes, id, kind: "decision", decision: `decision ${id}`, why: "because", based_on, ...more });
const finding = (id: number, handling: "repair" | "tracked" | "left", more: More = {}): ConversationEntry => ({ ...row, ...notes, id, kind: "finding", finding: `finding ${id}`, handling, ...more });
const answer = (id: number): ConversationEntry => ({ ...row, id, kind: "answer", answers: ["yes"] });
const cut = (id: number): ConversationEntry => ({ ...row, id, unread: false, kind: "session_ended", by: "usage_limit", worker_spawned_event_id: 1 });
const shape = (entries: ConversationEntry[]) => conversationBlocks(entries).map(({ folded, messages }) => [folded.map(({ id }) => id), messages.map(messageIds)]);

it("session ごとにまとまり、その session の指摘は扱いの順の1つの発言に、決定が基づかない判明は畳みになる", () => {
  expect(shape([fact(1), fact(2), decision(3, [2]), finding(4, "left"), finding(5, "repair"), finding(6, "left")])).toEqual([[[1], [[2], [3], [5, 4, 6]]]]);
});

it("同じ task の次の session、別の task、読むだけの記録で、まとまりが切れる", () => {
  const next = { worker_spawned_event_id: 9 };
  expect(shape([finding(1, "left"), finding(10, "repair", next), fact(11, next), answer(12), decision(13, undefined, next), decision(14, undefined, { ...next, task_id: "child" })])).toEqual([
    [[], [[1]]],
    [[11], [[10]]],
    [[], [[12]]],
    [[], [[13]]],
    [[], [[14]]],
  ]);
});

it("途中で終わった session の終わりは、その session のまとまりに入る", () => {
  expect(shape([decision(1), cut(2), decision(3, undefined, { worker_spawned_event_id: 9 })])).toEqual([[[], [[1], [2]]], [[], [[3]]]]);
});

describe("表示済みと言える記録", () => {
  // 既読の位置は表示済みの一番大きい id なので、id の順と違う並びで見た指摘を先に言うと、見ていない指摘まで既読になる
  const messages = [[3], [6, 4, 5], [7]];
  it.each<[string, number[], number[]]>([
    ["何も見ていなければ、無い", [], []],
    ["指摘を先に見ても、同じ発言の前の id が残る間は言わない", [3, 6], [3]],
    ["前の id が揃った指摘だけを言う", [3, 6, 4], [3, 4]],
    ["全部見れば全部を言う", [3, 6, 4, 5], [3, 6, 4, 5]],
    ["後の発言まで見れば、飛ばした指摘があっても、見たものを全部言う", [6, 7], [6, 7]],
    ["前の発言を飛ばしても、見たものを言う", [4], [4]],
  ])("%s", (_name, seen, reported) => {
    expect(displayedToReport(messages, new Set(seen))).toEqual(reported);
  });
});
