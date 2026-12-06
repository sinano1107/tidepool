import { expect, it } from "vitest";
import type { AllocationReviewInput } from "../src/allocation-review.js";
import { BOARD_TERMS } from "../src/board-terms.js";
import { ClaudeAllocationClient } from "../src/claude-allocation-client.js";
import { answerExec, boardCallStream, boardCallSystemPrompt, CLI_ENVELOPE_USAGE } from "./fakes.js";

const input: AllocationReviewInput = {
  verdict: "repair_not_completed",
  findings: "## Outcome\n\nfine",
  setting: {
    provider: "anthropic",
    model: "sonnet",
    effort: "high",
    advisor: null,
    source: { tier: "board", provider: "only" },
  },
  tier: "economy",
  usage: null,
  output_observations: null,
  actions: null,
};

const judgment = { allocation: "appropriate", cause: "uncertain", evidence: "clean handoff" };

it("judge は表の行の model / effort をピン留めし、空のツール面・1ターン・advisor 無しの Board call で JSON 判定を返す", async () => {
  const calls: { args: string[]; env: NodeJS.ProcessEnv; input?: string }[] = [];
  const client = new ClaudeAllocationClient({
    exec: answerExec(async (_command, args, env, input) => {
      calls.push({ args, env, input });
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: `\`\`\`json\n${JSON.stringify(judgment)}\n\`\`\`` });
    }),
  });

  await expect(client.judge(input, { provider: "anthropic", model: "fable", effort: "high" })).resolves.toHaveProperty("output", judgment);

  const { args, env, input: prompt } = calls[0]!;
  const argLine = args.join(" ");
  expect(argLine).toContain("--model fable");
  expect(argLine).toContain("--effort high");
  expect(argLine).toContain("--max-turns 1");
  expect(args[args.indexOf("--tools") + 1]).toBe("");
  // ADR 0303 決定1: host / repo の設定の層を1つも読まない
  expect(args).toContain("--safe-mode");
  expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
  expect(env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");
  // the input rides in the prompt — the verdict and the setting under judgment
  expect(prompt).toContain('"verdict": "repair_not_completed"');
  expect(prompt).toContain('"model": "sonnet"');
  expect(prompt).toContain('"tier": "economy"');
  expect(prompt).toContain(`${BOARD_TERMS.tier.definition}; tier is the one this session ran at. setting.source says who chose each part of the setting`);
  // cause の memory は配分評価の入力に読んだ記憶が無いので載せない(ADR 0166 決定1)
  expect(prompt).toContain('"cause" (one of capability / task_ambiguity / missing_information / environment / preference / requirement_change / uncertain —');
  // environment は worker の外側の事情で、線は判断の妥当性(ADR 0213 決定1)
  expect(prompt).toContain(
    "environment is the worker's surroundings — board tooling, network or sandbox trouble, or an upstream change — when the worker's judgment was sound given what it had",
  );
});

/** 説明の要る値を1つも持たない Claude の入力: 3欄・usage・行動列が値で、null の要素も欄も無い。 */
const observed: AllocationReviewInput = {
  ...input,
  usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0, estimated_cost_usd: 1.5 },
  output_observations: {
    model_swaps: [{ from: "sonnet", to: "opus", scope: "session", category: "cyber" }],
    refusals: ["cyber"],
    advisor: { model: "opus", consultations: 1, failed_calls: [], usage: { input_tokens: 5, output_tokens: 2, estimated_cost_usd: 0.1 } },
  },
  actions: { advisor_consultations: 1, compactions: 0, commits: 2 },
};
const observations = observed.output_observations!;
const withModels: AllocationReviewInput = {
  ...observed,
  usage: { ...observed.usage!, models: { opus: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0, estimated_cost_usd: 1.5 } } },
};
/** Codex の入力: 出力の観測と行動列の欄が無い(ADR 0432 決定4)。 */
const { output_observations: _observations, actions: _actions, ...codexBase } = observed;
const codex: AllocationReviewInput = { ...codexBase, setting: { ...observed.setting, provider: "openai", model: "gpt-6.2-sol" } };

