import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardHalts } from "../src/board-halt.js";
import { createMoonshotCliAuthCheck } from "../src/claude-cli-auth.js";
import { quarantineCliAuthForProvider } from "../src/cli-auth.js";
import { openDb } from "../src/db.js";
import { openQuarantineValues } from "../src/quarantine.js";
import { listBoard } from "../src/tasks.js";
import { BOARD_CALL_USAGE, boardCallStream, PROBE_ENVELOPES, probeCommand } from "./fakes.js";
import { quarantineQuestion } from "./harness.js";
import { tempDir } from "./temp-dir.js";

/** ADR 0098 / issue #454: 401 の Provider 帰属は spawn/call 時の事実で決まり、
 *  失効した Provider を喋る agent の pickup だけが止まる。 */
describe("quarantineCliAuthForProvider(issue #454 / ADR 0098)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("moonshot の 401 は、その provider 名を背負った1択の Confirmation question を Tidepool 名義で立て、盤面全体は止まらない", () => {
    const db = openDb(":memory:");
    quarantineCliAuthForProvider(db, "moonshot", new Date(0));

    const question = quarantineQuestion(db, "providerAuth", "moonshot");
    expect(question?.title).toBe(
      "moonshot authentication is unavailable — pickup of moonshot-speaking agents is stopped",
    );
    expect(question).toBeDefined();
    expect(question?.question_items?.[0]?.options).toEqual(["authentication restored"]);
    expect(question?.question_items?.[0]?.recommendation).toBe("authentication restored");
    // 修理案内は provider ごとの網羅マップから来る — moonshot にはキーファイルの案内
    expect(question?.purpose).toContain("`~/.tidepool/moonshot-api-key`");
    expect(question?.purpose).toContain("TIDEPOOL_MOONSHOT_API_KEY_FILE");
    // 資源単位の停止は盤面全体の停止の列挙に入らない(ADR 0058 決定1)
    expect(boardHalts(db)).toEqual([]);
  });

  it("同一 provider への2度目の quarantine は question を増やさない(1資源につき確認は最大1枚)", () => {
    const db = openDb(":memory:");
    quarantineCliAuthForProvider(db, "moonshot", new Date(0));
    quarantineCliAuthForProvider(db, "moonshot", new Date(1));

    expect(listBoard(db).filter((t) => t.type === "question")).toHaveLength(1);
  });

  it("anthropic の 401 も Provider-scoped Confirmation に落ち、盤面全体は止めない", () => {
    const db = openDb(":memory:");
    quarantineCliAuthForProvider(db, "anthropic", new Date(0));

    const question = quarantineQuestion(db, "providerAuth", "anthropic");
    expect(question?.title).toBe(
      "anthropic authentication is unavailable — pickup of anthropic-speaking agents is stopped",
    );
    expect(question).toBeDefined();
    expect(boardHalts(db)).toEqual([]);
  });

  const LOGIN_STEP =
    "On the machine the board runs on (inside the VM, if it runs in one), run `claude auth login` as the user the board runs as. No restart is needed.";
  const TOKEN_STEP =
    "Run `claude setup-token`, update `CLAUDE_CODE_OAUTH_TOKEN` where the board's environment sets it (`/etc/default/tidepool` on a resident host), and restart the board.";
  it.each([
    ["無ければ `claude auth login`", undefined, LOGIN_STEP, TOKEN_STEP],
    ["空文字なら `claude auth login`", "", LOGIN_STEP, TOKEN_STEP],
    ["あれば `claude setup-token`", "sk-ant-oat01-test", TOKEN_STEP, LOGIN_STEP],
  ])("anthropic の修理の手順は盤面の env の長期 token の有無で1つに決まる: %s(ADR 0542 決定3)", (_, token, shown, hidden) => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", token);
    const db = openDb(":memory:");
    quarantineCliAuthForProvider(db, "anthropic", new Date(0));

    const purpose = quarantineQuestion(db, "providerAuth", "anthropic")?.purpose;
    expect(purpose).toContain(shown);
    expect(purpose).not.toContain(hidden);
  });

  it("providerAuth の開いた値は資源単位の quarantine 中の provider だけを返す", () => {
    const db = openDb(":memory:");
    expect(openQuarantineValues(db, "providerAuth")).toEqual([]);
    quarantineCliAuthForProvider(db, "anthropic", new Date(0));
    expect(openQuarantineValues(db, "providerAuth")).toEqual(["anthropic"]);
    quarantineCliAuthForProvider(db, "moonshot", new Date(1));
    expect(openQuarantineValues(db, "providerAuth")).toEqual(["anthropic", "moonshot"]);
  });
});

