/** 盤面の語の出所(ADR 0438 決定3): 語ごとに1か所、読み手へ運ぶ英語の定義の文と、それが当たる GLOSSARY.md の語。
 *  語を使う文はここから定義を挿す。GLOSSARY.md とは機械的に結ばない —— `glossary` は照合の宛先で、定義の写しではない。
 *  定義の文は句点を持たず、挿す側が文の形に合わせる。 */
export const BOARD_TERMS = {
  /** session を指さない汎用の半文(ADR 0324 決定3)—— 起草の入力に tier は無い(#3935)。 */
  tier: { glossary: "Tier", definition: "A tier is the quality floor a session runs at" },
} as const satisfies Record<string, { glossary: string; definition: string }>;