async function promptFor(value: AllocationReviewInput): Promise<string> {
  const prompts: string[] = [];
  const client = new ClaudeAllocationClient({
    exec: async (_command, _args, _env, stdin) => {
      prompts.push(stdin!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });
  await client.judge(value, { provider: "anthropic", model: "fable", effort: "high" });
  return prompts[0]!;
}

it("配分評価の指示文は統合レビューの verdict の3値を一行ずつ説明する(ADR 0278 Status 追記)", async () => {
  expect(await promptFor(input)).toContain([
    "nothing_to_repair means the review found nothing within its scope that needed repair.",
    "repaired means the last repair task completed.",
    "repair_not_completed means the last repair task was cancelled.",
  ].join("\n"));
});

it("verdict が null なら統合レビューの値の説明を載せない(ADR 0432 決定4)", async () => {
  const prompt = await promptFor({ ...input, verdict: null });

  expect(prompt).not.toMatch(/\b(nothing_to_repair|repaired|repair_not_completed) means\b/);
});

// ADR 0432 決定4: 一部の入力にしか要らない説明は入力がその値を持つときだけ出し、欄の定義の文はその欄があれば毎回出す
it.each<{ sentence: string; holding: AllocationReviewInput[]; lacking: AllocationReviewInput[] }>([
  {
    sentence:
      "output_observations holds what the board counted from the worker's own output: model substitutions by the CLI (model_swaps), main-thread responses stopped by the provider's safeguards (refusals), and the advisor's consultations and failed calls (advisor).",
    holding: [observed, input],
    lacking: [codex],
  },
  {
    sentence: 'A null output_observations means none of these were observed for this session — never "none happened". Do not read it as evidence either way.',
    holding: [input],
    lacking: [observed, codex],
  },
  {
    sentence: "Each element of output_observations.model_swaps represents one model substitution by the CLI during the session.",
    holding: [observed],
    lacking: [input],
  },
  {
    sentence:
      "A null from, to, scope, or category in an output_observations.model_swaps element means the CLI did not report a recognized value for that field.",
    holding: [{ ...observed, output_observations: { ...observations, model_swaps: [{ from: null, to: "opus", scope: "session", category: "cyber" }] } }],
    lacking: [observed],
  },
  // ADR 0416 決定1・2: 拒否は main thread だけを数える
  {
    sentence:
      "Each element of output_observations.refusals represents one observed main-thread response stopped by the provider's safeguards. The list excludes subagent refusals.",
    holding: [observed],
    lacking: [input],
  },
  {
    sentence: "A null element of output_observations.refusals records a refusal whose classification was not received.",
    holding: [{ ...observed, output_observations: { ...observations, refusals: ["cyber", null] } }],
    lacking: [observed],
  },
  {
    sentence:
      "A null output_observations.advisor means neither a consultation nor a failed call was observed in the main thread. Consultations made only by subagents still leave it null.",
    holding: [{ ...observed, output_observations: { ...observations, advisor: null } }],
    lacking: [observed, input],
  },
  {
    sentence:
      "A null output_observations.advisor.usage means the advisor's share of the consumption could not be measured — never zero cost. Do not read it as evidence either way.",
    holding: [{ ...observed, output_observations: { ...observations, advisor: { ...observations.advisor!, usage: null } } }],
    lacking: [observed],
  },
  {
    sentence: 'A null actions means the action counts were not observed — never zero, never "did nothing". Do not read it as evidence either way.',
    holding: [input],
    lacking: [observed, codex],
  },
  {
    sentence:
      "A null usage means no consumption report was observed: the session filed none, or its output could not be read afterward. It is never zero cost; do not read it as evidence either way.",
    holding: [input, { ...codex, usage: null }],
    lacking: [observed],
  },
  // 上位の token 欄は親スレッドの通常の推論だけで compaction も入らない(ADR 0297 決定1・2)
  {
    sentence: "The token counts in usage cover the worker's main thread only, and leave out context compaction.",
    holding: [observed, codex],
    lacking: [input],
  },
  // Claude の models / cost は subagent・advisor・compaction を含む(ADR 0297 決定1)。models は省略可能な欄で、あるときだけ名指す
  {
    sentence: "usage.models and usage.estimated_cost_usd include subagents, the advisor and compaction.",
    holding: [withModels],
    lacking: [observed, codex, input],
  },
  {
    sentence: "usage.estimated_cost_usd includes subagents, the advisor and compaction.",
    holding: [observed],
    lacking: [withModels, codex, input],
  },
  // Codex の subagent と compaction の消費は観測されない(ADR 0297 決定2)
  {
    sentence:
      "Neither subagent nor compaction consumption is observed anywhere for this session, so the counts in usage can be lower than what it actually used — do not read a small count as evidence the session was cheap.",
    holding: [codex],
    lacking: [observed, { ...codex, usage: null }],
  },
])("配分評価の prompt は「$sentence」を、その値を持つ入力のときだけ出す(ADR 0432 決定4)", async ({ sentence, holding, lacking }) => {
  for (const value of holding) expect(await promptFor(value)).toContain(sentence);
  for (const value of lacking) expect(await promptFor(value)).not.toContain(sentence);
});

it.each([input, observed, codex])("配分評価の prompt の文は stream / transcript の語を使わない(ADR 0432 決定4)", async (value) => {
  const instructions = (await promptFor(value)).split("\n\nInput:")[0]!;
  expect(instructions).not.toMatch(/\bstream|transcript/i);
});

it("配分評価は、用途に依らない盤面の system prompt を --system-prompt で渡す(ADR 0296 決定6)", async () => {
  const calls: { args: string[]; env: NodeJS.ProcessEnv; input?: string }[] = [];
  const client = new ClaudeAllocationClient({
    exec: async (_command, args, env, input) => {
      calls.push({ args, env, input });
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: `\`\`\`json\n${JSON.stringify(judgment)}\n\`\`\`` });
    },
  });

  await expect(client.judge(input, { provider: "anthropic", model: "fable", effort: "high" })).resolves.toHaveProperty("output", judgment);

  const { args } = calls[0]!;
  expect(args[args.indexOf("--system-prompt") + 1]).toBe(await boardCallSystemPrompt());
});

