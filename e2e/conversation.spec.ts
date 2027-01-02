import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { appendEvent, type TaskScopedPayload } from "../src/events.js";
import { projectAndPersist } from "../src/precedent.js";
import { registerQuarantine } from "../src/quarantine.js";
import { escalateTask, getTask, listChildren, placeInAnotherWorkspace, registerTask } from "../src/tasks.js";
import { FakeAttributionClient } from "../tests/fakes.js";
import { api, completedWork, conversationEntry, HUMAN_WEBUI, handOver, markPickedUp, memoryAttributedObjection, object, QUIET_EXIT, queueWork, recordedSession, registerQuestion, rememberedNote, type Tidepool, toolCall, WORKER_SPAWNED } from "../tests/harness.js";
import { expect, test, touchSender } from "./fixtures.js";

// 会話の画面(#5677 / ADR 0552)。会話の中身は tests/conversations.test.ts、発言のまとめ方と、どこまで表示済みと言えるかの規則は
// tests/conversation-messages.test.ts が言う。ここは、画面に出た所までが既読になることと、押して異議を打つことだけを見る。

const PHONE = { width: 390, height: 844 };
const says = (t: Tidepool, taskId: string, payload: TaskScopedPayload, actorId = "deckhand") =>
  appendEvent(t.db, { taskId, actorId, origin: actorId === "human" ? "webui" : "worker", at: t.clock.now(), payload });
const decides = (t: Tidepool, taskId: string, what: string, why = "because") => says(t, taskId, { kind: "decision_logged", decision: { decision: what, why } });
const completes = (t: Tidepool, taskId: string, completion: { conclusion: string; checked: Array<{ check: string; confidence?: "high" }>; not_done: string[] }, actorId?: string) =>
  says(t, taskId, { kind: "completion_reported", completion }, actorId);
const finds = (t: Tidepool, taskId: string, finding: string, handling: "repair" | "left", more = {}) => says(t, taskId, { kind: "finding_recorded", finding, handling, reason: "because", ...more });
const displayed = (t: Tidepool, ids: number[]) => api(t.baseUrl, "POST", "/api/triage/displayed", { entry_ids: ids });
/** まだ未読の記録の id。 */
const unread = async (t: Tidepool, taskId: string): Promise<number[]> =>
  (await api(t.baseUrl, "GET", `/api/conversations/${taskId}`)).json.entries.filter((entry: any) => entry.unread).map(({ id }: any) => id);

/** board へ移る —— task の詳細から開く。 */
async function gotoBoard(page: Page, t: Tidepool) {
  await page.setViewportSize(PHONE);
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Board" }).click();
  await expect(page.getByText("progress overview")).toBeVisible();
}
/** 盤面の card から task の詳細を開き、そこから会話を開く。 */
async function openFromBoard(page: Page, title: string) {
  await page.getByText(title).click();
  await page.getByRole("button", { name: "会話を開く" }).click();
  await expect(conversation(page)).toBeVisible();
}
const conversation = (page: Page) => page.getByTestId("conversation");
const scrolled = (page: Page) => page.getByTestId("conversation-entries");
const panel = (page: Page) => page.getByTestId("conversation-panel");
const line = (page: Page) => page.getByText("ここから未読");

test("会話は未読の線から開き、画面に出た所までが既読になり、閉じて開き直すと続きに線が出る。線は開いている間は動かない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const ids = Array.from({ length: 16 }, (_, i) => decides(t, root, `decision ${i + 1}.`, "a reason that takes a few lines on a phone. ".repeat(4)));
  await displayed(t, ids.slice(0, 5));

  await openFromBoard(page, "chart the shoals");
  const opened = scrolled(page);
  await expect(line(page)).toBeInViewport();
  await expect(opened.getByText("decision 6.")).toBeInViewport();
  await expect(opened.getByText("decision 1.")).not.toBeInViewport();
  await expect.poll(async () => (await unread(t, root))[0]).toBeGreaterThan(ids[5]!);
  const left = await unread(t, root);
  expect(left).toContain(ids[15]);
  // 読み進めても、線は開いた時の所にある
  await opened.evaluate((el) => el.scrollBy(0, 300));
  await expect.poll(async () => (await unread(t, root)).length).toBeLessThan(left.length);
  const order = await opened.evaluate((el) => el.textContent!);
  expect(order.indexOf("decision 5.")).toBeLessThan(order.indexOf("ここから未読"));
  expect(order.indexOf("ここから未読")).toBeLessThan(order.indexOf("decision 6."));

  const [next] = await unread(t, root);
  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await expect(conversation(page)).toHaveCount(0);
  await page.getByRole("button", { name: "会話を開く" }).click();
  await expect(line(page)).toBeInViewport();
  const reopened = await opened.evaluate((el) => el.textContent!);
  const at = reopened.indexOf("ここから未読");
  expect([reopened.indexOf(`decision ${ids.indexOf(next!)}.`) < at, at < reopened.indexOf(`decision ${ids.indexOf(next!) + 1}.`)]).toEqual([true, true]);
});

test("根拠の判明で始まる session が未読なら、線は書いた人の上に出て、書いた人と判明が見える所から開く", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  await displayed(t, [decides(t, root, "skip the wreck", TALL)]);
  const basis = appendEvent(t.db, { taskId: root, actorId: "surveyor", origin: "worker", at: t.clock.now(), payload: { kind: "fact_recorded", fact: "the pilots read low water" } });
  says(t, root, { kind: "decision_logged", decision: { decision: "use low water", why: TALL, based_on: [basis] } }, "surveyor");

  await openFromBoard(page, "chart the shoals");
  await expect(line(page)).toBeInViewport();
  await expect(scrolled(page).getByText("surveyor")).toBeInViewport();
  await expect(scrolled(page).getByText("the pilots read low water")).toBeInViewport();
  const text = await scrolled(page).evaluate((el) => el.textContent!);
  expect(text.indexOf("ここから未読")).toBeLessThan(text.indexOf("surveyor"));
});

/** 表示済みの報告を送った順に記録する。 */
function reports(page: Page): number[][] {
  const sent: number[][] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/triage/displayed")) sent.push(request.postDataJSON().entry_ids);
  });
  return sent;
}
/** scroll の後の描画まで待つ —— 「報告しない」を確かめる前に、報告する機会を通す。 */
const settle = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
const TALL = "one line of a long record.\n".repeat(60);

test("画面が消えている間に出た発言は既読にならず、戻った時に見えているものが既読になる", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const only = decides(t, root, "use low water");
  const sent = reports(page);
  await page.evaluate(() => Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" }));

  await openFromBoard(page, "chart the shoals");
  await expect(conversation(page).getByText("use low water")).toBeInViewport();
  await settle(page);
  expect(sent).toEqual([]);

  await setVisibility(page, "visible");
  await expect.poll(() => unread(t, root)).toEqual([]);
  expect(sent).toEqual([[only]]);
});

test("画面より高い発言は、終わりが見えた時に既読になる", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const tall = decides(t, root, "use low water", TALL);
  const sent = reports(page);

  await openFromBoard(page, "chart the shoals");
  await expect(conversation(page).getByText("use low water")).toBeInViewport();
  await scrolled(page).evaluate((el) => el.scrollBy(0, 400));
  await settle(page);
  expect(sent).toEqual([]);

  await scrolled(page).evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect.poll(() => unread(t, root)).toEqual([]);
  expect(sent).toEqual([[tall]]);
});

test("指摘は1件ずつ既読になり、扱いの順に先に出た指摘が、まだ出ていない指摘を既読にしない。途中まで読んだ指摘の中に線が出る", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "review the chart");
  await gotoBoard(page, t);
  // 画面の順は datum、buoy、legend
  finds(t, root, "the datum is wrong", "repair");
  const tall = finds(t, root, "the legend is old", "left", { reason: TALL });
  const last = finds(t, root, "one buoy is gone", "repair");

  await openFromBoard(page, "review the chart");
  await expect(page.getByTestId("findings")).toHaveCount(1);
  await expect(conversation(page).getByText("one buoy is gone")).toBeInViewport();
  await expect.poll(() => unread(t, root)).toEqual([tall, last]);

  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await page.getByRole("button", { name: "会話を開く" }).click();
  await expect(line(page)).toBeInViewport();
  expect((await page.getByTestId("findings").innerText()).split("\n").filter((text) => /datum|ここから|buoy|legend/.test(text))).toEqual([
    "the datum is wrong", "ここから未読", "one buoy is gone", "the legend is old",
  ]);
  const sent = reports(page);
  await scrolled(page).evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect.poll(() => unread(t, root)).toEqual([]);
  expect(new Set(sent.flat())).toEqual(new Set([tall, last]));
});

