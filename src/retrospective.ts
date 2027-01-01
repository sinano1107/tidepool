import { z } from "zod";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID, isNonAgentActorId } from "./actor-id.js";
import { type AllocationClient, type AllocationTarget, allocationInput, allocationTargets } from "./allocation-review.js";
import { type BoardCallAnswer, type BoardCallSetting, type QuarantinableBoardCallUse, recordedAnswer } from "./board-call-usage.js";
import { BOARD_TEXT_PARTS, type RecordedDefinition, recordedDefinition } from "./board-prose.js";
import { BOARD_TERMS } from "./board-terms.js";
import type { Cause } from "./cause.js";
import { quarantineBoardCallRefusal } from "./cli-auth.js";
import { completionReportRecords } from "./completion-records.js";
import type { Db } from "./db.js";
import { type Declarations, declaredSight, taskRecordOf } from "./declarations.js";
import { DomainError } from "./domain-error.js";
import {
  type Attribution,
  type AttributionRound,
  appendEvent,
  bundleName,
  currentAttributions,
  decidedAt,
  type EventOrigin,
  type EventPayload,
  type EventRow,
  type EventRowOf,
  getEvent,
  isObjectableEntry,
  isWorkerEvent,
  latestEventOfTask,
  listEvents,
  listEventsOfKinds,
  type ObjectableEntry,
  objectionBundles,
  rcaMaterialAnchors,
  sessionOf,
  sessionSpawnOf,
  stopJudgments,
} from "./events.js";
import { type ExecutionSettingRow, readExecutionSettings } from "./execution-setting.js";
import { createBehaviorCandidate, currentDeclarations, listMemoryEntries, type MemoryWriteDeps, memoryIndex, memoryScope, memoryWriteDeps, recordKnowledge, requireDecision } from "./memory.js";
import { type Episode, type FollowedSkill, listEpisodes, projectionPending, projectSession, readPulls, readsWholeSession, skillsFollowed } from "./precedent.js";
import type { ProcessContainers } from "./process-container.js";
import { normalizeText, whyBlank } from "./required-text.js";
import { COMMITS_NULL, sessionCommits } from "./session-commits.js";
import { describeRows, type LogRow, logRow, logRows, rowText, sessionLogRows, sessionNoteRows, taskLogRows, withoutNotes } from "./task-log-rows.js";
import { isSettled } from "./task-status.js";
import { finishTask, getTask, getTextAuthor, humanStopReason, isRca, lineageSubjectOf, listChildren, repairChildren, resolvedStopReason, type Task } from "./tasks.js";
import { boardCallRow } from "./throttle.js";
import { TranscriptStore } from "./transcript-store.js";
import { entryObjections, listObjectedEntries, objectionsById, RCA_CAUSES, recordInitialAttributionFailure, registerRcaReview, requireLogEntry } from "./triage.js";
import { type WorkspaceConfig, type WorkspaceResolver } from "./workspace.js";

/** Board call に渡す入力(ADR 0115 決定2): 異議されたエントリ本文・その steering 列・
 *  当時の作業記録(異議されたタスクの記録1件ずつと、1行のまま残る行)。agent
 *  定義本文・model 名・価格は渡さない —— 判断に要らず、配分評価の線と同じ。
 *  `entry_id` は Fake が entry ごとに応答を引く鍵で、model に意味は無い。`entry` と `task_log` は同じ `LogRow` の行で、`notes` と
 *  `commits` は異議されたエントリの session のメモの全部と commit の題(ADR 0551 決定5)、`actor` は裁く行を書いた actor(ADR 0322 決定5 / 追記)。
 *  `rca_findings` は第2回(#575)だけが足す: その異議群を覆う RCA 子(self / auditor、ADR 0171 決定2)ごとの記録と
 *  完了 result(`RcaFinding`)。`memory_read` は worker がその decision の前に読んだ記憶(ADR 0166 決定2)。
 *  `human_stop` は同じ session の人間の停止と生で解いた理由。作業記録の切れ目では切らない(ADR 0308)。
 *  `written` は記憶の書き込みの行だけが持つ: 書いたエントリの本文、無効化なら落とした本文(ADR 0252 決定4)。
 *  `agent_definition` は異議された entry の session の spawn で記録した当時版の部分で、記録が読めなければ null(ADR 0291 決定2 /
 *  ADR 0314 決定1・3)。`board_text` は同じ記録の盤面の文(doctrine / protocol / Interview の規律 / 指示の file)の text の列で、記録が無ければ空(ADR 0314 決定4)。
 *  `workspace_instructions` は同じ記録の workspace が持つ指示の部分の逐語(ADR 0326 追記 / ADR 0448 決定6)。
 *  `task` は同じ記録の `user`(spawn で渡した task の文面)の逐語で、記録が読めなければ null(ADR 0320 決定3)。 */
export interface AttributionInput {
  entry_id: number;
  entry: LogRow;
  actor: string;
  steering: string[];
  task_log: LogRow[];
  notes: Array<{ id: number; note: string }>;
  commits: string[] | null;
  memory_read: Array<{ id: number; kind: string; title: string; text: string }>;
  agent_definition: AgentDefinitionThen | null;
  board_text: string[];
  workspace_instructions?: string;
  task: string | null;
  skills: SkillScopes | null;
  skills_followed: FollowedSkill[] | null;
  human_stop?: { reason: string };
  written?: AttributionInput["memory_read"];
  rca_findings?: RcaFinding[];
}

/** その session の worker が見て許された skill を持ち主で分けた集合(ADR 0325 決定2)。 */
interface SkillScopes {
  workspace: string[];
  host: string[];
}

/** RCA 子1つの所見(ADR 0322 決定5 / 追記): 判事は `review` と `actor` で出所と当事者を引く。self の actor は登録時の assignee
 *  (材料 session の worker)で、auditor の所見は actor を持たない(ADR 0432 決定4、#3937)。 */
export type RcaFinding = { review: "self"; task_id: string; actor: string; entries: LogRow[] } | { review: "auditor"; task_id: string; entries: LogRow[] };

/** union の要素のどれかが持つ欄 —— union の keyof は全要素に共通の欄だけを返し、片方にだけ足した欄を record の検査から漏らす。 */
type KeyOfEither<T> = T extends unknown ? keyof T : never;

/** RCA の所見の欄(ADR 0324 決定1・4)。`review` の文は値ごとに `RCA_REVIEWS` が持ち、`actor` の文は self の文の中に置く —— actor を
 *  持つのは self の所見だけなので、`RCA_FINDINGS_RULE` の文のまま切り出す。 */
const RCA_FINDING_FIELDS = {
  task_id: "task_id is the review's own task id",
  actor: "actor names that worker",
  entries: "entries are the rows of the review's log",
} satisfies Record<Exclude<KeyOfEither<RcaFinding>, "review">, string>;

const RCA_REVIEWS = {
  self: `self when the review was assigned to the worker who made the decisions under review — its own account of why it decided, and ${RCA_FINDING_FIELDS.actor}`,
  auditor: "auditor when it was assigned not to that worker but to the board's reviewer role — an outside account",
} satisfies Record<RcaFinding["review"], string>;

/** 異議の帰責と起草の prompt が `human_stop` に添える文(ADR 0308 決定1): 「要らなくなった」類の理由は異議の cause に使わない。
 *  理由 question の選択肢の文言ではなく類で書く —— 選択肢は消える(ADR 0310 決定7)。 */
export const OBJECTION_HUMAN_STOP_RULE =
  "When present, human_stop is the human's account of why they stopped the session; a reason saying the work is no " +
  "longer needed is not a cause of the objection, and leave an unanswered reason unanswered.";

/** 異議の帰責と起草の prompt が `written` に添える文(ADR 0252 決定4): 記憶の書き込みの行だけが持つ欄の読み方。 */
export const OBJECTION_WRITTEN_RULE =
  "When the input carries written, the objected entry is a memory write the worker applied directly: written holds the memory " +
  "entries it wrote, or for an invalidation the memory entries it dropped, and memory_read is what it read before that write.";

/** 帰責と起草の prompt が第2回の `rca_findings` に添える文(ADR 0322 決定5 / 追記): `review` は当事者レビューか独立レビューか
 *  (GLOSSARY.md「Review」)、`actor` は self の当事者。読み手は盤面の語(Auditor・独立レビュー)を渡されないので、盤面が持つ事実
 *  —— 誰に割り当てたか —— で書く(Auditor の解決先が executor 自身でも割り当ては役割のまま)。どちらをどう重く読むかは書かない
 *  —— 決めた ADR が無い(#2675 / ADR 0324 決定4)。文は欄ごとに `RCA_FINDING_FIELDS` から、`review` は値ごとに
 *  `RCA_REVIEWS` から組み、入力が持つ値の文だけを出す(ADR 0432 決定4)。 */
export const RCA_FINDINGS_RULE = (input: ExplainedInput) => {
  const reviews = explain(input, { self_review: RCA_REVIEWS.self, auditor_review: RCA_REVIEWS.auditor });
  return `rca_findings holds one object per root-cause review: ${listed("review is ", [reviews.self_review, reviews.auditor_review], " — or ", "; ")}${RCA_FINDING_FIELDS.entries}.`;
};

/** ADR 0324 決定1: 欄の説明の名前は引用のため残す。 */
const OBJECTION_ACTOR_RULE = "The top-level actor is who wrote the objected entry.";

/** 停止の帰責の Board call に渡す入力(ADR 0310 決定2): 異議の入力の兄弟で、entry と steering を持たない。`human_stop` は人間の証言
 *  (history と同じ読み口)、`task_log` は止められた session の窓の記録の全体(切れ目無し —— 作業記録は session の終わりに
 *  書くので、普通は空)、`notes` と `commits` は異議と同じ、`memory_read` と spawn の文の欄も異議と同じ数え方(停止より前の pull)。`actions` は Episode の行動列と、判断の行とメモの位置の印で、Episode が無い・読めない session は null。
 *  `rca_findings` は第2回だけが足す: その停止を材料にした RCA 子(self / auditor)の記録(ADR 0310 決定4)。 */
export interface StopAttributionInput {
  human_stop: { reason: string };
  task_log: LogRow[];
  notes: AttributionInput["notes"];
  commits: AttributionInput["commits"];
  memory_read: AttributionInput["memory_read"];
  agent_definition: AgentDefinitionThen | null;
  board_text: string[];
  workspace_instructions?: string;
  task: string | null;
  skills: SkillScopes | null;
  skills_followed: FollowedSkill[] | null;
  actions: {
    calls: Array<{ index: number; tool: string; args: string | null; failed: boolean }>;
    decisions: Array<{ id: number; position: number | null }>;
    notes: Array<{ id: number; position: number | null }>;
  } | null;
  rca_findings?: RcaFinding[];
}

/** 4本の prompt が説明する入力(起草は INDEX を足し、メモと commit を持たない)。 */
type ExplainedInput = (AttributionInput | StopAttributionInput | BehaviorDraftInput | StopBehaviorDraftInput) & { index?: string | null };

/** 作業記録の決定と指摘 —— 決めた時点を、指すメモが言う行(`decidedAt`)。1行のまま残る行は、書いた時点が決めた時点である。 */
const datedByNotes = (row: LogRow) => "decision" in row || "finding" in row;

/** ADR 0432 決定4: 一部の入力にしか要らない説明は、入力がその値を持つときだけ出す。どの値で出すかはこの表1か所に置き、欄の record も
 *  4本の prompt も `explain` で引く。 */
