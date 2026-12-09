import { api } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// Issue #545 の恒久 smoke: settings タブ → Board の実行設定のカード(盤面既定 / 表 / agent の既定ティア)を
// 実ブラウザで編集し、保存が /api/settings/execution に着地することを確かめる。
// 選択・削除・行追加の配線は JSX にしか無く、vitest では測れない層(ADR 0029)。

/** registry の agent 一覧(可変 —— 人間が registry から agent を消した、を表す)。agent の既定ティアのカードは一覧が読めるときだけ出る。 */
const registryAgents = () => {
  const names = ["anemone", "deckhand", "ghost"];
  return { names, seams: { agentAdmin: { list: () => [...names.map((name) => ({ name })), { name: "fugu", builtin: true }] as any } } };
};

async function openBoardSettings(page: import("@playwright/test").Page, baseUrl: string) {
  await page.goto(baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-board").click();
}

test("Provider 順位・優先順位の既定・advisor の上限を1カードで編集して保存できる", async ({ boot, page }) => {
  const t = await boot(registryAgents().seams);
  await openBoardSettings(page, t.baseUrl);

  const card = page.getByTestId("execution-defaults");
  await expect(card).toContainText("anthropic › openai › moonshot");
  await card.getByRole("button", { name: "Edit" }).click();

  const save = card.getByRole("button", { name: "Save execution defaults" });
  await expect(save).toBeDisabled();
  // 同じ Provider を2度選ぶと順列でないので送れない
  await card.getByLabel("Rank 1").selectOption("openai");
  await expect(save).toBeDisabled();
  await card.getByLabel("Rank 2").selectOption("anthropic");
  await card.getByLabel("Default priority").selectOption("cost");
  await card.getByLabel("Advisor ceiling").selectOption("opus");
  await expect(save).toBeEnabled();
  await save.click();

  await expect(card).toContainText("openai › anthropic › moonshot");
  expect((await api(t.baseUrl, "GET", "/api/settings/execution")).json).toMatchObject({
    providerRank: ["openai", "anthropic", "moonshot"],
    priority: "cost",
    advisorCeiling: "opus",
  });
});

test("表の行を消す・価格を直す・行を足すのが1回の保存で反映される", async ({ boot, page }) => {
  const t = await boot(registryAgents().seams);
  await openBoardSettings(page, t.baseUrl);

  const card = page.getByTestId("execution-table");
  await expect(card).toContainText("kimi-k3[1m]");
  await card.getByRole("button", { name: "Edit" }).click();

  await card.getByTestId("execution-row-moonshot:kimi-k3[1m]:high").getByRole("button", { name: "Remove" }).click();
  await card.getByTestId("execution-row-anthropic:claude-sonnet-5-5:medium").getByLabel("Price out").fill("8");
  await card.getByRole("button", { name: "Add row" }).click();
  const added = card.getByTestId("execution-row-new");
  await added.getByLabel("Provider").selectOption("openai");
  await added.getByLabel("Tier").selectOption("economy");
  await added.getByLabel("Model").fill("gpt-5.6-luna");
  await added.getByLabel("Effort").selectOption("low");
  await added.getByLabel("Price in").fill("0.5");
  await added.getByLabel("Price out").fill("2");
  await card.getByRole("button", { name: "Save execution table" }).click();

  await expect(card).toContainText("gpt-5.6-luna");
  await expect(card).not.toContainText("kimi-k3[1m]");
  const { table } = (await api(t.baseUrl, "GET", "/api/settings/execution")).json;
  expect(table.some((row: { provider: string }) => row.provider === "moonshot")).toBe(false);
  expect(table.find((row: { model: string }) => row.model === "claude-sonnet-5-5")).toMatchObject({ price_out: 8 });
  expect(table.find((row: { model: string }) => row.model === "gpt-5.6-luna")).toEqual({
    provider: "openai",
    tier: "economy",
    model: "gpt-5.6-luna",
    effort: "low",
    price_in: 0.5,
    price_out: 2,
    quarantine_question_id: null,
  });
});

test("表の行ごとに Remove の aria-label が一意で、model が空の新規行でも壊れない(#861)", async ({
  boot,
  page,
}) => {
  const t = await boot(registryAgents().seams);
  await openBoardSettings(page, t.baseUrl);

  const card = page.getByTestId("execution-table");
  await card.getByRole("button", { name: "Edit" }).click();

  // 種の表だけで既に複数行 — 行ごとに一意な名前で exact match が1件に絞れる
  const removeSonnet = card.getByRole("button", { name: "remove anthropic economy claude-sonnet-5-5", exact: true });
  const removeKimi = card.getByRole("button", { name: "remove moonshot economy kimi-k3[1m]", exact: true });
  await expect(removeSonnet).toHaveCount(1);
  await expect(removeKimi).toHaveCount(1);

  // 新規行は model が未入力 — 末尾の余分な空白なしで名前が成立する
  await card.getByRole("button", { name: "Add row" }).click();
  const added = card.getByTestId("execution-row-new");
  await added.getByLabel("Provider").selectOption("openai");
  await added.getByLabel("Tier").selectOption("economy");
  const removeNew = card.getByRole("button", { name: "remove openai economy", exact: true });
  await expect(removeNew).toHaveCount(1);

  // クリックすると自分の行だけが消える — 他の行を巻き込まない
  await removeNew.click();
  await expect(card.getByTestId("execution-row-new")).toHaveCount(0);
  await expect(removeSonnet).toHaveCount(1);
  await expect(removeKimi).toHaveCount(1);
});

test("agent の既定ティアのカードで設定・解除を1回の保存で送り、registry に無い名前の行を Remove で消せる(ADR 0410 決定3・5)", async ({ boot, page }) => {
  const registry = registryAgents();
  const t = await boot(registry.seams);
  for (const [agent, tier] of [["anemone", "frontier"], ["ghost", "economy"]]) {
    expect((await api(t.baseUrl, "POST", "/api/settings/execution", { setting: "agent_tier", agent, tier })).status).toBe(200);
  }
  registry.names.splice(registry.names.indexOf("ghost"), 1);
  await openBoardSettings(page, t.baseUrl);

  const card = page.getByTestId("agent-tiers");
  await expect(card.getByTestId("agent-tier-orphan")).toContainText("ghost");
  await expect(card).not.toContainText("fugu");
  await card.getByRole("button", { name: "Edit" }).click();
  const save = card.getByRole("button", { name: "Save default tiers" });
  await expect(save).toBeDisabled();
  await card.getByLabel("deckhand").selectOption("standard");
  await card.getByLabel("anemone").selectOption("");
  await save.click();

  await expect(card.getByRole("button", { name: "Edit" })).toBeVisible();
  expect((await api(t.baseUrl, "GET", "/api/settings/execution")).json.agentTiers).toEqual([
    { agent: "deckhand", tier: "standard" },
    { agent: "ghost", tier: "economy" },
  ]);

  await card.getByRole("button", { name: "remove ghost's default tier" }).click();
  await expect(card.getByTestId("agent-tier-orphan")).toHaveCount(0);
  expect((await api(t.baseUrl, "GET", "/api/settings/execution")).json.agentTiers).toEqual([{ agent: "deckhand", tier: "standard" }]);
});
