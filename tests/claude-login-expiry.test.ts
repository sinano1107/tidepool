import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cliAuthCommandThrough, createClaudeLoginExpiryRead } from "../src/claude-cli-auth.js";
import { CLI_AUTH_EXPIRY_WARNING_INTERVAL_MS, warnClaudeLoginExpiry } from "../src/cli-auth.js";
import { openDb } from "../src/db.js";
import { getTask, listBoard } from "../src/tasks.js";
import { specRecordingCall } from "./fakes.js";
import { answerQuestionViaWebui, api, bootTidepool, type Tidepool } from "./harness.js";

const DAY = 24 * 60 * 60 * 1000;
const TITLE = "Claude login expires soon";

let t: Tidepool | undefined;
// テストを走らせるホストの長期 token に依らない
beforeEach(() => void vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined));
afterEach(async () => {
  await t?.stop();
  t = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ── 期限の読み(ADR 0542 決定2)──────────────────────────────────────────────

const report = (loginExpiresAt: unknown) =>
  JSON.stringify({ loggedIn: true, email: "someone@example.com", orgName: "Someone", loginExpiresAt }, null, 2);

it("期限の読みは CLI のログイン状態の報告から loginExpiresAt だけを返す", async () => {
  const read = createClaudeLoginExpiryRead(async () => ({ exitCode: 0, stdout: report("2027-01-05T01:16:50.123Z") }));

  await expect(read()).resolves.toEqual(new Date("2027-01-05T01:16:50.123Z"));
});

it.each([
  ["ログインが無い(null)", { exitCode: 1, stdout: report(null) }],
  ["欄が無い", { exitCode: 0, stdout: "{}" }],
  ["日付でない", { exitCode: 0, stdout: report("soon") }],
  ["文字列でない", { exitCode: 0, stdout: report(1_800_000_000_000) }],
  ["JSON でない", { exitCode: 1, stdout: "error: unknown command" }],
  ["口が答えを返さない", { exitCode: null, stdout: "" }],
])("期限の読みは読めない報告を undefined にする: %s", async (_, result) => {
  await expect(createClaudeLoginExpiryRead(async () => result)()).resolves.toBeUndefined();
});

it("期限の読みは Board call の口を ambient の姿勢で通り、model を呼ばない", async () => {
  const { call, specs } = specRecordingCall();

  await createClaudeLoginExpiryRead(cliAuthCommandThrough(call, "Claude login expiry read"))();

  expect(specs).toHaveLength(1);
  expect(specs[0]).toMatchObject({ harness: "claude-code", posture: "ambient", command: "claude", args: ["--safe-mode", "auth", "status"] });
});

// ── 警告を立てる条件 ────────────────────────────────────────────────────────

const NOW = new Date("2026-12-28T00:00:00.000Z");
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY);
const warnings = (db: ReturnType<typeof openDb>) => listBoard(db).filter((task) => task.title === TITLE);

it.each([
  ["7日より先の期限には立たない", inDays(7.01), 0],
  ["7日後の期限には立つ", inDays(7), 1],
  ["直前の期限には立つ", inDays(0.01), 1],
  ["過去の期限には立たない(検知の側が扱う)", inDays(-0.01), 0],
  ["読めない期限には立たない", undefined, 0],
])("ログインの期限の警告は、%s", (_, expiresAt, count) => {
  const db = openDb(":memory:");
  warnClaudeLoginExpiry(db, expiresAt, NOW);

  expect(warnings(db)).toHaveLength(count);
});

it("警告は期限と `/login` の直し方を案内し、長期 token の手順は案内しない(ADR 0542 決定2・3)", () => {
  const db = openDb(":memory:");
  warnClaudeLoginExpiry(db, inDays(6), NOW);

  const [warning] = warnings(db);
  expect(warning?.purpose).toContain("2027-01-03T00:00:00.000Z");
  expect(warning?.purpose).toContain("run `claude auth login` as the user the board runs as");
  expect(warning?.purpose).not.toContain("setup-token");
  expect(warning?.question_items?.[0]?.options).toEqual(["logged in again", "acknowledged — I will log in later"]);
});

it("未回答の警告がある間は、別の期限にも重ねない", () => {
  const db = openDb(":memory:");
  warnClaudeLoginExpiry(db, inDays(3), NOW);
  warnClaudeLoginExpiry(db, inDays(6), NOW);

  expect(warnings(db)).toHaveLength(1);
});

it.each([
  ["数秒ずれた期限には重ねない", 5_000, 0],
  ["ちょうど1日後ろの期限には重ねない", DAY, 0],
  ["ちょうど1日手前の期限には重ねない", -DAY, 0],
  ["1日を超えて後ろの期限には新しく立つ", DAY + 1, 1],
  ["1日を超えて手前の期限には新しく立つ", -DAY - 1, 1],
])("回答済みの警告は、%s(ADR 0542 決定2)", (_, drift, count) => {
  const db = openDb(":memory:");
  warnClaudeLoginExpiry(db, inDays(3), NOW);
  answerQuestionViaWebui(db, getTask(db, warnings(db)[0]!.id)!, ["logged in again"], NOW);

  warnClaudeLoginExpiry(db, new Date(inDays(3).getTime() + drift), NOW);

  expect(warnings(db)).toHaveLength(count);
});

// ── 盤面の契機(起動時と30分タイマー)─────────────────────────────────────────

const openWarnings = async () => ((await api(t!.baseUrl, "GET", "/api/tasks")).json as any[]).filter((task) => task.title === TITLE);

it("期限が7日を切っていれば起動の時点で警告し、再起動では重ねない", async () => {
  const claudeLoginExpiry = async () => new Date(DAY);
  t = await bootTidepool({ claudeLoginExpiry });
  const warned = await openWarnings();
  expect(warned).toHaveLength(1);

  const { dir } = t;
  await t.stopServer();
  t = await bootTidepool({ dir, claudeLoginExpiry });
  expect((await openWarnings()).map((task) => task.id)).toEqual([warned[0].id]);
});

it("起動の後に7日を切った期限は、30分タイマーの読みで警告する", async () => {
  t = await bootTidepool({ claudeLoginExpiry: async () => new Date(7 * DAY + CLI_AUTH_EXPIRY_WARNING_INTERVAL_MS / 2) });
  expect(await openWarnings()).toEqual([]);

  await t.clock.advance(CLI_AUTH_EXPIRY_WARNING_INTERVAL_MS);
  expect(await openWarnings()).toHaveLength(1);
});

it("env に長期 token を持つ盤面は、起動時にもタイマーでもログインの期限を読まない", async () => {
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-test");
  const claudeLoginExpiry = vi.fn(async () => new Date(DAY));
  t = await bootTidepool({ claudeLoginExpiry });
  await t.clock.advance(CLI_AUTH_EXPIRY_WARNING_INTERVAL_MS);

  expect(claudeLoginExpiry).not.toHaveBeenCalled();
});

it("期限の読みが投げても起動は止まらず、question も立たない", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  t = await bootTidepool({
    claudeLoginExpiry: async () => {
      throw new Error("no place to run it");
    },
  });
  await t.clock.advance(CLI_AUTH_EXPIRY_WARNING_INTERVAL_MS);

  expect((await api(t.baseUrl, "GET", "/api/tasks")).json).toEqual([]);
  expect(error).toHaveBeenCalledWith("[cli-auth] could not check when the Claude login expires:", expect.any(Error));
});
