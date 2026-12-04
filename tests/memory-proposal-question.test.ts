import { afterEach, expect, it } from "vitest";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { appendEvent } from "../src/events.js";
import { approveMemoryProposal, createBehaviorCandidate, movedPins } from "../src/memory.js";
import { getTask } from "../src/tasks.js";
import { fixtureMemoryWrites } from "./declared.js";
import {
  api,
  type BootOptions,
  bootTidepool,
  bundledObjection,
  completeMemoryReviewViaMcp,
  HOUR,
  makeWorkspace,
  managementMcpClient,
  mcpClient,
  memoryEntries,
  registryOf,
  startFirstMetaReviewViaWebui,
  type Tidepool,
} from "./harness.js";
import { makeRegistryAgentCheck } from "./registry-fixture.js";

/** 提案 question の扉(issue #620・#621 / ADR 0120 決定3・4): meta-review の提案 verb、付帯子としての question、回答での適用、
 *  pin の陳腐化。承認の transaction と再生はドメイン層(tests/memory.test.ts)が言う。 */
let t: Tidepool;
afterEach(() => t?.stop());

function candidate(tp: Tidepool, title: string, scope: string | null = null, source: { commit: string } | { event_id: number } = { commit: "0a46a46" }): number {
  return createBehaviorCandidate(
    tp.db,
    fixtureMemoryWrites(tp.declarations),
    {
      scope,
      path: "habits/commits",
      title,
      text: `${title}, always.`,
      addressee: "deckhand",
      source,
      author: { activity: "rca", name: "auditor" },
    },
    "worker",
    tp.clock.now(),
  ).entry_id;
}

/** candidate を材料に poll させ、slot に入った memory meta-review の接続を返す。 */
async function boardWithMetaReview(titles = ["Keep migrations in their own commit"], options: BootOptions = {}) {
  t = await bootTidepool(options);
  const ids = titles.map((title) => candidate(t, title));
  await startFirstMetaReviewViaWebui(t, "memory");
  await t.clock.advance(HOUR);
  const review = ((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).find((task) => task.meta_review_subject === "memory");
  const client = await mcpClient(t.mcpBaseUrl, review.id);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result: any = await client.callTool({ name, arguments: args });
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  };
  const propose = async (candidate_id: number) =>
    (await call("propose_memory_change", { op: "approve", candidate_id, rationale: "Three RCAs asked for the same split." })).question_id as string;
  const approvedBehaviors = async () => (await call("list_memory_entries", { kind: "behavior", state: "approved" })).entries.map((e: any) => e.id);
  return { review, ids, client, call, propose, approvedBehaviors };
}

const task = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json;
const events = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json as any[];
const answer = (id: string, option: string, extra: { amendment?: Record<string, unknown>; comment?: string } = {}) =>
  api(t.baseUrl, "POST", `/api/tasks/${id}/answer`, { answers: [option], ...extra });
const because = { comment: "Too broad for every task." };
const entry = async (id: number) => (await memoryEntries(t)).find((e) => e.id === id);

it("approve の提案は meta-review の子に1 item の question を立て、pin を question_proposal に焼き、detail に新本文・宛先・path・scope を載せる", async () => {
  const { review, ids, client, propose } = await boardWithMetaReview();
  try {
    const questionId = await propose(ids[0]!);

    const question = await task(questionId);
    expect(question).toMatchObject({
      type: "question",
      status: "todo",
      parent_id: review.id,
      purpose: "Three RCAs asked for the same split.",
      question_proposal: { kind: "memory", op: "approve", candidate_id: ids[0], replaces: [] },
    });
    expect(question.question_items).toHaveLength(1);
    const { detail } = question.question_items[0];
    for (const shown of ["Keep migrations in their own commit, always.", "deckhand", "habits/commits", "whole board"]) {
      expect(detail).toContain(shown);
    }
  } finally {
    await client.close();
  }
});

it("提案 question が open でも meta-review は完了できる", async () => {
  const { review, ids, client, propose } = await boardWithMetaReview();
  try {
    const questionId = await propose(ids[0]!);

    expect((await completeMemoryReviewViaMcp(t, review.id)).isError).not.toBe(true);
    expect(await task(review.id)).toMatchObject({ status: "done" });
    expect(await task(questionId)).toMatchObject({ status: "todo" });
  } finally {
    await client.close();
  }
});

