import type { ComparisonInput, RecordedParentInput } from "../src/git.js";
import { git } from "./harness.js";

/** 比較の入力(GLOSSARY.md)—— 既定は本体だけを `head` と比べ、`checkout` 自身の object を読み、除く path を持たない。違う所だけを `differs` で渡す。 */
export const comparisonInput = (checkout: string, head: string | undefined, differs: Partial<ComparisonInput> = {}): ComparisonInput => ({
  worktrees: [{ path: "", head }],
  objectsFrom: checkout,
  exclude: [],
  ...differs,
});

/** worker の `.git` を使わずに記録の親 `parent` で代用する比較の入力(ADR 0540 決定3)—— linked worktree は1つも見つけない。 */
export const recordedParentInput = (checkout: string, parent: string): RecordedParentInput => ({
  ...comparisonInput(checkout, parent),
  recorded: { parent, entries: git(checkout, "ls-tree", "-r", "-z", parent).split("\0").filter(Boolean) },
  linkedWorktreeAt: () => undefined,
});
