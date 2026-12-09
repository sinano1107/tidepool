import { expect, it } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import { type AdvisorCeiling, isClaudeModelAlias } from "../src/claude-model-alias.js";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { whyInvalidEffort } from "../src/effort.js";
import { appendEvent, listEvents, listEventsOfKinds } from "../src/events.js";
import {
  applyExecutionSettingsChange,
  assertTierRunnableFor,
  BOARD_DEFAULT_PRIORITY,
  composeRoutingRow,
  type ExecutionSetting,
  type ExecutionSettingsChange,
  type ExecutionSettingTable,
  executionSettingsChangeSchema,
  executionSettingsFor,
  type ListAgents,
  parseAddTierAmendment,
  parseAgentTierAmendment,
  parseInterviewAmendment,
  parseRoutingRowChange,
  readExecutionSettings,
  routingPinChanges,
  SEED_EXECUTION_SETTINGS,
  type SelectorInput,
  selectable,
  selectExecutionSetting,
  settleStaleProposals,
  tierFieldDescriptions,
} from "../src/execution-setting.js";
import { submitAnswer } from "../src/human-verbs.js";
import { registerMetaReview } from "../src/meta-review.js";
import { PROVIDER_VALUES, type Provider } from "../src/provider.js";
import { registerQuarantine, tableRowEffortValue, tableRowValue } from "../src/quarantine.js";
import { proposeRoutingChange } from "../src/routing-review.js";
import { type AgentTierProposal, cancelTaskDirectly, getTask, type InterviewProposal, listBoard, listChildren, metaReviewSubjectOf, type RoutingProposal, type RoutingRowProposal, registerTask, type TierDescriptionProposal } from "../src/tasks.js";
import { boardCallRow, reportProviderUsage } from "../src/throttle.js";
import { assertKnownTier, PRIORITIES, readTiers, SEED_TIERS, type Tier, tierIdOf, tierNames } from "../src/tier.js";
import type { AgentTierRow } from "../src/wire-contract.js";
import { declared } from "./declared.js";
import { unusedLanding } from "./fakes.js";
import { DECKHAND_AGENT, HUMAN_WEBUI, rowSession, WORKER_SPAWNED } from "./harness.js";

const table: ExecutionSettingTable = SEED_EXECUTION_SETTINGS;
/** 種の盤面の段の名前(順序どおり)。 */
const tiers = SEED_TIERS.map((tier) => tier.name);

/** selector の入力の既定形。テストが言いたい1点だけを上書きする。 */
function input(overrides: Partial<SelectorInput> = {}): SelectorInput {
  return {
    entries: [{ provider: "anthropic", advisor: false }],
    providerRank: PROVIDER_VALUES,
    taskTier: undefined,
    priority: undefined,
    agentTier: undefined,
    boardTier: "economy",
    tiers: SEED_TIERS.map((tier, i) => ({ id: i + 1, name: tier.name })),
    advisorCeiling: "off",
    ...overrides,
  };
}

/** 「選べた」ことまで込みの呼び出し —— 全 entry 除外(null)を主張したいテストだけが
 *  `selectExecutionSetting` を直に呼ぶ。 */
function select(request: SelectorInput, tbl: ExecutionSettingTable = table): ExecutionSetting {
  const setting = selectExecutionSetting(request, tbl);
  expect(setting).not.toBeNull();
  return setting!;
}

it("新しい盤面は種の3段を説明つきで持ち、読み口が順序どおりに返す(ADR 0200 決定1・3)", () => {
  expect(readTiers(openDb(":memory:"))).toEqual([
    { name: "economy", description: "Work that follows a pattern already in the codebase: adding tests, routine wiring, mechanical edits." },
    { name: "standard", description: "Work where the approach has to be worked out: a multi-file implementation or a larger refactor." },
    { name: "frontier", description: "A hard problem that has already resisted an attempt, or long autonomous work where a wrong call is expensive." },
  ]);
});

it("種の表は `/implementation-delegation` の表と同じ7行 — anthropic も openai も具体 id 行で、anthropic の行は alias の拒否一覧に当たらない、moonshot は kimi-k3 を economy に1行(ADR 0114: 価格は USD per MTok / ADR 0182 決定1)", () => {
  expect(SEED_EXECUTION_SETTINGS.filter((row) => row.provider === "anthropic" && isClaudeModelAlias(row.model))).toEqual([]);
  // 種は扉を通らずに入るので、effort が語彙の中にあることはここで刺す(ADR 0216 決定4)
  expect(SEED_EXECUTION_SETTINGS.filter((row) => whyInvalidEffort(row.provider, row.model, row.effort))).toEqual([]);
  expect(SEED_EXECUTION_SETTINGS).toEqual([
    { provider: "anthropic", tier: "economy", model: "claude-sonnet-5-5", effort: "medium", price_in: 2, price_out: 10 },
    { provider: "anthropic", tier: "standard", model: "claude-opus-5-5", effort: "medium", price_in: 4, price_out: 20 },
    { provider: "anthropic", tier: "frontier", model: "claude-fable-5-2", effort: "medium", price_in: 8, price_out: 40 },
    { provider: "moonshot", tier: "economy", model: "kimi-k3[1m]", effort: "high", price_in: 3, price_out: 15 },
    { provider: "openai", tier: "economy", model: "gpt-6.1-terra", effort: "medium", price_in: 1, price_out: 5 },
    { provider: "openai", tier: "standard", model: "gpt-6.2-sol", effort: "medium", price_in: 2, price_out: 10 },
    { provider: "openai", tier: "frontier", model: "gpt-6.2-astra", effort: "medium", price_in: 8, price_out: 40 },
  ]);
});

it("effort の語彙は low / medium / high / xhigh / max の閉じた5値で、それ以外は5値を挙げて拒む(ADR 0216 決定1・2)", () => {
  for (const provider of ["anthropic", "moonshot", "openai"]) {
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) expect(whyInvalidEffort(provider, "claude-sonnet-5-5", effort)).toBeUndefined();
    for (const effort of ["ultra", "minimal", "none", "bogus", "High", ""]) {
      expect(whyInvalidEffort(provider, "claude-opus-4-5", effort)).toBe("effort must be one of low / medium / high / xhigh / max");
    }
  }
});

it("Claude CLI 2.1.337 の規則で model が high に下げる effort は、走る値 high を名指して拒む —— 日付つきの id も日付なしの規則に当たり、openai の行は5値だけを見る(ADR 0218 決定3・4)", () => {
  const lowered = [
    ["claude-opus-4-5", "xhigh"], ["claude-opus-4-5", "max"], ["claude-opus-4-6", "xhigh"], ["claude-sonnet-4-6", "xhigh"],
    ["claude-opus-4-5-20251101", "max"], ["claude-opus-4-5-20251101", "xhigh"],
  ];
  for (const provider of ["anthropic", "moonshot"]) {
    for (const [model, effort] of lowered) expect(whyInvalidEffort(provider, model!, effort!)).toMatch(new RegExp(`${effort} runs as high.*write high`));
  }
  for (const [model, effort] of lowered) expect(whyInvalidEffort("openai", model!, effort!)).toBeUndefined();
  const passes = [
    ...["claude-opus-4-5", "claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-4-5-20251101"].flatMap((model) => [[model, "medium"], [model, "high"]]),
    ["claude-opus-4-6", "max"], ["claude-sonnet-4-6", "max"],
    ...["claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2", "claude-haiku-5-5", "kimi-k3"].flatMap((model) =>
      ["low", "medium", "high", "xhigh", "max"].map((effort) => [model, effort])),
  ];
  for (const [model, effort] of passes) expect(whyInvalidEffort("anthropic", model!, effort!), `${model} ${effort}`).toBeUndefined();
});

it("Claude CLI 2.1.337 の規則で effort を捨てる id の行は effort「無い」(null)でだけ書け、5値は effort を取らないと拒む —— 日付つきの id も claude-3 系も当たり、ほかの id(知らない id を含む)と openai の行は「無い」を拒む(ADR 0218 決定5)", () => {
  const levels = "effort must be one of low / medium / high / xhigh / max";
  const drops = [
    "claude-haiku-4-5-20251001", "claude-opus-4-20250514", "claude-opus-4-1-20250805", "claude-sonnet-4-20250514", "claude-sonnet-4-5-20250929",
    "claude-3-5-haiku-20241022", "claude-3-opus-20240229",
  ];
  for (const provider of ["anthropic", "moonshot"]) {
    for (const model of drops) {
      expect(whyInvalidEffort(provider, model, null), model).toBeUndefined();
      for (const effort of ["low", "medium", "high", "xhigh", "max"]) expect(whyInvalidEffort(provider, model, effort)).toMatch(/takes no effort.*write no effort/);
      expect(whyInvalidEffort(provider, model, "ultra")).toBe(levels);
    }
  }
  const takesEffort = [["anthropic", "claude-sonnet-5-5"], ["anthropic", "claude-opus-4-5"], ["anthropic", "claude-haiku-5-5"], ["moonshot", "kimi-k3"], ["openai", "gpt-6.2-sol"], ["openai", "claude-haiku-4-5-20251001"]];
  for (const [provider, model] of takesEffort) expect(whyInvalidEffort(provider!, model!, null), `${provider} ${model}`).toBe(levels);
});

it("tier を書かない agent は盤面既定のティアで解決され、出所は board", () => {
  expect(
    select(input({ entries: [{ provider: "anthropic", advisor: false }], taskTier: undefined, agentTier: undefined }), table),
  ).toEqual({
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    effort: "medium",
    advisor: undefined,
    tier_id: 1,
    source: { tier: "board", provider: "only" },
  });
});

it("agent の tier は盤面既定より優先され、出所は agent", () => {
  expect(
    select(input({ entries: [{ provider: "anthropic", advisor: false }], taskTier: undefined, agentTier: "economy" }), table),
  ).toEqual({
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    effort: "medium",
    advisor: undefined,
    tier_id: 1,
    source: { tier: "agent", provider: "only" },
  });
});

it("provider が違えば同じティアでもその provider の表記で解決される", () => {
  expect(
    select(input({ entries: [{ provider: "openai", advisor: false }], taskTier: undefined, agentTier: "frontier" }), table)
      .model,
  ).toBe("gpt-6.2-astra");
  expect(
    select(input({ entries: [{ provider: "moonshot", advisor: false }], taskTier: undefined, agentTier: "economy" }), table)
      .model,
  ).toBe("kimi-k3[1m]");
});

it("要求ティアの行を持たない Provider の entry は候補から落ち、それしか無ければ null —— 表の穴は設定漏れではなく事実で、全 entry 除外と同じ枝(ADR 0114 決定3)", () => {
  expect(
    selectExecutionSetting(input({ entries: [{ provider: "moonshot", advisor: false }], agentTier: "frontier" }), table),
  ).toBeNull();
});

it("entry が複数で片方の Provider に行が無ければ、もう片方で走る —— 表の穴は他の候補を巻き込まない", () => {
  expect(
    select(
      input({
        entries: [
          { provider: "moonshot", advisor: false },
          { provider: "openai", advisor: false },
        ],
        taskTier: "frontier",
      }),
    ),
  ).toMatchObject({ provider: "openai", model: "gpt-6.2-astra" });
});

const cheapStandardRow = (model: string): ExecutionSettingTable[number] =>
  ({ provider: "anthropic", tier: "standard", model, effort: "high", price_in: 1, price_out: 1 });

/** advisor つきの entry が、その1行だけの表で選んだ advisor と出所。候補にならなければ null。 */
function advisorOn(model: string, advisorCeiling: AdvisorCeiling) {
  const setting = selectExecutionSetting(
    input({ entries: [{ provider: "anthropic", advisor: true }], agentTier: "standard", advisorCeiling }),
    [cheapStandardRow(model)],
  );
  return setting && { advisor: setting.advisor, source: setting.source.advisor };
}

it("advisor の上限5値 × 行の advisor と出所は #1538 の表どおり —— 上限より下の系列は上限の alias、同じ系列は main と同一、上限より上は付けない、off はすべての行で無し、Fable の窓が開いていれば fable_then_opus は fable と同じ(ADR 0208 決定2)", () => {
  const rows = ["claude-haiku-4-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"];
  const ceilings = ["off", "sonnet", "opus", "fable", "fable_then_opus"] as const;
  const fable = [
    { advisor: "fable", source: "ceiling" },
    { advisor: "fable", source: "ceiling" },
    { advisor: "fable", source: "ceiling" },
    { advisor: "claude-fable-5-2", source: "ceiling" },
  ];
  const none = (source: string) => ({ advisor: undefined, source });
  expect(Object.fromEntries(ceilings.map((ceiling) => [ceiling, rows.map((model) => advisorOn(model, ceiling))]))).toEqual({
    off: [none("off"), none("off"), none("off"), none("off")],
    sonnet: [
      { advisor: "sonnet", source: "ceiling" },
      { advisor: "claude-sonnet-5-5", source: "ceiling" },
      none("main_above_ceiling"),
      none("main_above_ceiling"),
    ],
    opus: [
      { advisor: "opus", source: "ceiling" },
      { advisor: "opus", source: "ceiling" },
      { advisor: "claude-opus-5-5", source: "ceiling" },
      none("main_above_ceiling"),
    ],
    fable,
    fable_then_opus: fable,
  });
});

