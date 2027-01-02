import { z } from "zod";
import { requiredTextSchema } from "./required-text-schema.js";
import type { ReviewStage } from "./tasks.js";

/** 答える項目の宣言1つ(ADR 0551 決定4)。`item` は記録が答える名前、`question` は worker が読む問い。`values` を持つ項目には、記録でなく、項目と同じ名前の
 *  欄にその値の1つで答える。`finding` を持つ項目は修理に渡した指摘1件(その指摘か、それを渡し直した答えの event の id)で、「指摘への答え」で答える(ADR 0557)。
 *  `objection` を持つ項目は修理に渡した異議1件(その event の id)で、「該当なし」とは答えられない。 */
export interface ItemToAnswer {
  item: string;
  question: string;
  values?: readonly string[];
  finding?: number;
  objection?: number;
}

/** 異議1件の答える項目の名前(ADR 0552 決定8)—— 記録の `answers` がこの名前で異議を指し、会話が異議から答えへたどる。 */
export const objectionItemName = (objectionId: number): string => `objection_${objectionId}`;

/** 渡した指摘1件の答える項目の名前。 */
export const findingItemName = (givenId: number): string => `finding_${givenId}`;

/** レビューの初回の、ただ1つの答える項目(spec #5662「答える項目」)。 */
export const NEEDS_REPAIR_ITEM = { item: "needs_repair", question: "Is there anything within this review's scope to repair?", values: ["yes", "no"] } as const satisfies ItemToAnswer;

/** 記憶の書き込みが答えるのはこの問い —— 宣言で差し替えた問いに記憶が答えたかは、盤面には分からない。 */
export const CONSTRAINTS_ITEM: ItemToAnswer = { item: "constraints", question: "Did you find a constraint that later work here has to respect?" };

/** 宣言の無い workspace の work の7つの問い(ADR 0551 決定4・8 —— 開発でしか通じない言い方をしない)。 */
export const ITEMS_TO_ANSWER: readonly ItemToAnswer[] = [
  { item: "verification", question: "What did you check, and how? Did you change anything after checking it, and what have you not checked?" },
  { item: "dead_ends", question: "Did you try something and throw it away? What, and why?" },
  { item: "assumptions", question: "What does the result rest on that you did not verify?" },
  CONSTRAINTS_ITEM,
  { item: "choices", question: "Where did you choose between options that someone else might have chosen differently?" },
  { item: "known_issues", question: "Is there a problem you saw and left, or anything that could mislead later work?" },
  { item: "left_out", question: "What did you leave out on purpose?" },
];

/** 記録の1欄(箇条書きの欄では1項目)の字数の上限(spec #5662「記録」)。 */
const TEXT_LIMIT = 200;
export const logTextSchema = requiredTextSchema.superRefine((value, ctx) => {
  const size = [...value].length;
  if (size > TEXT_LIMIT) ctx.addIssue({ code: "custom", message: `${size} characters; at most ${TEXT_LIMIT} fit. Split it into records or shorten it.` });
});
const text = logTextSchema;
const notes = z.array(z.int()).optional().describe("The event ids of the notes this record comes from, as note returned them.");
/** `given` は、その task に渡された指摘があるか —— あれば、`answers` はその項目を受け取らない(ADR 0557 決定2)。 */
const links = (given: boolean) => ({
  answers: z.array(z.string()).optional().describe(
    `The items this record answers, by the names the first call returned${given ? ", except an item about a finding, which only finding_answers takes" : ""}. One record may answer several.`,
  ),
  notes,
});

const where = text.optional().describe("The place that keeps it: a file in the repository, an issue number, a URL. Required for tracked.");
/** 指摘の、扱いによらない欄。 */
const findingFields = (given: boolean) => ({ finding: text.describe("The problem, and where it is."), where, ...links(given) });

const workHandling = z.enum(["fixed", "tracked", "left", "not_a_problem"]).describe(
  "What you did with it. fixed: you fixed it in this session. tracked: you left it, and wrote it down in a place where it will be found again. " +
    "left: it is real and you left it as it is. not_a_problem: you looked into it and it is not a problem.",
);
const findingsDescription = (given: boolean) =>
  `Problems you found, one problem per record.${given ? " A finding you were given is not one of them: it is answered in finding_answers." : ""}`;

