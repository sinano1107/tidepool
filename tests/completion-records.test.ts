import { expect, it } from "vitest";
import { passedCompletionView } from "../src/completion-records.js";

const PASSED = {
  completion_report: "Tidied the docs and the house rules.",
  tree_context: [{ name: "verification", title: "Verification", text: "Read the docs back." }],
  instruction_files_reverted_by_board: { commit: "abc123", paths: ["CLAUDE.md", "docs/CLAUDE.md"] },
};

it("task の行の通した完了は、完了報告・描いた木の文脈・報告の後に盤面が戻した指示の file を1つの形で運び、戻していなければその欄を載せない(ADR 0466 決定9)", () => {
  expect(passedCompletionView(PASSED)).toEqual({
    completion_report: "Tidied the docs and the house rules.",
    tree_context: "## Verification\n\nRead the docs back.",
    instruction_files_reverted_by_board: { commit: "abc123", paths: ["CLAUDE.md", "docs/CLAUDE.md"] },
  });
  expect(passedCompletionView({ ...PASSED, instruction_files_reverted_by_board: null })).toEqual({
    completion_report: "Tidied the docs and the house rules.",
    tree_context: "## Verification\n\nRead the docs back.",
  });
});

it("木の文脈は保存した欄名を保存した順に見出しにし、宣言の既定の欄名に読み替えない。木の文脈が無ければ null(ADR 0453 決定4)", () => {
  const tree_context = [
    { name: "known_issues", title: "Gotchas", text: "the cache is warm only after one run" },
    { name: "verification", title: "How I checked", text: "ran the suite at abc123" },
  ];
  expect(passedCompletionView({ ...PASSED, tree_context }).tree_context).toBe("## Gotchas\n\nthe cache is warm only after one run\n\n## How I checked\n\nran the suite at abc123");
  expect(passedCompletionView({ ...PASSED, tree_context: null }).tree_context).toBeNull();
});
