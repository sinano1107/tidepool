import { expect, it } from "vitest";
import { parseGlossary } from "../src/glossary.js";

it("GLOSSARY.md の `## Term(日本語)` 見出しから対訳エントリを抽出する", () => {
  const md = [
    "# Tidepool — ubiquitous language",
    "",
    "## Task(タスク)",
    "",
    "ボード上の作業単位。",
    "",
    "## Settled(決着)",
    "",
    "タスクが終端に達した状態。",
  ].join("\n");

  expect(parseGlossary(md)).toEqual([
    { term: "Task", ja: "タスク" },
    { term: "Settled", ja: "決着" },
  ]);
});

it("括弧を持たない見出し(複合語・スラッシュ区切り)はエントリにならない", () => {
  const md = [
    "## Slot-release tree rule",
    "",
    "本文。",
    "",
    "## Swell / Condensation",
    "",
    "本文。",
    "",
    "## Held(保留)",
  ].join("\n");

  expect(parseGlossary(md)).toEqual([{ term: "Held", ja: "保留" }]);
});

it("日本語が先の見出しからも英語の語と日本語の訳語を取り出す", () => {
  const md = "## 付帯子(Attached child)\n## Merge ダイヤル(Merge dial)\n";

  expect(parseGlossary(md)).toEqual([
    { term: "Attached child", ja: "付帯子" },
    { term: "Merge dial", ja: "Merge ダイヤル" },
  ]);
});
