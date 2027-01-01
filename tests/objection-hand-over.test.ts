import { expect, it, onTestFinished } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { boardHalts } from "../src/board-halt.js";
import { completionDeclarationOf } from "../src/completion-declaration.js";
import { amendments } from "../src/conversation-messages.js";
import { readConversation } from "../src/conversations.js";
import { type Db, openDb } from "../src/db.js";
import { currentAttributions } from "../src/events.js";
import { landingBlock, registerPrPromotionFailureQuestion } from "../src/landing.js";
import { type HandOverDeps, handOverConversation, handOverOverdue } from "../src/objection-hand-over.js";
import { completeTask, getTask, listChildren, logDecision, openPrPromotionQuestionIds, pickupTask, type RegisterTaskInput, registerTask, type Task } from "../src/tasks.js";
import { activeTriageSession, closeStaleTriage, closeTriageSessionOnly, commitTriage, HAND_OVER_AFTER, raiseObjection, startTriage, TRIAGE_TIMEOUT } from "../src/triage.js";
import { FakeAttributionClient, noRetrospectiveCalls } from "./fakes.js";
import { conversationEntry, decomposeTaskViaWorker, HUMAN_WEBUI, markPickedUp, settleReview, WORK_COMPLETION, workCompletion } from "./harness.js";

// 異議を会話ごとに修理へ渡すこと(ADR 0552 決定8・13)。domain 層の釘(ADR 0107)。何が立つかの束ね方は tests/triage.test.ts、HTTP と時計の配線は
// tests/objection-hand-over-boundary.test.ts。

const AT = new Date("2027-01-01T00:00:00.000Z");
const MINUTE = 60 * 1000;
const after = (minutes: number) => new Date(AT.getTime() + minutes * MINUTE);

function board(more: Partial<HandOverDeps> = {}) {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const clock = { now: AT };
  const judge = new FakeAttributionClient();
  let polls = 0;
  const deps: HandOverDeps = { db, calls: { ...noRetrospectiveCalls, attributionClient: judge }, now: () => clock.now, assigneeDeps: {}, pollNow: () => polls++, ...more };
  const work = (title: string, input: Partial<RegisterTaskInput> = {}) => {
    const task = registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...input }, AT, ...HUMAN_WEBUI);
    markPickedUp(db, task.id, AT, input.assignee ?? "deckhand");
    return getTask(db, task.id)!;
  };
  const says = (task: Task, line: string) => logDecision(db, task, line, "deckhand", AT, "worker");
  return { db, clock, judge, deps, work, says, polls: () => polls };
}

const childrenOf = (db: Db, task: Task) => listChildren(db, task.id).map(({ title }) => title).sort();
const statusesOf = (db: Db, entryId: number) => conversationEntry(db, entryId).objections.map(({ status }) => status);
const waiting = (count: number) => ({ kind: "objections", count });

it("渡すのは、その会話の根とその下の task への異議の全部で、別の会話の異議は残る。渡すものが無ければ何もしない", async () => {
  const { db, judge, deps, work, says, polls } = board();
  const root = work("chart the shoals");
  const child = work("sound the channel", { parent_id: root.id });
  const other = work("paint the hull");
  const [onRoot, onChild, elsewhere] = [says(root, "use low water"), says(child, "sound twice"), says(other, "use red")];
  for (const entry of [onRoot, onChild, elsewhere]) {
    raiseObjection(db, entry, "redo it", AT);
    judge.scriptJudgment(entry, { cause: "preference", evidence: "taste" });
  }

  expect(await handOverConversation(deps, root.id, "webui")).toBe(2);

  expect([childrenOf(db, root), childrenOf(db, child), childrenOf(db, other)]).toEqual([["repair: chart the shoals", "sound the channel"], ["repair: sound the channel"], []]);
  expect([onRoot, onChild, elsewhere].map((entry) => statusesOf(db, entry))).toEqual([["handed_to_repair"], ["handed_to_repair"], ["awaiting_hand_over"]]);
  expect(landingBlock(db, other.id)).toEqual(waiting(1));
  expect(polls()).toBe(1);
  expect(await handOverConversation(deps, root.id, "webui")).toBe(0);
  expect([judge.calls.length, polls()]).toEqual([2, 1]);
});