test("届かなかった表示済みの報告は、後の報告と一緒に送り直す。先の記録を抜いた報告は送らない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const first = decides(t, root, "use low water");
  const tall = decides(t, root, "skip the wreck", TALL);
  const sent = reports(page);
  // 先の記録だけの報告は、いつまでも届かない
  await page.route("**/api/triage/displayed", (route) => (route.request().postDataJSON().entry_ids.includes(tall) ? route.continue() : route.abort()));

  await openFromBoard(page, "chart the shoals");
  await expect.poll(() => sent[0]).toEqual([first]);
  await scrolled(page).evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect.poll(() => unread(t, root)).toEqual([]);
  expect(sent.at(-1)).toEqual([first, tall]);
});

test("異議の後の読み直しで届いた記録も、画面に出れば既読になる。線は動かない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  decides(t, root, "use low water");
  await openFromBoard(page, "chart the shoals");
  await expect.poll(() => unread(t, root)).toEqual([]);
  decides(t, root, "skip the wreck");

  await conversation(page).getByRole("button", { name: "use low water" }).click();
  await panel(page).getByRole("textbox", { name: "異議" }).fill("use mean water");
  await panel(page).getByRole("button", { name: "異議を送る" }).click();
  await expect(conversation(page).getByText("skip the wreck")).toBeInViewport();
  await expect.poll(() => unread(t, root)).toEqual([]);
  const text = await scrolled(page).evaluate((el) => el.textContent!);
  expect(text.indexOf("ここから未読")).toBeLessThan(text.indexOf("use low water"));
});

test("発言を押すと元の記録と最初は出さない欄が開き、決定・指摘の1件・完了・1行の行に異議を打てる。打って読み直しても線は動かない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "review the chart");
  await gotoBoard(page, t);
  says(t, root, {
    kind: "decision_logged",
    decision: { decision: "use low water", why: "the pilots do", caution: "the old charts differ", rejected: [{ option: "mean water", why: "nobody reads it" }] },
  });
  finds(t, root, "the datum is wrong", "repair", { repair_instruction: "correct the datum in the legend" });
  finds(t, root, "one buoy is gone", "left");
  completes(t, root, { conclusion: "charted", checked: [{ check: "sounded twice", confidence: "high" }, { check: "asked the pilots" }], not_done: ["the north channel"] });
  says(t, root, { kind: "premise_breached", line: "there is one channel", based_on_decision: 1 });
  // commit の題を読む repo の無い盤面なので、題だけ差し込む
  await page.route(`**/api/conversations/${root}`, async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, entries: body.entries.map((entry: any) => (entry.kind === "completion" ? { ...entry, commits: ["Chart the shoals"] } : entry)) } });
  });

  await openFromBoard(page, "review the chart");
  for (const text of ["the pilots do", "the old charts differ", "the north channel", "確かめたこと 2件", "退けた案 1"]) await expect(conversation(page).getByText(text)).toBeVisible();
  for (const text of ["mean water", "sounded twice", "Chart the shoals", "correct the datum"]) await expect(conversation(page).getByText(text)).toHaveCount(0);

  const objecting: Array<[string, string[]]> = [
    ["use low water", ["mean water — nobody reads it"]],
    ["the datum is wrong", ["correct the datum in the legend"]],
    ["charted", ["sounded twice(確信度: high)", "asked the pilots", "Chart the shoals"]],
    ["there is one channel", []],
  ];
  for (const [i, [text, opens]] of objecting.entries()) {
    await conversation(page).getByRole("button", { name: text }).focus();
    await page.keyboard.press(i % 2 === 0 ? "Enter" : "Space");
    await expect(panel(page).getByText(text, { exact: true })).toBeVisible();
    for (const more of opens) await expect(panel(page).getByText(more, { exact: true })).toBeVisible();
    await panel(page).getByRole("textbox", { name: "異議" }).fill(`redo: ${text}`);
    await panel(page).getByRole("button", { name: "異議を送る" }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(conversation(page).getByText(`異議: 修理へ渡す前 · redo: ${text}`)).toBeVisible();
  }
  await expect(conversation(page).getByText(/^異議/)).toHaveCount(4);
  await expect(line(page)).toBeVisible();
  const text = await scrolled(page).evaluate((el) => el.textContent!);
  expect(text.indexOf("ここから未読")).toBeLessThan(text.indexOf("use low water"));
});

test("指摘への答えは、扱いごとに分けた1つの発言に、元の指摘の文と理由を並べ、新しい指摘はその後の別の発言に出る。元の指摘の文を押すとその指摘へ飛び、修理への指示は1枚に畳まれ、1件に異議を打てる(ADR 0557 決定5)", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "review the chart");
  await gotoBoard(page, t);
  const answers = (answered: number, handling: "repair" | "fixed", more = {}) => says(t, root, { kind: "finding_answered", answered, handling, reason: "because", ...more });
  const datum = finds(t, root, "the datum is wrong", "repair");
  const buoy = finds(t, root, "one buoy is gone", "repair");
  completes(t, root, { conclusion: "looked once", checked: [], not_done: [TALL] });
  says(t, root, { kind: "decision_logged", line: "the pilots looked" }, "human");
  answers(datum, "fixed", { reason: "the legend names it" });
  answers(buoy, "repair", { reason: "it is drawn on the wrong side", repair_instruction: "draw it to the north" });
  finds(t, root, "the repair hid a wreck", "left");

  await openFromBoard(page, "review the chart");
  const message = page.getByTestId("finding-answers");
  await expect(message).toHaveCount(1);
  const shown = (text: string) => text.split("\n").filter((row) => /datum|legend|buoy|drawn|north|wreck/.test(row));
  expect(shown(await message.innerText())).toEqual(["one buoy is gone ↑", "it is drawn on the wrong side", "the datum is wrong ↑", "the legend names it"]);
  await expect(message.locator("xpath=following::*[@data-testid='findings']")).toContainText("the repair hid a wreck");

  const original = page.getByTestId("findings").first().getByRole("button", { name: "one buoy is gone" });
  await message.scrollIntoViewIfNeeded();
  await expect(original).not.toBeInViewport();
  await message.getByRole("button", { name: "one buoy is gone" }).click();
  await expect(original).toBeInViewport();
  await expect(original).toBeFocused();

  await message.getByRole("button", { name: "it is drawn on the wrong side" }).click();
  await expect(panel(page).getByText("draw it to the north")).toBeVisible();
  await expect(panel(page).getByText("one buoy is gone")).toBeVisible();
  await panel(page).getByRole("textbox", { name: "異議" }).fill("leave it where it is");
  await panel(page).getByRole("button", { name: "異議を送る" }).click();
  await expect(message.getByText("異議: 修理へ渡す前 · leave it where it is")).toBeVisible();
  await expect.poll(() => unread(t, root)).toEqual([]);
});

test("異議が断られたら、打った文を残して断った理由を出す。1枚を閉じても、会話ごと閉じても、文は残る", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  decides(t, root, "use low water");
  await page.route("**/api/triage/objection", (route) => route.fulfill({ status: 409, json: { error: "object to the root's entries instead" } }));

  await openFromBoard(page, "chart the shoals");
  const pressed = conversation(page).getByRole("button", { name: "use low water" });
  await pressed.click();
  const input = panel(page).getByRole("textbox", { name: "異議" });
  await input.fill("use mean water");
  await panel(page).getByRole("button", { name: "異議を送る" }).click();
  await expect(panel(page).getByRole("alert")).toHaveText("object to the root's entries instead");
  await expect(input).toHaveValue("use mean water");

  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect(pressed).toBeFocused();
  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await page.getByRole("button", { name: "会話を開く" }).click();
  await pressed.click();
  await expect(input).toHaveValue("use mean water");
});

