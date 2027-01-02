// 会話の記録を発言にまとめる規則。WebUI へは src/webui-rules.ts が届けるので、DB や fs に触れてはならない。
import type { Handling } from "./task-log.js";
import type { ConversationTexts, WireContract } from "./wire-contract.js";

type Conversation = WireContract["GET /api/conversations/:id"];
export type ConversationEntry = Conversation["entries"][number];
type EntryOf<K extends ConversationEntry["kind"]> = Extract<ConversationEntry, { kind: K }>;

/** 1つの session の指摘か、指摘への答えを、扱いごとに分けて1つの発言にまとめたもの。 */
type GroupedMessage = { kind: "findings" | "finding_answers"; groups: Array<{ handling: Handling; entries: EntryOf<"finding" | "finding_answer">[] }> };
/** 発言1つ: 記録1件か、指摘・指摘への答えのまとまり(ADR 0552 決定4・6 / ADR 0557 決定5)。 */
type ConversationMessage = Exclude<ConversationEntry, { kind: "finding" | "finding_answer" }> | GroupedMessage;

/** 1つの session の続いた記録。`first` は最初の記録で、記録の無い session では、走り始めたことが代わる(`kind` は無い)。質問と、session を言わない記録(回答・着地の結果・取りやめ)は、1件で1つ。`session` は書いた session で、人間と盤面の行には無い。
 *  `fold` は畳み(ADR 0552 決定7): `facts` は決定が基づかない判明で、メモと操作は `fold.session` が数だけを言う。
 *  `key` は読み直しても変わらない名前: session の最初のまとまりは session の id で、最初の記録が届いても同じまとまりのまま(開いた畳みが閉じない)。 */
interface ConversationBlock {
  key: number;
  first: Pick<ConversationEntry, "id" | "task_id" | "actor_id" | "created_at"> & { kind?: ConversationEntry["kind"] };
  session: BlockSession | undefined;
  fold: { session: BlockSession | undefined; facts: EntryOf<"fact">[] } | undefined;
  messages: ConversationMessage[];
}
type BlockSession = Conversation["sessions"][number] & { hue: number };

const HANDLINGS: readonly Handling[] = ["repair", "fixed", "tracked", "left", "not_a_problem"];

const GROUPED = { finding: "findings", finding_answer: "finding_answers" } as const;

const isKind = <K extends ConversationEntry["kind"]>(kind: K) => (entry: ConversationEntry): entry is EntryOf<K> => entry.kind === kind;

const blockKey = (entry: ConversationEntry) => ("worker_spawned_event_id" in entry ? `${entry.task_id} ${entry.actor_id} ${entry.worker_spawned_event_id}` : entry.id);

/** 会話の `index` 番目に走り始めた session の色相(度)。黄金角ずつ回すので、続く session ほど離れ、後の session が増えても変わらない。 */
export function sessionHue(rootId: string, index: number): number {
  const start = [...rootId].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 360, 0);
  return (start + index * 137.508) % 360;
}

/** 改められた記録の id → 改めた決定の id(書かれた順)。会話の外の決定を改めたものは入らない —— 飛ぶ先が無い。 */
export function amendments(entries: readonly ConversationEntry[]): Map<number, number[]> {
  const shown = new Set(entries.map(({ id }) => id));
  const amended = new Map<number, number[]>();
  for (const entry of entries) {
    if (entry.kind !== "decision" || entry.amends === undefined || !shown.has(entry.amends)) continue;
    amended.set(entry.amends, [...(amended.get(entry.amends) ?? []), entry.id]);
  }
  return amended;
}

/** メモか操作があるか、操作の記録が切れているか読めない。一覧が無いだけの session(走っている、1度も走らなかった)は当たらない。 */
const hasEvidence = ({ notes, operations }: Conversation["sessions"][number]) => notes > 0 || ("count" in operations ? operations.count > 0 || operations.cut : operations.missing === "unreadable");

/** 書かれた順の記録を、session ごとの発言にまとめる。畳みは session に1つで、その最初のまとまりに付く。記録の無い session も、畳みに読むものか知らせるものがあれば、
 *  走り始めた所にまとまりを持つ。 */
