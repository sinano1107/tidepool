import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containerRuntimeFor } from "../src/cgroup-container.js";
import { type ContainmentCapability, composeCommonContainment } from "../src/containment.js";
import { type Db, openDb } from "../src/db.js";
import { listEvents } from "../src/events.js";
import { harnessContainmentPickupBlocked, startContainmentRechecks } from "../src/harness-containment.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { createNotificationTick, savePushSubscription } from "../src/push.js";
import { openQuarantineQuestion, openQuarantineQuestions, registerAllotmentStop, registerQuarantine } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { getTask, settleQuestionAsObserved } from "../src/tasks.js";
import { FakeClock, FakePushClient, unusedLanding } from "./fakes.js";
import { api, type BootOptions, bootTidepool, HOUR, registerWork, type Tidepool, unhandledRejectionsDuring } from "./harness.js";

/** 封じ込めの観測不能(ADR 0537)の、その場の1回の撃ち直し・停止・測り直し・通知・回答。どの終わり方が観測不能かは検査ごとのテストが言う(人間面・
 *  sandbox・Claude の版とツール面・Codex の preflight)。Board call の口の版の読みは board-call.test.ts、停止の範囲と破れとの入れ替わりは
 *  quarantine.test.ts。 */

const MIN = 60 * 1000;
const PASS: ContainmentCapability = { available: true };
const NO_ANSWER: ContainmentCapability = { available: false, unobservable: true, reason: "no answer within the limit" };
const STILL_NO_ANSWER: ContainmentCapability = { available: false, unobservable: true, reason: "no answer the second time" };
const BREACH: ContainmentCapability = { available: false, reason: "canary could write outside" };

let db: Db;
let t: Tidepool | undefined;
let logged: ReturnType<typeof vi.spyOn>;
const clock = new FakeClock();
const now = () => clock.now();
beforeEach(() => {
  db = openDb(":memory:");
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await t?.stop();
  t = undefined;
  vi.restoreAllMocks();
});

/** 答えを順に返す検査。用意した数を超えて撃たれたら投げる。`during` は1回目の検査の間に起きること。 */
function answering(answers: ContainmentCapability[], during: () => void = () => {}) {
  let calls = 0;
  return vi.fn(async () => {
    const answer = answers[calls++];
    if (!answer) throw new Error("the check ran more often than this test allows");
    if (calls === 1) during();
    return answer;
  });
}

const pickupBlocked = (check: () => Promise<ContainmentCapability>) => harnessContainmentPickupBlocked(db, "codex", check, now);
const openQuestion = () => openQuarantineQuestion(db, "harnessContainment", "codex");
/** codex の封じ込めの開いた停止の種類。 */
const openStops = () => (["harnessContainment", "harnessContainmentUnobservable"] as const).filter((kind) => openQuarantineQuestion(db, kind, "codex"));
const stopAllotment = () => registerAllotmentStop(db, { unit: "board_call", resource: "memory", amount: 1 }, "The probe Board call", now());

it("容器の機構前提の不成立は観測不能と名乗らない(ADR 0537 決定2)", async () => {
  expect(await composeCommonContainment(() => containerRuntimeFor("darwin", "home-1").preflight(), async () => NO_ANSWER)()).toEqual({
    available: false,
    reason: expect.any(String),
  });
});

it("1回目が観測不能で撃ち直しが合格なら pickup は止まらず question は立たず、1回目の理由が log に残る", async () => {
  const check = answering([NO_ANSWER, PASS]);

  expect(await pickupBlocked(check)).toBe(false);

  expect(check).toHaveBeenCalledTimes(2);
  expect(openQuestion()).toBeUndefined();
  expect(logged.mock.calls.flat().join("\n")).toContain("no answer within the limit");
});

it("不成立は撃ち直されず、すぐ harnessContainment が立つ", async () => {
  const check = answering([BREACH]);

  expect(await pickupBlocked(check)).toBe(true);

  expect(check).toHaveBeenCalledTimes(1);
  expect(getTask(db, openQuestion()!.id)?.purpose).toContain("canary could write outside");
});

