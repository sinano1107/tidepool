import { afterEach, describe, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { BoardCallUsageError, listBoardCalls } from "../src/board-call-usage.js";
import { CliAuthError } from "../src/cli-auth.js";
import { createConversationTexts } from "../src/conversation-texts.js";
import { openDb } from "../src/db.js";
import { appendEvent, type TaskScopedPayload } from "../src/events.js";
import { registerQuarantine } from "../src/quarantine.js";
import { interviewRootIdOf } from "../src/tasks.js";
import { type ProviderUsageWindow, reportProviderUsage } from "../src/throttle.js";
import { FakeClock, FakeConversationTextClient, BOARD_CALL_USAGE as USAGE } from "./fakes.js";
import { api, bootTidepool, HOUR, interviewExaminee, managementMcpClient, markPickedUp, QUIET_EXIT, questions, queueWork, readFollowingNext, registerWork, type Tidepool, WORKER_SPAWNED } from "./harness.js";

// worker の記録を、人間が読む会話の文にする(ADR 0552 決定4・5)。盤面に偽の client を差し、session を終わらせて会話を読む。指示文と id の検査は
// tests/claude-conversation-text-client.test.ts、画面は e2e/conversation-texts.spec.ts。

const boards: Tidepool[] = [];
afterEach(async () => {
  await Promise.all(boards.splice(0).map((t) => t.stop()));
  vi.restoreAllMocks();
});
async function boot(client = new FakeConversationTextClient(), dir?: string) {
  const t = await bootTidepool({ conversationTextClient: client, dir });
  boards.push(t);
  return { t, client };
}

const says = (t: Tidepool, taskId: string, payload: TaskScopedPayload, actorId = "deckhand") =>
  appendEvent(t.db, { taskId, actorId, origin: actorId === HUMAN_ACTOR_ID ? "webui" : actorId === BOARD_ACTOR_ID ? "board" : "worker", at: t.clock.now(), payload });
const decides = (t: Tidepool, taskId: string, decision: string) => says(t, taskId, { kind: "decision_logged", decision: { decision, why: "because" } });
/** session を1つ走らせ始める。 */
function starts(t: Tidepool, taskId: string): number {
  markPickedUp(t.db, taskId, t.clock.now());
  return appendEvent(t.db, { taskId, actorId: "deckhand", origin: "board", at: t.clock.now(), payload: WORKER_SPAWNED });
}
const exits = (t: Tidepool, taskId: string, spawned: number) =>
  appendEvent(t.db, { taskId, actorId: "deckhand", origin: "board", at: t.clock.now(), payload: { kind: "worker_exited", ...QUIET_EXIT, model_swaps: [], refusals: [], usage: null, output_closed: true, worker_spawned_event_id: spawned } });
/** 決定を1つ残して終わった session。盤面はその終わりに居合わせていない(前の盤面で終わった、起動時の復旧が閉じた)。 */
function endedUnseen(t: Tidepool, taskId: string, decision: string): number {
  const spawned = starts(t, taskId);
  const id = decides(t, taskId, decision);
  exits(t, taskId, spawned);
  return id;
}
/** 決定を1つ残した session が、盤面の目の前で終わる。 */
function ends(t: Tidepool, taskId: string, decision: string): number {
  const id = endedUnseen(t, taskId, decision);
  t.worker.onWorkerExited!(taskId, QUIET_EXIT);
  return id;
}
const read = async (t: Tidepool, taskId: string) => (await api(t.baseUrl, "GET", `/api/conversations/${taskId}`)).json;
const textsOf = async (t: Tidepool, taskId: string) => (await read(t, taskId)).texts;
/** 人間が会話の画面を開く。 */
const open = async (t: Tidepool, taskId: string) => expect((await api(t.baseUrl, "POST", `/api/conversations/${taskId}/texts`)).status).toBe(200);
const choose = async (t: Tidepool, setting: object | null) => expect((await api(t.baseUrl, "POST", "/api/settings/conversation-text", { setting })).status).toBe(200);
const said = (decision: string) => ({ decision: `[said] ${decision}`, why: "[said] because" });
const made = (t: Tidepool, taskId: string, id: number, decision: string) => vi.waitFor(async () => expect((await textsOf(t, taskId))[id]).toEqual(said(decision)));
/** 渡した記録のうち、決定の文だけ。 */
const decisionsSent = (client: FakeConversationTextClient) => client.calls.map(({ items }) => items.filter(({ kind }) => kind === "decision").map(({ text }) => text));

it("session が終わると、畳む分とメモも含めた文が、読まれる順に1回の呼び出しで作られ、記録の欄ごとに会話に出る", async () => {
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const spawned = starts(t, root);
  const note = says(t, root, { kind: "note_written", body: "which datum?" });
  const folded = says(t, root, { kind: "fact_recorded", fact: "a buoy is gone" });
  const basis = says(t, root, { kind: "fact_recorded", fact: "the pilots use low water" });
  const decision = says(t, root, {
    kind: "decision_logged",
    decision: { decision: "use low water", why: "the pilots do", rejected: [{ option: "mean sea level", why: "nobody reads it" }], caution: "the old charts differ", based_on: [basis], notes: [note] },
  });
  const left = says(t, root, { kind: "finding_recorded", finding: "the key is faded", handling: "left", reason: "still legible" });
  const repair = says(t, root, { kind: "finding_recorded", finding: "one depth is wrong", handling: "repair", repair_instruction: "sound it again" });
  const tracked = says(t, root, { kind: "finding_recorded", finding: "no legend", handling: "tracked", where: "the legend's issue" });
  const memory = says(t, root, { kind: "memory_written", line: "wrote knowledge", created: [40], invalidated: [] });
  const breach = says(t, root, { kind: "premise_breached", line: "there is one channel", based_on_decision: decision });
  const line = says(t, root, { kind: "decision_logged", line: "carry on with the split" });
  const completion = says(t, root, {
    kind: "completion_reported",
    completion: { conclusion: "charted", checked: [{ check: "sounded twice", confidence: "high" }], not_done: ["the north arm"] },
  });
  expect(client.calls).toEqual([]);
  exits(t, root, spawned);
  t.worker.onWorkerExited!(root, QUIET_EXIT);

  await vi.waitFor(async () => expect(await textsOf(t, root)).toEqual({
    [basis]: { fact: "[said] the pilots use low water" },
    [decision]: { decision: "[said] use low water", why: "[said] the pilots do", "rejected.0.option": "[said] mean sea level", "rejected.0.why": "[said] nobody reads it", caution: "[said] the old charts differ" },
    [repair]: { finding: "[said] one depth is wrong", repair_instruction: "[said] sound it again" },
    [tracked]: { finding: "[said] no legend", where: "[said] the legend's issue" },
    [left]: { finding: "[said] the key is faded", reason: "[said] still legible" },
    [memory]: { line: "[said] wrote knowledge" },
    [breach]: { line: "[said] there is one channel" },
    [line]: { line: "[said] carry on with the split" },
    [completion]: { conclusion: "[said] charted", "checked.0": "[said] sounded twice", "not_done.0": "[said] the north arm" },
    [folded]: { fact: "[said] a buoy is gone" },
    [note]: { note: "[said] which datum?" },
  }));
  expect(client.calls).toEqual([{
    language: "Japanese", setting: { provider: "anthropic", model: "sonnet", effort: "low" }, conversationSoFar: [],
    items: [
      ["fact", "the pilots use low water"], ["decision", "use low water"], ["why", "the pilots do"], ["option", "mean sea level"], ["option_why", "nobody reads it"], ["caution", "the old charts differ"],
      ["finding", "one depth is wrong"], ["repair_instruction", "sound it again"], ["finding", "no legend"], ["where", "the legend's issue"], ["finding", "the key is faded"], ["handled", "still legible"],
      ["memory_write", "wrote knowledge"], ["broken_premise", "there is one channel"], ["line", "carry on with the split"],
      ["conclusion", "charted"], ["checked", "sounded twice"], ["not_done", "the north arm"], ["fact", "a buoy is gone"], ["note", "which datum?"],
    ].map(([kind, text]) => ({ kind, text })),
  }]);
});

it.each([
  ["返らなくても", (client: FakeConversationTextClient) => { client.pending = new Promise(() => {}); }],
  ["失敗しても", (client: FakeConversationTextClient) => { client.failure = new Error("the CLI timed out"); }],
])("文を作る呼び出しが%s、session の終わりの処理は進み、次の task が走る。会話には元の記録が出る", async (_, script) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const client = new FakeConversationTextClient();
  script(client);
  const { t } = await boot(client);
  const first = await registerWork(t, "chart the shoals");
  const next = await registerWork(t, "paint the hull");
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([first.id]));
  const spawned = appendEvent(t.db, { taskId: first.id, actorId: "deckhand", origin: "board", at: t.clock.now(), payload: WORKER_SPAWNED });
  const id = decides(t, first.id, "use low water");
  exits(t, first.id, spawned);

  t.worker.exitWith(first.id, QUIET_EXIT);

  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([first.id, next.id]));
  expect(client.calls).toHaveLength(1);
  expect(await read(t, first.id)).toMatchObject({ texts: {}, missing_texts: true, entries: [{ id, decision: "use low water" }, { kind: "session_ended" }, { kind: "question" }] });
  if (client.failure) await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.stringContaining("were not made"), client.failure));
});

