import { api, runningUnderFailedPromotion } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

/** ADR 0555 決定5: 「打ち切る」が倒す範囲で task が走っていれば、question の画面がそれを名指して停止を確かめ、承認付きで答え直す。 */
for (const [screen, path] of [["triage", () => "/"], ["1件の question", (id: string) => `/?question=${id}`]] as const) {
  test(`${screen}の画面の「打ち切る」は、走っている task を名指して停止を確かめてから、止めて打ち切る`, async ({ boot, page }) => {
    const t = await boot({ watchdog: { timeLimits: {}, grace: 60_000 } });
    const { root, question, running } = await runningUnderFailedPromotion(t);
    await page.goto(new URL(path(question.id), t.baseUrl).href);
    const card = page.getByTestId(`question-card-${question.id}`);
    await expect(card).toContainText("every unsettled task under this one is cancelled");

    await card.getByRole("button", { name: "drop this work", exact: true }).click();
    await card.getByRole("button", { name: "Submit" }).click();
    await expect(card.getByRole("alert")).toContainText(`"late repair" (${running.id}) is running`);
    const statusOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json.status;
    expect(await statusOf(running.id)).toBe("in_progress");

    // 選び直せば、止める確かめは付かない
    const approve = card.getByRole("button", { name: 'Stop "late repair" and drop this work' });
    await card.getByRole("button", { name: /^retry/ }).click();
    await expect(approve).toHaveCount(0);
    await card.getByRole("button", { name: "drop this work", exact: true }).click();
    await approve.click();

    await expect.poll(() => statusOf(running.id)).toBe("cancelled");
    expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.landing_state).toBe("dropped");
  });
}
