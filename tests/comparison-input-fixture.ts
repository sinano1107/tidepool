import type { ComparisonInput } from "../src/git.js";

/** 比較の入力(GLOSSARY.md)—— 既定は本体だけを `head` と比べ、`checkout` 自身の object を読み、除く path を持たない。違う所だけを `differs` で渡す。 */
export const comparisonInput = (checkout: string, head: string | undefined, differs: Partial<ComparisonInput> = {}): ComparisonInput => ({
  worktrees: [{ path: "", head }],
  objectsFrom: checkout,
  exclude: [],
  ...differs,
});