it("advisor の無い entry の実行設定は advisor の出所を持たない —— off で advisor 無しになった候補と記録で区別できる", () => {
  expect(select(input({ entries: [{ provider: "anthropic", advisor: false }], advisorCeiling: "fable" })).source).toEqual({ tier: "board", provider: "only" });
  expect(select(input({ entries: [{ provider: "anthropic", advisor: true }], advisorCeiling: "off" })).source).toEqual({ tier: "board", provider: "only", advisor: "off" });
});

it("上限が off なら advisor を有効にした entry は advisor の無い entry として選ばれ、Haiku・知らない系列・下限未満の行も候補に残る(ADR 0208 決定3)", () => {
  for (const model of ["claude-haiku-4-5", "claude-mythos-1", "claude-sonnet-4-5", "claude-haiku-5"]) {
    expect(advisorOn(model, "off")).toEqual({ advisor: undefined, source: "off" });
  }
});

it("adapter が知らない新しい世代の main は、上限の alias でなく main と同一(出所は知らない世代)に落ち、advisor になれない系列(Haiku)の新しい世代は候補から外れる(ADR 0208 決定4)", () => {
  expect(advisorOn("claude-sonnet-6", "opus")).toEqual({ advisor: "claude-sonnet-6", source: "unknown_generation" });
  expect(advisorOn("claude-sonnet-6", "fable")).toEqual({ advisor: "claude-sonnet-6", source: "unknown_generation" });
  expect(advisorOn("claude-opus-6", "fable")).toEqual({ advisor: "claude-opus-6", source: "unknown_generation" });
  for (const ceiling of ["sonnet", "opus", "fable"] as const) expect(advisorOn("claude-haiku-6", ceiling)).toBeNull();
});

// 2.1.337 の docs の組み合わせ表: Haiku 5.5 の main は Sonnet 5 以上・Opus 4.7 以上・Fable を advisor に取る
it("Haiku 5.5 の main は sonnet / opus / fable の上限で上限の alias を advisor に取る(ADR 0208 決定4)", () => {
  for (const ceiling of ["sonnet", "opus", "fable"] as const) {
    expect(advisorOn("claude-haiku-5-5", ceiling)).toEqual({ advisor: ceiling, source: "ceiling" });
  }
});

it("main が上限より上で advisor 無しになった行は除外ではない —— 候補に残って選ばれる", () => {
  expect(select(input({ entries: [{ provider: "anthropic", advisor: true }], agentTier: "frontier", advisorCeiling: "opus" }))).toMatchObject({
    model: "claude-fable-5-2",
    advisor: undefined,
    source: { advisor: "main_above_ceiling" },
  });
  // advisor が付かないので CLI が断る組も無い —— main の下限(4.6 未満)は効かない
  expect(advisorOn("claude-opus-4-5", "sonnet")).toEqual({ advisor: undefined, source: "main_above_ceiling" });
});

it("表に Fable の行が無くても、上限 fable なら advisor は `fable` —— advisor は行でなく、表を読まない", () => {
  const noFable: ExecutionSettingTable = table.filter((row) => row.model !== "claude-fable-5-2");
  expect(
    select(input({ entries: [{ provider: "anthropic", advisor: true }], agentTier: "standard", advisorCeiling: "fable" }), noFable),
  ).toMatchObject({ model: "claude-opus-5-5", advisor: "fable" });
});

it("adapter が知らない系列の行は、advisor つきの entry では off 以外の上限で候補に入らず、advisor なしの entry では入る —— 付かない advisor を記録に残さない", () => {
  // 知らない系列の行のほうが安いので、候補に入っていれば先に選ばれる
  const withMythos: ExecutionSettingTable = [
    ...table,
    { provider: "anthropic", tier: "standard", model: "claude-mythos-1", effort: "high", price_in: 1, price_out: 1 },
  ];
  const standard = (advisor: boolean, advisorCeiling: AdvisorCeiling) =>
    select(input({ entries: [{ provider: "anthropic", advisor }], agentTier: "standard", advisorCeiling }), withMythos).model;
  expect(standard(true, "opus")).toBe("claude-opus-5-5");
  expect(standard(true, "fable")).toBe("claude-opus-5-5");
  expect(standard(false, "fable")).toBe("claude-mythos-1");
});

/** 種の表の standard に、種の行より安い anthropic の行を1つ足し、選ばれた model を返す。足した行が候補に
 *  入っていれば先に選ばれる。 */
function standardWithCheapRow(model: string, advisor: boolean, advisorCeiling: AdvisorCeiling): string {
  const withRow: ExecutionSettingTable = [...table, cheapStandardRow(model)];
  return select(input({ entries: [{ provider: "anthropic", advisor }], agentTier: "standard", advisorCeiling }), withRow).model;
}

it("main として advisor を受けない世代(Sonnet / Opus の 4.6 未満)の行は、advisor つきの entry では上限が main の系列以上なら候補に入らず、advisor なしの entry では入る(ADR 0200 追記 2026-10-07)", () => {
  for (const model of ["claude-sonnet-4-5", "claude-opus-4-5", "claude-sonnet-4-20250514", "claude-opus-4-1-20250805"]) {
    expect(standardWithCheapRow(model, true, "opus")).toBe("claude-opus-5-5");
    expect(standardWithCheapRow(model, true, "fable")).toBe("claude-opus-5-5");
    expect(standardWithCheapRow(model, false, "off")).toBe(model);
  }
});

it("Haiku 4.5 の行は advisor つきの entry では上限の alias で入る —— advisor が main と同一にはならない", () => {
  expect(standardWithCheapRow("claude-haiku-4-5", false, "off")).toBe("claude-haiku-4-5");
  const haikuTable: ExecutionSettingTable = [cheapStandardRow("claude-haiku-4-5")];
  expect(
    select(input({ entries: [{ provider: "anthropic", advisor: true }], agentTier: "standard", advisorCeiling: "fable" }), haikuTable),
  ).toMatchObject({ model: "claude-haiku-4-5", advisor: "fable" });
});

it("Sonnet 4.6 は下限ちょうどで advisor を受ける —— 上限 sonnet なら advisor は同一 id、fable なら `fable`", () => {
  const sonnet46: ExecutionSettingTable = [cheapStandardRow("claude-sonnet-4-6")];
  const advisorWith = (advisorCeiling: AdvisorCeiling) =>
    select(input({ entries: [{ provider: "anthropic", advisor: true }], agentTier: "standard", advisorCeiling }), sonnet46).advisor;
  expect(advisorWith("sonnet")).toBe("claude-sonnet-4-6");
  expect(advisorWith("fable")).toBe("fable");
});

it("旧形式の id(`claude-3-5-haiku-…`)は系列の prefix に合わず、知らない系列として advisor つきの entry の候補に入らない", () => {
  expect(standardWithCheapRow("claude-3-5-haiku-20241022", true, "fable")).toBe("claude-opus-5-5");
  expect(standardWithCheapRow("claude-3-5-haiku-20241022", false, "off")).toBe("claude-3-5-haiku-20241022");
});

it("advisor を受けられない行しか無ければ、advisor つきの entry は候補が空で null(skipped の枝)", () => {
  const ineligible: ExecutionSettingTable = [
    cheapStandardRow("claude-sonnet-4-5"),
    cheapStandardRow("claude-haiku-6"),
  ];
  expect(
    selectExecutionSetting(input({ entries: [{ provider: "anthropic", advisor: true }], agentTier: "standard", advisorCeiling: "opus" }), ineligible),
  ).toBeNull();
});

it("盤面設定の変更の検証は advisor の上限5値だけを受け、旧い真偽値を含むそれ以外を拒む", () => {
  for (const value of ["off", "sonnet", "opus", "fable", "fable_then_opus"]) {
    expect(executionSettingsChangeSchema.safeParse({ setting: "advisor_ceiling", value }).success).toBe(true);
  }
  for (const value of [true, false, "haiku", "fable_then_sonnet", "claude-opus-5-5", ""]) {
    expect(executionSettingsChangeSchema.safeParse({ setting: "advisor_ceiling", value }).success).toBe(false);
  }
  expect(executionSettingsChangeSchema.safeParse({ setting: "advisor_above_main", value: true }).success).toBe(false);
});

it("優先順位は quality / cost の2値で、既定は quality(GLOSSARY.md「要求」/ ADR 0114 決定1: speed は落とした)", () => {
  expect(PRIORITIES).toEqual(["quality", "cost"]);
  expect(BOARD_DEFAULT_PRIORITY).toBe("quality");
});

it("task の要求ティアは agent の tier より優先され、出所は task(ADR 0110 決定2)", () => {
  expect(
    select(
      input({ entries: [{ provider: "anthropic", advisor: false }], taskTier: "frontier", agentTier: "economy" }),
      table,
    ),
  ).toEqual({
    provider: "anthropic",
    model: "claude-fable-5-2",
    effort: "medium",
    advisor: undefined,
    tier_id: 3,
    source: { tier: "task", provider: "only" },
  });
});

it("task の要求ティアは agent が tier を持たなくても盤面既定より優先される", () => {
  expect(
    select(
      input({ entries: [{ provider: "anthropic", advisor: false }], taskTier: "standard", agentTier: undefined }),
      table,
    ),
  ).toEqual({
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "medium",
    advisor: undefined,
    tier_id: 2,
    source: { tier: "task", provider: "only" },
  });
});

it("task の要求が agent の tier と同じ値でも出所は task —— 「誰が要求したか」は値の一致で消えない", () => {
  expect(
    select(
      input({ entries: [{ provider: "anthropic", advisor: false }], taskTier: "economy", agentTier: "economy" }),
      table,
    ).source,
  ).toEqual({ tier: "task", provider: "only" });
});

it("task の要求ティアは advisor の導出にも効く —— main が Fable の行に動けば advisor はその具体 id", () => {
  expect(
    select(
      input({ entries: [{ provider: "anthropic", advisor: true }], taskTier: "frontier", agentTier: "economy", advisorCeiling: "fable" }),
      table,
    ).advisor,
  ).toBe("claude-fable-5-2");
});

/* ------------------------------------------------------------------ *
 * entry 集合からの選択(ADR 0110 決定1 / 決定5、issue #544)
 * ------------------------------------------------------------------ */

it("単一 entry の agent は今の挙動と一致し、出所は only —— 順位で選んだのではなく、それしか無かった", () => {
  expect(select(input({ entries: [{ provider: "openai", advisor: false }] }))).toEqual({
    provider: "openai",
    model: "gpt-6.1-terra",
    effort: "medium",
    advisor: undefined,
    tier_id: 1,
    source: { tier: "board", provider: "only" },
  });
});

it("複数 entry は Provider 順位で選ばれ、出所は rank", () => {
  expect(
    select(
      input({
        entries: [
          { provider: "openai", advisor: false },
          { provider: "anthropic", advisor: false },
        ],
      }),
    ),
  ).toMatchObject({ provider: "anthropic", source: { tier: "board", provider: "rank" } });
});

it("Provider 順位は入力であって定数の並びではない —— 盤面境界が渡した順で決まる", () => {
  expect(
    select(
      input({
        entries: [
          { provider: "anthropic", advisor: false },
          { provider: "openai", advisor: false },
        ],
        providerRank: ["openai", "anthropic", "moonshot"],
      }),
    ).provider,
  ).toBe("openai");
});

it("温存中の Provider の entry は飛ばされ、除外されていない entry で走る(ADR 0110 決定5 の demo)", () => {
  expect(
    selectExecutionSetting(
      input({
        entries: [
          { provider: "anthropic", advisor: false },
          { provider: "openai", advisor: false },
        ],
      }),
      table,
      { providers: ["anthropic"], models: [] },
    ),
  ).toMatchObject({ provider: "openai", source: { provider: "rank" } });
});

it("モデル窓の除外は entry の解決した model に当たる —— 窓 fable は部分一致で claude-fable-5-2 の行に当たり(Throttle の窓は系列単位の枠、ADR 0182 決定3)、同じ Provider でもティアが違えば当たらない", () => {
  const excluded = { providers: [], models: [{ provider: "anthropic" as const, model: "fable" }] };
  expect(
    selectExecutionSetting(input({ agentTier: "frontier" }), table, excluded),
  ).toBeNull();
  expect(
    selectExecutionSetting(input({ agentTier: "standard" }), table, excluded)?.model,
  ).toBe("claude-opus-5-5");
});

/** Fable の窓が throttled の除外集合(Throttle の model 固有の窓の綴り)。 */
const fableWindow = { providers: [], models: [{ provider: "anthropic" as const, model: "fable" }] };

/** advisor つきの entry が、行1つの表で Fable の窓を除外されて選んだ advisor と出所。候補が残らなければ null。 */
function advisorUnderFableWindow(model: string, advisorCeiling: AdvisorCeiling) {
  const setting = selectExecutionSetting(
    input({ entries: [{ provider: "anthropic", advisor: true }], agentTier: "standard", advisorCeiling }),
    [cheapStandardRow(model)],
    fableWindow,
  );
  return setting && { advisor: setting.advisor, source: setting.source.advisor };
}