/** 作業記録の入力(ADR 0551 決定1)。`completion` は必須だが、引数の無い1回目を schema が拒んで見えないように省けると言い、欠けは検査が名指す。 */
const workLogShape = (given: boolean) => ({
  facts: z
    .array(z.strictObject({
      name: z.string().optional().describe("A short name you choose, such as f1, so that a decision can point at this fact."),
      fact: text.describe("The fact."),
      ...links(given),
    }))
    .optional()
    .describe("What you found out, one fact per record: what a decision rests on, or what a later reader needs."),
  decisions: z
    .array(z.strictObject({
      decision: text.describe("What you decided."),
      why: text.describe("Why."),
      based_on: z.array(z.string()).optional().describe("The names of the facts in this task log that the decision rests on."),
      rejected: z.array(z.strictObject({ option: text.describe("The option."), why: text.describe("Why you turned it down.") })).optional().describe("The options you turned down, if any."),
      caution: text.optional().describe("What a reader must watch out for because of this decision, if anything. Say here when it departs from what the task or a rule of the workspace says."),
      amends: z.int().optional().describe("The event id of the earlier decision this one changes, if it changes one."),
      ...links(given),
    }))
    .optional()
    .describe("What you decided, one decision per record."),
  findings: z
    .array(z.strictObject({
      ...findingFields(given),
      handling: workHandling,
      reason: text.optional().describe("Why it is handled that way. Required unless it is tracked."),
    }))
    .optional()
    .describe(findingsDescription(given)),
  completion: z
    .strictObject({
      conclusion: text.describe("The result against the completion criteria, in one sentence."),
      checked: z
        .array(z.strictObject({ check: text.describe("What you checked, how, and what came out."), confidence: z.enum(["high", "medium", "low"]).describe("How sure you are of this check.") }))
        .describe("What you checked, one check per entry."),
      not_done: z.array(text).describe("What you did not check, and what the task asked for that is not met, one per entry. Empty if there is nothing."),
      ...links(given),
    })
    .optional()
    .describe("The result of the task. Required to complete."),
  nothing_to_report: z.array(z.string()).optional().describe("Items you have nothing to report for, by name."),
});

/** レビューの作業記録に、段階と呼んだ verb が許すもの(spec #5662「答える項目」「分解と修理」)。 */
export interface ReviewLogRules {
  /** 修理子が未決着の review は session を持たないので、その段階は来ない。 */
  stage: ReviewStage | "repair_unsettled";
  /** 扱い「直す」: `filed` はこの呼び出しが修理を立てる、`recorded` は記録だけ残せる、`refused` は選べない理由。 */
  repair: "filed" | "recorded" | { refused: string };
  /** 直すものがあるとき、完了でなく呼ぶ分解の verb。分解の verb を持たない review(ADR 0301 と、修理が2回に達した review)には無い。 */
  repairVerb?: "decompose" | "redecompose";
}

/** レビューの指摘の扱いの、worker が読む意味(ADR 0551 決定6)。 */
const REVIEW_HANDLINGS = {
  repair: "repair: it goes to the repair task.",
  fixed: "fixed: the repair fixed it.",
  tracked: "tracked: it is written down in a place where it will be found again.",
  left: "left: it is real and stays as it is.",
  not_a_problem: "not_a_problem: you looked into it and it is not a problem.",
};
export type Handling = keyof typeof REVIEW_HANDLINGS;

/** レビューの指摘と、指摘への答えが共有する欄。「直す」を選べないときは `repair_instruction` が無い。 */
function reviewHandling({ stage, repair }: ReviewLogRules) {
  const refused = typeof repair === "object" ? repair.refused : undefined;
  const repairSettled = stage === "inspection" || stage === "settled_without_completing";
  const handlings = (Object.keys(REVIEW_HANDLINGS) as Handling[]).filter((handling) => (handling === "repair" ? refused === undefined : handling !== "fixed" || repairSettled));
  return {
    handling: z
      .enum(handlings, { error: ({ input }) => (input === "repair" ? refused : undefined) })
      .describe(`What happens to it. ${handlings.map((handling) => REVIEW_HANDLINGS[handling]).join(" ")}`),
    ...(refused === undefined && {
      repair_instruction: requiredTextSchema.optional().describe(
        "Only for repair, and required there: the place to fix, named so that it can be opened and found, and what must be true for it to count as fixed. " +
          "The worker who repairs it reads this. No length limit.",
      ),
    }),
  };
}

