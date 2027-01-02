import type { Page } from "@playwright/test";
import { appendEvent, latestEventOfTask, type TaskScopedPayload } from "../src/events.js";
import { api, completedWork, interviewExaminee, queueWork, registerQuestion, type Tidepool } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// triage の会話の一覧(#5678 / ADR 0552 決定2・3・10)。状態・並び・未読の数え方は tests/conversation-list.test.ts が言う。
// ここは、一覧に何が出て、読んだ後に一覧と数字がどう変わるかだけを見る。

const PHONE = { width: 390, height: 844 };
const says = (t: Tidepool, taskId: string, payload: TaskScopedPayload) => appendEvent(t.db, { taskId, actorId: "deckhand", origin: "worker", at: t.clock.now(), payload });
const decides = (t: Tidepool, taskId: string, what: string, more: { caution?: string } = {}) =>
  says(t, taskId, { kind: "decision_logged", decision: { decision: what, why: "because", ...more } });
const unread = async (t: Tidepool) =>
  (await api(t.baseUrl, "GET", "/api/conversations")).json.conversations.filter((c: any) => c.unread.entries > 0).map((c: any) => c.title);

const list = (page: Page) => page.getByTestId("conversations");
const row = (page: Page, title: string) => list(page).getByRole("button", { name: title });
const header = (page: Page) => page.getByRole("banner");
const tab = (page: Page, name: string) => page.getByRole("navigation").getByRole("button", { name });
/** 出ている行と見出しの文。 */
const shown = async (page: Page) => (await list(page).innerText()).split("\n").map((text) => text.trim()).filter(Boolean);

test("未読の会話が状態ごとに並び、題・状態・workspace・結論・未読の数が出る。0件の種類は出ず、既読の会話は開いた時だけ出る", async ({ boot, page }) => {
  const t = await boot();
  const running = queueWork(t, "chart the shoals", "reef");
  says(t, running.id, { kind: "memory_written", line: "wrote knowledge", created: [1], invalidated: [] });
  registerQuestion(t, { title: "which colour?", purpose: "p", completion_criteria: "c", parent_id: running.id, question: [{ title: "which colour?", options: ["red", "blue"], recommendation: "red" }] });
  const dropped = queueWork(t, "drop the anchor", "lagoon");
  decides(t, dropped.id, "use red", { caution: "red fades" });
  await api(t.baseUrl, "POST", `/api/tasks/${dropped.id}/cancel`, {});
  const landing = completedWork(t.db, t.clock.now(), "deckhand");
  says(t, landing.id, { kind: "finding_recorded", finding: "one buoy is gone", handling: "left", reason: "not ours" });
  registerQuestion(t, {
    title: "land it?", purpose: "p", completion_criteria: "c", question: [{ title: "land it?", options: ["merge", "hold"], recommendation: "hold" }],
    question_kind: { kind: "local_merge", task_id: landing.id, tip: null },
  });
  const read = queueWork(t, "paint the hull");
  await api(t.baseUrl, "POST", "/api/triage/displayed", { entry_ids: [decides(t, read.id, "use white")] });

  await page.setViewportSize(PHONE);
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: /^Conversations/ }).click();

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("未読の会話");
  expect(await shown(page)).toEqual([
    "着地の判断待ち", landing.title, "着地の判断待ち", "done as specified", "指摘 1",
    "終了", "drop the anchor", "終了 · 取りやめ · lagoon", "決定 1", "注意 1",
    "進行中", "chart the shoals", "進行中 · 回答待ち · reef",
    "既読 1",
  ]);

  await expect(row(page, "paint the hull")).toBeHidden();
  await list(page).getByText("既読 1").click();
  await row(page, "paint the hull").click();
  await expect(page.getByTestId("conversation").getByText("use white")).toBeVisible();
});