test("異議を送っている間は、1枚も会話も閉じられず、断られた理由が必ず見える", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  decides(t, root, "use low water");
  let refuse = () => {};
  const held = new Promise<void>((done) => { refuse = done; });
  await page.route("**/api/triage/objection", async (route) => {
    await held;
    await route.fulfill({ status: 409, json: { error: "object to the root's entries instead" } });
  });

  await openFromBoard(page, "chart the shoals");
  await conversation(page).getByRole("button", { name: "use low water" }).click();
  await panel(page).getByRole("textbox", { name: "異議" }).fill("use mean water");
  await panel(page).getByRole("button", { name: "異議を送る" }).click();
  await expect(panel(page).getByRole("button", { name: "異議を送る" })).toBeDisabled();
  await expect(panel(page).getByRole("button", { name: "閉じる" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  // 下の会話の「会話を閉じる」には focus も届かない
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
  }
  await expect(panel(page)).toBeVisible();

  refuse();
  await expect(panel(page).getByRole("alert")).toHaveText("object to the root's entries instead");
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
});

test("同じ記録への異議は全部が箇条書きで残り、uncertain の帰責はまだ決まっていないと出る。異議の帯を押しても1枚は開かない", async ({ boot, page }) => {
  const t = await boot({ attributionClient: new FakeAttributionClient() });
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const decided = decides(t, root, "use low water");
  for (const comment of ["use mean water", "and say why"]) await object(t, decided, comment);
  await handOver(t);

  await openFromBoard(page, "chart the shoals");
  const comments = conversation(page).getByText("- 修理へ渡し済み · use mean water");
  await expect(comments).toContainText("- 修理へ渡し済み · and say why");
  await expect(conversation(page).getByText("cause: not yet determined (uncertain)")).toBeVisible();
  await comments.click();
  await expect(panel(page)).toHaveCount(0);
});

// 幅と行の位置は CSS の効き目なので、ここでしか測れない。実運用に近い4桁の id を10件名指し、約200字の evidence を付ける(#1113 / #1683)
for (const again of [false, true]) {
  test(`スマホの幅で、memory の帰責は異議の下の行に置かれ、#id は途中で割れず、帯は本文と同じ幅になる(修理へ渡す前の異議${again ? "あり" : "なし"})`, async ({ boot, page }) => {
    const t = await boot();
    const { id: root } = queueWork(t, "chart the shoals");
    await gotoBoard(page, t);
    const decided = decides(t, root, "use low water");
    const named = Array.from({ length: 10 }, (_, i) => 1004 + i);
    await memoryAttributedObjection(t, root, decided, named, "followed the stale note about squashing ".repeat(5).trim());
    // 渡した異議の後にもう1つ打つと、帰責は渡す前の帯に付く
    if (again) await object(t, decided, "use mean water");

    await openFromBoard(page, "chart the shoals");
    const comment = conversation(page).getByText(again ? "修理へ渡す前 · use mean water" : "そのメモが間違っています");
    const links = conversation(page).getByRole("link");
    await expect(links).toHaveCount(named.length);
    expect(await links.evaluateAll((els) => els.map((el) => el.getClientRects().length))).toEqual(named.map(() => 1));
    const box = async (of: Locator) => (await of.boundingBox())!;
    const [said, cause] = [await box(comment), await box(conversation(page).getByText("cause: memory"))];
    expect(cause.y).toBeGreaterThanOrEqual(said.y + said.height);
    const [band, body] = [await box(comment.locator("..")), await box(conversation(page).getByRole("button", { name: "use low water" }))];
    expect([band.x, band.width]).toEqual([body.x, body.width]);
  });
}

test("取りやめた task への異議は、渡した後に修理なしと出る", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const { id: child } = registerTask(t.db, { type: "work", title: "drop it", purpose: "p", completion_criteria: "c", parent_id: root }, t.clock.now(), ...HUMAN_WEBUI);
  await gotoBoard(page, t);
  const dropped = decides(t, child, "use red");
  await api(t.baseUrl, "POST", `/api/tasks/${child}/cancel`, {});
  await object(t, dropped, "use blue");
  await handOver(t);

  await openFromBoard(page, "chart the shoals");
  await expect(conversation(page).getByText("修理なし · use blue")).toBeVisible();
});

test("別の workspace に置いた根の会話へ、置かれた側から元の会話へ移れる", async ({ boot, page }) => {
  const t = await boot();
  const root = queueWork(t, "chart the shoals", "reef");
  const placed = placeInAnotherWorkspace(t.db, root, { reason: "the light is theirs", root: { title: "move the light", purpose: "p", completion_criteria: "c", workspace: "lagoon" } }, t.clock.now(), "webui");
  await gotoBoard(page, t);
  decides(t, root.id, "use low water");
  decides(t, placed.id, "move it north");

  await openFromBoard(page, "chart the shoals");
  await conversation(page).getByRole("button", { name: "move the light" }).click();
  await expect(conversation(page).getByText("move it north")).toBeVisible();
  await expect(conversation(page).getByText("use low water")).toHaveCount(0);
  await conversation(page).getByRole("button", { name: "chart the shoals" }).click();
  await expect(conversation(page).getByText("use low water")).toBeVisible();
});

test("決定が基づく判明だけが最初から見え、ほかは人間が書いたものも畳まれる。判明・質問・回答・着地の結果に異議の入力は無い", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const basis = says(t, root, { kind: "fact_recorded", name: "f1", fact: "the pilots read low water" });
  says(t, root, { kind: "fact_recorded", name: "f2", fact: "the ink is dry" });
  says(t, root, { kind: "decision_logged", decision: { decision: "use low water", why: "the pilots do", based_on: [basis] } });
  registerQuestion(t, { title: "which colour?", purpose: "two inks are left", completion_criteria: "c", parent_id: root, question: [{ title: "which colour?", options: ["red", "blue"], recommendation: "red" }] });
  const asked = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((row: any) => row.type === "question").id;
  await api(t.baseUrl, "POST", `/api/tasks/${asked}/answer`, { answers: ["blue"], comment: "red fades" });
  says(t, root, { kind: "fact_recorded", name: "f3", fact: "one chart is missing", answers: ["known_issues"] }, "human");
  says(t, root, { kind: "nothing_to_land", base: "main", landed_tip: "t" }, "human");

  await openFromBoard(page, "chart the shoals");
  const opened = conversation(page);
  await expect(opened.getByText("the pilots read low water")).toBeVisible();
  const folded = opened.getByText("判明 1");
  await expect(folded).toHaveCount(2);
  for (const [i, fact] of ["the ink is dry", "one chart is missing"].entries()) {
    await expect(opened.getByText(fact)).toBeHidden();
    await folded.nth(i).click();
    await expect(opened.getByText(fact)).toBeVisible();
  }
  await expect(opened.getByText("known_issues")).toBeVisible();

  for (const [text, opens] of [["the pilots read low water", "the pilots read low water"], ["which colour?", "two inks are left"], ["one chart is missing", "known_issues"]]) {
    await opened.getByRole("button", { name: text }).click();
    await expect(panel(page).getByText(opens!)).toBeVisible();
    await expect(panel(page).getByRole("textbox")).toHaveCount(0);
    await panel(page).getByRole("button", { name: "閉じる" }).click();
  }
  for (const text of ["blue", "red fades", "着地するものなし"]) await expect(opened.getByText(text).last()).toBeVisible();
  await expect(opened.getByRole("button", { name: /red fades|着地するものなし/ })).toHaveCount(0);
});

test("帰責の結果と根拠、記憶へのリンク、許可リストの拒否、修理が立たないことの予告が見える。リンクは押下面の外にあり、その記憶へ移る", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const wrong = decides(t, root, "follow the old note");
  const note = rememberedNote(t, "Squash before merge");
  await memoryAttributedObjection(t, root, wrong, [note], "the note named the wrong datum");
  says(t, root, {
    kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: 0, output_closed: true, usage: null,
    allowlist_refusals: { command: [{ subject: "gh issue view 5105" }], domain: null, board_sandbox: [{ subject: "cdn.example", count: 3 }], board_sandbox_cut: true },
  });
  completes(t, root, { conclusion: "charted", checked: [], not_done: [] });
  const noRepair = decides(t, root, "stop here");
  await page.route(`**/api/conversations/${root}`, async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, entries: body.entries.map((entry: any) => (entry.id === noRepair ? { ...entry, no_work_repair: true } : entry)) } });
  });

  await openFromBoard(page, "chart the shoals");
  const opened = conversation(page);
  await expect(opened.getByText("修理へ渡し済み")).toBeVisible();
  await expect(opened.getByText("cause: memory")).toBeVisible();
  await expect(opened.getByText("the note named the wrong datum")).toBeVisible();
  for (const line of ["gh issue view 5105 ×1", "通信先（worker の sandbox）：観測していません", "通信先（盤面の sandbox）：cdn.example ×3（数が多く、記録しなかった通信先もあります）"]) {
    await expect(opened.getByTestId("allowlist-refusals")).toContainText(line);
  }
  const link = opened.getByRole("link", { name: `#${note}` });
  await expect(opened.getByRole("button").filter({ has: link })).toHaveCount(0);

  await opened.getByRole("button", { name: "stop here" }).click();
  await expect(panel(page).getByText("修理は立ちません")).toBeVisible();
  await panel(page).getByRole("button", { name: "閉じる" }).click();
  await opened.getByRole("button", { name: "follow the old note" }).click();
  await expect(panel(page).getByText("修理は立ちません")).toHaveCount(0);
  await panel(page).getByRole("button", { name: "閉じる" }).click();

  await link.click();
  await expect(conversation(page)).toHaveCount(0);
  await expect(page.getByTestId(`memory-entry-${note}`)).toBeInViewport();
});