function reviewFindings(review: ReviewLogRules, given: boolean) {
  const { handling, ...instruction } = reviewHandling(review);
  return z
    .array(z.strictObject({
      ...findingFields(given),
      handling,
      reason: text.optional().describe(`Why it is handled that way. Required unless it is ${instruction.repair_instruction ? "repair or " : ""}tracked.`),
      ...instruction,
    }))
    .optional()
    .describe(findingsDescription(given));
}

/** 渡された指摘への答え(ADR 0557 決定1・2)。指摘の文の欄は無い —— 読み手には盤面が添える。 */
function findingAnswers(review?: ReviewLogRules) {
  const { handling, ...instruction }: { handling: z.ZodType; repair_instruction?: z.ZodType } = review ? reviewHandling(review) : { handling: workHandling };
  return z
    .array(z.strictObject({
      item: z.string().describe("The item of the finding you answer, by the name the first call returned."),
      handling,
      reason: text.optional().describe(`Why it is handled that way${instruction.repair_instruction ? "; for repair, why it still needs repair" : ""}. Required unless it is tracked.`),
      where,
      ...instruction,
      notes,
    }))
    .optional()
    .describe("Your answers to the findings you were given, one record for each finding you answer. The board shows the finding's text with the answer, so do not write it again.");
}

/** 作業記録の入力の欄。`review` はレビューの task のときだけ。「指摘への答え」の欄は、`items` に渡された指摘があるときだけ。 */
export function taskLogShape(review?: ReviewLogRules, items: readonly ItemToAnswer[] = []): z.ZodRawShape {
  const given = items.some(({ finding }) => finding !== undefined);
  return {
    ...workLogShape(given),
    ...(review && { findings: reviewFindings(review, given) }),
    ...(given && { finding_answers: findingAnswers(review) }),
    ...(review?.stage === "first" && { [NEEDS_REPAIR_ITEM.item]: z.enum(NEEDS_REPAIR_ITEM.values).optional().describe(`${NEEDS_REPAIR_ITEM.question} Required to complete.`) }),
  };
}

/** 完了のほかの verb で session を終えるときの作業記録の入力(ADR 0551 決定3): 完了の記録だけを持たない。 */
export function endingLogShape(review?: ReviewLogRules, items: readonly ItemToAnswer[] = []): z.ZodRawShape {
  const { completion: _, ...shape } = taskLogShape(review, items);
  return shape;
}

/** 作業記録を書いて session を終える verb(spec #5662「session を終える verb」)。 */
export const TASK_LOG_VERBS = ["complete_task", "decompose", "redecompose", "escalate", "declare_premise_breach", "continue_decomposition", "hand_conflict_to_human"] as const;
export type TaskLogVerb = (typeof TASK_LOG_VERBS)[number];

type WorkLog = z.output<z.ZodObject<ReturnType<typeof workLogShape>>>;
/** 作業記録の入力。work とレビューのどちらの分も受ける型で、どれを受けるかは検査が task ごとに決める。 */
export interface TaskLogInput extends Omit<WorkLog, "findings"> {
  findings?: FindingRecord[];
  finding_answers?: Array<Omit<FindingAnswerRecord, "answered"> & { item: string }>;
  needs_repair?: (typeof NEEDS_REPAIR_ITEM.values)[number];
}
type RecordOf<K extends "facts" | "decisions" | "findings"> = NonNullable<WorkLog[K]>[number];

/** event が持つ記録(spec #5662「記録」)。決定の `based_on` は、worker が付けた名前を盤面が判明の event の id に置き換えたもの。 */
export type FactRecord = RecordOf<"facts">;
export type DecisionRecord = Omit<RecordOf<"decisions">, "based_on"> & { based_on?: number[] };
/** `repair` と `repair_instruction` はレビューの指摘だけが持つ。 */
export type FindingRecord = Omit<RecordOf<"findings">, "handling"> & { handling: Handling; repair_instruction?: string };
/** 渡された指摘1件への答え(ADR 0557 決定1)。`answered` は渡された記録の event の id —— 指摘か、それを次の修理へ渡し直した前の答え。最初の指摘へは `firstFinding` がたどる。 */
export type FindingAnswerRecord = Omit<FindingRecord, "finding" | "answers"> & { answered: number };
/** 読み手に届く、指摘への答え: 渡された記録の id の代わりに、最初の指摘の id と文を持つ(ADR 0557 決定3)。 */
export type AnswerWithFinding = { answered_finding: { id: number; finding: string } } & Omit<FindingAnswerRecord, "answered">;
type WorkerCompletion = NonNullable<WorkLog["completion"]>;
/** 確信度は worker だけが書く。人間には訊かないので、人間の確かめたことには無い(spec #5662「人間の完了と PR」)。 */
export type CompletionRecord = Omit<WorkerCompletion, "checked"> & { checked: Array<{ check: string; confidence?: WorkerCompletion["checked"][number]["confidence"] }> };