test("会話を読んで閉じると、一覧とヘッダーとタブの数字から消える。開いていない会話は、コミットしても未読のまま残る", async ({ boot, page }) => {
  const t = await boot();
  decides(t, queueWork(t, "chart the shoals").id, "use low water");
  decides(t, queueWork(t, "paint the hull").id, "use white");
  // 表示済みの報告が遅れて届いても、読んだ後の一覧を出す
  await page.route("**/api/triage/displayed", async (route) => {
    await new Promise((done) => setTimeout(done, 500));
    await route.continue();
  });
  await page.goto(t.baseUrl);
  await expect(header(page)).toContainText("2 unread");
  await tab(page, "board").click();
  await expect(tab(page, "triage")).toHaveText(/2$/);
  await tab(page, "triage").click();

  await row(page, "chart the shoals").click();
  await expect(page.getByTestId("conversation").getByText("use low water")).toBeInViewport();
  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await expect(header(page)).toContainText("1 unread");
  expect(await unread(t)).toEqual(["paint the hull"]);
  await expect(row(page, "chart the shoals")).toBeHidden();
  await expect(row(page, "paint the hull")).toBeVisible();

  for (const next of ["Merge decisions", "Queue check", "Wrap up", "Commit"]) await page.getByRole("button", { name: next }).click();
  await expect(page.getByText("triage committed", { exact: true })).toBeVisible();
  await expect(tab(page, "triage")).toHaveText(/1$/);
  expect(await unread(t)).toEqual(["paint the hull"]);
  await tab(page, "triage").click();
  await expect(row(page, "paint the hull")).toBeVisible();
});

test("最後の未読を読み終えると未読なしと出て、triage はその段に残る。開き直しても、既読の会話へ行ける", async ({ boot, page }) => {
  const t = await boot();
  decides(t, queueWork(t, "chart the shoals").id, "use low water");
  await page.goto(t.baseUrl);
  await row(page, "chart the shoals").click();
  await page.getByRole("button", { name: "会話を閉じる" }).click();

  for (const visit of ["read", "reopened"]) {
    if (visit === "reopened") await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("未読なし");
    await expect(header(page)).toContainText("0 unread");
    await expect(row(page, "chart the shoals")).toBeHidden();
    await expect(list(page).getByText("既読 1")).toBeVisible();
  }
});

test("別のタブに居る間に届いた質問があれば、triage はその質問の段から始まる", async ({ boot, page }) => {
  const t = await boot();
  decides(t, queueWork(t, "chart the shoals").id, "use low water");
  await page.goto(t.baseUrl);
  await tab(page, "board").click();
  await expect(page.getByText("progress overview")).toBeVisible();
  // タブを移った時の読み直しが済んでから届く
  await page.waitForLoadState("networkidle");
  registerQuestion(t, { title: "which colour?", purpose: "p", completion_criteria: "c", question: [{ title: "which colour?", options: ["red", "blue"], recommendation: "red" }] });

  await tab(page, "triage").click();
  await expect(page.getByText("1 / 5 — questions")).toBeVisible();
  await expect(page.getByText("which colour?").first()).toBeVisible();
});

test("表示済みの報告が断られても、会話を閉じれば一覧は読み直される", async ({ boot, page }) => {
  const t = await boot();
  decides(t, queueWork(t, "chart the shoals").id, "use low water");
  await page.route("**/api/triage/displayed", (route) => route.fulfill({ status: 409, json: { error: "not a log entry" } }));
  await page.goto(t.baseUrl);
  await row(page, "chart the shoals").click();
  await expect(page.getByTestId("conversation").getByText("use low water")).toBeInViewport();
  decides(t, queueWork(t, "paint the hull").id, "use white");

  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await expect(row(page, "paint the hull")).toBeVisible();
});

test("Interview の会話は、一覧と会話の見出しで Interview と分かる(ADR 0268 決定6)", async ({ boot, page }) => {
  const t = await boot();
  interviewExaminee(t.db, t.clock.now());
  await page.goto(t.baseUrl);
  await expect(row(page, "add a parser")).toContainText("interview · ");
  await row(page, "add a parser").click();
  await expect(page.getByTestId("conversation").getByText(/^interview · /)).toBeVisible();
});

test("会話の一覧に根の完了の結論の文があれば、元の結論に代えて出す", async ({ boot, page }) => {
  const t = await boot();
  const root = completedWork(t.db, t.clock.now(), "deckhand");
  decides(t, root.id, "use red");
  const completion = latestEventOfTask(t.db, root.id, "completion_reported")!;
  t.db.prepare("INSERT INTO conversation_texts VALUES (?, ?, ?)").run(completion.id, "conclusion", "測量した");
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: /^Conversations/ }).click();
  await expect(row(page, root.title)).toContainText("測量した");
  await expect(row(page, root.title)).not.toContainText("done as specified");
});