it("文脈に渡るのは、会話の並びで直前の2つの session の文だけで、文の無い session を古いもので埋めない", async () => {
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  for (const decision of ["one", "two", "three"]) await made(t, root, ends(t, root, decision), decision);
  vi.spyOn(console, "error").mockImplementation(() => {});
  client.failure = new Error("the CLI timed out");
  ends(t, root, "four");
  await vi.waitFor(() => expect(client.calls).toHaveLength(4));
  client.failure = null;
  await made(t, root, ends(t, root, "five"), "five");

  const texts = (decision: string) => Object.values(said(decision));
  expect(client.calls.map(({ conversationSoFar }) => conversationSoFar)).toEqual([[], texts("one"), [...texts("one"), ...texts("two")], [...texts("two"), ...texts("three")], texts("three")]);
});

it("指摘への答えの文を作る時は、答える元の指摘が、直前の2つの session に居なくても文脈に入る。作った文があればその文で、無ければ原文で、作る文には入らない(ADR 0557 決定5)", async () => {
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const finds = (finding: string) => says(t, root, { kind: "finding_recorded", finding, handling: "repair", repair_instruction: "sound it" });
  const answers = (answered: number, reason: string) => says(t, root, { kind: "finding_answered", answered, handling: "fixed", reason });
  // この session の文は作れていない
  const unseen = starts(t, root);
  const key = finds("the key is faded");
  exits(t, root, unseen);
  const first = starts(t, root);
  const [depth, buoy] = [finds("one depth is wrong"), finds("a buoy is gone")];
  exits(t, root, first);
  t.worker.onWorkerExited!(root, QUIET_EXIT);
  await vi.waitFor(async () => expect(await textsOf(t, root)).toHaveProperty(String(buoy)));
  for (const decision of ["two", "three"]) await made(t, root, ends(t, root, decision), decision);

  const fourth = starts(t, root);
  const answer = answers(depth, "sounded it again");
  answers(buoy, "drew it");
  answers(key, "redrew it");
  exits(t, root, fourth);
  t.worker.onWorkerExited!(root, QUIET_EXIT);
  await vi.waitFor(async () => expect((await textsOf(t, root))[answer]).toEqual({ reason: "[said] sounded it again" }));

  const { items, conversationSoFar } = client.calls.at(-1)!;
  expect(conversationSoFar).toEqual(["[said] one depth is wrong", "[said] a buoy is gone", "the key is faded", ...Object.values(said("two")), ...Object.values(said("three"))]);
  expect(items).toEqual(["sounded it again", "drew it", "redrew it"].map((text) => ({ kind: "handled", text })));
});

