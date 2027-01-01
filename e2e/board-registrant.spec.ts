import { api, registerQuestion, registerWork } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

test("root question(親なし)のカードが盤面のマークとラベル tidepool を描く(issue #220 / #261)", async ({
  boot,
  page,
}) => {
  const t = await boot();
  const question = registerQuestion(t, {
    title: "PR promotion failed",
    purpose: "creating a PR for the completed task failed",
    completion_criteria: "a human decides whether to retry PR promotion",
    question: [{ title: "PR promotion failed", options: ["retry", "abandon"], recommendation: "retry" }],
  });

  await page.goto(t.baseUrl);

  const header = page.getByText(question.id).locator("..");
  await expect(header).toContainText("tidepool");
  await expect(header).not.toContainText("—");
  await expect(header.locator("svg").first()).toBeVisible();
});

test("人間が書いた完了は、会話で🧍と\"you\"で描かれる、イニシャル h にならない(issue #261)", async ({ boot, page }) => {
  const t = await boot();
  const work = await registerWork(t, "human の記録を作る", undefined, "human");
  await api(t.baseUrl, "POST", `/api/tasks/${work.id}/complete`, { conclusion: "I did it" });

  await page.goto(t.baseUrl);
  // 人間が書いた記録は未読に数えない(ADR 0065 決定6)
  await page.getByText("既読 1").click();
  await page.getByRole("button", { name: "human の記録を作る" }).click();

  const conversation = page.getByTestId("conversation");
  await expect(conversation.getByText("I did it")).toBeVisible();
  const author = conversation.getByTitle("you");
  await expect(author).toContainText("🧍");
});
