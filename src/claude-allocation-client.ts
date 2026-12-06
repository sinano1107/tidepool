import { z } from "zod";
import {
  ALLOCATIONS,
  type AllocationClient,
  type AllocationJudgment,
  type AllocationReviewInput,
} from "./allocation-review.js";
import type { BoardCallAnswer, BoardCallSetting } from "./board-call-usage.js";
import { BOARD_TERMS, definitionsOf } from "./board-terms.js";
import { CAUSES } from "./cause.js";
import { runClaudeBoardCallJson } from "./claude-board-call-runner.js";
import type { AdvisorSource } from "./claude-model-alias.js";
import type { ExecFn } from "./claude-worker.js";
import type { ProviderSource, TierSource } from "./execution-setting.js";

// mirrors AllocationJudgment: the model's reply is untrusted input, and only a
// value inside the shared vocabulary may land on the episode as a judgment
const judgmentSchema = z.object({
  allocation: z.enum(ALLOCATIONS),
  cause: z.enum(CAUSES),
  evidence: z.string().min(1),
});

// memory / agent_definition / workspace_document は読んだ記憶・記録した当時版・decision log を入力に持つ帰責だけが判定できる
// (ADR 0166 決定1 / ADR 0291 決定5)ので、配分評価の prompt には載せない
const ALLOCATION_CAUSES = CAUSES.filter((cause) => !["memory", "agent_definition", "workspace_document"].includes(cause));

/** `setting.source` の値ごとの文(ADR 0324 決定1 の形: 値の型に鍵で結び、値を足すと compile で落ちる)。読み手は誰がその設定を選んだかで
 *  配分を読む —— 値の名前だけでは届かない(#3977 の棚卸し)。 */
const TIER_SOURCES = {
  task: "the task requested that tier",
  review_tier: "the review's requested tier (review_tier) was used",
  agent: "the agent's default tier on the board was used, since the task requested none",
  board: "the board's default tier was used, since neither the task nor the agent named one",
  interview: "an Interview fixed it for the target it measures",
} satisfies Record<TierSource, string>;
const PROVIDER_SOURCES = {
  only: "the agent declares a single provider",
  rank: "the board's Provider rank chose among the candidates",
  cost: "the cost priority let the cheapest price choose",
  learner: "the promoted learner chose it",
  interview: "an Interview fixed it for the target it measures",
} satisfies Record<ProviderSource, string>;
const ADVISOR_SOURCES = {
  off: "the board's advisor ceiling is off",
  ceiling: "the ceiling's model, or the worker's own model when it is in the ceiling's family",
  unknown_generation: "the worker's own model, since the board cannot tell whether the ceiling covers its generation",
  main_above_ceiling: "no advisor, since the worker's model ranks above the ceiling",
  window_downgraded: "opus, while the Fable window keeps the fable advisor out",
} satisfies Record<AdvisorSource, string>;

const sourceValues = (values: Record<string, string>) =>
  Object.entries(values)
    .map(([value, sentence]) => `${value} when ${sentence}`)
    .join("; ");

/** 入力の `setting.source` の欄の説明。advisor は入力がその欄を持つときだけ(ADR 0432 決定4)、学習器の定義は provider の値が名指すので運ぶ。 */
const settingSource = (input: AllocationReviewInput) =>
  `setting.source says who chose each part of the setting — setting.source.tier: ${sourceValues(TIER_SOURCES)}; ` +
  `setting.source.provider: ${sourceValues(PROVIDER_SOURCES)}` +
  (input.setting.source.advisor === undefined ? "" : `; setting.source.advisor: ${sourceValues(ADVISOR_SOURCES)}`) +
  `. ${definitionsOf("learner", "interview", "advisor")}`;

/** The question the board asks after quality is fixed (ADR 0111 決定4): the
 *  review has already said whether the deliverable is acceptable; this call
 *  says whether the compute spent on it was the right amount, and why a miss
 *  happened — so an environment failure is never read as a weak model.
 *  ADR 0432 決定4: a sentence explaining a value the input may not hold (a null, a Harness caveat) is emitted only when
 *  the input holds it — explaining an absent value reads to the judge as if it were there. A definition is emitted
 *  whenever its field is present. Codex has no output_observations, so its presence tells the Harness apart.
 *  ADR 0416 決定1・2: refusals cover the main thread only. */
