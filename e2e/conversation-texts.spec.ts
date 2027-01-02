import { appendEvent } from "../src/events.js";
import { FakeConversationTextClient } from "../tests/fakes.js";
import { markPickedUp, QUIET_EXIT, queueWork, WORKER_SPAWNED } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// 会話の文の見え方(ADR 0552 決定4・5・8)。いつ、何から作るかは tests/conversation-texts.test.ts。

test("作れなかった文は会話を開くと頼まれ、できるまでは元の記録が、できると文が出る。押すと、畳んだ欄は文で、元の記録は元の文で読める", async ({ boot, page }) => {
  const client = new FakeConversationTextClient();
  let answer = () => {};
  client.pending = new Promise((resolve) => { answer = resolve; });
  const t = await boot({ conversationTextClient: client });
  const { id: root } = queueWork(t, "chart the shoals");
  const at = t.clock.now();
  markPickedUp(t.db, root, at);
  const spawned = appendEvent(t.db, { taskId: root, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  const note = appendEvent(t.db, { taskId: root, actorId: "deckhand", origin: "worker", at, payload: { kind: "note_written", body: "which datum?" } });
  appendEvent(t.db, {
    taskId: root, actorId: "deckhand", origin: "worker", at,
    payload: { kind: "decision_logged", decision: { decision: "use low water", why: "the pilots do", rejected: [{ option: "mean sea level", why: "nobody reads it" }], notes: [note] } },
  });
  appendEvent(t.db, { taskId: root, actorId: "deckhand", origin: "board", at, payload: { kind: "worker_exited", ...QUIET_EXIT, model_swaps: [], refusals: [], usage: null, output_closed: true, worker_spawned_event_id: spawned } });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Board" }).click();
  await page.getByText("chart the shoals").click();
  await page.getByRole("button", { name: "会話を開く" }).click();

  const conversation = page.getByTestId("conversation");
  await expect(conversation.getByText("use low water", { exact: true })).toBeVisible();
  await expect.poll(() => client.calls.length).toBe(1);
  answer();
  await expect(conversation.getByText("[said] use low water")).toBeVisible();
  await expect(conversation.getByText("use low water", { exact: true })).toHaveCount(0);

  await conversation.getByText("[said] use low water").click();
  const panel = page.getByTestId("conversation-panel");
  await expect(panel.getByText("[said] mean sea level — [said] nobody reads it")).toBeVisible();
  await expect(panel.getByText("use low water", { exact: true })).toBeVisible();
  await expect(panel.getByText("mean sea level — nobody reads it", { exact: true })).toBeVisible();
  await panel.getByText("[said] which datum?").click();
  await expect(panel.getByText("which datum?", { exact: true })).toBeVisible();
});

test("複数の session の文を作り直している間、できた session の文から順に出る", async ({ boot, page }) => {
  const client = new FakeConversationTextClient();
  const answers: Array<() => void> = [];
  const hold = () => { client.pending = new Promise((resolve) => { answers.push(resolve); }); };
  const t = await boot({ conversationTextClient: client });
  const { id: root } = queueWork(t, "chart the shoals");
  const at = t.clock.now();
  markPickedUp(t.db, root, at);
  for (const decision of ["use low water", "skip the wreck"]) {
    const spawned = appendEvent(t.db, { taskId: root, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
    appendEvent(t.db, { taskId: root, actorId: "deckhand", origin: "worker", at, payload: { kind: "decision_logged", decision: { decision, why: "the pilots do" } } });
    appendEvent(t.db, { taskId: root, actorId: "deckhand", origin: "board", at, payload: { kind: "worker_exited", ...QUIET_EXIT, model_swaps: [], refusals: [], usage: null, output_closed: true, worker_spawned_event_id: spawned } });
  }
  hold();
  await page.clock.install();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Board" }).click();
  await page.getByText("chart the shoals").click();
  await page.getByRole("button", { name: "会話を開く" }).click();
  const conversation = page.getByTestId("conversation");
  await expect.poll(() => client.calls.length).toBe(1);
  hold();
  answers[0]!();
  await expect.poll(() => client.calls.length).toBe(2);

  await page.clock.fastForward(15_000);
  await expect(conversation.getByText("[said] use low water")).toBeVisible();
  await expect(conversation.getByText("skip the wreck", { exact: true })).toBeVisible();
  answers[1]!();
  await expect(conversation.getByText("[said] skip the wreck")).toBeVisible();
});

test("会話の文の設定は、翻訳とは別の欄にあり、作らないを選べる", async ({ boot, page }) => {
  const t = await boot();
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-board").click();
  const card = page.getByTestId("conversation-text");
  await expect(card.getByText("anthropic · sonnet · low")).toBeVisible();

  await card.getByRole("button", { name: "Edit" }).click();
  await card.getByLabel("Model").fill("opus");
  await card.getByLabel("Effort").selectOption("medium");
  await card.getByRole("button", { name: /^Save/ }).click();
  await expect(card.getByText("anthropic · opus · medium")).toBeVisible();

  await card.getByRole("button", { name: "Edit" }).click();
  await card.getByLabel("Provider").selectOption("");
  await expect(card.getByLabel("Model")).toHaveCount(0);
  await card.getByRole("button", { name: /^Save/ }).click();
  await expect(card.getByText("not written")).toBeVisible();
});
