import { z } from "zod";
import type { TreeContextDeclaration } from "./completion-records.js";

/** `complete_task` の木の文脈の入力(ADR 0453 決定2・5): 宣言の欄だけを取り、書き方は欄の説明が運ぶ。必須の欄の欠けは完了の検査が名指す。 */
export const treeContextInputSchema = (fields: readonly TreeContextDeclaration[]) => z.strictObject(Object.fromEntries(
  fields.map(({ name, guide }) => [name, z.string().optional().describe(guide)]),
)).optional();
