import { z } from "zod";
import { requiredTextSchema } from "./required-text-schema.js";

/** 答える項目の宣言1つ(ADR 0551 決定4)。`item` は記録が答える名前、`question` は worker が読む問い。 */
export interface ItemToAnswer {
  item: string;
  question: string;
}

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
const links = {
  answers: z.array(z.string()).optional().describe("The items this record answers, by the names the first call returned. One record may answer several."),
  notes: z.array(z.int()).optional().describe("The event ids of the notes this record comes from, as note returned them."),
};

/** 作業記録の入力(ADR 0551 決定1)。`completion` は必須だが、引数の無い1回目を schema が拒んで見えないように省けると言い、欠けは検査が名指す。 */
export const taskLogShape = {
  facts: z
    .array(z.strictObject({
      name: z.string().optional().describe("A short name you choose, such as f1, so that a decision can point at this fact."),
      fact: text.describe("The fact."),
      ...links,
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
      ...links,
    }))
    .optional()
    .describe("What you decided, one decision per record."),
  findings: z
    .array(z.strictObject({
      finding: text.describe("The problem, and where it is."),
      handling: z.enum(["fixed", "tracked", "left", "not_a_problem"]).describe(
        "What you did with it. fixed: you fixed it in this session. tracked: you left it, and wrote it down in a place where it will be found again. " +
          "left: it is real and you left it as it is. not_a_problem: you looked into it and it is not a problem.",
      ),
      reason: text.optional().describe("Why it is handled that way. Required unless it is tracked."),
      where: text.optional().describe("The place that keeps it: a file in the repository, an issue number, a URL. Required for tracked."),
      ...links,
    }))
    .optional()
    .describe("Problems you found, one problem per record."),
  completion: z
    .strictObject({
      conclusion: text.describe("The result against the completion criteria, in one sentence."),
      checked: z
        .array(z.strictObject({ check: text.describe("What you checked, how, and what came out."), confidence: z.enum(["high", "medium", "low"]).describe("How sure you are of this check.") }))
        .describe("What you checked, one check per entry."),
      not_done: z.array(text).describe("What you did not check, and what the task asked for that is not met, one per entry. Empty if there is nothing."),
      ...links,
    })
    .optional()
    .describe("The result of the task. Required to complete."),
  nothing_to_report: z.array(z.string()).optional().describe("Items you have nothing to report for, by name."),
};
const taskLogSchema = z.strictObject(taskLogShape);

const { completion: _, ...withoutCompletion } = taskLogShape;
/** 完了のほかの verb で session を終えるときの作業記録の入力(ADR 0551 決定3): 完了の記録だけを持たない。 */
export const endingLogShape = withoutCompletion;

/** 作業記録を書いて session を終える verb(spec #5662「session を終える verb」)。 */
export const TASK_LOG_VERBS = ["complete_task", "decompose", "redecompose", "escalate", "declare_premise_breach", "continue_decomposition", "hand_conflict_to_human"] as const;
export type TaskLogVerb = (typeof TASK_LOG_VERBS)[number];

export type TaskLogInput = z.input<typeof taskLogSchema>;
type Parsed = z.output<typeof taskLogSchema>;
type RecordOf<K extends "facts" | "decisions" | "findings"> = NonNullable<Parsed[K]>[number];

/** event が持つ記録(spec #5662「記録」)。決定の `based_on` は、worker が付けた名前を盤面が判明の event の id に置き換えたもの。 */
export type FactRecord = RecordOf<"facts">;
export type DecisionRecord = Omit<RecordOf<"decisions">, "based_on"> & { based_on?: number[] };
export type FindingRecord = RecordOf<"findings">;
type WorkerCompletion = NonNullable<Parsed["completion"]>;
/** 確信度は worker だけが書く。人間には訊かないので、人間の確かめたことには無い(spec #5662「人間の完了と PR」)。 */
export type CompletionRecord = Omit<WorkerCompletion, "checked"> & { checked: Array<{ check: string; confidence?: WorkerCompletion["checked"][number]["confidence"] }> };

/** 検査を通った、完了のほかの verb で終わる session の作業記録。 */
export type EndingLog = Omit<Parsed, "completion">;
/** 検査を通った、完了の作業記録。 */
export type TaskLog = EndingLog & { completion: CompletionRecord };

/** 作業記録の検査が照らすもの。 */
export interface TaskLogContext {
  items: readonly ItemToAnswer[];
  /** 記録が既に示す行為が答えた項目。 */
  answeredByActs: ReadonlySet<string>;
  isOwnNote: (eventId: number) => boolean;
  isAmendableDecision: (eventId: number) => boolean;
}