it("作れなかった分は、会話を開いた時に、並びの順に作る。1つが失敗してもほかは作り、読むだけでは撃たない。重なって開いても同じ session は1回だけ撃つ", async () => {
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const ids = ["one", "two", "three"].map((decision) => endedUnseen(t, root, decision));
  expect(await read(t, root)).toMatchObject({ texts: {}, missing_texts: true });
  expect(client.calls).toEqual([]);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { write } = FakeConversationTextClient.prototype;
  vi.spyOn(client, "write").mockImplementation(async function (this: FakeConversationTextClient, ...args) {
    const answer = await write.apply(client, args);
    if (args[0].items[0]!.text === "two") throw new Error("ids do not match");
    return answer;
  });

  let answer = () => {};
  client.pending = new Promise((resolve) => { answer = resolve; });
  const tabs = [open(t, root), open(t, root)];
  await vi.waitFor(() => expect(client.calls).toHaveLength(1));
  // 2つ目の画面の要求も届いている
  await read(t, root);
  answer();
  await Promise.all(tabs);

  expect(decisionsSent(client)).toEqual([["one"], ["two"], ["three"]]);
  expect(client.calls[2]!.conversationSoFar).toEqual(Object.values(said("one")));
  expect(await read(t, root)).toMatchObject({ texts: { [ids[0]!]: said("one"), [ids[2]!]: said("three") }, missing_texts: true });

  vi.mocked(client.write).mockRestore();
  await open(t, root);
  expect(decisionsSent(client).slice(3)).toEqual([["two"]]);
  expect(await read(t, root)).toMatchObject({ texts: { [ids[1]!]: said("two") }, missing_texts: false });
  expect((await api(t.baseUrl, "POST", "/api/conversations/no-such-task/texts")).status).toBe(404);
});

