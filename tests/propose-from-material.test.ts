import { expect, it } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { Cause } from "../src/cause.js";
import { type Db, openDb } from "../src/db.js";
import type { Declaration } from "../src/declarations.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, listEvents, objectionBundles } from "../src/events.js";
import { listMemoryEntries, readMemory } from "../src/memory.js";
import { proposeFromMaterial } from "../src/retrospective.js";
import { boardVerbsOf } from "../src/task-verbs.js";
import { completeAudit, completeTask, derivedWorkspace, fillEmptyWorkspace, listBoard, listChildren, listExaminees, logDecision, pickupTask, poseProbe, registerTask, type Task, type TaskType } from "../src/tasks.js";
import { commitTriage, raiseObjection, startTriage } from "../src/triage.js";
import { stampTaskRecord } from "../src/workspace.js";
import { DECLARING_BOARD, declared, fixtureMemoryBoard } from "./declared.js";
import { auditorRcaOn, bundledObjection, decomposedChild, markPickedUp, POSED_HEAD, WORK_COMPLETION } from "./harness.js";

/** RCA の起草 verb `propose_from_material` の門(issue #1077)と成功経路(issue #1092)のドメイン層。
 *  tool error への写像はサーバ境界(tests/mcp-propose-from-material.test.ts)が言う。 */
const at = new Date("2026-09-15T00:00:00.000Z");
/** 起草の中身(門と導出はこれを見ない)。 */
const draft = { path: "testing/fixtures", title: "Keep fixtures", text: "Never skip the fixtures." };

const task = (db: Db, type: TaskType, title: string, registrant = HUMAN_ACTOR_ID, parent_id?: string): Task =>
  registerTask(db, { type, title, purpose: "p", completion_criteria: "c", workspace: parent_id ? undefined : "charts", parent_id }, at, registrant, "webui");
/** entry に束ね済みの異議群を1つ足し、その異議群に cause を帰責する(呼ぶたびに後の異議群)。 */
const attribute = (db: Db, taskId: string, entry_id: number, cause: Cause, entries: number[] | null = null): number => {
  const objection = bundledObjection(db, taskId, entry_id, at);
  return appendEvent(db, { taskId, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "objection_attributed", entry_id, objection_event_ids: [objection], cause, evidence: "e", wrong_memory_entries: entries, round: "initial" }, at });
};
/** 異議されたエントリに cause を帰責する。親は deckhand が一度 pickup した形にする —— RCA 子(人間名義の登録)が付ける(ADR 0292 決定2)。
 *  pickup は deckhand の名義。 */
const objected = (db: Db, parent: Task, cause: Cause, worker = "deckhand"): number => {
  const workspace = derivedWorkspace(db, parent);
  if (workspace !== null) fillEmptyWorkspace(db, parent.id, workspace);
  markPickedUp(db, parent.id, at);
  const entry = logDecision(db, parent, `decided as ${cause}`, worker, at, "worker");
  attribute(db, parent.id, entry, cause);
  return entry;
};
/** 親の entry ごとの最後の異議群の異議 id —— commit が立てる RCA 子と同じく、1本の RCA 子が覆う異議群は entry ごとに1つ(ADR 0171 決定1)。 */
const material = (db: Db, parentId: string): number[] =>
  [...objectionBundles(db).values()].flatMap((bundles) => (bundles.at(-1)!.task_id === parentId ? bundles.at(-1)!.objection_event_ids : []));
/** 親のいまの異議群を材料にした RCA 子。 */
const rca = (db: Db, title: string, parent: Task): Task =>
  registerTask(db, { type: "review", title, purpose: "p", completion_criteria: "c", parent_id: parent.id, opened_on_event_ids: material(db, parent.id) }, at, HUMAN_ACTOR_ID, "webui");