it("approve の回答で candidate が approved になって Behavior の pull に届き、選択肢外の回答は拒否される", async () => {
  const { ids, client, propose, approvedBehaviors } = await boardWithMetaReview();
  try {
    const questionId = await propose(ids[0]!);

    expect((await answer(questionId, "approve it")).status).toBe(409);
    expect(await entry(ids[0]!)).toMatchObject({ state: "candidate" });

    expect((await answer(questionId, "approve")).status).toBe(200);
    expect(await entry(ids[0]!)).toMatchObject({ state: "approved", invalidation_reason: null });
    expect(await approvedBehaviors()).toEqual([ids[0]]);
  } finally {
    await client.close();
  }
});

it("propose_memory_change の拒否は tool error として返る(何を断るかは domain 層 —— tests/memory-meta-review-writes.test.ts が言う)", async () => {
  const { ids, client, call, propose } = await boardWithMetaReview();
  try {
    await propose(ids[0]!);

    expect(await call("propose_memory_change", { op: "approve", candidate_id: ids[0], rationale: "again" })).toMatchObject({
      error: expect.any(String),
    });
  } finally {
    await client.close();
  }
});

it("pin が古い提案への回答は approve も reject も拒否され何も残らない", async () => {
  const { ids, client, propose } = await boardWithMetaReview();
  try {
    const questionId = await propose(ids[0]!);
    approveMemoryProposal(t.db, t.declarations, (await task(questionId)).question_proposal, "elsewhere", "webui", t.clock.now());
    const approved = await entry(ids[0]!);

    for (const option of ["approve", "reject"]) expect((await answer(questionId, option, because)).status).toBe(409);

    expect(await task(questionId)).toMatchObject({ status: "todo", question_answer: null });
    expect((await events(questionId)).map((e) => e.kind)).toEqual(["task_registered"]);
    expect(await entry(ids[0]!)).toEqual(approved);
  } finally {
    await client.close();
  }
});

