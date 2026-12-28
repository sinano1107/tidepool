import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { listChildren } from "../src/tasks.js";
import { api, callAsTask, checkoutOf, commitWork, git, HOUR, registerWork } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// ADR 0485 決定3: 取り置きは、取り置きの question の欄で盤面が計算した差分として読む —— 差分は文字列で、HTML として解釈させない。
// 差分の始点・上限・拒否は vitest が言い、ここは描画だけを言う(ADR 0107)。

test("取り置きの question の欄は、取り置きの ref を並べ、選んだ ref の差分を文字列として出し、始点が空の tree ならそう言う", async ({ boot, workspace, page }) => {
  const t = await boot({ workspace: await workspace("kept-work") });
  const task = await registerWork(t, "a task");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  git(checkout, "switch", "--quiet", "-c", "side");
  commitWork(checkout, "page.html", "<script>document.title = 'ran'</script><b id=\"kept\">bold</b>\n");
  git(checkout, "switch", "--quiet", "--orphan", "fresh");
  writeFileSync(join(checkout, "orphan.txt"), "no shared history\n");
  git(checkout, "add", "-f", "orphan.txt");
  git(checkout, "commit", "--quiet", "-m", "orphan");
  git(checkout, "switch", "--quiet", `task/${task.id}`);
  await callAsTask(t, task.id, "escalate", { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] });
  t.worker.exit(task.id);
  await expect.poll(async () => (await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined();
  const question = listChildren(t.db, task.id).find((child) => child.question_kept_pickup !== null)!;
  const { refs } = (await api(t.baseUrl, "GET", `/api/tasks/${question.id}/kept-work`)).json as { refs: string[] };
  const refWith = async (file: string) => {
    for (const ref of refs) {
      if ((await api(t.baseUrl, "GET", `/api/tasks/${question.id}/kept-work/diff?ref=${encodeURIComponent(ref)}`)).json.diff.includes(file)) return ref;
    }
    throw new Error(`no kept ref holds ${file}`);
  };

  await page.goto(t.baseUrl);
  const card = page.getByTestId(`question-card-${question.id}`);
  await card.getByRole("button", { name: await refWith("page.html") }).click();

  await expect(card.getByTestId("kept-work-diff")).toContainText("+<script>document.title = 'ran'</script><b id=\"kept\">bold</b>");
  await expect(card.locator("script, #kept")).toHaveCount(0);
  expect(await page.title()).not.toBe("ran");
  await expect(card.getByTestId("kept-work")).not.toContainText("empty tree");

  // 次の ref を読む間も、読みが落ちた後も、前の ref の差分は残らない
  const orphan = card.getByRole("button", { name: await refWith("orphan.txt") });
  let fail = () => {};
  const failed = new Promise<void>((resolve) => { fail = resolve; });
  await page.route("**/kept-work/diff?*", async (route) => {
    await failed;
    await route.fulfill({ status: 409, json: { error: "the board could not read it" } });
  }, { times: 1 });
  await orphan.click();
  await expect(card.getByTestId("kept-work")).toContainText("Reading…");
  await expect(card.getByTestId("kept-work-diff")).toHaveCount(0);
  fail();
  await expect(card.getByTestId("kept-work")).toContainText("the board could not read it");
  await expect(card.getByTestId("kept-work-diff")).toHaveCount(0);

  await orphan.click();
  await expect(card.getByTestId("kept-work-diff")).toContainText("+no shared history");
  await expect(card.getByTestId("kept-work")).toContainText("empty tree");
});