const HOLDS = {
  written: (i) => "written" in i && i.written !== undefined,
  workspace_instructions: (i) => i.workspace_instructions !== undefined,
  human_stop: (i) => i.human_stop !== undefined,
  rca_findings: (i) => i.rca_findings !== undefined,
  self_review: (i) => i.rca_findings?.some((r) => r.review === "self") ?? false,
  auditor_review: (i) => i.rca_findings?.some((r) => r.review === "auditor") ?? false,
  memory_empty: (i) => i.memory_read.length === 0,
  task_null: (i) => i.task === null,
  agent_definition_null: (i) => i.agent_definition === null,
  board_code: (i) => i.agent_definition?.builtin === true || ["reviewer", "repair"].includes(i.agent_definition?.authority?.source ?? ""),
  authority_null: (i) => i.agent_definition?.authority === null,
  roster_null: (i) => i.agent_definition?.roster === null,
  profile: (i) => i.agent_definition?.authority?.source === "profile",
  // skills と skills_followed は同じ記録から組むので、null も揃う(`skillFields`)
  skills_null: (i) => i.skills === null || i.skills_followed === null,
  skill_position_null: (i) => i.skills_followed?.some((s) => s.position === null) ?? false,
  // ADR 0432 決定4: Harness ごとの文は行の出所の tool の値で選ぶ —— Harness の語は読み手に定義が無く(ADR 0324 決定3)、入力に Harness の
  // 欄は置かない(ADR 0340 決定2)
  skill_tool: (i) => i.skills_followed?.some((s) => s.tool === "Skill") ?? false,
  command_tool: (i) => i.skills_followed?.some((s) => s.tool === "command_execution") ?? false,
  skill_text_null: (i) => i.skills_followed?.some((s) => s.text === null) ?? false,
  notes: (i) => "notes" in i && i.notes.length > 0,
  commits_null: (i) => "commits" in i && i.commits === null,
  entry_dated_by_notes: (i) => "entry" in i && datedByNotes(i.entry),
  log_dated_by_notes: (i) => i.task_log.some(datedByNotes),
  actions_null: (i) => "actions" in i && i.actions === null,
  decision_position_null: (i) => "actions" in i && (i.actions?.decisions.some((d) => d.position === null) ?? false),
  note_position_null: (i) => "actions" in i && i.actions !== null && "notes" in i.actions && i.actions.notes.some((n) => n.position === null),
  index: (i) => typeof i.index === "string",
  index_null: (i) => i.index === null,
} satisfies Record<string, (input: ExplainedInput) => boolean>;

/** 条件ごとの文のうち、入力が条件を満たすものはそのまま、満たさないものは空文字にして返す。文は前の文との区切りを自分で持つ。 */
export const explain = <K extends keyof typeof HOLDS>(input: ExplainedInput, sentences: Record<K, string>) =>
  Object.fromEntries(Object.entries<string>(sentences).map(([k, s]) => [k, HOLDS[k as K](input) ? s : ""])) as Record<K, string>;

/** 出た文だけを `sep` で繋いで前後を添える —— 1つも出なければ前後ごと出さない。 */
const listed = (head: string, sentences: string[], sep: string, tail = "") => {
  const held = sentences.filter(Boolean);
  return held.length === 0 ? "" : `${head}${held.join(sep)}${tail}`;
};

/** 入れ子の record を「欄(説明)」の列に描く —— 親の欄の文が子の欄の文を挿す形。`notes` は欄の説明の後ろに足す値に依る文で、
 *  空の文の欄は描かない。 */
const fieldList = (fields: Record<string, string>, prefix = "", notes: Record<string, string> = {}) =>
  Object.entries(fields)
    .filter(([, sentence]) => sentence !== "")
    .map(([key, sentence]) => `${prefix}${key} (${sentence}${notes[key] ?? ""})`)
    .join(", ");

/** Board call の読み手(帰責の判事・Behavior の起草)に渡す欄の説明は、入力の型の欄に鍵で結んでここに1か所(ADR 0324 決定1)。
 *  読み手に届く盤面の語の定義もここの文にだけ置く(決定3)。null のときどうするかは読み手ごとに prompt が書く(決定2)。 */
const AUTHORITY_FIELDS = {
  source:
    "where that text came from: profile when it is a registry authority profile, reviewer when it is the board's own fixed reviewer Authority, " +
    "repair when it is the board's own notice for a memory or routing repair task",
  profile: "the registry authority profile's name, only when source is profile",
  text: "the section as the worker was given it",
} satisfies Record<keyof NonNullable<AgentDefinitionThen["authority"]>, string>;

const AGENT_DEFINITION_FIELDS = {
  registry_commit:
    "the commit it was read at of the registry — the git repository, separate from the board, that holds agent definitions and authority profiles",
  builtin: "true when the board built the definition in rather than reading it from the registry",
  body: "the definition's own text",
  authority: `the Authority section. ${BOARD_TERMS.authority.definition}`,
  roster: `the Roster section. ${BOARD_TERMS.roster.definition}`,
} satisfies Record<keyof AgentDefinitionThen, string>;

/** 当時版の欄の説明。null の意味は欄が null のときだけ、`authority.profile` は source が profile のときだけ出す(ADR 0432 決定4)。 */
const agentDefinition = (input: ExplainedInput) => {
  const nulls = explain(input, { authority_null: "; null when the worker was given none", roster_null: "; null when the worker was given none" });
  const authority = { ...AUTHORITY_FIELDS, profile: explain(input, { profile: AUTHORITY_FIELDS.profile }).profile };
  return (
    "the worker's agent definition as it stood then (agent_definition: its body, authority and roster as given at its spawn — " +
    `${fieldList(AGENT_DEFINITION_FIELDS, "", { authority: nulls.authority_null, roster: nulls.roster_null })}, ${fieldList(authority, "authority.")})`
  );
};

const MEMORY_ENTRY_FIELDS = {
  id: "the memory entry's id: memory entry 3 names id 3",
  kind: "the entry's kind",
  title: "its title",
  text: "its body",
} satisfies Record<keyof AttributionInput["memory_read"][number], string>;

type Actions = NonNullable<StopAttributionInput["actions"]>;
const ACTION_CALL_FIELDS = {
  index: "its place in that order",
  tool: "the tool's name",
  args: "the extracted argument such as a command or file path",
  failed: "whether it failed",
} satisfies Record<keyof Actions["calls"][number], string>;

const ACTION_PLACE_FIELDS = {
  id: "its id",
  position: "the number of calls before it",
} satisfies Record<keyof Actions["decisions"][number] & keyof Actions["notes"][number], string>;

/** 決めた時点を盤面が知らない記録の言い方。メモを受け取らない読み手(起草)には、メモの語を使わない。 */
const undated = (input: ExplainedInput) => ("notes" in input ? "names no note of its session" : "has no recorded time of decision");

const actionsFields = (input: ExplainedInput) => {
  const when = explain(input, {
    log_dated_by_notes: `; a decision or finding that ${undated(input)} is placed after the last call, which does not mean that it was decided at the end`,
    decision_position_null: "; null = not placed",
    note_position_null: " (position null = not placed)",
  });
  return {
    calls: `the session's tool calls in order: ${fieldList(ACTION_CALL_FIELDS)}`,
    decisions:
      "places the decisions and findings of task_log in that sequence, each where it was decided: " +
      fieldList(ACTION_PLACE_FIELDS, "", { position: when.log_dated_by_notes + when.decision_position_null }),
    notes: `places the notes in it by the same fields${when.note_position_null}`,
  } satisfies Record<keyof Actions, string>;
};

/** skill の欄の文(ADR 0325 決定2・3)。harness / transcript の語は読み手に定義が無いので、worker が走った CLI と session の記録で言う
 *  (ADR 0324 決定3)。`position` は異議と停止で読み方が違うので、読み手ごとの record が文を渡す。 */
const SKILL_SCOPE_FIELDS = {
  workspace: "those the task's workspace checkout carries",
  host: "those that came with the CLI the worker ran in, not with the checkout",
} satisfies Record<keyof SkillScopes, string>;

/** Claude の行(tool が Skill)と Codex の行(command_execution)の文は、入力にその行があるときだけ出す(ADR 0432 決定4)。 */
const followedSkill = (input: ExplainedInput, position: string) => {
  const tool = explain(input, {
    skill_tool: "Skill when the worker's CLI supplied the skill",
    command_tool: "command_execution when the worker ran a command naming the skill's file",
  });
  const args = explain(input, { skill_tool: "the skill's name for Skill", command_tool: "the command for command_execution" });
  const text = explain(input, {
    skill_tool: "what its CLI supplied (a short notice when the skill was already loaded)",
    command_tool: "the output of the worker's own command — the whole skill, a part, or a transformation of it",
    // 2.1.286 の実測: subagent の呼び出しの本文は親の session の stream に出ない
    skill_text_null:
      "; null when the session's record could not be read, or when a subagent invoked the skill — that text never reaches the session's record",
  });
  return `each with ${fieldList({
    name: "the skill's name",
    position,
    // ADR 0340 決定2: 出所の行動は行動列と同じ欄名で、Harness 専用の欄は置かない
    tool: `the tool of the call it came from${listed(": ", [tool.skill_tool, tool.command_tool], ", ")}`,
    args: `that call's extracted argument${listed(": ", [args.skill_tool, args.command_tool], ", ")}`,
    // ADR 0340 決定1・3: 届いた文と言い、skill の文面との一致は主張しない —— 帰責の規則は足さない
    text:
      "the text that reached the worker in that call" +
      listed(": ", [text.skill_tool, text.command_tool], ", or ", " — so not necessarily the skill's own text") +
      text.skill_text_null,
  } satisfies Record<keyof FollowedSkill, string>)}`;
};

/** 異議と停止の入力が同じ文で持つ欄。spread した欄は親の `satisfies` の余剰検査に掛からないので、ここで両方の型の欄に結ぶ。
 *  欄の record は入力ごとに組む —— 値に依る説明は入力が持つときだけ出す(ADR 0432 決定4)。 */
const sharedFields = (input: ExplainedInput) => ({
  agent_definition: agentDefinition(input),
  board_text:
    "the board's own text the worker was given (board_text: the board's doctrine, protocol and any further section it was given, as given at its spawn)",
  workspace_instructions: "the verbatim workspace-authored instruction section the worker received at spawn (workspace_instructions)",
  task: "the task text the worker was given at its spawn (title, purpose and completion criteria; excluding board-authored context)",
  skills: `the skills the worker could see and was permitted to invoke, by who owns them (skills: ${fieldList(SKILL_SCOPE_FIELDS, "skills.")})`,
  rca_findings: `${RCA_FINDINGS_RULE(input)} In each, ${RCA_FINDING_FIELDS.task_id}.`,
} satisfies Partial<Record<keyof AttributionInput & keyof StopAttributionInput, string>>);

/** 帰責の判事だけが受け取る欄(ADR 0551 決定5)。 */
const judgeFields = (input: AttributionInput | StopAttributionInput) => ({
  notes:
    `the notes the worker wrote while it worked, each an open point or how one was answered (notes${explain(input, { notes: ": each with id, and note, its text" }).notes})`,
  commits: `the subjects of that session's commits, oldest first (commits${explain(input, { commits_null: `; ${COMMITS_NULL}` }).commits_null})`,
} satisfies Record<JudgeOnly, string>);

/** 入力が運ぶ行(RCA の所見の行も)が要る説明だけを出す(ADR 0432 決定4)。 */
const rowsRule = (input: ExplainedInput) =>
  describeRows([...("entry" in input ? [input.entry] : []), ...input.task_log, ...(input.rca_findings ?? []).flatMap((r) => r.entries)]);

const memoryRead = (before: string) => `the memory entries the worker read before ${before} (memory_read), each with ${fieldList(MEMORY_ENTRY_FIELDS)}`;

const objectionFields = (input: AttributionInput | BehaviorDraftInput) => ({
  ...sharedFields(input),
  entry_id: "entry_id is the objected entry's id, the same as entry.id.",
  entry: "the objected entry (entry)",
  actor: OBJECTION_ACTOR_RULE,
  steering: "the steering comments the human left on it (steering)",
  task_log: `task_log is the task's log as it stood at the time, in the order it was written. ${rowsRule(input)}`,
  memory_read: memoryRead(
    `the decision${explain(input, { entry_dated_by_notes: `, or in its whole session, also after the decision, when the objected entry ${undated(input)}` }).entry_dated_by_notes}`,
  ),
  human_stop: OBJECTION_HUMAN_STOP_RULE,
  written: OBJECTION_WRITTEN_RULE,
  skills_followed:
    `the skills the worker used before the objected entry, or in the whole session when the entry is its completion or a record that ${undated(input)} (skills_followed), ` +
    followedSkill(
      input,
      "its index among the session's tool calls" +
        explain(input, {
          skill_position_null: "; null when the objected entry could not be placed among them, and the list then holds every skill the session used",
        }).skill_position_null,
    ),
} satisfies Record<Exclude<keyof AttributionInput, JudgeOnly>, string>);

export const attributionInputFields = (input: AttributionInput) =>
  ({ ...objectionFields(input), ...judgeFields(input) }) satisfies Record<keyof AttributionInput, string>;