it("reject の回答は reject の export に届き(candidate が rejected)、答えた question 自身は陳腐化で決着せず、無効化は次の meta-review の材料にならない", async () => {
  const { review, ids, client, propose } = await boardWithMetaReview();
  try {
    const questionId = await propose(ids[0]!);

    expect((await answer(questionId, "reject", because)).status).toBe(200);

    expect(await entry(ids[0]!)).toMatchObject({ invalidation_reason: "rejected" });
    expect((await events(questionId)).map((e) => e.kind)).toEqual(["task_registered", "question_answered"]);
    // 無効化は回答の印を持ち、周期が過ぎても次の memory meta-review を登録しない(ADR 0151)
    expect((await completeMemoryReviewViaMcp(t, review.id)).isError).not.toBe(true);
    expect((await api(t.baseUrl, "POST", "/api/settings/meta-review", { period_days: 1 })).status).toBe(200);
    await t.clock.advance(2 * 24 * HOUR); // 周期(1日)を越える
    expect(((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).filter((task) => task.meta_review_subject === "memory")).toEqual([]);
  } finally {
    await client.close();
  }
});

it("defer の回答は comment が無ければ 409 で question を開いたまま残し、comment つきなら店に触れずに question を閉じて list_memory_proposals に並ぶ —— 次の memory meta-review の材料にはならず、門が開いたので材料が出れば登録される(ADR 0165)", async () => {
  const { review, ids, client, call, propose } = await boardWithMetaReview();
  try {
    const questionId = await propose(ids[0]!);
    const before = await memoryEntries(t);

    expect((await answer(questionId, "defer")).status).toBe(409);
    expect(await task(questionId)).toMatchObject({ status: "todo", question_answer: null });

    const undecided = "Not sure the split holds for data-only migrations.";
    expect((await answer(questionId, "defer", { comment: undecided })).status).toBe(200);

    expect(await task(questionId)).toMatchObject({ status: "done", question_answer: ["defer"], question_answer_comment: undecided });
    expect((await events(questionId)).map((e) => [e.kind, e.payload.answers?.[0]?.answer, e.payload.comment])).toEqual([
      ["task_registered", undefined, undefined],
      ["question_answered", "defer", undecided],
    ]);
    expect(await memoryEntries(t)).toEqual(before);
    expect((await call("list_memory_proposals", {})).proposals).toMatchObject([{ question_id: questionId, answer: "defer", comment: undecided }]);

    expect((await completeMemoryReviewViaMcp(t, review.id)).isError).not.toBe(true);
    expect((await api(t.baseUrl, "POST", "/api/settings/meta-review", { period_days: 1 })).status).toBe(200);
    await t.clock.advance(2 * 24 * HOUR); // 周期(1日)を越えるが、defer は材料でない(ADR 0151)
    const memoryReviews = async () => ((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).filter((task) => task.meta_review_subject === "memory");
    expect(await memoryReviews()).toEqual([]);
    candidate(t, "Keep data migrations separate");
    await t.clock.advance(HOUR);
    expect(await memoryReviews()).toMatchObject([{ status: "in_progress" }]);
  } finally {
    await client.close();
  }
});

it("pin の entry が人間・meta-review・superseded のどの経路で無効化されても、open な提案 question は観測で決着し memory_proposal_stale が残る", async () => {
  const { ids, client, call, propose } = await boardWithMetaReview(["first rule", "second rule", "successor rule", "superseded rule"]);
  const [byHuman, byMetaReview, successor, superseded] = ids as [number, number, number, number];
  try {
    const questions = [await propose(byHuman), await propose(byMetaReview), await propose(superseded)];
    expect((await answer(await propose(successor), "approve")).status).toBe(200);

    const byHumanObserved = (await api(t.baseUrl, "POST", `/api/settings/memory/entries/${byHuman}/invalidate`, { reason: "requirement_change" })).json.event_id;
    await call("invalidate_memory", { entry_id: byMetaReview, reason: "capability" });
    const supersededObserved = (await call("fold_memory", { successor_id: successor, replaces: [superseded] })).event_ids[0];
    // meta-review の invalidate_memory の tool 結果の event_id は書き込みの記録で、店の無効化の event id はサーバ境界に読み口が無い ——
    // その一致はドメイン層(tests/memory-meta-review-reads.test.ts の陳腐化の行)が言う
    const observed = [byHumanObserved, expect.any(Number), supersededObserved];

    for (const [i, entryId] of [byHuman, byMetaReview, superseded].entries()) {
      expect(await task(questions[i]!)).toMatchObject({ status: "done", question_answer: null, settled_by_observation: "memory_proposal_stale" });
      expect((await events(questions[i]!)).map((e) => [e.kind, e.actor_id, e.payload])).toEqual([
        ["task_registered", expect.any(String), expect.anything()],
        ["memory_proposal_stale", "tidepool", { kind: "memory_proposal_stale", question_id: questions[i], entry_id: entryId, observed_event_id: observed[i] }],
      ]);
    }
  } finally {
    await client.close();
  }
});

it("盤面の一覧と task 詳細の提案 question 行は移動の注釈 moved を持つ(ADR 0162 決定6)", async () => {
  const { ids, client, propose } = await boardWithMetaReview();
  try {
    const questionId = await propose(ids[0]!);
    await api(t.baseUrl, "POST", `/api/settings/memory/entries/${ids[0]}/move`, { workspace: null, path: "habits/moved" });

    const moved = movedPins(t.db, getTask(t.db, questionId)!.question_proposal);
    expect(moved).toHaveLength(1);
    expect(((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).find((task) => task.id === questionId).moved).toEqual(moved);
    expect((await task(questionId)).moved).toEqual(moved);
  } finally {
    await client.close();
  }
});

/** 統合・無効化の提案(issue #621)。approved の Behavior は approve の提案と回答で作る。 */
async function approvedBehavior(board: Awaited<ReturnType<typeof boardWithMetaReview>>, title: string, scope: string | null = null) {
  const id = candidate(t, title, scope);
  expect((await answer(await board.propose(id), "approve")).status).toBe(200);
  return id;
}

async function consolidate(board: Awaited<ReturnType<typeof boardWithMetaReview>>, replaces: number[]) {
  const decision = (await board.call("log_decision", { line: "the split rules say the same thing" })).event_id;
  return board.call("propose_memory_change", {
    op: "consolidate",
    text: { scope: null, path: "habits/commits", title: "One concern per commit", text: "Keep each commit to one concern.", addressee: null },
    replaces,
    based_on_decision: decision,
    rationale: "Two workspaces grew the same rule.",
  });
}

it("consolidate の提案は meta_review 名義の新 candidate を作り、その id と replaces の pin を焼き、detail に置換対象の id と本文 → 新本文・宛先・path・scope を載せる", async () => {
  const board = await boardWithMetaReview();
  try {
    const approved = await approvedBehavior(board, "Split migrations", "tidepool");
    const approvedVersion = (await entry(approved)).version;

    const { question_id } = await consolidate(board, [approved, board.ids[0]!]);

    const question = await task(question_id);
    const candidateId = question.question_proposal.candidate_id;
    expect(question.question_proposal).toEqual({
      kind: "memory",
      op: "consolidate",
      candidate_id: candidateId,
      replaces: [
        { id: approved, version: approvedVersion },
        { id: board.ids[0], version: null },
      ],
    });
    expect(await entry(candidateId)).toMatchObject({
      kind: "behavior",
      state: "candidate",
      scope: null,
      addressee: null,
      author: { activity: "meta_review" },
    });
    const { detail } = question.question_items[0];
    for (const shown of [`#${approved} (scope: tidepool, addressee: deckhand)`, "Split migrations, always.", `#${board.ids[0]}`, "Keep migrations in their own commit, always.", "Keep each commit to one concern.", "every agent", "habits/commits", "whole board"]) {
      expect(detail).toContain(shown);
    }
  } finally {
    await board.client.close();
  }
});

/** RCA の帰責 event を出所に共有する2つの candidate を consolidate の kind exemplar で統合する提案 question を立てる。 */
async function proposeExemplar(board: Awaited<ReturnType<typeof boardWithMetaReview>>): Promise<string> {
  const objected = (await board.call("log_decision", { line: "split the migration into two commits" })).event_id;
  // setup のみ: RCA の帰責 event(起草の出所)
  const attributed = appendEvent(t.db, {
    taskId: board.review.id,
    actorId: "tidepool",
    origin: "board",
    payload: { kind: "objection_attributed", entry_id: objected, objection_event_ids: [bundledObjection(t.db, board.review.id, objected, t.clock.now())], cause: "preference", evidence: "e", wrong_memory_entries: null, round: "after_rca" },
    at: t.clock.now(),
  });
  const replaces = [candidate(t, "Split migrations", null, { event_id: attributed }), candidate(t, "Two commits", null, { event_id: attributed })];
  const annotations = [
    { anchor: { field: "decision", quote: "two commits" }, polarity: "imitate", text: "Split schema changes from data changes." },
    { anchor: "whole", polarity: "avoid", text: "Do not mix in unrelated refactors." },
  ];
  const { question_id } = await board.call("propose_memory_change", {
    op: "consolidate",
    text: { scope: null, path: "habits/migrations", title: "Split the migration", addressee: null, kind: "exemplar", annotations },
    replaces,
    based_on_decision: (await board.call("log_decision", { line: "too particular for a rule" })).event_id,
    rationale: "Too particular for a rule.",
  });
  return question_id;
}

it("consolidate の kind exemplar は注釈つきの Exemplar candidate を作り、detail に注釈と case を載せ、list_memory_candidates は kind exemplar で それを引く(issue #954)", async () => {
  const board = await boardWithMetaReview();
  try {
    const question_id = await proposeExemplar(board);

    const question = await task(question_id);
    const candidateId = question.question_proposal.candidate_id;
    expect(await entry(candidateId)).toMatchObject({ kind: "exemplar" });
    const { detail } = question.question_items[0];
    for (const shown of [
      `new exemplar candidate #${candidateId}`,
      'imitate (decision: "two commits"): Split schema changes from data changes.',
      "avoid (whole): Do not mix in unrelated refactors.",
      "Decision: split the migration into two commits",
    ]) {
      expect(detail).toContain(shown);
    }
    expect((await board.call("list_memory_candidates", { kind: "exemplar" })).entries.map((e: any) => e.id)).toEqual([candidateId]);
  } finally {
    await board.client.close();
  }
});

it("meta-review の invalidate_memory は reason rejected で candidate を引退させる(issue #954)", async () => {
  const { ids, client, call } = await boardWithMetaReview();
  try {
    expect(await call("invalidate_memory", { entry_id: ids[0], reason: "rejected" })).toEqual({ event_id: expect.any(Number) });
    expect(await entry(ids[0]!)).toMatchObject({ invalidation_reason: "rejected" });
  } finally {
    await client.close();
  }
});

const invalidate = (board: Awaited<ReturnType<typeof boardWithMetaReview>>, target_id: number, reason = "environment") =>
  board.call("propose_memory_change", { op: "invalidate", target_id, reason, rationale: "The CI no longer squashes commits." });

it("invalidate の提案は target の pin と理由コードを焼き、detail に target の id・本文・scope・path・宛先と理由を載せる", async () => {
  const board = await boardWithMetaReview();
  try {
    const target = await approvedBehavior(board, "Split migrations", "tidepool");

    const { question_id } = await invalidate(board, target);

    const question = await task(question_id);
    expect(question).toMatchObject({
      parent_id: board.review.id,
      purpose: "The CI no longer squashes commits.",
      question_proposal: { kind: "memory", op: "invalidate", target: { id: target, version: (await entry(target)).version }, reason: "environment", replaces: [] },
    });
    const { detail } = question.question_items[0];
    for (const shown of [`#${target}`, "Split migrations, always.", "tidepool", "habits/commits", "deckhand", "environment"]) {
      expect(detail).toContain(shown);
    }
  } finally {
    await board.client.close();
  }
});

it("invalidate の提案の理由に cause の memory は取れず tool error で、question は立たない(ADR 0166 決定7)", async () => {
  const board = await boardWithMetaReview();
  try {
    const target = await approvedBehavior(board, "Split migrations", "tidepool");
    const before = (await api(t.baseUrl, "GET", "/api/tasks")).json.length;

    expect(await invalidate(board, target, "memory")).toMatchObject({ error: expect.any(String) });
    expect((await api(t.baseUrl, "GET", "/api/tasks")).json).toHaveLength(before);
  } finally {
    await board.client.close();
  }
});

it("consolidate の回答は reject で新 candidate を rejected にして approved 集合を変えず、approve で approved 集合を新 entry だけにする", async () => {
  const board = await boardWithMetaReview(["Keep migrations in their own commit", "Split schema changes"]);
  try {
    const approved = await approvedBehavior(board, "Split migrations", "tidepool");
    const rejected = (await task((await consolidate(board, [approved, board.ids[0]!])).question_id));
    expect((await answer(rejected.id, "reject", because)).status).toBe(200);
    expect(await entry(rejected.question_proposal.candidate_id)).toMatchObject({ invalidation_reason: "rejected" });
    expect(await board.approvedBehaviors()).toEqual([approved]);

    const { question_id } = await consolidate(board, [approved, board.ids[0]!, board.ids[1]!]);
    const merged = (await task(question_id)).question_proposal.candidate_id;
    expect((await answer(question_id, "approve")).status).toBe(200);
    expect(await board.approvedBehaviors()).toEqual([merged]);
  } finally {
    await board.client.close();
  }
});

it("invalidate の回答は reject で approved 集合を変えず、approve で target を approved 集合から外す", async () => {
  const board = await boardWithMetaReview();
  try {
    const target = await approvedBehavior(board, "Split migrations");
    expect((await answer((await invalidate(board, target)).question_id, "reject", because)).status).toBe(200);
    expect(await board.approvedBehaviors()).toEqual([target]);

    expect((await answer((await invalidate(board, target, "capability")).question_id, "approve")).status).toBe(200);
    expect(await board.approvedBehaviors()).toEqual([]);
  } finally {
    await board.client.close();
  }
});

it("consolidate の replaces や invalidate の target が先に無効化されると、open な提案 question は観測で決着し memory_proposal_stale が残る", async () => {
  const board = await boardWithMetaReview();
  try {
    const target = await approvedBehavior(board, "Split migrations");
    const replaced = board.ids[0]!;
    const questions = [(await consolidate(board, [replaced])).question_id, (await invalidate(board, target)).question_id];

    await board.call("invalidate_memory", { entry_id: replaced, reason: "capability" });
    // meta-review の無効化の店の event id はサーバ境界に読み口が無い(上の test と同じ)
    const observed = [expect.any(Number), (await api(t.baseUrl, "POST", `/api/settings/memory/entries/${target}/invalidate`, { reason: "requirement_change" })).json.event_id];

    for (const [i, entryId] of [replaced, target].entries()) {
      expect(await task(questions[i]!)).toMatchObject({ status: "done", question_answer: null });
      expect((await events(questions[i]!)).at(-1)).toMatchObject({
        kind: "memory_proposal_stale",
        payload: { question_id: questions[i], entry_id: entryId, observed_event_id: observed[i] },
      });
    }
  } finally {
    await board.client.close();
  }
});

it("HTTP の回答と管理MCP の answer_question は memory の修正値を受け、修正つき approve は推奨どおりに数えず修正値を回答に残す", async () => {
  const board = await boardWithMetaReview(["Keep migrations in their own commit", "Split schema changes"]);
  const management = await managementMcpClient(t.baseUrl);
  try {
    const viaHttp = await board.propose(board.ids[0]!);
    const amendment = { text: "Keep each migration in its own commit.", addressee: null };
    expect((await answer(viaHttp, "approve", { amendment })).status).toBe(200);
    expect((await events(viaHttp)).find((e) => e.kind === "question_answered").payload).toMatchObject({
      answers: [{ answer: "approve", recommendation_accepted: false }],
      amendment,
    });

    const viaMcp = (await consolidate(board, [board.ids[1]!])).question_id;
    const answered: any = await management.callTool({ name: "answer_question", arguments: { task_id: viaMcp, answers: ["approve"], amendment: { title: "One concern" } } });
    expect(answered.isError).not.toBe(true);
    expect((await events(viaMcp)).find((e) => e.kind === "question_answered").payload).toMatchObject({
      answers: [{ answer: "approve", recommendation_accepted: false }],
      amendment: { title: "One concern" },
    });
  } finally {
    await management.close();
    await board.client.close();
  }
});

it("HTTP の回答は Exemplar の candidate への注釈の修正値を受け、回答に残す(issue #950)", async () => {
  const board = await boardWithMetaReview();
  try {
    const questionId = await proposeExemplar(board);
    const annotations = [{ anchor: { field: "decision", quote: "the migration" }, polarity: "avoid", text: "Do not bundle the migration." }];

    expect((await answer(questionId, "approve", { amendment: { annotations } })).status).toBe(200);
    expect((await events(questionId)).find((e) => e.kind === "question_answered").payload).toMatchObject({ amendment: { annotations } });
  } finally {
    await board.client.close();
  }
});

it("invalidate の提案と reject に付いた memory の修正値は回答ごと断られ、question は未回答のまま残る", async () => {
  const board = await boardWithMetaReview();
  try {
    const target = await approvedBehavior(board, "Split migrations");
    const invalidation = (await invalidate(board, target)).question_id;
    const approval = await board.propose(board.ids[0]!);

    for (const [id, option] of [[invalidation, "approve"], [approval, "reject"]] as const) {
      expect((await answer(id, option, { ...because, amendment: { text: "Something else." } })).status).toBe(409);
      expect(await task(id)).toMatchObject({ status: "todo", question_answer: null });
      expect((await events(id)).map((e) => e.kind)).toEqual(["task_registered"]);
    }
  } finally {
    await board.client.close();
  }
});

it("HTTP の回答で comment の無い memory 提案の reject は 409 で断られ、question は未回答のまま(ADR 0159 決定3)", async () => {
  const { ids, client, propose } = await boardWithMetaReview();
  try {
    const questionId = await propose(ids[0]!);

    expect((await answer(questionId, "reject")).status).toBe(409);

    expect(await task(questionId)).toMatchObject({ status: "todo", question_answer: null });
    expect((await events(questionId)).map((e) => e.kind)).toEqual(["task_registered"]);
  } finally {
    await client.close();
  }
});

/** 拒否の検査用: 同じ回答を HTTP と管理MCP の answer_question の両方に送り、[HTTP, 管理MCP] の拒否の文言(通れば null)を返す。 */
async function answerOnBothSurfaces(id: string, option: string, extra: { amendment?: Record<string, unknown> } = {}) {
  const http = await answer(id, option, extra);
  const management = await managementMcpClient(t.baseUrl);
  try {
    const mcp: any = await management.callTool({ name: "answer_question", arguments: { task_id: id, answers: [option], ...extra } });
    return [http.status === 200 ? null : http.json.error, mcp.isError ? mcp.content[0].text : null];
  } finally {
    await management.close();
  }
}

it("修正値の宛先が registry に無い approve は HTTP・管理MCP の両方で名前つきで拒まれ question は未回答のまま、null と組み込みの auditor への修正は通る(ADR 0173 決定1・2)", async () => {
  const board = await boardWithMetaReview(["Keep migrations in their own commit", "Split schema changes"], { agentRegistered: await makeRegistryAgentCheck() });
  try {
    const [everyone, auditor] = [await board.propose(board.ids[0]!), await board.propose(board.ids[1]!)];

    expect(await answerOnBothSurfaces(everyone, "approve", { amendment: { addressee: "anenome" } })).toEqual(["unknown agent: anenome", "unknown agent: anenome"]);
    expect((await events(everyone)).map((e) => e.kind)).toEqual(["task_registered"]);

    expect((await answer(everyone, "approve", { amendment: { addressee: null } })).status).toBe(200);
    expect((await answer(auditor, "approve", { amendment: { addressee: DEFAULT_AUDITOR_NAME } })).status).toBe(200);
  } finally {
    await board.client.close();
  }
});

it("candidate の宛先や scope が registry から消えた後の修正なしの approve は両方の面で拒まれ、宛先は生きた名前へ修正すれば通り、scope が消えた candidate は修正でも通らない(ADR 0173 決定2)", async () => {
  const agents = new Set(["deckhand", "anemone"]);
  const workspaces = new Set(["reef"]);
  // slot の meta-review が走り続けるよう、既定の workspace は本物の checkout(準備が落ちれば todo へ戻る、ADR 0274)
  const board = await boardWithMetaReview(undefined, registryOf(agents, workspaces, (await makeWorkspace("tidepool")).path));
  try {
    const addressed = await board.propose(board.ids[0]!);
    const scoped = await board.propose(candidate(t, "Keep the reef tidy", "reef"));
    agents.delete("deckhand");
    workspaces.delete("reef");

    expect(await answerOnBothSurfaces(addressed, "approve")).toEqual(["unknown agent: deckhand", "unknown agent: deckhand"]);
    expect(await answerOnBothSurfaces(scoped, "approve", { amendment: { addressee: "anemone" } })).toEqual(["unknown workspace: reef", "unknown workspace: reef"]);
    expect(await task(scoped)).toMatchObject({ status: "todo", question_answer: null });

    expect((await answer(addressed, "approve", { amendment: { addressee: "anemone" } })).status).toBe(200);
  } finally {
    await board.client.close();
  }
});

it("workspace から盤面全体へ移された candidate の approve は、移動元の workspace が registry から消えても通る —— 門は path_moved の鎖の末尾の scope を見る(ADR 0173 決定2 / ADR 0162 決定6)", async () => {
  const workspaces = new Set(["reef"]);
  const board = await boardWithMetaReview(undefined, registryOf(new Set(["deckhand"]), workspaces, (await makeWorkspace("tidepool")).path));
  try {
    const drafted = candidate(t, "Keep the reef tidy", "reef");
    const questionId = await board.propose(drafted);
    await api(t.baseUrl, "POST", `/api/settings/memory/entries/${drafted}/move`, { workspace: null, path: "habits/commits" });
    workspaces.delete("reef");

    expect((await answer(questionId, "approve")).status).toBe(200);
  } finally {
    await board.client.close();
  }
});