/** 検査を通った、完了のほかの verb で終わる session の作業記録。指摘への答えは、項目の名前でなく渡された記録を指す。 */
export type EndingLog = Omit<TaskLogInput, "completion" | "finding_answers"> & { finding_answers?: FindingAnswerRecord[] };
/** 検査を通った、完了の作業記録。 */
export type TaskLog = EndingLog & { completion: CompletionRecord };

/** 作業記録の検査が照らすもの。 */
export interface TaskLogContext {
  items: readonly ItemToAnswer[];
  /** 記録が既に示す行為が答えた項目。 */
  answeredByActs: ReadonlySet<string>;
  isOwnNote: (eventId: number) => boolean;
  isAmendableDecision: (eventId: number) => boolean;
  /** レビューの task のときだけ。 */
  review?: ReviewLogRules;
}

type Checked<T> = { log: T; violations: [] } | { log?: undefined; violations: [string, ...string[]] };

/** 完了の作業記録の検査。 */
export const checkTaskLog = (input: unknown, context: TaskLogContext): Checked<TaskLog> => check(z.strictObject(taskLogShape(context.review, context.items)), input, context, true);

/** 完了のほかの verb の、自身の欄 `shape` と作業記録の検査。答える項目の漏れは違反にしない(ADR 0551 決定3)。 */
export const checkEndingLog = <Shape extends z.ZodRawShape>(shape: Shape, input: unknown, context: TaskLogContext): Checked<z.output<z.ZodObject<Shape>> & EndingLog> =>
  check(z.strictObject({ ...shape, ...endingLogShape(context.review, context.items) }), input, context, false);

/** 扱いを持つ記録1件: 欄の名前と中身と、指摘への答えか。 */
type HandlingToCheck = { at: string; record: Record<string, unknown>; answersFinding: boolean };

/** レビューの指摘・指摘への答えと、「直すものがあるか」の答えの食い違い(spec #5662「答える項目」「分解と修理」)。 */
function reviewViolations({ stage, repair, repairVerb }: ReviewLogRules, needsRepair: unknown, handled: readonly HandlingToCheck[], givenFindings: boolean, completes: boolean): string[] {
  const out: string[] = [];
  const toRepair = handled.filter(({ record }) => record.handling === "repair");
  if (typeof repair === "string") {
    for (const { at, record, answersFinding } of toRepair) {
      if (answersFinding && record.reason === undefined) out.push(`${at}.reason: required when handling is repair`);
      if (record.repair_instruction === undefined) out.push(`${at}.repair_instruction: required when handling is repair`);
    }
    for (const { at, record } of handled) if (record.handling !== "repair" && record.repair_instruction !== undefined) out.push(`${at}.repair_instruction: only for handling repair`);
  }
  if (repair === "filed" && toRepair.length === 0) {
    out.push(givenFindings
      ? "finding_answers or findings: at least one record with handling repair is required, because the board writes the repair task from those records"
      : "findings: at least one finding with handling repair is required, because the board writes the repair task from those findings");
  }
  if (needsRepair === "no" && toRepair.length > 0) out.push(`needs_repair: "no" contradicts ${toRepair.map(({ at }) => at).join(", ")}, whose handling is repair`);
  if (completes && needsRepair === "yes" && repairVerb !== undefined) {
    out.push(`needs_repair: "yes" does not complete the review; call ${repairVerb} instead, with handling repair on each finding to repair, and the board files one repair task from them`);
  }
  // spec #5662: 修理を立てられないレビューは、残る指摘に別で追うか残すかを付ける —— 無ければ、何を直すべきかがどこにも残らない
  if (completes && needsRepair === "yes" && stage === "first" && repairVerb === undefined && !handled.some(({ record }) => record.handling === "tracked" || record.handling === "left")) {
    out.push('needs_repair: "yes" requires at least one finding with handling tracked or left, so that what needs repair is recorded');
  }
  return out;
}