it("Fable の窓が除外のとき、上限 fable では advisor が fable の候補が外れ、fable_then_opus では advisor を opus(上限 opus と同じ導出)に下げた候補が出所「窓で下げた」で選ばれる(ADR 0208 決定5)", () => {
  for (const model of ["claude-haiku-4-5", "claude-sonnet-5-5", "claude-opus-5-5"]) {
    expect(advisorUnderFableWindow(model, "fable")).toBeNull();
  }
  expect(advisorUnderFableWindow("claude-haiku-4-5", "fable_then_opus")).toEqual({ advisor: "opus", source: "window_downgraded" });
  expect(advisorUnderFableWindow("claude-sonnet-5-5", "fable_then_opus")).toEqual({ advisor: "opus", source: "window_downgraded" });
  expect(advisorUnderFableWindow("claude-opus-5-5", "fable_then_opus")).toEqual({ advisor: "claude-opus-5-5", source: "window_downgraded" });
  // Fable の行は main の窓で外れたまま —— 下げた候補を持たない
  for (const ceiling of ["fable", "fable_then_opus"] as const) expect(advisorUnderFableWindow("claude-fable-5-2", ceiling)).toBeNull();
  // advisor の無い entry は advisor の窓を見ない
  expect(selectExecutionSetting(input({ agentTier: "standard", advisorCeiling: "fable" }), table, fableWindow)?.model).toBe("claude-opus-5-5");
});

it("Fable の窓が開いているあいだ、fable_then_opus の下げた候補は先頭にも selectable な母集団にも現れない(ADR 0208 決定5)", () => {
  const db = openDb(":memory:");
  applyExecutionSettingsChange(db, { setting: "advisor_ceiling", value: "fable_then_opus" }, "webui", new Date());
  const candidates = executionSettingsFor(db, { provider: [{ name: "anthropic", advisor: true }] }, undefined);
  const open = selectable(candidates, { providers: [], models: [] });
  expect(open.map((setting) => [setting.advisor, setting.source.advisor])).toEqual([["fable", "ceiling"]]);
  expect(selectable(candidates, fableWindow).map((setting) => [setting.advisor, setting.source.advisor])).toEqual([["opus", "window_downgraded"]]);
});

it("全 entry が除外されたら null —— 例外ではない(全除外は正常な skipped の枝であって設定の穴ではない)", () => {
  expect(
    selectExecutionSetting(
      input({
        entries: [
          { provider: "anthropic", advisor: false },
          { provider: "openai", advisor: false },
        ],
      }),
      table,
      { providers: ["anthropic", "openai"], models: [] },
    ),
  ).toBeNull();
});

it("advisor は entry ごとの宣言 —— 同じ agent でも経路が違えば advisor の有無が違う", () => {
  expect(
    select(
      input({
        entries: [
          { provider: "anthropic", advisor: true },
          { provider: "openai", advisor: false },
        ],
        advisorCeiling: "sonnet",
      }),
    ).advisor,
  ).toBe("claude-sonnet-5-5");
  expect(
    selectExecutionSetting(
      input({
        entries: [
          { provider: "anthropic", advisor: true },
          { provider: "openai", advisor: false },
        ],
      }),
      table,
      { providers: ["anthropic"], models: [] },
    ),
  ).toMatchObject({ provider: "openai", advisor: undefined });
});

/* ------------------------------------------------------------------ *
 * 優先順位は要求ティアの候補を並べる鍵(ADR 0114、issue #562)
 * ------------------------------------------------------------------ */

const both = [
  { provider: "anthropic" as const, advisor: false },
  { provider: "openai" as const, advisor: false },
];

it("quality(既定)は Provider 順位で並べる —— standard では順位が先の opus が価格の安い sol に勝ち、出所は rank", () => {
  expect(select(input({ entries: both, taskTier: "standard" }))).toMatchObject({
    provider: "anthropic",
    model: "claude-opus-5-5",
    source: { tier: "task", provider: "rank" },
  });
});

it("cost は価格で並べる —— standard では順位が後の sol(2 / 10)が opus(4 / 20)に勝ち、出所は cost", () => {
  expect(select(input({ entries: both, taskTier: "standard", priority: "cost" }))).toMatchObject({
    provider: "openai",
    model: "gpt-6.2-sol",
    source: { tier: "task", provider: "cost" },
  });
});

/** 同じ (provider, tier) に複数行、かつ Provider をまたいで同額の行がある表。 */
const crowded: ExecutionSettingTable = [
  { provider: "anthropic", tier: "standard", model: "opus", effort: "high", price_in: 5, price_out: 25 },
  { provider: "anthropic", tier: "standard", model: "opus-mini", effort: "high", price_in: 3, price_out: 20 },
  { provider: "anthropic", tier: "frontier", model: "fable", effort: "high", price_in: 10, price_out: 50 },
  { provider: "anthropic", tier: "frontier", model: "fable-lite", effort: "high", price_in: 6, price_out: 30 },
  { provider: "openai", tier: "standard", model: "gpt-6.2-sol", effort: "high", price_in: 4, price_out: 20 },
];

it("同じ Provider × ティアに複数行あれば、quality でも順位が同じ行の間は価格で決まる", () => {
  expect(select(input({ entries: both, taskTier: "standard" }), crowded)).toMatchObject({
    provider: "anthropic",
    model: "opus-mini",
  });
});

it("cost で out 単価が同額なら in 単価、それも同額なら Provider 順位で決まる", () => {
  // opus-mini(3 / 20)と sol(4 / 20)は out が同額 —— in の安い opus-mini が先
  expect(select(input({ entries: both, taskTier: "standard", priority: "cost" }), crowded).model).toBe("opus-mini");
  // 完全に同額なら順位 —— openai を先にすると sol
  const tied = crowded.map((row) => (row.model === "opus-mini" ? { ...row, price_in: 4 } : row));
  expect(
    select(input({ entries: both, taskTier: "standard", priority: "cost", providerRank: ["openai", "anthropic", "moonshot"] }), tied).model,
  ).toBe("gpt-6.2-sol");
});

it("並べ方は入力の priority だけで決まり、review の要求(reviewTier)があっても変わらない(ADR 0111 追記10)", () => {
  expect(select(input({ entries: both, reviewTier: "standard", priority: "cost" }))).toMatchObject({ model: "gpt-6.2-sol", source: { provider: "cost" } });
  expect(select(input({ entries: both, reviewTier: "standard", priority: "quality" }))).toMatchObject({ model: "claude-opus-5-5", source: { provider: "rank" } });
});

/** 段の id は盤面の内部(ADR 0200 決定2)。照合のテストは種の段に id を振って使う。 */
const TIERS = SEED_TIERS.map((tier, index) => ({ id: index + 1, ...tier }));
const tierId = (name: string) => TIERS.find((tier) => tier.name === name)!.id;
const renamed = (from: string, to: string) => TIERS.map((tier) => (tier.name === from ? { ...tier, name: to } : tier));
/** 段 `name` を消し、同じ名前・説明・位置の新しい段(別の id)を置いた一覧。 */
const withNew = (name: string) => TIERS.map((tier) => (tier.name === name ? { ...tier, id: 99 } : tier));
/** 段 `from` を `to` に改名し、空いた `from` の名前で新しい段を足した一覧。 */
const reusing = (from: string, to: string) => [...withNew(from), { ...TIERS.find((tier) => tier.name === from)!, name: to }];
const renameRows = (from: string, to: string) => SEED_EXECUTION_SETTINGS.map((row) => (row.tier === from ? { ...row, tier: to } : row));
/** pin の照合の設定の、agent の既定ティアの無い盤面(盤面既定 economy)。 */
const UNSET_AGENTS: { agentTiers: AgentTierRow[]; defaultTier: string } = { agentTiers: [], defaultTier: "economy" };
const withTiers = (tierList: readonly { id: number; name: string; description: string }[]) => ({ table: SEED_EXECUTION_SETTINGS, learnerPromoted: false, agentTiers: [{ agent: "deckhand", tier: "frontier" }], defaultTier: "economy", tiers: tierList });

/** routing の行の提案(issue #918 / ADR 0150 決定1): pin はその行の全欄。段は id で焼く。 */
const opusRow = { provider: "anthropic", tier: "standard", model: "claude-opus-5-5", effort: "medium", price_in: 4, price_out: 20 } as const;
const rowProposal: RoutingRowProposal = {
  kind: "routing",
  op: "row",
  row: { provider: "anthropic", model: "claude-opus-5-5", effort: "medium" },
  change: { tier: tierId("frontier") },
  evidence: [1],
  pin: { ...opusRow, tier: tierId("standard") },
};

it("pin の照合は鍵 (provider, model, effort) で引いた行の全欄の一致で、崩れた欄の名前を返す —— 行が消えていれば(effort の書き換えも)null", () => {
  expect(routingPinChanges(rowProposal, { table: SEED_EXECUTION_SETTINGS, learnerPromoted: false, ...UNSET_AGENTS, tiers: TIERS })).toEqual([]);
  const edit = (change: object) => SEED_EXECUTION_SETTINGS.map((row) => (row.model === "claude-opus-5-5" ? { ...row, ...change } : row));
  expect(routingPinChanges(rowProposal, { table: edit({ tier: "frontier", price_out: 30 }), learnerPromoted: false, ...UNSET_AGENTS, tiers: TIERS })).toEqual(["tier", "price_out"]);
  expect(routingPinChanges(rowProposal, { table: edit({ effort: "max" }), learnerPromoted: false, ...UNSET_AGENTS, tiers: TIERS })).toBeNull();
  // 別の行の編集は pin に触れない
  const other = SEED_EXECUTION_SETTINGS.map((row) => (row.model === "claude-sonnet-5-5" ? { ...row, tier: "standard" as const } : row));
  expect(routingPinChanges(rowProposal, { table: other, learnerPromoted: false, ...UNSET_AGENTS, tiers: TIERS })).toEqual([]);
  expect(routingPinChanges(rowProposal, { table: SEED_EXECUTION_SETTINGS.filter((row) => row.model !== "claude-opus-5-5"), learnerPromoted: false, ...UNSET_AGENTS, tiers: TIERS })).toBeNull();
});

it("行の pin の段は id で比べる —— 改名では崩れず、改名で空いた名前の新しい段に行が移れば tier が崩れる(issue #1436)", () => {
  expect(routingPinChanges(rowProposal, { table: renameRows("standard", "mid"), learnerPromoted: false, ...UNSET_AGENTS, tiers: renamed("standard", "mid") })).toEqual([]);
  expect(routingPinChanges(rowProposal, { table: SEED_EXECUTION_SETTINGS, learnerPromoted: false, ...UNSET_AGENTS, tiers: reusing("standard", "mid") })).toEqual(["tier"]);
});

it("行の提案は変更の段が一覧から消えると target_tier が崩れる —— 同じ名前の新しい段でも戻らず、改名・無関係な段の挿入 / 削除では崩れない(issue #1458)", () => {
  expect(routingPinChanges(rowProposal, withTiers(TIERS.filter((tier) => tier.name !== "frontier")))).toEqual(["target_tier"]);
  expect(routingPinChanges(rowProposal, withTiers(withNew("frontier")))).toEqual(["target_tier"]);
  expect(routingPinChanges(rowProposal, withTiers(renamed("frontier", "top")))).toEqual([]);
  expect(routingPinChanges(rowProposal, withTiers([...TIERS, { id: 4, name: "mid", description: "x" }]))).toEqual([]);
  expect(routingPinChanges(rowProposal, withTiers(TIERS.filter((tier) => tier.name !== "economy")))).toEqual([]);
});

it("昇格 / 降格の提案の pin はフラグの現在値 —— フラグが変われば learner_promoted が崩れ、表の編集では崩れない", () => {
  const settings = (learnerPromoted: boolean, t: ExecutionSettingTable = SEED_EXECUTION_SETTINGS) => ({ table: t, learnerPromoted, ...UNSET_AGENTS, tiers: TIERS });
  const promote: RoutingProposal = { kind: "routing", op: "promote", evidence: [1], pin: { promoted: false } };
  const demote: RoutingProposal = { kind: "routing", op: "demote", evidence: [1], pin: { promoted: true } };
  expect(routingPinChanges(promote, settings(false, []))).toEqual([]);
  expect(routingPinChanges(promote, settings(true))).toEqual(["learner_promoted"]);
  expect(routingPinChanges(demote, settings(true))).toEqual([]);
  expect(routingPinChanges(demote, settings(false))).toEqual(["learner_promoted"]);
});

it("適用する行は pin の行に提案の変更、その上に修正値を重ねたもの(段は名前へ引いた提案で合成する)", () => {
  const named: RoutingRowProposal<string> = { ...rowProposal, change: { tier: "frontier" }, pin: opusRow };
  expect(composeRoutingRow(named)).toEqual({ ...opusRow, tier: "frontier" });
  expect(composeRoutingRow(named, { effort: "max" })).toEqual({ ...opusRow, tier: "frontier", effort: "max" });
  expect(composeRoutingRow(named, { tier: "economy" })).toEqual({ ...opusRow, tier: "economy" });
});

it("行の変更・修正値の形は tier / effort の少なくとも1つだけで、それ以外は DomainError", () => {
  expect(parseRoutingRowChange(tiers, { tier: "economy", effort: "low" })).toEqual({ tier: "economy", effort: "low" });
  for (const bad of [{}, { tier: "ultra" }, { effort: "" }, { tier: "economy", price_in: 1 }, "frontier", null]) {
    expect(() => parseRoutingRowChange(tiers, bad)).toThrow(DomainError);
  }
});