it("session の終わりに並んだ呼び出しを待つ間に会話を開いても、同じ session は1回だけ撃つ", async () => {
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  let answer = () => {};
  client.pending = new Promise((resolve) => { answer = resolve; });
  const id = ends(t, root, "use low water");
  await vi.waitFor(() => expect(client.calls).toHaveLength(1));

  const opened = open(t, root);
  answer();
  await opened;

  expect(client.calls).toHaveLength(1);
  expect((await textsOf(t, root))[id]).toEqual(said("use low water"));
});

it("走っている session の記録は、会話を開いても文にしない", async () => {
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  starts(t, root);
  says(t, root, { kind: "memory_written", line: "wrote knowledge", created: [40], invalidated: [] });

  await open(t, root);

  expect(client.calls).toEqual([]);
  expect(await read(t, root)).toMatchObject({ texts: {}, missing_texts: false });
});

it("表示言語が英語でも作る。一度作った文は、表示言語や設定を変えて開き直しても変わらない", async () => {
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const first = ends(t, root, "use low water");
  await made(t, root, first, "use low water");
  client.say = (text) => `[chat] ${text}`;
  await api(t.baseUrl, "POST", "/api/settings/display-language", { language: "English" });
  await choose(t, { provider: "anthropic", model: "opus", effort: "medium" });

  const second = ends(t, root, "use red");

  await vi.waitFor(async () => expect((await textsOf(t, root))[second]).toEqual({ decision: "[chat] use red", why: "[chat] because" }));
  await open(t, root);
  expect((await textsOf(t, root))[first]).toEqual(said("use low water"));
  expect(client.calls.map(({ language, setting }) => [language, setting.model, setting.effort])).toEqual([["Japanese", "sonnet", "low"], ["English", "opus", "medium"]]);
  await choose(t, null);
  expect((await textsOf(t, root))[first]).toEqual(said("use low water"));
});

