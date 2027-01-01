// 会話の記録を発言にまとめる規則。WebUI へは src/webui-rules.ts が届けるので、DB や fs に触れてはならない。
import type { Handling } from "./task-log.js";
import type { WireContract } from "./wire-contract.js";

type Conversation = WireContract["GET /api/conversations/:id"];
export type ConversationEntry = Conversation["entries"][number];
type EntryOf<K extends ConversationEntry["kind"]> = Extract<ConversationEntry, { kind: K }>;

/** 発言1つ: 記録1件か、1つの session の指摘を扱いごとに分けたもの(ADR 0552 決定4・6)。 */
type ConversationMessage = Exclude<ConversationEntry, { kind: "finding" }> | { kind: "findings"; groups: Array<{ handling: Handling; findings: EntryOf<"finding">[] }> };

/** 1つの session の続いた記録。質問と、session を言わない記録(回答・着地の結果・取りやめ)は、1件で1つ。`session` は書いた session で、人間と盤面の行には無い。
 *  `fold` は畳み(ADR 0552 決定7): `facts` は決定が基づかない判明で、メモと操作は `fold.session` が数だけを言う。 */
interface ConversationBlock {
  first: ConversationEntry;
  session: BlockSession | undefined;
  fold: { session: BlockSession | undefined; facts: EntryOf<"fact">[] } | undefined;
  messages: ConversationMessage[];
}
type BlockSession = Conversation["sessions"][number] & { hue: number };

const HANDLINGS: readonly Handling[] = ["repair", "fixed", "tracked", "left", "not_a_problem"];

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

/** 書かれた順の記録を、session ごとの発言にまとめる。畳みは session に1つで、その最初のまとまりに付く。 */
export function conversationBlocks({ id: rootId, sessions, entries }: Pick<Conversation, "id" | "sessions" | "entries">): ConversationBlock[] {
  const colored = sessions.map((session, i) => ({ ...session, hue: sessionHue(rootId, i) }));
  // 盤面も worker の session の間に行を書く
  const sessionOf = (entry: ConversationEntry) => ("worker_spawned_event_id" in entry ? colored.find(({ id, agent }) => id === entry.worker_spawned_event_id && agent === entry.actor_id) : undefined);
  const basis = new Set(entries.flatMap((entry) => (entry.kind === "decision" ? entry.based_on ?? [] : [])));
  const runs: [ConversationEntry, ...ConversationEntry[]][] = [];
  for (const entry of entries) {
    const run = runs.at(-1);
    if (run && blockKey(run[0]) === blockKey(entry)) run.push(entry);
    else runs.push([entry]);
  }
  const foldedOf = (run: ConversationEntry[]) => run.filter(isKind("fact")).filter(({ id }) => !basis.has(id));
  const foldOf = (run: ConversationEntry[], session: BlockSession | undefined): ConversationBlock["fold"] => {
    const ofSession = session ? runs.filter(([first]) => sessionOf(first) === session) : [run];
    if (ofSession[0] !== run) return undefined;
    const facts = ofSession.flatMap(foldedOf);
    const empty = facts.length === 0 && (!session || (session.notes === 0 && "count" in session.operations && session.operations.count === 0));
    return empty ? undefined : { session, facts };
  };
  const blocks = runs.map((run) => {
    const session = sessionOf(run[0]);
    const findings = run.filter(isKind("finding"));
    const groups = HANDLINGS.flatMap((handling) => {
      const handled = findings.filter((finding) => finding.handling === handling);
      return handled.length > 0 ? [{ handling, findings: handled }] : [];
    });
    return {
      first: run[0],
      session,
      fold: foldOf(run, session),
      messages: run.flatMap((entry): ConversationMessage[] => {
        if (entry.kind === "finding") return entry === findings[0] ? [{ kind: "findings", groups }] : [];
        return entry.kind === "fact" && !basis.has(entry.id) ? [] : [entry];
      }),
    };
  });
  return blocks.filter(({ fold, messages }) => fold || messages.length > 0);
}

/** 発言が持つ記録の id を、画面に並ぶ順に。 */
export const messageIds = (message: ConversationMessage): number[] => (message.kind === "findings" ? message.groups.flatMap(({ findings }) => findings.map(({ id }) => id)) : [message.id]);

/** 画面に出た記録 `seen` のうち、表示済みと盤面に言えるもの。会話の既読の位置は表示済みの一番大きい id なので(ADR 0552 決定2)、指摘は、同じ発言の前の id が全部出てからか、
 *  後の発言まで進んでから言う —— 扱いごとの並びは id の順でなく、先に言えば出ていない指摘まで既読になる。`messages` は発言ごとの未読の id。 */
export function displayedToReport(messages: ReadonlyArray<readonly number[]>, seen: ReadonlySet<number>): number[] {
  const furthest = messages.reduce((last, ids, at) => (ids.some((id) => seen.has(id)) ? at : last), -1);
  return messages.flatMap((ids, at) => ids.filter((id) => seen.has(id) && (at < furthest || ids.every((other) => other > id || seen.has(other)))));
}