/** 段の説明の書き換えの提案(ADR 0200 決定7): pin は説明のいまの文面。 */
it("段の説明の提案の pin は id で引いた生きている段の説明 —— 文面が変われば description、段が無ければ null、改名・別の段・位置・表の編集では崩れない", () => {
  const proposal: TierDescriptionProposal = { kind: "routing", op: "tier_description", tier: tierId("standard"), description: "new", evidence: [7], pin: { description: SEED_TIERS[1]!.description } };
  const settings = (tierList: readonly { id: number; name: string; description: string }[], t: ExecutionSettingTable = SEED_EXECUTION_SETTINGS) => ({ table: t, learnerPromoted: false, ...UNSET_AGENTS, tiers: tierList });
  const edit = (name: string, change: object) => TIERS.map((tier) => (tier.name === name ? { ...tier, ...change } : tier));
  expect(routingPinChanges(proposal, settings(TIERS))).toEqual([]);
  expect(routingPinChanges(proposal, settings(edit("standard", { description: "edited" })))).toEqual(["description"]);
  expect(routingPinChanges(proposal, settings(TIERS.filter((tier) => tier.name !== "standard")))).toBeNull();
  expect(routingPinChanges(proposal, settings(edit("economy", { description: "edited" })))).toEqual([]);
  expect(routingPinChanges(proposal, settings([...TIERS].reverse()))).toEqual([]);
  expect(routingPinChanges(proposal, settings(TIERS, SEED_EXECUTION_SETTINGS.filter((row) => row.tier !== "standard")))).toEqual([]);
  // 改名は同じ段。消した段の名前を使い直した新しい段(同じ説明)は別の段(issue #1436)
  expect(routingPinChanges(proposal, settings(renamed("standard", "mid")))).toEqual([]);
  expect(routingPinChanges(proposal, settings(withNew("standard")))).toBeNull();
});

/** agent の段の提案(issue #920 / ADR 0410 決定4): pin は agent が実際に走る段・下げ先がその1段下にいること(issue #1438)と根拠の episode が走った行。 */
const fableRow = { provider: "anthropic", model: "claude-fable-5-2", tier: "frontier", effort: "medium" } as const;
const tierProposal: AgentTierProposal = {
  kind: "routing",
  op: "agent_tier",
  agent: "deckhand",
  to: tierId("standard"),
  pin: { tier: tierId("frontier"), rows: [{ ...fableRow, tier: tierId("frontier") }] },
  evidence: [7],
};

it("下げ先の検査は、対象ティアに agent の entry のいずれかの行があるか", () => {
  const db = openDb(":memory:");
  expect(() => assertTierRunnableFor(db, "kimi", ["moonshot"], "economy")).not.toThrow();
  // moonshot に standard の行は無い —— entry が1つでも行があれば通る
  expect(() => assertTierRunnableFor(db, "kimi", ["moonshot"], "standard")).toThrow(/no row at standard/);
  expect(() => assertTierRunnableFor(db, "kimi", ["moonshot", "openai"], "standard")).not.toThrow();
  expect(() => assertTierRunnableFor(db, "kimi", [], "economy")).toThrow(/no row at economy/);
});

it("agent の段の提案の pin: agent が実際に走る段が変われば agent_tier —— 既定ティアの変更でも、既定ティアの無い agent の盤面既定の変更でも。根拠の行は (provider, model) の段 / effort で照合する", () => {
  const running = (agentTiers: AgentTierRow[], defaultTier = "economy", t: ExecutionSettingTable = SEED_EXECUTION_SETTINGS) =>
    routingPinChanges(tierProposal, { table: t, learnerPromoted: false, agentTiers, defaultTier, tiers: TIERS });
  const onFrontier = [{ agent: "deckhand", tier: "frontier" }];
  expect(running(onFrontier)).toEqual([]);
  expect(running([{ agent: "deckhand", tier: "standard" }])).toEqual(["agent_tier"]);
  expect(running([{ agent: "kimi", tier: "frontier" }])).toEqual(["agent_tier"]);
  // 既定ティアの無い agent は盤面既定で走る
  expect(running([], "frontier")).toEqual([]);
  expect(running(onFrontier, "standard")).toEqual([]);
  // 根拠の行の effort が変わる・行が消える → rows が崩れる。価格や別の行の編集では崩れない
  const edit = (model: string, change: object) => SEED_EXECUTION_SETTINGS.map((row) => (row.model === model ? { ...row, ...change } : row));
  expect(running(onFrontier, "economy", edit("claude-fable-5-2", { effort: "max" }))).toEqual(["rows"]);
  expect(running(onFrontier, "economy", SEED_EXECUTION_SETTINGS.filter((row) => row.model !== "claude-fable-5-2"))).toEqual(["rows"]);
  expect(running(onFrontier, "economy", edit("claude-fable-5-2", { price_out: 60 }))).toEqual([]);
  expect(running(onFrontier, "economy", edit("claude-opus-5-5", { effort: "max" }))).toEqual([]);
});

it("agent の段の提案の pin の段は id で比べる —— 改名では崩れず、空いた名前の新しい段は別の段(issue #1436)", () => {
  const agentOn = (tier: string) => ({ agentTiers: [{ agent: "deckhand", tier }], defaultTier: "economy" });
  expect(routingPinChanges(tierProposal, { table: renameRows("frontier", "top"), learnerPromoted: false, ...agentOn("top"), tiers: renamed("frontier", "top") })).toEqual([]);
  // agent の行が空いた名前の新しい段を指していれば、名前が同じでも走る段は別
  expect(routingPinChanges(tierProposal, { table: SEED_EXECUTION_SETTINGS, learnerPromoted: false, ...agentOn("frontier"), tiers: reusing("frontier", "top") })).toEqual(["agent_tier", "rows", "tier_order"]);
});

it("agent の段の提案は to が pin の段のいまの1段下にいる間だけ生きている —— 間への挿入・to を上へ並べ替え・どちらかの段の削除で tier_order が崩れる(issue #1438)", () => {
  const [economy, standard, frontier] = TIERS;
  const mid = { id: 4, name: "mid", description: "x" };
  expect(routingPinChanges(tierProposal, withTiers([economy!, standard!, mid, frontier!]))).toEqual(["tier_order"]);
  expect(routingPinChanges(tierProposal, withTiers([economy!, frontier!, standard!]))).toEqual(["tier_order"]);
  // 外側への挿入・隣接を保つ並べ替えでは崩れない
  expect(routingPinChanges(tierProposal, withTiers([mid, economy!, standard!, frontier!]))).toEqual([]);
  expect(routingPinChanges(tierProposal, withTiers([...TIERS, mid]))).toEqual([]);
  expect(routingPinChanges(tierProposal, withTiers([standard!, frontier!, economy!]))).toEqual([]);
  // pin の段・to の段の削除
  expect(routingPinChanges(tierProposal, withTiers([economy!, standard!]))).toContain("tier_order");
  expect(routingPinChanges(tierProposal, withTiers([economy!, frontier!]))).toContain("tier_order");
  expect(routingPinChanges(tierProposal, withTiers([frontier!, economy!]))).toContain("tier_order");
});

it("agent の段の提案の修正値は to だけで、pin の段より下の任意の段 —— 同位・上位・それ以外の欄は DomainError", () => {
  const named: AgentTierProposal<string> = { ...tierProposal, to: "standard", pin: { tier: "frontier", rows: [fableRow] } };
  expect(parseAgentTierAmendment(tiers, named, { to: "economy" })).toBe("economy");
  expect(parseAgentTierAmendment(tiers, named, { to: "standard" })).toBe("standard");
  for (const bad of [{ to: "frontier" }, { to: "ultra" }, { to: "economy", effort: "low" }, {}, "economy"]) {
    expect(() => parseAgentTierAmendment(tiers, named, bad)).toThrow(DomainError);
  }
});

/** 段を足して行を移す提案(issue #1424 / ADR 0200 決定8): pin は移す行の全欄と、提案時点の位置の隣の段(id と説明)。 */
const [economy, standard, frontier] = TIERS;
const sonnetRow = SEED_EXECUTION_SETTINGS.find((row) => row.model === "claude-sonnet-5-5")!;
const neighbour = (tier: { id: number; description: string } | undefined) => (tier ? { id: tier.id, description: tier.description } : null);
const addTier = (position: number): RoutingProposal => ({
  kind: "routing",
  op: "add_tier",
  tier: { name: "routine", description: "Work one step above routine wiring.", position },
  row: { provider: sonnetRow.provider, model: sonnetRow.model, effort: sonnetRow.effort },
  evidence: [7],
  pin: { row: { ...sonnetRow, tier: tierId(sonnetRow.tier) }, below: neighbour(TIERS[position - 1]), above: neighbour(TIERS[position]) },
});
const tierSettings = (tierList: readonly { id: number; name: string; description: string }[], t: ExecutionSettingTable = SEED_EXECUTION_SETTINGS) => ({
  table: t,
  learnerPromoted: false,
  ...UNSET_AGENTS,
  tiers: tierList,
});

it("段を足す提案の pin: 移す行は全欄、隣の段は提案時点の添字にいまいる段の id と説明で照合する", () => {
  expect(routingPinChanges(addTier(1), tierSettings(TIERS))).toEqual([]);
  // 移す行の編集・削除
  const edit = (change: object) => SEED_EXECUTION_SETTINGS.map((row) => (row.model === sonnetRow.model ? { ...row, ...change } : row));
  expect(routingPinChanges(addTier(1), tierSettings(TIERS, edit({ price_in: 9 })))).toEqual(["price_in"]);
  expect(routingPinChanges(addTier(1), tierSettings(TIERS, edit({ effort: "max" })))).toBeNull();
  // 隣の段の説明の編集は崩す。改名は同じ段なので崩さない(issue #1436)
  expect(routingPinChanges(addTier(1), tierSettings([{ ...economy!, description: "changed" }, standard!, frontier!]))).toEqual(["neighbours"]);
  expect(routingPinChanges(addTier(1), tierSettings([economy!, { ...standard!, name: "middle" }, frontier!]))).toEqual([]);
  // 隣の段を消して同じ名前・同じ説明の新しい段を置いても、別の段なので崩れる
  expect(routingPinChanges(addTier(1), tierSettings(withNew("standard")))).toEqual(["neighbours"]);
  // 下に段が挿入されて添字がずれる
  expect(routingPinChanges(addTier(1), tierSettings([{ id: 4, name: "lowest", description: "x" }, ...TIERS]))).toEqual(["neighbours"]);
  // 隣でない段の説明の編集は崩さない
  expect(routingPinChanges(addTier(1), tierSettings([economy!, standard!, { ...frontier!, description: "changed" }]))).toEqual([]);
});

it("段を足す提案の pin の端: 先頭なら下、末尾なら上の隣は null で、端の外に段が来ても崩れる", () => {
  expect(routingPinChanges(addTier(0), tierSettings(TIERS))).toEqual([]);
  expect(routingPinChanges(addTier(3), tierSettings(TIERS))).toEqual([]);
  expect(routingPinChanges(addTier(3), tierSettings([...TIERS, { id: 4, name: "top", description: "x" }]))).toEqual(["neighbours"]);
  expect(routingPinChanges(addTier(3), tierSettings(TIERS.slice(0, 2)))).toEqual(["neighbours"]);
  expect(routingPinChanges(addTier(0), tierSettings([{ id: 4, name: "lowest", description: "x" }, ...TIERS]))).toEqual(["neighbours"]);
});

it("段を足す提案の修正値は名前・説明・位置の少なくとも1つだけで、それ以外は DomainError", () => {
  expect(parseAddTierAmendment({ name: "routine", position: 0 })).toEqual({ name: "routine", position: 0 });
  for (const bad of [{}, { name: "x", tier: "economy" }, { position: -1 }, { position: 1.5 }, "routine", null]) {
    expect(() => parseAddTierAmendment(bad)).toThrow(DomainError);
  }
});

/** Interview の提案(#921 / ADR 0199 決定5): pin は根拠の行の全欄、対象は3欄 + 測る段で表の行と照合する。 */
const OPUS_MAX = { provider: "anthropic", model: "claude-opus-5-5", effort: "max" } as const;
const SONNET_MAX = { provider: "anthropic", model: "claude-sonnet-5-5", effort: "max" } as const;
const interviewProposal: InterviewProposal = {
  kind: "routing",
  op: "interview",
  hypothesis: "opus at a higher effort writes the migrations",
  evidence: [7],
  tier: tierId("standard"),
  targets: [OPUS_MAX, SONNET_MAX],
  workspace: "reef",
  pin: { rows: [{ ...opusRow, tier: tierId("standard") }] },
};

it("Interview の提案の pin: 根拠の行が崩れれば rows、対象と一致する行が測る段に足されれば target_row、測る段が消えれば null —— 別の段の一致する行と段の改名では崩れない", () => {
  const settings = (t: ExecutionSettingTable, tierList = TIERS) => ({ table: t, learnerPromoted: false, ...UNSET_AGENTS, tiers: tierList });
  const sonnetMaxAt = (tier: Tier) => [...SEED_EXECUTION_SETTINGS, { ...SONNET_MAX, tier, price_in: 2, price_out: 10 }];
  const repriced = SEED_EXECUTION_SETTINGS.map((row) => (row.model === "claude-opus-5-5" ? { ...row, price_in: 6 } : row));
  expect(routingPinChanges(interviewProposal, settings(SEED_EXECUTION_SETTINGS))).toEqual([]);
  expect(routingPinChanges(interviewProposal, settings(repriced))).toEqual(["rows"]);
  expect(routingPinChanges(interviewProposal, settings(SEED_EXECUTION_SETTINGS.filter((row) => row.model !== "claude-opus-5-5")))).toEqual(["rows"]);
  expect(routingPinChanges(interviewProposal, settings(sonnetMaxAt("standard")))).toEqual(["target_row"]);
  expect(routingPinChanges(interviewProposal, settings(sonnetMaxAt("frontier")))).toEqual([]);
  expect(routingPinChanges(interviewProposal, settings(repriced.concat(sonnetMaxAt("standard").slice(-1))))).toEqual(["rows", "target_row"]);
  expect(routingPinChanges(interviewProposal, settings(SEED_EXECUTION_SETTINGS, TIERS.filter((tier) => tier.name !== "standard")))).toBeNull();
  expect(routingPinChanges(interviewProposal, settings(renameRows("standard", "mid"), renamed("standard", "mid")))).toEqual([]);
});

