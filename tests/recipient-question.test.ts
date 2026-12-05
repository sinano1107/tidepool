import { expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { AssigneeDeps } from "../src/assignee.js";
import { boardProse } from "../src/board-prose.js";
import { openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { questionAnnotations } from "../src/memory.js";
import { questionKindOf } from "../src/question-kind.js";
import { loadRegistry, REVIEWER_AUTHORITY_PROFILE } from "../src/registry.js";
import { type ChildSpec, completeTask, decomposeTask, getTask, listChildren, logDecision, questionBlocking, type RegisterTaskInput, raiseRecipientQuestion, registerTask, type Task, taskVerbSwap } from "../src/tasks.js";
import { answerQuestionViaWebui, HUMAN_WEBUI, markPickedUp, WORK_COMPLETION, WORKER_SPAWNED } from "./harness.js";
import { makeRegistry } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

/** ADR 0459 決定5・6: 写した担い手が門を通らない子の宛先の question —— 答えの名前での登録、「登録しない」、置き場が止めるもの。 */

const NOW = new Date("2026-12-05T00:00:00.000Z");
const CONTENT = { purpose: "p", completion_criteria: "c" };
const SLICE: ChildSpec = { title: "slice", ...CONTENT };
/** kani は組み込みに解決される(shadow が外れた)—— 写した名前が work を取れない。ghost は registry に無い。 */
const REGISTRY: AssigneeDeps = { agentRegistered: (name) => ["kani", "deckhand", "tako"].includes(name), resolvesToBuiltIn: (name) => name === "kani" };

/** kani が走らせる work を kani が分解し、写した kani が門を通らずに立った宛先の question を返す。 */
function recipientQuestion(child: ChildSpec = SLICE) {
  const db = openDb(":memory:");
  const seed = (input: Omit<RegisterTaskInput, "purpose" | "completion_criteria">) => registerTask(db, { ...CONTENT, ...input }, NOW, ...HUMAN_WEBUI);
  const work = seed({ type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");
  decomposeTask(db, work, { reason: "split", children: [child] }, "kani", NOW, undefined, undefined, "worker", REGISTRY);
  const question = listChildren(db, work.id).find((c) => c.type === "question")!;
  const works = () => listChildren(db, work.id).filter((c) => c.type === "work");
  return { db, work, question, works };
}

const answer = (db: ReturnType<typeof openDb>, question: Task, name: string) => answerQuestionViaWebui(db, question, [name], NOW, { assigneeDeps: REGISTRY });

it("今の候補の名前で答えると、その担当で保留中の子が登録され、答えに人間の選択が残る(ADR 0459 決定5)", () => {
  const { db, question, works } = recipientQuestion();

  answer(db, question, "deckhand");

  const [child] = works();
  expect(child).toMatchObject({ title: "slice", assignee: "deckhand" });
  expect(listEvents(db, child!.id).find((event) => event.kind === "task_registered")).toMatchObject({ actor_id: HUMAN_ACTOR_ID });
  expect(getTask(db, question.id)).toMatchObject({ status: "done", question_answer: ["deckhand"] });
});

it("候補の外の名前 —— work を取れない組み込みと、question を立てた後に registry から消えた agent —— で答えると拒まれ、何も登録されない", () => {
  const { db, question, works } = recipientQuestion();

  expect(() => answer(db, question, "kani")).toThrow(/built-in agent/);
  expect(() => answer(db, question, "ghost")).toThrow("unknown agent: ghost");

  expect(works()).toEqual([]);
  expect(getTask(db, question.id)!.status).toBe("todo");
});

it("宛先の question は分解した親の子として親を塞ぎ、答えるまで親は完了できない(ADR 0459 決定5 / ADR 0458 決定5)", () => {
  const { db, work, question } = recipientQuestion();

  expect(questionBlocking(db, question.id)).toBe(work.id);
  expect(() => completeTask(db, getTask(db, work.id)!, WORK_COMPLETION, "kani", NOW, "worker")).toThrow("a task with unfinished children cannot complete");
});

it("承認待ちの子は、承認の時点の registry で担当が門を通らなくなっていれば —— 写した名前も明示した名前も —— 登録されず、名前と門の文言を理由に宛先の question に倒れる(#4300)", () => {
  const db = openDb(":memory:");
  const work = registerTask(db, { type: "work", title: "implement", ...CONTENT }, NOW, ...HUMAN_WEBUI);
  markPickedUp(db, work.id, NOW, "kani");
  decomposeTask(db, work, {
    reason: "two risky slices",
    children: [{ ...SLICE, risk_flag: true }, { title: "named", ...CONTENT, risk_flag: true, assignee: "deckhand" }],
  }, "kani", NOW, undefined, undefined, "worker", { agentRegistered: () => true });
  const removed: AssigneeDeps = { agentRegistered: (name) => name === "tako" };

  for (const approval of listChildren(db, work.id)) answerQuestionViaWebui(db, approval, ["approve"], NOW, { assigneeDeps: removed });

  const children = listChildren(db, work.id);
  expect(children.filter((child) => child.type === "work")).toEqual([]);
  const recipients = children.filter((child) => child.status === "todo");
  expect(recipients.map((question) => questionKindOf(question))).toEqual([
    { kind: "recipient", pending_child: expect.objectContaining({ title: "slice", risk_flag: true }), reason: { name: "kani", message: "unknown agent: kani", from_lineage: true } },
    { kind: "recipient", pending_child: expect.objectContaining({ title: "named", risk_flag: true }), reason: { name: "deckhand", message: "unknown agent: deckhand", from_lineage: false } },
  ]);
  expect(recipients.map(({ purpose }) => purpose)).toEqual([
    expect.stringContaining(`"slice" was not registered: the assignee copied from the lineage, kani, cannot take it`),
    expect.stringContaining(`"named" was not registered: its assignee, deckhand, cannot take it`),
  ]);
});

const CANDIDATES = { assignees: ["deckhand", "kani", "tako", "human"], builtIns: ["kani"], workspaces: [], icons: {} };

it("宛先の question の候補は表示の時点の registry から登録 form と同じ規則で読み、既定 agent を先頭(初期値)に置く —— work を取れない組み込みは外れ、human は入る。保存しないので registry が変われば変わる(ADR 0459 決定5)", () => {
  const { db, question } = recipientQuestion();

  expect(questionAnnotations(db, question, { candidates: CANDIDATES, defaultAgentName: "tako" })).toMatchObject({
    free_text: false,
    recipient: { candidates: ["tako", "deckhand", "human"], description: "Registers it with the assignee you choose." },
  });
  expect(questionAnnotations(db, question, { candidates: { ...CANDIDATES, assignees: ["tako", "human"] }, defaultAgentName: "tako" }).recipient!.candidates).toEqual(["tako", "human"]);
});

it("宛先の question の「登録しない」の説明は、分解の子なら親を取り直す agent と cancel を、review の修理なら reviewer の立て直しを言う —— 他の question は説明を持たない(ADR 0459 決定8)", () => {
  const { db, question } = recipientQuestion();
  expect(questionAnnotations(db, question).option_descriptions).toEqual({
    "Don't register this child": `kani picks up "implement" again and replans without it. It may register the same work again within its own authority — to stop the work, cancel "implement".`,
  });

  const work = registerTask(db, { type: "work", title: "implement again", ...CONTENT }, NOW, ...HUMAN_WEBUI);
  markPickedUp(db, work.id, NOW, "kani");
  completeTask(db, work, WORK_COMPLETION, "kani", NOW, "worker");
  const review = listChildren(db, work.id).find((child) => child.type === "review")!;
  markPickedUp(db, review.id, NOW, "same");
  decomposeTask(db, review, { reason: "fix", children: [SLICE] }, "same", NOW, REVIEWER_AUTHORITY_PROFILE, undefined, "worker", REGISTRY);
  const repair = listChildren(db, review.id).find((child) => child.type === "question")!;

  expect(questionAnnotations(db, repair).option_descriptions).toEqual({
    "Don't register this repair": "same replans. Naming anyone other than the executor comes back to you for approval.",
  });
  expect(questionAnnotations(db, review).option_descriptions).toEqual({});
});

/** `task` を deckhand が spawn したときの盤面の文面の全体(adapter と同じく、先に `worker_spawned` を刻む)。 */
async function proseAtSpawn(db: ReturnType<typeof openDb>, task: Task): Promise<string> {
  const spawnedEventId = appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at: NOW, payload: WORKER_SPAWNED });
  const verbs = taskVerbSwap(db, task.id);
  return boardProse({
    db,
    recordDir: await tempDir("tidepool-records-"),
    registry: loadRegistry(await makeRegistry(), "purely-local"),
    task,
    spawnedEventId,
    definition: { systemPrompt: "", version: "0.0.0" },
    profile: REVIEWER_AUTHORITY_PROFILE,
    doctrine: "",
    verbs,
    githubVerbs: [],
    allowedDomains: undefined,
    memory: { section: null },
    material: null,
  }).map((part) => part.text).join("");
}

it("「登録しない」と答えると何も登録されずに答えが残り、親の次の spawn の文面にだけ、人間がその子を登録しないと答えた事実が入る(ADR 0459 決定6)", async () => {
  const { db, work, question, works } = recipientQuestion();

  answer(db, question, "Don't register this child");

  expect(works()).toEqual([]);
  expect(getTask(db, question.id)).toMatchObject({ status: "done", question_answer: ["Don't register this child"] });
  const declined = `A human declined to register the child "slice" (question ${question.id}).`;
  expect(await proseAtSpawn(db, work)).toContain(declined);
  expect(await proseAtSpawn(db, work)).not.toContain(declined);
});

it("人間が担う親の宛先の question —— 名前の無い「まだ実行されていない」の理由でも立つ —— に「登録しない」と答えても、親には何も注入しない(ADR 0459 決定3・6)", async () => {
  const db = openDb(":memory:");
  const mine = registerTask(db, { type: "work", title: "mine", ...CONTENT, assignee: HUMAN_ACTOR_ID }, NOW, ...HUMAN_WEBUI);
  const decision = logDecision(db, mine, "split", HUMAN_ACTOR_ID, NOW, "webui");
  const question = raiseRecipientQuestion(db, mine, { ...SLICE, based_on_decision: decision }, { not_executed: true }, [], HUMAN_ACTOR_ID, NOW, "webui");
  expect(question.purpose).toContain("has not run yet");

  answerQuestionViaWebui(db, question, ["Don't register this child"], NOW);

  expect(await proseAtSpawn(db, mine)).not.toContain("declined to register");
});
