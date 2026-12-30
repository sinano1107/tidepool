import { createECDH, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import webpush from "web-push";
import { openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { createNotificationTick, type PushClient, type PushPayload, type PushSubscription, savePushSubscription } from "../src/push.js";
import { openQuarantineQuestion, registerQuarantine } from "../src/quarantine.js";
import { setBoardTimezone } from "../src/quiet-hours.js";
import { getTask, registerTask, settleQuestionAsObserved } from "../src/tasks.js";
import { FakePushClient } from "./fakes.js";
import { HUMAN_WEBUI } from "./harness.js";

/** A PushClient whose send() doesn't resolve until release() is called —
 *  for driving a genuine overlap between two tick.run() calls (the
 *  inFlight reentrancy guard's own reason to exist). */
class GatedPushClient implements PushClient {
  readonly sent: Array<{ subscription: PushSubscription; payload: PushPayload }> = [];
  private release!: () => void;
  private gate = new Promise<void>((resolve) => (this.release = resolve));

  async send(subscription: PushSubscription, payload: PushPayload): Promise<void> {
    await this.gate;
    this.sent.push({ subscription, payload });
  }

  open(): void {
    this.release();
  }
}

function registerQuestion(db: ReturnType<typeof openDb>, title: string, at: Date) {
  return registerTask(
    db,
    {
      type: "question",
      title,
      purpose: `purpose of ${title}`,
      completion_criteria: "n/a",
      question: [{ title, options: ["yes", "no"], recommendation: "yes" }],
    },
    at,
    ...HUMAN_WEBUI,
  );
}

// 既定の quiet hours は tz(既定 Asia/Tokyo)の壁時計で判定される(issue #63) —
// このヘルパーは JST の意図した時刻を UTC の瞬間に変換する。
function jst(year: number, month: number, day: number, hour: number, minute = 0): Date {
  return new Date(Date.UTC(year, month, day, hour, minute) - 9 * 60 * 60 * 1000);
}

const MIDNIGHT = jst(2026, 0, 1, 0, 0);
const SEVEN_AM = jst(2026, 0, 1, 7, 0); // quiet hours ちょうど明ける瞬間(JST)
const NOON = jst(2026, 0, 1, 12, 0);

describe("createNotificationTick(issue #14): quiet hours 明けの1通まとめ通知", () => {
  it("quiet hours 中に溜まった question とログは push されず、明けた瞬間に1通のまとめ通知にまとまる", async () => {
    const db = openDb(":memory:");
    savePushSubscription(db, { endpoint: "https://push.example/abc", p256dh: "k", auth: "a" });
    const push = new FakePushClient();
    let now = MIDNIGHT;
    const tick = createNotificationTick(db, push, () => now);

    registerQuestion(db, "深夜の質問1", MIDNIGHT);
    registerQuestion(db, "深夜の質問2", MIDNIGHT);
    const work = registerTask(db, { type: "work", title: "深夜の仕事", purpose: "p", completion_criteria: "c" }, MIDNIGHT, ...HUMAN_WEBUI);
    appendEvent(db, {
      taskId: work.id,
      actorId: "tidepool",
      origin: "webui",
      payload: { kind: "decision_logged", line: "a" },
      at: MIDNIGHT,
    });

    await tick.run(); // still quiet hours: nothing sent
    expect(push.sent).toEqual([]);

    now = SEVEN_AM;
    await tick.run(); // quiet hours just ended: one digest push
    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]?.payload).toEqual({
      title: "Good morning",
      body: "2 questions · 0 your tasks · 1 conversations with new messages",
      url: "/",
    });
  });

  // ADR 0535 決定5・6
  describe("保護ブランチの CI の question", () => {
    const value = JSON.stringify({ workspace: "reef", repo: "acme/reef", branch: "main", commit: "c1", reason: "failure" });
    /** `at`(既定は深夜)に、ほかの question と保護ブランチの CI の question が1枚ずつ立っている盤面。 */
    function redBoard(reason = "its CI failed", at = MIDNIGHT) {
      const db = openDb(":memory:");
      savePushSubscription(db, { endpoint: "https://push.example/abc", p256dh: "k", auth: "a" });
      const push = new FakePushClient();
      const clock = { now: at };
      const tick = createNotificationTick(db, push, () => clock.now);
      registerQuestion(db, "深夜の質問", at);
      registerQuarantine(db, "protectedBranchCi", value, reason, at);
      return { db, push, clock, tick, question: openQuarantineQuestion(db, "protectedBranchCi", value)! };
    }
    const titles = (push: FakePushClient) => push.sent.map(({ payload }) => payload.title);

    it("quiet hours の中でも1回だけ即時に送り、ほかの question は送らない", async () => {
      const { push, tick, question } = redBoard();

      await tick.run();
      await tick.run();

      expect(titles(push)).toEqual(["CI on main of workspace reef is red"]);
      expect(push.sent[0]?.payload.url).toBe(`/?question=${question.id}`);
    });

    it("落ちた check が多くても、push service の上限(暗号化して 4096 byte)に収めて quiet hours の中で送り、question は全部の check を持つ", async () => {
      const checks = Array.from({ length: 100 }, (_, i) => `- テスト "matrix" (ubuntu, ${i}): https://github.com/acme/reef/actions/runs/5071312${i}`).join("\n");
      const { db, push, tick, question } = redBoard(`its CI failed. Failing checks:\n${checks}`);

      await tick.run();

      expect(getTask(db, question.id)!.purpose).toContain(checks);
      expect(push.sent).toHaveLength(1);
      const { payload } = push.sent[0]!;
      expect(payload).toMatchObject({ title: "CI on main of workspace reef is red", url: `/?question=${question.id}` });
      expect(payload.body).toMatch(/^Commit c1 on main.*\n- テスト "matrix" \(ubuntu, 0\): .*…$/s);
      const browser = createECDH("prime256v1");
      browser.generateKeys();
      const keys = { p256dh: browser.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") };
      const vapidDetails = { subject: "mailto:board@example.com", ...webpush.generateVAPIDKeys() };
      const encrypted = webpush.generateRequestDetails({ endpoint: "https://push.example/abc", keys }, JSON.stringify(payload), { vapidDetails }).body!;
      expect(encrypted.length).toBeLessThanOrEqual(4096);
      // 1字が3 byte の字の途中では切らず、入るだけ入れる
      expect(encrypted.length).toBeGreaterThan(4096 - 4);
    });

    it("朝もまだ開いていれば Digest の件数に数え、その後は個別にも翌朝の Digest にも出さない", async () => {
      const { push, clock, tick } = redBoard();
      await tick.run();

      clock.now = SEVEN_AM;
      await tick.run();
      expect(push.sent.at(-1)?.payload.body).toBe("2 questions · 0 your tasks · 0 conversations with new messages");

      for (const at of [NOON, jst(2026, 0, 2, 0, 0), jst(2026, 0, 2, 7, 0)]) {
        clock.now = at;
        await tick.run();
      }
      expect(titles(push)).toEqual(["CI on main of workspace reef is red", "Good morning"]);
    });

    // 夜に送ったかは、送った時の quiet hours で決まる
    it("夜に送った後に tz が変わっても、次の Digest が1回だけ数える", async () => {
      const { db, push, clock, tick } = redBoard();
      await tick.run();

      setBoardTimezone(db, "Etc/UTC", "webui", new Date(0)); // JST の深夜は UTC の 15:00
      await tick.run();
      expect(push.sent.at(-1)?.payload.body).toBe("2 questions · 0 your tasks · 0 conversations with new messages");

      setBoardTimezone(db, "Asia/Tokyo", "webui", new Date(0));
      for (const at of [MIDNIGHT, SEVEN_AM, NOON]) {
        clock.now = at;
        await tick.run();
      }
      expect(titles(push)).toEqual(["CI on main of workspace reef is red", "Good morning"]);
    });

    it("昼に送った後に tz が変わって送った時刻が夜になっても、Digest に数えない", async () => {
      const { db, push, clock, tick } = redBoard(undefined, NOON);
      await tick.run();

      setBoardTimezone(db, "Etc/UTC", "webui", new Date(0)); // JST の正午は UTC の 3:00
      for (const at of [NOON, new Date(Date.UTC(2026, 0, 1, 7, 0))]) {
        clock.now = at;
        await tick.run();
      }

      expect(titles(push)).toEqual(["深夜の質問", "CI on main of workspace reef is red"]);
    });

    it("朝までに閉じていれば Digest に数えない", async () => {
      const { db, push, clock, tick, question } = redBoard();
      await tick.run();
      settleQuestionAsObserved(db, question.id, { kind: "quarantine_released", quarantine: "protectedBranchCi", value }, MIDNIGHT);

      clock.now = SEVEN_AM;
      await tick.run();

      expect(push.sent.at(-1)?.payload.body).toBe("1 questions · 0 your tasks · 0 conversations with new messages");
    });
  });

  it("同じ明け方を2回ティックしても再送しない", async () => {
    const db = openDb(":memory:");
    savePushSubscription(db, { endpoint: "https://push.example/abc", p256dh: "k", auth: "a" });
    const push = new FakePushClient();
    let now = MIDNIGHT;
    const tick = createNotificationTick(db, push, () => now);
    registerQuestion(db, "深夜の質問", MIDNIGHT);

    now = SEVEN_AM;
    await tick.run();
    expect(push.sent).toHaveLength(1);

    now = NOON;
    await tick.run(); // still daytime, no new questions
    expect(push.sent).toHaveLength(1);
  });

  it("日中に新規登録された question は個別に即時通知される(まとめではない)", async () => {
    const db = openDb(":memory:");
    savePushSubscription(db, { endpoint: "https://push.example/abc", p256dh: "k", auth: "a" });
    const push = new FakePushClient();
    const tick = createNotificationTick(db, push, () => NOON); // 起動時点で既に quiet hours 外

    const task = registerQuestion(db, "日中の質問", NOON);
    await tick.run();

    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]?.payload.title).toBe("日中の質問");
    expect(push.sent[0]?.payload.url).toBe(`/?question=${task.id}`);
  });

  it("前回の tick がまだ送信中なら次の tick は何もしない(code review 指摘: 再入防止)", async () => {
    const db = openDb(":memory:");
    savePushSubscription(db, { endpoint: "https://push.example/abc", p256dh: "k", auth: "a" });
    const push = new GatedPushClient();
    let now = MIDNIGHT;
    const tick = createNotificationTick(db, push, () => now);
    registerQuestion(db, "深夜の質問", MIDNIGHT);

    now = SEVEN_AM;
    const firstRun = tick.run(); // quiet hours 明け — digest 送信中、まだ gate で止まっている
    const secondRun = tick.run(); // 重なって発火した2回目の poll tick

    await secondRun; // inFlight ガードにより即座に no-op で戻る
    expect(push.sent).toEqual([]); // 1回目はまだ gate 待ち

    push.open();
    await firstRun;

    expect(push.sent).toHaveLength(1); // digest は1通だけ
  });

  it("tz の変更で同じ瞬間が quiet → not quiet に転じても、digest 発火はそのまま起きる(issue #63)", async () => {
    const db = openDb(":memory:");
    savePushSubscription(db, { endpoint: "https://push.example/abc", p256dh: "k", auth: "a" });
    const push = new FakePushClient();
    // 既定 tz(Asia/Tokyo)では MIDNIGHT(JST 0:00)は quiet hours 内
    const tick = createNotificationTick(db, push, () => MIDNIGHT);
    registerQuestion(db, "深夜の質問", MIDNIGHT);

    await tick.run(); // still quiet: nothing sent
    expect(push.sent).toEqual([]);

    // 時刻はそのまま、tz だけ変える — MIDNIGHT の UTC 瞬間は Etc/UTC の壁時計では
    // 15:00 で、quiet hours 外になる。wasQuietHours が前 tick の状態を tz 非依存に
    // 覚えている一方、次の isQuietHours 呼び出しは新しい tz で評価されるので、
    // 「時計が進んだのではなく tz が変わった」だけの遷移でも正しく検出されるはず。
    setBoardTimezone(db, "Etc/UTC", "webui", new Date(0));
    await tick.run();

    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]?.payload).toEqual({
      title: "Good morning",
      body: "1 questions · 0 your tasks · 0 conversations with new messages",
      url: "/",
    });
  });

  it("quiet hours 中に登録された agent の human タスクは溜まり、明けると digest に3件数で出る(issue #116)", async () => {
    const db = openDb(":memory:");
    savePushSubscription(db, { endpoint: "https://push.example/abc", p256dh: "k", auth: "a" });
    const push = new FakePushClient();
    let now = MIDNIGHT;
    const tick = createNotificationTick(db, push, () => now);

    // agent の decompose 直接登録(actor_id != 'human')— question と同格の通知対象
    registerTask(
      db,
      {
        type: "work",
        title: "深夜に上がった用事",
        purpose: "現地確認",
        completion_criteria: "n/a",
        assignee: "human",
      },
      MIDNIGHT,
      "planner",
      "webui",
    );

    await tick.run(); // still quiet hours: nothing sent
    expect(push.sent).toEqual([]);

    now = SEVEN_AM;
    await tick.run(); // quiet hours just ended: one digest push
    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]?.payload).toEqual({
      title: "Good morning",
      body: "0 questions · 1 your tasks · 0 conversations with new messages",
      url: "/",
    });
  });
});
