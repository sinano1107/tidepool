import { FakeDraftClient } from "../tests/fakes.js";
import { api, queueWork, type Tidepool } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// 完了の下書きを挟む経路(issue #13 / #301)。親を塞ぐ human タスクで見る —— 完了で親が動くことも画面で確かめるため。
// 下書きを使わない完了は your-tasks-completion.spec.ts が持つ。

const ROOT = { type: "work", purpose: "p", completion_criteria: "c" } as const;
const PARENT_TITLE = "parent work";
const CHILD_TITLE = "sign the paperwork";

/** 親 → それを塞ぐ human の子、という最小の木。子の id ではなく親の id を返すのは、
 *  行が名指す `blocks <parent>` の相手がそれだから。親は扉を通さずに置く —— 扉の登録は
 *  pickup の契機で(ADR 0119 決定2)、走り出した親には子を足せない。 */
async function blockingTree(t: Tidepool): Promise<string> {
  const parent = queueWork(t, PARENT_TITLE);
  await api(t.baseUrl, "POST", "/api/tasks", {
    ...ROOT,
    title: CHILD_TITLE,
    assignee: "human",
    parent_id: parent.id,
    decompose_reason: "the signature is mine to give",
  });
  return parent.id;
}

test("親を塞ぐ human タスクの Done は完了ダイアログを開き、draft を完了の欄に写して送れる", async ({
  boot,
  page,
}) => {
  const draftClient = new FakeDraftClient();
  draftClient.scriptCompletionDraft({
    conclusion: "greenhouse watered — criteria met",
    checked: ["read the moisture meter:\n  42%", "looked at the beds"],
    answers: { dead_ends: "the hose kinked at the spigot" },
  });
  const t = await boot({ draftClient });
  const parentId = await blockingTree(t);

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(page.getByText(`blocks ${parentId}`)).toBeVisible();

  // Done は Your tasks の行にしか無い(この時点でダイアログは閉じている)
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("heading", { name: "Complete task" })).toBeVisible();

  await page.getByLabel("How did it go?").fill("watered it, the hose kinked");
  await page.getByRole("button", { name: "Draft completion" }).click();

  await expect(page.getByLabel("Conclusion")).toHaveValue("greenhouse watered — criteria met");
  // 1件が1行になる —— 1件の中の改行が2件に割れない
  await expect(page.getByLabel(/^Checked/)).toHaveValue("read the moisture meter: 42%\nlooked at the beds");
  await expect(page.getByLabel("dead_ends")).toHaveValue("the hose kinked at the spigot");
  await expect(page.getByLabel("choices")).toHaveValue("");
  await expect(page.getByText("the draft found nothing for this")).toHaveCount(0);

  // 下書きし直しは、下書きが埋めた欄だけを写し、人間が打った欄を消さない
  await page.getByLabel("assumptions").fill("The watering schedule stays weekly.");
  draftClient.scriptCompletionDraft({ conclusion: "greenhouse watered" });
  await page.getByRole("button", { name: "Draft completion" }).click();

  await expect(page.getByLabel("Conclusion")).toHaveValue("greenhouse watered");
  await expect(page.getByLabel("assumptions")).toHaveValue("The watering schedule stays weekly.");
  await expect(page.getByLabel("dead_ends")).toHaveValue("the hose kinked at the spigot");

  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  await expect(page.getByText(CHILD_TITLE)).toHaveCount(0);
});

test("draft client 不在(503)でもダイアログは使え、結論だけで完了して親が blocked から外れる", async ({
  boot,
  page,
}) => {
  // draftClient を差さない = LLM 未設定。/complete/draft は必ず 503 を返す
  const t = await boot();
  await blockingTree(t);

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  // derived-blocked な行だけが「なぜ飛ばされるか」の tooltip を持つ —— この状態に
  // ロールベースの手がかりは無いので、その属性が唯一の機械可読な印
  const blockedParent = page.locator('div[title^="blocked"]').filter({ hasText: PARENT_TITLE });
  await expect(blockedParent).toHaveCount(1);

  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("heading", { name: "Complete task" })).toBeVisible();

  await page.getByLabel("How did it go?").fill("signed it");
  await page.getByRole("button", { name: "Draft completion" }).click();
  await expect(page.getByText("no draft — fill it in yourself")).toBeVisible();

  await page.getByLabel("Conclusion").fill("signed it");
  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();

  await expect(page.getByText(CHILD_TITLE)).toHaveCount(0);
  // アンブロックはサーバの仕事 —— ブラウザは取り直すだけ
  await expect(blockedParent).toHaveCount(0);
});
