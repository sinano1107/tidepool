import { afterEach, expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { definitionsOf } from "../src/board-terms.js";
import { openDb } from "../src/db.js";
import { listEvents } from "../src/events.js";
import {
  cancelTaskDirectly,
  completeIntegrationReview,
  completeTask,
  getTask,
  listChildren,
  moveTask,
  registerFailureQuestion,
  registerTask,
  type Task,
  taskVerbSwap,
} from "../src/tasks.js";
import { answerQuestionViaWebui, bootTidepool, HUMAN_WEBUI, humanDecomposeTaskViaWebui, judgmentRows, mcpClient, NOTHING_TO_REPAIR, recordTaskBranchCreated, type Tidepool, WORK_COMPLETION } from "./harness.js";

/** 統合レビューは complete_integration_review で終わる(ADR 0278 決定1〜5 の統合レビュー、issue #2281)。 */

const NOW = new Date("2026-10-19T00:00:00.000Z");
const FINDINGS = NOTHING_TO_REPAIR.findings;

/** root work を完了させ、盤面が立てた統合レビューと、人間が同じ親を名指して立てた review 子を返す。 */
function reviewed(db = openDb(":memory:")) {
  const work = registerTask(db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  completeTask(db, work, WORK_COMPLETION, "reef-crab", NOW, "worker");
  const review = listChildren(db, work.id).find((child) => child.type === "review")!;
  const humanReview = registerTask(db, { type: "review", title: "look again", purpose: "p", completion_criteria: "c", parent_id: work.id }, NOW, ...HUMAN_WEBUI);
  return { db, work, review, humanReview };
}

/** 統合レビューの指摘を修理子に分解する —— 人間の分解なので子を直に cancel できる(setup)。 */
function repairs(db: ReturnType<typeof openDb>, review: Task, count: number): Task[] {
  return humanDecomposeTaskViaWebui(
    db,
    review,
    { reason: "file the findings", children: Array.from({ length: count }, (_, i) => ({ title: `fix ${i}`, purpose: "p", completion_criteria: "c" })) },
    NOW,
  );
}

/** 統合レビューの完了基準 —— 範囲は reviewed_task_request があればそれ、無ければ親(ADR 0461 決定2・4 / ADR 0458)。 */
const SCOPE =
  "This review's scope is what the task under review was asked to do — the request in get_current_task's parent.reviewed_task_request " +
  "when there is one, otherwise your parent's: its issue if it references one, otherwise its purpose and completion criteria. " +
  "Findings within that scope go back to the implementer as one repair task, and once that repair has settled, the review completes " +
  "after you check its diff finding by finding (fixed, or declined with a reason) and for changes beyond the findings. " +
  `Findings outside that scope are not repaired. ${definitionsOf("settled")}`;

it("統合レビューの purpose と完了基準は範囲の原則と見届けで閉じることを言い、床が担保する読み取り専用を言い直さない(ADR 0461 決定2・4 / ADR 0438 決定1)", () => {
  const { review } = reviewed();

  expect(review).toMatchObject({
    purpose: `review of "ship"'s deliverable, held to what it was asked to do`,
    completion_criteria: SCOPE,
  });
});

it("修理子の統合レビューの purpose は、範囲として直近の親でなく統合レビューの段をたどったレビュー対象を名指し、完了基準は同じ範囲の文を持つ(ADR 0461 決定2 / ADR 0458)", () => {
  const { db, review } = reviewed();
  const [fixer] = humanDecomposeTaskViaWebui(db, review, { reason: "the review found a gap", children: [{ title: "fix the gap", purpose: "p", completion_criteria: "c", review_flag: true }] }, NOW);
  recordTaskBranchCreated(db, fixer!.id);
  completeTask(db, getTask(db, fixer!.id)!, WORK_COMPLETION, "reef-crab", NOW, "worker");

  const nested = listChildren(db, fixer!.id).find((child) => child.type === "review")!;

  expect(nested).toMatchObject({ purpose: `review of "fix the gap"'s deliverable, held to what "ship" was asked to do`, completion_criteria: SCOPE });
});

it("統合レビューの verb の差し替えは complete_task を伏せ complete_integration_review を足し、人間が立てた review 子は差し替えない", () => {
  const { db, review, humanReview } = reviewed();

  // 起草 verb は RCA にだけ見える(ADR 0438 決定1)—— 統合レビューも人間が立てた review 子も持たない
  expect(taskVerbSwap(db, review.id)).toEqual({ withheld: ["complete_task", "propose_from_material"], added: ["complete_integration_review"] });
  expect(taskVerbSwap(db, humanReview.id)).toEqual({ withheld: ["propose_from_material"], added: [] });
});

it.each([
  ["worker", "fugu", "worker"],
  ["人間", HUMAN_ACTOR_ID, "webui"],
] as const)("統合レビューへの complete_task は %s の扉でも拒まれ、拒否文は complete_integration_review を指し、何も書かない", (_, actorId, origin) => {
  const { db, review } = reviewed();
  const before = listEvents(db, review.id).length;

  expect(() => completeTask(db, review, WORK_COMPLETION, actorId, NOW, origin)).toThrow("complete_integration_review");
  expect(listEvents(db, review.id)).toHaveLength(before);
  expect(getTask(db, review.id)!.status).toBe("todo");
});

it("修理子が無く nothing_to_repair も無い完了は、nothing_to_repair を範囲内の意味で言う文で拒まれ、何も記録されない(ADR 0461 決定5)", () => {
  const { db, review } = reviewed();
  const before = listEvents(db, review.id).length;

  expect(() => completeIntegrationReview(db, review, { findings: FINDINGS }, "fugu", NOW, "worker")).toThrow(
    "this review filed no repair task: pass nothing_to_repair: true if nothing within the review's scope needs repair " +
      "(findings outside it go in findings only), or first file the findings within it as one repair task with decompose",
  );
  expect(listEvents(db, review.id)).toHaveLength(before);
  expect(getTask(db, review.id)!.status).toBe("todo");
});

it("分解でない付帯子の work(異議の修理など)は修理子に数えず、nothing_to_repair が無ければ拒まれる", () => {
  const { db, review } = reviewed();
  registerTask(db, { type: "work", title: "attached fix", purpose: "p", completion_criteria: "c", parent_id: review.id }, NOW, ...HUMAN_WEBUI);
  const before = listEvents(db, review.id).length;

  expect(() => completeIntegrationReview(db, getTask(db, review.id)!, { findings: FINDINGS }, "fugu", NOW, "worker")).toThrow("nothing_to_repair");
  expect(listEvents(db, review.id)).toHaveLength(before);
});

it("修理子が無く nothing_to_repair がある完了は done になり、判断ログに成果物を名指す nothing_to_repair の行が1つ、完了報告は findings", () => {
  const { db, work, review } = reviewed();

  const done = completeIntegrationReview(db, review, NOTHING_TO_REPAIR, "fugu", NOW, "worker");

  expect(done).toMatchObject({ status: "done", completion_report: FINDINGS, tree_context: null });
  expect(judgmentRows(db, review.id)).toEqual([
    {
      kind: "decision_logged",
      line: `nothing_to_repair: deliverable ${work.id} — ${FINDINGS}`,
      judgment: { kind: "integration_review", deliverable: work.id, value: "nothing_to_repair", findings: FINDINGS, repairs: [] },
    },
  ]);
  expect(listEvents(db, review.id).find((e) => e.kind === "task_completed")!.payload).toMatchObject({ completion_report: FINDINGS, tree_context_present: false });
});

it.each([
  ["唯一の修理子が cancelled", 1, {}],
  ["2本目が cancelled", 2, {}],
  ["2本目が cancelled で nothing_to_repair も渡す", 2, { nothing_to_repair: true as const }],
] as const)("%s なら done になり、repair_not_completed の行が全修理子の id と status を名指す", (_, count, mark) => {
  const { db, work, review } = reviewed();
  const children = repairs(db, review, count);
  const fixed = count === 2 ? children[0] : undefined;
  const dropped = children.at(-1)!;
  if (fixed) completeTask(db, fixed, WORK_COMPLETION, "reef-crab", NOW, "worker");
  cancelTaskDirectly(db, dropped, null, NOW, {}, "webui");

  const done = completeIntegrationReview(db, getTask(db, review.id)!, { findings: FINDINGS, ...mark }, "fugu", NOW, "worker");

  expect(done.status).toBe("done");
  expect(judgmentRows(db, review.id)).toEqual([
    {
      kind: "decision_logged",
      line: `repair_not_completed: deliverable ${work.id} (${fixed ? `${fixed.id} done, ` : ""}${dropped.id} cancelled) — ${FINDINGS}`,
      judgment: {
        kind: "integration_review",
        deliverable: work.id,
        value: "repair_not_completed",
        findings: FINDINGS,
        repairs: [
          ...(fixed ? [{ id: fixed.id, status: "done" }] : []),
          { id: dropped.id, status: "cancelled" },
        ],
      },
    },
  ]);
});

it("未決着の修理子があれば今どおり拒まれ、何も記録されない", () => {
  const { db, review } = reviewed();
  repairs(db, review, 1);
  const before = listEvents(db, review.id).length;

  expect(() => completeIntegrationReview(db, getTask(db, review.id)!, NOTHING_TO_REPAIR, "fugu", NOW, "worker")).toThrow("unfinished children");
  expect(listEvents(db, review.id)).toHaveLength(before);
});

it.each([false, true])("最後に登録した修理子が done なら repaired と記録する (先に abandon した子を盤面で後ろへ移す: %s)", (afterAbandon) => {
  const { db, work, review } = reviewed();
  let abandoned: Task | undefined;
  if (afterAbandon) {
    const [failed] = repairs(db, review, 1);
    registerFailureQuestion(db, failed!, "worker failed", "the worker exceeded its time limit", NOW);
    answerQuestionViaWebui(db, listChildren(db, failed!.id)[0]!, ["abandon"], NOW);
    abandoned = getTask(db, failed!.id)!;
  }
  const [fixed] = repairs(db, getTask(db, review.id)!, 1);
  completeTask(db, fixed!, WORK_COMPLETION, "reef-crab", NOW, "worker");
  if (abandoned) moveTask(db, abandoned, fixed!, NOW, ...HUMAN_WEBUI);

  completeIntegrationReview(db, getTask(db, review.id)!, { findings: FINDINGS }, "fugu", NOW, "worker");

  expect(judgmentRows(db, review.id)).toEqual([
    {
      kind: "decision_logged",
      line: expect.stringMatching(/^repaired:/),
      judgment: {
        kind: "integration_review",
        deliverable: work.id,
        value: "repaired",
        findings: FINDINGS,
        repairs: [{ id: fixed!.id, status: "done" }, ...(abandoned ? [{ id: abandoned.id, status: "cancelled" }] : [])],
      },
    },
  ]);
});

it("統合レビューでない task と空の findings は拒まれる", () => {
  const { db, review, humanReview } = reviewed();

  expect(() => completeIntegrationReview(db, humanReview, NOTHING_TO_REPAIR, "fugu", NOW, "worker")).toThrow(
    "only an integration review completes with complete_integration_review",
  );
  expect(() => completeIntegrationReview(db, review, { findings: " ", nothing_to_repair: true }, "fugu", NOW, "worker")).toThrow("requires findings");
});

let t: Tidepool;
afterEach(() => t?.stop());

it("接続した統合レビューの tool 一覧には complete_integration_review があり complete_task は無く、その説明は nothing_to_repair を範囲内の意味で言う(ADR 0461 決定5)", async () => {
  t = await bootTidepool();
  const { review } = reviewed(t.db);
  const client = await mcpClient(t.mcpBaseUrl, review.id);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain("complete_integration_review");
    expect(names).not.toContain("complete_task");
    const description = tools.find((tool) => tool.name === "complete_integration_review")!.description;
    expect(description).toContain(
      "The board records repaired if your last repair task completed and repair_not_completed if it settled without completing.",
    );
    expect(description).toContain(
      "If you filed no repair task, pass nothing_to_repair: true to say nothing within the review's scope needs repair; " +
        "a review whose findings all fall outside that scope writes them in findings and passes it too. Without it the call is refused and nothing is recorded.",
    );
  } finally {
    await client.close();
  }
});