it("学習に向かない cause・異議済みで未帰責のエントリ・宛先の agent が無い Behavior・as と based_on_decision の過不足・decision でない / 別の task の decision の based_on_decision・帰責の無い / 他 task の / 存在しない / 人間が書いたエントリ・work task や parent の無い review からの呼び出しは DomainError で拒否され、店には何も載らない", () => {
  const db = openDb(":memory:");
  const mixed = task(db, "work", "mixed");
  const capability = objected(db, mixed, "capability");
  const uncertain = objected(db, mixed, "uncertain");
  const requirementChange = objected(db, mixed, "requirement_change");
  const environment = objected(db, mixed, "environment");
  const taskAmbiguity = objected(db, mixed, "task_ambiguity");
  const missingInformation = objected(db, mixed, "missing_information");
  // memory の帰責は読んだ記憶を名指す(門は cause だけで断るので、entries の中身は見ない)
  const memory = logDecision(db, mixed, "decided as memory", "deckhand", at, "worker");
  attribute(db, mixed.id, memory, "memory", [1]);
  const unobjected = appendEvent(db, { taskId: mixed.id, actorId: "deckhand", origin: "worker", payload: { kind: "completion_reported", completion_report: null, tree_context: null }, at });
  // 異議されたが初回の帰責が無い(撃てなかった / 失敗した)エントリは uncertain と同じに読む(ADR 0168 決定3)
  const objectedUnattributed = logDecision(db, mixed, "decided before the Board call failed", "deckhand", at, "worker");
  bundledObjection(db, mixed.id, objectedUnattributed, at, "keep the fixtures");
  const byHuman = logDecision(db, mixed, "human amended the plan", HUMAN_ACTOR_ID, at, "webui");
  const boardNotice = logDecision(db, mixed, "PR closed outside the board", BOARD_ACTOR_ID, at, "board");
  for (const entry of [byHuman, boardNotice]) attribute(db, mixed.id, entry, "capability");
  const notDecision = attribute(db, mixed.id, capability, "capability");
  const otherEntry = objected(db, task(db, "work", "other"), "capability");
  const delegated = task(db, "work", "delegated", "tako");
  const delegatedEntry = objected(db, delegated, "missing_information");
  const byBoard = task(db, "work", "by the board", BOARD_ACTOR_ID);
  const byBoardEntry = objected(db, byBoard, "task_ambiguity");

  const self = rca(db, "rca (self): mixed", mixed).id;
  const decision = logDecision(db, task(db, "review", "rca (auditor): mixed", HUMAN_ACTOR_ID, mixed.id), "the fixture rule was never written down", "auditor", at, "worker");
  const notAgent = "the task's text was not written by an agent: there is no agent to address a behavior to";
  const asRule = 'as ("behavior" or "knowledge") is required for a missing_information entry and only for it';
  const decisionRule = "based_on_decision is required for a knowledge entry and only for it";

  for (const [reviewId, args, error] of [
    [self, { material_id: uncertain }, "the entry's cause is uncertain: nothing to learn from it"],
    [self, { material_id: objectedUnattributed }, "the entry's cause is uncertain: nothing to learn from it"],
    [self, { material_id: requirementChange }, "the entry's cause is requirement_change: nothing to learn from it"],
    [self, { material_id: environment }, "the entry's cause is environment: nothing to learn from it"],
    [self, { material_id: memory }, "the entry's cause is memory: nothing to learn from it"],
    [self, { material_id: taskAmbiguity }, notAgent],
    [self, { material_id: missingInformation, as: "behavior" }, notAgent],
    [self, { material_id: missingInformation }, asRule],
    [self, { material_id: capability, as: "behavior" }, asRule],
    [self, { material_id: missingInformation, as: "knowledge" }, decisionRule],
    [self, { material_id: missingInformation, as: "knowledge", based_on_decision: notDecision }, `event ${notDecision} is not a logged decision`],
    [self, { material_id: missingInformation, as: "knowledge", based_on_decision: capability }, `event ${capability} is not a decision of this task`],
    [self, { material_id: capability, based_on_decision: decision }, decisionRule],
    [self, { material_id: unobjected }, `entry ${unobjected} carries no objection`],
    [self, { material_id: otherEntry }, `entry ${otherEntry} is not a log entry of your parent task`],
    [self, { material_id: 999_999 }, "entry 999999 is not a log entry of your parent task"],
    [task(db, "work", "repair: mixed", HUMAN_ACTOR_ID, mixed.id).id, { material_id: capability }, "propose_from_material is only for a review of an objected or stopped task"],
    [task(db, "review", "loose review").id, { material_id: capability }, "propose_from_material is only for a review of an objected or stopped task"],
    [self, { material_id: boardNotice }, `entry ${boardNotice} was not written by a worker session`],
    [self, { material_id: byHuman }, `entry ${byHuman} was not written by a worker session`],
    [rca(db, "rca (auditor): delegated", delegated).id, { material_id: delegatedEntry, as: "behavior", based_on_decision: decision }, decisionRule],
    // 盤面(tidepool)の登録は agent の登録ではない
    [rca(db, "rca (auditor): by the board", byBoard).id, { material_id: byBoardEntry }, notAgent],
  ] as const) {
    const propose = () => proposeFromMaterial(db, reviewId, { ...draft, ...args }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));
    expect(propose).toThrow(DomainError);
    expect(propose).toThrow(new DomainError(error));
  }
  expect(listMemoryEntries(db, {})).toEqual([]);
});

