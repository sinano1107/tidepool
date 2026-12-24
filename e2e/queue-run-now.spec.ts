import { queueChild, queueWork } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

test("子を待つ根の ↑ は、盤面が poll を撃ったときだけ撃ったと言う(ADR 0524 決定5)", async ({ boot, page }) => {
  const t = await boot();
  queueWork(t, "another root");
  const parent = queueWork(t, "waits on its child");
  const child = queueChild(t, "the child", parent.id);

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  const front = page.getByRole("button", { name: "↑", exact: true });
  await expect(front).toHaveCount(3);

  await front.nth(1).click();
  await expect(page.getByText("reordered only — press ↑ again to run it now")).toBeVisible();
  expect(t.worker.started).toEqual([]);

  await front.first().click();
  await expect(page.getByText("moved to front — immediate poll fired")).toBeVisible();
  expect(t.worker.started.map((x) => x.id)).toEqual([child.id]);
});