test("盤面の sandbox で何も拒まれなかった task でも、観測していない通信先は worker の sandbox のものだと分かる", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  says(t, root, {
    kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: 0, output_closed: true, usage: null,
    allowlist_refusals: { command: [{ subject: "gh issue view 5105" }], domain: null, board_sandbox: [] },
  });
  completes(t, root, { conclusion: "charted", checked: [], not_done: [] });
  await gotoBoard(page, t);
  await openFromBoard(page, "chart the shoals");
  await expect(conversation(page).getByTestId("allowlist-refusals")).toHaveText("許可リストで拒まれた操作コマンド：gh issue view 5105 ×1通信先（worker の sandbox）：観測していません");
});

/** 着地の question を、task を名指して立てる。 */
const landQuestion = (t: Tidepool, taskId: string) =>
  registerQuestion(t, {
    title: "land it?", purpose: "the branch waits", completion_criteria: "c", question: [{ title: "land it?", options: ["merge", "hold"], recommendation: "hold" }],
    question_kind: { kind: "local_merge", task_id: taskId, tip: null },
  });

test("根に属する質問のカードから会話が開き、閉じると答えの下書きと triage の段が元のまま残る。どの根にも属さない質問には出ない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const asked = registerQuestion(t, { title: "which colour?", purpose: "two inks are left", completion_criteria: "c", parent_id: root, question: [{ title: "which colour?", options: ["red", "blue"], recommendation: "red" }] });
  const landing = landQuestion(t, root);
  registerQuarantine(t.db, "ghVersion", null, "gh is too old", t.clock.now());
  decides(t, root, "use low water");
  finds(t, root, "one buoy is gone", "left");
  await page.setViewportSize(PHONE);
  await page.goto(t.baseUrl);

  await expect(page.getByTestId(/^question-card-/)).toHaveCount(2);
  await expect(page.getByRole("button", { name: "会話を開く" })).toHaveCount(1);
  const askedCard = page.getByTestId(`question-card-${asked.id}`);
  await askedCard.getByPlaceholder("why").fill("red fades");
  await askedCard.getByRole("button", { name: "会話を開く" }).click();
  await expect(conversation(page).getByText("use low water")).toBeVisible();
  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await expect(askedCard.getByPlaceholder("why")).toHaveValue("red fades");

  await page.getByRole("button", { name: /^Conversations/ }).click();
  await page.getByRole("button", { name: "Merge decisions" }).click();
  await page.getByTestId(`question-card-${landing.id}`).getByRole("button", { name: "会話を開く" }).click();
  for (const text of ["use low water", "one buoy is gone"]) {
    await conversation(page).getByRole("button", { name: text }).click();
    await panel(page).getByRole("textbox", { name: "異議" }).fill(`not: ${text}`);
    await panel(page).getByRole("button", { name: "異議を送る" }).click();
    await expect(conversation(page).getByText(`修理へ渡す前 · not: ${text}`)).toBeVisible();
  }
  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await expect(page.getByText("3 / 5 — merge decisions")).toBeVisible();
});

test("何件か打った異議を「修理へ渡す」でまとめて渡すと、状態が変わり、答えの全部へ飛べる。畳まれた判明の答えは、畳みが開く。断られたら理由を出してやり直せる", async ({ boot, page }) => {
  const t = await boot({ attributionClient: new FakeAttributionClient() });
  const { id: root } = queueWork(t, "chart the shoals");
  markPickedUp(t.db, root, t.clock.now()); // 担い手の居ない修理は宛先の質問になる
  await gotoBoard(page, t);
  const decided = decides(t, root, "use low water");
  finds(t, root, "one buoy is gone", "left");
  await openFromBoard(page, "chart the shoals");
  const opened = conversation(page);
  const press = opened.getByRole("button", { name: /^修理へ渡す/ });
  await expect(press).toHaveCount(0);
  for (const [text, comment] of [["use low water", "use mean water, and say which datum"], ["one buoy is gone", "chart it anyway"]] as const) {
    await opened.getByRole("button", { name: text }).click();
    await panel(page).getByRole("textbox", { name: "異議" }).fill(comment);
    await panel(page).getByRole("button", { name: "異議を送る" }).click();
    await expect(opened.getByText(`修理へ渡す前 · ${comment}`)).toBeVisible();
  }

  await page.route("**/hand-over", (route) => route.fulfill({ status: 503, json: { error: "the registry cannot be read" } }));
  await expect(press).toHaveText("修理へ渡す(2件)");
  await press.click();
  await expect(opened.getByRole("alert")).toHaveText("the registry cannot be read");
  await page.unroute("**/hand-over");
  // 別の画面が渡している間は、盤面は渡す前のまま 0 件と答える
  await page.route("**/hand-over", (route) => route.fulfill({ json: { handed: 0 } }));
  await press.click();
  await expect(opened.getByText("すでに修理へ渡しているところです")).toBeVisible();
  await page.unroute("**/hand-over");
  await press.click();

  for (const comment of ["use mean water", "chart it anyway"]) await expect(opened.getByText(`修理へ渡し済み · ${comment}`)).toBeVisible();
  await expect(press).toHaveCount(0);
  await expect(opened.getByRole("alert")).toHaveCount(0);

  const { objections } = conversationEntry(t.db, decided);
  const repair = listChildren(t.db, root).find(({ type }) => type === "work")!;
  const answers = [`objection_${objections[0]!.id}`];
  says(t, repair.id, { kind: "fact_recorded", fact: "the legend names no datum", answers });
  says(t, repair.id, { kind: "decision_logged", decision: { decision: "switch to mean water", why: TALL, amends: decided, answers } });
  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await page.getByRole("button", { name: "会話を開く" }).click();

  await expect(opened.locator("s")).toHaveText(["use low water"]);
  await opened.getByRole("button", { name: "異議への答え 1 へ" }).click();
  await expect(opened.getByText("the legend names no datum")).toBeInViewport();
  await opened.getByRole("button", { name: "異議への答え 2 へ" }).click();
  await expect(opened.getByRole("button", { name: "switch to mean water" })).toBeFocused();
  await expect(opened.getByText("switch to mean water")).toBeInViewport();
});

test("1問だけの画面からも会話が開き、閉じると答えの下書きが残る。答えを受けない着地の質問と、答え終えた質問からも開く", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const asked = registerQuestion(t, { title: "which colour?", purpose: "two inks are left", completion_criteria: "c", parent_id: root, question: [{ title: "which colour?", options: ["red", "blue"], recommendation: "red" }] });
  const landing = landQuestion(t, root);
  decides(t, root, "use low water");

  await page.goto(`${t.baseUrl}/?question=${asked.id}`);
  await page.getByPlaceholder("why").fill("red fades");
  await page.getByRole("button", { name: "会話を開く" }).click();
  await expect(conversation(page).getByText("use low water")).toBeVisible();
  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await expect(page.getByPlaceholder("why")).toHaveValue("red fades");

  await api(t.baseUrl, "POST", `/api/tasks/${asked.id}/answer`, { answers: ["red"] });
  for (const { id } of [landing, asked]) {
    await page.goto(`${t.baseUrl}/?question=${id}`);
    await expect(page.getByRole("button", { name: "Open board" })).toBeVisible();
    await page.getByRole("button", { name: "会話を開く" }).click();
    await expect(conversation(page).getByText("use low water")).toBeVisible();
  }
});

test("決着した task の card も詳細を開き、そこから会話が開く", async ({ boot, page }) => {
  const t = await boot();
  // 完了時レビューが残るので、done の根が盤面に残る
  const done = completedWork(t.db, t.clock.now(), "deckhand");
  await gotoBoard(page, t);

  await page.getByTitle(done.id).first().click();
  await page.getByRole("button", { name: "会話を開く" }).click();
  await expect(conversation(page).getByText("完了", { exact: true })).toBeVisible();
});

test("改行とインデントのある文は、そのままの形で出る(issue #230)", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const lines = "two datums\n\n  low water\n  mean water";
  says(t, root, { kind: "decision_logged", line: lines });

  await openFromBoard(page, "chart the shoals");
  expect(await conversation(page).getByText("two datums").innerText()).toBe(lines);
});