const stopFields = (input: StopAttributionInput | StopBehaviorDraftInput) => {
  const actions = actionsFields(input);
  return {
    ...sharedFields(input),
    human_stop: "human_stop.reason is the human's testimony of why",
    task_log: `task_log is the session's whole log, in the order it was written. ${rowsRule(input)}`,
    memory_read: memoryRead("the stop"),
    actions:
      `its action sequence (actions): actions.calls lists ${actions.calls}; actions.decisions ${actions.decisions}` + ("notes" in input ? `; actions.notes ${actions.notes}` : ""),
    skills_followed: `the skills the worker used in the session (skills_followed), ${followedSkill(input, "its index in actions.calls")}`,
  } satisfies Record<Exclude<keyof StopAttributionInput, JudgeOnly>, string>;
};

export const stopAttributionInputFields = (input: StopAttributionInput) =>
  ({ ...stopFields(input), ...judgeFields(input) }) satisfies Record<keyof StopAttributionInput, string>;

/** 帰責の構造化出力 —— 保存する値は `cause` と、`memory` のときだけ誤った entry の id 列(ADR 0115 決定1 / ADR 0166 決定3)。
 *  evidence は散文。client の出力は門(`gate`)を通してから event に載る。 */
export interface AttributionJudgment {
  cause: Cause;
  evidence: string;
  wrong_memory_entries?: number[];
}

/** 門を通った判定 —— `objection_attributed` に載る形。 */
export type GatedJudgment = Pick<Extract<EventPayload, { kind: "objection_attributed" }>, "cause" | "evidence" | "wrong_memory_entries" | "rejected_judgment">;

/** 帰責の入力を組む盤面: session の記録の器と、commit を読む場所を引く registry。 */
export type SessionRecordDeps = { [K in "recordDir" | "workspace" | "resolveWorkspace"]?: RetrospectiveCallDeps[K] };

/** 初回の判定と、その入力が読んだ異議列(#4101)と作業記録の切れ目(#1572)。 */
export type InitialJudgment = GatedJudgment & { objection_event_ids: number[]; decision_log_through?: number };

/** The Board call seam for attribution (draft / translation / allocation client と
 *  同型): `setting` は盤面が表から解決した Board call 自身の model / effort。 */
export interface AttributionClient {
  judge(
    input: AttributionInput,
    setting: BoardCallSetting,
  ): Promise<BoardCallAnswer<AttributionJudgment>>;
  /** 停止の帰責(ADR 0310)。 */
  judgeStop(input: StopAttributionInput, setting: BoardCallSetting): Promise<BoardCallAnswer<AttributionJudgment>>;
}

/** 判事だけに届く欄: session のメモと commit(ADR 0551 決定5)。 */
type JudgeOnly = "notes" | "commits";

/** Behavior candidate 起草の Board call に渡す入力(ADR 0120 決定1(b)(c)): 帰責と同じ材料からメモと commit を除き、
 *  workspace の定義つき INDEX(spawn 注入と同じ節。見える approved が無ければ null)を足す。行もメモを指さない。 */
export interface BehaviorDraftInput extends Omit<AttributionInput, JudgeOnly> {
  index: string | null;
}

/** 停止の帰責からの起草に渡す入力(ADR 0310 決定4): 停止の判事と同じ欄(第2回なら rca_findings つき)からメモと commit を除き、INDEX を足す。 */
export interface StopBehaviorDraftInput extends Omit<StopAttributionInput, JudgeOnly | "actions"> {
  actions: Omit<NonNullable<StopAttributionInput["actions"]>, "notes"> | null;
  index: string | null;
}

/** 起草の入力は帰責の入力からメモと commit を除いて INDEX を足すだけ —— record も親の record に `index` の1文を足す(ADR 0324 決定1)。branch / definition の
 *  意味はここに書かない: `index` の値は spawn 注入と同じ節で、冒頭の `INJECTION_PREAMBLE`(memory.ts)が「各行は branch とその
 *  definition(そこに何が filed されるか)」と定義する —— 入力の中身が意味を語る語(ADR 0324 決定3、#2684)。null のとき preamble も
 *  来ないが、prompt が branch を使うのは「既存の branch の下に置け」の1か所で、index が無ければ乗る判断も無い。視界は spawn 注入と
 *  同じ worker のもの(scope は learnedScope —— 主題つき task なら盤面全体、ADR 0279 決定1 —— と worker の addressee)で、null は
 *  その視界に approved のエントリが無いこと。store が空とも workspace とも違うので文は worker の視界で言う。 */
const indexField = (input: ExplainedInput) =>
  `The index is the memory branches the worker could see, with their definitions${explain(input, { index_null: " (null when it could see none)" }).index_null}.`;
export const behaviorDraftInputFields = (input: BehaviorDraftInput) =>
  ({ ...objectionFields(input), index: indexField(input) }) satisfies Record<keyof BehaviorDraftInput, string>;
export const stopBehaviorDraftInputFields = (input: StopBehaviorDraftInput) =>
  ({ ...stopFields(input), index: indexField(input) }) satisfies Record<keyof StopBehaviorDraftInput, string>;

/** 起草の構造化出力。宛先 `worker` / `all` は `preference` のときだけ読まれる。 */
export interface BehaviorDraft {
  path: string;
  title: string;
  text: string;
  addressee: "worker" | "all";
}

/** Behavior candidate 起草の Board call の seam(issue #617)。AttributionClient と同型。 */
export interface BehaviorDraftClient {
  draft(input: BehaviorDraftInput, setting: BoardCallSetting): Promise<BoardCallAnswer<BehaviorDraft>>;
  /** 停止の帰責からの起草(ADR 0310 決定4)。 */
  draftFromStop(input: StopBehaviorDraftInput, setting: BoardCallSetting): Promise<BoardCallAnswer<BehaviorDraft>>;
}

/** 振り返り Board call(帰責・起草・配分評価)が受け取るもの。合成 root が一度だけ組み、scheduler(poll の sweep)と triage close に
 *  同じ束を渡す(ADR 0169 / ADR 0172)。欄は必須で値に `undefined` を許す —— 扉の deps を丸ごと渡す取り違えを型で落とすため。 */
export interface RetrospectiveCallDeps {
  /** 配分評価の Board call(ADR 0111 決定4 / ADR 0172)。sweep だけが撃つ。undefined → 撃てなかった扱いで何も書かない。 */
  allocationClient: AllocationClient | undefined;
  /** 帰責の Board call(ADR 0115 / issue #574・#575)。undefined → commit は異議を未帰責のまま RCA に倒し(ADR 0168)、第2回も撃たない。 */
  attributionClient: AttributionClient | undefined;
  /** Behavior candidate 起草の Board call(ADR 0120 / issue #617)。sweep が帰責の後に撃つ。undefined → 何も起草しない。 */
  behaviorDraftClient: BehaviorDraftClient | undefined;
  /** 起草の scope が null の workspace で継ぐ盤面の既定(issue #617)。 */
  workspace: WorkspaceConfig | undefined;
  /** 起草の scope の今の宣言を引く registry(ADR 0435 決定1)。undefined → registry の無い盤面で、既定の workspace だけ。 */
  resolveWorkspace: WorkspaceResolver | undefined;
  /** 容器の前提(ADR 0136 決定7)。不成立なら撃てなかった扱い。undefined → 前提を検査しない盤面。 */
  containers: Pick<ProcessContainers, "preflight"> | undefined;
  /** 起草の宛先の agent が registry にいるか(ADR 0173 決定4)。undefined → registry の無い盤面で、照合せずに起草する。 */
  agentRegistered: ((name: string) => boolean) | undefined;
  /** 帰責の入力の当時版を読む記録の器(transcript の dir、ADR 0314 決定1)。undefined → 当時版の欄は null、盤面の文は空。 */
  recordDir: string | undefined;
}

/** 帰責の門(ADR 0166 決定3): `memory` は読んだ集合の内側の entry を1つ以上名指すときだけ、他の cause は wrong_memory_entries を
 *  持たないか空のときだけ通す。`agent_definition` は入力に当時版があったときだけ通す(ADR 0291 決定2)。
 *  通らない判定は `uncertain` + 理由の判断に倒し(投げない)、判事の答えを `rejected_judgment` に残す。 */
function gate({ wrong_memory_entries, ...judgment }: AttributionJudgment, input: Pick<AttributionInput, "memory_read" | "agent_definition">): GatedJudgment {
  const uncertain = (evidence: string): GatedJudgment => ({
    cause: "uncertain",
    evidence,
    wrong_memory_entries: null,
    rejected_judgment: { ...judgment, wrong_memory_entries: wrong_memory_entries ?? null },
  });
  if (judgment.cause === "agent_definition" && input.agent_definition === null) {
    return uncertain("agent_definition attribution rejected: the session's recorded definition could not be read");
  }
  if (judgment.cause !== "memory") {
    return wrong_memory_entries?.length ? uncertain(`${judgment.cause} attribution rejected: wrong_memory_entries are only for cause memory`) : { ...judgment, wrong_memory_entries: null };
  }
  if (!wrong_memory_entries?.length) return uncertain("memory attribution rejected: it names no memory entry");
  const unread = wrong_memory_entries.filter((id) => !input.memory_read.some((r) => r.id === id));
  if (unread.length > 0) return uncertain(`memory attribution rejected: memory entry ${unread.join(", ")} was not read before the decision`);
  return { ...judgment, wrong_memory_entries };
}

/** Board call を撃てるか。Provider は盤面設定の固定値(ADR 0111 決定4 と同じ枠)、ティアは
 *  振り返り Board call 3用途が共有する盤面設定(ADR 0111 追記4、issue #914)で、
 *  client 未設定・表の行の欠落・窓の閉鎖・容器の前提の不成立は「撃てなかった」として理由を返す。 */
function boardCallSetting<C>(
  db: Db,
  client: C | undefined,
  now: Date,
  containers?: RetrospectiveCallDeps["containers"],
): { client: C; setting: ExecutionSettingRow } | { unavailable: string } {
  if (!client) return { unavailable: "Board call not made: no client is configured" };
  let setting: ExecutionSettingRow;
  try {
    setting = boardCallRow(db, readExecutionSettings(db).judgementTier, now, "board");
  } catch (err) {
    return { unavailable: `Board call not made: ${message(err)}` };
  }
  const preflight = containers?.preflight();
  if (preflight && !preflight.available) return { unavailable: `Board call not made: ${preflight.reason}` };
  return { client, setting };
}

/** 撃ち直しの盤面の定数(ADR 0164 決定4・5): 撃って3回失敗したら打ち切り、撃って失敗してから1時間は撃たない。 */
const MAX_FIRED_FAILURES = 3;
const REFIRE_INTERVAL_MS = 60 * 60 * 1000;

/** 撃っている最中の呼び出しの鍵(ADR 0164 決定1)。盤面(db)ごとに1つ —— 1 process に盤面が
 *  複数立つテストで event id が重ならないように。再起動で消えてよい(呼び出しも殺される、ADR 0136)。 */
const firingKeys = new WeakMap<Db, Set<string>>();

/** 同じ鍵の呼び出しを同時に1本までにする。鍵は同期で取る —— 呼び手が同じ tick で読んだ「結果が無い」と重ならないように。 */
async function singleFlight(db: Db, key: string, fire: () => Promise<void>): Promise<void> {
  let keys = firingKeys.get(db);
  if (!keys) firingKeys.set(db, (keys = new Set()));
  if (keys.has(key)) return;
  keys.add(key);
  try {
    await fire();
  } finally {
    keys.delete(key);
  }
}

/** 撃ち直しの種別ごとの失敗 event の kind と、撃ち直しの対象を指す欄(起草は帰責、第2回は異議群(ADR 0170 決定4)、配分評価は review の完了、
 *  停止の帰責は停止(ADR 0310 決定3))。 */
const REFIRE = {
  draft: { failed: "memory_draft_failed", target: "attribution_event_id" },
  second_round: { failed: "objection_attribution_failed", target: "objection_event_id" },
  allocation: { failed: "allocation_review_failed", target: "review_completed_event_id" },
  stop_attribution: { failed: "stop_attribution_failed", target: "stop_event_id" },
} as const;
/** 打ち切りの行を指す鍵: 種別と対象(起草は帰責 event の id、第2回は異議群の最初の異議 event の id、配分評価は review の task_completed event の id、
 *  停止の帰責は停止 event の id)。 */
export const refireKeySchema = z.object({ refire: z.enum(["draft", "second_round", "allocation", "stop_attribution"]), target: z.number().int().positive() });
export type RefireKey = z.infer<typeof refireKeySchema>;

/** 対象の失敗の数え(ADR 0164 決定5): 直近の Retry より後の失敗 event の数・最後の失敗、Dismiss の有無。
 *  Retry との前後は id で見る。帰責の初回の失敗は数えない —— 撃ち直すのは第2回だけ(ADR 0168 決定1)。停止の帰責は初回も撃ち直すので、
 *  その停止の判定より前の失敗(初回の失敗)を第2回に数えない(ADR 0310 決定4)。 */