it("異議を打っても triage session は開かず、盤面は止まらない。triage の終わり方のどれも、異議を渡さない", () => {
  const { db, work, says } = board();
  const entry = says(work("chart the shoals"), "use low water");
  raiseObjection(db, entry, "use mean water", AT);
  expect([activeTriageSession(db), boardHalts(db)]).toEqual([undefined, []]);

  for (const end of [() => commitTriage(db, AT), () => closeTriageSessionOnly(db, AT, "commit"), () => closeStaleTriage(db, new Date(AT.getTime() + TRIAGE_TIMEOUT))]) {
    startTriage(db, AT);
    end();
    expect([activeTriageSession(db), statusesOf(db, entry)]).toEqual([undefined, ["awaiting_hand_over"]]);
  }
});

it("渡していない異議が止めるのは、異議された task とその祖先の着地だけ。自分で着地する子孫は、祖先や兄弟への異議を待たない", () => {
  const { db, work, says } = board();
  const root = work("chart the shoals");
  // 着地を待つ付帯子でなく、渡していない異議だけが止める形にする
  const childOf = (parent: Task, title: string) => {
    decomposeTaskViaWorker(db, parent, { reason: "split", children: [{ title, purpose: "p", completion_criteria: "c" }] }, "deckhand", AT);
    const child = listChildren(db, parent.id).find((task) => task.title === title)!;
    markPickedUp(db, child.id, AT, "deckhand");
    return getTask(db, child.id)!;
  };
  const lander = childOf(root, "sound the channel");
  const below = childOf(lander, "sound the north");
  const sibling = childOf(root, "paint the buoy");
  const blocked = () => [root, lander, below, sibling].map((task) => landingBlock(db, task.id));

  raiseObjection(db, says(root, "use low water"), "redo it", AT);
  expect(blocked()).toEqual([waiting(1), null, null, null]);
  raiseObjection(db, says(sibling, "use red"), "redo it", AT);
  expect(blocked()).toEqual([waiting(2), null, null, waiting(1)]);
  raiseObjection(db, says(below, "sound twice"), "redo it", AT);
  expect(blocked()).toEqual([waiting(3), waiting(1), waiting(1), waiting(1)]);
});

it("木の中の task を名指す、親を持たない質問の行への異議も、その根の会話に入り、着地を止める", async () => {
  const { db, deps, work } = board();
  const root = work("chart the shoals");
  decomposeTaskViaWorker(db, root, { reason: "split", children: [{ title: "sound the channel", purpose: "p", completion_criteria: "c" }] }, "deckhand", AT);
  const [child] = listChildren(db, root.id) as [Task];
  registerPrPromotionFailureQuestion(db, child, "token expired", AT);
  const question = getTask(db, openPrPromotionQuestionIds(db, child.id)[0]!)!;
  const notice = logDecision(db, question, "tried again", BOARD_ACTOR_ID, AT, "board");
  raiseObjection(db, notice, "say why", AT);
  expect([root, child].map(({ id }) => landingBlock(db, id))).toEqual([waiting(1), waiting(1)]);

  expect(await handOverConversation(deps, root.id, "webui")).toBe(1);
  expect(landingBlock(db, root.id)).toBeNull();
});