test("スマホの幅で、空白の無い長い文が入っても、会話も開いた1枚も横にはみ出さない", async ({ boot, page }) => {
  const t = await boot();
  const long = "x".repeat(200);
  const { id: root } = queueWork(t, `chart ${long}`);
  await gotoBoard(page, t);
  const note = rememberedNote(t, "Squash before merge");
  says(t, root, { kind: "decision_logged", decision: { decision: `decide ${long}`, why: long, caution: long, rejected: [{ option: long, why: long }] } });
  const objected = decides(t, root, "objected", long);
  // 渡した異議と渡す前の異議の、両方の帯に長い文を入れる
  await object(t, objected, long);
  await memoryAttributedObjection(t, root, objected, [note], long);
  await object(t, objected, long);
  finds(t, root, `find ${long}`, "repair", { where: long, repair_instruction: long });
  completes(t, root, { conclusion: `conclude ${long}`, checked: [{ check: long }], not_done: [long] });
  registerQuestion(t, { title: `ask ${long}`, purpose: long, completion_criteria: "c", parent_id: root, question: [{ title: long, options: [long, "no"], recommendation: long }] });
  says(t, root, { kind: "pr_merged", pr_number: 1, head: "h" }, "human");

  await openFromBoard(page, `chart ${long}`);
  const overflows = (el: Element) => [el, ...el.querySelectorAll("*")].filter((inner) => inner.getBoundingClientRect().right > document.documentElement.clientWidth || (getComputedStyle(inner).overflowX === "auto" && inner.scrollWidth > inner.clientWidth)).length;
  expect(await conversation(page).evaluate(overflows)).toBe(0);
  for (const pressed of ["decide", "find", "conclude", "ask"]) {
    await conversation(page).getByRole("button", { name: pressed }).click();
    await expect(panel(page)).toBeVisible();
    expect(await conversation(page).evaluate(overflows)).toBe(0);
    await panel(page).getByRole("button", { name: "閉じる" }).click();
  }
});

test("畳みを開くと、ほかの判明と、番号つきのメモと、操作が起きた順に並ぶ。長い引数は押すと全部出る。決定を開くと、指しているメモが読める", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const command = `sound the channel ${"again and ".repeat(20)}\nthen stop`;
  recordedSession(t.db, root, t.clock.now(), t.dir, [{ note: "Which datum?" }, { tool: "Bash", input: { command } }, { note: "Low water, says the pilot." }, { tool: "Read", input: { file_path: "missing.txt" }, failed: true }, { tool: "Grep", input: { pattern: "datum" } }], {
    during: ([, answered]) => {
      says(t, root, { kind: "fact_recorded", fact: "the ink is dry" });
      says(t, root, { kind: "decision_logged", decision: { decision: "use low water", why: "the pilots do", notes: [answered!] } });
    },
  });

  await openFromBoard(page, "chart the shoals");
  const fold = conversation(page).getByTestId("session-fold");
  await expect(fold).toHaveCount(1);
  await expect(fold.getByText("Which datum?")).toHaveCount(0);
  await fold.getByText("判明 1 · メモ 2 · 操作 3").click();
  for (const shown of ["the ink is dry", "Which datum?"]) await expect(fold.getByText(shown)).toBeVisible();
  const text = (await fold.innerText()).replaceAll("\n", " ");
  const order = ["the ink is dry", "メモ 1Which datum?", "Bash sound the channel", "メモ 2Low water, says the pilot.", "失敗 Read missing.txt", "Grep(引数の記録なし)"].map((part) => text.indexOf(part));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order).not.toContain(-1);
  const operation = fold.getByRole("button", { name: "sound the channel" });
  const height = async () => (await operation.boundingBox())!.height;
  const one = await height();
  await operation.click();
  expect(await height()).toBeGreaterThan(one * 2);

  await conversation(page).getByRole("button", { name: "use low water" }).click();
  await expect(panel(page).getByText("メモ 2")).toBeVisible();
  await expect(panel(page).getByText("Low water, says the pilot.")).toBeVisible();
  await expect(panel(page).getByText("Which datum?")).toHaveCount(0);
});

test("後の決定が改めた決定は、決めたことの文にだけ取消線が引かれ、改めた決定へ飛べて、元の決定へ戻れる", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const first = says(t, root, { kind: "decision_logged", line: "use red" });
  for (const what of ["use blue", "use black"]) says(t, root, { kind: "decision_logged", decision: { decision: what, why: TALL, amends: first } });

  await openFromBoard(page, "chart the shoals");
  const opened = conversation(page);
  await expect(opened.locator("s")).toHaveText(["use red"]);
  await opened.getByRole("button", { name: "改めた決定 2 へ" }).click();
  await expect(opened.getByRole("button", { name: "use black" })).toBeFocused();
  await expect(opened.getByText("use black")).toBeInViewport();
  await opened.getByRole("button", { name: "元の決定へ" }).last().click();
  await expect(opened.getByRole("button", { name: "use red" })).toBeFocused();
  await expect(panel(page)).toHaveCount(0);
});

test("門を通らなかった完了と、完了の後に盤面が戻した file が、その完了の発言に出る", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  completes(t, root, { conclusion: "first try", checked: [], not_done: [] });
  says(t, root, { kind: "task_picked_up" });
  const passed = completes(t, root, { conclusion: "charted", checked: [], not_done: [] });
  says(t, root, { kind: "instruction_reverted", commit: "c1", paths: ["AGENTS.md", "docs/rules.md"], question_id: "q" });
  await page.route(`**/api/conversations/${root}`, async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, entries: body.entries.map((entry: any) => (entry.id === passed ? { ...entry, passed_completion: true } : entry)) } });
  });

  await openFromBoard(page, "chart the shoals");
  const stopped = conversation(page).getByRole("button", { name: "first try" });
  const done = conversation(page).getByRole("button", { name: "charted" });
  await expect(stopped).toContainText("完了の門を通っていません");
  await expect(stopped).not.toContainText("戻した file");
  await expect(done).toContainText("完了の後に盤面が戻した file: AGENTS.md, docs/rules.md");
  await expect(done).not.toContainText("門を通っていません");
});

test("途中で終わった session は、記録が無くても、終わったことと書いたメモが読める。操作の一覧が無いことは、操作が無かったこととして出ない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  recordedSession(t.db, root, t.clock.now(), t.dir, [{ note: "Which datum?", unbound: true }], { tail: ['{"type":"some_new_shape"}'] });

  await openFromBoard(page, "chart the shoals");
  await expect(conversation(page).getByText("session が途中で終了")).toBeVisible();
  await conversation(page).getByText("メモ 1 · 操作 不明").click();
  await expect(conversation(page).getByText("Which datum?")).toBeVisible();
  await expect(conversation(page).getByText("操作の記録を読み取れません")).toBeVisible();
});

test("経緯の読みが失敗したら、理由を出してやり直せる", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  recordedSession(t.db, root, t.clock.now(), t.dir, [{ note: "Which datum?" }]);
  let failing = true;
  await page.route("**/sessions/*", (route) => (failing ? route.fulfill({ status: 500, json: { error: "the board is busy" } }) : route.continue()));

  await openFromBoard(page, "chart the shoals");
  const fold = conversation(page).getByTestId("session-fold");
  await fold.getByText("メモ 1", { exact: true }).click();
  await expect(fold.getByRole("alert")).toHaveText("the board is busy");
  failing = false;
  await fold.getByRole("button", { name: "再読み込み" }).click();
  await expect(fold.getByText("Which datum?")).toBeVisible();
});

test("agent の背景色が session ごとに違い、開き直しても同じ。worker の質問はその session の色になる。Provider・モデル・effort は名前を押したときだけ出る", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  recordedSession(t.db, root, t.clock.now(), t.dir, [], { during: () => decides(t, root, "use low water") });
  recordedSession(t.db, root, t.clock.now(), t.dir, [], {
    during: () => {
      decides(t, root, "use red");
      escalateTask(t.db, getTask(t.db, root)!, { context: "c", questions: [{ title: "which datum?", options: ["low", "mean"], recommendation: "low" }] }, "deckhand", t.clock.now(), "worker");
    },
  });
  says(t, root, { kind: "decision_logged", line: "paint it myself" }, "human");

  await openFromBoard(page, "chart the shoals");
  const names = conversation(page).getByRole("button", { name: "deckhand" });
  const colours = () => names.evaluateAll((els) => els.map((el) => getComputedStyle(el.querySelector('[aria-hidden="true"]')!).backgroundColor));
  await expect(names).toHaveCount(3);
  const [low, red, asked] = await colours();
  expect(low).not.toBe(red);
  expect(asked).toBe(red);
  await expect(conversation(page).getByTitle("you")).toBeVisible();
  await expect(conversation(page).getByRole("button", { name: "you" })).toHaveCount(0);

  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await page.getByRole("button", { name: "会話を開く" }).click();
  await expect(names).toHaveCount(3);
  expect(await colours()).toEqual([low, red, asked]);

  const setting = conversation(page).getByText("anthropic · opus · high");
  await expect(setting).toHaveCount(0);
  await names.first().click();
  await expect(setting).toBeVisible();
  await names.first().click();
  await expect(setting).toHaveCount(0);
});

