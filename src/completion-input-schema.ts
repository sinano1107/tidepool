import { z } from "zod";
import type { TreeContextDeclaration } from "./completion-records.js";

/** `complete_task` の木の文脈の入力(ADR 0453 決定2・5): 宣言の欄だけを取り、書き方は欄の説明が運ぶ。必須の欄の欠けは完了の検査が名指す。 */
export const treeContextInputSchema = (fields: readonly TreeContextDeclaration[]) => z.strictObject(Object.fromEntries(
  fields.map(({ name, guide }) => [name, z.string().optional().describe(guide)]),
)).optional();

/** `complete_task` の PR 本文の入力(ADR 0453 決定6): 形を渡された根にだけ出る。形そのものは prompt が運ぶ。 */
export const prBodyInputSchema = z.string().optional().describe(
  "The description of the pull request the board opens from your task branch, in the form your prompt gives under \"PR body\". Required when the branch has content to land.",
);