it("capability・preference は agent 登録の task でも entry の worker 宛ての Behavior candidate になり、起草の中身を載せ、出所は最新の帰責 event、scope は RCA でなく親の workspace", () => {
  const db = openDb(":memory:");
  const mixed = task(db, "work", "mixed", "tako");
  const capabilityEntry = objected(db, mixed, "capability");
  const latest = attribute(db, mixed.id, capabilityEntry, "capability"); // 後の異議群の帰責 —— 出所は最後の異議群の帰責を指す
  const preferenceEntry = objected(db, mixed, "preference", "helmsman");
  const self = registerTask(db, { type: "review", title: "rca (self): mixed", purpose: "p", completion_criteria: "c", parent_id: mixed.id, opened_on_event_ids: material(db, mixed.id) }, at, HUMAN_ACTOR_ID, "webui").id;

  const capabilityResult = proposeFromMaterial(db, self, { ...draft, material_id: capabilityEntry }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));
  const preferenceResult = proposeFromMaterial(db, self, { ...draft, material_id: preferenceEntry }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));

  expect(capabilityResult.event_id).toBe(capabilityResult.memory_entry_id);
  expect(listMemoryEntries(db, {})).toEqual([
    // 帰責 event は RCA の親の task のもの —— 書き手(RCA)の系譜の記録なので inference(ADR 0449 決定2)
    expect.objectContaining({ ...draft, id: capabilityResult.memory_entry_id, kind: "behavior", state: "candidate", scope: "charts", addressee: "deckhand", source: { kind: "event", ref: latest }, source_kind: "inference", cause: "capability" }),
    expect.objectContaining({ id: preferenceResult.memory_entry_id, kind: "behavior", state: "candidate", addressee: "helmsman", cause: "preference" }),
  ]);
});

it("RCA の起草は親の workspace の今の宣言(registry が引く値)で記録を付ける(ADR 0435 決定1)", () => {
  const db = openDb(":memory:");
  const mixed = task(db, "work", "mixed", "tako");
  const current = { name: "charts", path: "/workspaces/charts", repo: "sinano/charts-next" };
  stampTaskRecord(db, mixed.id, current);
  const entry = objected(db, mixed, "capability");
  const self = registerTask(db, { type: "review", title: "rca (self): mixed", purpose: "p", completion_criteria: "c", parent_id: mixed.id, opened_on_event_ids: material(db, mixed.id) }, at, HUMAN_ACTOR_ID, "webui").id;

  const { memory_entry_id } = proposeFromMaterial(db, self, { ...draft, material_id: entry }, { resolveWorkspace: () => current }, "auditor", at, fixtureMemoryBoard({ resolveWorkspace: () => current }));

  expect(listMemoryEntries(db, {})).toEqual([expect.objectContaining({ id: memory_entry_id, scope: "charts", declared_repo: "sinano/charts-next" })]);
});

it("RCA は記録が今の宣言と食い違う親(同じ名前を別の repo で登録し直した)から起草できず、登録し直しを名指して拒む —— path だけの登録し直しでは起草できる(ADR 0435 決定1)", () => {
  const db = openDb(":memory:");
  const parent = task(db, "work", "mixed");
  const entry = objected(db, parent, "capability");
  const self = rca(db, "rca (self): mixed", parent).id;
    const propose = (current: Declaration) => proposeFromMaterial(db, self, { ...draft, material_id: entry }, { resolveWorkspace: () => current }, "auditor", at, fixtureMemoryBoard({ resolveWorkspace: () => current }));

  expect(() => propose({ ...declared("charts"), repo: "sinano/charts-next" })).toThrow(
    `task ${parent.id} ran under an earlier registration of workspace charts (its record does not match the workspace's current declaration)`,
  );
  expect(listMemoryEntries(db, {})).toEqual([]);
  const { memory_entry_id } = propose({ ...declared("charts"), path: "/elsewhere/charts" });
  expect(listMemoryEntries(db, {})).toEqual([expect.objectContaining({ id: memory_entry_id, scope: "charts" })]);
});