it("Interview の提案の修正値は仮説・測る仕事・対象・実環境の少なくとも1つで、対象は提案の一覧を同じ順で effort だけ動かしたもの —— それ以外は DomainError", () => {
  const named: InterviewProposal<Tier> = { ...interviewProposal, tier: "standard", pin: { rows: [opusRow] } };
  const lowered = [{ ...OPUS_MAX, effort: "medium" }, SONNET_MAX];
  expect(parseInterviewAmendment(named, { targets: lowered, workspace: "lagoon" })).toEqual({ targets: lowered, workspace: "lagoon" });
  for (const bad of [
    {},
    { targets: [SONNET_MAX, OPUS_MAX] },
    { targets: [OPUS_MAX] },
    { targets: [{ ...OPUS_MAX, model: "claude-fable-5-2" }, SONNET_MAX] },
    { hypothesis: "" },
    { tier: "frontier" },
    null,
  ]) {
    expect(() => parseInterviewAmendment(named, bad)).toThrow(DomainError);
  }
});

it("存在しない行の削除は何も変えないので、操作イベントを残さず null を返す", () => {
  const db = openDb(":memory:");
  expect(applyExecutionSettingsChange(db, { setting: "delete_row", provider: "openai", model: "no-such-model", effort: "high" }, "webui", new Date())).toBeNull();
});

const settingsChangedCount = (db: Db) => listEventsOfKinds(db, ["execution_settings_changed"]).length;
type Settings = ReturnType<typeof readExecutionSettings>;

it.each<[string, (db: Db) => void, (settings: Settings) => ExecutionSettingsChange]>([
  ["未昇格の学習器の降格", () => {}, () => ({ setting: "learner_promoted", value: false })],
  ["昇格済みの学習器の昇格", (db) => db.prepare("UPDATE execution_defaults SET learner_promoted = 1").run(), () => ({ setting: "learner_promoted", value: true })],
  ["今と同じ advisor の上限", () => {}, (s) => ({ setting: "advisor_ceiling", value: s.advisorCeiling })],
  ["書いた値と同じ優先順位", (db) => applyExecutionSettingsChange(db, { setting: "priority", value: "cost" }, "webui", new Date()), () => ({ setting: "priority", value: "cost" })],
  ["種の盤面(列が NULL)へのコードの既定の優先順位", () => {}, () => ({ setting: "priority", value: BOARD_DEFAULT_PRIORITY })],
  ["種の盤面へのコードの既定の review の優先順位", () => {}, () => ({ setting: "review_priority", value: BOARD_DEFAULT_PRIORITY })],
  ["種の盤面へのコードの既定の Provider 順位", () => {}, () => ({ setting: "provider_rank", value: [...PROVIDER_VALUES] })],
  ["今と同じ盤面既定の段", () => {}, (s) => ({ setting: "default_tier", value: s.defaultTier })],
  ["今と同じ判断の段", () => {}, (s) => ({ setting: "judgement_tier", value: s.judgementTier })],
  ["6欄とも既存行と同じ行の編集", () => {}, (s) => ({ setting: "row", key: s.table[1]!, row: { ...s.table[1]! } })],
  ["今と同じ説明と位置の段の編集", () => {}, (s) => ({ setting: "edit_tier", name: s.tiers[1]!.name, description: s.tiers[1]!.description, position: 1 })],
  ["今と同じ説明だけの段の編集", () => {}, (s) => ({ setting: "edit_tier", name: s.tiers[1]!.name, description: s.tiers[1]!.description })],
  ["今と同じ位置だけの段の編集", () => {}, (s) => ({ setting: "edit_tier", name: s.tiers[2]!.name, position: 2 })],
])("値の変わらない変更(%s)は何も書かず、操作イベントを残さず null を返す", (_, setup, build) => {
  const db = openDb(":memory:");
  setup(db);
  const change = build(readExecutionSettings(db));
  const before = { settings: readExecutionSettings(db), events: settingsChangedCount(db) };

  expect(applyExecutionSettingsChange(db, change, "webui", new Date())).toBeNull();
  expect({ settings: readExecutionSettings(db), events: settingsChangedCount(db) }).toEqual(before);
});

it.each<[string, (settings: Settings) => ExecutionSettingsChange, (settings: Settings) => unknown]>([
  ["優先順位", () => ({ setting: "priority", value: "cost" }), (s) => s.priority],
  ["盤面既定の段", (s) => ({ setting: "default_tier", value: s.tiers.find((tier) => tier.name !== s.defaultTier)!.name }), (s) => s.defaultTier],
  ["判断の段", (s) => ({ setting: "judgement_tier", value: s.tiers.find((tier) => tier.name !== s.judgementTier)!.name }), (s) => s.judgementTier],
  // 6欄のうち最後の1欄だけ違う行 —— 比べる欄の取りこぼしを見る
  ["price_out だけ違う行の編集", (s) => ({ setting: "row", key: s.table[1]!, row: { ...s.table[1]!, price_out: s.table[1]!.price_out + 1 } }), (s) => s.table[1]!.price_out],
  ["説明だけ違う段の編集", (s) => ({ setting: "edit_tier", name: s.tiers[1]!.name, description: `${s.tiers[1]!.description} (edited)` }), (s) => s.tiers[1]!.description],
])("値の変わる変更(%s)は従来どおり操作イベントを書き、その event id を返す", (_, build, read) => {
  const db = openDb(":memory:");
  const before = { value: read(readExecutionSettings(db)), events: settingsChangedCount(db) };

  const id = applyExecutionSettingsChange(db, build(readExecutionSettings(db)), "webui", new Date());

  expect(settingsChangedCount(db)).toBe(before.events + 1);
  expect(id).toBe(listEventsOfKinds(db, ["execution_settings_changed"]).at(-1)!.id);
  expect(read(readExecutionSettings(db))).not.toEqual(before.value);
});

// ── 行の拒否(ADR 0184 決定2): 表の行の Quarantine が開いている行は候補にならない。advisor は行でないので Quarantine を見ない(ADR 0200 決定6) ──

/** 盤面の表(種)に行を足し、指定した (provider, model) の行の Quarantine を開く。 */
function boardWithRefusedRows(extraRows: ExecutionSettingTable, refused: Array<[Provider, string]>) {
  const db = openDb(":memory:");
  const now = new Date();
  for (const row of extraRows) applyExecutionSettingsChange(db, { setting: "row", row }, "webui", now);
  applyExecutionSettingsChange(db, { setting: "advisor_ceiling", value: "fable" }, "webui", now);
  for (const [provider, model] of refused) registerQuarantine(db, "tableRow", tableRowValue(provider, model), "refused", now);
  return db;
}
const anthropicAgent = (advisor: boolean) => ({ provider: [{ name: "anthropic", advisor }] });
const workAt = (tier: Tier | null) => ({ type: "work" as const, tier, priority: null, review_tier: null, interview_target_id: null, id: "selector-input" });

it("行の Quarantine の照合は完全一致 —— claude-opus-5 の Quarantine は claude-opus-5-5 の行を外さない", () => {
  const db = boardWithRefusedRows(
    [{ provider: "anthropic", tier: "standard", model: "claude-opus-5", effort: "high", price_in: 4, price_out: 20 }],
    [["anthropic", "claude-opus-5"]],
  );
  expect(executionSettingsFor(db, anthropicAgent(false), workAt("standard")).map((s) => s.model)).toEqual(["claude-opus-5-5"]);
});

it("Fable の行が Quarantine 中でも、ほかの行の advisor は `fable` のまま", () => {
  const db = boardWithRefusedRows([], [["anthropic", "claude-fable-5-2"]]);
  expect(executionSettingsFor(db, anthropicAgent(true), workAt("standard"))).toMatchObject([{ model: "claude-opus-5-5", advisor: "fable" }]);
});

const sonnet5 = { provider: "anthropic", tier: "economy", model: "claude-sonnet-5", effort: "high", price_in: 3, price_out: 15 } as const;

it("表の行で走る Board call(振り返り・下書き)は走れる行の最安で撃つ —— 最安の行が Quarantine 中なら同じティアの次の行", () => {
  const db = boardWithRefusedRows([sonnet5], [["anthropic", "claude-sonnet-5-5"]]);
  expect(boardCallRow(db, "economy")).toMatchObject({ model: "claude-sonnet-5" });
});

it("そのティアの anthropic の行がすべて Quarantine 中なら、Board call の行は Quarantine を名指して投げ、行が無いときと区別する", () => {
  const db = boardWithRefusedRows([sonnet5], [["anthropic", "claude-sonnet-5-5"], ["anthropic", "claude-sonnet-5"]]);
  // 行が無いときの文面(quarantine を含まない)は tests/claude-draft-client.test.ts が釘付けている
  expect(() => boardCallRow(db, "economy")).toThrow(/under a row quarantine/);
});

/** Anthropic の窓を閉じる観測を1件置く。`model` を省くと Provider 全体の窓(model 固有の窓は部分一致で当たる)。 */
function closeAnthropicWindow(db: Db, model?: string) {
  const now = new Date();
  const until = new Date(now.getTime() + 60 * 60 * 1000);
  reportProviderUsage(db, {
    provider: "anthropic",
    status: "observed",
    plan: null,
    cliVersion: null,
    observedAt: now,
    windows: [{ window: model ?? "five_hour", model: model ?? null, usedPercent: 100, durationMs: 60 * 60 * 1000, resetsAt: until, throttled: true, resumesAt: until }],
  });
}

it("Board call の行は、最安の行の model 固有の窓だけが閉じていれば同じティアの次に安い行(#1445)", () => {
  const db = boardWithRefusedRows([sonnet5], []);
  closeAnthropicWindow(db, "sonnet-5-5");
  expect(boardCallRow(db, "economy")).toMatchObject({ model: "claude-sonnet-5" });
});

it("そのティアの走れる行すべてで窓が閉じていれば、Board call の行は窓を名指して投げる(model 固有の窓・Provider 全体の窓)", () => {
  const byModel = boardWithRefusedRows([sonnet5], []);
  closeAnthropicWindow(byModel, "sonnet-5");
  expect(() => boardCallRow(byModel, "economy")).toThrow("the Anthropic window is closed");

  const providerWide = boardWithRefusedRows([sonnet5], []);
  closeAnthropicWindow(providerWide);
  expect(() => boardCallRow(providerWide, "economy")).toThrow("the Anthropic window is closed");
});

it("最安の行が Quarantine 中で残りの行すべてで窓が閉じていれば、理由は Quarantine でなく窓", () => {
  const db = boardWithRefusedRows([sonnet5], [["anthropic", "claude-sonnet-5-5"]]);
  closeAnthropicWindow(db, "claude-sonnet-5");
  expect(() => boardCallRow(db, "economy")).toThrow("the Anthropic window is closed");
});

it("行がすべて Quarantine 中なら、窓が閉じていても理由は Quarantine のまま", () => {
  const db = boardWithRefusedRows([sonnet5], [["anthropic", "claude-sonnet-5-5"], ["anthropic", "claude-sonnet-5"]]);
  closeAnthropicWindow(db);
  expect(() => boardCallRow(db, "economy")).toThrow(/under a row quarantine/);
});

// ── 1つの段に同じ model は1行まで(ADR 0200 決定5 / issue #1419): 行の鍵は (provider, model, effort) ──

const opusMax = { provider: "anthropic", tier: "frontier", model: "claude-opus-5-5", effort: "max", price_in: 5, price_out: 25 } as const;
const opusKey = (effort: string) => ({ provider: "anthropic", model: "claude-opus-5-5", effort }) as const;
/** 種の表に opus の max 行を frontier へ足した盤面。 */
function boardWithOpusMax() {
  const db = openDb(":memory:");
  applyExecutionSettingsChange(db, { setting: "row", row: opusMax }, "webui", new Date());
  return db;
}
const opusRows = (db: ReturnType<typeof openDb>) => readExecutionSettings(db).table.filter((row) => row.model === "claude-opus-5-5");

it("同じ model を effort 違いで別の段に2行置け、それぞれの段の要求でその行が選ばれる", () => {
  const db = boardWithOpusMax();
  expect(executionSettingsFor(db, anthropicAgent(false), workAt("standard"))[0]).toMatchObject({ model: "claude-opus-5-5", effort: "medium" });
  expect(executionSettingsFor(db, anthropicAgent(false), workAt("frontier"))[0]).toMatchObject({ model: "claude-opus-5-5", effort: "max" });
});

it("行を書く扉は、同じ段に同じ model の2行目と、同じ (model, effort) の2行目の追加を拒み、表は変わらない", () => {
  const db = openDb(":memory:");
  const add = (row: ExecutionSettingTable[number]) => applyExecutionSettingsChange(db, { setting: "row", row }, "webui", new Date());
  expect(() => add({ ...opusRow, effort: "max" })).toThrow(/one row per model/);
  expect(() => add({ ...opusRow, tier: "frontier" })).toThrow(/belongs to one tier/);
  expect(opusRows(db)).toEqual([opusRow]);
});

