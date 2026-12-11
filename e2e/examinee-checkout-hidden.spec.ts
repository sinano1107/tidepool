import type { AgentView } from "../src/agent-create.js";
import { applyExecutionSettingsChange, executionSettingsFor } from "../src/execution-setting.js";
import { taskCheckoutPath } from "../src/tasks.js";
import { api, completeMetaReviews, poseThroughAudit, type Tidepool } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// ADR 0485 決定3: task の詳細は受験者の checkout の在り処を出さない。API の欄が無いことは vitest のサーバ境界が言い、ここは
// 詳細の描画にその在り処が出ないことだけを言う(ADR 0107)。
test("受験者の task の詳細は、走っている受験者の checkout の在り処を出さない", async ({ boot, workspace, page }) => {
  const definition = { provider: [{ name: "anthropic", advisor: true }], tier: undefined };
  let t: Tidepool | undefined;
  t = await boot({
    workspace: await workspace("examinee-checkout-hidden"),
    agentAdmin: { list: () => [{ name: "fake-worker", provider: "anthropic" } as AgentView] },
    taskExecutionCandidates: (task) => executionSettingsFor(t!.db, definition, task),
  });
  applyExecutionSettingsChange(t.db, { setting: "advisor_ceiling", value: "fable" }, "webui", t.clock.now());
  applyExecutionSettingsChange(t.db, { setting: "learner_promoted", value: true }, "webui", t.clock.now());
  const target = { provider: "anthropic", model: "claude-opus-4-6", effort: "high" };
  const root = (await api(t.baseUrl, "POST", "/api/tasks", { type: "interview", title: "interview", hypothesis: "h", tier: "frontier", interview_targets: [target] })).json;
  const [examinee] = await poseThroughAudit(t, root.id, { title: "add a parser", probe: "write a parser", completion_criteria: "it parses", rubric: "tests pass" });
  await completeMetaReviews(t);
  // 受験者は自分の checkout を開いて走っている —— 開いたことは人間の面で確かめ、探す在り処は記録から引く
  const opened = (await api(t.baseUrl, "GET", `/api/tasks/${examinee}/events`)).json.map((event: { kind: string }) => event.kind);
  expect(opened).toContain("task_checkout_opened");
  const checkout = taskCheckoutPath(t.db, examinee!);
  if (checkout === undefined) throw new Error(`the examinee ${examinee} has no open task checkout`);

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Board" }).click();
  const detail = page.waitForResponse((res) => res.url().endsWith(`/api/tasks/${examinee}`));
  await page.getByTitle(examinee!).first().click();
  await detail;
  // 詳細の応答を描いた後の frame まで待つ
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  await expect(page.getByTestId("examinee-checkout")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(checkout);
});
