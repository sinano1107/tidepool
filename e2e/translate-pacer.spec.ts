import { registerQuestion } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// issue #271(ADR 0063 決定1)の恒久スモーク — translateTarget の門(同時2本)が壊れると盤面のホストの OOM に直結する
// クリティカルパスなので昇格した(ADR 0055)。実 haiku 呼び出しは伴わせず、/api/translate 自体を page.route で
// 横取りして同時着弾数を数える。
test("質問カード4枚の「訳を添える」を続けて入れても、/api/translate は同時に2本を超えず、4枚とも訳が付く(完了基準1)", async ({ boot, page }) => {
  const t = await boot();
  const titles = ["first?", "second?", "third?", "fourth?"];
  for (const title of titles) registerQuestion(t, { title, purpose: `about ${title}`, completion_criteria: "c", question: [{ title, options: ["a", "b"], recommendation: "a" }] });

  let inFlight = 0;
  let maxInFlight = 0;
  await page.route("**/api/translate", async (route) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 300));
    inFlight -= 1;
    await route.fulfill({ json: { status: "translated", purpose: "訳した本文", items: [{ title: "訳した題" }] } });
  });

  await page.goto(t.baseUrl);
  const switches = page.getByRole("switch");
  await expect(switches).toHaveCount(titles.length);
  await switches.evaluateAll((els) => {
    for (const el of els) (el as HTMLElement).click();
  });

  await expect(page.getByText("訳した本文")).toHaveCount(titles.length);
  expect(maxInFlight).toBe(2);
});
