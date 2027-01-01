import type { Page } from "@playwright/test";
import { appendEvent, type TaskScopedPayload } from "../src/events.js";
import { FakeAttributionClient } from "../tests/fakes.js";
import { api, HOUR, loggedEntry, memoryAttributedObjection, memoryEntries, object, queueWork, registerWork, rememberedNote, WORKER_SPAWNED } from "../tests/harness.js";
import { expect, test, workspaceList } from "./fixtures.js";

/** settings の Memory card で exemplar の下書きフォームを開く */
async function openExemplarForm(page: Page, baseUrl: string) {
  await page.goto(baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-board").click();
  await page.getByRole("button", { name: "Write", exact: true }).click();
  // form の Kind は一覧の絞り込みの Kind より前に出る
  await page.getByLabel("Kind").first().selectOption("exemplar");
}

/** 事例を選ぶ画面で会話を1つ選ぶ */
const openCaseConversation = (page: Page, title: string) => page.getByTestId("memory-case-picker").getByRole("button", { name: title }).click();

// Issue #953 の恒久 smoke: settings の Memory card の Exemplar form の配線 —— 会話を選び、その中の記録を事例に選ぶと
// case 描画がその場に出て、描画の文字列を選択すると注釈の anchor が埋まり、送信で exemplar エントリができる。
// 選択 → anchor の配線は JSX にしか無く、vitest では測れない層(ADR 0029)。レイアウトは見ない。
test("会話の中の記録を事例に選び、描画の選択で anchor を埋めて送ると exemplar ができる", async ({ boot, page }) => {
  const t = await boot();
  const work = await registerWork(t, "exemplar form e2e");
  await t.clock.advance(HOUR);
  const decision = await loggedEntry(t, work.id, "split the migration into two commits");

  await openExemplarForm(page, t.baseUrl);
  await page.getByLabel("Path").fill("habits/commits");
  await page.getByLabel("Title (English)").fill("Separate schema commits");
  await page.getByRole("button", { name: "Add annotation" }).click();

  await openCaseConversation(page, "exemplar form e2e");
  await page.getByTestId(`memory-case-row-${decision.id}`).getByRole("button", { name: "This entry" }).click();
  const field = page.getByTestId("memory-case").locator('[data-field="decision"]');
  await expect(field).toHaveText("split the migration into two commits");
  await field.selectText();
  await expect(page.getByTestId("exemplar-anchor")).toContainText("decision “split the migration into two commits”");

  await page.getByLabel("Polarity").selectOption("imitate");
  await page.getByLabel("Annotation (English)").fill("Keep the schema change in its own commit.");
  await page.getByRole("button", { name: "Save exemplar" }).click();

  await expect(page.getByText("Separate schema commits")).toBeVisible();
  expect(await memoryEntries(t, "?kind=exemplar")).toMatchObject([
    {
      source: { kind: "event", ref: decision.id },
      annotations: [{ anchor: { field: "decision", quote: "split the migration into two commits" } }],
    },
  ]);
});

test("会話を選ぶと、異議を打てる記録はどの種類も「This entry」で、session の中の記録は「This session」でも選べる。判明は並ばず、選んでも会話は未読のまま(#5678)", async ({ boot, page }) => {
  const t = await boot();
  const chart = queueWork(t, "chart the shoals");
  const says = (payload: TaskScopedPayload) => appendEvent(t.db, { taskId: chart.id, actorId: "deckhand", origin: "worker", at: t.clock.now(), payload });
  const before = says({ kind: "decision_logged", line: "before any session" });
  const spawned = says(WORKER_SPAWNED);
  says({ kind: "fact_recorded", name: "f1", fact: "the ink is dry" });
  const finding = says({ kind: "finding_recorded", finding: "the datum is wrong", handling: "left", reason: "not ours" });
  const completion = says({ kind: "completion_reported", completion_report: null, tree_context: null, completion: { conclusion: "charted", checked: [], not_done: [] } });

  await openExemplarForm(page, t.baseUrl);
  await openCaseConversation(page, "chart the shoals");
  const row = (id: number) => page.getByTestId(`memory-case-row-${id}`);
  for (const id of [before, finding, completion]) await expect(row(id).getByRole("button", { name: "This entry" })).toBeVisible();
  await expect(row(before).getByRole("button", { name: "This session" })).toHaveCount(0);
  await expect(page.getByTestId("memory-case-picker").getByText("the ink is dry")).toHaveCount(0);

  const shown = page.getByTestId("memory-case");
  for (const [id, pick, text] of [[finding, "This entry", "Finding (left): the datum is wrong"], [completion, "This entry", "Completion: charted"], [completion, "This session", `case: event #${spawned}`]] as const) {
    await row(id).getByRole("button", { name: pick }).click();
    await expect(shown).toContainText(text);
    await page.getByRole("button", { name: "Pick another", exact: true }).click();
  }
  expect((await api(t.baseUrl, "GET", "/api/conversations")).json.conversations[0].unread.entries).toBe(3);
});

test("記憶ケース選択で、事例に選べる記録の無い会話は、無いと言う", async ({ boot, page }) => {
  const t = await boot();
  const work = queueWork(t, "chart the shoals");
  appendEvent(t.db, { taskId: work.id, actorId: "deckhand", origin: "worker", at: t.clock.now(), payload: { kind: "fact_recorded", name: "f1", fact: "the ink is dry" } });

  await openExemplarForm(page, t.baseUrl);
  await openCaseConversation(page, "chart the shoals");
  await expect(page.getByTestId("memory-case-picker").getByText("no entry to cite in this conversation")).toBeVisible();
});

test("記憶ケース選択の会話は workspace で絞られ、別の会話へ戻れる", async ({ boot, page }) => {
  const WORKSPACES = ["reef", "lagoon"].map((name) => ({ name, path: `/mnt/workspaces/${name}`, merge: "escalate", branch: "main", protected: false }));
  const t = await boot({ workspaceAdmin: { list: () => workspaceList(WORKSPACES) as any } as any });
  for (const [title, workspace] of [["chart the shoals", "reef"], ["paint the hull", "lagoon"]]) await loggedEntry(t, queueWork(t, title!, workspace).id, `decided: ${title}`);

  await openExemplarForm(page, t.baseUrl);
  const picker = page.getByTestId("memory-case-picker");
  await openCaseConversation(page, "chart the shoals");
  await expect(picker.getByText("decided: chart the shoals")).toBeVisible();
  await page.getByRole("button", { name: "Pick another conversation" }).click();
  await expect(picker.getByRole("button", { name: "paint the hull" })).toBeVisible();

  // form の Workspace は一覧の絞り込みの Workspace より前に出る
  await page.getByLabel("Workspace").first().selectOption("reef");
  await expect(picker.getByRole("button")).toHaveCount(1);
  await expect(picker.getByRole("button", { name: "chart the shoals" })).toBeVisible();
});

test("記憶ケース選択で、渡した異議とコミット待ちの異議が、記録ごとに状態つきで出る(issue #1102)", async ({
  boot,
  page,
}) => {
  const t = await boot();
  const work = queueWork(t, "ケース選択の異議 e2e");
  const handed = await loggedEntry(t, work.id, "渡した異議を持つ判断");
  const pending = await loggedEntry(t, work.id, "コミット待ちの異議を持つ判断");
  await object(t, handed.id, "閉じたセッションの方向コメント");
  await api(t.baseUrl, "POST", "/api/triage/close");
  await object(t, pending.id, "開いているセッションの方向コメント");

  await openExemplarForm(page, t.baseUrl);
  await openCaseConversation(page, "ケース選択の異議 e2e");

  await expect(page.getByTestId(`memory-case-row-${handed.id}`).getByText("修理へ渡し済み · 閉じたセッションの方向コメント")).toBeVisible();
  await expect(page.getByTestId(`memory-case-row-${pending.id}`).getByText("コミット待ち · 開いているセッションの方向コメント")).toBeVisible();
});

test("記憶ケース選択の memory の帰責のリンクは記憶一覧のその entry へ何度でもスクロールし、下書きもケース未選択も保つ(issue #1102)", async ({
  boot,
  page,
}) => {
  const t = await boot({ attributionClient: new FakeAttributionClient() });
  const work = await registerWork(t, "ケース選択の帰責リンク e2e");
  await t.clock.advance(HOUR);
  const decided = await loggedEntry(t, work.id, "誤ったメモに従った判断");
  const note = rememberedNote(t, "Squash before merge");
  const other = rememberedNote(t, "Rebase before merge");
  await memoryAttributedObjection(t, work.id, decided.id, [note, other]);

  await openExemplarForm(page, t.baseUrl);
  await page.getByLabel("Path").fill("habits/memory");
  await page.getByLabel("Title (English)").fill("Check the note first");

  await openCaseConversation(page, "ケース選択の帰責リンク e2e");
  const row = page.getByTestId(`memory-case-row-${decided.id}`);
  // 名指された entry ごとにリンクが出る
  await expect(row.getByRole("link", { name: `#${other}` })).toBeVisible();
  const link = row.getByRole("link", { name: `#${note}` });
  const target = page.getByTestId(`memory-entry-${note}`);
  // 2回目も効く —— 1回目の後にリンクの所へ戻り、entry が見えない状態から押し直す
  for (let i = 0; i < 2; i++) {
    await link.scrollIntoViewIfNeeded();
    await expect(target).not.toBeInViewport();
    await link.click();
    await expect(target).toBeInViewport();
  }

  await expect(page.getByTestId("memory-case-picker")).toBeVisible();
  await expect(page.getByTestId("memory-case")).toHaveCount(0);
  await expect(page.getByLabel("Path")).toHaveValue("habits/memory");
  await expect(page.getByLabel("Title (English)")).toHaveValue("Check the note first");
});
