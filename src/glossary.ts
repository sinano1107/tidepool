export interface GlossaryEntry {
  term: string;
  ja: string;
}

const HEADING_WITH_GLOSS = /^## (.+?)\(([^()]+)\)\s*$/;
const JAPANESE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Mechanically extracts the board's English-term ↔ Japanese-gloss pairs from
 *  GLOSSARY.md's own `## Term(日本語)` and `## 日本語(Term)` headings — GLOSSARY.md
 *  is itself the glossary (its own preamble: "このファイルは用語集"), so this
 *  reads it rather than duplicating a second term list that would drift.
 *  Headings without a parenthesized gloss (compound names like
 *  "Slot-release tree rule", slash-joined pairs like "Swell / Condensation")
 *  carry no Japanese term and are skipped. */
export function parseGlossary(contextMd: string): GlossaryEntry[] {
  const entries: GlossaryEntry[] = [];
  for (const line of contextMd.split("\n")) {
    const match = HEADING_WITH_GLOSS.exec(line);
    if (!match) continue;
    const first = match[1]!;
    const second = match[2]!;
    const japaneseFirst = JAPANESE_SCRIPT.test(first) && !JAPANESE_SCRIPT.test(second);
    entries.push(japaneseFirst ? { term: second, ja: first } : { term: first, ja: second });
  }
  return entries;
}