it("人間が書いた文・盤面の文・質問は渡さない。Interview の受験者の session では作らない", async () => {
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const spawned = starts(t, root);
  const own = decides(t, root, "use low water");
  says(t, root, { kind: "decision_logged", line: "the board's notice" }, BOARD_ACTOR_ID);
  // 盤面が worker の名義で書く行もある
  appendEvent(t.db, { taskId: root, actorId: "deckhand", origin: "board", at: t.clock.now(), payload: { kind: "decision_logged", line: "the board's line" } });
  says(t, root, { kind: "decision_logged", line: "a human's reason" }, HUMAN_ACTOR_ID);
  says(t, root, { kind: "fact_recorded", fact: "a human's fact" }, HUMAN_ACTOR_ID);
  // 報告の無い完了の行は、盤面の定型文
  says(t, root, { kind: "completion_reported", completion_report: null });
  exits(t, root, spawned);
  await open(t, root);
  expect(client.calls.map(({ items }) => items.map(({ text }) => text))).toEqual([["use low water", "because"]]);
  expect(Object.keys(await textsOf(t, root))).toEqual([String(own)]);

  const examinee = interviewExaminee(t.db, t.clock.now());
  ends(t, examinee.id, "write it by hand");
  await open(t, interviewRootIdOf(t.db, examinee)!);
  expect(client.calls).toHaveLength(1);
});

it("task の checkout の在り処は、渡す文にも、返った文にも出ない(ADR 0485 決定3)", async () => {
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  says(t, root, { kind: "task_checkout_opened", path: "/srv/checkouts/root" }, BOARD_ACTOR_ID);
  client.say = (text) => text.replace("<task checkout>", "/srv/checkouts/root");

  const id = ends(t, root, "read /srv/checkouts/root/chart.txt");

  await vi.waitFor(async () => expect((await textsOf(t, root))[id]?.decision).toBe("read <task checkout>/chart.txt"));
  expect(client.calls[0]!.items[0]!.text).toBe("read <task checkout>/chart.txt");
});

it("「作らない」の間に終わった session の文は、その間も、設定を戻して盤面を起こし直しても作らない。戻した後に終わった session では作る", async () => {
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const before = endedUnseen(t, root, "one");
  await choose(t, null);
  ends(t, root, "two");
  await open(t, root);
  expect(client.calls).toEqual([]);
  expect((await read(t, root)).missing_texts).toBe(false);
  await choose(t, { provider: "anthropic", model: "sonnet", effort: "low" });
  await t.stopServer();

  const { t: again } = await boot(client, t.dir);
  await open(again, root);
  const after = ends(again, root, "three");

  await made(again, root, after, "three");
  expect(decisionsSent(client)).toEqual([["one"], ["three"]]);
  expect(Object.keys(await textsOf(again, root)).map(Number)).toEqual([before, after]);
});

it("設定の種は anthropic の sonnet / low で、anthropic だけを受け、変更は event に残る", async () => {
  const { t } = await boot();
  const setting = async () => (await api(t.baseUrl, "GET", "/api/settings/conversation-text")).json;
  const seed = { provider: "anthropic", model: "sonnet", effort: "low" };
  expect(await setting()).toEqual({ setting: seed });
  for (const refused of [{ ...seed, provider: "openai", model: "gpt-6-luna" }, { ...seed, effort: "huge" }, { ...seed, model: " " }, undefined]) {
    expect((await api(t.baseUrl, "POST", "/api/settings/conversation-text", { setting: refused })).status).toBe(400);
  }
  expect(await setting()).toEqual({ setting: seed });
  expect((await api(t.baseUrl, "POST", "/api/settings/conversation-text", { setting: null })).json).toEqual({ setting: null });
  expect(await setting()).toEqual({ setting: null });
});

// 使用量の行は人間面の API に出ないので、domain の関数で見る
it("呼び出しの使用量は、使わなかった答えの分も、会話の文の用途の1行になる(ADR 0299 決定3)", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const setup = { db, clock } as Tidepool;
  const { id: root } = queueWork(setup, "chart the shoals");
  endedUnseen(setup, root, "use low water");
  const client = new FakeConversationTextClient();
  const texts = createConversationTexts({ db, clock, client });
  const setting = { provider: "anthropic", model: "sonnet", effort: "low" } as const;
  const row = { use: "conversation_text", ...setting, fragments: null, usage: USAGE };

  client.failure = new BoardCallUsageError("ids do not match", setting, USAGE);
  await texts.opened(root);
  expect(listBoardCalls(db)).toMatchObject([row]);
  client.failure = null;
  await texts.opened(root);
  expect(listBoardCalls(db)).toMatchObject([row, row]);
});

