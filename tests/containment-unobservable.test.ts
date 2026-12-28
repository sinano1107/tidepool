import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { containerRuntimeFor } from "../src/cgroup-container.js";
import { type ContainmentCapability, composeCommonContainment } from "../src/containment.js";
import { type Db, openDb } from "../src/db.js";
import { harnessContainmentPickupBlocked } from "../src/harness-containment.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { openQuarantineQuestion, registerAllotmentStop, registerQuarantine } from "../src/quarantine.js";
import { getTask } from "../src/tasks.js";
import { FakeClock, unusedLanding } from "./fakes.js";
import { api, bootTidepool, HOUR, registerWork, type Tidepool } from "./harness.js";

/** 封じ込めの観測不能(ADR 0537 決定2・3)の、その場の1回の撃ち直し。どの終わり方が観測不能かは検査ごとのテストが言う(人間面・sandbox・
 *  Claude の版とツール面・Codex の preflight)。Board call の口の版の読みは board-call.test.ts。 */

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
const stopAllotment = () => registerAllotmentStop(db, { unit: "board_call", resource: "memory", amount: 1 }, "The probe Board call", now());

it("容器の機構前提の不成立は観測不能と名乗らない(ADR 0537 決定2)", async () => {
  expect(await composeCommonContainment(() => containerRuntimeFor("darwin").preflight(), async () => NO_ANSWER)()).toEqual({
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
  ["2回とも観測不能", STILL_NO_ANSWER, "no answer the second time"],
  ["撃ち直しが不成立", BREACH, "canary could write outside"],
])("%sなら、撃ち直しの理由で harnessContainment が1枚立ち、3回目は撃たれない", async (_, second, reason) => {
  const check = answering([NO_ANSWER, second]);

  expect(await pickupBlocked(check)).toBe(true);
  expect(await pickupBlocked(check)).toBe(true); // 開いている間は撃たない

  expect(check).toHaveBeenCalledTimes(2);
  expect(getTask(db, openQuestion()!.id)?.purpose).toContain(reason);
});

it("1回目の検査の間に取り分の停止が開いたら、撃ち直さずに pickup を止め、harnessContainment は立てない(ADR 0477 決定6)", async () => {
  const check = answering([NO_ANSWER], stopAllotment);

  expect(await pickupBlocked(check)).toBe(true);

  expect(check).toHaveBeenCalledTimes(1);
  expect(openQuestion()).toBeUndefined();
});

it("1回目の検査の間に harnessContainment が開いたら、撃ち直さずにその question を残す", async () => {
  const check = answering([NO_ANSWER], () => registerQuarantine(db, "harnessContainment", "codex", "expected 1, observed 2", now()));

  expect(await pickupBlocked(check)).toBe(true);

  expect(check).toHaveBeenCalledTimes(1);
  expect(getTask(db, openQuestion()!.id)?.purpose).toContain("expected 1, observed 2");
});

const nestedProbe = (answer: ContainmentCapability) => vi.fn(async () => answer);

/** 回答の受理の検査を、開いた question への回答として撃つ。 */
function answerTo(kind: "harnessContainment" | "containment", value: string | null, check: () => Promise<ContainmentCapability>, nested = nestedProbe(PASS)) {
  registerQuarantine(db, kind, value, "it broke", now());
  const question = getTask(db, openQuarantineQuestion(db, kind, value)!.id)!;
  const checks = quarantineChecks({ quarantineResolvers: {}, db, clock, [kind]: check, nestedDiscoveryProbe: nested });
  return {
    answer: () => submitAnswer({ db, pollNow() {}, quarantineChecks: checks, landing: unusedLanding }, question, ["repaired by hand"], undefined, now, "webui"),
    status: () => getTask(db, question.id)?.status,
  };
}

it.each([
  ["harnessContainment", "claude-code"],
  ["harnessContainment", "codex"],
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

it("起動時と pickup の検査が毎回1回目だけ観測不能でも、question は立たず worker が拾われる", async () => {
  let calls = 0;
  t = await bootTidepool({ harnessContainment: async (harness) => (harness === "claude-code" && ++calls % 2 === 1 ? NO_ANSWER : PASS) });
  expect(calls).toBe(2);
  const task = await registerWork(t, "work behind a check that once got no answer");

  await t.clock.advance(HOUR);

  await vi.waitFor(() => expect(t!.worker.started.map(({ id }) => id)).toEqual([task.id]));
  expect(((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).filter(({ type }) => type === "question")).toEqual([]);
});
