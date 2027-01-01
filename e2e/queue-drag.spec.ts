import type { Page } from "@playwright/test";
import { api, quarantineTestAgent, queueWork, type Tidepool } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// 指の操作は実ブラウザの pointer・スクロール・レイアウトにしか現れない(issue #5273)。スクロールするのは window でなく <main>。
test.use({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true });

type Point = { x: number; y: number; id?: number };

const ROWS = Array.from({ length: 15 }, (_, i) => `row ${String(i + 1).padStart(2, "0")}`);
/** row 02 を row 04 の位置まで引いて落とした後の順。 */
const ROW_02_BELOW_04 = ["row 01", "row 03", "row 04", "row 02", ...ROWS.slice(4)];

/** 画面に収まらない queue を開く。pause は、先頭へ動かした行が走り出して queue を出ないため。 */
async function openQueue(t: Tidepool, page: Page) {
  for (const title of ROWS) queueWork(t, title);
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });
  const moves: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/move")) moves.push(r.url());
  });
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(rows(page)).toHaveText(ROWS);
  // タブの切り替えの横滑りが終わってから測る
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
  return moves;
}

const rows = (page: Page) => page.getByText(/^row \d\d$/);
const savedOrder = async (t: Tidepool) =>
  (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.map((task: { title: string }) => task.title);
const scrollTop = (page: Page) => page.locator("main").evaluate((el) => el.scrollTop);

async function centre(locator: ReturnType<Page["locator"]>): Promise<Point> {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
const title = (page: Page, name: string) => page.getByText(name, { exact: true });
/** 行 `name` のハンドルの中央。 */
const handleOf = async (page: Page, name: string): Promise<Point> =>
  centre(page.getByTestId("queue-drag-handle").nth((await rows(page).allTextContents()).indexOf(name)));

/** 指。`points` は、touchStart と touchMove ではいま触れている指の全部、touchEnd では離れる指(空なら全部)。 */
async function fingers(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", points: Point[]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p, id) => ({ id, ...p })) });
  return {
    send,
    /** 1本の指を `from` から `to` へ、少しずつ動かす(離さない)。 */
    async drag(from: Point, to: Point) {
      await send("touchStart", [from]);
      for (let i = 1; i <= 10; i++) {
        await send("touchMove", [{ x: from.x + ((to.x - from.x) * i) / 10, y: from.y + ((to.y - from.y) * i) / 10 }]);
        await page.waitForTimeout(16);
      }
    },
    /** 時計を止めてから離す —— 落ちる動きの間に居続ける。`page.clock.install()` が要る。 */
    async releaseWithClockPaused() {
      await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
      await send("touchEnd", []);
    },
  };
}

const top = async (page: Page, name: string) => (await title(page, name).boundingBox())!.y;

/** 離した行が、離したときに見えていた位置(行の半分まで)に落ち、画面の順が保存された順と一致する。 */
async function expectDroppedWhereSeen(t: Tidepool, page: Page, name: string, releasedAt: number) {
  await expect.poll(async () => (await savedOrder(t)).join()).not.toBe(ROWS.join());
  await expect(rows(page)).toHaveText(await savedOrder(t));
  await expect.poll(async () => Math.abs((await top(page, name)) - releasedAt)).toBeLessThan(30);
}

/** 確定を待つ間(約 310ms)を過ぎても、何も送られず、順が変わっていない。 */
async function expectNothingMoved(t: Tidepool, page: Page, moves: string[]) {
  await page.waitForTimeout(600);
  expect(moves).toEqual([]);
  await expect(rows(page)).toHaveText(ROWS);
  expect(await savedOrder(t)).toEqual(ROWS);
}

test("行のタイトルの上からのスワイプはスクロールで、並べ替えない", async ({ boot, page }) => {
  const t = await boot();
  const moves = await openQueue(t, page);
  const touch = await fingers(page);
  const from = await centre(title(page, "row 06"));

  await touch.drag(from, { x: from.x, y: from.y - 150 });
  await touch.send("touchEnd", []);

  expect(await scrollTop(page)).toBeGreaterThan(50);
  await expectNothingMoved(t, page, moves);
});

test("ハンドルの当たり判定は 36×36px 以上", async ({ boot, page }) => {
  const t = await boot();
  await openQueue(t, page);

  // 上下を行に挟まれた行で、枠の四隅まで隣の行に取られずハンドルに当たる
  const size = await page.getByTestId("queue-drag-handle").nth(1).evaluate((el) => {
    const b = el.getBoundingClientRect();
    const corners = [b.left + 1, b.right - 1].flatMap((x) => [b.top + 1, b.bottom - 1].map((y) => document.elementFromPoint(x, y)));
    return { width: b.width, height: b.height, hit: corners.every((c) => c === el) };
  });
  expect(size.width).toBeGreaterThanOrEqual(36);
  expect(size.height).toBeGreaterThanOrEqual(36);
  expect(size.hit).toBe(true);
});

test("ハンドルから引くと並べ替わり、画面の順と保存された順が一致する", async ({ boot, page }) => {
  const t = await boot();
  const moves = await openQueue(t, page);
  const touch = await fingers(page);

  await touch.drag(await handleOf(page, "row 02"), await handleOf(page, "row 04"));
  await touch.send("touchEnd", []);

  await expect.poll(() => savedOrder(t)).toEqual(ROW_02_BELOW_04);
  await expect(rows(page)).toHaveText(ROW_02_BELOW_04);
  expect(moves).toHaveLength(1);
});

test("マウスでも、タイトルから引くと動かず、ハンドルから引くと並べ替わる", async ({ boot, page }) => {
  const t = await boot();
  const moves = await openQueue(t, page);
  const drag = async (from: Point, to: Point) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 10 });
    await page.mouse.up();
  };

  await drag(await centre(title(page, "row 02")), await centre(title(page, "row 04")));
  await expectNothingMoved(t, page, moves);

  await drag(await handleOf(page, "row 02"), await handleOf(page, "row 04"));
  await expect.poll(() => savedOrder(t)).toEqual(ROW_02_BELOW_04);
  await expect(rows(page)).toHaveText(ROW_02_BELOW_04);
});