function refireFailures(db: Db, { refire, target }: RefireKey): { n: number; last: string | null; last_id: number | null; dismissed: number } {
  const marks = "json_extract(payload, '$.refire') = @refire AND json_extract(payload, '$.target') = @target";
  return db
    .prepare(
      `SELECT COUNT(*) AS n, MAX(created_at) AS last, MAX(id) AS last_id,
              EXISTS (SELECT 1 FROM events WHERE kind = 'refire_dismissed' AND ${marks}) AS dismissed
         FROM events WHERE kind = @failed AND json_extract(payload, @path) = @target
          AND NOT (kind = 'objection_attribution_failed' AND json_extract(payload, '$.round') = 'initial')
          AND NOT (kind = 'stop_attribution_failed' AND id < COALESCE((SELECT MAX(id) FROM events WHERE kind = 'stop_attributed' AND json_extract(payload, '$.stop_event_id') = @target), 0))
          AND id > COALESCE((SELECT MAX(id) FROM events WHERE kind = 'refire_retried' AND ${marks}), 0)`,
    )
    .get({ refire, target, failed: REFIRE[refire].failed, path: `$.${REFIRE[refire].target}` }) as ReturnType<typeof refireFailures>;
}

/** 撃ってよいか(ADR 0164 決定4・5): Dismiss が無く、直近の Retry 以降の失敗が3件未満で、最後の失敗から1時間以上経っている。 */
function refireDue(db: Db, key: RefireKey, now: Date): boolean {
  const { n, last, dismissed } = refireFailures(db, key);
  return !dismissed && n < MAX_FIRED_FAILURES && (last === null || now.getTime() - Date.parse(last) >= REFIRE_INTERVAL_MS);
}

/** 撃つ区間(ADR 0336 決定1・3): 撃てると決めた call で入力を組み、判事を撃ち、結果を記録する。区間の中の throw はどの段でも撃って失敗した ——
 *  行の拒否と認証失敗は Quarantine に回して何も書かず(ADR 0202・0205)、それ以外は壊れた段の接頭辞つきの reason で失敗 event を書く(ADR 0336 決定4)。
 *  記録できたら記録の戻り値を、失敗なら undefined を返す。 */
async function fireSpan<C, I, A, R>(
  db: Db,
  { client, setting }: { client: C; setting: ExecutionSettingRow },
  use: QuarantinableBoardCallUse,
  taskId: string,
  now: () => Date,
  steps: { build: () => I; judge: (client: C, input: I, setting: ExecutionSettingRow) => Promise<BoardCallAnswer<A>>; record: (answer: A, input: I) => R; failed: (reason: string) => void },
): Promise<R | undefined> {
  let stage = "Input could not be built: ";
  try {
    const input = steps.build();
    stage = "Board call failed: ";
    const answer = await recordedAnswer(db, use, now, steps.judge(client, input, setting));
    stage = "Result could not be recorded: ";
    return steps.record(answer, input);
  } catch (err) {
    if (!quarantineBoardCallRefusal(db, err, use, taskId, now())) steps.failed(`${stage}${message(err)}`);
    return undefined;
  }
}

/** commit の前半(spec #563「commit の流れ」): open session の異議されたエントリを
 *  1度だけ集め、Board call を並列に問う。transaction の外で待ち、結果の map を持って
 *  従来の transaction に入る。撃てなかった・撃って失敗した entry は map に載らず(判断ではない)、
 *  判定には入力を組んだときに読んだ作業記録の切れ目を添える(#1572)。
 *  失敗だけが `objection_attribution_failed`(round = initial)に残る(行の拒否と認証失敗は Quarantine に回し失敗に数えない、ADR 0202・0205)。初回は撃ち直さない ——
 *  その entry は未帰責のまま RCA に倒れ、第2回が拾う(ADR 0168 決定1・2)。ここからは投げない ——
 *  帰責の障害は commit を止めない。 */
export async function attributeObjections(
  db: Db,
  deps: RetrospectiveCallDeps,
  sessionId: number,
  now: () => Date,
): Promise<Map<number, InitialJudgment>> {
  const objected = listObjectedEntries(db, sessionId).filter((pair): pair is typeof pair & { entry: WorkerLogEntry } => isWorkerEvent(pair.entry));
  const judgments = new Map<number, InitialJudgment>();
  if (objected.length === 0) return judgments;
  const call = boardCallSetting(db, deps.attributionClient, now(), deps.containers);
  if ("unavailable" in call) return judgments;
  await Promise.all(
    objected.map((o) =>
      fireSpan(db, call, "attribution", o.entry.task_id, now, {
        build: () => ({
          input: {
            entry_id: o.entry.id,
            entry: logRows(db, [o.entry])[0]!,
            actor: o.entry.actor_id,
            steering: o.comments,
            task_log: taskLogRows(db, o.entry.task_id),
            ...objectionSessionFields(db, deps, o.entry),
            ...writtenBodies(db, o.entry),
          } satisfies AttributionInput,
          through: taskLogRows(db, o.entry.task_id).at(-1)!.id,
        }),
        judge: (client, { input }, setting) => client.judge(input, setting),
        record: (judgment, { input, through }) => void judgments.set(o.entry.id, {
          ...gate(judgment, input),
          objection_event_ids: o.objection_event_ids,
          decision_log_through: through,
        }),
        failed: (reason) => recordInitialAttributionFailure(db, o.entry, o, reason, now()),
      }),
    ),
  );
  return judgments;
}

/** 異議された task の子の登録 event のうち、その子が異議群を覆うもの(ADR 0171 決定1): `task_registered` の
 *  `opened_on_event_ids` が異議群の名前(最初の異議 id)を含む。 */
const COVERING_CHILD = `FROM events e JOIN tasks t ON t.id = e.task_id
  WHERE e.kind = 'task_registered' AND t.parent_id = @objectedId
    AND EXISTS (SELECT 1 FROM json_each(e.payload, '$.opened_on_event_ids') WHERE value = @bundle)`;

/** 異議群を覆う RCA 子(self / auditor、ADR 0171 決定2)。 */
const rcaChildren = (db: Db, objectedId: string, bundle: number) => {
  const covering = new Set(db.prepare(`SELECT e.task_id ${COVERING_CHILD}`).pluck().all({ objectedId, bundle }));
  return listChildren(db, objectedId).filter((c) => c.type === "review" && covering.has(c.id));
};

/** 第2回の判事と起草が読む RCA 子1つの所見(要素はここでだけ組む、ADR 0322 追記)。 */
const rcaFinding = (db: Db, review: Task): RcaFinding => {
  const entries = taskLogRows(db, review.id);
  return review.assignee === null ? { review: "auditor", task_id: review.id, entries } : { review: "self", task_id: review.id, actor: review.assignee, entries };
};

const settledAll = (tasks: Task[]) => tasks.every((r) => isSettled(r.status));

/** 第2回の出所: 入力を組む異議群。「当時の作業記録」の切れ目はその異議群の記録から引く —— 初回の判定が読んだ範囲、
 *  未帰責なら覆う子の最初の登録(`secondRoundInput`、#1572)。 */
type SecondRoundSource = Pick<Attribution, "entry_id" | "objection_event_ids">;

/** 異議群を束ねた commit が立てた最初の子(修理子、無ければ RCA)の `task_registered`(ADR 0171 決定2)。未帰責の異議群の当時の
 *  作業記録の切れ目 —— 初回の帰責 event が書かれるはずだった同じ transaction の中にある。修理子が行の種類で2本(work /
 *  memory_repair)立っても、どちらも同じ transaction の登録なので切れ目は変わらない(ADR 0272 決定2)。未帰責の異議群には必ず RCA
 *  が立つ(work の修理子は Interview の root と成果が捨てられた task の判断の行には立たない、ADR 0268 決定3 / ADR 0271 決定1)。 */
const bundleRegistered = (db: Db, objectedId: string, bundle: number) =>
  db.prepare(`SELECT MIN(e.id) ${COVERING_CHILD}`).pluck().get({ objectedId, bundle }) as number;

/** worker の行への異議群ごとの帰責の状態(ADR 0437 決定2 / ADR 0168 決定3 / ADR 0170 決定1)。第2回を待つ(`awaiting`)のは、帰責が初回の `uncertain` の
 *  異議群と未帰責の異議群 —— 後者の出所はその異議群。それ以外は確定
 *  (`confirmed`、同じ異議群では after_rca が有効)。前の異議群の状態は後の異議群があっても落とさない。 */
// shortcut: poll の sweep のたびに全帰責と全異議を読む。帰責が数万に育ったら結果の不在を SQL 1本に寄せる
function attributionStates(db: Db): Array<{ task_id: string } & ({ awaiting: SecondRoundSource } | { confirmed: Attribution })> {
  return [...objectionBundles(db).values()].flat()
    .filter(({ entry }) => isWorkerEvent(entry))
    .map(({ task_id, entry_id, objection_event_ids, attribution }) => {
      if (!attribution) return { task_id, awaiting: { entry_id, objection_event_ids } };
      return attribution.round === "initial" && attribution.cause === "uncertain" ? { task_id, awaiting: attribution } : { task_id, confirmed: attribution };
    });
}

/** 帰責の第2回を1異議群ぶん撃つ: RCA の findings を証拠にした判断(`uncertain` も判断として)を
 *  その異議群を名指す新しい event(round = after_rca)として追記し、起草へ進む(ADR 0120 決定1(b)(c))。
 *  撃てなかったら何も書かず、撃って失敗したら `objection_attribution_failed` だけを残す(ADR 0164 決定3・6。行の拒否と認証失敗は除く、ADR 0202・0205)。 */
async function attributeSecondRound(db: Db, deps: RetrospectiveCallDeps, objectedId: string, source: SecondRoundSource, now: () => Date): Promise<void> {
  await singleFlight(db, `after_rca:${bundleName(source)}`, async () => {
    if (!refireDue(db, { refire: "second_round", target: bundleName(source) }, now())) return;
    const call = boardCallSetting(db, deps.attributionClient, now(), deps.containers);
    if ("unavailable" in call) return;
    const append = (payload: Extract<EventPayload, { kind: "objection_attributed" | "objection_attribution_failed" }>) =>
      appendEvent(db, { taskId: objectedId, actorId: BOARD_ACTOR_ID, origin: "board", payload, at: now() });
    const judged = await fireSpan(db, call, "attribution", objectedId, now, {
      build: () => secondRoundInput(db, deps, objectedId, source),
      judge: (client, input, setting) => client.judge(input, setting),
      record: (judgment, input) => {
        const payload = { kind: "objection_attributed" as const, entry_id: source.entry_id, objection_event_ids: source.objection_event_ids, ...gate(judgment, input), round: "after_rca" as const };
        return { id: append(payload), ...payload };
      },
      failed: (reason) => append({ kind: "objection_attribution_failed", entry_id: source.entry_id, objection_event_id: bundleName(source), round: "after_rca", reason }),
    });
    // 判定の直後の起草は別の撃ち(ADR 0336 決定1)—— 区間の外で撃つ
    if (judged) await draftBehaviorCandidate(db, deps, judged, now);
  });
}

/** 第2回の入力: 当時の作業記録は異議群の初回の判定が読んだ範囲(未帰責なら覆う子の登録より前)で切り、
 *  覆う RCA 子の記録を足す。起草の撃ち直しも同じ出所から組む。 */
function secondRoundInput(db: Db, deps: SessionRecordDeps, objectedId: string, attribution: SecondRoundSource): AttributionInput {
  const [initial] = listEvents(db, objectedId).flatMap((e) =>
    e.payload.kind === "objection_attributed" && e.payload.round === "initial" &&
    e.payload.entry_id === attribution.entry_id && bundleName(e.payload) === bundleName(attribution) ? [{ ...e.payload, id: e.id }] : [],
  );
  return {
    ...objectionInput(db, deps, attribution, initial ? readCut(initial) : bundleRegistered(db, objectedId, bundleName(attribution))),
    rca_findings: rcaChildren(db, objectedId, bundleName(attribution)).map((r) => rcaFinding(db, r)),
  };
}

const fireAndForget = (fired: Promise<void>, target: string) =>
  void fired.catch((err) => {
    console.error(`[retrospective] ${target}: ${String(err)}`);
  });

