// 会話の記録を発言にまとめる規則。WebUI へは src/webui-rules.ts が届けるので、DB や fs に触れてはならない。
import type { Handling } from "./task-log.js";
import type { WireContract } from "./wire-contract.js";

export type ConversationEntry = WireContract["GET /api/conversations/:id"]["entries"][number];
type EntryOf<K extends ConversationEntry["kind"]> = Extract<ConversationEntry, { kind: K }>;

/** 発言1つ: 記録1件か、1つの session の指摘を扱いごとに分けたもの(ADR 0552 決定4・6)。 */
type ConversationMessage = Exclude<ConversationEntry, { kind: "finding" }> | { kind: "findings"; groups: Array<{ handling: Handling; findings: EntryOf<"finding">[] }> };

/** 1つの session の記録。session を言わない記録(質問・回答・着地の結果・取りやめ)は、1件で1つ。`folded` は、決定が基づかない判明。 */
interface ConversationBlock {
  first: ConversationEntry;
  folded: EntryOf<"fact">[];
  messages: ConversationMessage[];
}

const HANDLINGS: readonly Handling[] = ["repair", "fixed", "tracked", "left", "not_a_problem"];

const isKind = <K extends ConversationEntry["kind"]>(kind: K) => (entry: ConversationEntry): entry is EntryOf<K> => entry.kind === kind;

const blockKey = (entry: ConversationEntry) => ("worker_spawned_event_id" in entry ? `${entry.task_id} ${entry.actor_id} ${entry.worker_spawned_event_id}` : entry.id);

/** 書かれた順の記録を、session ごとの発言にまとめる。 */
export function conversationBlocks(entries: readonly ConversationEntry[]): ConversationBlock[] {
  const basis = new Set(entries.flatMap((entry) => (entry.kind === "decision" ? entry.based_on ?? [] : [])));
  const runs: [ConversationEntry, ...ConversationEntry[]][] = [];
  for (const entry of entries) {
    const run = runs.at(-1);
    if (run && blockKey(run[0]) === blockKey(entry)) run.push(entry);
    else runs.push([entry]);
  }
  return runs.map((run) => {
    const folded = run.filter(isKind("fact")).filter(({ id }) => !basis.has(id));
    const findings = run.filter(isKind("finding"));
    const groups = HANDLINGS.flatMap((handling) => {
      const handled = findings.filter((finding) => finding.handling === handling);
      return handled.length > 0 ? [{ handling, findings: handled }] : [];
    });
    return {
      first: run[0],
      folded,
      messages: run.flatMap((entry): ConversationMessage[] => {
        if (entry.kind === "finding") return entry === findings[0] ? [{ kind: "findings", groups }] : [];
        return entry.kind === "fact" && !basis.has(entry.id) ? [] : [entry];
      }),
    };
  });
}

/** 発言が持つ記録の id を、画面に並ぶ順に。 */
export const messageIds = (message: ConversationMessage): number[] => (message.kind === "findings" ? message.groups.flatMap(({ findings }) => findings.map(({ id }) => id)) : [message.id]);

/** 画面に出た記録 `seen` のうち、表示済みと盤面に言えるもの。会話の既読の位置は表示済みの一番大きい id なので(ADR 0552 決定2)、指摘は、同じ発言の前の id が全部出てからか、
 *  後の発言まで進んでから言う —— 扱いごとの並びは id の順でなく、先に言えば出ていない指摘まで既読になる。`messages` は発言ごとの未読の id。 */
export function displayedToReport(messages: ReadonlyArray<readonly number[]>, seen: ReadonlySet<number>): number[] {
  const furthest = messages.reduce((last, ids, at) => (ids.some((id) => seen.has(id)) ? at : last), -1);
  return messages.flatMap((ids, at) => ids.filter((id) => seen.has(id) && (at < furthest || ids.every((other) => other > id || seen.has(other)))));
}
