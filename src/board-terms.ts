/** 盤面の語の出所(ADR 0438 決定3): 語ごとに1か所、読み手へ運ぶ英語の定義の文と、それが当たる GLOSSARY.md の語。
 *  語を使う文はここから定義を挿す。GLOSSARY.md とは機械的に結ばない —— `glossary` は照合の宛先で、定義の写しではない。
 *  定義の文は句点を持たず、挿す側が文の形に合わせる。ここに載るのは、読み手の行為の選択に意味が要る語だけ(ADR 0438 決定2)。 */
export const BOARD_TERMS = {
  /** session を指さない汎用の半文(ADR 0324 決定3)—— 起草の入力に tier は無い(#3935)。 */
  tier: { glossary: "Tier", definition: "A tier is the quality floor a session runs at" },
  settled: { glossary: "Settled", definition: "A task has settled once it is done or cancelled; until then it is unsettled" },
  objection: {
    glossary: "Objection",
    definition: "An objection is a human's challenge to one row of a worker's decision log, with a steering comment saying which way it should have gone",
  },
  behavior: { glossary: "Behavior", definition: "A Behavior is a memory entry saying how an agent should act from now on; it takes effect only once a human approves it" },
  exemplar: {
    glossary: "Exemplar",
    definition: "An Exemplar is a memory entry that keeps one concrete past case, annotated with quotes from it, whose quality is worth reusing; like a Behavior it takes effect only once a human approves it",
  },
  knowledge: { glossary: "Knowledge", definition: "A Knowledge entry is a memory entry recording a fact, with its source" },
  /** ADR 0324 決定3 の authority の文(`agent_definition.authority` の欄の record がここから挿す)。 */
  authority: { glossary: "Authority", definition: "A worker's authority is what it may decide and do on its own; a decision outside it is escalated instead" },
  /** ADR 0324 決定3 の roster の文(`agent_definition.roster` の欄の record がここから挿す)。 */
  roster: { glossary: "Roster", definition: "The Roster is the workers an agent could delegate to, one line each — a name and when that worker suits as a delegate" },
  premiseBreach: {
    glossary: "Premise breach",
    definition:
      "A premise breach is a child task's declaration that the decomposition decision it rests on has turned out to be false; that decision's author judges it — the parent agent, or the human when a human made the decision",
  },
  learner: {
    glossary: "Learner",
    definition:
      "The learner is the board's statistical recommender: at each pickup it records, in shadow, the cell (provider, model, effort) it would have chosen beside the cell that actually ran, and it chooses cells only once promoted — a routing meta-review proposes that and a human approves it",
  },
} as const satisfies Record<string, { glossary: string; definition: string }>;

/** 文の後ろに、名指した語の定義を出所から挿す(ADR 0438 決定3)。挿す語は文の書き手が選ぶ —— 文を走査して足さない(同 退けた形)。 */
export const withDefinitions = (text: string, ...terms: Array<keyof typeof BOARD_TERMS>) =>
  [text, ...terms.map((term) => `${BOARD_TERMS[term].definition}.`)].join(" ");
