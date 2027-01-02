import { describe, expect, it } from "vitest";
import { amendments, type ConversationEntry, conversationBlocks, displayedToReport, messageIds, sessionHue, spoken, unreadLineAt, withProse } from "../src/conversation-messages.js";

// 会話の記録を発言にまとめる規則と、画面に出た記録のうちどこまで表示済みと言えるか(ADR 0552 決定2・4・6)。WebUI が bundle で読む。

const row = { created_at: "2026-12-31T00:00:00.000Z", task_id: "root", actor_id: "deckhand", unread: true };
const notes = { objections: [], cause: null, wrong_memory_entries: null, evidence: null, worker_spawned_event_id: 1, no_work_repair: false };
type Session = Parameters<typeof conversationBlocks>[0]["sessions"][number];
type More = Partial<Pick<ConversationEntry, "task_id" | "actor_id">> & { worker_spawned_event_id?: number | null };
const fact = (id: number, more: More = {}): ConversationEntry => ({ ...row, id, kind: "fact", fact: `fact ${id}`, worker_spawned_event_id: 1, ...more });
const decision = (id: number, based_on?: number[], more: More = {}): ConversationEntry => ({ ...row, ...notes, id, kind: "decision", decision: `decision ${id}`, why: "because", based_on, ...more });
const finding = (id: number, handling: "repair" | "tracked" | "left", more: More = {}): ConversationEntry => ({ ...row, ...notes, id, kind: "finding", finding: `finding ${id}`, handling, ...more });
const answered = (id: number, handling: "repair" | "fixed" | "left", more: More = {}): ConversationEntry =>
  ({ ...row, ...notes, id, kind: "finding_answer", answered_finding: { id: 1, finding: "finding 1" }, handling, reason: `reason ${id}`, ...more });
const answer = (id: number): ConversationEntry => ({ ...row, id, kind: "answer", answers: ["yes"] });
const cut = (id: number): ConversationEntry => ({ ...row, id, unread: false, kind: "session_ended", by: "usage_limit", worker_spawned_event_id: 1 });
const session = (id: number, notes = 0, count = 0): Session => ({ id, task_id: "root", agent: "deckhand", started_at: row.created_at, provider: "anthropic", model: "opus", effort: null, notes, operations: { count, cut: false } });
const blocksOf = (entries: ConversationEntry[], sessions: Session[] = []) => conversationBlocks({ id: "root", sessions, entries });
const shape = (entries: ConversationEntry[]) => blocksOf(entries).map(({ fold, messages }) => [fold?.facts.map(({ id }) => id) ?? [], messages.map(messageIds)]);
/** まとまりごとの、畳みの session と判明、発言。 */
const folds = (...args: Parameters<typeof blocksOf>) => blocksOf(...args).map(({ fold, messages }) => [fold && [fold.session?.id, fold.facts.map(({ id }) => id)], messages.map(messageIds)]);

it("session ごとにまとまり、その session の指摘は扱いの順の1つの発言に、決定が基づかない判明は畳みになる", () => {
  expect(shape([fact(1), fact(2), decision(3, [2]), finding(4, "left"), finding(5, "repair"), finding(6, "left")])).toEqual([[[1], [[2], [3], [5, 4, 6]]]]);
});

it("session の指摘への答えは、扱いの順の1つの発言になり、同じ session の新しい指摘はその後の別の発言になる(ADR 0557 決定5)", () => {
  const entries = [decision(3), answered(4, "left"), answered(5, "repair"), answered(6, "left"), finding(7, "left"), finding(8, "repair")];
  expect(shape(entries)).toEqual([[[], [[3], [5, 4, 6], [8, 7]]]]);
  expect(blocksOf(entries)[0]!.messages.slice(1).map((message) => "groups" in message && [message.kind, message.groups.map(({ handling }) => handling)])).toEqual([
    ["finding_answers", ["repair", "left"]], ["findings", ["repair", "left"]],
  ]);
  // 線は答えの発言の中に入り、表示済みは id の順に揃った分だけになる —— 指摘の箇条書きと同じ
  expect(unreadLineAt(blocksOf(entries), new Set([6, 7, 8]))).toBe(6);
  expect(displayedToReport(blocksOf(entries)[0]!.messages.map(messageIds), new Set([3, 5]))).toEqual([3]);
});

