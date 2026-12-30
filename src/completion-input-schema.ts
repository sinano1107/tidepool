import { z } from "zod";

/** `complete_task` の PR 本文の入力(ADR 0453 決定6): 形を渡された根にだけ出る。形そのものは prompt が運ぶ。 */
export const prBodyInputSchema = z.string().optional().describe(
  "The description of the pull request the board opens from your task branch, in the form your prompt gives under \"PR body\". Required when the branch has content to land.",
);