it("行を書く扉は、どの provider の行でも語彙の外の effort を拒んで表を変えず、5値は通す(ADR 0216 決定3)", () => {
  const seedOf = (provider: Provider) => SEED_EXECUTION_SETTINGS.find((row) => row.provider === provider)!;
  const writeEffort = (db: Db, provider: Provider, effort: string) => {
    const row = seedOf(provider);
    applyExecutionSettingsChange(db, { setting: "row", key: { provider, model: row.model, effort: row.effort }, row: { ...row, effort } }, "webui", new Date());
  };
  for (const provider of ["anthropic", "moonshot", "openai"] as const) {
    const db = openDb(":memory:");
    for (const effort of ["ultra", "minimal", "bogus"]) {
      expect(() => writeEffort(db, provider, effort)).toThrow(DomainError);
    }
    expect(readExecutionSettings(db).table).toEqual(readExecutionSettings(openDb(":memory:")).table);
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      const fresh = openDb(":memory:");
      writeEffort(fresh, provider, effort);
      expect(readExecutionSettings(fresh).table).toContainEqual({ ...seedOf(provider), effort });
    }
  }
});

it("鍵つきの編集は名指した行が無ければ、また effort / tier の書き換えが別の行と衝突すれば拒まれ、表は変わらない", () => {
  const db = boardWithOpusMax();
  const edit = (key: ReturnType<typeof opusKey>, row: ExecutionSettingTable[number]) =>
    applyExecutionSettingsChange(db, { setting: "row", key, row }, "webui", new Date());
  expect(() => edit(opusKey("medium"), { ...opusRow, effort: "max" })).toThrow(DomainError);
  expect(() => edit(opusKey("medium"), { ...opusRow, tier: "frontier" })).toThrow(DomainError);
  expect(() => edit(opusKey("low"), opusRow)).toThrow(/no row/);
  expect(opusRows(db)).toEqual([opusMax, opusRow]);
});

it("鍵つきの編集は、同じ model の2行のうち名指した行だけを変える —— effort を書き換えても別の行と衝突しなければ通る", () => {
  const db = boardWithOpusMax();
  applyExecutionSettingsChange(db, { setting: "row", key: opusKey("medium"), row: { ...opusRow, effort: "low", price_out: 30 } }, "webui", new Date());
  expect(opusRows(db)).toEqual([{ ...opusRow, effort: "low", price_out: 30 }, opusMax]);
  applyExecutionSettingsChange(db, { setting: "delete_row", ...opusKey("max") }, "webui", new Date());
  expect(opusRows(db)).toEqual([{ ...opusRow, effort: "low", price_out: 30 }]);
});

/** routing meta-review の task の id —— export の読み口で引く(ADR 0107 決定2)。 */
const routingReviewId = (db: Db) => listBoard(db).find((task) => metaReviewSubjectOf(db, task.id) === "routing")!.id;
const routingReviewOf = (db: Db, now: Date) => {
  registerMetaReview(db, "routing", now);
  return routingReviewId(db);
};

/** routing meta-review を1つ登録し、その子に opus の `effort` の行の提案を立てる。 */
function proposeOnOpus(db: ReturnType<typeof openDb>, effort: string, change: object) {
  const now = new Date();
  registerMetaReview(db, "routing", now);
  const review = routingReviewId(db);
  const evidence = [rowSession(db, opusKey(effort), now)];
  const { question_id } = proposeRoutingChange(db, review, { op: "row", row: opusKey(effort), change, evidence, rationale: "r" }, "auditor", now, declared);
  const answer = (amendment?: object) =>
    submitAnswer({ db, pollNow() {}, landing: unusedLanding }, getTask(db, question_id)!, ["approve"], undefined, () => now, "webui", false, amendment);
  return { question_id, answer };
}

it("行の提案は3欄で名指した行を pin し、その承認は同じ model の2行のうち名指した行だけを変える", async () => {
  const db = boardWithOpusMax();
  const { answer } = proposeOnOpus(db, "max", { effort: "xhigh" });
  await answer();
  expect(opusRows(db)).toEqual([opusRow, { ...opusMax, effort: "xhigh" }]);
});

it("提案は合成した行が別の行と衝突すれば立たず、承認は修正値が衝突すれば回答ごと巻き戻って question は open のまま", async () => {
  const db = boardWithOpusMax();
  expect(() => proposeOnOpus(db, "max", { tier: "standard" })).toThrow(DomainError);
  const { question_id, answer } = proposeOnOpus(db, "max", { effort: "low" });
  await expect(answer({ effort: "medium" })).rejects.toThrow(DomainError);
  expect(getTask(db, question_id)).toMatchObject({ status: "todo" });
  expect(opusRows(db)).toEqual([opusMax, opusRow]);
});

it("語彙の外の effort への行の提案は作る時点で拒まれ、question は立たない(ADR 0216 決定3)", () => {
  const db = boardWithOpusMax();
  expect(() => proposeOnOpus(db, "max", { effort: "ultra" })).toThrow(DomainError);
  const review = routingReviewId(db);
  expect(listChildren(db, review)).toEqual([]);
});

it("行の提案は、名指した欄のどれかが行の現在値と同じなら作る時点で拒まれ、question は立たない —— effort(5値・「無い」)、段、欄の一部だけが同じ場合", () => {
  const db = boardWithOpusMax();
  const review = routingReviewOf(db, new Date());
  const propose = (row: { provider: string; model: string; effort: string | null }, change: object) =>
    proposeRoutingChange(db, review, { op: "row", row, change, evidence: [rowSession(db, row, new Date())], rationale: "r" }, "auditor", new Date(), declared);
  expect(() => propose(opusKey("max"), { effort: "max" })).toThrow(/already has effort max/);
  expect(() => propose(opusKey("medium"), { tier: "standard" })).toThrow(/already in tier standard/);
  expect(() => propose(opusKey("medium"), { tier: "standard", effort: "xhigh" })).toThrow(/already in tier standard/);
  expect(() => propose(opusKey("medium"), { tier: "frontier", effort: "medium" })).toThrow(/already has effort medium/);
  applyExecutionSettingsChange(db, { setting: "row", row: haiku45 }, "webui", new Date());
  expect(() => propose(haiku45Key, { effort: null })).toThrow(/already has effort none/);
  expect(listChildren(db, review)).toEqual([]);
});

it("承認に添える語彙の外の effort の修正値は拒まれ、行は変わらず question は open のまま(ADR 0216 決定3)", async () => {
  const db = boardWithOpusMax();
  const { question_id, answer } = proposeOnOpus(db, "max", { effort: "xhigh" });
  await expect(answer({ effort: "ultra" })).rejects.toThrow(DomainError);
  expect(getTask(db, question_id)).toMatchObject({ status: "todo" });
  expect(opusRows(db)).toEqual([opusMax, opusRow]);
});

const opus45 = { provider: "anthropic", tier: "standard", model: "claude-opus-4-5-20251101", effort: "high", price_in: 5, price_out: 25 } as const;
const opus45Key = { provider: "anthropic", model: opus45.model, effort: "high" } as const;
function boardWithOpus45() {
  const db = openDb(":memory:");
  applyExecutionSettingsChange(db, { setting: "row", row: opus45 }, "webui", new Date());
  return db;
}
const opus45Rows = (db: Db) => readExecutionSettings(db).table.filter((row) => row.model === opus45.model);

it("行を書く扉は、model が high に下げる effort を走る値を名指して拒み、表は変わらない(ADR 0218 決定4)", () => {
  const db = boardWithOpus45();
  expect(() => applyExecutionSettingsChange(db, { setting: "row", key: opus45Key, row: { ...opus45, effort: "max" } }, "webui", new Date())).toThrow(
    /runs as high.*write high/,
  );
  expect(opus45Rows(db)).toEqual([opus45]);
});

it("「観測ありとして始める」(seed)は行の追加だけが受け、編集に付けると DomainError で表は変わらない(ADR 0273 決定7)", () => {
  const db = boardWithOpus45();
  const edit = { setting: "row", key: opus45Key, row: { ...opus45, price_out: 30 }, seed: { comment: "re-measured" } } as const;
  expect(() => applyExecutionSettingsChange(db, edit, "webui", new Date())).toThrow(DomainError);
  expect(() => applyExecutionSettingsChange(db, edit, "webui", new Date())).toThrow(/only when adding a row/);
  expect(opus45Rows(db)).toEqual([opus45]);
});

it("model が high に下げる effort への行の提案は作る時点で拒まれ、question は立たない(ADR 0218 決定4)", () => {
  const db = boardWithOpus45();
  registerMetaReview(db, "routing", new Date());
  const review = routingReviewId(db);
  expect(() => proposeRoutingChange(db, review, { op: "row", row: opus45Key, change: { effort: "max" }, evidence: [rowSession(db, opus45Key, new Date())], rationale: "r" }, "auditor", new Date(), declared)).toThrow(
    /runs as high.*write high/,
  );
  expect(listChildren(db, review)).toEqual([]);
});

it("承認に添える、model が high に下げる effort の修正値は拒まれ、行は変わらず question は open のまま(ADR 0218 決定4)", async () => {
  const db = boardWithOpus45();
  const now = new Date();
  registerMetaReview(db, "routing", now);
  const review = routingReviewId(db);
  const { question_id } = proposeRoutingChange(db, review, { op: "row", row: opus45Key, change: { effort: "medium" }, evidence: [rowSession(db, opus45Key, now)], rationale: "r" }, "auditor", now, declared);
  await expect(
    submitAnswer({ db, pollNow() {}, landing: unusedLanding }, getTask(db, question_id)!, ["approve"], undefined, () => now, "webui", false, { effort: "max" }),
  ).rejects.toThrow(/runs as high.*write high/);
  expect(getTask(db, question_id)).toMatchObject({ status: "todo" });
  expect(opus45Rows(db)).toEqual([opus45]);
});

const haiku45 = { provider: "anthropic", tier: "economy", model: "claude-haiku-4-5-20251001", effort: null, price_in: 1, price_out: 5 } as const;
const haiku45Key = { provider: "anthropic", model: haiku45.model, effort: null } as const;
const sonnetKey = { provider: "anthropic", model: "claude-sonnet-5-5", effort: "medium" } as const;
function boardWithHaiku45() {
  const db = openDb(":memory:");
  applyExecutionSettingsChange(db, { setting: "row", row: haiku45 }, "webui", new Date());
  return db;
}
const haiku45Rows = (db: Db) => readExecutionSettings(db).table.filter((row) => row.model === haiku45.model);

it("行を書く扉は、effort を捨てる id の行を effort「無い」でだけ書き、ほかの id の「無い」を拒む。(provider, model, 無い) の行は1つまでで、「無い」の鍵で編集・削除できる(ADR 0218 決定5 / ADR 0200 決定5)", () => {
  const db = openDb(":memory:");
  const write = (change: ExecutionSettingsChange) => applyExecutionSettingsChange(db, change, "webui", new Date());
  expect(() => write({ setting: "row", row: { ...haiku45, effort: "high" } })).toThrow(/takes no effort.*write no effort/);
  expect(() => write({ setting: "row", row: { ...haiku45, model: "claude-haiku-5-5" } })).toThrow("effort must be one of low / medium / high / xhigh / max");
  write({ setting: "row", row: haiku45 });
  expect(() => write({ setting: "row", row: { ...haiku45, tier: "standard" } })).toThrow(/a \(model, effort\) pair belongs to one tier/);
  write({ setting: "row", key: haiku45Key, row: { ...haiku45, price_in: 2 } });
  expect(haiku45Rows(db)).toEqual([{ ...haiku45, price_in: 2 }]);
  write({ setting: "delete_row", ...haiku45Key });
  expect(haiku45Rows(db)).toEqual([]);
});

it("effort を捨てる id の行への5値の提案と、ほかの id の行への「無い」の提案は作る時点で拒まれ、question は立たない —— 「無い」の行も鍵で名指して提案できる(ADR 0218 決定5)", () => {
  const db = boardWithHaiku45();
  const review = routingReviewOf(db, new Date());
  const propose = (row: { provider: string; model: string; effort: string | null }, change: object) =>
    proposeRoutingChange(db, review, { op: "row", row, change, evidence: [rowSession(db, row, new Date())], rationale: "r" }, "auditor", new Date(), declared);
  expect(() => propose(haiku45Key, { effort: "low" })).toThrow(/takes no effort.*write no effort/);
  expect(() => propose(sonnetKey, { effort: null })).toThrow("effort must be one of low / medium / high / xhigh / max");
  expect(listChildren(db, review)).toEqual([]);
  propose(haiku45Key, { tier: "standard" });
  expect(listChildren(db, review)).toHaveLength(1);
});