/** 走っている session を始め、メモを1つ書けば書く。`finish` は `commands` の操作をメモの前に残して終わらせ、投影する。 */
function runningSession(t: Tidepool, root: string, note?: string) {
  const spawned = appendEvent(t.db, { taskId: root, actorId: "deckhand", origin: "board", at: t.clock.now(), payload: WORKER_SPAWNED });
  const noted = note && says(t, root, { kind: "note_written", body: note });
  return (commands = ["make charts"]) => {
    appendEvent(t.db, { taskId: root, actorId: "deckhand", origin: "board", at: t.clock.now(), payload: { kind: "worker_exited", ...QUIET_EXIT, model_swaps: [], refusals: [], usage: null, output_closed: true, worker_spawned_event_id: spawned } });
    const transcriptPath = join(t.dir, `${root}.${spawned}.stream.jsonl`);
    const bash = commands.map((command, i) => JSON.stringify({ type: "assistant", uuid: `b${i}`, message: { content: [{ type: "tool_use", id: `b${i}`, name: "Bash", input: { command } }] } }));
    writeFileSync(transcriptPath, [...bash, ...(noted ? toolCall(1, "mcp__tidepool__note", noted) : [])].join("\n"));
    projectAndPersist(t.db, { workerSpawnedEventId: spawned, transcriptPath });
  };
}

for (const note of [undefined, "Which datum?"]) {
  test(`開いた会話の裏で session が終わっても、畳みを開き直せば、見出しも中身も終わった後のものになる(メモ${note ? "あり" : "なし"})`, async ({ boot, page }) => {
    const t = await boot();
    const { id: root } = queueWork(t, "chart the shoals");
    await gotoBoard(page, t);
    const finish = runningSession(t, root, note);
    decides(t, root, "use low water");
    await openFromBoard(page, "chart the shoals");
    const fold = conversation(page).getByTestId("session-fold");
    const summary = fold.locator("summary");
    await summary.click();
    await expect(fold.getByText("操作は session が終わると読めます")).toBeVisible();
    await expect(fold.getByText("読み込み中")).toHaveCount(0);
    await summary.click();
    finish();
    await summary.click();
    await expect(fold.getByText("Bash make charts")).toBeVisible();
    await expect(summary).toHaveText(note ? "メモ 1 · 操作 1" : "操作 1");
    await expect(fold.getByText("操作は session が終わると読めます")).toHaveCount(0);
  });
}

test("畳みを開いたまま異議の後に会話が読み直されると、終わった session の見出しと中身が揃って新しくなる", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const finish = runningSession(t, root, "Which datum?");
  decides(t, root, "use low water");
  await openFromBoard(page, "chart the shoals");
  const fold = conversation(page).getByTestId("session-fold");
  await fold.getByText("操作 不明").click();
  await expect(fold.getByText("Which datum?")).toBeVisible();
  finish();
  await conversation(page).getByRole("button", { name: "use low water" }).click();
  await panel(page).getByRole("textbox", { name: "異議" }).fill("use mean water");
  await panel(page).getByRole("button", { name: "異議を送る" }).click();
  await expect(fold.getByText("Bash make charts")).toBeVisible();
  await expect(fold.locator("summary")).toHaveText("メモ 1 · 操作 1");
});

test("記録の無い session のメモも、走っている間から読める。盤面が取りやめた session は、メモの後に取りやめの行が出る", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  const { id: child } = registerTask(t.db, { type: "work", title: "resolve the conflict", purpose: "p", completion_criteria: "c", parent_id: root }, t.clock.now(), ...HUMAN_WEBUI);
  await gotoBoard(page, t);
  runningSession(t, child, "Both sides moved the buoy.");

  await openFromBoard(page, "chart the shoals");
  const opened = conversation(page);
  await expect(opened.getByText("発言なし")).toHaveCount(0);
  await opened.getByText("メモ 1 · 操作 不明").click();
  await expect(opened.getByText("Both sides moved the buoy.")).toBeVisible();

  await page.getByRole("button", { name: "会話を閉じる" }).click();
  await api(t.baseUrl, "POST", `/api/tasks/${child}/cancel`, {});
  await page.getByRole("button", { name: "会話を開く" }).click();
  await expect(opened.getByText("取りやめ · resolve the conflict")).toBeVisible();
  const text = await scrolled(page).evaluate((el) => el.textContent!);
  expect(text.indexOf("メモ 1")).toBeGreaterThan(-1);
  expect(text.indexOf("メモ 1")).toBeLessThan(text.indexOf("取りやめ"));
});

/** 会話の読みを送った順に数える。 */
function readsOf(page: Page, root: string): string[] {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "GET" && request.url().endsWith(`/api/conversations/${root}`)) sent.push(request.url());
  });
  return sent;
}
/** `url` の次の応答1つを、返した関数を呼ぶまで届けない。関数は、届いて画面に出る機会が過ぎるまで待つ。 */
async function holdOne(page: Page, url: string) {
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route(url, async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  return async () => {
    const arrived = page.waitForResponse(url);
    release();
    await (await arrived).finished();
    await settle(page);
  };
}
/** 定期の読みの次の回まで進める。`page.clock.install()` が要る。 */
const nextRead = (page: Page) => page.clock.fastForward(15_000);

test("開いている間に書かれた記録は、操作なしで出る。自動で下へは送らず、線も動かない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await page.clock.install();
  await gotoBoard(page, t);
  decides(t, root, "use low water", TALL);
  await openFromBoard(page, "chart the shoals");
  await expect(line(page)).toBeInViewport();
  const at = await scrolled(page).evaluate((el) => el.scrollTop);
  const late = decides(t, root, "skip the wreck");

  await nextRead(page);
  await expect(conversation(page).getByText("skip the wreck")).toBeAttached();
  await settle(page);
  expect(await scrolled(page).evaluate((el) => el.scrollTop)).toBe(at);
  await expect(line(page)).toBeInViewport();
  expect(await unread(t, root)).toContain(late);
});

/** 目印の行の、画面の上端からの高さ。 */
const offsetOf = (row: Locator) => row.evaluate((el) => el.getBoundingClientRect().top - el.closest('[data-testid="conversation-entries"]')!.getBoundingClientRect().top);
/** `row` の頭を、画面の上端から `offset` の高さに置く。 */
async function placeAt(page: Page, row: Locator, offset: number) {
  await row.evaluate((el, to) => {
    const view = el.closest('[data-testid="conversation-entries"]')!;
    view.scrollTop += el.getBoundingClientRect().top - view.getBoundingClientRect().top - to;
  }, offset);
  await settle(page);
  expect(Math.abs((await offsetOf(row)) - offset)).toBeLessThan(1);
}
const record = (page: Page, id: number) => scrolled(page).locator(`[data-row="${id}"]`);
/** 会話の読みに、後からできた文を足す。 */
async function addTexts(page: Page, root: string, texts: () => Record<number, Record<string, string>>) {
  await page.route(`**/api/conversations/${root}`, async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, texts: { ...body.texts, ...texts() } } });
  });
}

test("読んでいる所より上の記録が文に替わって高さが変わっても、一番上に見えていた記録は同じ高さにある", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await page.clock.install();
  await gotoBoard(page, t);
  const ids = Array.from({ length: 12 }, (_, i) => decides(t, root, `decision ${i + 1}.`, "a reason that takes a few lines on a phone. ".repeat(4)));
  await displayed(t, ids);
  let why: string | undefined;
  await addTexts(page, root, () => (why === undefined ? {} : Object.fromEntries(ids.slice(0, 4).map((id) => [id, { why: why! }]))));
  await openFromBoard(page, "chart the shoals");
  await expect(record(page, ids[11]!)).toBeInViewport();

  // 頭が見えている行と、頭が上に隠れていて高さは変わらない行
  for (const [offset, said] of [[10, "said at length. ".repeat(60)], [-40, "short"]] as const) {
    await placeAt(page, record(page, ids[6]!), offset);
    why = said;
    await nextRead(page);
    await expect(conversation(page).getByText(said.trim()).first()).toBeAttached();
    await settle(page);
    expect(Math.abs((await offsetOf(record(page, ids[6]!))) - offset)).toBeLessThan(1);
  }
});