type Checked<T> = { log: T; violations: [] } | { log?: undefined; violations: [string, ...string[]] };

/** 完了の作業記録の検査。 */
export const checkTaskLog = (input: unknown, context: TaskLogContext): Checked<TaskLog> => check(taskLogSchema, input, context, true);

/** 完了のほかの verb の、自身の欄 `shape` と作業記録の検査。答える項目の漏れは違反にしない(ADR 0551 決定3)。 */
export const checkEndingLog = <Shape extends z.ZodRawShape>(shape: Shape, input: unknown, context: TaskLogContext): Checked<z.output<z.ZodObject<Shape>> & EndingLog> =>
  check(z.strictObject({ ...shape, ...endingLogShape }), input, context, false);

/** 違反は欄の名前つきで全部返す(ADR 0551 決定3)—— 形の違反があっても、名指しと項目の漏れは読める分だけ見る。 */
function check<T>(schema: z.ZodType, input: unknown, { items, answeredByActs, isOwnNote, isAmendableDecision }: TaskLogContext, completes: boolean): Checked<T> {
  const parsed = schema.safeParse(input);
  const out = parsed.error?.issues.map(({ path, message }) => (path.length === 0 ? message : `${fieldName(path)}: ${message}`)) ?? [];

  const raw = object(input);
  const facts = list(raw.facts).map(object);
  const decisions = list(raw.decisions).map(object);
  const findings = list(raw.findings).map(object);
  const names = strings(facts.map(({ name }) => name));
  facts.forEach(({ name }, i) => {
    if (typeof name === "string" && names.indexOf(name) !== names.lastIndexOf(name)) out.push(`facts[${i}].name: ${JSON.stringify(name)} is used for more than one fact`);
  });
  decisions.forEach(({ based_on, amends }, i) => {
    for (const name of strings(list(based_on))) if (!names.includes(name)) out.push(`decisions[${i}].based_on: ${JSON.stringify(name)} is not the name of a fact in this task log`);
    if (Number.isInteger(amends) && !isAmendableDecision(amends as number)) out.push(`decisions[${i}].amends: ${amends} is not the event id of a decision in this task's tree`);
  });
  findings.forEach(({ handling, reason, where }, i) => {
    if (handling === "tracked" && where === undefined) out.push(`findings[${i}].where: required when handling is tracked`);
    if ((handling === "fixed" || handling === "left" || handling === "not_a_problem") && reason === undefined) out.push(`findings[${i}].reason: required when handling is ${handling}`);
  });

  const known = new Set(items.map(({ item }) => item));
  const answered = new Set<string>();
  const records: Array<[string, Record<string, unknown>]> = [
    ...facts.map((record, i): [string, typeof record] => [`facts[${i}]`, record]),
    ...decisions.map((record, i): [string, typeof record] => [`decisions[${i}]`, record]),
    ...findings.map((record, i): [string, typeof record] => [`findings[${i}]`, record]),
    ["completion", object(raw.completion)],
  ];
  for (const [at, { answers, notes }] of records) {
    for (const name of strings(list(answers))) {
      if (known.has(name)) answered.add(name);
      else out.push(`${at}.answers: ${unknownItem(name, items)}`);
    }
    for (const id of list(notes)) if (Number.isInteger(id) && !isOwnNote(id as number)) out.push(`${at}.notes: ${id} is not the event id of a note of this task`);
  }
  const nothing = strings(list(raw.nothing_to_report));
  for (const name of nothing) {
    if (!known.has(name)) out.push(`nothing_to_report: ${unknownItem(name, items)}`);
    else if (answered.has(name)) out.push(`nothing_to_report: ${name} is also answered by a record; keep one`);
  }
  if (completes && raw.completion === undefined) out.push("completion: required to complete the task");
  const open = items.filter(({ item }) => !answered.has(item) && !nothing.includes(item) && !answeredByActs.has(item));
  if (completes && open.length > 0) {
    out.push(`these items have no answer; name each in the answers of a record or in nothing_to_report:${open.map(({ item, question }) => `\n  - ${item}: ${question}`).join("")}`);
  }

  const [first, ...rest] = out;
  if (first !== undefined) return { violations: [first, ...rest] };
  return { log: parsed.data as T, violations: [] };
}

/** 宣言に無い項目の名前を拒む文。worker と人間の完了が同じ文で拒む。 */
export const unknownItem = (name: string, items: readonly ItemToAnswer[]): string => `${JSON.stringify(name)} is not an item of this task; the items are ${items.map(({ item }) => item).join(", ")}`;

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