test("ハンドルから引いた指が touchCancel で終わると、順は変わらず、何も送られない", async ({ boot, page }) => {
  const t = await boot();
  const moves = await openQueue(t, page);
  const touch = await fingers(page);
  const before = await title(page, "row 02").boundingBox();

  await touch.drag(await handleOf(page, "row 02"), await handleOf(page, "row 04"));
  await touch.send("touchCancel", []);

  await expectNothingMoved(t, page, moves);
  expect(await title(page, "row 02").boundingBox()).toEqual(before);
});

test("ドラッグ中に別の画面へ移ると、離しても何も送られない", async ({ boot, page }) => {
  const t = await boot();
  const moves = await openQueue(t, page);
  const touch = await fingers(page);

  await touch.drag(await handleOf(page, "row 02"), await handleOf(page, "row 04"));
  await page.getByRole("button", { name: "Board" }).click();
  await expect(rows(page).first()).toBeVisible();
  await expect(page.getByTestId("queue-drag-handle")).toHaveCount(0);
  await touch.send("touchEnd", []);

  await page.waitForTimeout(600);
  expect(moves).toEqual([]);
  expect(await savedOrder(t)).toEqual(ROWS);
});

test("離した後、落ちる動きの間に別の画面へ移っても何も送られない", async ({ boot, page }) => {
  await page.clock.install();
  const t = await boot();
  const moves = await openQueue(t, page);
  const touch = await fingers(page);

  await touch.drag(await handleOf(page, "row 02"), await handleOf(page, "row 04"));
  await touch.releaseWithClockPaused();
  await page.getByRole("button", { name: "Board" }).click();
  await expect(page.getByTestId("queue-drag-handle")).toHaveCount(0);
  await page.clock.runFor(1000);

  await page.waitForTimeout(300);
  expect(moves).toEqual([]);
  expect(await savedOrder(t)).toEqual(ROWS);
});