it("判事に訊いている間に打たれた異議は渡らずに着地を止め、2度目の呼び出しは同じ異議を渡さず、期限もその1回に重ならない。次に渡せば、別の異議群になる", async () => {
  const { db, clock, judge, deps, work, says } = board();
  const root = work("chart the shoals");
  const entry = says(root, "use low water");
  let answer!: () => void;
  judge.scriptJudgment(entry, new Promise((resolve) => (answer = () => resolve({ cause: "preference", evidence: "taste" }))));
  const first = raiseObjection(db, entry, "use mean water", AT);
  clock.now = after(30);

  const pressed = handOverConversation(deps, root.id, "webui");
  expect(await handOverConversation(deps, root.id, "webui")).toBe(0);
  await handOverOverdue(deps);
  const late = raiseObjection(db, entry, "and say which datum", clock.now);
  expect(landingBlock(db, root.id)).toEqual(waiting(2));
  answer();

  expect(await pressed).toBe(1);
  expect(judge.calls.map(({ input }) => input.steering)).toEqual([["use mean water"]]);
  expect(conversationEntry(db, entry).objections).toEqual([
    { id: first, comment: "use mean water", status: "handed_to_repair", answers: [] },
    { id: late, comment: "and say which datum", status: "awaiting_hand_over", answers: [] },
  ]);
  expect(listChildren(db, root.id).map(({ purpose }) => purpose.includes("and say which datum"))).toEqual([false]);
  expect(currentAttributions(db, [entry]).get(entry)).toMatchObject({ cause: "preference", objection_event_ids: [first] });

  judge.scriptJudgment(entry, { cause: "requirement_change", evidence: "asked later" });
  expect(await handOverConversation(deps, root.id, "webui")).toBe(1);
  expect(judge.calls.map(({ input }) => input.steering)).toEqual([["use mean water"], ["and say which datum"]]);
  expect(currentAttributions(db, [entry]).get(entry)).toMatchObject({ cause: "requirement_change", objection_event_ids: [late] });
});

it("期限は、その会話の最後の異議から30分。会話ごとに数え、渡すときは判事に訊く", async () => {
  const { db, clock, judge, deps, work, says } = board();
  const [root, other] = [work("chart the shoals"), work("paint the hull")];
  const [first, second, elsewhere] = [says(root, "use low water"), says(root, "skip the buoy"), says(other, "use red")];
  raiseObjection(db, first, "use mean water", AT);
  raiseObjection(db, elsewhere, "use blue", AT);
  raiseObjection(db, second, "chart the buoy", after(20));

  clock.now = new Date(after(30).getTime() - 1);
  await handOverOverdue(deps);
  expect(judge.calls).toEqual([]);

  clock.now = after(30);
  await handOverOverdue(deps);
  expect(judge.calls.map(({ input }) => input.entry_id)).toEqual([elsewhere]);

  clock.now = after(50);
  await handOverOverdue(deps);
  expect(judge.calls.map(({ input }) => input.entry_id)).toEqual([elsewhere, first, second]);
  expect([first, second, elsewhere].map((entry) => statusesOf(db, entry))).toEqual([["handed_to_repair"], ["handed_to_repair"], ["handed_to_repair"]]);

  clock.now = after(500);
  await handOverOverdue(deps);
  expect(judge.calls).toHaveLength(3);
});

it("1つの会話を渡せなくても、ほかの会話は渡る。渡せなかった会話は異議を残し、期限と同じだけ待ってからやり直す", async () => {
  let unreadable = true;
  const { db, clock, judge, deps, work, says } = board({
    assigneeDeps: { agentRegistered: (name) => { if (name === "helmsman" && unreadable) throw new Error("the registry cannot be read"); return true; }, resolvesToBuiltIn: () => false },
  });
  const [failing, fine] = [work("chart the shoals", { assignee: "helmsman" }), work("paint the hull")];
  const [stuck, handed] = [says(failing, "use low water"), says(fine, "use red")];
  for (const entry of [stuck, handed]) raiseObjection(db, entry, "redo it", AT);

  clock.now = after(30);
  await handOverOverdue(deps);
  expect([statusesOf(db, stuck), statusesOf(db, handed)]).toEqual([["awaiting_hand_over"], ["handed_to_repair"]]);
  expect(childrenOf(db, failing)).toEqual([]);

  unreadable = false;
  clock.now = after(59);
  await handOverOverdue(deps);
  expect(judge.calls).toHaveLength(2);
  clock.now = new Date(clock.now.getTime() + HAND_OVER_AFTER);
  await handOverOverdue(deps);
  expect(statusesOf(db, stuck)).toEqual(["handed_to_repair"]);
});

