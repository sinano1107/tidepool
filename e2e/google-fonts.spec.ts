import { expect, test } from "./fixtures.js";

// #4933: 外への依存が戻ると、外へ出られない環境でだけ別の spec が console error で落ちる。
test("Google Fonts への要求は外へ出ず、共有 fixture が応答する", async ({ boot, page }) => {
  const stylesheet = page.waitForResponse("https://fonts.googleapis.com/**");
  const t = await boot();
  await page.goto(t.baseUrl);
  expect(await (await stylesheet).headerValue("x-tidepool-e2e")).toBe("google-fonts");

  // 空の CSS は font file を参照しないので、gstatic への要求はここで起こす
  const font = page.waitForResponse("https://fonts.gstatic.com/**");
  await page.evaluate(() => fetch("https://fonts.gstatic.com/probe.woff2", { mode: "no-cors" }));
  expect(await (await font).headerValue("x-tidepool-e2e")).toBe("google-fonts");
});