it.each([
  ["2回とも観測不能", STILL_NO_ANSWER, "no answer the second time", "harnessContainmentUnobservable"],
  ["撃ち直しが不成立", BREACH, "canary could write outside", "harnessContainment"],
] as const)("%sなら、撃ち直しの理由でその種類の停止だけが1枚立ち、3回目は撃たれない", async (_, second, reason, kind) => {
  const check = answering([NO_ANSWER, second]);

  expect(await pickupBlocked(check)).toBe(true);
  expect(await pickupBlocked(check)).toBe(true); // 開いている間は撃たない

  expect(check).toHaveBeenCalledTimes(2);
  expect(openStops()).toEqual([kind]);
  expect(getTask(db, openQuarantineQuestion(db, kind, "codex")!.id)?.purpose).toContain(reason);
});

it("検査の途中で Board call の口が観測不能の停止を立て、撃ち直しが合格したら、question は開いたまま残らず pickup は止まらない(ADR 0537 決定4)", async () => {
  const check = answering([NO_ANSWER, PASS], () => registerQuarantine(db, "harnessContainmentUnobservable", "codex", "the version was not read", now()));

  expect(await pickupBlocked(check)).toBe(false);

  expect(openStops()).toEqual([]);
});

it("検査の間に harnessContainment が開いたら、検査が合格しても pickup は止まり、その question は開いたまま残る", async () => {
  const check = answering([PASS], () => registerQuarantine(db, "harnessContainment", "codex", "a running session saw a breach", now()));

  expect(await pickupBlocked(check)).toBe(true);

  expect(openStops()).toEqual(["harnessContainment"]);
});

it("1回目の検査の間に取り分の停止が開いたら、撃ち直さずに pickup を止め、封じ込めの停止は立てない(ADR 0477 決定6)", async () => {
  const check = answering([NO_ANSWER], stopAllotment);

  expect(await pickupBlocked(check)).toBe(true);

  expect(check).toHaveBeenCalledTimes(1);
  expect(openStops()).toEqual([]);
});

it("1回目の検査の間に harnessContainment が開いたら、撃ち直さずにその question を残す", async () => {
  const check = answering([NO_ANSWER], () => registerQuarantine(db, "harnessContainment", "codex", "expected 1, observed 2", now()));

  expect(await pickupBlocked(check)).toBe(true);

  expect(check).toHaveBeenCalledTimes(1);
  expect(openStops()).toEqual(["harnessContainment"]);
  expect(getTask(db, openQuestion()!.id)?.purpose).toContain("expected 1, observed 2");
});

const registryUnreadable = () => {
  throw new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "agents.yaml does not parse" });
};

