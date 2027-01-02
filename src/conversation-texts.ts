import { type BoardCallAnswer, recordedAnswer } from "./board-call-usage.js";
import { quarantineCliAuthFailure } from "./cli-auth.js";
import type { Clock } from "./clock.js";
import type { ProseKind } from "./conversation-messages.js";
import { type ConversationTextSetting, getConversationTextSetting } from "./conversation-text-setting.js";
import { type ConversationReadDeps, readSpokenSessions, type SpokenSession } from "./conversations.js";
import { type DisplayLanguage, getDisplayLanguage } from "./display-language.js";
import { type BoardCallStarter, isAnthropicBoardCallBlocked } from "./throttle.js";
import { loggedAs, settleFailure } from "./unattended-failure.js";

export interface ConversationTextInput {
  /** One session's records, in the order they are read. */
  items: ReadonlyArray<{ kind: ProseKind; text: string }>;
  /** What the reader has already read: the findings the items answer, and the texts of the sessions just before, in order. */
  conversationSoFar: readonly string[];
}

/** The LLM-facing seam for the texts of a conversation (ADR 0552 決定4). */
export interface ConversationTextClient {
  /** `output` holds one text per item, in the items' order. */
  write(input: ConversationTextInput, language: DisplayLanguage, setting: ConversationTextSetting): Promise<BoardCallAnswer<string[]>>;
}

/** 文脈に渡す、会話の並びで直前の session の数(ADR 0552 決定4)。 */
const SESSIONS_BEFORE = 2;

/** `sessions` の `at` 番目の文を作る呼び出しに渡すもの。文脈は直前の2つの session の文と、答える元の指摘 —— こちらは、いくつ前の session のものでも入る(ADR 0557 決定5)。 */
export function conversationTextInput(sessions: readonly SpokenSession[], at: number): ConversationTextInput {
  const { prose, answered_findings } = sessions[at]!;
  const before = sessions.slice(Math.max(0, at - SESSIONS_BEFORE), at).flatMap(({ texts }) => texts);
  return { items: prose.map(({ kind, text }) => ({ kind, text })), conversationSoFar: [...answered_findings.filter((finding) => !before.includes(finding)), ...before] };
}

/** 会話の文を作る2つの契機。盤面が1つだけ持つ: 1度に1つの session だけを作り、待っている session を2度は並べない —— 契機が重なっても同じ session を二重に撃たず、
 *  並んだ順に作るので後の session は前の文を読む。翻訳の床(ADR 0063 決定2)は数えない。再起動で失った分と、起動時の復旧が閉じた session の分は、会話を開いた時に作る。 */
export function createConversationTexts(deps: ConversationReadDeps & { clock: Clock; client: ConversationTextClient }) {
  const { db, clock, client } = deps;
  const waiting = new Map<number, { startedBy: BoardCallStarter; done: Promise<void> }>();
  let last = Promise.resolve();

  const write = async (sessionId: number, taskId: string, startedBy: () => BoardCallStarter): Promise<void> => {
    // 盤面が止まった後に番が来た
    if (!db.open) return;
    const setting = getConversationTextSetting(db);
    if (!setting || isAnthropicBoardCallBlocked(db, clock.now(), startedBy(), setting.model)) return;
    const sessions = readSpokenSessions(deps, taskId) ?? [];
    const at = sessions.findIndex(({ id }) => id === sessionId);
    const session = sessions[at];
    if (!session?.to_make) return;
    save(session, await recordedAnswer(db, "conversation_text", () => clock.now(), client.write(conversationTextInput(sessions, at), getDisplayLanguage(db), setting)));
  };
  const save = ({ prose }: SpokenSession, texts: string[]) => {
    const insert = db.prepare("INSERT INTO conversation_texts (event_id, field, text) VALUES (?, ?, ?)");
    db.transaction(() => prose.forEach(({ event_id, field }, i) => insert.run(event_id, field, texts[i])))();
  };

  const enqueue = (sessionId: number, taskId: string, startedBy: BoardCallStarter): Promise<void> => {
    const already = waiting.get(sessionId);
    if (already) {
      // 待っている間に人間が開けば、人間が始めた呼び出しになる(ADR 0554 決定1)
      if (startedBy === "human") already.startedBy = "human";
      return already.done;
    }
    const job = { startedBy, done: last };
    job.done = last
      .then(() => write(sessionId, taskId, () => job.startedBy))
      .catch((error: unknown) => {
        if (db.open) quarantineCliAuthFailure(db, error, clock.now());
        settleFailure("loggedHand", error, loggedAs(`[conversation] the texts of session ${sessionId} were not made`));
      })
      .finally(() => waiting.delete(sessionId));
    waiting.set(sessionId, job);
    last = job.done;
    return job.done;
  };

  return {
    /** session が終わった: 盤面が始める呼び出し(ADR 0554 決定1)。呼び手を待たせず、投げない。 */
    sessionEnded: (sessionId: number, taskId: string): void => void enqueue(sessionId, taskId, "board"),
    /** 人間が会話を開いた: 終わった session の、まだ無い文を並びの順に作る。作れなかった session は飛ばして進む。 */
    opened: async (taskId: string): Promise<void> => {
      await Promise.all((readSpokenSessions(deps, taskId) ?? []).filter(({ to_make }) => to_make).map(({ id }) => enqueue(id, taskId, "human")));
    },
  };
}
export type ConversationTextMaker = ReturnType<typeof createConversationTexts>;