it("主題つきの親(meta-review)の行からの Behavior candidate は、盤面に既定 workspace があっても scope null(盤面全体)で作る(ADR 0279 決定1)", () => {
  const db = openDb(":memory:");
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, HUMAN_ACTOR_ID, "webui");
  const entry = objected(db, review, "capability");
  const auditor = rca(db, "rca (auditor): memory meta-review", review);

  const { memory_entry_id } = proposeFromMaterial(db, auditor.id, { ...draft, material_id: entry }, { workspace: declared("charts") }, "auditor", at, fixtureMemoryBoard({ workspace: declared("charts") }));

  expect(listMemoryEntries(db, {})).toEqual([expect.objectContaining({ id: memory_entry_id, kind: "behavior", state: "candidate", scope: null, addressee: "deckhand" })]);
});

it("meta-review の系譜の行(主題の修理子の行・RCA の行・RCA の子の RCA の行)からの Behavior candidate は、盤面に既定 workspace があっても scope null —— 祖先に meta-review の無い修理子の行からは今どおり task の workspace(ADR 0283 決定1)", () => {
  const db = openDb(":memory:");
  const board = { workspace: declared("charts"), resolveWorkspace: (name: string | null) => declared(name ?? "charts") };
  const child = (type: TaskType, title: string, parent: Task) =>
    registerTask(db, { type, title, purpose: "p", completion_criteria: "c", parent_id: parent.id }, at, HUMAN_ACTOR_ID, "webui");
  const proposeOn = (objectedTask: Task) => {
    const entry = objected(db, objectedTask, "capability");
    return proposeFromMaterial(db, rca(db, `rca (auditor): ${objectedTask.title}`, objectedTask).id, { ...draft, material_id: entry }, board, "auditor", at, fixtureMemoryBoard(board)).memory_entry_id;
  };
  const memoryReview = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, HUMAN_ACTOR_ID, "webui");
  const routingReview = registerTask(db, { type: "review", title: "routing meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "routing" }, at, HUMAN_ACTOR_ID, "webui");
  objected(db, memoryReview, "capability");
  const reviewRca = rca(db, "rca (auditor): memory meta-review", memoryReview);
  const work = registerTask(db, { type: "work", title: "index the tide charts", purpose: "p", completion_criteria: "c", workspace: "reef" }, at, HUMAN_ACTOR_ID, "webui");

  const ids = [
    proposeOn(child("memory_repair", "memory repair: memory meta-review", memoryReview)),
    proposeOn(child("routing_repair", "routing repair: routing meta-review", routingReview)),
    proposeOn(reviewRca),
    proposeOn(child("memory_repair", "memory repair: index the tide charts", work)),
  ];

  expect(listMemoryEntries(db, {}).map((m) => [m.id, m.scope])).toEqual([
    [ids[0], null],
    [ids[1], null],
    [ids[2], null],
    [ids[3], "reef"],
  ]);
});

it("agent 登録の task では task_ambiguity と missing_information(as: behavior)は登録者宛て、missing_information(as: knowledge)は宛先なしの candidate(ADR 0449 決定1)・出所は RCA 自身の decision・cause は null", () => {
  const db = openDb(":memory:");
  const delegated = task(db, "work", "delegated", "tako");
  const taskAmbiguityEntry = objected(db, delegated, "task_ambiguity");
  const missingInformationEntry = objected(db, delegated, "missing_information");
  const auditor = rca(db, "rca (auditor): delegated", delegated);
  const decision = logDecision(db, auditor, "the fixture rule was never written down", "auditor", at, "worker");

  const ambiguityResult = proposeFromMaterial(db, auditor.id, { ...draft, material_id: taskAmbiguityEntry }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));
  const behaviorResult = proposeFromMaterial(db, auditor.id, { ...draft, material_id: missingInformationEntry, as: "behavior" }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));
  const knowledgeResult = proposeFromMaterial(db, auditor.id, { ...draft, material_id: missingInformationEntry, as: "knowledge", based_on_decision: decision }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));

  expect(listMemoryEntries(db, {})).toEqual([
    expect.objectContaining({ id: ambiguityResult.memory_entry_id, kind: "behavior", state: "candidate", addressee: "tako", cause: "task_ambiguity" }),
    expect.objectContaining({ id: behaviorResult.memory_entry_id, kind: "behavior", state: "candidate", addressee: "tako", cause: "missing_information" }),
    expect.objectContaining({ id: knowledgeResult.memory_entry_id, kind: "knowledge", state: "candidate", addressee: null, source: { kind: "decision", ref: decision }, cause: null }),
  ]);
  // RCA の親(異議された task)の部分木にだけ届く
  const reads = (t: Task) => readMemory(db, declared, { taskId: t.id, scope: "charts", agent: "tako" }, { ids: [knowledgeResult.memory_entry_id] }, at).entries;
  expect(reads(delegated)).toMatchObject([{ id: knowledgeResult.memory_entry_id, approval: `unapproved, written by task ${auditor.id}` }]);
  expect(reads(task(db, "work", "elsewhere"))).toEqual([]);
});