test("2本目の指が触れ、動き、離れても、行は動かず確定しない", async ({ boot, page }) => {
  const t = await boot();
  const moves = await openQueue(t, page);
  const touch = await fingers(page);
  const at = await handleOf(page, "row 04");
  await touch.drag(await handleOf(page, "row 02"), at);
  const held = await title(page, "row 02").boundingBox();

  const second = await centre(title(page, "row 06"));
  await touch.send("touchStart", [at, second]);
  for (let d = 10; d <= 100; d += 10) await touch.send("touchMove", [at, { x: second.x, y: second.y - d }]);
  await page.waitForTimeout(100);
  expect(await title(page, "row 02").boundingBox()).toEqual(held);
  await touch.send("touchEnd", [{ ...second, y: second.y - 100, id: 1 }]);
  await expectNothingMoved(t, page, moves);
  expect(await title(page, "row 02").boundingBox()).toEqual(held);

  // CDP の touchCancel は全部の指を中断するので、ほかの指だけの中断は合成する
  await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 9999 })));
  await page.waitForTimeout(100);
  expect(await title(page, "row 02").boundingBox()).toEqual(held);

  // 掴んだ指はまだ生きている
  await touch.send("touchEnd", []);
  await expect.poll(() => savedOrder(t)).toEqual(ROW_02_BELOW_04);
});

/** 定期の読み直しを1回起こし、queue の読みだけを手前で止める。返す関数で、盤面の今の並びを届ける。 */
async function holdRefresh(page: Page) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/queue", async (route) => {
    await gate;
    await route.continue();
  });
  const started = page.waitForRequest("**/api/queue");
  await page.clock.fastForward(15_000);
  await started;
  return async () => {
    const arrived = page.waitForResponse("**/api/queue");
    release();
    await arrived;
  };
}

for (const released of [false, true]) {
  test(`${released ? "離した後、落ちる動きの間" : "ドラッグ中"}に並びの変わる読み直しが届くと中断し、何も送らず新しい並びになる`, async ({
    boot,
    page,
  }) => {
    await page.clock.install();
    const t = await boot();
    const moves = await openQueue(t, page);
    const touch = await fingers(page);
    const deliver = await holdRefresh(page);

    await touch.drag(await handleOf(page, "row 02"), await handleOf(page, "row 04"));
    if (released) await touch.releaseWithClockPaused();
    queueWork(t, "row 16");
    await deliver();
    const order = [...ROWS, "row 16"];
    await expect(rows(page)).toHaveText(order);

    if (released) await page.clock.runFor(1000);
    else await touch.send("touchEnd", []);
    await page.waitForTimeout(600);
    expect(moves).toEqual([]);
    await expect(rows(page)).toHaveText(order);
    expect(await savedOrder(t)).toEqual(order);
    // 引いていた行も、空けていた行も、元の位置へ戻っている
    const ys = await rows(page).evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
  });
}

test("ドラッグ中に行の中身だけが変わる読み直しが届いても、ドラッグは続き、見えている位置に落ちる", async ({ boot, page }) => {
  await page.clock.install();
  const t = await boot();
  await openQueue(t, page);
  const touch = await fingers(page);
  const deliver = await holdRefresh(page);

  await touch.drag(await handleOf(page, "row 02"), await handleOf(page, "row 04"));
  // 全部の行が skipped の2行になり、行の高さも変わる
  quarantineTestAgent(t.db, (await api(t.baseUrl, "GET", "/api/queue")).json.tasks[0].assignee);
  await deliver();
  await expect(page.getByText(/^skipped/)).toHaveCount(ROWS.length);

  const releasedAt = await top(page, "row 02");
  await touch.send("touchEnd", []);
  await expectDroppedWhereSeen(t, page, "row 02", releasedAt);
});