it("承認に添える修正値も、effort を捨てる id の行の5値とほかの id の行の「無い」を拒み、行は変わらず question は open のまま(ADR 0218 決定5)", async () => {
  const db = boardWithHaiku45();
  const now = new Date();
  const review = routingReviewOf(db, now);
  const answer = (question_id: string, amendment: object) =>
    submitAnswer({ db, pollNow() {}, landing: unusedLanding }, getTask(db, question_id)!, ["approve"], undefined, () => now, "webui", false, amendment);
  const haiku = proposeRoutingChange(db, review, { op: "row", row: haiku45Key, change: { tier: "standard" }, evidence: [rowSession(db, haiku45Key, now)], rationale: "r" }, "auditor", now, declared);
  await expect(answer(haiku.question_id, { effort: "high" })).rejects.toThrow(/takes no effort.*write no effort/);
  expect(getTask(db, haiku.question_id)).toMatchObject({ status: "todo" });
  expect(haiku45Rows(db)).toEqual([haiku45]);
  const sonnet = proposeRoutingChange(db, review, { op: "row", row: sonnetKey, change: { effort: "high" }, evidence: [rowSession(db, sonnetKey, now)], rationale: "r" }, "auditor", now, declared);
  await expect(answer(sonnet.question_id, { effort: null })).rejects.toThrow("effort must be one of low / medium / high / xhigh / max");
  expect(getTask(db, sonnet.question_id)).toMatchObject({ status: "todo" });
  expect(readExecutionSettings(db).table.filter((row) => row.model === "claude-sonnet-5-5")).toEqual([
    { provider: "anthropic", tier: "economy", model: "claude-sonnet-5-5", effort: "medium", price_in: 2, price_out: 10 },
  ]);
});

// ADR 0288 決定3: registry への commit が返った後に question が閉じていても、commit の事実は回答と切り離して残る
it("行の Quarantine の鍵は (provider, model) で、effort 違いの行も候補から外れる", () => {
  const db = boardWithRefusedRows([opusMax], [["anthropic", "claude-opus-5-5"]]);
  expect(executionSettingsFor(db, anthropicAgent(false), workAt("standard"))).toEqual([]);
  expect(executionSettingsFor(db, anthropicAgent(false), workAt("frontier")).map((s) => s.model)).toEqual(["claude-fable-5-2"]);
});

it("effort の Quarantine の鍵は (provider, model, effort) で、同じ model の別の effort の行は候補に残る(ADR 0218 決定2)", () => {
  const db = boardWithRefusedRows([opusMax], []);
  registerQuarantine(db, "tableRowEffort", tableRowEffortValue("anthropic", "claude-opus-5-5", "max"), "unadvertised", new Date());
  expect(executionSettingsFor(db, anthropicAgent(false), workAt("standard")).map((s) => [s.model, s.effort])).toEqual([["claude-opus-5-5", "medium"]]);
  expect(executionSettingsFor(db, anthropicAgent(false), workAt("frontier")).map((s) => s.model)).toEqual(["claude-fable-5-2"]);
});

// ── 段の編集(ADR 0200 決定2・3 / issue #1421): 挿入・説明と位置の編集・削除・盤面既定の段 ──

const at = new Date();
const change = (db: ReturnType<typeof openDb>, c: ExecutionSettingsChange) => applyExecutionSettingsChange(db, c, "webui", at);
const premium = { name: "premium", description: "Work only the newest frontier model gets right." };

it("段は一覧の任意の位置に挿入でき、読み口と tool の説明が順序どおりに並べる", () => {
  const db = openDb(":memory:");
  change(db, { setting: "insert_tier", ...premium, position: 2 });
  expect(tierNames(db)).toEqual(["economy", "standard", "premium", "frontier"]);
  expect(tierFieldDescriptions(db).tier).toContain(
    "standard — Work where the approach has to be worked out: a multi-file implementation or a larger refactor.\n" +
      "premium — Work only the newest frontier model gets right.\n" +
      "frontier — ",
  );
  change(db, { setting: "insert_tier", name: "trivial", description: "One-line edits.", position: 0 });
  expect(tierNames(db)).toEqual(["trivial", "economy", "standard", "premium", "frontier"]);
});

it("段の説明と位置を名前で名指して直せる", () => {
  const db = openDb(":memory:");
  change(db, { setting: "edit_tier", name: "economy", description: "Mechanical edits." });
  change(db, { setting: "edit_tier", name: "frontier", position: 0 });
  expect(readTiers(db)).toEqual([
    { name: "frontier", description: SEED_TIERS[2]!.description },
    { name: "economy", description: "Mechanical edits." },
    { name: "standard", description: SEED_TIERS[1]!.description },
  ]);
  change(db, { setting: "edit_tier", name: "frontier", position: 2 });
  expect(tierNames(db)).toEqual(["economy", "standard", "frontier"]);
});

it("空・複数行の説明、重複・名前の線の外の名前、一覧の外の位置、無い段の編集は拒まれ、一覧は変わらない", () => {
  const db = openDb(":memory:");
  const before = readTiers(db);
  for (const bad of [
    { ...premium, description: "" },
    { ...premium, description: "line one\nline two" },
    { ...premium, name: "standard" },
    { ...premium, name: "has space" },
    { ...premium, name: "" },
  ]) {
    expect(() => change(db, { setting: "insert_tier", ...bad, position: 0 })).toThrow(DomainError);
  }
  expect(() => change(db, { setting: "insert_tier", ...premium, position: 4 })).toThrow(DomainError);
  expect(() => change(db, { setting: "edit_tier", name: "economy", description: "a\nb" })).toThrow(DomainError);
  expect(() => change(db, { setting: "edit_tier", name: "economy", position: 3 })).toThrow(DomainError);
  expect(() => change(db, { setting: "edit_tier", name: "premium", description: "x" })).toThrow(/unknown tier "premium" — one of economy, standard, frontier/);
  expect(readTiers(db)).toEqual(before);
});