/** 配分評価を1 review ぶん撃つ(ADR 0172): 判断が返れば注釈を被レビュー task に載せ、撃てなかったら何も書かず、
 *  撃って失敗したら `allocation_review_failed` だけを残す(行の拒否と認証失敗は除く、ADR 0202・0205)。入力の組み立ても撃つ区間の中で、組めなければ撃って失敗した(ADR 0336 決定1)。 */
async function reviewAllocation(db: Db, deps: RetrospectiveCallDeps, target: AllocationTarget, now: () => Date): Promise<void> {
  await singleFlight(db, `allocation:${target.completed_event_id}`, async () => {
    if (!refireDue(db, { refire: "allocation", target: target.completed_event_id }, now())) return;
    const call = boardCallSetting(db, deps.allocationClient, now(), deps.containers);
    if ("unavailable" in call) return;
    const { review_task_id, reviewed_task_id } = target;
    const append = (payload: Extract<EventPayload, { kind: "allocation_reviewed" | "allocation_review_failed" }>) => appendEvent(db, { taskId: reviewed_task_id, actorId: BOARD_ACTOR_ID, origin: "board", payload, at: now() });
    const { provider, model, effort } = call.setting;
    await fireSpan(db, call, "allocation_review", reviewed_task_id, now, {
      build: () => allocationInput(db, target),
      judge: (client, input, setting) => client.judge(input, setting),
      record: (judgment) => append({ kind: "allocation_reviewed", review_task_id, worker_spawned_event_id: target.spawned_event_id, judge: { provider, model, effort }, ...judgment }),
      failed: (reason) => append({ kind: "allocation_review_failed", review_completed_event_id: target.completed_event_id, review_task_id, reviewed_task_id, reason }),
    });
  });
}

/** 停止の帰責を1停止ぶん撃つ(ADR 0310 決定1〜4): 判断(`uncertain` も判断として)を門に通して `stop_attributed` として止められた
 *  task に追記し、起草へ進む。判定が既にある停止(初回の uncertain)には第2回として RCA の所見つきで撃ち、`round: "after_rca"` で書く(RCA は立てない)。
 *  撃てなかったら何も書かず、撃って失敗したら `stop_attribution_failed` だけを残す(行の拒否と認証失敗は除く、ADR 0202・0205)。 */
async function attributeStop(db: Db, deps: RetrospectiveCallDeps, target: StopTarget, now: () => Date): Promise<void> {
  const { task_id, stop, session } = target;
  const round: AttributionRound = target.judged ? "after_rca" : "initial";
  await singleFlight(db, `stop:${stop.id}`, async () => {
    if (!refireDue(db, { refire: "stop_attribution", target: stop.id }, now())) return;
    const call = boardCallSetting(db, deps.attributionClient, now(), deps.containers);
    if ("unavailable" in call) return;
    const append = (payload: Extract<EventPayload, { kind: "stop_attributed" | "stop_attribution_failed" }>, at = now()) =>
      appendEvent(db, { taskId: task_id, actorId: BOARD_ACTOR_ID, origin: "board", payload, at });
    const judged = await fireSpan(db, call, "attribution", task_id, now, {
      build: () => stopInput(db, deps, target, round),
      judge: (client, input, setting) => client.judgeStop(input, setting),
      record: (answer, input) => {
        const judgment = gate(answer, input);
        return db.transaction(() => {
          // ADR 0404 決定2: 判定と RCA は同じ区間で読んだ1つの時刻を持つ
          const at = now();
          const id = append({ kind: "stop_attributed", stop_event_id: stop.id, ...judgment, round }, at);
          if (round === "initial" && RCA_CAUSES.includes(judgment.cause)) registerStopRcas(db, task_id, stop.id, session.spawned.actor_id, input.human_stop.reason, at);
          return getEvent(db, id) as EventRowOf<"stop_attributed">;
        })();
      },
      failed: (reason) => append({ kind: "stop_attribution_failed", stop_event_id: stop.id, reason }),
    });
    // 判定の直後の起草は別の撃ち(ADR 0336 決定1)—— 区間の外で撃つ
    if (judged) await draftStopBehaviorCandidate(db, deps, target, judged, now);
  });
}

/** 停止を材料にした RCA(ADR 0310 決定4): self(session の worker、human なら立てない)と auditor を止められた task の付帯子に。
 *  材料 id は停止 event 1つ、purpose は停止の事実と理由だけ(行動列は get_current_task が注入する)。修理子は立てない。 */
function registerStopRcas(db: Db, taskId: string, stopId: number, worker: string, reason: string, now: Date): void {
  const { title } = getTask(db, taskId)!;
  const purpose = `the human stopped the session ${worker} ran on "${title}":\n\n> stop ${stopId}: ${reason}`;
  if (worker !== HUMAN_ACTOR_ID) registerRcaReview(db, taskId, { title: `rca (self): ${title}`, purpose, opened_on_event_ids: [stopId], assignee: worker }, now);
  registerRcaReview(db, taskId, { title: `rca (auditor): ${title}`, purpose, opened_on_event_ids: [stopId] }, now);
}

/** 停止の帰責の入力: 止められた session の窓の記録の全体・読んだもの・行動列(ADR 0310 決定2)。第2回は停止を材料にした RCA 子の
 *  記録を足す(ADR 0310 決定4)。起草も同じ入力を組む。 */
function stopInput(db: Db, deps: SessionRecordDeps, { task_id, stop, session }: StopTarget, round: AttributionRound): StopAttributionInput {
  return {
    human_stop: { reason: humanStopReason(db, stop.payload) },
    ...sessionRecord(db, deps, session),
    ...readsIn(db, deps.recordDir, stop, session),
    ...stopSkills(db, deps.recordDir, session.spawned, stop),
    actions: sessionActions(db, session.spawned.id),
    ...(round === "after_rca" && { rca_findings: rcaChildren(db, task_id, stop.id).map((r) => rcaFinding(db, r)) }),
  };
}

/** session の行動列: Episode の行動の index・tool 名・引数・失敗の印と、判断の行とメモの位置の印(`id` は marker の event id、ADR 0322 決定5)。
 *  Episode が無い・読めない session は null。 */
function sessionActions(db: Db, spawnedId: number): StopAttributionInput["actions"] {
  const [episode] = listEpisodes(db, { workerSpawnedEventId: spawnedId });
  if (!episode || !readsWholeSession(episode)) return null;
  const placed = (wanted: "decision" | "note") =>
    episode.markers.flatMap(({ kind, eventId, position }) => {
      if (kind !== wanted) return [];
      // この2種の marker は event から作られ id を必ず持つ(#2686)。欠けていれば入力を組まずに投げる —— Board call の経路では Input could not be built の失敗に数える(ADR 0336 決定1・4)
      if (eventId === null) throw new Error(`${kind} marker of spawn ${spawnedId} lacks its event id`);
      return [{ id: eventId, position }];
    });
  return {
    calls: episode.actions.map(({ index, tool, args, failed }) => ({ index, tool, args, failed })),
    decisions: placed("decision"),
    notes: placed("note"),
  };
}

/** session が残した記録の全部(ADR 0551 決定5): 作業記録・メモ・commit の題。 */
function sessionRecord(db: Db, deps: SessionRecordDeps, session: Session): Pick<StopAttributionInput, "task_log" | "notes" | "commits"> {
  return {
    task_log: sessionLogRows(db, session),
    notes: sessionNoteRows(session),
    // 宣言は commit を読むときにだけ引く —— 読めない registry は commit の読みの失敗で、判定を止めない
    commits: sessionCommits((name) => currentDeclarations(deps)(name), session.events, session.spawned),
  };
}

/** 起草に渡す判事の入力: メモと commit を除き、行もメモを指さない(ADR 0551 決定5)。 */
const forDrafter = <I extends AttributionInput | StopAttributionInput>({ notes: _, commits: __, ...input }: I) => ({ ...input, task_log: withoutNotes(input.task_log) });

/** 停止の判事の skill の欄(ADR 0325 決定3): 投影の決着を待った保存済みの Episode から、本文は transcript から読む。 */
function stopSkills(db: Db, recordDir: string | undefined, spawned: EventRowOf<"worker_spawned">, stop: EventRow): Pick<StopAttributionInput, "skills" | "skills_followed"> {
  const [episode] = listEpisodes(db, { workerSpawnedEventId: spawned.id });
  const lines = recordDir === undefined ? null : new TranscriptStore(recordDir).readStream(spawned.task_id!, spawned.id);
  return skillFields(spawned, episode ?? null, lines, stop);
}

/** 判事の skill の欄(ADR 0325 決定2・3 / ADR 0335 決定3): 見た集合 ∩ 許可した集合を spawn 記録の workspace / host の2列で正に分け
 *  (どちらにも無い名前は落とす)、`anchor` より前に従った skill を並べる。Episode が無い・読めない session は両方 null。 */
function skillFields(
  spawned: EventRowOf<"worker_spawned">,
  episode: Pick<Episode, "skillsSeen" | "actions" | "skillCalls" | "markers" | "unrecognizedFormat" | "lines"> | null,
  lines: string[] | null,
  anchor: EventRow,
): Pick<AttributionInput, "skills" | "skills_followed"> {
  if (!episode || !readsWholeSession(episode)) return { skills: null, skills_followed: null };
  const { workspace, host, permitted } = spawned.payload.skills;
  const visible = episode.skillsSeen.filter((name) => permitted.includes(name));
  return {
    skills: { workspace: visible.filter((name) => workspace.includes(name)), host: visible.filter((name) => host.includes(name)) },
    skills_followed: skillsFollowed(episode, lines, anchor),
  };
}

/** 1つの worker session: その task の event・開いた spawn・窓の判定。 */
type Session = { events: EventRow[] } & NonNullable<ReturnType<typeof sessionOf>>;

/** 帰責の扉が開いた停止と、その有効な(最新の)判定(無ければ undefined)。 */
type StopTarget = { task_id: string; stop: EventRowOf<"session_stopped_by_human">; session: Session; judged: EventRowOf<"stop_attributed"> | undefined };

/** 停止の帰責の扉が開いた停止(ADR 0310 決定1・3・6): 人間の停止のうち、理由が解けていて、その session が閉じていて(spawn の
 *  worker_exited 観測済みで、その Episode の投影が決着済み —— issue #2570)、停止承認付き cancel の出口でなく(その cancel は同じ transaction で停止より前に task_cancelled_directly を書く)、
 *  受験者の task でないもの。 */
// shortcut: poll の sweep のたびに停止のある task の全 event を読む。停止が数千に育ったら判定の確定を SQL で先に絞る
function stopTargets(db: Db): StopTarget[] {
  return listEventsOfKinds(db, ["session_stopped_by_human"]).flatMap((stop): StopTarget[] => {
    const task_id = stop.task_id!;
    if (getTask(db, task_id)?.interview_target_id != null || resolvedStopReason(db, stop.payload) === undefined) return [];
    const events = listEvents(db, task_id);
    const session = sessionOf(events, stop);
    if (!session?.exited || projectionPending(db, session.spawned.id)) return [];
    if (events.some(({ id, kind }) => kind === "task_cancelled_directly" && session.spawned.id < id && id < stop.id)) return [];
    return [{ task_id, stop, session: { events, ...session }, judged: stopJudgments(events).get(stop.id) }];
  });
}

/** sweep の対象(ADR 0164 決定1): 異議群ごとの帰責の状態のうち、あるべき結果が無いもの —— 第2回を待つ異議群
 *  (初回の `uncertain` と未帰責、ADR 0168 決定3)で、その異議群を覆う RCA 子(ADR 0171 決定2)がすべて決着したものは第2回、確定した異議群は
 *  その帰責を出所とする candidate が無いもの の起草(後の異議群があっても外さない、ADR 0170 決定1)—— と、
 *  注釈の無い統合点レビューの配分評価(ADR 0172 決定1)。sweep と打ち切りの一覧が同じ集合を読む。 */
