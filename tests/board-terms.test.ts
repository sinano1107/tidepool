import { expect, it } from "vitest";
import { BOARD_TERMS } from "../src/board-terms.js";
import { GLOSSARY_TERMS, glossaryTerms, TERM_EXCEPTIONS, termPattern } from "./board-term-check.js";

it("照合する語は見出しの英語の側(日英どちらの順でも)と、太字で定義された英語の語だけを取る", () => {
  const md = [
    "## Task(タスク)",
    "## 付帯子(Attached child)",
    "## Merge ダイヤル(Merge dial)",
    "## Slot-release tree rule",
    "## Swell / Condensation",
    "## task の checkout",
    "本文 **Behavior**、**Definition(定義)**、**gh の版(gh version)**、**`off`**、**0.x**、**Interview の対象**、**決着の語**。",
  ].join("\n");
  expect([...glossaryTerms(md)].sort()).toEqual(
    ["Attached child", "Behavior", "Condensation", "Definition", "Merge dial", "Slot-release tree rule", "Swell", "Task", "gh version"].sort(),
  );
});

it("照合は大文字小文字を区別せず派生形を含め、欄名や verb の名前の snake_case も語として数える", () => {
  const settled = termPattern("Settled");
  expect(["Settled", "settles", "an unsettled task", "it settled."].every((text) => settled.test(text))).toBe(true);
  expect(["a review-flag on the child", "risk_flag, review_flag"].every((text) => termPattern("Review flag").test(text))).toBe(true);
  expect(termPattern("Premise breach").test("declare_premise_breach")).toBe(true);
  expect(termPattern("Held").test("upheld")).toBe(false);
  expect(termPattern("Slot").test("slots2")).toBe(false);
});

it("テスト1: 語の出所の各語は GLOSSARY.md の見出しの語か、太字で定義された英語の語に当たる(ADR 0438 決定6)", () => {
  const missing = Object.entries(BOARD_TERMS).filter(([, { glossary }]) => !GLOSSARY_TERMS.has(glossary));
  expect(missing).toEqual([]);
});

it("出所に定義を持つ語は例外の一覧に載らない —— 載ると照合が例外を先に読み、定義の漏れを見逃す", () => {
  expect(Object.values(BOARD_TERMS).filter(({ glossary }) => glossary in TERM_EXCEPTIONS)).toEqual([]);
});