it("行のある段・盤面設定が指す段・未決着の task が要求している段は、理由を添えて削除を拒まれる", () => {
  const db = openDb(":memory:");
  expect(() => change(db, { setting: "delete_tier", name: "standard" })).toThrow(/execution-setting rows: anthropic \/ claude-opus-5-5/);
  expect(() => change(db, { setting: "delete_tier", name: "economy" })).toThrow(/the board's default tier/);
  expect(() => change(db, { setting: "delete_tier", name: "frontier" })).toThrow(/the board's judgement tier/);

  change(db, { setting: "insert_tier", ...premium, position: 3 });
  const work = registerTask(db, { type: "work", title: "w", purpose: "p", completion_criteria: "c", tier: "premium" }, at, ...HUMAN_WEBUI);
  const review = registerTask(db, { type: "review", title: "r", purpose: "p", completion_criteria: "c", review_tier: "premium" }, at, ...HUMAN_WEBUI);
  expect(() => change(db, { setting: "delete_tier", name: "premium" })).toThrow(new RegExp(`unsettled tasks request it: ${work.id}, ${review.id}`));
  expect(tierNames(db)).toContain("premium");
});

// ── agent の既定ティア(ADR 0410 決定1・3・5): 盤面が agent 名で持ち、段は id で残す ──

/** 読めない registry の agent 一覧。 */
const unreadableRegistry = () => {
  throw new Error("registry clone is broken");
};
/** registry の agent 一覧(組み込みの fugu を含む)。 */
const registryAgents = (...names: string[]) => () => [...names.map((name) => ({ name })), { name: "fugu", builtin: true }];
/** `agents` の null は registry の無い盤面。 */
const setTier = (db: Db, agent: string, tier: string | null, agents: ListAgents | null = registryAgents(agent)) =>
  applyExecutionSettingsChange(db, { setting: "agent_tier", agent, tier }, "webui", at, { listAgents: agents ?? undefined });

it("agent の既定ティアは盤面に書かれ、読み口が名前で返し、改名に付いてきて、解除で消える —— 変更は execution_settings_changed に段の id で残る", () => {
  const db = openDb(":memory:");
  const standard = tierIdOf(db, "standard");
  expect(setTier(db, "deckhand", "standard")).not.toBeNull();
  expect(readExecutionSettings(db).agentTiers).toEqual([{ agent: "deckhand", tier: "standard" }]);
  expect(listEventsOfKinds(db, ["execution_settings_changed"]).at(-1)!.payload).toEqual({ kind: "execution_settings_changed", setting: "agent_tier", agent: "deckhand", tier_id: standard });
  // 同じ値は何も変えない
  expect(setTier(db, "deckhand", "standard")).toBeNull();

  change(db, { setting: "rename_tier", name: "standard", to: "mid" });
  expect(readExecutionSettings(db).agentTiers).toEqual([{ agent: "deckhand", tier: "mid" }]);

  setTier(db, "deckhand", null);
  expect(readExecutionSettings(db).agentTiers).toEqual([]);
  expect(listEventsOfKinds(db, ["execution_settings_changed"]).at(-1)!.payload).toEqual({ kind: "execution_settings_changed", setting: "agent_tier", agent: "deckhand", tier_id: null });
  // 行が無ければ解除は何も変えない
  expect(setTier(db, "deckhand", null)).toBeNull();
});

it("既定ティアの設定は registry に無い agent・組み込みの agent・読めない registry・registry の無い盤面・生きていない段を断り、何も残さない", () => {
  const db = openDb(":memory:");
  expect(() => setTier(db, "ghost", "standard", registryAgents("deckhand"))).toThrow(/agent ghost is not in the registry/);
  expect(() => setTier(db, "fugu", "standard", registryAgents("deckhand"))).toThrow(/fugu is built-in/);
  expect(() => setTier(db, "deckhand", "standard", unreadableRegistry)).toThrow(/the registry could not be read.*registry clone is broken/);
  expect(() => setTier(db, "deckhand", "standard", null)).toThrow(/no registry/);
  expect(() => setTier(db, "deckhand", "premium")).toThrow(/unknown tier "premium"/);
  expect(readExecutionSettings(db).agentTiers).toEqual([]);
  expect(listEventsOfKinds(db, ["execution_settings_changed"])).toEqual([]);
});

it("registry から消えた agent の行は残り、registry を読まずに解除できる(ADR 0410 決定5)", () => {
  const db = openDb(":memory:");
  setTier(db, "kimi", "standard");
  expect(readExecutionSettings(db).agentTiers).toEqual([{ agent: "kimi", tier: "standard" }]);
  setTier(db, "kimi", null, null);
  expect(readExecutionSettings(db).agentTiers).toEqual([]);
});

it("既定ティアに指されている段は、孤児の行も含めてその agent 名を添えて削除を拒まれ、解除すれば消せる", () => {
  const db = openDb(":memory:");
  change(db, { setting: "insert_tier", ...premium, position: 3 });
  setTier(db, "deckhand", "premium");
  // kimi は設定した後に registry から消えた(孤児)
  setTier(db, "kimi", "premium");
  expect(() => change(db, { setting: "delete_tier", name: "premium" })).toThrow(/agents have it as their default tier: deckhand, kimi/);
  expect(tierNames(db)).toContain("premium");
  setTier(db, "deckhand", null);
  setTier(db, "kimi", null);
  change(db, { setting: "delete_tier", name: "premium" });
  expect(tierNames(db)).not.toContain("premium");
});

it("selector は agent の既定ティアを盤面から agent 名で引く —— 無い agent・組み込み・名前の無い agent は盤面既定で、task と review の要求が先(ADR 0410 決定1・2・6)", () => {
  const db = openDb(":memory:");
  const deckhand = { name: "deckhand", provider: [{ name: "anthropic", advisor: false }] };
  const fugu = { ...deckhand, name: "fugu", builtin: true as const };
  const ran = (definition: Parameters<typeof executionSettingsFor>[1], task: Parameters<typeof executionSettingsFor>[2] = workAt(null)) => {
    const [first] = executionSettingsFor(db, definition, task);
    return [first!.model, first!.source.tier];
  };
  expect(ran(deckhand)).toEqual(["claude-sonnet-5-5", "board"]);
  setTier(db, "deckhand", "standard");
  // 組み込みの名前に残った行(shadow を消した後)も selector には届かない
  setTier(db, "fugu", "frontier", () => [{ name: "fugu" }]);
  expect(ran(deckhand)).toEqual(["claude-opus-5-5", "agent"]);
  expect(ran(fugu)).toEqual(["claude-sonnet-5-5", "board"]);
  expect(ran({ provider: deckhand.provider })).toEqual(["claude-sonnet-5-5", "board"]);
  expect(ran(deckhand, workAt("frontier"))).toEqual(["claude-fable-5-2", "task"]);
  expect(ran(deckhand, { ...workAt(null), type: "review", review_tier: "economy" })).toEqual(["claude-sonnet-5-5", "review_tier"]);
});

it("決着した task だけが要求した段は消せ、その task は消した段の名前を読み続け、名前は挿入し直せる", () => {
  const db = openDb(":memory:");
  change(db, { setting: "insert_tier", ...premium, position: 1 });
  const task = registerTask(db, { type: "work", title: "w", purpose: "p", completion_criteria: "c", tier: "premium" }, at, ...HUMAN_WEBUI);
  cancelTaskDirectly(db, task, null, at, {}, "webui");
  change(db, { setting: "delete_tier", name: "premium" });
  expect(tierNames(db)).toEqual(["economy", "standard", "frontier"]);
  expect(getTask(db, task.id)).toMatchObject({ tier: "premium" });
  expect(() => assertKnownTier(db, "tier", "premium")).toThrow('unknown tier "premium" — one of economy, standard, frontier');

  change(db, { setting: "insert_tier", name: "premium", description: "Again.", position: 3 });
  expect(readTiers(db).at(-1)).toEqual({ name: "premium", description: "Again." });
  expect(getTask(db, task.id)).toMatchObject({ tier: "premium" });
});

it("盤面既定の段を選び直すと、要求も agent の tier も無い task はその段の行で解決される", () => {
  const db = openDb(":memory:");
  change(db, { setting: "default_tier", value: "standard" });
  expect(readExecutionSettings(db).defaultTier).toBe("standard");
  expect(executionSettingsFor(db, anthropicAgent(false), { type: "work", tier: null, priority: null, review_tier: null, interview_target_id: null, id: "selector-input" })[0]).toMatchObject({
    model: "claude-opus-5-5",
    source: { tier: "board" },
  });
  expect(() => change(db, { setting: "default_tier", value: "premium" })).toThrow(/unknown default_tier "premium"/);
});

it("review 用の優先順位の既定は種 quality で、設定変更が読み口と execution_settings_changed に残り、quality / cost 以外は断られる(ADR 0111 追記10)", () => {
  const db = openDb(":memory:");
  expect(readExecutionSettings(db).reviewPriority).toBe("quality");
  change(db, { setting: "review_priority", value: "cost" });
  expect(readExecutionSettings(db)).toMatchObject({ reviewPriority: "cost", priority: "quality" });
  expect(listEventsOfKinds(db, ["execution_settings_changed"]).at(-1)!.payload).toMatchObject({ setting: "review_priority", value: "cost" });
  expect(executionSettingsChangeSchema.safeParse({ setting: "review_priority", value: "speed" }).success).toBe(false);
});

/** anthropic と openai の2つの entry を持つ agent。`pairOnStandard` が既定ティアを standard にする(review_tier の無い review も standard で走る)。 */
const twoProviderAgent = { name: "pair", provider: [{ name: "anthropic", advisor: false }, { name: "openai", advisor: false }] };
const pairOnStandard = () => {
  const db = openDb(":memory:");
  setTier(db, "pair", "standard");
  return db;
};
const reviewTasks = [
  { type: "review" as const, tier: null, priority: null, review_tier: "standard", interview_target_id: null, id: "selector-input" },
  { type: "review" as const, tier: null, priority: null, review_tier: null, interview_target_id: null, id: "selector-input" },
];

it("review task は review_tier の有無によらず review 用の既定で並び、work 用の既定を cost にしても判定者は動かない(ADR 0111 追記10)", () => {
  const db = pairOnStandard();
  change(db, { setting: "priority", value: "cost" });
  for (const task of reviewTasks) {
    expect(executionSettingsFor(db, twoProviderAgent, task)[0]).toMatchObject({ model: "claude-opus-5-5", source: { provider: "rank" } });
  }
  change(db, { setting: "review_priority", value: "cost" });
  for (const task of reviewTasks) {
    expect(executionSettingsFor(db, twoProviderAgent, task)[0]).toMatchObject({ model: "gpt-6.2-sol", source: { provider: "cost" } });
  }
});

it("work task は task の priority → work 用の既定で並び、review 用の既定を読まない", () => {
  const db = pairOnStandard();
  change(db, { setting: "review_priority", value: "cost" });
  const work = (priority: "quality" | "cost" | null) => ({ type: "work" as const, tier: null, priority, review_tier: null, interview_target_id: null, id: "selector-input" });
  expect(executionSettingsFor(db, twoProviderAgent, work(null))[0]).toMatchObject({ model: "claude-opus-5-5" });
  expect(executionSettingsFor(db, twoProviderAgent, work("cost"))[0]).toMatchObject({ model: "gpt-6.2-sol" });
  change(db, { setting: "priority", value: "cost" });
  expect(executionSettingsFor(db, twoProviderAgent, work(null))[0]).toMatchObject({ model: "gpt-6.2-sol" });
  expect(executionSettingsFor(db, twoProviderAgent, work("quality"))[0]).toMatchObject({ model: "claude-opus-5-5" });
});

// ── 段の改名(ADR 0200 決定2 / issue #1422 / ADR 0410): 盤面は id で段を指し、registry を読み書きしない ──

const renameStandard = (to: string) => ({ setting: "rename_tier", name: "standard", to }) as const;
const tierRequest = { title: "t", purpose: "p", completion_criteria: "c" };

it("段を改名しても、その段の行・task の要求・盤面設定は同じ段を指したまま新しい名前で読まれる", () => {
  const db = openDb(":memory:");
  change(db, { setting: "default_tier", value: "standard" });
  change(db, { setting: "judgement_tier", value: "standard" });
  const work = registerTask(db, { type: "work", ...tierRequest, tier: "standard" }, at, ...HUMAN_WEBUI);
  const review = registerTask(db, { type: "review", ...tierRequest, review_tier: "standard" }, at, ...HUMAN_WEBUI);
  const rows = readExecutionSettings(db).table.filter((row) => row.tier === "standard");

  change(db, renameStandard("mid"));

  expect(tierNames(db)).toEqual(["economy", "mid", "frontier"]);
  expect(readExecutionSettings(db).table.filter((row) => row.tier === "mid")).toEqual(rows.map((row) => ({ ...row, tier: "mid" })));
  expect(readExecutionSettings(db)).toMatchObject({ defaultTier: "mid", judgementTier: "mid" });
  expect(getTask(db, work.id)).toMatchObject({ tier: "mid" });
  expect(getTask(db, review.id)).toMatchObject({ review_tier: "mid" });
  expect(listEventsOfKinds(db, ["execution_settings_changed"]).at(-1)!.payload).toMatchObject(renameStandard("mid"));
});

it("改名のあとに旧い名前を書いた要求は未知の段として拒まれ、エラーがいまの一覧を返す", () => {
  const db = openDb(":memory:");
  change(db, renameStandard("mid"));
  expect(() => registerTask(db, { type: "work", ...tierRequest, tier: "standard" }, at, ...HUMAN_WEBUI)).toThrow(
    'unknown tier "standard" — one of economy, mid, frontier',
  );
});

it("新しい名前は挿入と同じ検査を通り、無い段・重複・名前の線の外は拒まれる", () => {
  const db = openDb(":memory:");
  for (const bad of [
    { name: "premium", to: "mid" },
    { name: "standard", to: "economy" },
    { name: "standard", to: "standard" },
    { name: "standard", to: "Has Space" },
  ]) {
    expect(() => change(db, { setting: "rename_tier", ...bad })).toThrow(DomainError);
  }
  expect(tierNames(db)).toEqual(["economy", "standard", "frontier"]);
});

it("tier descriptions trim surrounding whitespace before the one-line rule and persistence", () => {
  const db = openDb(":memory:");
  applyExecutionSettingsChange(db, { setting: "insert_tier", name: "custom", description: " description\n", position: 1 }, "webui", new Date(0));
  expect(readTiers(db).find((tier) => tier.name === "custom")?.description).toBe("description");
});

// ── agent の段の提案(ADR 0410 決定4): 盤面の routing の提案で、承認は回答と同じ transaction で既定ティアを書く ──

/** registry の agent deckhand(openai の entry)。 */
const DECKHAND_OPENAI: AgentView = { ...DECKHAND_AGENT, provider: "openai" };

/** deckhand の既定ティアを frontier にし、frontier で走った出所 agent の session を根拠に standard へ下げる提案を立てる。`answer` は registry の
 *  一覧(既定は deckhand だけ)を読む盤面として回答する。 */
function proposeLoweringDeckhand(db: Db) {
  const now = new Date();
  setTier(db, "deckhand", "frontier");
  const review = routingReviewOf(db, now);
  const work = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, now, ...HUMAN_WEBUI).id;
  const evidence = appendEvent(db, {
    taskId: work,
    actorId: "deckhand",
    origin: "board",
    at: now,
    payload: { ...WORKER_SPAWNED, provider: "openai", model: "gpt-6.2-astra", effort: "medium", tier_id: tierIdOf(db, "frontier"), source: { tier: "agent", provider: "only" }, harness: "codex" },
  });
  const { question_id } = proposeRoutingChange(db, review, { op: "agent_tier", agent: "deckhand", to: "standard", evidence: [evidence], rationale: "r" }, "auditor", now, declared, () => [DECKHAND_OPENAI]);
  const answer = (answers: string[], options: { amendment?: object; comment?: string; list?: () => AgentView[] } = {}) =>
    submitAnswer(
      { db, pollNow() {}, landing: unusedLanding, agentAdmin: { list: options.list ?? (() => [DECKHAND_OPENAI]) } },
      getTask(db, question_id)!,
      answers,
      options.comment,
      () => now,
      "webui",
      false,
      options.amendment,
    );
  return { question_id, answer };
}
const staleOf = (db: Db, questionId: string) => listEvents(db, questionId).find((event) => event.kind === "routing_proposal_stale")?.payload;

it("agent の段の提案は agent が実際に走る段を pin し、既定ティアを直接変えると表の書き口の hook がその event を名指して stale で閉じる", () => {
  const db = openDb(":memory:");
  const { question_id } = proposeLoweringDeckhand(db);
  expect(getTask(db, question_id)!.question_proposal).toMatchObject({ kind: "routing", op: "agent_tier", agent: "deckhand", to: tierIdOf(db, "standard"), pin: { tier: tierIdOf(db, "frontier") } });
  const changed = setTier(db, "deckhand", "standard")!;
  expect(getTask(db, question_id)).toMatchObject({ status: "done" });
  expect(staleOf(db, question_id)).toEqual({ kind: "routing_proposal_stale", question_id, proposal_kind: "routing", changed: ["agent_tier"], observed_event_id: changed });
});

it("既定ティアを外しても盤面既定が同じ段なら提案は生きていて、その agent の盤面既定が変われば stale になる", () => {
  const db = openDb(":memory:");
  change(db, { setting: "default_tier", value: "frontier" });
  const { question_id } = proposeLoweringDeckhand(db);
  setTier(db, "deckhand", null);
  expect(getTask(db, question_id)).toMatchObject({ status: "todo" });
  const changed = change(db, { setting: "default_tier", value: "standard" });
  expect(staleOf(db, question_id)).toMatchObject({ changed: ["agent_tier"], observed_event_id: changed });
});

it("段の挿入で下げ先が pin の段の1段下でなくなれば、提案は tier_order で stale になる", () => {
  const db = openDb(":memory:");
  const { question_id } = proposeLoweringDeckhand(db);
  change(db, { setting: "insert_tier", ...premium, position: 2 });
  expect(staleOf(db, question_id)).toMatchObject({ changed: ["tier_order"] });
});

it("承認は回答と同じ transaction で既定ティアを盤面に書き、修正値で下げ先をより下の段に直せる(ADR 0150 決定2)", async () => {
  const db = openDb(":memory:");
  const { question_id, answer } = proposeLoweringDeckhand(db);
  await answer(["approve"], { amendment: { to: "economy" } });
  expect(readExecutionSettings(db).agentTiers).toEqual([{ agent: "deckhand", tier: "economy" }]);
  expect(listEventsOfKinds(db, ["execution_settings_changed"]).at(-1)!.payload).toMatchObject({ setting: "agent_tier", agent: "deckhand", tier_id: tierIdOf(db, "economy"), question_id });
  expect(listEvents(db, question_id).map((event) => event.kind)).toContain("question_answered");
});

it("承認の既定ティアの書き込みが断られれば回答ごと巻き戻り、question は open のまま回答も残らない —— 書き込みは回答と同じ transaction(ADR 0410 決定4 / ADR 0405)", async () => {
  const db = openDb(":memory:");
  const { question_id, answer } = proposeLoweringDeckhand(db);
  // setup のみ: 盤面の表の書き込みを断る(回答の transaction の中でだけ起きる失敗)
  db.exec("CREATE TRIGGER refuse_agent_tiers BEFORE UPDATE ON agent_tiers BEGIN SELECT RAISE(ABORT, 'agent_tiers write refused'); END");
  await expect(answer(["approve"])).rejects.toThrow("agent_tiers write refused");
  expect(getTask(db, question_id)).toMatchObject({ status: "todo" });
  expect(listEvents(db, question_id).map((event) => event.kind)).not.toContain("question_answered");
});

it("承認は registry を読み、読めなければ回答を断り question は open のまま、agent が消えていれば stale(changed null)で閉じて既定ティアを書かない", async () => {
  const db = openDb(":memory:");
  const { question_id, answer } = proposeLoweringDeckhand(db);
  await expect(answer(["approve"], { list: unreadableRegistry })).rejects.toThrow(/the registry could not be read .*registry clone is broken/);
  expect(getTask(db, question_id)).toMatchObject({ status: "todo" });

  await expect(answer(["approve"], { list: () => [] })).resolves.toMatchObject({ status: "done", settled_by_observation: "routing_proposal_stale" });
  expect(staleOf(db, question_id)).toMatchObject({ changed: null, observed_event_id: null });
  expect(listEvents(db, question_id).map((event) => event.kind)).not.toContain("question_answered");
  expect(readExecutionSettings(db).agentTiers).toEqual([{ agent: "deckhand", tier: "frontier" }]);
});

it("reject は registry を読まずに却下を記録する", async () => {
  const db = openDb(":memory:");
  const { question_id, answer } = proposeLoweringDeckhand(db);
  await answer(["reject"], { comment: "Keep it.", list: unreadableRegistry });
  expect(getTask(db, question_id)).toMatchObject({ status: "done" });
  expect(readExecutionSettings(db).agentTiers).toEqual([{ agent: "deckhand", tier: "frontier" }]);
});

it("周期の照合は registry の agent 一覧を読み、消えた agent の提案を changed null で閉じる —— 読めなければその回は閉じない", () => {
  const db = openDb(":memory:");
  const { question_id } = proposeLoweringDeckhand(db);
  settleStaleProposals(db, new Date(), null, unreadableRegistry);
  settleStaleProposals(db, new Date(), null, () => [DECKHAND_OPENAI]);
  expect(getTask(db, question_id)).toMatchObject({ status: "todo" });
  settleStaleProposals(db, new Date(), null, () => []);
  expect(staleOf(db, question_id)).toMatchObject({ changed: null, observed_event_id: null });
});
