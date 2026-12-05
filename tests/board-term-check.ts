/** 盤面の語の守り(ADR 0438 決定6)の照合の部品。production に呼び手が無いのでテスト側に置く(ADR 0107 決定5)。 */
import { readFileSync } from "node:fs";
import { BOARD_TERMS } from "../src/board-terms.js";

const ENGLISH_TERM = /^[A-Za-z][A-Za-z0-9 '/.-]*$/;

/** `X(Y)` の英語の側、括弧の無い英語の語、` / ` で並べた見出しは語ごとに。英語の側が無い句(`**Interview の対象**`・`` **`off`** ``)は取らない。
 *  `parseGlossary` は括弧の前を英語と読む(日本語が先の見出しを逆に取る —— #3979)ので使わない。 */
function englishSides(phrase: string): string[] {
  const pair = phrase.match(/^(.+?)[((](.+)[))]$/);
  const sides = pair ? [pair[1]!.trim(), pair[2]!.trim()] : phrase.split(" / ").map((side) => side.trim());
  return sides.filter((side) => ENGLISH_TERM.test(side));
}

/** 照合する盤面の語: GLOSSARY.md の見出しの語と、項目の中で太字で定義された英語の語(ADR 0438 決定6)。 */
export function glossaryTerms(markdown: string): Set<string> {
  const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]!.trim());
  const bold = [...markdown.matchAll(/\*\*([^*\n]+)\*\*/g)].map((m) => m[1]!.trim());
  // 見出しと太字で大文字小文字だけ違う語(Workspace / workspace)は1語 —— 照合は大文字小文字を区別しない
  const terms = new Map([...headings, ...bold].flatMap(englishSides).map((term) => [term.toLowerCase(), term] as const).reverse());
  return new Set(terms.values());
}

export const GLOSSARY_TERMS = glossaryTerms(readFileSync(new URL("../GLOSSARY.md", import.meta.url), "utf8"));

/** 大文字小文字を区別せず、派生形(settles / unsettled / reviewer)を含めて照合する。snake_case の識別子(`task_id`)は語として数えない。 */
export function termPattern(term: string): RegExp {
  const words = term.toLowerCase().split(/[\s-]+/);
  const last = words.pop()!;
  const stem = last.replace(/(ing|ed|es|e|s|d)$/, "");
  const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const body = [...words.map(escape), escape(stem.length >= 4 ? stem : last)].join("[\\s-]+");
  return new RegExp(`(?<![\\w])(?:un)?${body}[a-z]*(?![\\w])`, "i");
}

const normalize = (text: string) => text.replace(/\s+/g, " ");

/** 文の変種1つに出た照合語のうち、出所の定義を運ばず例外にも無いもの(テスト2)。 */
export function undefinedTerms(text: string, exceptions: Readonly<Record<string, string>>): string[] {
  const prose = normalize(text);
  const definitions = new Map<string, string>(Object.values(BOARD_TERMS).map(({ glossary, definition }) => [glossary, normalize(definition)]));
  return [...GLOSSARY_TERMS].filter((term) => {
    if (term in exceptions || !termPattern(term).test(prose)) return false;
    const definition = definitions.get(term);
    return definition === undefined || !prose.includes(definition);
  });
}

/** 例外の一覧(ADR 0438 決定2): 入力の中身が意味を語る語(c)と、平叙の英語として使う語(d)。語ごとに理由の1行。 */
export const TERM_EXCEPTIONS: Readonly<Record<string, string>> = {};