test("2本目の指が触れて離れても、ドラッグが終わるまで定期の読み直しは走らない", async ({ boot, page }) => {
  await page.clock.install();
  const t = await boot();
  await openQueue(t, page);
  const touch = await fingers(page);
  const at = await handleOf(page, "row 02");
  await touch.send("touchStart", [at]);
  const second = await centre(title(page, "row 06"));
  await touch.send("touchStart", [at, second]);
  await touch.send("touchEnd", [{ ...second, id: 1 }]);

  const reads: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/queue")) reads.push(r.url());
  });
  await page.clock.fastForward(15_000);
  await page.waitForTimeout(300);
  expect(reads).toEqual([]);

  await touch.send("touchEnd", []);
  await page.clock.fastForward(15_000);
  await expect.poll(() => reads.length).toBe(1);
});

test("指の離れが届かなくても、次に押して離せば定期の読み直しは戻る", async ({ boot, page }) => {
  await page.clock.install();
  const t = await boot();
  await openQueue(t, page);
  await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 9999, isPrimary: true })));
  const touch = await fingers(page);
  await touch.send("touchStart", [await centre(title(page, "row 06"))]);
  await touch.send("touchEnd", []);

  const read = page.waitForRequest("**/api/queue");
  await page.clock.fastForward(15_000);
  await read;
});

/** 見えている下端 —— <main> の下の余白はタブバーの分。 */
const visibleBottom = (page: Page) =>
  page.locator("main").evaluate((el) => el.getBoundingClientRect().bottom - Number.parseFloat(getComputedStyle(el).paddingBottom));