export function conversationBlocks({ id: rootId, sessions, entries }: Pick<Conversation, "id" | "sessions" | "entries">): ConversationBlock[] {
  const colored = sessions.map((session, i) => ({ ...session, hue: sessionHue(rootId, i) }));
  // 盤面も worker の session の間に行を書く
  const writerOf = (entry: ConversationEntry) => ("worker_spawned_event_id" in entry ? colored.find(({ id, agent }) => id === entry.worker_spawned_event_id && agent === entry.actor_id) : undefined);
  const basis = new Set(entries.flatMap((entry) => (entry.kind === "decision" ? entry.based_on ?? [] : [])));
  const runs: [ConversationEntry, ...ConversationEntry[]][] = [];
  for (const entry of entries) {
    const run = runs.at(-1);
    if (run && blockKey(run[0]) === blockKey(entry)) run.push(entry);
    else runs.push([entry]);
  }
  const sessionFold = (run: ConversationEntry[], session: BlockSession | undefined): ConversationBlock["fold"] => {
    const ofSession = session ? runs.filter(([first]) => writerOf(first) === session) : [run];
    if (ofSession[0] !== run) return undefined;
    const facts = ofSession.flat().filter(isKind("fact")).filter(({ id }) => !basis.has(id));
    return facts.length > 0 || (session && (hasEvidence(session) || "missing" in session.operations)) ? { session, facts } : undefined;
  };
  const blocks = runs.map((run): ConversationBlock => {
    const session = writerOf(run[0]);
    return {
      key: session && runs.find(([first]) => writerOf(first) === session) === run ? session.id : run[0].id,
      first: run[0],
      session,
      fold: sessionFold(run, session),
      messages: run.flatMap((entry): ConversationMessage[] => {
        if (entry.kind === "finding" || entry.kind === "finding_answer") {
          const alike = run.filter(isKind(entry.kind));
          if (entry !== alike[0]) return [];
          const groups = HANDLINGS.map((handling) => ({ handling, entries: alike.filter((one) => one.handling === handling) })).filter(({ entries }) => entries.length > 0);
          return [{ kind: GROUPED[entry.kind], groups }];
        }
        return entry.kind === "fact" && !basis.has(entry.id) ? [] : [entry];
      }),
    };
  });
  const silent = colored
    .filter((session) => hasEvidence(session) && !runs.some(([first]) => writerOf(first) === session))
    .map((session): ConversationBlock => ({ key: session.id, first: { id: session.id, task_id: session.task_id, actor_id: session.agent, created_at: session.started_at }, session, fold: { session, facts: [] }, messages: [] }));
  return [...blocks.filter(({ fold, messages }) => fold || messages.length > 0), ...silent].sort((a, b) => a.first.id - b.first.id);
}

/** 発言が持つ記録を、画面に並ぶ順に。 */
export const messageEntries = (message: ConversationMessage): ConversationEntry[] => ("groups" in message ? message.groups.flatMap(({ entries }) => entries) : [message]);
export const messageIds = (message: ConversationMessage): number[] => messageEntries(message).map(({ id }) => id);

/** 「ここから未読」の線を前に引く記録の id。最初の未読の前だが、判明は未読に数えないので(ADR 0552 決定2・10)、そのすぐ前に続く判明 —— 決定の根拠 —— の前まで戻す。 */
export function unreadLineAt(blocks: readonly ConversationBlock[], unread: ReadonlySet<number>): number | undefined {
  for (const { messages } of blocks) {
    let at = messages.findIndex((message) => messageIds(message).some((id) => unread.has(id)));
    if (at < 0) continue;
    const first = messageIds(messages[at]!).find((id) => unread.has(id))!;
    // 指摘か、指摘への答えの箇条書きの途中なら、線はその中に入る
    if (first !== messageIds(messages[at]!)[0]) return first;
    while (messages[at - 1]?.kind === "fact") at--;
    return messageIds(messages[at]!)[0];
  }
  return undefined;
}