/** 違反は欄の名前つきで全部返す(ADR 0551 決定3)—— 形の違反があっても、名指しと項目の漏れは読める分だけ見る。 */
function check<T>(schema: z.ZodType, input: unknown, { items, answeredByActs, isOwnNote, isAmendableDecision, review }: TaskLogContext, completes: boolean): Checked<T> {
  const parsed = schema.safeParse(input);
  const out = parsed.error?.issues.map(({ path, message }) => (path.length === 0 ? message : `${fieldName(path)}: ${message}`)) ?? [];

  const raw = object(input);
  const facts = list(raw.facts).map(object);
  const decisions = list(raw.decisions).map(object);
  const findings = list(raw.findings).map(object);
  const handled: HandlingToCheck[] = [
    ...findings.map((record, i) => ({ at: `findings[${i}]`, record, answersFinding: false })),
    ...list(raw.finding_answers).map((record, i) => ({ at: `finding_answers[${i}]`, record: object(record), answersFinding: true })),
  ];
  const names = strings(facts.map(({ name }) => name));
  facts.forEach(({ name }, i) => {
    if (typeof name === "string" && names.indexOf(name) !== names.lastIndexOf(name)) out.push(`facts[${i}].name: ${JSON.stringify(name)} is used for more than one fact`);
  });
  decisions.forEach(({ based_on, amends }, i) => {
    for (const name of strings(list(based_on))) if (!names.includes(name)) out.push(`decisions[${i}].based_on: ${JSON.stringify(name)} is not the name of a fact in this task log`);
    if (Number.isInteger(amends) && !isAmendableDecision(amends as number)) out.push(`decisions[${i}].amends: ${amends} is not the event id of a decision in this task's tree`);
  });
  const givenFindings = new Map(items.flatMap(({ item, finding }) => (finding === undefined ? [] : [[item, finding] as const])));
  for (const { at, record: { handling, reason, where } } of handled) {
    if (handling === "tracked" && where === undefined) out.push(`${at}.where: required when handling is tracked`);
    if ((handling === "fixed" || handling === "left" || handling === "not_a_problem") && reason === undefined) out.push(`${at}.reason: required when handling is ${handling}`);
  }
  if (review) out.push(...reviewViolations(review, raw.needs_repair, handled, givenFindings.size > 0, completes));

  const known = new Set(items.map(({ item }) => item));
  const givenObjections = new Set(items.flatMap(({ item, objection }) => (objection === undefined ? [] : [item])));
  const answered = new Set<string>();
  // ADR 0557 決定1・2: 渡された指摘には「指摘への答え」でだけ、1件に1つずつ答える。渡された指摘が無ければ、欄ごと schema が拒む
  const isGiven = (name: string) => `${name} is a finding you were given; answer it with a record in finding_answers that names it in item`;
  // 渡された指摘は、`answers` にも `nothing_to_report` にも書けない
  const unknown = (name: string) => {
    if (givenFindings.size === 0) return unknownItem(name, items);
    const taken = items.flatMap(({ item }) => (givenFindings.has(item) ? [] : [item]));
    return `${JSON.stringify(name)} is not an item that answers and nothing_to_report take; ${taken.length > 0 ? `they take ${taken.join(", ")}, and ` : ""}a finding you were given is answered in finding_answers`;
  };
  const answeredAt = new Map<string, string>();
  for (const { at, record: { item }, answersFinding } of handled) {
    if (!answersFinding || givenFindings.size === 0 || typeof item !== "string") continue;
    const first = answeredAt.get(item);
    if (!givenFindings.has(item)) out.push(`${at}.item: ${JSON.stringify(item)} is not a finding you were given; they are ${[...givenFindings.keys()].join(", ")}`);
    else if (first !== undefined) out.push(`${at}.item: ${item} already has an answer in ${first}; keep one`);
    else answeredAt.set(item, at);
  }
  const records: Array<[string, Record<string, unknown>]> = [
    ...facts.map((record, i): [string, typeof record] => [`facts[${i}]`, record]),
    ...decisions.map((record, i): [string, typeof record] => [`decisions[${i}]`, record]),
    ...handled.map(({ at, record }): [string, typeof record] => [at, record]),
    ["completion", object(raw.completion)],
  ];
  for (const [at, { answers, notes }] of records) {
    for (const name of strings(list(answers))) {
      if (givenFindings.has(name)) out.push(`${at}.answers: ${isGiven(name)}`);
      else if (known.has(name)) answered.add(name);
      else out.push(`${at}.answers: ${unknown(name)}`);
    }
    for (const id of list(notes)) if (Number.isInteger(id) && !isOwnNote(id as number)) out.push(`${at}.notes: ${id} is not the event id of a note of this task`);
  }
  const nothing = strings(list(raw.nothing_to_report));
  for (const name of nothing) {
    if (!known.has(name)) out.push(`nothing_to_report: ${unknown(name)}`);
    else if (givenFindings.has(name)) out.push(`nothing_to_report: ${isGiven(name)}`);
    else if (givenObjections.has(name)) out.push(`nothing_to_report: ${name} is an objection; answer it with a record`);
    else if (answered.has(name)) out.push(`nothing_to_report: ${name} is also answered by a record; keep one`);
  }
  if (completes && raw.completion === undefined) out.push("completion: required to complete the task");
  for (const { item, question, values } of items) {
    if (completes && values && raw[item] === undefined) out.push(`${item}: required to complete; pass ${values.map((value) => JSON.stringify(value)).join(" or ")}. ${question}`);
  }
  const open = items.filter(({ item, values }) => !values && !answered.has(item) && !answeredAt.has(item) && !nothing.includes(item) && !answeredByActs.has(item));
  const unanswered = (what: string, group: readonly ItemToAnswer[]) => {
    if (completes && group.length > 0) out.push(`${what}:${group.map(({ item, question }) => `\n  - ${item}: ${question}`).join("")}`);
  };
  unanswered("these items have no answer; name each in the answers of a record or in nothing_to_report", open.filter(({ item }) => !givenFindings.has(item) && !givenObjections.has(item)));
  unanswered("these findings have no answer; answer each with a record in finding_answers", open.filter(({ item }) => givenFindings.has(item)));
  unanswered("these objections have no answer; name each in the answers of a record", open.filter(({ item }) => givenObjections.has(item)));

  const [first, ...rest] = out;
  if (first !== undefined) return { violations: [first, ...rest] };
  const { finding_answers, ...log } = parsed.data as { finding_answers?: NonNullable<TaskLogInput["finding_answers"]> };
  return { log: { ...log, ...(finding_answers && { finding_answers: finding_answers.map(({ item, ...answer }) => ({ answered: givenFindings.get(item)!, ...answer })) }) } as T, violations: [] };
}