describe("使用量と認証の門(ADR 0554)", () => {
  const record = (t: Tidepool, status: "observed" | "unobservable", usedPercent?: number, model: string | null = null) => {
    const window: ProviderUsageWindow = { window: "session", model, usedPercent: usedPercent ?? 0, durationMs: 5 * HOUR, resetsAt: new Date(t.clock.now().getTime() + 2 * HOUR) };
    reportProviderUsage(t.db, { provider: "anthropic", status, plan: null, cliVersion: null, observedAt: t.clock.now(), windows: usedPercent === undefined ? [] : [window] });
  };
  it("盤面が始めて順番を待っている session を人間が開けば、ペース線を越えていても作る", async () => {
    const { t, client } = await boot();
    const [running, queued] = [queueWork(t, "chart the shoals").id, queueWork(t, "paint the hull").id];
    let answer = () => {};
    client.pending = new Promise((resolve) => { answer = resolve; });
    ends(t, running, "use low water");
    await vi.waitFor(() => expect(client.calls).toHaveLength(1));
    const id = ends(t, queued, "use red");
    record(t, "observed", 99);

    const opened = open(t, queued);
    // 開いた要求が届いてから、前の呼び出しを終わらせる
    await read(t, queued);
    answer();
    await opened;

    expect((await textsOf(t, queued))[id]).toEqual(said("use red"));
  });

  it.each<[string, (t: Tidepool) => void, { atEnd: boolean; onOpening: boolean }]>([
    ["ペース線を越えた窓", (t) => record(t, "observed", 99), { atEnd: false, onOpening: true }],
    ["読めない使用量", (t) => record(t, "unobservable"), { atEnd: false, onOpening: true }],
    ["選んだ model の 100% の窓", (t) => record(t, "observed", 100, "sonnet"), { atEnd: false, onOpening: false }],
    ["ほかの model の 100% の窓", (t) => record(t, "observed", 100, "fable"), { atEnd: true, onOpening: true }],
    ["認証の Quarantine", (t) => registerQuarantine(t.db, "providerAuth", "anthropic", "the login expired", t.clock.now()), { atEnd: false, onOpening: false }],
  ])("%sで、session の終わりに盤面が作るかと、人間が開いた時に作るか", async (_, close, { atEnd, onOpening }) => {
    const { t, client } = await boot();
    const { id: root } = queueWork(t, "chart the shoals");
    close(t);

    ends(t, root, "one");
    // 後始末の step は次の tick までに走る
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.calls).toHaveLength(atEnd ? 1 : 0);

    endedUnseen(t, root, "two");
    await open(t, root);
    expect(decisionsSent(client)).toEqual(onOpening ? [["one"], ["two"]] : []);
  });
});

it("認証で失敗すれば、認証の question が1枚立ち、開いている間は次を撃たない", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { t, client } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  endedUnseen(t, root, "one");
  client.failure = new CliAuthError("API returned 401");

  await open(t, root);
  await open(t, root);

  expect((await questions(t)).map(({ title }) => title)).toEqual(["anthropic authentication is unavailable — pickup of anthropic-speaking agents is stopped"]);
  expect(client.calls).toHaveLength(1);
});

it("管理 MCP は作った文を返さず、英語の記録だけを返す(ADR 0552 決定11)", async () => {
  const { t } = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const id = ends(t, root, "use low water");
  await made(t, root, id, "use low water");
  const client = await managementMcpClient(t.baseUrl);
  try {
    const { payload } = (await readFollowingNext(client, "read_decision_log", { root_task_id: root }))[0]!;
    const { texts: _, missing_texts: __, ...record } = await read(t, root);
    expect(payload).toEqual(record);
  } finally {
    await client.close();
  }
});