it("配分評価の prompt の cause の候補に agent_definition / workspace_document は載らない(ADR 0291 決定5)", async () => {
  const prompts: string[] = [];
  const client = new ClaudeAllocationClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });

  await client.judge(input, { provider: "anthropic", model: "fable", effort: "high" });

  expect(prompts[0]).not.toContain("agent_definition");
  expect(prompts[0]).not.toContain("workspace_document");
});

it("配分評価の prompt は evidence を英語で書かせる(ADR 0303 決定3)", async () => {
  const prompts: string[] = [];
  const client = new ClaudeAllocationClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });

  await client.judge(input, { provider: "anthropic", model: "fable", effort: "high" });

  expect(prompts[0]).toContain('"evidence" (string — the concrete observations your judgment rests on, in English)');
});

it("語彙の外の allocation / cause や JSON でない応答は reject する(未検証の model 出力を events に載せない)", async () => {
  const outOfVocabulary = new ClaudeAllocationClient({
    exec: async () =>
      boardCallStream({
        ...CLI_ENVELOPE_USAGE,
        result: JSON.stringify({ allocation: "great", cause: "capability", evidence: "e" }),
      }),
  });
  await expect(outOfVocabulary.judge(input, { provider: "anthropic", model: "fable", effort: "high" })).rejects.toThrow();

  const prose = new ClaudeAllocationClient({
    exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: "looks appropriate to me" }),
  });
  await expect(prose.judge(input, { provider: "anthropic", model: "fable", effort: "high" })).rejects.toThrow();
});

it("CLI が is_error と共に返した result は診断として運ぶ(issue #306)", async () => {
  const client = new ClaudeAllocationClient({
    exec: async () =>
      boardCallStream({ is_error: true, result: "Failed to authenticate: OAuth session expired" }),
  });
  await expect(client.judge(input, { provider: "anthropic", model: "fable", effort: "high" })).rejects.toThrow(
    "Failed to authenticate: OAuth session expired",
  );
});