it("承認で実体化した子(Registrant は human)の task_ambiguity と missing_information(as: behavior)は、文面の書き手 = 分解した agent 宛ての Behavior candidate になる(ADR 0197)", () => {
  const db = openDb(":memory:");
  const child = decomposedChild(db, task(db, "work", "parent"), "child", "tako", at);
  const taskAmbiguityEntry = objected(db, child, "task_ambiguity");
  const missingInformationEntry = objected(db, child, "missing_information");
  const auditor = rca(db, "rca (auditor): child", child).id;

  const ambiguityResult = proposeFromMaterial(db, auditor, { ...draft, material_id: taskAmbiguityEntry }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));
  const behaviorResult = proposeFromMaterial(db, auditor, { ...draft, material_id: missingInformationEntry, as: "behavior" }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));

  expect(listMemoryEntries(db, {})).toEqual([
    expect.objectContaining({ id: ambiguityResult.memory_entry_id, kind: "behavior", state: "candidate", addressee: "tako", cause: "task_ambiguity" }),
    expect.objectContaining({ id: behaviorResult.memory_entry_id, kind: "behavior", state: "candidate", addressee: "tako", cause: "missing_information" }),
  ]);
});

it("人間の分解の子の task_ambiguity は、文面の書き手が人間なので宛先の agent が無く拒否される", () => {
  const db = openDb(":memory:");
  const child = decomposedChild(db, task(db, "work", "parent"), "child", HUMAN_ACTOR_ID, at);
  const entry = objected(db, child, "task_ambiguity");
  const auditor = rca(db, "rca (auditor): child", child).id;

  expect(() => proposeFromMaterial(db, auditor, { ...draft, material_id: entry }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD))).toThrow(
    new DomainError("the task's text was not written by an agent: there is no agent to address a behavior to"),
  );
  expect(listMemoryEntries(db, {})).toEqual([]);
});

it("RCA reviewer は自分の RCA が覆う異議群の判定から起草する —— 後の session が同じ entry を異議して未帰責でも前の判定から起草し、後の異議群にしか無い entry は材料にないとして拒む(ADR 0171 決定3)", () => {
  const db = openDb(":memory:");
  const parent = task(db, "work", "reobjected");
  stampTaskRecord(db, parent.id, declared("charts"));
  const x = logDecision(db, parent, "picked X", "deckhand", at, "worker");
  const y = logDecision(db, parent, "picked Y", "deckhand", at, "worker");
  startTriage(db, at);
  const a = raiseObjection(db, x, "A's direction", at);
  commitTriage(db, at, [], new Map([[x, { cause: "capability", evidence: "e", wrong_memory_entries: null, objection_event_ids: [a] }]]));
  startTriage(db, at);
  raiseObjection(db, x, "B's direction on X", at);
  raiseObjection(db, y, "B's direction on Y", at);
  commitTriage(db, at, []);
  const aSelf = listChildren(db, parent.id).find((c) => {
    const registered = listEvents(db, c.id)[0]!.payload;
    return c.type === "review" && c.assignee === "deckhand" && registered.kind === "task_registered" && registered.opened_on_event_ids?.includes(a);
  })!.id;
  const aJudgment = listEvents(db, parent.id).find((e) => e.payload.kind === "objection_attributed")!.id;

  const result = proposeFromMaterial(db, aSelf, { ...draft, material_id: x }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));
  const outside = () => proposeFromMaterial(db, aSelf, { ...draft, material_id: y }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));

  expect(outside).toThrow(new DomainError(`entry ${y} is not in this review's material`));
  expect(listMemoryEntries(db, {})).toEqual([
    expect.objectContaining({ id: result.memory_entry_id, kind: "behavior", addressee: "deckhand", source: { kind: "event", ref: aJudgment }, cause: "capability" }),
  ]);
});

