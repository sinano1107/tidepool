import { expect, it } from "vitest";
import { passedCompletionView, renderPassedCompletionDoc, renderPrBodyContent, renderTreeContext } from "../src/completion-records.js";

it("木の文脈の描画は保存した欄名を保存した順に見出しにし、宣言の既定の欄名に読み替えない。木の文脈が無ければ null(ADR 0453 決定4)", () => {
  expect(
    renderTreeContext([
      { name: "known_issues", title: "Gotchas", text: "the cache is warm only after one run" },
      { name: "verification", title: "How I checked", text: "ran the suite at abc123" },
    ]),
  ).toBe("## Gotchas\n\nthe cache is warm only after one run\n\n## How I checked\n\nran the suite at abc123");
  expect(renderTreeContext(null)).toBeNull();
});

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

it("人間の面の描画は、完了報告の後に盤面が戻した指示の file の節(path と commit)を置き、その後に木の文脈を描く(ADR 0466 決定9)", () => {
  expect(renderPassedCompletionDoc(PASSED, { report: "include" })).toBe(
    "## Completion report\n\nTidied the docs and the house rules.\n\n" +
      "## Instruction files reverted by the board\n\n- CLAUDE.md\n- docs/CLAUDE.md\n\nCommit abc123\n\n" +
      "## Verification\n\nRead the docs back.",
  );
  expect(renderPassedCompletionDoc(PASSED, { report: "omit" })).toBe(
    "## Instruction files reverted by the board\n\n- CLAUDE.md\n- docs/CLAUDE.md\n\nCommit abc123\n\n## Verification\n\nRead the docs back.",
  );
  expect(renderPassedCompletionDoc({ ...PASSED, instruction_files_reverted_by_board: null, tree_context: null }, { report: "omit" })).toBeNull();
});

it("根が書いた PR 本文は、報告の後に盤面が戻した指示の file の節だけを後ろに持ち、書いていなければ完了報告と木の文脈の描画になる(ADR 0453 決定6)", () => {
  expect(renderPrBodyContent({ ...PASSED, pr_body: "Summary." })).toBe("Summary.\n\n## Instruction files reverted by the board\n\n- CLAUDE.md\n- docs/CLAUDE.md\n\nCommit abc123");
  expect(renderPrBodyContent({ ...PASSED, pr_body: "Summary.", instruction_files_reverted_by_board: null })).toBe("Summary.");
  expect(renderPrBodyContent({ ...PASSED, pr_body: null })).toBe(renderPassedCompletionDoc(PASSED, { report: "include" }));
});
