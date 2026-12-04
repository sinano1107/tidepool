import { expect, it } from "vitest";
import { composePrBody, renderedPrBodyContent } from "../src/landing.js";
import { STORED_TREE_CONTEXT, STORED_TREE_CONTEXT_RENDERED } from "./harness.js";

const NOTICE =
  "This PR was opened by the tidepool board after the task completed. The description above was written before PR promotion, " +
  "so it does not reflect landing state (push / PR / merge).";

// ADR 0453 決定6・7: 本文 → 定型フッタ → `Closes #N` → 帰属の段落
it("PR 本文は完了報告と保存した欄名の木の文脈、定型フッタ、Closes、帰属の段落の順に組む", () => {
  const content = renderedPrBodyContent({ completion_report: "shipped the parser", tree_context: STORED_TREE_CONTEXT });

  expect(composePrBody(content, { id: "T-1", github_issue_number: 49 }, { name: "tako", icon: "🐙" })).toBe(
    `## Completion report\n\nshipped the parser\n\n${STORED_TREE_CONTEXT_RENDERED}\n\n${NOTICE}\n\nCloses #49\n\n🐙 tako · task T-1 · tidepool`,
  );
});

it("issue の無い task の PR 本文は Closes の行を持たない", () => {
  const content = renderedPrBodyContent({ completion_report: "shipped the parser", tree_context: null });

  expect(composePrBody(content, { id: "T-1", github_issue_number: null }, { name: "human" })).toBe(
    `## Completion report\n\nshipped the parser\n\n${NOTICE}\n\nhuman · task T-1 · tidepool`,
  );
});