describe("createMoonshotCliAuthCheck(issue #446 — quarantine 回答受理時の再検証が撃つ moonshot 向き probe)", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function keyFileWith(key: string): Promise<string> {
    const dir = await tempDir("tidepool-moonshot-key-");
    const path = join(dir, "moonshot-api-key");
    writeFileSync(path, key, { mode: 0o600 });
    return path;
  }

  it("401 envelope は unauthorized、成功 envelope は authenticated — 判定は anthropic と同じ機械判定", async () => {
    const keyFile = await keyFileWith("sk-moonshot-test-key");
    const unauthorized = createMoonshotCliAuthCheck(keyFile, async () => ({
      exitCode: 1,
      stdout: boardCallStream({
        is_error: true,
        api_error_status: 401,
        result: "Failed to authenticate. API Error: 401 Invalid bearer token",
      }),
    }));
    await expect(unauthorized()).resolves.toEqual({ status: "unauthorized", reason: "API returned 401" });

    const authenticated = createMoonshotCliAuthCheck(keyFile, async () => ({
      exitCode: 0,
      stdout: boardCallStream({ is_error: false, result: "OK" }),
    }));
    await expect(authenticated()).resolves.toEqual({ status: "authenticated" });
  });

  it("probe は Moonshot の向き先・キーファイル由来の Bearer トークン・provider 表記のモデルを env に載せ、Claude のサブスク資格情報は除く", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oauth-should-be-scrubbed");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api-should-be-scrubbed");
    const keyFile = await keyFileWith("sk-moonshot-test-key");
    let observed: { args: string[]; env: NodeJS.ProcessEnv } | undefined;
    const check = createMoonshotCliAuthCheck(keyFile, async (_command, args, options) => {
      observed = { args, env: options.env };
      return { exitCode: 0, stdout: boardCallStream({ is_error: false, result: "OK" }) };
    });

    await check();

    expect(observed?.env.ANTHROPIC_BASE_URL).toBe("https://api.moonshot.ai/anthropic");
    expect(observed?.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-moonshot-test-key");
    expect(observed?.env.ANTHROPIC_MODEL).toBe("kimi-k3[1m]");
    expect(observed?.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(observed?.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  // ADR 0186 決定4
  it("probe の env は CLI の自動更新を閉じる", async () => {
    const keyFile = await keyFileWith("sk-moonshot-test-key");
    let observedEnv: NodeJS.ProcessEnv | undefined;
    const check = createMoonshotCliAuthCheck(keyFile, async (_command, _args, options) => {
      observedEnv = options.env;
      return { exitCode: 0, stdout: boardCallStream({ is_error: false, result: "OK" }) };
    });

    await check();

    expect(observedEnv?.DISABLE_AUTOUPDATER).toBe("1");
  });

  it("probe は1ターンに絞り、予算上限は渡さない(ADR 0475 決定1)", async () => {
    const keyFile = await keyFileWith("sk-moonshot-test-key");
    let observedArgs: string[] = [];
    const check = createMoonshotCliAuthCheck(keyFile, async (_command, args) => {
      observedArgs = args;
      return { exitCode: 0, stdout: boardCallStream({ is_error: false, result: "OK" }) };
    });

    await check();

    expect(observedArgs[observedArgs.indexOf("--max-turns") + 1]).toBe("1");
    expect(observedArgs).not.toContain("--max-budget-usd");
  });

  it("成功は usage と moonshot / kimi-k3[1m] / effort null を返し、401・行の拒否・envelope 無しでは返さない(ADR 0299 決定3)", async () => {
    const keyFile = await keyFileWith("sk-moonshot-test-key");
    const results = [];
    for (const [exitCode, envelope] of PROBE_ENVELOPES) {
      results.push(await createMoonshotCliAuthCheck(keyFile, probeCommand(exitCode, envelope))());
    }

    const boardCall = { setting: { provider: "moonshot", model: "kimi-k3[1m]", effort: null }, usage: BOARD_CALL_USAGE };
    expect(results).toEqual([
      { status: "authenticated", boardCall },
      { status: "unauthorized", reason: "API returned 401" },
      { status: "unknown", reason: "probe did not return a successful authentication result" },
      { status: "unknown", reason: "probe did not return a JSON envelope" },
    ]);
  });

  it("キーファイルが無ければ probe を撃たずに unauthorized と分類する(資格情報が無い = 認証できない)", async () => {
    const missing = join(await tempDir("tidepool-moonshot-key-"), "moonshot-api-key");
    let calls = 0;
    const check = createMoonshotCliAuthCheck(missing, async () => {
      calls += 1;
      return { exitCode: 0, stdout: boardCallStream({ is_error: false, result: "OK" }) };
    });

    const result = await check();

    expect(calls).toBe(0);
    expect(result.status).toBe("unauthorized");
    expect(result.status === "unauthorized" && result.reason).toContain("moonshot-api-key");
  });
});