/** スクロールが始まり、そして止まるまで待つ。止まった位置を返す。 */
async function scrolledToRest(page: Page): Promise<number> {
  const start = await scrollTop(page);
  await expect.poll(() => scrollTop(page)).not.toBe(start);
  let last = Number.NaN;
  await expect
    .poll(async () => {
      const before = last;
      last = await scrollTop(page);
      return last === before;
    }, { intervals: [200] })
    .toBe(true);
  return last;
}
test("下端で止めるとスクロールが続き、見えていなかった位置に落ちる。末尾の行が見えたら進まない", async ({ boot, page }) => {
  const t = await boot();
  await openQueue(t, page);
  const touch = await fingers(page);
  const from = await handleOf(page, "row 01");
  const nav = (await page.getByRole("navigation").boundingBox())!.y;
  expect(await top(page, "row 15")).toBeGreaterThan(nav);

  await touch.drag(from, { x: from.x, y: nav - 25 });
  const rest = await scrolledToRest(page);
  // 末尾の行が見えたところで止まり、その下の「Your tasks」までは進まない
  expect(await title(page, "row 15").evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThan(nav);
  expect(await page.locator("main").evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(30);
  await page.waitForTimeout(500);
  expect(await scrollTop(page)).toBe(rest);

  const releasedAt = await top(page, "row 01");
  await touch.send("touchEnd", []);
  await expectDroppedWhereSeen(t, page, "row 01", releasedAt);
  expect((await savedOrder(t)).indexOf("row 01")).toBeGreaterThanOrEqual(12);
});

test("上端で止めると上へスクロールが続き、先頭の行が見えたら進まない", async ({ boot, page }) => {
  const t = await boot();
  await openQueue(t, page);
  const touch = await fingers(page);
  await title(page, "row 15").scrollIntoViewIfNeeded();
  await page.locator("main").evaluate((el) => el.scrollTo(0, el.scrollHeight));
  const main = (await page.locator("main").boundingBox())!.y;
  expect(await top(page, "row 01")).toBeLessThan(main);

  const from = await handleOf(page, "row 15");
  await touch.drag(from, { x: from.x, y: main + 10 });
  expect(await scrolledToRest(page)).toBeGreaterThan(0);
  expect(await top(page, "row 01")).toBeGreaterThan(main);

  const releasedAt = await top(page, "row 15");
  await touch.send("touchEnd", []);
  await expectDroppedWhereSeen(t, page, "row 15", releasedAt);
  expect((await savedOrder(t)).indexOf("row 15")).toBeLessThanOrEqual(1);
});

test("端の帯の中で掴んだだけではスクロールせず、帯を出て戻るとスクロールする", async ({ boot, page }) => {
  const t = await boot();
  await openQueue(t, page);
  const touch = await fingers(page);
  // 見えている下端の 20px 上で掴む
  const bottom = await visibleBottom(page);
  const at = { x: (await handleOf(page, "row 01")).x, y: bottom - 20 };
  // その高さにハンドルが来るまで、行を送る
  await page.locator("main").evaluate((el, y) => {
    const tops = [...el.querySelectorAll('[data-testid="queue-drag-handle"]')].map((h) => h.getBoundingClientRect().top + 20 - y);
    el.scrollTop += Math.min(...tops.filter((d) => d > 0));
  }, at.y);
  const held = await scrollTop(page);

  await touch.send("touchStart", [at]);
  await page.waitForTimeout(300);
  expect(await scrollTop(page)).toBe(held);

  await touch.send("touchMove", [{ ...at, y: at.y - 100 }]);
  await page.waitForTimeout(100);
  await touch.send("touchMove", [at]);
  await expect.poll(() => scrollTop(page)).toBeGreaterThan(held);
  await touch.send("touchCancel", []);
});

test("自動スクロールは端に近いほど速い", async ({ boot, page }) => {
  await page.clock.install();
  const t = await boot();
  await openQueue(t, page);
  const touch = await fingers(page);
  const from = await handleOf(page, "row 01");
  const bottom = await visibleBottom(page);
  await touch.drag(from, { x: from.x, y: bottom - 100 });
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);

  /** 帯の端から `above` px 上で止めた 100ms の間に進む量。 */
  const scrolled = async (above: number) => {
    await touch.send("touchMove", [{ x: from.x, y: bottom - above }]);
    await page.waitForTimeout(50); // 動きは次の実フレームで届く
    const before = await scrollTop(page);
    await page.clock.runFor(100);
    return (await scrollTop(page)) - before;
  };
  const shallow = await scrolled(50);
  expect(shallow).toBeGreaterThan(0);
  expect(await scrolled(5)).toBeGreaterThan(shallow * 2);
  await touch.send("touchCancel", []);
});

test("自動スクロール中に中断すると、スクロールが止まり、順は変わらない", async ({ boot, page }) => {
  const t = await boot();
  const moves = await openQueue(t, page);
  const touch = await fingers(page);
  const from = await handleOf(page, "row 01");
  const nav = (await page.getByRole("navigation").boundingBox())!.y;

  // 端の帯の入口で止める —— 遅いので、末尾に着く前に中断できる
  await touch.drag(from, { x: from.x, y: nav - 70 });
  await expect.poll(() => scrollTop(page)).toBeGreaterThan(0);
  await touch.send("touchCancel", []);
  const stopped = await scrollTop(page);

  await expectNothingMoved(t, page, moves);
  expect(await scrollTop(page)).toBe(stopped);
  expect(await top(page, "row 15")).toBeGreaterThan(nav);
});

test("ドラッグ中にマウスホイールでスクロールしてから離すと、見えている位置に落ちる", async ({ boot, page }) => {
  const t = await boot();
  await openQueue(t, page);
  const from = await handleOf(page, "row 02");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x, from.y + 60, { steps: 5 });
  await page.mouse.wheel(0, 200);
  await expect.poll(() => scrollTop(page)).toBe(200);
  await page.waitForTimeout(100);

  const releasedAt = await top(page, "row 02");
  expect(Math.abs(releasedAt + 10 - (from.y + 60))).toBeLessThan(10); // ポインタについてきている
  await page.mouse.up();
  await expectDroppedWhereSeen(t, page, "row 02", releasedAt);
  expect((await savedOrder(t)).indexOf("row 02")).toBeGreaterThanOrEqual(5);
});