test("一番上に見えていた行が読み直しで無くなったら、その次に見えていた行が同じ高さにある", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await page.clock.install();
  await gotoBoard(page, t);
  const ids = Array.from({ length: 12 }, (_, i) => decides(t, root, `decision ${i + 1}.`, "a reason that takes a few lines on a phone. ".repeat(4)));
  await displayed(t, ids);
  let gone: number | undefined;
  await page.route(`**/api/conversations/${root}`, async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, entries: body.entries.filter((entry: any) => entry.id !== gone) } });
  });
  await openFromBoard(page, "chart the shoals");
  await placeAt(page, record(page, ids[5]!), 5);
  const offset = await offsetOf(record(page, ids[6]!));
  gone = ids[5]!;
  await nextRead(page);
  await expect(record(page, gone)).toHaveCount(0);
  await settle(page);
  expect(Math.abs((await offsetOf(record(page, ids[6]!))) - offset)).toBeLessThan(1);
});

test("画面より高い発言の途中で文が短くなると、頭が画面の上端に来る。終わりを見ていないので、その発言も次の発言も既読にならない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await page.clock.install();
  await gotoBoard(page, t);
  const tall = decides(t, root, "use low water", TALL);
  const next = decides(t, root, "skip the wreck", TALL);
  let why = TALL;
  await addTexts(page, root, () => ({ [tall]: { why } }));
  const sent = reports(page);
  await openFromBoard(page, "chart the shoals");
  await placeAt(page, record(page, tall), -500);

  why = "one line of a shorter text.\n".repeat(40);
  await nextRead(page);
  await expect(record(page, tall)).toContainText("a shorter text");
  await settle(page);
  expect(Math.abs(await offsetOf(record(page, tall)))).toBeLessThan(1);
  expect(sent).toEqual([]);
  expect(await unread(t, root)).toEqual([tall, next]);
});

for (const reading of ["畳みの中のメモ", "見出しと一緒に見えているメモ", "畳みの下の決定"] as const) {
  test(`開いた畳みの中身が読み直しで増えても、読んでいる位置は変わらない(${reading})`, async ({ boot, page }) => {
    const t = await boot();
    const { id: root } = queueWork(t, "chart the shoals");
    await page.clock.install();
    await gotoBoard(page, t);
    const first = decides(t, root, "sound the channel", TALL);
    const finish = runningSession(t, root, "Which datum?");
    const below = decides(t, root, "use low water", TALL);
    await displayed(t, [first, below]);
    let texts: Record<number, Record<string, string>> = {};
    await addTexts(page, root, () => texts);
    await openFromBoard(page, "chart the shoals");
    const fold = conversation(page).getByTestId("session-fold");
    await fold.locator("summary").click();
    const row = reading === "畳みの下の決定" ? record(page, below) : fold.getByText("Which datum?");
    await expect(fold.getByText("Which datum?")).toBeVisible();
    await placeAt(page, reading === "見出しと一緒に見えているメモ" ? fold.locator("summary") : row, 5);
    await expect(row).toBeInViewport();
    const at = await offsetOf(row);

    // 操作は、メモの上に入る。同じ回に上の発言も文に替わり、位置を戻す scroll が、続く畳みの読みを止めない
    texts = { [first]: { why: "short" } };
    finish(Array.from({ length: 20 }, (_, i) => `make chart ${i + 1}`));
    await nextRead(page);
    await settle(page);
    await expect(fold.getByText("Bash make chart 20")).toBeAttached({ timeout: 5000 });
    await settle(page);
    expect(Math.abs((await offsetOf(row)) - at)).toBeLessThan(1);
  });
}

test("記録の無い session の畳みを開いている間に最初の記録が届いても、畳みは開いたままである", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await page.clock.install();
  await gotoBoard(page, t);
  runningSession(t, root, "Which datum?");
  await openFromBoard(page, "chart the shoals");
  const fold = conversation(page).getByTestId("session-fold");
  await fold.locator("summary").click();
  await expect(fold.getByText("Which datum?")).toBeVisible();

  decides(t, root, "use low water");
  await nextRead(page);
  await expect(conversation(page).getByText("use low water")).toBeVisible();
  await expect(fold.getByText("Which datum?")).toBeVisible();
});

test("畳みを開くと、中身は見出しの下に開く。下の行の位置を保って、見出しを上へ逃がさない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  const first = decides(t, root, "sound the channel", TALL);
  runningSession(t, root, TALL)();
  await displayed(t, [first, decides(t, root, "use low water", TALL)]);
  await openFromBoard(page, "chart the shoals");
  const fold = conversation(page).getByTestId("session-fold");
  await placeAt(page, fold.locator("summary"), 5);
  await fold.locator("summary").click();
  await expect(fold.getByText("Bash make charts")).toBeInViewport();
  await settle(page);
  expect(Math.abs((await offsetOf(fold.locator("summary"))) - 5)).toBeLessThan(1);
});

const setVisibility = (page: Page, state: "hidden" | "visible") =>
  page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
/** 画面に触れたままにする。`pan` なら、少しスクロールしてから止める。返した関数で離す。 */
async function touching(page: Page, pan: boolean) {
  const send = await touchSender(page);
  await send("touchStart", [{ x: 200, y: 600 }]);
  if (pan) for (const y of [580, 560, 540]) await send("touchMove", [{ x: 200, y }]);
  await settle(page);
  return async () => {
    await page.waitForTimeout(200); // 止まってから離す —— すぐ離すと、実時間で惰性のスクロールが続く
    await send(pan ? "touchEnd" : "touchCancel", []); // 動かさずに離せば、押したことになる
  };
}
const openPanel = async (page: Page, text: string) => {
  await conversation(page).getByRole("button", { name: text }).click();
  await expect(panel(page)).toBeVisible();
};
/** 定期の読みを止めるもの。始めて、終わらせる関数を返す。 */
const PAUSES: Record<string, (page: Page) => Promise<() => Promise<unknown>>> = {
  "ページが隠れる": async (page) => {
    await setVisibility(page, "hidden");
    return () => setVisibility(page, "visible");
  },
  "1枚を開く": async (page) => {
    // マウスで押せば、先にスクロールが動く
    await conversation(page).getByRole("button", { name: "use low water" }).evaluate((el: HTMLElement) => el.click());
    await expect(panel(page)).toBeVisible();
    return () => panel(page).getByRole("button", { name: "閉じる" }).click();
  },
  "指が触れる": (page) => touching(page, false),
  "指がスクロールして止まる": (page) => touching(page, true),
  "スクロールが動く": async (page) => {
    await scrolled(page).evaluate((el) => el.scrollBy(0, 50));
    await settle(page);
    return () => page.clock.runFor(1000);
  },
};

for (const [what, begin] of Object.entries(PAUSES)) {
  test(`定期の読みの応答を待つ間に${what}と、その応答は画面に出ず、その間は次の読みも送られない。終われば${what === "ページが隠れる" ? "すぐ" : "次の回で"}出る`, async ({ boot, page }) => {
    const t = await boot();
    const { id: root } = queueWork(t, "chart the shoals");
    await page.clock.install();
    await gotoBoard(page, t);
    decides(t, root, "use low water", TALL);
    const sent = readsOf(page, root);
    await openFromBoard(page, "chart the shoals");
    await expect(line(page)).toBeInViewport();
    await page.clock.runFor(1000);
    decides(t, root, "skip the wreck");
    const late = conversation(page).getByText("skip the wreck");
    const release = await holdOne(page, `**/api/conversations/${root}`);

    await nextRead(page);
    await expect.poll(() => sent.length).toBe(2);
    const end = await begin(page);
    await release();
    await expect(late).toHaveCount(0);
    // スクロールは、続けなければ次の回までに終わっている
    if (what !== "スクロールが動く") {
      for (let i = 0; i < 2; i++) await nextRead(page);
      await settle(page);
      expect(sent.length).toBe(2);
    }

    await end();
    if (what !== "ページが隠れる") {
      await settle(page);
      await page.clock.runFor(1000);
      await nextRead(page);
    }
    await expect(late).toBeAttached();
  });
}

test("1枚を開いたままページが見える状態に戻っても、読みは送られない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  decides(t, root, "use low water");
  const sent = readsOf(page, root);
  await openFromBoard(page, "chart the shoals");
  await openPanel(page, "use low water");
  await setVisibility(page, "hidden");
  await setVisibility(page, "visible");
  await settle(page);
  expect(sent.length).toBe(1);
});

test("遅れて届いた古い読みの応答は、後の異議の表示を戻さない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  for (const what of ["use low water", "skip the wreck"]) decides(t, root, what);
  await openFromBoard(page, "chart the shoals");
  const release = await holdOne(page, `**/api/conversations/${root}`);
  const objects = async (text: string, comment: string) => {
    await openPanel(page, text);
    await panel(page).getByRole("textbox", { name: "異議" }).fill(comment);
    await panel(page).getByRole("button", { name: "異議を送る" }).click();
    await expect(panel(page)).toHaveCount(0);
  };

  await objects("use low water", "use mean water");
  await objects("skip the wreck", "chart it anyway");
  const later = conversation(page).getByText("修理へ渡す前 · chart it anyway");
  await expect(later).toBeVisible();
  await release();
  // 待たずに見る —— 待てば、次の定期の読みが直してしまう
  expect(await later.count()).toBe(1);
  await expect(conversation(page).getByText("修理へ渡す前 · use mean water")).toBeVisible();
});