it("premise_breached の宣言への異議エントリからも提案できる", () => {
  const db = openDb(":memory:");
  const parent = task(db, "work", "T");
  const based_on_decision = logDecision(db, parent, "split T into A", "deckhand", at, "worker");
  const child = task(db, "work", "A", HUMAN_ACTOR_ID, parent.id);
  fillEmptyWorkspace(db, child.id, "charts");
  markPickedUp(db, child.id, at);
  const entry = appendEvent(db, {
    taskId: child.id,
    actorId: "deckhand",
    origin: "worker",
    payload: { kind: "premise_breached", line: "module M is broken", based_on_decision },
    at,
  });
  const attribution = attribute(db, child.id, entry, "capability");
  const self = rca(db, "rca (self): A", child).id;

  const result = proposeFromMaterial(db, self, { ...draft, material_id: entry }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));

  expect(listMemoryEntries(db, {})).toEqual([
    expect.objectContaining({ id: result.memory_entry_id, kind: "behavior", state: "candidate", addressee: "deckhand", source: { kind: "event", ref: attribution } }),
  ]);
});

it("propose_from_material は RCA にだけ見え、床が通すのも RCA だけ —— 統合レビュー・人間が立てた review 子・出題の監査・work・受験者・修理子・meta-review・Interview の root からは boardVerbsOf が伏せ、床も拒む(#2201 / ADR 0438 決定1)", () => {
  const db = openDb(":memory:");
  const work = task(db, "work", "w");
  const capability = objected(db, work, "capability");
  const self = rca(db, "rca (self): w", work);
  const metaReview = registerTask(db, { type: "review", title: "m", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, HUMAN_ACTOR_ID, "webui");
  const metaReviewRca = auditorRcaOn(db, metaReview, at, "fugu");
  completeTask(db, pickupTask(db, task(db, "work", "shipped"), "deckhand", at)!, WORK_COMPLETION, "deckhand", at, "worker");
  const integration = listBoard(db).find((t) => t.title === "review: shipped")!;
  const root = pickupTask(
    db,
    registerTask(db, { type: "interview", title: "i", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }] }, at, HUMAN_ACTOR_ID, "webui"),
    "suzumedai",
    at,
    { assignee: "suzumedai" },
  )!;
  const audit = poseProbe(db, root, { title: "probe", probe: "p", completion_criteria: "c", rubric: "r" }, "suzumedai", at, "worker", POSED_HEAD);
  completeAudit(db, audit, { verdict: "accepted", findings: "ok" }, "fugu", at, "worker");
  const withheld = [
    work,
    integration,
    task(db, "review", "look again", HUMAN_ACTOR_ID, work.id),
    audit,
    listExaminees(db, root.id)[0]!,
    root,
    task(db, "memory_repair", "repair", HUMAN_ACTOR_ID, work.id),
    task(db, "routing_repair", "routing repair", HUMAN_ACTOR_ID, work.id),
    metaReview,
  ];
  const floor = "propose_from_material is only for a review of an objected or stopped task";
  const propose = (reviewId: string) => () => proposeFromMaterial(db, reviewId, { ...draft, material_id: capability }, DECLARING_BOARD, "auditor", at, fixtureMemoryBoard(DECLARING_BOARD));

  for (const reader of withheld) {
    expect(boardVerbsOf(db, reader.id).has("propose_from_material"), reader.title).toBe(false);
    expect(propose(reader.id), reader.title).toThrow(new DomainError(floor));
  }
  for (const reader of [self, metaReviewRca]) {
    expect(boardVerbsOf(db, reader.id).has("propose_from_material"), reader.title).toBe(true);
    expect(propose(reader.id), reader.title).not.toThrow(new DomainError(floor));
  }
});