it("指摘への答えの文にするのは答え自身の欄だけで、元の指摘の文は、作ってあればその文で、無ければ原文で出す(ADR 0557 決定5)", () => {
  const entry = { ...answered(9, "repair"), where: "#12", repair_instruction: "fix it" } as ConversationEntry;
  const said: string[][] = [];
  withProse(entry, (field, kind, text) => (said.push([field, kind, text]), text));
  expect(said).toEqual([["reason", "handled", "reason 9"], ["where", "where", "#12"], ["repair_instruction", "repair_instruction", "fix it"]]);
  expect(spoken(entry, { 9: { reason: "so" } })).toMatchObject({ reason: "so", answered_finding: { id: 1, finding: "finding 1" } });
  expect(spoken(entry, { 1: { finding: "said before" } })).toMatchObject({ reason: "reason 9", answered_finding: { id: 1, finding: "said before" } });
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

it("畳みは session に1つで、ほかの session の行でまとまりが切れても最初のまとまりに判明ごと集まる。判明だけだったまとまりは消える", () => {
  const other = { worker_spawned_event_id: 9 };
  expect(folds([decision(1), decision(2, undefined, other), fact(3), decision(4), fact(5, other), answer(6), fact(7)], [session(1, 2), session(9, 0, 3)])).toEqual([
    [[1, [3, 7]], [[1]]],
    [[9, [5]], [[2]]],
    [undefined, [[4]]],
    [undefined, [[6]]],
  ]);
});

it("途中で終わった session と、質問だけを残した session にも畳みが付く。見せるものの無い session には付かず、操作の一覧が無いことは見せるものに入る", () => {
  const asked = (id: number, worker_spawned_event_id: number | null, actor_id = "deckhand"): ConversationEntry =>
    ({ ...row, id, actor_id, task_id: `q${id}`, unread: false, kind: "question", title: "q", context: "", items: [], status: "todo", settled_by_observation: null, worker_spawned_event_id });
  const missing = { ...session(3), operations: { missing: "not_yet" as const } };
  expect(folds([cut(10), asked(11, 2), decision(12, undefined, { worker_spawned_event_id: 3 }), decision(13, undefined, { worker_spawned_event_id: 4 }), asked(14, null, "tidepool")], [session(1, 1), session(2, 0, 1), missing, session(4)])).toEqual([
    [[1, []], [[10]]],
    [[2, []], [[11]]],
    [[3, []], [[12]]],
    [undefined, [[13]]],
    [undefined, [[14]]],
  ]);
});

it("記録の無い session も、読むものか知らせるものがあれば、走り始めた所に、発言の無いまとまりと畳みを持つ。上限で切れた記録は、読めた操作が0でも知らせる", () => {
  const withOperations = (id: number, notes: number, operations: Session["operations"]): Session => ({ ...session(id, notes), operations });
  const sessions = [
    withOperations(2, 1, { missing: "not_yet" }), session(4, 0, 3), withOperations(6, 0, { count: 0, cut: true }), withOperations(8, 0, { missing: "unreadable" }),
    // 走っていてメモが無い、1度も走らなかった、何もしなかった
    withOperations(10, 0, { missing: "not_yet" }), withOperations(12, 0, { missing: "no_list" }), session(14),
    withOperations(20, 0, { count: 0, cut: true }),
  ];
  const entries = [answer(1), answer(5), decision(21, undefined, { worker_spawned_event_id: 20 })];
  expect(folds(entries, sessions)).toEqual([
    [undefined, [[1]]], [[2, []], []], [[4, []], []], [undefined, [[5]]], [[6, []], []], [[8, []], []], [[20, []], [[21]]],
  ]);
  expect(blocksOf(entries, sessions)[1]!.first).toMatchObject({ id: 2, task_id: "root", actor_id: "deckhand", created_at: row.created_at });
});

it("畳みを持つまとまりの key は、session の最初の記録が届く前と後で同じで、ほかのまとまりの key と重ならない", () => {
  const sessions = [session(1, 1), session(4, 1)];
  const keys = (entries: ConversationEntry[]) => blocksOf(entries, sessions).map(({ key }) => key);
  const other = { worker_spawned_event_id: 4 };
  const before = keys([decision(2)]);
  const after = keys([decision(2), decision(5, undefined, other), decision(6), answer(7)]);
  expect(after.slice(0, 2)).toEqual(before);
  expect(new Set(after).size).toBe(4);
});

it("人間の判明の畳みは session を持たず、盤面が session の間に書いた行も、その session のものにしない", () => {
  const notice = decision(1, undefined, { actor_id: "tidepool" });
  expect(folds([notice, decision(2), fact(3, { actor_id: "human", worker_spawned_event_id: null })], [session(1, 1)])).toEqual([
    [undefined, [[1]]],
    [[1, []], [[2]]],
    [[undefined, [3]], []],
  ]);
});

it("session の色相は、根ごとに決まり、走り始めた順に大きく離れ、後の session が増えても変わらない", () => {
  const hues = Array.from({ length: 6 }, (_, i) => sessionHue("root", i));
  const apart = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
  for (const [i, hue] of hues.entries()) {
    expect(hue).toBeGreaterThanOrEqual(0);
    expect(hue).toBeLessThan(360);
    for (const earlier of hues.slice(0, i)) expect(apart(hue, earlier)).toBeGreaterThan(30);
  }
  expect(sessionHue("another root", 0)).not.toBe(hues[0]);

  const entries = [decision(1), decision(2, undefined, { worker_spawned_event_id: 9 })];
  const huesOf = (sessions: Session[]) => blocksOf(entries, sessions).map(({ session }) => session?.hue);
  // 記録を残さなかった session も数える
  expect(huesOf([session(1), session(5), session(9)])).toEqual([hues[0], hues[2]]);
  expect(huesOf([session(1), session(5), session(9), session(20)])).toEqual([hues[0], hues[2]]);
});

it("改められた記録は、改めた決定を全部言う。改めた決定がさらに改められてもよく、会話に無い決定を改めたものは出ない", () => {
  const amending = (id: number, amends: number): ConversationEntry => ({ ...decision(id), amends }) as ConversationEntry;
  const line: ConversationEntry = { ...row, ...notes, id: 1, kind: "line", line: "use red" };
  expect(amendments([line, amending(2, 1), amending(3, 1), amending(4, 3), amending(5, 999), decision(6)])).toEqual(new Map([[1, [2, 3]], [3, [4]]]));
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

describe("「ここから未読」の線を前に引く記録", () => {
  const blocks = blocksOf([decision(1, undefined, { worker_spawned_event_id: 9 }), fact(2), fact(3), decision(4, [2, 3]), fact(5), decision(6, [5]), finding(7, "left"), finding(8, "repair")]);

  it.each([
    ["session の先頭の決定が未読なら、根拠の判明の前 —— 書いた人の上になる", [4, 6, 7, 8], 2],
    ["session の途中の決定が未読なら、その根拠の判明の前", [6, 7, 8], 5],
    ["判明が前に無ければ、未読の記録の前", [1, 4], 1],
    ["指摘は、画面に並ぶ順で最初の未読の前", [7], 7],
    ["未読が無ければ引かない", [], undefined],
  ])("%s", (_name, unread, at) => {
    expect(unreadLineAt(blocks, new Set(unread))).toBe(at);
  });
});