/** 異議2つ(1つは決定、1つは完了)を渡し、立った修理を拾った盤面。 */
async function repairOf(objections: [onDecision: string, onCompletion: string]) {
  const { db, judge, deps, work } = board();
  const root = work("chart the shoals");
  completeTask(db, root, { ...workCompletion("charted from low water", "sounded twice"), decisions: [{ decision: "use low water", why: "the old charts do" }] }, "deckhand", AT, "worker");
  for (const review of listChildren(db, root.id)) settleReview(db, review, "auditor", AT);
  const written = readConversation({ db }, root.id)!.entries.filter(({ task_id }) => task_id === root.id);
  const [decided, completed] = (["decision", "completion"] as const).map((kind) => written.find((entry) => entry.kind === kind)!.id) as [number, number];
  for (const entry of [decided, completed]) judge.scriptJudgment(entry, { cause: "preference", evidence: "taste" });
  const ids = [raiseObjection(db, decided, objections[0], AT), raiseObjection(db, completed, objections[1], AT)] as const;
  await handOverConversation(deps, root.id, "webui");
  const repair = pickupTask(db, listChildren(db, root.id).find(({ type }) => type === "work")!, "deckhand", AT)!;
  const items = completionDeclarationOf({ db }, repair).items;
  const complete = (log: object) => completeTask(db, repair, { ...WORK_COMPLETION, ...log }, "deckhand", AT, "worker", items);
  return { db, root, decided, completed, ids, items, complete };
}

it("work の修理の答える項目に、渡された異議が1件ずつ並び、複数の頼みには1つずつ答えるよう求める。答えの無い異議があれば、該当なしと言っても、完了を拒む", async () => {
  const { decided, completed, ids: [onDecision, onCompletion], items, complete } = await repairOf(["use mean water, and say which datum", "sound three times"]);

  expect(items.slice(-2)).toEqual([
    {
      item: `objection_${onDecision}`,
      objection: onDecision,
      question: `What did you do about this objection to entry ${decided} (Decision: use low water)? If it asks for more than one thing, answer each of them separately. The objection: use mean water, and say which datum`,
    },
    {
      item: `objection_${onCompletion}`,
      objection: onCompletion,
      question: `What did you do about this objection to entry ${completed} (Completion: charted from low water)? If it asks for more than one thing, answer each of them separately. The objection: sound three times`,
    },
  ]);
  expect(() => complete({ nothing_to_report: [...WORK_COMPLETION.nothing_to_report, `objection_${onCompletion}`] })).toThrow(
    [
      `- nothing_to_report: objection_${onCompletion} is an objection; answer it with a record`,
      "- these objections have no answer; name each in the answers of a record:",
      `  - ${items.at(-2)!.item}: ${items.at(-2)!.question}`,
    ].join("\n"),
  );
});

it("会話は、異議の1件ずつに答えた記録の全部を持つ。答えが amends で元の決定を改めれば、その決定は改められたと読める。改めなかった答えも残る", async () => {
  const { db, root, decided, completed, ids: [onDecision, onCompletion], complete } = await repairOf(["use mean water, and say which datum", "sound three times"]);
  complete({
    facts: [{ fact: "three soundings agree", answers: [`objection_${onCompletion}`] }],
    decisions: [
      { decision: "use mean water", why: "the harbour does", amends: decided, answers: [`objection_${onDecision}`] },
      { decision: "name the datum on the chart only", why: "the log has no reader", answers: [`objection_${onDecision}`, `objection_${onCompletion}`] },
    ],
  });

  const { entries } = readConversation({ db }, root.id)!;
  const idOf = (text: string) => entries.find((entry) => ("decision" in entry && entry.decision === text) || ("fact" in entry && entry.fact === text))!.id;
  const [changed, kept, sounded] = [idOf("use mean water"), idOf("name the datum on the chart only"), idOf("three soundings agree")];
  expect(conversationEntry(db, decided).objections).toEqual([{ id: onDecision, comment: "use mean water, and say which datum", status: "handed_to_repair", answers: [changed, kept] }]);
  expect(conversationEntry(db, completed).objections).toMatchObject([{ id: onCompletion, answers: [sounded, kept] }]);
  expect([...amendments(entries)]).toEqual([[decided, [changed]]]);
});