type RefireTarget = { task_id: string } & (
  | { refire: "second_round"; source: SecondRoundSource }
  | { refire: "draft"; attribution: Attribution }
  | ({ refire: "draft" } & StopTarget & { judged: EventRowOf<"stop_attributed"> })
  | { refire: "allocation"; allocation: AllocationTarget }
  | ({ refire: "stop_attribution" } & StopTarget)
);
function refireTargets(db: Db): RefireTarget[] {
  const drafted = new Set(
    (db.prepare("SELECT CAST(source_ref AS INTEGER) AS id FROM memory_entries WHERE source_type = 'event'").all() as { id: number }[]).map((r) => r.id),
  );
  return attributionStates(db).flatMap((state): RefireTarget[] => {
    if ("awaiting" in state) {
      const rca = rcaChildren(db, state.task_id, bundleName(state.awaiting));
      return rca.length > 0 && settledAll(rca) ? [{ task_id: state.task_id, refire: "second_round", source: state.awaiting }] : [];
    }
    return drafted.has(state.confirmed.id) ? [] : [{ task_id: state.task_id, refire: "draft", attribution: state.confirmed }];
  })
    .concat(allocationTargets(db).map((a) => ({ task_id: a.reviewed_task_id, refire: "allocation", allocation: a })))
    .concat(
      stopTargets(db).flatMap((t): RefireTarget[] => {
        const { judged } = t;
        if (!judged) return [{ refire: "stop_attribution", ...t }];
        // 初回の uncertain は停止を材料にした RCA 子が全部決着したら第2回(第2回の uncertain は最終値、ADR 0164)
        if (judged.payload.round === "initial" && judged.payload.cause === "uncertain") {
          const rca = rcaChildren(db, t.task_id, t.stop.id);
          return rca.length > 0 && settledAll(rca) ? [{ refire: "stop_attribution", ...t }] : [];
        }
        return drafted.has(judged.id) ? [] : [{ refire: "draft", ...t, judged }];
      }),
    );
}

/** sweep(ADR 0164 決定1・4): 第2回の帰責・起草・配分評価を撃つ唯一の契機(ADR 0169 決定1 / ADR 0172 決定1)。pickup の poll が同期で呼び、
 *  対象を fire-and-forget で撃つ —— 1回目も撃ち直しもここから出る。
 *  起草の規則・回数・間隔・in-flight・撃てるか は撃つ側(`draftBehaviorCandidate` / `draftStopBehaviorCandidate` / `attributeSecondRound` / `attributeStop` / `reviewAllocation`)が見る。
 *  初回の帰責は撃ち直さない(ADR 0168 決定1)。 */
export function refireRetrospectiveCalls(db: Db, deps: RetrospectiveCallDeps, now: () => Date): void {
  for (const target of refireTargets(db)) {
    if (target.refire === "second_round") {
      fireAndForget(attributeSecondRound(db, deps, target.task_id, target.source, now), `entry ${target.source.entry_id}`);
    } else if (target.refire === "draft") {
      if ("attribution" in target) fireAndForget(draftBehaviorCandidate(db, deps, target.attribution, now), `entry ${target.attribution.entry_id}`);
      else fireAndForget(draftStopBehaviorCandidate(db, deps, target, target.judged, now), `stop ${target.stop.id}`);
    } else if (target.refire === "stop_attribution") {
      fireAndForget(attributeStop(db, deps, target, now), `stop ${target.stop.id}`);
    } else {
      fireAndForget(reviewAllocation(db, deps, target.allocation, now), `allocation review ${target.allocation.review_task_id}`);
    }
  }
}

type Titled = { id: string; title: string };
/** 打ち切りの行: 配分評価は review と被レビュー task、起草と第2回は異議された entry とその帰責、停止の帰責と停止からの起草は停止の理由
 *  (entry を持たない。起草はその判定の cause と round も)。 */
type HaltedRefire = { target: number; task: Titled; last_failure: { reason: string; at: string } } & (
  | { refire: "allocation"; review: Titled }
  | { refire: "stop_attribution"; stop: { reason: string } }
  | { refire: "draft"; stop: { reason: string }; cause: Cause; round: AttributionRound }
  | { refire: "draft" | "second_round"; entry: { id: number; text: string }; cause: Cause | null; round: "initial" | "after_rca" }
);

/** 撃ち直しを打ち切った振り返り Board call(ADR 0164 決定5 / ADR 0172 決定3): 撃ち直しの対象のうち、直近の Retry 以降に撃って
 *  3回失敗し Dismiss が無いもの。行が閉じるのは撃ち直しの成功(対象から外れる)と Dismiss だけ。 */
export function listHaltedRefires(db: Db): HaltedRefire[] {
  const current = currentAttributions(db);
  const titled = (id: string) => ({ id, title: getTask(db, id)!.title });
  return refireTargets(db).flatMap((t): HaltedRefire[] => {
    const target =
      t.refire === "draft"
        ? "attribution" in t ? t.attribution.id : t.judged.id
        : t.refire === "second_round" ? bundleName(t.source) : t.refire === "stop_attribution" ? t.stop.id : t.allocation.completed_event_id;
    const { n, last_id, dismissed } = refireFailures(db, { refire: t.refire, target });
    if (dismissed || n < MAX_FIRED_FAILURES) return [];
    const failure = getEvent(db, last_id!)!;
    const payload = failure.payload as Extract<EventPayload, { kind: (typeof REFIRE)[keyof typeof REFIRE]["failed"] }>;
    const last_failure = { reason: payload.reason, at: failure.created_at };
    if (t.refire === "allocation") return [{ refire: t.refire, target, review: titled(t.allocation.review_task_id), task: titled(t.task_id), last_failure }];
    if ("stop" in t) {
      const stop = { reason: humanStopReason(db, t.stop.payload) };
      if (t.refire === "stop_attribution") return [{ refire: t.refire, target, stop, task: titled(t.task_id), last_failure }];
      return [{ refire: t.refire, target, stop, cause: t.judged.payload.cause, round: t.judged.payload.round, task: titled(t.task_id), last_failure }];
    }
    const failed = payload as Extract<EventPayload, { kind: "memory_draft_failed" } & { log_entry_id: number }> | Extract<EventPayload, { kind: "objection_attribution_failed" }>;
    const entry_id = failed.kind === "memory_draft_failed" ? failed.log_entry_id : failed.entry_id;
    const { round } = failed;
    const entry = getEvent(db, entry_id) as ObjectableEntry;
    return [
      {
        refire: t.refire,
        target,
        entry: { id: entry_id, text: rowText(logRow(entry)) },
        task: titled(t.task_id),
        // 最後の異議群が未帰責の entry は cause が空(ADR 0168 決定3 / ADR 0170 決定2)
        cause: current.get(entry_id)?.cause ?? null,
        round,
        last_failure,
      },
    ];
  });
}

/** 打ち切りの行への人間の Retry(もう3回撃つ)/ Dismiss(二度と撃たない)。追記だけの event で、打ち切りでない対象は DomainError。 */
export function markHaltedRefire(db: Db, kind: "refire_retried" | "refire_dismissed", key: RefireKey, origin: "webui" | "mcp", now: Date): number {
  const row = listHaltedRefires(db).find((r) => r.refire === key.refire && r.target === key.target);
  if (!row) throw new DomainError(`no halted ${key.refire} refire for target ${key.target}`);
  return appendEvent(db, { taskId: row.task.id, actorId: HUMAN_ACTOR_ID, origin, payload: { kind, ...key }, at: now });
}

/** 帰責の入力を異議群から組む: 異議エントリ本文・steering 列・`before`(event id)より前の作業記録。 */
function objectionInput(db: Db, deps: SessionRecordDeps, attribution: SecondRoundSource, before: number): AttributionInput {
  const entry = requireLogEntry(db, attribution.entry_id);
  if (!isWorkerEvent(entry)) throw new DomainError(`entry ${entry.id} was not written by a worker session`);
  return {
    entry_id: entry.id,
    entry: logRows(db, [entry])[0]!,
    actor: entry.actor_id,
    steering: objectionsById(db, entry.id, attribution.objection_event_ids).map((o) => o.comment),
    task_log: taskLogRows(db, entry.task_id, before),
    ...objectionSessionFields(db, deps, entry),
    ...writtenBodies(db, entry),
  };
}

type WorkerLogEntry = ObjectableEntry & { origin: "worker" };

/** ADR 0437 決定1: worker の行だけが session を引く。窓に入らない行(#3978)は session の記録を読めない形にする。 */
function objectionSessionFields(db: Db, deps: SessionRecordDeps, entry: WorkerLogEntry): ReturnType<typeof sessionReads> & Pick<AttributionInput, "notes" | "commits" | "human_stop"> {
  const events = listEvents(db, entry.task_id);
  const session = sessionOf(events, entry);
  if (!session) return { notes: [], commits: null, memory_read: [], agent_definition: null, board_text: [], task: null, skills: null, skills_followed: null };
  const { stopped } = session;
  // 作業記録は、session の分だけでなく task の当時の全部を呼び手が渡す
  const { notes, commits } = sessionRecord(db, deps, { events, ...session });
  return {
    notes,
    commits,
    ...sessionReads(db, deps.recordDir, entry, { events, ...session }),
    // 人間の証言は作業記録の切れ目で切らず、生で読む(ADR 0308 決定1)。
    ...(stopped && { human_stop: { reason: humanStopReason(db, stopped.payload) } }),
  };
}

/** 異議された entry までに session が読んだもの。 */
function sessionReads(db: Db, recordDir: string | undefined, entry: WorkerLogEntry, session: Session) {
  // 走行中の session もその時点の transcript から投影する(ADR 0325 決定5)
  const projected = projectSession(recordDir, session.events, session.spawned);
  return { ...readsIn(db, recordDir, entry, session), ...skillFields(session.spawned, projected?.episode ?? null, projected?.lines ?? null, entry) };
}

/** 帰責の judge に渡す当時版(ADR 0291 決定2 / ADR 0314 決定3): spawn で記録した prompt の部分の text。`builtin` /
 *  `registry_commit` は `definition` 部分の写しで、`authority` は出所の印を持つ(決定5)。組まなかった節は null。 */
export interface AgentDefinitionThen {
  registry_commit: string;
  builtin: boolean;
  body: string;
  authority: Omit<NonNullable<RecordedDefinition["authority"]>, "part"> | null;
  roster: string | null;
}

/** `spawned` の session の prompt から、当時版・盤面の文・workspace の指示・task 固有の文面を読む(ADR 0314 決定2 / ADR 0326 決定4・追記)。 */
function recordedThen(recordDir: string | undefined, spawned: EventRow): Pick<AttributionInput, "agent_definition" | "board_text" | "workspace_instructions" | "task"> {
  const prompt = recordDir === undefined ? null : new TranscriptStore(recordDir).readPrompt(spawned.task_id!, spawned.id);
  if (!prompt) return { agent_definition: null, board_text: [], task: null };
  const { definition, authority, roster } = recordedDefinition(prompt);
  return {
    agent_definition: {
      registry_commit: definition.registry_commit,
      builtin: definition.builtin,
      body: definition.text,
      authority: authority ? { source: authority.source, profile: authority.profile, text: authority.text } : null,
      roster: roster?.text ?? null,
    },
    board_text: prompt.board.flatMap((part) => (BOARD_TEXT_PARTS.includes(part.part) ? [part.text] : [])),
    ...(prompt.harness === "codex" && prompt.workspaceInstructions !== undefined && { workspace_instructions: prompt.workspaceInstructions }),
    task: prompt.task,
  };
}

/** `anchor`(異議された entry か人間の停止)の session が読んだもの —— spawn の当時版と盤面の文(ADR 0314 決定3・4)と読んだ記憶。読んだ記憶は、anchor を
 *  決めた時点(`decidedAt`)より前の pull が read に数える記憶(ADR 0166 決定2、数え方は readPulls)と、その spawn で注入された Definition(ADR 0291 決定6)。
 *  event 順で組み、transcript には依らない —— Precedent の memory_entries_read より広くてよい(issue #1045)。 */
function readsIn(db: Db, recordDir: string | undefined, anchor: EventRow, { events, spawned, inSession }: Session) {
  const decided = decidedAt(anchor, events, inSession);
  const pulls = events.flatMap((e) => (e.payload.kind === "memory_pulled" && e.id < decided && inSession(e) ? [e.payload] : []));
  const pulled = readPulls(events, spawned.id, pulls);
  const injected = events.flatMap(({ payload: p }) => (p.kind === "memory_injected" && p.worker_spawned_event_id === spawned.id ? p.entries.map((e) => e.id) : []));
  return {
    memory_read: memoryBodies(db, [...new Set([...injected, ...pulled])]).filter((m) => m.kind === "definition" || pulled.includes(m.id)),
    ...recordedThen(recordDir, spawned),
  };
}

/** 記憶の書き込みの行(memory_written)が作った・無効化したエントリの本文。他の行は欄を持たない。 */
function writtenBodies(db: Db, entry: ObjectableEntry): Pick<AttributionInput, "written"> {
  return entry.payload.kind === "memory_written" ? { written: memoryBodies(db, [...entry.payload.created, ...entry.payload.invalidated]) } : {};
}

