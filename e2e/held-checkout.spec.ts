import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listChildren } from "../src/tasks.js";
import { api, callAsTask, checkoutOf, HOUR, registerWork } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// ADR 0485 決定3: 盤面が持つ checkout は、取り置きの question の欄で盤面が読んだ一覧と中身として読む —— 中身は文字列で、HTML として解釈させない。
// 一覧と中身の上限・拒否は vitest のサーバ境界が言い、ここは描画だけを言う(ADR 0107)。

const PAGE = "<script>document.title = 'ran'</script>\n";

test("取り置きの question の欄は、盤面が持つ checkout の file の中身を文字列として出し、持つ checkout の数と大きさを出し、捨てる答えの後も開いたまま continue を受ける", async ({ boot, workspace, page }) => {
  const t = await boot({ workspace: await workspace("held-checkout") });
  const task = await registerWork(t, "a task");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  writeFileSync(join(checkout, "page.html"), PAGE);
  // worker の repo が読めず、worktree も git が tree に持てない名前を持つ —— 盤面が checkout を持つ
  rmSync(join(checkout, ".git"), { recursive: true });
  mkdirSync(join(checkout, "git~1"));
  writeFileSync(join(checkout, "git~1", "x"), "x\n");
  await callAsTask(t, task.id, "escalate", { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] });
  t.worker.exit(task.id);
  await expect.poll(async () => (await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined();
  const question = listChildren(t.db, task.id).find((child) => child.question_kept_pickup !== null)!;

  await page.goto(t.baseUrl);
  const card = page.getByTestId(`question-card-${question.id}`);
  // README.md(10 byte)・page.html・git~1/x(2 byte)
  await expect(card.getByTestId("held-checkouts")).toHaveText(`task checkouts the board holds: 1 · ${10 + PAGE.length + 2} B`);
  await card.getByRole("button", { name: "page.html" }).click();

  await expect(card.getByTestId("held-checkout-file")).toHaveText(PAGE.trimEnd());
  await expect(card.locator("script")).toHaveCount(0);
  expect(await page.title()).not.toBe("ran");

  // ADR 0485 決定2: 捨てる答えは question を閉じない —— カードは開いたまま、continue を選べるようになる
  await card.getByRole("button", { name: /^discard/ }).click();
  await card.getByRole("button", { name: "Submit" }).click();
  await expect(card.getByRole("button", { name: /^continue/ })).toBeVisible();
  await expect(card.getByTestId("held-checkout")).toHaveCount(0);
  await card.getByRole("button", { name: /^continue/ }).click();
  await card.getByRole("button", { name: "Submit" }).click();
  await expect(card.getByRole("button", { name: "Submit" })).toHaveCount(0);
});
