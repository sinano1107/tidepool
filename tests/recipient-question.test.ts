import { expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { boardProse } from "../src/board-prose.js";
import { openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { questionAnnotations } from "../src/human-reads.js";
import { questionKindOf } from "../src/question-kind.js";
import { loadRegistry, REVIEWER_AUTHORITY_PROFILE } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable.js";
import { boardVerbsOf } from "../src/task-verbs.js";
import {
  type ChildSpec,
  completeTask,
  decomposeTask,
  escalateTask,
  getTask,
  humanDecomposeTask,
  listChildren,
  questionBlocking,
  type RecipientRegistry,
  type RegisterTaskInput,
  registerTask,
  type Task,
} from "../src/tasks.js";
import { answerQuestionViaWebui, HUMAN_WEBUI, markPickedUp, WORK_COMPLETION, WORKER_SPAWNED } from "./harness.js";
import { makeRegistry } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

/** ADR 0459 決定5・6・8: 写した担い手(承認の照らし直しでは明示した担当も)が門を通らない子の宛先の question —— 候補、答えの名前での登録、
 *  「登録しない」、置き場が止めるもの。 */

const NOW = new Date("2026-12-05T00:00:00.000Z");
const CONTENT = { purpose: "p", completion_criteria: "c" };
const SLICE: ChildSpec = { title: "slice", ...CONTENT };
const CANDIDATES = { assignees: ["deckhand", "kani", "tako", "human"], builtIns: ["kani"], workspaces: [], icons: {} };
/** kani は組み込みに解決される(shadow が外れた)—— 写した名前が work を取れない。ghost は registry に無い。既定 agent は tako。 */
const REGISTRY: RecipientRegistry & Parameters<typeof decomposeTask>[8] = {
  agentRegistered: (name) => ["kani", "deckhand", "tako"].includes(name),
  resolvesToBuiltIn: (name) => name === "kani",
  registryCandidates: () => CANDIDATES,
  defaultAgentName: "tako",
};

type Db = ReturnType<typeof openDb>;
const seed = (db: Db, input: Omit<RegisterTaskInput, "purpose" | "completion_criteria">) => registerTask(db, { ...CONTENT, ...input }, NOW, ...HUMAN_WEBUI);

/** kani が走らせる work を kani が分解し、写した kani が門を通らずに立った宛先の question を返す。 */
function recipientQuestion(child: ChildSpec = SLICE) {
  const db = openDb(":memory:");
  const work = seed(db, { type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");
  decomposeTask(db, work, { reason: "split", children: [child] }, "kani", NOW, undefined, undefined, "worker", REGISTRY);
  const question = listChildren(db, work.id).find((c) => c.type === "question")!;
  const works = () => listChildren(db, work.id).filter((c) => c.type === "work");
  return { db, work, question, works };
}

const answer = (db: Db, question: Task, name: string, registry: RecipientRegistry = REGISTRY) => answerQuestionViaWebui(db, question, [name], NOW, { registry });

it("今の候補の名前で答えると、その担当で保留中の子が登録され、答えに人間の選択が残る(ADR 0459 決定5)", () => {
  const { db, question, works } = recipientQuestion();

  answer(db, question, "deckhand");

  const [child] = works();
  expect(child).toMatchObject({ title: "slice", assignee: "deckhand" });
  expect(listEvents(db, child!.id).find((event) => event.kind === "task_registered")).toMatchObject({ actor_id: HUMAN_ACTOR_ID });
  expect(getTask(db, question.id)).toMatchObject({ status: "done", question_answer: ["deckhand"] });
});

it("候補の外の名前 —— work を取れない組み込み、question を立てた後に registry から消えた agent、registry の無い盤面で既定 agent と human 以外 —— で答えると拒まれ、何も登録されない", () => {
  const { db, question, works } = recipientQuestion();

  expect(() => answer(db, question, "kani")).toThrow(/built-in agent/);
  expect(() => answer(db, question, "ghost")).toThrow("unknown agent: ghost");
  expect(() => answer(db, question, "anyone", { defaultAgentName: "tako" })).toThrow(/not among this question's candidates: tako, human/);

  expect(works()).toEqual([]);
  expect(getTask(db, question.id)!.status).toBe("todo");
});

it("registry が読めない間は、宛先の question の候補は空で、どの名前の答えも拒まれる —— 他の question の注釈は registry を読まない(ADR 0459 決定5)", () => {
  const { db, work, question } = recipientQuestion();
  const unreadable: RecipientRegistry = { registryCandidates: () => { throw new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "registry clone is gone" }); }, defaultAgentName: "tako" };
  const escalation = escalateTask(db, getTask(db, work.id)!, { context: "c", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] }, "kani", NOW, "worker");

  expect(questionAnnotations(db, question, unreadable).recipient).toEqual({ candidates: [], description: "Registers it with the assignee you choose." });
  expect(questionAnnotations(db, escalation, unreadable).recipient).toBeNull();
  expect(() => answer(db, question, "deckhand", { ...REGISTRY, ...unreadable })).toThrow(/not among this question's candidates/);
});

it("宛先の question は分解した親の子として親を塞ぎ、答えるまで親は完了できない(ADR 0459 決定5 / ADR 0049)", () => {
  const { db, work, question } = recipientQuestion();

  expect(questionBlocking(db, question.id)).toBe(work.id);
  expect(() => completeTask(db, getTask(db, work.id)!, WORK_COMPLETION, "kani", NOW, "worker")).toThrow("a task with unfinished children cannot complete");
});

it("宛先の question が畳んだ risk の子に名前で答えると、子が登録されて親の risk が上がり、その記録が残る —— 注釈はそれを前もって言う(issue #11 / ADR 0459 決定5)", () => {
  const { db, work, question, works } = recipientQuestion({ ...SLICE, risk_flag: true });
  expect(question.purpose).toContain("it also carries risk beyond the parent's declared risk");
  expect(questionAnnotations(db, question).approval).toEqual({ raises_parent_risk: true });

  answer(db, question, "deckhand");

  expect(works()).toEqual([expect.objectContaining({ assignee: "deckhand", risk_flag: 1 })]);
  expect(getTask(db, work.id)!.risk_flag).toBe(1);
  expect(listEvents(db, work.id).find((event) => event.kind === "risk_flag_raised")?.payload).toEqual({ kind: "risk_flag_raised", origin_question_id: question.id });
});

it("承認待ちの子は、承認の時点の registry で担当が門を通らなくなっていれば —— 写した名前も明示した名前も —— 登録されず、名前と門の文言と承認の理由を持つ宛先の question に倒れる(#4300)", () => {
  const db = openDb(":memory:");
  const work = seed(db, { type: "work", title: "implement" });
  markPickedUp(db, work.id, NOW, "kani");
  decomposeTask(db, work, {
    reason: "two risky slices",
    children: [{ ...SLICE, risk_flag: true }, { title: "named", ...CONTENT, risk_flag: true, assignee: "deckhand" }],
  }, "kani", NOW, undefined, undefined, "worker", { agentRegistered: () => true });
  const removed = { agentRegistered: (name: string) => name === "tako" };

  for (const approval of listChildren(db, work.id)) answerQuestionViaWebui(db, approval, ["approve"], NOW, { registry: removed });

  const children = listChildren(db, work.id);
  expect(children.filter((child) => child.type === "work")).toEqual([]);
  const recipients = children.filter((child) => child.status === "todo");
  expect(recipients.map((question) => questionKindOf(question))).toEqual([
    { kind: "recipient", pending_child: expect.objectContaining({ title: "slice", risk_flag: true }), reason: { name: "kani", message: "unknown agent: kani", from_lineage: true } },
    { kind: "recipient", pending_child: expect.objectContaining({ title: "named", risk_flag: true }), reason: { name: "deckhand", message: "unknown agent: deckhand", from_lineage: false } },
  ]);
  expect(recipients.map(({ purpose }) => purpose)).toEqual([
    expect.stringContaining(`"slice" was not registered: the assignee copied from the lineage, kani, cannot take it: unknown agent: kani; it also carries risk beyond the parent's declared risk.`),
    expect.stringContaining(`"named" was not registered: its assignee, deckhand, cannot take it: unknown agent: deckhand; it also carries risk beyond the parent's declared risk.`),
  ]);
});

it("宛先の question の候補は表示の時点の registry から登録 form と同じ規則で読み、既定 agent を先頭(初期値)に置く —— work を取れない組み込みは外れ、human は保留中の子の review の欄が human で効くときだけ入る。保存しないので registry が変われば変わる(ADR 0459 決定5)", () => {
  const { db, question } = recipientQuestion();
  const flagged = recipientQuestion({ ...SLICE, review_flag: true });

  expect(questionAnnotations(db, question, REGISTRY)).toMatchObject({
    free_text: false,
    recipient: { candidates: ["tako", "deckhand", "human"], description: "Registers it with the assignee you choose." },
  });
  expect(questionAnnotations(flagged.db, flagged.question, REGISTRY).recipient!.candidates).toEqual(["tako", "deckhand"]);
  expect(questionAnnotations(db, question, { ...REGISTRY, registryCandidates: () => ({ ...CANDIDATES, assignees: ["tako", "human"] }) }).recipient!.candidates).toEqual(["tako", "human"]);
});

it("宛先の question の「登録しない」は必ず1行の説明を持つ —— 分解の子なら親を取り直す agent と cancel、review の修理なら reviewer の立て直し、根の配置は根と言い、人間が担う親なら親が本人に残ると言う。他の question は説明を持たない(ADR 0459 決定8)", () => {
  const { db, question } = recipientQuestion();
  expect(questionAnnotations(db, question).option_descriptions).toEqual({
    "Don't register this child": `kani picks up "implement" again and replans without it. It may register the same work again within its own authority — to stop the work, cancel "implement".`,
  });

  const done = seed(db, { type: "work", title: "implement again" });
  markPickedUp(db, done.id, NOW, "kani");
  completeTask(db, done, WORK_COMPLETION, "kani", NOW, "worker");
  const review = listChildren(db, done.id).find((child) => child.type === "review")!;
  markPickedUp(db, review.id, NOW, "same");
  decomposeTask(db, review, { reason: "fix", children: [SLICE] }, "same", NOW, REVIEWER_AUTHORITY_PROFILE, undefined, "worker", REGISTRY);
  const repair = listChildren(db, review.id).find((child) => child.type === "question")!;
  expect(questionAnnotations(db, repair).option_descriptions).toEqual({
    "Don't register this repair": "same replans. Naming anyone other than the executor comes back to you for approval.",
  });
  expect(questionAnnotations(db, review).option_descriptions).toEqual({});

  // 根の配置の承認を、明示した担当が消えた後に通す
  const placing = seed(db, { type: "work", title: "place" });
  markPickedUp(db, placing.id, NOW, "kani");
  decomposeTask(db, placing, { reason: "elsewhere", children: [{ ...SLICE, place_in_workspace: "reef", assignee: "deckhand" }] }, "kani", NOW, undefined, undefined, "worker", { agentRegistered: () => true });
  answerQuestionViaWebui(db, listChildren(db, placing.id)[0]!, ["approve"], NOW, { registry: { agentRegistered: (name) => name === "tako" } });
  const root = listChildren(db, placing.id).find((child) => child.status === "todo")!;
  expect(questionAnnotations(db, root).option_descriptions).toEqual({
    "Don't register this root": `kani picks up "place" again and replans without it. It may register the same work again within its own authority — to stop the work, cancel "place".`,
  });

  const { question: mine } = humanRecipientQuestion();
  expect(questionAnnotations(mine.db, mine.question).option_descriptions).toEqual({
    "Don't register this child": `Registers nothing. "mine" stays with you; you decide what to register next.`,
  });
});

/** 人間が担う親を人間が分解した risk の子(明示した担当 deckhand)の承認を、deckhand が消えた後に通して立った宛先の question。 */
function humanRecipientQuestion() {
  const db = openDb(":memory:");
  const mine = seed(db, { type: "work", title: "mine", assignee: HUMAN_ACTOR_ID });
  humanDecomposeTask(db, mine, { reason: "split", children: [{ ...SLICE, risk_flag: true, assignee: "deckhand" }] }, NOW, "webui", {});
  answerQuestionViaWebui(db, listChildren(db, mine.id)[0]!, ["approve"], NOW, { registry: { agentRegistered: (name) => name === "tako" } });
  return { mine, question: { db, question: listChildren(db, mine.id).find((child) => child.status === "todo")! } };
}

/** `task` を deckhand が spawn したときの盤面の文面の全体(`WorkerSessions` と同じく、先に `worker_spawned` を刻む)。 */
async function proseAtSpawn(db: Db, task: Task): Promise<string> {
  const spawnedEventId = appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at: NOW, payload: WORKER_SPAWNED });
  const verbs = boardVerbsOf(db, task.id);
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
    proxied: [],
    web: { search: false },
    allowedDomains: undefined,
    protectedBranch: "main",
    memory: { section: null },
    material: null,
  }).map((part) => part.text).join("");
}

it("「登録しない」と答えると何も登録されずに答えが残り、親の次の spawn の文面に人間がその子を登録しないと答えた事実が入る(ADR 0459 決定6)", async () => {
  const { db, work, question, works } = recipientQuestion();

  answer(db, question, "Don't register this child");

  expect(works()).toEqual([]);
  expect(getTask(db, question.id)).toMatchObject({ status: "done", question_answer: ["Don't register this child"] });
  const declined = `A human declined to register the child "slice" (question ${question.id}).`;
  expect(await proseAtSpawn(db, work)).toContain(declined);
});

it("人間が担う親の宛先の question に「登録しない」と答えても、親には何も注入しない(ADR 0459 決定6)", async () => {
  const { mine, question } = humanRecipientQuestion();

  answer(question.db, question.question, "Don't register this child");

  expect(await proseAtSpawn(question.db, mine)).not.toContain("declined to register");
});