function memoryBodies(db: Db, ids: number[]): AttributionInput["memory_read"] {
  // shortcut: 数件の id を引くのに記憶の全件を読む。記憶が数万に育って commit が重くなったら id で引く読み口を足す
  const byId = new Map(listMemoryEntries(db, {}).map((m) => [m.id, m]));
  return ids.map((id) => {
    const { kind, title, text } = byId.get(id)!;
    return { id, kind, title, text };
  });
}

/** 異議の帰責から起草する(issue #617): 学ぶのは異議されたエントリの書き手、入力は帰責と同じ材料からメモと commit を除いたもの(第2回なら RCA の findings つき)。 */
async function draftBehaviorCandidate(db: Db, deps: RetrospectiveCallDeps, attribution: Attribution, now: () => Date): Promise<void> {
  const entry = requireLogEntry(db, attribution.entry_id);
  await draftCandidate(db, deps, {
    attribution,
    taskId: entry.task_id,
    worker: entry.actor_id,
    material: { log_entry_id: entry.id },
    prepare: () => {
      const input = forDrafter(attribution.round === "initial" ? objectionInput(db, deps, attribution, readCut(attribution)) : secondRoundInput(db, deps, entry.task_id, attribution));
      return (client, index, setting) => client.draft({ ...input, entry: withoutNotes([input.entry])[0]!, index }, setting);
    },
  }, now);
}

/** 停止の帰責から起草する(ADR 0310 決定4): 学ぶのは止められた session の worker、入力は停止の判事の欄からメモと commit を除いたもの(第2回なら RCA の所見つき)、失敗 event は停止を `stop_event_id` で指す。 */
async function draftStopBehaviorCandidate(db: Db, deps: RetrospectiveCallDeps, target: StopTarget, judgment: EventRowOf<"stop_attributed">, now: () => Date): Promise<void> {
  const { cause, round } = judgment.payload;
  const worker = target.session.spawned.actor_id;
  if (worker === HUMAN_ACTOR_ID) return;
  await draftCandidate(db, deps, {
    attribution: { id: judgment.id, cause, round },
    taskId: target.task_id,
    worker,
    material: { stop_event_id: target.stop.id },
    prepare: () => {
      const { actions, ...input } = forDrafter(stopInput(db, deps, target, round));
      return (client, index, setting) => client.draftFromStop({ ...input, actions: actions && { calls: actions.calls, decisions: actions.decisions }, index }, setting);
    },
  }, now);
}

/** 起草の出所: 帰責 event、学ぶ worker とその task、失敗 event が指す材料、入力を組んで起草 client を撃つ口(撃つ区間の中で呼ぶ —— 組めなければ撃って失敗した、ADR 0336 決定1)。 */
type DraftSource = {
  attribution: { id: number; cause: Cause; round: AttributionRound };
  taskId: string;
  worker: string;
  material: { log_entry_id: number } | { stop_event_id: number };
  prepare: () => (client: BehaviorDraftClient, index: string | null, setting: BoardCallSetting) => Promise<BoardCallAnswer<BehaviorDraft>>;
};

/** 帰責が起草に向く出所から Board call で Behavior candidate を起草する(ADR 0120 決定1(b)(c) / issue #617、停止は ADR 0310 決定4):
 *  初回は `preference` だけ、第2回は学習向きの cause すべて(入力に RCA の findings を足す)。
 *  起草 client の無い盤面・宛先の agent がいない起草(文面の書き手が人間か盤面の
 *  `task_ambiguity` / `missing_information`、ADR 0164 決定2)・workspace の無い task は何もしない。主題つきの task の行は scope null
 *  (盤面全体)に起草し、INDEX もその視界で組む(ADR 0279 決定1)。宛先は cause から導出し
 *  (ADR 0115 決定4)、Board call の `addressee` は `preference` だけが読む。撃てなかったら何も書かず、
 *  撃って失敗したら —— 入力が組めないときも、書き込みが一木の門(ADR 0178)に当たったときも(ADR 0336 決定1)—— `memory_draft_failed` を残す(ADR 0164 決定3。行の拒否と認証失敗は除く、ADR 0202・0205)。poll の sweep が fire-and-forget で撃つ
 *  (第2回と停止の帰責は判定の追記の直後、ADR 0169)ので poll を止めない。 */
async function draftCandidate(db: Db, deps: RetrospectiveCallDeps, { attribution, taskId, worker, material, prepare }: DraftSource, now: () => Date): Promise<void> {
  const { cause, round } = attribution;
  const drafts = round === "initial" ? cause === "preference" : LEARNING_CAUSES.includes(cause);
  if (!deps.behaviorDraftClient || !drafts) return;
  // preference の宛先は Board call が選ぶ。他の cause は導出し、文面の書き手が agent でなければ起草しない
  const derived = cause === "preference" ? null : decidedSkip(() => learningTarget(cause, worker, getTextAuthor(db, taskId), cause === "missing_information" ? "behavior" : undefined));
  if (derived === undefined) return;
  // 宛先の agent が registry から消えていれば学ぶ相手がいない —— 文面の書き手が人間のときと同じく起草しない(ADR 0173 決定4)。
  // preference の宛先は Board call が選ぶが、学ぶのは行の(停止なら session の)worker
  const learner = derived ? (derived.kind === "behavior" ? derived.addressee : null) : worker;
  if (learner !== null && deps.agentRegistered && !deps.agentRegistered(learner)) return;
  const task = getTask(db, taskId)!;
  const scope = decidedSkip(() => learnedScope(db, deps, task));
  if (scope === undefined) return; // workspace の無い task は Memory の置き場が無く、何度撃っても同じ —— 宛先の無い起草と同じく何も残さない
  // ADR 0435 決定1 / ADR 0173 決定4: 記録が今の宣言と食い違う task は今の登録に学ぶ相手がいない —— 宛先のいない起草と同じく起草しない
  if (!learnsInScope(db, currentDeclarations(deps), taskId, scope)) return;
  await singleFlight(db, `draft:${attribution.id}`, async () => {
    if (!refireDue(db, { refire: "draft", target: attribution.id }, now())) return;
    const call = boardCallSetting(db, deps.behaviorDraftClient, now(), deps.containers);
    if ("unavailable" in call) return;
    await fireSpan(db, call, "behavior_draft", taskId, now, {
      build: () => {
        const fire = prepare();
        // INDEX は撃つ時点のもの(ADR 0164 決定4)。関連 leaf は spawn 時の view で引き、ここでは訳さない(ADR 0175 決定6)
        const query = latestEventOfTask(db, taskId, "memory_injected")?.payload.query;
        // INDEX は workspace の今の宣言の視界で組む(ADR 0435 決定1)。宣言の無い名前の視界は盤面全体だけ
        return { fire, index: memoryIndex(db, task, scope === null ? null : (currentDeclarations(deps)(scope) ?? null), worker, query).section };
      },
      judge: (client, { fire, index }, setting) => fire(client, index, setting),
      record: ({ addressee, ...fields }) => {
        createBehaviorCandidate(
          db,
          memoryWriteDeps(currentDeclarations(deps)),
          {
            ...fields,
            scope,
            addressee: derived?.kind === "behavior" ? derived.addressee : addressee === "all" ? null : worker,
            source: { event_id: attribution.id },
            author: { activity: "board", name: BOARD_ACTOR_ID },
          },
          "board",
          now(),
        );
      },
      failed: (reason) =>
        appendEvent(db, {
          taskId,
          actorId: BOARD_ACTOR_ID,
          origin: "board",
          payload: { kind: "memory_draft_failed", ...material, round, attribution_event_id: attribution.id, reason },
          at: now(),
        }),
    });
  });
}

/** 起草の skip の述語を走らせ、DomainError(決めた skip)なら undefined を返す。ADR 0336 決定3: それ以外の throw は
 *  分類されない盤面のバグの印なので、飲まずに sweep の fire-and-forget の console へ通す。 */
function decidedSkip<T>(predicate: () => T): T | undefined {
  try {
    return predicate();
  } catch (err) {
    if (err instanceof DomainError) return undefined;
    throw err;
  }
}

/** 起草の盤面: 既定の workspace と registry —— 記憶の書き込みはその今の宣言で記録を付ける(ADR 0435 決定1)。 */
type DraftBoard = { workspace?: WorkspaceConfig; resolveWorkspace?: WorkspaceResolver };

/** 行から学んだ記憶の置き場(起草と propose_from_material が共有): 行の主題を持つ task(meta-review とその系譜)の行は盤面全体(null)、
 *  他は task の workspace(memoryScope —— 解決できなければ投げる)。meta-review は workspace を持たない仕事で、子はそれを継ぐ(ADR 0279 決定1 / ADR 0283 決定1)。 */
const learnedScope = (db: Db, board: DraftBoard, task: Task): string | null =>
  lineageSubjectOf(db, task.id) === null ? memoryScope(board, task) : null;

/** 行から学んだ記憶をその置き場に書けるか(ADR 0435 決定1、起草と propose_from_material が共有): 盤面全体は比べず、workspace の置き場は
 *  task の記録が今の宣言と一致するときだけ —— 記録の無い task も、git が答えられない比べ方も書かない側。 */
function learnsInScope(db: Db, declarations: Declarations, taskId: string, scope: string | null): boolean {
  return declaredSight(declarations).inSight(taskRecordOf(db, taskId, scope));
}

/** 初回の帰責の判定が読んだ作業記録の切れ目(この event id より前、#1572)。 */
const readCut = (initial: Attribution) => (initial.decision_log_through === undefined ? initial.id : initial.decision_log_through + 1);

const LEARNING_CAUSES: readonly Cause[] = ["capability", "preference", "task_ambiguity", "missing_information"];

/** 学習の行き先を cause から導出する(ADR 0115 決定4)。`as` は `missing_information` だけが
 *  要り、Knowledge は宛先を持たない。Behavior の宛先が agent に落ちなければ DomainError。 */
function learningTarget(
  cause: Cause,
  entryWorker: string,
  textAuthor: string,
  as?: "behavior" | "knowledge",
): { kind: "behavior"; addressee: string } | { kind: "knowledge" } {
  if (!LEARNING_CAUSES.includes(cause)) throw new DomainError(`the entry's cause is ${cause}: nothing to learn from it`);
  if ((cause === "missing_information") !== (as !== undefined)) {
    throw new DomainError('as ("behavior" or "knowledge") is required for a missing_information entry and only for it');
  }
  const toTextAuthor = () => {
    // 盤面(BOARD_ACTOR_ID)も agent ではない —— 宛先にしても注入はどこにも一致しない
    if (isNonAgentActorId(textAuthor)) {
      throw new DomainError("the task's text was not written by an agent: there is no agent to address a behavior to");
    }
    return { kind: "behavior" as const, addressee: textAuthor };
  };
  switch (cause) {
    case "capability":
    case "preference":
      return { kind: "behavior", addressee: entryWorker };
    case "task_ambiguity":
      return toTextAuthor();
    case "missing_information":
      return as === "knowledge" ? { kind: "knowledge" } : toTextAuthor();
    default:
      throw new DomainError(`the entry's cause is ${cause}: nothing to learn from it`);
  }
}

/** RCA の起草 verb `propose_from_material`(spec #615 B / issue #1077): 異議エントリへの所見を記憶にする。
 *  門は列を足さず構造で引き(ADR 0120 決定1(a))、kind と宛先はその review が材料にした異議群の判定(ADR 0171 決定3)の
 *  cause から導く(ADR 0115 決定4)。材料に無い entry(同じ task で別 session に異議されたもの)は拒む。材料が停止の RCA は
 *  その停止の id を material_id に指し、停止の帰責から導く(ADR 0310 決定4、`learnedFrom`)。
 *  書いた記憶とエントリを結ぶ記録を呼んだ RCA に、店の書き込みと同じ transaction で残す(ADR 0280 決定1)。 */