/** 画面に出た記録 `seen` のうち、表示済みと盤面に言えるもの。会話の既読の位置は表示済みの一番大きい id なので(ADR 0552 決定2)、指摘は、同じ発言の前の id が全部出てからか、
 *  後の発言まで進んでから言う —— 扱いごとの並びは id の順でなく、先に言えば出ていない指摘まで既読になる。`messages` は発言ごとの未読の id。 */
export function displayedToReport(messages: ReadonlyArray<readonly number[]>, seen: ReadonlySet<number>): number[] {
  const furthest = messages.reduce((last, ids, at) => (ids.some((id) => seen.has(id)) ? at : last), -1);
  return messages.flatMap((ids, at) => ids.filter((id) => seen.has(id) && (at < furthest || ids.every((other) => other > id || seen.has(other)))));
}

/** 文にする欄の種類。会話の文を作る model に、その欄が何かを伝える(ADR 0552 決定4)。 */
export type ProseKind =
  | "fact" | "decision" | "why" | "option" | "option_why" | "caution" | "finding" | "handled" | "where" | "repair_instruction" | "conclusion" | "checked" | "not_done"
  | "line" | "broken_premise" | "memory_write" | "note";

/** 記録の中の人間が読む欄の1つずつを `say` の答えに替えた記録。欄は読まれる順に渡る。文を作る側と出す側が同じこれを通るので、片方だけが知る欄は無い。メモは自分の id を
 *  持つ別の記録なので渡さない。worker が書かない種類は、そのまま返す。 */
export function withProse(entry: ConversationEntry, say: (field: string, kind: ProseKind, text: string) => string): ConversationEntry {
  const has = <K extends string>(field: K, kind: ProseKind, text: string | undefined) => (text === undefined ? {} : ({ [field]: say(field, kind, text) } as Record<K, string>));
  switch (entry.kind) {
    case "fact":
      return { ...entry, ...has("fact", "fact", entry.fact) };
    case "decision":
      return {
        ...entry,
        ...has("decision", "decision", entry.decision),
        ...has("why", "why", entry.why),
        ...(entry.rejected && { rejected: entry.rejected.map(({ option, why }, i) => ({ option: say(`rejected.${i}.option`, "option", option), why: say(`rejected.${i}.why`, "option_why", why) })) }),
        ...has("caution", "caution", entry.caution),
      };
    case "finding":
    case "finding_answer":
      return {
        ...entry,
        // 答えた指摘の文は元の指摘のもので、作り直さない(ADR 0557 決定5)
        ...(entry.kind === "finding" && has("finding", "finding", entry.finding)),
        ...has("reason", "handled", entry.reason),
        ...has("where", "where", entry.where),
        ...has("repair_instruction", "repair_instruction", entry.repair_instruction),
      };
    case "completion":
      if ("line" in entry) return { ...entry, ...has("line", "line", entry.line) };
      return {
        ...entry,
        ...has("conclusion", "conclusion", entry.conclusion),
        checked: entry.checked.map((checked, i) => ({ ...checked, check: say(`checked.${i}`, "checked", checked.check) })),
        not_done: entry.not_done.map((item, i) => say(`not_done.${i}`, "not_done", item)),
      };
    case "line":
      return { ...entry, ...has("line", "line", entry.line) };
    case "premise_breach":
      return { ...entry, ...has("line", "broken_premise", entry.line) };
    case "memory_write":
      return { ...entry, ...has("line", "memory_write", entry.line) };
    default:
      return entry;
  }
}

/** 答えた指摘の文(ADR 0557 決定5): 元の指摘のために作った文で、作り直さない。無ければ原文。 */
export const answeredFindingText = ({ answered_finding: { id, finding } }: EntryOf<"finding_answer">, texts: ConversationTexts): string => texts[id]?.finding ?? finding;

/** 記録を、作った文で読む形。文の無い欄は元の記録のまま。メモは替えない。 */
export const spoken = (entry: ConversationEntry, texts: ConversationTexts): ConversationEntry => {
  const said = withProse(entry, (field, _, text) => texts[entry.id]?.[field] ?? text);
  return said.kind === "finding_answer" ? { ...said, answered_finding: { ...said.answered_finding, finding: answeredFindingText(said, texts) } } : said;
};