test("定期の読みの失敗は何も出さない。人間の操作で起きた読みの失敗は出て、次の読みが成功するまで残る", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await page.clock.install();
  await gotoBoard(page, t);
  decides(t, root, "use low water");
  await openFromBoard(page, "chart the shoals");
  await expect(conversation(page).getByText("use low water")).toBeVisible();
  const sent = readsOf(page, root);
  await page.route(`**/api/conversations/${root}`, (route) => route.fulfill({ status: 500, json: { error: "the board is busy" } }));
  const refusal = conversation(page).getByRole("alert");
  const failsOnce = async () => {
    const answered = page.waitForResponse(`**/api/conversations/${root}`);
    await nextRead(page);
    await (await answered).finished();
    await settle(page);
  };
  await failsOnce();
  await expect(refusal).toHaveCount(0);
  await expect(conversation(page).getByText("use low water")).toBeVisible();

  await openPanel(page, "use low water");
  await panel(page).getByRole("textbox", { name: "異議" }).fill("use mean water");
  await panel(page).getByRole("button", { name: "異議を送る" }).click();
  await expect(refusal).toHaveText("the board is busy");
  await failsOnce();
  await expect(refusal).toHaveText("the board is busy");

  await page.unroute(`**/api/conversations/${root}`);
  await nextRead(page);
  await expect(conversation(page).getByText("修理へ渡す前 · use mean water")).toBeVisible();
  await expect(refusal).toHaveCount(0);

  await page.getByRole("button", { name: "会話を閉じる" }).click();
  const closed = sent.length;
  await nextRead(page);
  await settle(page);
  expect(sent.length).toBe(closed);
});

test("画面を回しても、読んでいた記録が見え続け、見ていない記録は既読にならない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await gotoBoard(page, t);
  await page.setViewportSize({ width: 375, height: 667 });
  const ids = Array.from({ length: 20 }, (_, i) => decides(t, root, `decision ${i + 1}.`, "a reason that takes a few lines on a phone. ".repeat(8)));
  await displayed(t, ids.slice(0, 8));
  await openFromBoard(page, "chart the shoals");
  await placeAt(page, record(page, ids[10]!), 5);
  await expect.poll(() => unread(t, root)).not.toContain(ids[10]);
  const left = await unread(t, root);

  await page.setViewportSize({ width: 667, height: 375 });
  await settle(page);
  expect(Math.abs((await offsetOf(record(page, ids[10]!))) - 5)).toBeLessThan(1);
  await page.waitForTimeout(300);
  expect(await unread(t, root)).toEqual(left);
});

/** 走っている session の畳みを開いた会話。`finish` で session が終わると、次の回の後に畳みも読み直される。 */
async function openRunningFold(t: Tidepool, page: Page) {
  const { id: root } = queueWork(t, "chart the shoals");
  await page.clock.install();
  await gotoBoard(page, t);
  const finish = runningSession(t, root, "Which datum?");
  decides(t, root, "use low water", TALL);
  await openFromBoard(page, "chart the shoals");
  await expect(line(page)).toBeInViewport();
  const fold = conversation(page).getByTestId("session-fold");
  const steps: string[] = [];
  page.on("request", (request) => { if (request.url().includes("/sessions/")) steps.push(request.url()); });
  return { root, finish, fold, steps };
}

test("読み直しに続く畳みの読みも、待つ間に1枚を開けば出ず、session が変わらなくても次の回で読み直される", async ({ boot, page }) => {
  const t = await boot();
  const { finish, fold, steps } = await openRunningFold(t, page);
  await fold.locator("summary").click();
  await expect(fold.getByText("Which datum?")).toBeVisible();
  await page.clock.runFor(1000);
  finish();
  const release = await holdOne(page, "**/sessions/*");
  await nextRead(page);
  await expect.poll(() => steps.length).toBe(2);
  const end = await PAUSES["1枚を開く"]!(page);
  await release();
  await expect(fold.getByText("Bash make charts")).toHaveCount(0);
  await end();
  await page.clock.runFor(1000);
  await nextRead(page);
  await expect(fold.getByText("Bash make charts")).toBeAttached();
});

test("読み直しに続く畳みの読みが失敗しても、前の中身のまま何も出さず、次の回で読み直される", async ({ boot, page }) => {
  const t = await boot();
  const { finish, fold, steps } = await openRunningFold(t, page);
  await fold.locator("summary").click();
  await expect(fold.getByText("Which datum?")).toBeVisible();
  await page.clock.runFor(1000);
  finish();
  await page.route("**/sessions/*", (route) => route.fulfill({ status: 500, json: { error: "the board is busy" } }), { times: 1 });
  const answered = page.waitForResponse("**/sessions/*");
  await nextRead(page);
  await (await answered).finished();
  await settle(page);
  await expect(fold.getByRole("alert")).toHaveCount(0);
  await expect(fold.getByText("Which datum?")).toBeVisible();
  await nextRead(page);
  await expect(fold.getByText("Bash make charts")).toBeAttached();
  expect(steps.length).toBe(3);
});

test("人間が開いた畳みの読みは、待つ間に触れても、会話が読み直されても、届けば出る", async ({ boot, page }) => {
  const t = await boot();
  const { root, fold, steps } = await openRunningFold(t, page);
  const release = await holdOne(page, "**/sessions/*");
  await fold.locator("summary").click();
  await expect.poll(() => steps.length).toBe(1);
  // 会話の読み直しに続く読みは届かない
  await page.route("**/sessions/*", (route) => (steps.length > 1 ? route.abort() : route.fallback()));
  decides(t, root, "skip the wreck");
  await page.clock.runFor(1000);
  await nextRead(page);
  await expect(conversation(page).getByText("skip the wreck")).toBeAttached();
  await touching(page, false);
  await release();
  expect(await fold.getByText("Which datum?").count()).toBe(1);
  await expect(fold.getByRole("alert")).toHaveCount(0);
});

test("触れている間にその要素が消えても、離せば定期の読みが続く", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await page.clock.install();
  await gotoBoard(page, t);
  decides(t, root, "use low water");
  await openFromBoard(page, "chart the shoals");
  await openPanel(page, "use low water");
  const release = await holdOne(page, "**/api/triage/objection");
  await panel(page).getByRole("textbox", { name: "異議" }).fill("use mean water");
  await panel(page).getByRole("button", { name: "異議を送る" }).click();
  const at = (await panel(page).getByRole("heading", { name: "元の記録" }).boundingBox())!;
  const send = await touchSender(page);
  await send("touchStart", [{ x: at.x + 5, y: at.y + 5 }]);
  await release();
  await expect(panel(page)).toHaveCount(0);
  await expect(conversation(page).getByText("修理へ渡す前 · use mean water")).toBeVisible();
  const sent = readsOf(page, root);
  await nextRead(page);
  await settle(page);
  expect(sent.length).toBe(0); // まだ触れている
  await send("touchCancel", []);
  await nextRead(page);
  await expect.poll(() => sent.length).toBe(1);
});

test("人間の操作で起きた読みが失敗しても、後に送った読みがもう出ていれば、エラーは出ない", async ({ boot, page }) => {
  const t = await boot();
  const { id: root } = queueWork(t, "chart the shoals");
  await page.clock.install();
  await gotoBoard(page, t);
  decides(t, root, "use low water");
  await openFromBoard(page, "chart the shoals");
  await openPanel(page, "use low water");
  const url = `**/api/conversations/${root}`;
  let fail = () => {};
  const held = new Promise<void>((done) => { fail = done; });
  await page.route(url, async (route) => {
    await held;
    await route.fulfill({ status: 500, json: { error: "the board is busy" } });
  }, { times: 1 });
  const sent = readsOf(page, root);
  await panel(page).getByRole("textbox", { name: "異議" }).fill("use mean water");
  await panel(page).getByRole("button", { name: "異議を送る" }).click();
  await expect.poll(() => sent.length).toBe(1);
  await page.clock.runFor(1000);
  await nextRead(page);
  await expect(conversation(page).getByText("修理へ渡す前 · use mean water")).toBeVisible();
  const arrived = page.waitForResponse(url);
  fail();
  await (await arrived).finished();
  await settle(page);
  expect(await conversation(page).getByRole("alert").count()).toBe(0);
});
