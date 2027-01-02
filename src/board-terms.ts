export const authorityScope = "A worker's authority is what it may decide and do on its own";

/** 盤面の語の出所(ADR 0438 決定3): 語ごとに1か所、読み手へ運ぶ英語の定義の文と、それが当たる GLOSSARY.md の語。
 *  語を使う文はここから定義を挿す。GLOSSARY.md とは機械的に結ばない —— `glossary` は照合の宛先で、定義の写しではない。
 *  定義の文は句点を持たず、挿す側が文の形に合わせる。ここに載るのは、読み手の行為の選択に意味が要る語だけ(ADR 0438 決定2)。 */
export const BOARD_TERMS = {
  /** session を指さない汎用の文(ADR 0324 決定3)—— 起草の入力に tier は無い(#3935)。 */
  tier: {
    glossary: "Tier",
    definition:
      "A tier is one step in the board's ordered list of required quality levels: a task declares the quality it needs by naming a tier, and runs on a model and effort the board files under that tier",
  },
  settled: { glossary: "Settled", definition: "A task has settled once it is done or cancelled; until then it is unsettled" },
  keptWork: { glossary: "Kept work", definition: "Kept work is work from an earlier checkout that the board preserved outside the task branch" },
  heldCheckout: {
    glossary: "Held checkout",
    definition:
      "A held checkout is a task checkout the board keeps on disk instead of removing it, because it could not record the work there; only a human's answer removes it",
  },
  objection: {
    glossary: "Objection",
    definition: "An objection is a human's challenge to one entry of a worker's log (a decision, a finding, an answer to a finding, a completion, or a one-line row), with a steering comment saying which way it should have gone",
  },
  /** cause の値の出所(#3977): 値を選ぶ読み手(記憶を落とす理由・帰責の行を読む review)に運ぶ。 */
  attribution: {
    glossary: "Attribution",
    definition:
      "An attribution is the board's judgment of what caused a human's challenge to one entry of a worker's log, or a human stop, as one cause: capability (the worker's own judgment fell short), " +
      "task_ambiguity or missing_information (the task's framing left room for misreading, or omitted a fact the worker needed), " +
      "environment (board tooling, network or sandbox trouble, or an upstream change, while the worker's judgment was sound), " +
      "preference (how the human wants such work done from now on, where the worker's choice was equally valid), requirement_change (a requirement changed or added after the fact for that task alone), " +
      "memory, agent_definition or workspace_document (a memory entry, the agent's definition, or a document in the workspace the worker followed was itself wrong), " +
      "or uncertain (the evidence does not decide it)",
  },
  behavior: { glossary: "Behavior", definition: "A Behavior is a memory entry saying how an agent should act from now on; it takes effect only once a human approves it" },
  exemplar: {
    glossary: "Exemplar",
    definition: "An Exemplar is a memory entry that keeps one concrete past case, annotated with quotes from it, whose quality is worth reusing; like a Behavior it takes effect only once a human approves it",
  },
  knowledge: { glossary: "Knowledge", definition: "A Knowledge entry is a memory entry recording a fact, with its source" },
  definition: {
    glossary: "Definition",
    definition: "In memory, a Definition is the entry that says what is filed under one branch; elsewhere a definition is the plain thing (an agent's definition is its own text)",
  },
  seen: {
    glossary: "seen",
    definition: "A memory entry was seen when it reached the worker only as a pointer (an index line, or an id a list or search returned), and read when the worker read its text",
  },
  /** ADR 0324 決定3 の authority の文(`agent_definition.authority` の欄の record がここから挿す)。 */
  authority: { glossary: "Authority", definition: `${authorityScope}; a decision outside it is escalated instead` },
  /** ADR 0324 決定3 の roster の文(`agent_definition.roster` の欄の record がここから挿す)。 */
  roster: { glossary: "Roster", definition: "The Roster is the workers an agent could delegate to, one line each — a name and when that worker suits as a delegate" },
  toolchain: {
    glossary: "Toolchain",
    definition:
      "The toolchain is the language runtimes and package managers (and where they write, such as caches) a worker uses to build, test and resolve dependencies; it belongs to the host the worker runs on, not to the workspace, and the workspace's dependencies are not part of it",
  },
  boardSandbox: {
    glossary: "Board sandbox",
    definition:
      "The board sandbox is a sandbox the board makes for a worker session at its first use, apart from the one the worker's own shell commands run in: what runs in it, such as a browser, keeps running between calls, and it has its own temporary directory ($TMPDIR) and its own network",
  },
  domainAllowlist: {
    glossary: "Domain allowlist",
    definition: "The Domain allowlist is the list of outside domains a human opened to the workers of a workspace; a worker cannot add to it",
  },
  slot: { glossary: "Slot", definition: "The slot is the board's single place a worker session runs; freeing it ends this session and lets the board pick up the next task" },
  quarantine: {
    glossary: "Quarantine",
    definition:
      "A quarantine stops one resource the board found it cannot run (an agent, a workspace, a model row and the like) behind an open question for a human; work that needs it waits while the rest of the board keeps running",
  },
  premiseBreach: {
    glossary: "Premise breach",
    definition:
      "A premise breach is a declaration, by a child task or by a root placed in another workspace as part of a plan, that the decomposition decision it rests on has turned out to be false; that decision's author judges it — the agent that split the work, or the human when a human made the decision",
  },
  riskFlag: {
    glossary: "Risk flag",
    definition: "The risk flag declares that a task has external effects that cannot be undone",
  },
  reviewFlag: {
    glossary: "Review flag",
    definition: "The review flag sends a child that is not a root to its own completion review without waiting for the integration point; a root is always reviewed",
  },
  attachedChild: { glossary: "Attached child", definition: "An attached child is a child attached to a task's result after the fact (such as a review), not one the task waits on" },
  builtInAgent: { glossary: "Built-in agent", definition: "A built-in agent is one whose definition lives in board code rather than in the registry" },
  boardCall: {
    glossary: "Board call",
    definition: "A Board call is a one-shot model call the board makes for its own work (drafting, judging, translating); it is not a worker session",
  },
  modelSwap: {
    glossary: "Model swap",
    definition: "A model swap is the CLI replacing the model the board pinned with another one mid-session, typically after the provider refused content",
  },
  metaReview: {
    glossary: "Meta-review",
    definition:
      "A meta-review is a periodic review task the board registers to judge, from the log since the previous one, either its memory store (memory) or how it routes work to execution settings (routing), proposing changes for a human to approve",
  },
  interview: {
    glossary: "Interview",
    definition:
      "An Interview is a measurement task: its root poses one probe, the board runs it once on each target model and effort, and the root scores the answers against its rubric, with no production work at stake",
  },
  learner: {
    glossary: "Learner",
    definition:
      "The learner is the board's statistical recommender: at each pickup it records, in shadow, the cell (provider, model, effort) it would have chosen beside the cell that actually ran, and it chooses cells only once promoted — the board's periodic routing review proposes that and a human approves it",
  },
  /** 着地の待ちと直接 cancel の範囲を言う文が名指す(ADR 0482 / ADR 0492 決定3)。 */
  conflictResolver: {
    glossary: "Conflict resolver",
    definition:
      "A conflict resolver is an agent task the board raises to resolve one merge conflict into a task branch; while it is unsettled, that branch's content does not land; a human cancelling the resolver itself hands the conflict to a human in a workbench, while cancelling the branch's task cancels the resolver with it and opens no workbench",
  },
  /** 管理MCP の question の注釈が名指す(ADR 0459 決定5、#4300)。 */
  recipientQuestion: {
    glossary: "recipient question",
    definition:
      "A recipient question asks a human who takes a pending child when its assignee cannot take it, or when an objection repair’s carrier has yet to execute its task. Choosing a current candidate registers the child with that assignee. Declining skips the registration",
  },
  /** 管理MCP の着地 question の `ci_repair` 注釈が名指す(ADR 0516 決定5・6)。 */
  ciRepair: {
    glossary: "CI repair",
    definition:
      "A CI repair is a work task the board attaches to the root of its own pull request when CI fails as code on the head the board last pushed, assigned to whoever implemented the root; " +
      "while it, or the question choosing its assignee, is unsettled, the pull request does not land; the board raises at most one per head and two per pull request, and past that it asks a human instead (on an external pull request it says so in a comment); " +
      "a root marked leave_ci_red gets none, and the board cancels an unsettled one when a human sets that mark or answers hold, or when the pull request is closed outside the board",
  },
  /** ADR 0490 決定5: 管理MCP の question の `allowlist_refusals` 注釈を読む人間の代理(#4565)。 */
  allowlistRefusal: {
    glossary: "Allowlist refusal",
    definition:
      "An allowlist refusal is a worker's operation the board observed being refused because a value the human writes did not allow it: a shell command outside the review command allowlist, " +
      "or a network destination outside the domain allowlist, whether it was asked for from the worker's own sandbox or from the board sandbox. Refusals no value could open, such as an explicit deny or a board hook, are not counted",
  },
} as const satisfies Record<string, { glossary: string; definition: string }>;

export type BoardTerm = keyof typeof BOARD_TERMS;

/** 名指した語の定義を出所から、1語1文で並べる(ADR 0438 決定3)。挿す語は文の書き手が選ぶ —— 文を走査して足さない(同 退けた形)。 */
export const definitionsOf = (...terms: BoardTerm[]) => terms.map((term) => `${BOARD_TERMS[term].definition}.`).join(" ");

/** 文の後ろに、名指した語の定義を挿す。 */
export const withDefinitions = (text: string, ...terms: BoardTerm[]) => (terms.length === 0 ? text : `${text} ${definitionsOf(...terms)}`);