function buildPrompt(input: AllocationReviewInput): string {
  const observations = input.output_observations;
  const claude = observations !== undefined;
  const verdictDefinitions = input.verdict === null ? "" :
    "nothing_to_repair means the review found nothing within its scope that needed repair.\n" +
    "repaired means the last repair task completed.\n" +
    "repair_not_completed means the last repair task was cancelled.\n";
  const notes = [
    claude &&
      "output_observations holds what the board counted from the worker's own output: model substitutions by the CLI (model_swaps), " +
        "main-thread responses stopped by the provider's safeguards (refusals), and the advisor's consultations and failed calls (advisor). " +
        definitionsOf("modelSwap"),
    observations === null &&
      'A null output_observations means none of these were observed for this session — never "none happened". Do not read it as evidence either way.',
    observations && "Each element of output_observations.model_swaps represents one model substitution by the CLI during the session.",
    observations?.model_swaps.some((swap) => [swap.from, swap.to, swap.scope, swap.category].includes(null)) &&
      "A null from, to, scope, or category in an output_observations.model_swaps element means the CLI did not report a recognized value for that field.",
    observations &&
      "Each element of output_observations.refusals represents one observed main-thread response stopped by the provider's safeguards. " +
        "The list excludes subagent refusals.",
    observations?.refusals.includes(null) &&
      "A null element of output_observations.refusals records a refusal whose classification was not received.",
    observations && observations.advisor === null &&
      "A null output_observations.advisor means neither a consultation nor a failed call was observed in the main thread. " +
        "Consultations made only by subagents still leave it null.",
    observations?.advisor?.usage === null &&
      "A null output_observations.advisor.usage means the advisor's share of the consumption could not be measured — never zero cost. " +
        "Do not read it as evidence either way.",
    input.actions === null &&
      'A null actions means the action counts were not observed — never zero, never "did nothing". Do not read it as evidence either way.',
    // ADR 0297 決定1・2: 上位の token 欄は親 thread の通常の推論だけで compaction を含まない。Claude の models / cost は subagent・
    // advisor・compaction を含み、Codex は subagent と compaction の消費を観測しない
    input.usage === null
      ? "A null usage means no consumption report was observed: the session filed none, or its output could not be read afterward. " +
        "It is never zero cost; do not read it as evidence either way."
      : "The token counts in usage cover the worker's main thread only, and leave out context compaction.",
    input.usage !== null &&
      (claude
        ? `${input.usage.models === undefined ? "usage.estimated_cost_usd includes" : "usage.models and usage.estimated_cost_usd include"} subagents, the advisor and compaction.`
        : "Neither subagent nor compaction consumption is observed anywhere for this session, so the counts in usage can be lower " +
          "than what it actually used — do not read a small count as evidence the session was cheap."),
  ].filter((note) => typeof note === "string");
  return (
    "You are the allocation reviewer of a work-tracking board. A worker session ran a task under " +
    "a fixed execution setting (provider / model / effort / advisor), and a separate read-only " +
    "review has already judged the deliverable — its verdict and findings are final and not yours " +
    `to re-litigate.\n${verdictDefinitions}${BOARD_TERMS.tier.definition}; tier is the one this session ran at. ${settingSource(input)} ` +
    "Judge only whether the execution setting was appropriate for this task's " +
    `outcome, and what caused any shortfall. ${notes.join(" ")} ` +
    "Respond with ONLY a single JSON object (no markdown " +
    "fences, no prose) with these fields: " +
    `"allocation" (one of ${ALLOCATIONS.join(" / ")} — overpowered means a cheaper setting would ` +
    "very likely have produced the same accepted result), " +
    `"cause" (one of ${ALLOCATION_CAUSES.join(" / ")} — capability is the model itself falling short; ` +
    "task_ambiguity and missing_information are the task's own framing; environment is the worker's " +
    "surroundings — board tooling, network or sandbox trouble, or an upstream change — when the " +
    "worker's judgment was sound given what it had; preference and requirement_change are the human's " +
    "taste or a requirement changed after the fact; use uncertain when the evidence does not " +
    'decide it), and "evidence" (string — the concrete observations your judgment rests on, in English).\n\n' +
    `Input:\n${JSON.stringify(input, null, 2)}`
  );
}

export interface ClaudeAllocationClientOptions {
  exec: ExecFn;
}

/** The real AllocationClient (issue #547): a headless one-shot `claude -p`
 *  call through the same runner as ClaudeDraftClient — but the model / effort are not a
 *  constant here: they come from the board's execution-setting table row the
 *  caller resolved for the Board call, so a table edit reaches the next call. */
export class ClaudeAllocationClient implements AllocationClient {
  private readonly exec: ExecFn;

  constructor(options: ClaudeAllocationClientOptions) {
    this.exec = options.exec;
  }

  async judge(
    input: AllocationReviewInput,
    setting: BoardCallSetting,
  ): Promise<BoardCallAnswer<AllocationJudgment>> {
    return runClaudeBoardCallJson(
      { exec: this.exec, label: "allocation review", prompt: buildPrompt(input), setting, reasoning: true },
      judgmentSchema,
    );
  }
}