/** 宣言に無い項目の名前を拒む文。worker と人間の完了が同じ文で拒む。 */
export const unknownItem = (name: string, items: readonly ItemToAnswer[]): string => `${JSON.stringify(name)} is not an item of this task; ${items.length === 0 ? "it has none to answer now" : `the items are ${items.map(({ item }) => item).join(", ")}`}`;

const fieldName = (path: readonly PropertyKey[]) => path.map((key, i) => (typeof key === "number" ? `[${key}]` : `${i > 0 ? "." : ""}${String(key)}`)).join("");
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const object = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const strings = (values: unknown[]) => values.filter((value): value is string => typeof value === "string");

/** 判明と決定を event に書く順(spec #5662「記録」: 表示する順)—— 決定の直前に、それが基づく判明でまだ出ていないもの。どの決定も指さない判明は先頭。 */
export function displayOrder({ facts = [], decisions = [] }: EndingLog): Array<{ fact: FactRecord } | { decision: RecordOf<"decisions"> }> {
  const pointedAt = new Set(decisions.flatMap(({ based_on = [] }) => based_on));
  const written = new Set<string>();
  return [
    ...facts.filter(({ name }) => name === undefined || !pointedAt.has(name)).map((fact) => ({ fact })),
    ...decisions.flatMap((decision) => [
      ...facts.filter(({ name }) => name !== undefined && decision.based_on?.includes(name) && !written.has(name) && written.add(name)).map((fact) => ({ fact })),
      { decision },
    ]),
  ];
}
