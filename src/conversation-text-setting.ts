import { z } from "zod";
import type { Db } from "./db.js";
import { whyInvalidEffort } from "./effort.js";
import { type EventOrigin, listEventsOfKinds } from "./events.js";
import { requiredTextSchema } from "./required-text-schema.js";
import { changeSetting } from "./setting-change.js";

/** 会話の文を作る呼び出しの設定(ADR 0552 決定5)。null は「作らない」。答えを取りに行く実装が anthropic にしか無いので、受け付けるのもそれだけ(#2417 まで)。
 *  model は表の行でないので alias を受ける(ADR 0296 決定3 の翻訳の欄と同じ)。 */
export const conversationTextSettingSchema = z
  .strictObject({ provider: z.literal("anthropic"), model: requiredTextSchema, effort: requiredTextSchema.nullable() })
  .superRefine(({ provider, model, effort }, ctx) => {
    const message = whyInvalidEffort(provider, model, effort);
    if (message) ctx.addIssue({ code: "custom", path: ["effort"], message });
  });
export type ConversationTextSetting = z.infer<typeof conversationTextSettingSchema>;

/** 行の無い盤面の設定(ADR 0552 決定5 の種)。 */
const SEED: ConversationTextSetting = { provider: "anthropic", model: "sonnet", effort: "low" };

export function getConversationTextSetting(db: Db): ConversationTextSetting | null {
  const stored = db.prepare("SELECT setting FROM conversation_text_setting WHERE id = 1").pluck().get() as string | undefined;
  return stored === undefined ? SEED : (JSON.parse(stored) as ConversationTextSetting | null);
}

export function setConversationTextSetting(db: Db, setting: ConversationTextSetting | null, origin: EventOrigin, at: Date): void {
  const write = db.prepare("INSERT INTO conversation_text_setting (id, setting) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET setting = excluded.setting");
  changeSetting(db, () => ({ kind: "conversation_text_setting_changed", setting: getConversationTextSetting(db) }), () => write.run(JSON.stringify(setting)), origin, at);
}

/** event `id` の時に「作らない」だったか —— 変更の記録から読むので、設定を戻しても、盤面を起こし直しても答えは変わらない。 */
export function conversationTextsOffAt(db: Db): (id: number) => boolean {
  const changes = listEventsOfKinds(db, ["conversation_text_setting_changed"]);
  return (id) => changes.filter((change) => change.id < id).at(-1)?.payload.setting === null;
}