export function proposeFromMaterial(
  db: Db,
  reviewId: string,
  input: { material_id: number; path: string; title: string; text: string; as?: "behavior" | "knowledge"; based_on_decision?: number },
  board: DraftBoard,
  author: string,
  now: Date,
  writeDeps: MemoryWriteDeps,
): { memory_entry_id: number; event_id: number } {
  const { material_id, as, based_on_decision, ...fields } = input;
  const task = getTask(db, reviewId);
  // 門は RCA か(boardVerbsOf の伏せと同じ isRca —— ADR 0438 決定1)。親の検査は型を絞るだけ(RCA は異議・停止された task の子に立つ)
  if (!isRca(db, reviewId) || task?.parent_id == null) {
    throw new DomainError("propose_from_material is only for a review of an objected or stopped task");
  }
  const { worker, attribution } = learnedFrom(db, task, material_id);
  // 覆う異議群が未帰責なら uncertain と同じに読む(ADR 0168 決定3)—— learningTarget が拒否する
  const target = learningTarget(attribution?.cause ?? "uncertain", worker, getTextAuthor(db, task.parent_id), as);
  if ((target.kind === "knowledge") !== (based_on_decision !== undefined)) {
    throw new DomainError("based_on_decision is required for a knowledge entry and only for it");
  }
  const scope = learnedScope(db, board, getTask(db, task.parent_id)!);
  if (!learnsInScope(db, writeDeps.declarations, task.parent_id, scope)) {
    throw new DomainError(
      `task ${task.parent_id} ran under an earlier registration of workspace ${scope} (its record does not match the workspace's current declaration), so nothing it teaches is written into the current registration's memory: complete this review without proposing from it —— carrying a task's lessons to another repo is a human's hand-over, not a review's`,
    );
  }
  const entryInput = {
    ...fields,
    scope,
    source: { event_id: based_on_decision === undefined ? attribution!.id : requireDecision(db, based_on_decision, reviewId) },
    author: { activity: "rca" as const, name: author },
    writerTask: reviewId,
  };
  return db.transaction(() => {
    const written =
      target.kind === "knowledge"
        ? recordKnowledge(db, writeDeps, entryInput, "worker", now, reviewId)
        : createBehaviorCandidate(db, writeDeps, { ...entryInput, addressee: target.addressee }, "worker", now);
    // 記憶の id は店の作成 event の id(Knowledge の event_id は書き込みの行の id)
    const payload = { kind: "proposed_from_material" as const, material_id, memory_event_id: written.entry_id };
    appendEvent(db, { taskId: reviewId, actorId: author, origin: "worker", payload, at: now });
    return { memory_entry_id: written.entry_id, event_id: written.event_id };
  })();
}

/** 起草の出所(propose_from_material): 材料の停止ならその session の worker と、その停止の最新の帰責(ADR 0310 決定4 —— 後の判定が有効)。
 *  他は異議されたエントリの書き手と、review の材料の異議群の帰責(ADR 0171 決定3)。材料に無い id・人間の書いたものは拒む。 */
function learnedFrom(db: Db, review: Task, material_id: number): { worker: string; attribution: { id: number; cause: Cause } | undefined } {
  const stop = materialStop(db, review.id);
  if (stop) {
    if (material_id !== stop.id) throw new DomainError(`id ${material_id} is not the stop this review was opened on`);
    const { events, spawned } = stoppedSession(db, stop);
    const worker = spawned.actor_id;
    if (worker === HUMAN_ACTOR_ID) throw new DomainError(`stop ${material_id} stopped a session a human ran`);
    const judged = events.flatMap(({ id, payload: p }) => (p.kind === "stop_attributed" && p.stop_event_id === stop.id ? [{ id, cause: p.cause }] : [])).at(-1);
    return { worker, attribution: judged };
  }
  const entry = getEvent(db, material_id);
  if (!isObjectableEntry(entry) || entry.task_id !== review.parent_id) {
    throw new DomainError(`entry ${material_id} is not a log entry of your parent task`);
  }
  if (entryObjections(db, [material_id]).length === 0) throw new DomainError(`entry ${material_id} carries no objection`);
  if (!isWorkerEvent(entry)) throw new DomainError(`entry ${material_id} was not written by a worker session`);
  const opened = latestEventOfTask(db, review.id, "task_registered")!.payload.opened_on_event_ids ?? [];
  const bundle = objectionBundles(db, [material_id]).get(material_id)?.find((b) => opened.includes(bundleName(b)));
  if (!bundle) throw new DomainError(`entry ${material_id} is not in this review's material`);
  return { worker: entry.actor_id, attribution: bundle.attribution };
}

/** 材料が停止の RCA のその停止(ADR 0310 決定4): 登録の opened_on_event_ids が指す event が停止なら。材料が異議の RCA・RCA でない task は undefined。 */
export function materialStop(db: Db, reviewId: string): EventRowOf<"session_stopped_by_human"> | undefined {
  const [material] = rcaMaterialAnchors(db, reviewId);
  return material?.anchor.payload.kind === "session_stopped_by_human" ? (material.anchor as EventRowOf<"session_stopped_by_human">) : undefined;
}

/** 材料が停止の RCA の get_current_task に注入する、止められた session の行動列(ADR 0310 決定2・4、判事と同じ形)。他の task には欄ごと無い。 */
export function stopMaterialActions(db: Db, reviewId: string): { actions: StopAttributionInput["actions"] } | undefined {
  const stop = materialStop(db, reviewId);
  return stop && { actions: sessionActions(db, stoppedSession(db, stop).spawned.id) };
}

/** 材料の session 1つの記録 —— 応答が続くときは、その応答に載る分の欄だけを持つ。`material` はその session の材料の id で、session を名指す。 */
type MaterialSession = { material: number[] } & Partial<Pick<StopAttributionInput, "task_log" | "notes" | "commits">>;

/** RCA の get_current_task に注入する、材料の行か停止の session ごとの記録の全部(ADR 0551 決定5)を、記録・メモ・commit の1件ずつに分けた行(ADR 0195:
 *  1つの session が応答予算を超えても続きで読めるように)。空か null の欄は session の先頭の行が持つ —— 欄が無ければ、その行は別の応答にある。session の spawn が引けない材料は載らない。 */
export function rcaMaterialRows(db: Db, deps: SessionRecordDeps, reviewId: string): Array<{ id: string; entry: MaterialSession }> {
  const sessions = new Map<number, { material: Set<number>; anchor: EventRow }>();
  for (const { anchor, spawned } of rcaMaterialAnchors(db, reviewId)) {
    if (!spawned) continue;
    const found = sessions.get(spawned.id) ?? { material: new Set<number>(), anchor };
    sessions.set(spawned.id, found);
    found.material.add(anchor.id);
  }
  return [...sessions].flatMap(([spawnedId, { material: ids, anchor }]) => {
    const material = [...ids].sort((a, b) => a - b);
    const events = listEvents(db, anchor.task_id!);
    const { task_log, notes, commits } = sessionRecord(db, deps, { events, ...sessionOf(events, anchor)! });
    const row = (key: string | number, fields: Omit<MaterialSession, "material">) => ({ id: `material_session:${spawnedId}:${key}`, entry: { material, ...fields } });
    return [
      row("start", { ...(task_log.length === 0 && { task_log }), ...(notes.length === 0 && { notes }), ...(!commits?.length && { commits }) }),
      ...task_log.map((record) => row(record.id, { task_log: [record] })),
      ...notes.map((note) => row(note.id, { notes: [note] })),
      ...(commits ?? []).map((subject, i) => row(`commit:${i}`, { commits: [subject] })),
    ];
  });
}

/** 1つの応答に載った行を、session ごとの記録に戻す。 */
export function joinMaterialRows(entries: readonly MaterialSession[]): MaterialSession[] {
  const out: MaterialSession[] = [];
  for (const { material, task_log, notes, commits } of entries) {
    const last = out.at(-1);
    // 1つの材料は1つの session にだけ属す
    if (last?.material[0] !== material[0]) {
      out.push({ material, ...(task_log && { task_log }), ...(notes && { notes }), ...(commits !== undefined && { commits }) });
      continue;
    }
    if (task_log) last!.task_log = [...(last!.task_log ?? []), ...task_log];
    if (notes) last!.notes = [...(last!.notes ?? []), ...notes];
    if (commits) last!.commits = [...(last!.commits ?? []), ...commits];
  }
  return out;
}

/** 停止した session: 止められた task の event と、その停止を覆う spawn(停止は必ず spawn の後に書かれる)。 */
function stoppedSession(db: Db, stop: EventRowOf<"session_stopped_by_human">): { events: EventRow[]; spawned: EventRow } {
  const events = listEvents(db, stop.task_id!);
  return { events, spawned: sessionSpawnOf(events, stop)! };
}

/** RCA の材料: 停止ならその停止 event、異議なら登録の異議 id が指すエントリ(ADR 0278 決定5)。complete_rca が検査し、
 *  get_current_task が `material` で渡す同じ id の列(ADR 0322 決定4)。 */
export function rcaMaterial(db: Db, reviewId: string): number[] {
  return [...new Set(rcaMaterialAnchors(db, reviewId).map(({ anchor }) => anchor.id))].sort((a, b) => a - b);
}

/** RCA の完了(ADR 0278 決定2〜5 / ADR 0280): 材料の各エントリはちょうど1つの所見に入り、足りない・重なる・材料に無いエントリは
 *  名指して拒み何も記録しない。所見ごとの行為は記録から列挙する —— この RCA の起草の記録のうち所見の material と交わるものの記憶と、
 *  この RCA の修理子(子は全所見に載る RCA 単位の近似、#2279)。行為の無い所見だけが no_act を要し、行為のある所見への
 *  no_act は受け取って何もしない。所見1つが型つきの判断ログ1行で、文は盤面が組み、完了と同じ transaction で書く。
 *  行と拒否文は id を材料の種類で名指す(異議の RCA は entries、停止の RCA は stop)。 */
export function completeRca(
  db: Db,
  review: Task,
  { findings, completion_report }: { findings: Array<{ material: number[]; root_cause: string; no_act?: true }>; completion_report?: string },
  actorId: string,
  now: Date,
  origin: EventOrigin,
): Task {
  if (!isRca(db, review.id)) throw new DomainError("only an RCA completes with complete_rca");
  const stop = materialStop(db, review.id);
  const noun = stop ? "stop" : "entries";
  if (findings.some((f) => f.material.length === 0)) throw new DomainError(`a finding names no ${noun}`);
  if (findings.some((f) => whyBlank(f.root_cause))) throw new DomainError("every finding requires a root_cause");
  const reviewMaterial = rcaMaterial(db, review.id);
  const given = findings.flatMap((f) => f.material);
  const ids = (list: number[]) => [...new Set(list)].join(", ");
  const unknown = given.filter((id) => !reviewMaterial.includes(id));
  const repeated = given.filter((id, i) => given.indexOf(id) !== i);
  const missing = reviewMaterial.filter((id) => !given.includes(id));
  const drafted = listEvents(db, review.id).flatMap(({ payload }) => (payload.kind === "proposed_from_material" ? [payload] : []));
  const repairs = repairChildren(db, review.id);
  const judged = findings.map(({ material, root_cause, no_act }) => {
    const memories = drafted
      .filter((d) => material.includes(d.material_id))
      .flatMap(({ memory_event_id: id }) => {
        const created = getEvent(db, id)?.payload;
        return created?.kind === "memory_entry_created" ? [{ id, kind: created.entry.kind }] : [];
      });
    const acts = [...memories.map(({ id, kind }) => `${kind === "behavior" ? "behavior candidate" : kind} #${id}`), ...repairs.map(({ id }) => `repair ${id}`)];
    // 行為のある所見への no_act は受け取って載せない(ADR 0278 決定3)
    const judgment = { kind: "rca" as const, material, root_cause: normalizeText(root_cause), memories, repairs, ...(!acts.length && no_act && { no_act }) };
    const named = `${noun} ${material.join(", ")}`;
    const line = acts.length ? `${named} → ${acts.join(", ")} — ${judgment.root_cause}` : `no_act: ${named} — ${judgment.root_cause}`;
    return { judgment, line, unjustified: !acts.length && !no_act };
  });
  const unjustified = judged.flatMap((j) => (j.unjustified ? j.judgment.material : []));
  const refusals = [
    unknown.length > 0 && `not in this RCA's material: ${noun} ${ids(unknown)}`,
    repeated.length > 0 && `named more than once: ${noun} ${ids(repeated)}`,
    missing.length > 0 && `in no finding: ${noun} ${ids(missing)}`,
    unjustified.length > 0 && `without an act or no_act: ${noun} ${ids(unjustified)} — draft from them, file a repair, or pass no_act: true`,
  ].filter(Boolean);
  if (refusals.length > 0) throw new DomainError(refusals.join("; "));
  return db.transaction(() => {
    for (const { judgment, line } of judged) {
      appendEvent(db, { taskId: review.id, actorId, origin, payload: { kind: "decision_logged", line, judgment }, at: now });
    }
    return finishTask(db, review, completionReportRecords(completion_report), actorId, now, origin);
  })();
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