describe("盤面の測り直し(ADR 0537 決定4)", () => {
  const openId = () => openQuarantineQuestion(db, "harnessContainmentUnobservable", "codex")?.id;
  /** 観測不能の停止を1枚立てて測り直しを待たせる。`id` はその question。 */
  function stopped(check: () => Promise<ContainmentCapability>, unused: () => boolean = () => false) {
    const pollNow = vi.fn();
    const rechecks = startContainmentRechecks({ db, clock, check, unused, pollNow });
    registerQuarantine(db, "harnessContainmentUnobservable", "codex", "no answer", now());
    rechecks.arm("codex");
    return { rechecks, pollNow, id: openId()! };
  }

  it("5分後の測り直しが合格すると、回答なしで解けた記録を残して question が閉じ、poll を起こし、もう測らない", async () => {
    const check = answering([PASS]);
    const { pollNow, id } = stopped(check);

    await clock.advance(5 * MIN - 1);
    expect(check).not.toHaveBeenCalled();
    await clock.advance(1);

    expect(getTask(db, id)?.status).toBe("done");
    expect(listEvents(db, id).at(-1)?.payload).toEqual({ kind: "quarantine_released", quarantine: "harnessContainmentUnobservable", value: "codex" });
    expect(pollNow).toHaveBeenCalledTimes(1);
    await clock.advance(HOUR);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("観測不能のままなら撃ち直さず、理由を log に残して開いたまま、測り直しが終わってから5分後に次を測る", async () => {
    let answer!: (capability: ContainmentCapability) => void;
    const check = vi.fn(() => new Promise<ContainmentCapability>((resolve) => (answer = resolve)));
    const { pollNow, id } = stopped(check);

    await clock.advance(5 * MIN);
    await clock.advance(3 * MIN); // 検査に3分かかった
    answer(STILL_NO_ANSWER);
    await new Promise((resolve) => setImmediate(resolve));
    await clock.advance(5 * MIN - 1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(openId()).toBe(id);
    expect(logged.mock.calls.flat().join("\n")).toContain("no answer the second time");
    expect(pollNow).not.toHaveBeenCalled();

    await clock.advance(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("同じ停止を何度待たせても、次の測り直しは延びず、重ならない", async () => {
    const check = answering([PASS]);
    const { rechecks } = stopped(check);

    await clock.advance(4 * MIN);
    rechecks.arm("codex");
    await clock.advance(1 * MIN);

    expect(check).toHaveBeenCalledTimes(1);
    expect(openStops()).toEqual([]);
  });

  it("破れていれば harnessContainment に替わり、その後は検査が合格する状態になっても測り直されず解けない", async () => {
    const check = answering([BREACH, PASS]);
    const { pollNow } = stopped(check);

    await clock.advance(HOUR);

    expect(check).toHaveBeenCalledTimes(1);
    expect(openStops()).toEqual(["harnessContainment"]);
    expect(getTask(db, openQuestion()!.id)?.purpose).toContain("canary could write outside");
    expect(pollNow).not.toHaveBeenCalled();
  });

  it("測り直しの間に破れの question に替わったら、合格してもその question は開いたまま残る", async () => {
    stopped(answering([PASS], () => registerQuarantine(db, "harnessContainment", "codex", "a running session saw a breach", now())));

    await clock.advance(5 * MIN);

    expect(openStops()).toEqual(["harnessContainment"]);
  });

  it("使われていない Harness の question は、測らずに、破れの question を立てずに閉じる", async () => {
    const check = answering([]);
    const { id } = stopped(check, () => true);

    await clock.advance(5 * MIN);

    expect(check).not.toHaveBeenCalled();
    expect(openStops()).toEqual([]);
    expect(getTask(db, id)?.status).toBe("done");
  });

  it("registry が読めず使われているか判定できなければ、測らずに開いたまま、次の測り直しが5分後に来る", async () => {
    const check = answering([PASS]);
    const unused = vi.fn((): boolean => false).mockImplementationOnce(registryUnreadable);
    stopped(check, unused);

    await clock.advance(5 * MIN);
    expect(check).not.toHaveBeenCalled();
    expect(openStops()).toEqual(["harnessContainmentUnobservable"]);

    await clock.advance(5 * MIN);
    expect(openStops()).toEqual([]);
  });

  it.each([
    ["合格", PASS],
    ["不成立", BREACH],
  ])("取り分の停止が開いている間の測り直しは、%sでも結果を使わず次を置く(ADR 0477 決定6)", async (_, answer) => {
    const check = answering([answer, PASS]);
    const { pollNow } = stopped(check);
    stopAllotment();

    await clock.advance(5 * MIN);
    expect(openStops()).toEqual(["harnessContainmentUnobservable"]);
    expect(pollNow).not.toHaveBeenCalled();

    const allotment = openQuarantineQuestions(db, "workerAllotment").values().next().value!;
    settleQuestionAsObserved(db, allotment, null, now());
    await clock.advance(5 * MIN);
    expect(openStops()).toEqual([]);
  });

  it("起動時の測り直しは、開いた question があるときだけ待たずに測り、測ったかを答える", async () => {
    const check = answering([STILL_NO_ANSWER, PASS]);
    const rechecks = startContainmentRechecks({ db, clock, check, unused: () => false, pollNow() {} });
    expect(await rechecks.atStartup("codex")).toBe(false);
    registerQuarantine(db, "harnessContainmentUnobservable", "codex", "no answer", now());

    expect(await rechecks.atStartup("codex")).toBe(true);
    expect(check).toHaveBeenCalledTimes(1);

    await clock.advance(5 * MIN);
    expect(openStops()).toEqual([]);
  });

  it("待っている停止を起動時に測り直しても、次の測り直しは5分ごとに1回だけ", async () => {
    const check = vi.fn(async () => STILL_NO_ANSWER);
    const { rechecks } = stopped(check);

    await clock.advance(1 * MIN);
    await rechecks.atStartup("codex");
    expect(check).toHaveBeenCalledTimes(1);

    await clock.advance(5 * MIN);
    expect(check).toHaveBeenCalledTimes(2);
    await clock.advance(5 * MIN);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("測っている最中に起動時の測り直しが重なっても、その後の測り直しは5分ごとに1回だけ", async () => {
    const answers: ((capability: ContainmentCapability) => void)[] = [];
    const check = vi.fn(() => new Promise<ContainmentCapability>((resolve) => answers.push(resolve)));
    const { rechecks } = stopped(check);

    await clock.advance(5 * MIN);
    const atStartup = rechecks.atStartup("codex");
    answers[0]!(STILL_NO_ANSWER);
    await new Promise((resolve) => setImmediate(resolve));
    await clock.advance(1 * MIN);
    answers[1]!(STILL_NO_ANSWER);
    await atStartup;
    await clock.advance(5 * MIN);

    expect(check).toHaveBeenCalledTimes(3);
  });

  it("止めた後に待たせても、DB を読まず、測り直さない", async () => {
    const check = answering([]);
    const { rechecks } = stopped(check);
    rechecks.stop();
    db.close();

    rechecks.arm("codex");
    await clock.advance(HOUR);

    expect(check).not.toHaveBeenCalled();
  });

  it("検査が投げても、次の測り直しは来る", async () => {
    const check = vi.fn(async () => PASS).mockRejectedValueOnce(new Error("a board bug"));
    stopped(check);

    expect(await unhandledRejectionsDuring(() => clock.advance(5 * MIN))).toEqual([expect.objectContaining({ message: "a board bug" })]);
    expect(openStops()).toEqual(["harnessContainmentUnobservable"]);

    await clock.advance(5 * MIN);
    expect(openStops()).toEqual([]);
  });

  it("止めれば、待っている測り直しは来ず、走っている測り直しの答えも使われない", async () => {
    const waiting = answering([]);
    stopped(waiting).rechecks.stop();
    await clock.advance(HOUR);
    expect(waiting).not.toHaveBeenCalled();

    let answer!: (capability: ContainmentCapability) => void;
    const running = startContainmentRechecks({ db, clock, check: () => new Promise((resolve) => (answer = resolve)), unused: () => false, pollNow() {} });
    running.arm("codex");
    await clock.advance(5 * MIN);
    running.stop();
    db.close();
    answer(PASS);
    expect(await unhandledRejectionsDuring(() => clock.advance(HOUR))).toEqual([]);
  });
});

describe("観測不能の question の通知(ADR 0537 決定7)", () => {
  // 既定の Quiet hours は 23:00–07:00(Asia/Tokyo)
  const NOON = new Date("2026-01-01T12:00:00+09:00");
  const MIDNIGHT = new Date("2026-01-01T00:00:00+09:00");
  const SEVEN_AM = new Date("2026-01-01T07:00:00+09:00");
  let rechecks: ReturnType<typeof startContainmentRechecks>;
  afterEach(() => rechecks.stop());

  /** 観測不能の停止を1枚立てる。`tickAt` は通知の poll をその時刻で1回まわし、それまでに送った push の URL(Digest は本文)を返す。 */
  function notified(check: () => Promise<ContainmentCapability>, { unused = () => false, from = NOON }: { unused?: () => boolean; from?: Date } = {}) {
    savePushSubscription(db, { endpoint: "https://push.example/abc", p256dh: "k", auth: "a" });
    const push = new FakePushClient();
    let at = from;
    const tick = createNotificationTick(db, push, () => at);
    rechecks = startContainmentRechecks({ db, clock, check, unused, pollNow() {} });
    registerQuarantine(db, "harnessContainmentUnobservable", "codex", "no answer", now());
    rechecks.arm("codex");
    const id = openQuarantineQuestion(db, "harnessContainmentUnobservable", "codex")!.id;
    const tickAt = async (time: Date) => {
      at = time;
      await tick.run();
      return push.sent.map(({ payload }) => (payload.title === "Good morning" ? payload.body : payload.url));
    };
    return { tickAt, url: `/?question=${id}` };
  }

  it.each([
    ["5分後", () => clock.advance(5 * MIN)],
    ["起動時", () => rechecks.atStartup("codex")],
  ] as const)("最初の測り直し(%s)より前は push されず、それが観測不能なら1件送られ、その後の測り直しでは増えない", async (_, first) => {
    const { tickAt, url } = notified(async () => STILL_NO_ANSWER);
    expect(await tickAt(NOON)).toEqual([]);

    await first();
    expect(await tickAt(NOON)).toEqual([url]);

    await clock.advance(HOUR);
    expect(await tickAt(NOON)).toEqual([url]);
  });

  it("最初の測り直しの検査が投げても、答えを得ていないので push が送られる", async () => {
    const { tickAt, url } = notified(async () => {
      throw new Error("a board bug");
    });

    await unhandledRejectionsDuring(() => clock.advance(5 * MIN));

    expect(await tickAt(NOON)).toEqual([url]);
  });

  it("最初の測り直しが合格すれば、通知は1件も送られない", async () => {
    const { tickAt } = notified(async () => PASS);

    await clock.advance(5 * MIN);

    expect(await tickAt(NOON)).toEqual([]);
  });

  it("最初の測り直しで替わった harnessContainment の question は、すぐ push される", async () => {
    const { tickAt } = notified(async () => BREACH);

    await clock.advance(5 * MIN);

    expect(await tickAt(NOON)).toEqual([`/?question=${openQuestion()!.id}`]);
  });

  it("人間の回答の検査は、2回とも観測不能でも測り直しに数えず、push は送られない", async () => {
    const { tickAt } = notified(answering([]));

    await expect(answerTo("harnessContainmentUnobservable", "codex", answering([NO_ANSWER, STILL_NO_ANSWER])).answer()).rejects.toThrow("no answer the second time");

    expect(await tickAt(NOON)).toEqual([]);
  });

  it.each([
    ["観測不能", async () => STILL_NO_ANSWER],
    ["例外", async () => Promise.reject(new Error("a board bug"))],
  ])("取り分の停止で結果を使わなかった測り直しは、%sでも数えず、push は取り分の停止の1件だけ", async (_, check) => {
    const { tickAt } = notified(check);
    stopAllotment();

    await unhandledRejectionsDuring(() => clock.advance(5 * MIN));

    expect(await tickAt(NOON)).toEqual([`/?question=${openQuarantineQuestions(db, "workerAllotment").values().next().value}`]);
  });

  it("registry が読めずに測らなかった回は測り直しに数えず、push は送られない", async () => {
    const { tickAt } = notified(answering([]), { unused: registryUnreadable });

    await clock.advance(5 * MIN);

    expect(await tickAt(NOON)).toEqual([]);
  });

  it("Quiet hours の中では送られず、明けたときに開いていて測り直しでも測れていなければ Digest の件数に入る", async () => {
    const { tickAt } = notified(async () => STILL_NO_ANSWER, { from: MIDNIGHT });

    await clock.advance(5 * MIN);

    expect(await tickAt(MIDNIGHT)).toEqual([]);
    expect(await tickAt(SEVEN_AM)).toEqual([expect.stringMatching(/^1 questions /)]);
    expect(await tickAt(NOON)).toHaveLength(1);
  });

  it("Quiet hours が最初の測り直しより前に明けたら Digest の件数に入らず、その測り直しが観測不能で終わった後に push される", async () => {
    const { tickAt, url } = notified(async () => STILL_NO_ANSWER, { from: MIDNIGHT });

    const digest = await tickAt(SEVEN_AM);
    expect(digest.filter((body) => !body.startsWith("0 questions "))).toEqual([]);

    await clock.advance(5 * MIN);
    expect(await tickAt(NOON)).toEqual([...digest, url]);
  });
});

const nestedProbe = (answer: ContainmentCapability) => vi.fn(async () => answer);

/** 回答の受理の検査を、開いた question への回答として撃つ。 */
function answerTo(kind: "harnessContainment" | "harnessContainmentUnobservable" | "containment", value: string | null, check: () => Promise<ContainmentCapability>, nested = nestedProbe(PASS)) {
  registerQuarantine(db, kind, value, "it broke", now());
  const question = getTask(db, openQuarantineQuestion(db, kind, value)!.id)!;
  const checks = quarantineChecks({ quarantineResolvers: {}, db, clock, [kind === "containment" ? "containment" : "harnessContainment"]: check, nestedDiscoveryProbe: nested });
  return {
    id: question.id,
    answer: () => submitAnswer({ db, pollNow() {}, quarantineChecks: checks, landing: unusedLanding }, getTask(db, question.id)!, [question.question_items![0]!.options[0]!], undefined, now, "webui"),
    status: () => getTask(db, question.id)?.status,
  };
}

it.each([
  ["harnessContainment", "claude-code"],
  ["harnessContainment", "codex"],
  ["harnessContainmentUnobservable", "codex"],
  ["containment", null],
] as const)("%s(%s)の question への回答は、検査が1回目だけ観測不能なら撃ち直しで受理され、1回目の理由が log に残る", async (kind, value) => {
  const check = answering([NO_ANSWER, PASS]);
  const q = answerTo(kind, value, check);

  await q.answer();

  expect(check).toHaveBeenCalledTimes(2);
  expect(q.status()).toBe("done");
  expect(logged.mock.calls.flat().join("\n")).toContain("no answer within the limit");
});

it.each([
  ["harnessContainment", "codex"],
  ["containment", null],
] as const)("%s(%s)の question への回答は、2回とも観測不能なら理由つきで拒まれ、不成立なら撃ち直さずに拒まれ、question は開いたまま残る", async (kind, value) => {
  const unanswered = answering([NO_ANSWER, STILL_NO_ANSWER]);
  const q = answerTo(kind, value, unanswered);
  await expect(q.answer()).rejects.toThrow("no answer the second time");
  expect(unanswered).toHaveBeenCalledTimes(2);

  const breached = answering([BREACH]);
  await expect(answerTo(kind, value, breached).answer()).rejects.toThrow("canary could write outside");
  expect(breached).toHaveBeenCalledTimes(1);

  expect(q.status()).toBe("todo");
});

describe("観測不能の question への回答(ADR 0537 決定6)", () => {
  const breachId = () => openQuestion()!.id;
  const breachDuring = () => registerQuarantine(db, "harnessContainment", "codex", "a running session saw a breach", now());
  const releasedDuring = (id: () => string) => () =>
    settleQuestionAsObserved(db, id(), { kind: "quarantine_released", quarantine: "harnessContainmentUnobservable", value: "codex" }, now());

  it("検査が合格すれば受理され、Claude の入れ子の skill の検査は撃たれない", async () => {
    const nested = nestedProbe(PASS);
    const q = answerTo("harnessContainmentUnobservable", "claude-code", answering([PASS]), nested);

    await q.answer();

    expect(q.status()).toBe("done");
    expect(nested).not.toHaveBeenCalled();
  });

  it("2回とも観測不能なら理由つきで拒まれ、開いたまま残る", async () => {
    const check = answering([NO_ANSWER, STILL_NO_ANSWER]);
    const q = answerTo("harnessContainmentUnobservable", "codex", check);

    await expect(q.answer()).rejects.toThrow("no answer the second time");

    expect(check).toHaveBeenCalledTimes(2);
    expect(openStops()).toEqual(["harnessContainmentUnobservable"]);
  });

  it("破れていれば、撃ち直さずに破れの question へ替わり、その question を名指して拒まれる。閉じた question への回答も同じに拒まれる", async () => {
    const check = answering([BREACH]);
    const q = answerTo("harnessContainmentUnobservable", "codex", check);

    const refusal = await q.answer().catch((err: Error) => err);

    expect(openStops()).toEqual(["harnessContainment"]);
    expect(getTask(db, breachId())?.purpose).toContain("canary could write outside");
    expect(refusal).toMatchObject({ message: expect.stringContaining(breachId()) });
    await expect(q.answer()).rejects.toThrow(breachId());
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("検査が取り分に当たったら、不成立と答えても破れの question には替わらず、拒まれて開いたまま残る(ADR 0477 決定6)", async () => {
    const q = answerTo("harnessContainmentUnobservable", "codex", answering([BREACH], stopAllotment));

    await expect(q.answer()).rejects.toThrow("canary could write outside");

    expect(openStops()).toEqual(["harnessContainmentUnobservable"]);
  });

  it.each([
    ["合格", PASS],
    ["観測不能", NO_ANSWER],
  ])("検査を待つ間に破れへ替わったら、検査が%sと答えても撃ち直さず、替わった先を名指して拒まれる", async (_, answer) => {
    const check = answering([answer], breachDuring);
    const q = answerTo("harnessContainmentUnobservable", "codex", check);

    const refusal = await q.answer().catch((err: Error) => err);

    expect(refusal).toMatchObject({ message: expect.stringContaining(breachId()) });
    expect(check).toHaveBeenCalledTimes(1);
    expect(openStops()).toEqual(["harnessContainment"]);
  });

  it.each([
    ["合格", [PASS]],
    ["観測不能", [NO_ANSWER, STILL_NO_ANSWER]],
  ])("検査を待つ間に測り直しが合格して閉じたら、検査が%sと答えても、観測で閉じたものとして返る", async (_, answers) => {
    const q = answerTo("harnessContainmentUnobservable", "codex", answering(answers, releasedDuring(() => q.id)));

    expect(await q.answer()).toMatchObject({ status: "done", settled_by_observation: "quarantine_released" });
  });
});

it("回答の1回目の検査の間に取り分の停止が開いたら撃ち直さない。前から開いていた停止は撃ち直しを妨げない", async () => {
  const hit = answering([NO_ANSWER], stopAllotment);
  await expect(answerTo("harnessContainment", "codex", hit).answer()).rejects.toThrow("no answer within the limit");
  expect(hit).toHaveBeenCalledTimes(1);

  const q = answerTo("harnessContainment", "codex", answering([NO_ANSWER, PASS]));
  await q.answer();
  expect(q.status()).toBe("done");
});

it("入れ子の skill の検査は、Harness の検査が撃ち直されても、自分が観測不能と答えても、1回の回答で1回しか撃たれない", async () => {
  const passing = nestedProbe(PASS);
  await answerTo("harnessContainment", "claude-code", answering([NO_ANSWER, PASS]), passing).answer();
  expect(passing).toHaveBeenCalledTimes(1);

  const unanswered = nestedProbe(NO_ANSWER);
  await expect(answerTo("harnessContainment", "claude-code", answering([PASS]), unanswered).answer()).rejects.toThrow("no answer within the limit");
  expect(unanswered).toHaveBeenCalledTimes(1);
});

const boardStops = async () =>
  ((await api(t!.baseUrl, "GET", "/api/tasks")).json as any[]).filter(({ type, status }) => type === "question" && status === "todo").map((q) => [q.question_quarantine_kind, q.question_quarantine_value]);

it.each(["起動時", "pickup"])("%sの検査が2回とも観測不能なら観測不能の停止が立ち、5分後の測り直しが合格すれば、回答なしで queue の task が拾われる", async (at) => {
  let answer = at === "起動時" ? NO_ANSWER : PASS;
  t = await bootTidepool({ harnessContainment: async (harness) => (harness === "claude-code" ? answer : PASS) });
  answer = NO_ANSWER;
  const task = await registerWork(t, "work behind a check that got no answer");
  await vi.waitFor(async () => expect(await boardStops()).toEqual([["harnessContainmentUnobservable", "claude-code"]]));
  expect(t.worker.started).toEqual([]);

  answer = PASS;
  await t.clock.advance(5 * MIN);

  await vi.waitFor(() => expect(t!.worker.started.map(({ id }) => id)).toEqual([task.id]));
  expect(await boardStops()).toEqual([]);
});

describe("観測不能の question が開いたままの再起動(ADR 0537 決定4)", () => {
  /** claude-code の観測不能の question を開いたまま盤面を止め、同じ家で起こし直す。 */
  async function rebooted(options: BootOptions) {
    const check = vi.fn(async (harness: string) => (harness === "claude-code" ? NO_ANSWER : PASS));
    const first = await bootTidepool({ harnessContainment: check });
    await first.stopServer();
    check.mockClear();
    await first.clock.advance(HOUR);
    expect(check).not.toHaveBeenCalled(); // 止めた盤面は測り直さない
    t = await bootTidepool({ dir: first.dir, ...options });
  }

  it("起動時に1回だけ測り直され、合格すれば閉じる", async () => {
    const check = vi.fn(async () => PASS);
    await rebooted({ harnessContainment: check });

    expect(await boardStops()).toEqual([]);
    expect(check.mock.calls).toEqual([["claude-code"], ["codex"]]);
  });

  it("使われなくなった Harness の question は、測らずに、破れの question を立てずに閉じる", async () => {
    await rebooted({ harnessContainment: async () => BREACH, quarantineResolvers: { harnessContainment: () => [] } });

    expect(await boardStops()).toEqual([]);
  });

  it("起動時に registry が読めなくても、読めるようになった後の測り直しで閉じる", async () => {
    let readable = false;
    await rebooted({
      harnessContainment: async () => PASS,
      quarantineResolvers: {
        harnessContainment: () => {
          if (readable) return ["deckhand"];
          throw new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "agents.yaml does not parse" });
        },
      },
    });
    expect(await boardStops()).toEqual([["harnessContainmentUnobservable", "claude-code"]]);

    readable = true;
    await t!.clock.advance(5 * MIN);

    await vi.waitFor(async () => expect(await boardStops()).toEqual([]));
  });
});

it("起動時と pickup の検査が毎回1回目だけ観測不能でも、question は立たず worker が拾われる", async () => {
  let calls = 0;
  t = await bootTidepool({ harnessContainment: async (harness) => (harness === "claude-code" && ++calls % 2 === 1 ? NO_ANSWER : PASS) });
  expect(calls).toBe(2);
  const task = await registerWork(t, "work behind a check that once got no answer");

  await t.clock.advance(HOUR);

  await vi.waitFor(() => expect(t!.worker.started.map(({ id }) => id)).toEqual([task.id]));
  expect(((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).filter(({ type }) => type === "question")).toEqual([]);
});
