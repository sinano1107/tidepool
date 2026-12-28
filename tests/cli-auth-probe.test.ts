import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  type CliAuthCommand,
  cliAuthCommandThrough,
  createClaudeCliAuthCheck,
  createClaudeModelProbe,
  createMoonshotCliAuthCheck,
  createMoonshotModelProbe,
} from "../src/claude-cli-auth.js";
import { cliAuthFailure, isCapInterruptionEnvelope, rowRefusalCause } from "../src/cli-auth.js";
import { ProcessContainers } from "../src/process-container.js";
import {
  BOARD_CALL_USAGE,
  boardCallStream,
  CLI_ENVELOPE_USAGE,
  cliFailureStream,
  containerHarness,
  FakeClock,
  FakeContainerRuntime,
  FakeWorkerArea,
  PROBE_ENVELOPES,
  probeCommand,
  recordingSpawn,
  specRecordingCall,
} from "./fakes.js";
import { tempDir } from "./temp-dir.js";

it("result 行の api_error_status: 401 を確定的な認証失敗に分類する(ADR 0070)", async () => {
  const check = createClaudeCliAuthCheck(async () => ({
    exitCode: 1,
    stdout: boardCallStream({
      is_error: true,
      api_error_status: 401,
      result: "Failed to authenticate. API Error: 401 Invalid bearer token",
    }),
  }));

  await expect(check()).resolves.toEqual({ status: "unauthorized", reason: "API returned 401" });
});

it("result 文言に401があっても api_error_status が401でなければ認証失敗に分類しない", async () => {
  const check = createClaudeCliAuthCheck(async () => ({
    exitCode: 1,
    stdout: boardCallStream({
      is_error: true,
      api_error_status: 500,
      result: "a misleading message contains 401",
    }),
  }));

  await expect(check()).resolves.toEqual({
    status: "unknown",
    reason: "probe did not return a successful authentication result",
  });
});

it("401 は先に unauthorized —— envelope が subtype: error_max_budget_usd も運んでいても変わらない(issue #737)", async () => {
  const check = createClaudeCliAuthCheck(async () => ({
    exitCode: 1,
    stdout: boardCallStream({
      is_error: true,
      api_error_status: 401,
      subtype: "error_max_budget_usd",
      result: "Failed to authenticate. API Error: 401 Invalid bearer token",
    }),
  }));

  await expect(check()).resolves.toEqual({ status: "unauthorized", reason: "API returned 401" });
});

it("成功したJSON envelope は認証済みと判定する", async () => {
  const check = createClaudeCliAuthCheck(async () => ({
    exitCode: 0,
    stdout: boardCallStream({ is_error: false, result: "OK" }),
  }));

  await expect(check()).resolves.toEqual({ status: "authenticated" });
});

it("probe は1ターンに絞り、予算上限は渡さない(ADR 0475 決定1)", async () => {
  let observedArgs: string[] = [];
  const check = createClaudeCliAuthCheck(async (_command, args) => {
    observedArgs = args;
    return { exitCode: 0, stdout: boardCallStream({ is_error: false, result: "OK" }) };
  });

  await check();

  expect(observedArgs[observedArgs.indexOf("--max-turns") + 1]).toBe("1");
  expect(observedArgs).not.toContain("--max-budget-usd");
});

it("認証 probe は Board call の口を通り、口が答えを返さなければ(上限到達)判定不能に倒れる", async () => {
  const spawn = recordingSpawn();
  const clock = new FakeClock();
  const { boardCall } = containerHarness(new ProcessContainers(new FakeContainerRuntime(spawn.spawn), new FakeWorkerArea()), clock);
  const result = createClaudeCliAuthCheck(cliAuthCommandThrough(boardCall, "Claude authentication probe"))();
  await vi.waitFor(() => expect(spawn.calls.map((c) => c.command)).toEqual(["claude"]));

  await clock.advance(60_000);

  await expect(result).resolves.toEqual({ status: "unknown", reason: "probe did not return a JSON envelope" });
});

/** 認証失敗の証拠(ADR 0070 決定4 / ADR 0542 決定1): 401 か、状態番号の無い失敗に CLI が付けた種類 `authentication_failed`。 */
it.each([
  ["401", { is_error: true, api_error_status: 401 }, null, "API returned 401"],
  ["番号が null の authentication_failed", { is_error: true, api_error_status: null }, "authentication_failed", "CLI reported authentication_failed with no API status"],
  ["番号が null の server_error(ネットワーク断)", { is_error: true, api_error_status: null }, "server_error", null],
  ["403 の authentication_failed", { is_error: true, api_error_status: 403 }, "authentication_failed", null],
  ["成功した result", { is_error: false, api_error_status: null }, "authentication_failed", null],
  ["種類を持たず文言だけが401の失敗", { is_error: true, api_error_status: null, result: "API Error: 401" }, null, null],
  ["429", { is_error: true, api_error_status: 429 }, "rate_limit", null],
  ["result の無い走行", null, "authentication_failed", null],
])("認証失敗の証拠: %s", (_, envelope, syntheticError, reason) => {
  expect(cliAuthFailure(envelope, syntheticError)).toBe(reason);
});

/** 上限到達による中断(ADR 0104 決定2)の述語。認証の述語と同じ場所・同じ確度で
 *  「envelope の構造化フィールド一点」だけを見る。 */
it("result envelope の api_error_status: 429 だけを上限到達による中断に分類する(ADR 0104 決定2)", () => {
  // #447 のライブ検証(2026-08-24、Claude Code 2.1.241)の逐語
  expect(
    isCapInterruptionEnvelope({
      is_error: true,
      subtype: "success",
      api_error_status: 429,
      terminal_reason: "api_error",
      result: "You've hit your session limit · resets 10:20pm (Asia/Tokyo)",
    }),
  ).toBe(true);
});

it("401 / 500 の envelope は上限到達による中断ではない — 認証失敗と混ざらない", () => {
  expect(isCapInterruptionEnvelope({ is_error: true, api_error_status: 401 })).toBe(false);
  expect(isCapInterruptionEnvelope({ is_error: true, api_error_status: 500 })).toBe(false);
});

it("api_error_status を伴わない「session limit」の文言からは推測しない", () => {
  expect(
    isCapInterruptionEnvelope({
      is_error: true,
      result: "You've hit your session limit · resets 10:20pm (Asia/Tokyo)",
    }),
  ).toBe(false);
  // stream 中の rate_limit_event も判定の根拠にしない(ADR 0104 決定2)
  expect(
    isCapInterruptionEnvelope({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour" },
    }),
  ).toBe(false);
  expect(isCapInterruptionEnvelope(null)).toBe(false);
});

/** 行の拒否(GLOSSARY.md / ADR 0184 決定3・ADR 0187 決定1)の証拠の分類。401 / 429 と同じ形で、envelope の
 *  構造化フィールド一点だけを見る。 */
it("result envelope の api_error_status: 404 だけを行の拒否に分類する(ADR 0184 決定3)", () => {
  // moonshot(Claude CLI 2.1.286)が未知の id に返した envelope の形(2026-10-01 実測、#1249)
  expect(
    rowRefusalCause({
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 404,
      total_cost_usd: 0,
      modelUsage: {},
    }),
  ).toBe("api_404");
  expect(rowRefusalCause({ is_error: true, api_error_status: 401 })).toBeNull();
  expect(rowRefusalCause({ is_error: true, api_error_status: 429 })).toBeNull();
  expect(cliAuthFailure({ is_error: true, api_error_status: 404 }, null)).toBeNull();
  expect(isCapInterruptionEnvelope({ is_error: true, api_error_status: 404 })).toBe(false);
});

it("api_error_status を伴わない文言(result の本文・stderr の unrecognized_model)からは行の拒否と推測しない", () => {
  expect(rowRefusalCause({ is_error: true, result: "API Error: 404 model not found" })).toBeNull();
  // stderr の `[claude-code:unrecognized_model]` は走る `kimi-k3[1m]` でも出る(2026-10-01 実測)
  expect(rowRefusalCause({ is_error: true, result: "[claude-code:unrecognized_model] kimi-k3[1m]" })).toBeNull();
  expect(rowRefusalCause(null)).toBeNull();
});

/** CLI の版が model の最低版に届かない拒否の result 行。2.1.285 以降の実物の result 行は観測していない ——
 *  2.1.286 の result 行の schema から組み立てた(#1267)。`result` の文は 2.1.241 で debug 出力に実測した API の本文。 */
const VERSION_TOO_OLD = {
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: 400,
  api_error_code: "claude_code_version_too_old",
  api_error: "claude_code_version_too_old",
  result:
    "Claude Code 2.1.241 does not support this model; version 2.1.251 or newer is required. " +
    "Run 'claude update', or update the Claude desktop app, then try again.",
  total_cost_usd: 0,
  modelUsage: {},
};

it("result envelope の api_error_code: claude_code_version_too_old を CLI の版の古さに分類する(ADR 0187 決定1)", () => {
  expect(rowRefusalCause(VERSION_TOO_OLD)).toBe("cli_version_too_old");
  expect(cliAuthFailure(VERSION_TOO_OLD, null)).toBeNull();
  expect(isCapInterruptionEnvelope(VERSION_TOO_OLD)).toBe(false);
});

it("api_error_code を伴わない 400・文言・api_error からは CLI の版の古さと推測しない", () => {
  const { api_error_code: _, ...withoutCode } = VERSION_TOO_OLD;
  // api_error は CLI の enum で、サーバの識別子ではない(ADR 0187 決定1)
  expect(rowRefusalCause(withoutCode)).toBeNull();
  expect(rowRefusalCause({ type: "result", is_error: true, api_error_status: 400 })).toBeNull();
  expect(rowRefusalCause({ type: "result", is_error: true, result: VERSION_TOO_OLD.result })).toBeNull();
  // 2.1.241 は API の details を result 行に載せず、api_error_code も api_error も無い(#1267 の実測)
  expect(
    rowRefusalCause({ type: "result", subtype: "success", is_error: true, api_error_status: 400, result: VERSION_TOO_OLD.result }),
  ).toBeNull();
});

/** 行の Quarantine の回答時の probe(ADR 0184 決定5)。 */
it("行の probe はその id を --model に載せて1ターン走らせ、404 は refused・401 は unauthorized", async () => {
  const envelopes: Array<[number, object]> = [
    [1, { is_error: true, subtype: "success", api_error_status: 404 }],
    [1, { is_error: true, api_error_status: 401 }],
    [0, { is_error: false, result: "OK" }],
    [1, { is_error: true, api_error_status: 500 }],
  ];
  const args: string[][] = [];
  const probe = createClaudeModelProbe(async (_command, observed) => {
    args.push(observed);
    const [exitCode, envelope] = envelopes[args.length - 1]!;
    return { exitCode, stdout: boardCallStream(envelope) };
  });

  const results = [];
  for (const _ of envelopes) results.push((await probe("claude-fable-5-1")).status);

  expect(results).toEqual(["refused", "unauthorized", "runs", "unknown"]);
  expect(args[0]!.join(" ")).toContain("--model claude-fable-5-1");
  // ADR 0475 決定1: 予算上限は1ターンの呼び出しを切れないので、probe は渡さない
  expect(args[0]![args[0]!.indexOf("--max-turns") + 1]).toBe("1");
  expect(args[0]).not.toContain("--max-budget-usd");
});

it("行の probe は CLI の版の古さも refused と読み、理由に原因を名指す(ADR 0187 決定3)", async () => {
  const probe = createClaudeModelProbe(async () => ({ exitCode: 1, stdout: boardCallStream(VERSION_TOO_OLD) }));

  const result = await probe("claude-fable-5-1");

  expect(result.status).toBe("refused");
  expect(result).toMatchObject({ reason: expect.stringContaining("this board's Claude Code CLI is older than this model requires") });
});

it("moonshot の行の probe は --model と ANTHROPIC_MODEL の両方にその id を載せる(worker の spawn と同じ)", async () => {
  const keyFile = await moonshotKeyFile();
  let observed: { args: string[]; env: NodeJS.ProcessEnv } | undefined;
  const probe = createMoonshotModelProbe(keyFile, async (_command, args, { env }) => {
    observed = { args, env };
    return { exitCode: 0, stdout: boardCallStream({ is_error: false, result: "OK" }) };
  });

  expect(await probe("kimi-k2-5")).toEqual({ status: "runs" });
  expect(observed!.args.join(" ")).toContain("--model kimi-k2-5");
  expect(observed!.env.ANTHROPIC_MODEL).toBe("kimi-k2-5");
  // ADR 0475 決定1: 予算上限は1ターンの呼び出しを切れないので、probe は渡さない
  expect(observed!.args[observed!.args.indexOf("--max-turns") + 1]).toBe("1");
  expect(observed!.args).not.toContain("--max-budget-usd");
});

/** model turn を立てる probe は、envelope が usage を持つときだけ status と一緒に usage と撃った設定を返す(ADR 0299 決定1・3・4)。
 *  401 / 行の拒否 / envelope 無しは usage を返さず、status の読み方は変わらない。429 はファイル末尾の4本が釘付けする。 */
it("Claude の認証 probe は成功で usage と anthropic / haiku / low を返し、401・行の拒否・envelope 無しでは返さない", async () => {
  const results = [];
  for (const [exitCode, envelope] of PROBE_ENVELOPES) results.push(await createClaudeCliAuthCheck(probeCommand(exitCode, envelope))());

  const boardCall = { setting: { provider: "anthropic", model: "haiku", effort: "low" }, usage: BOARD_CALL_USAGE };
  expect(results).toEqual([
    { status: "authenticated", boardCall },
    { status: "unauthorized", reason: "API returned 401" },
    { status: "unknown", reason: "probe did not return a successful authentication result" },
    { status: "unknown", reason: "probe did not return a JSON envelope" },
  ]);
});

it("Claude の model probe は成功で usage と anthropic / その id / low を返し、401・行の拒否・envelope 無しでは返さない", async () => {
  const results = [];
  for (const [exitCode, envelope] of PROBE_ENVELOPES) {
    results.push(await createClaudeModelProbe(probeCommand(exitCode, envelope))("claude-fable-5-1", "high"));
  }

  const boardCall = { setting: { provider: "anthropic", model: "claude-fable-5-1", effort: "low" }, usage: BOARD_CALL_USAGE };
  expect(results).toEqual([
    { status: "runs", boardCall },
    { status: "unauthorized", reason: "API returned 401" },
    { status: "refused", reason: "API returned 404 for this model id" },
    { status: "unknown", reason: "probe did not return a JSON envelope" },
  ]);
});

it("Moonshot の model probe は成功で usage と moonshot / その id / effort null を返し、401・行の拒否・envelope 無しでは返さない", async () => {
  const keyFile = await moonshotKeyFile();
  const results = [];
  for (const [exitCode, envelope] of PROBE_ENVELOPES) results.push(await createMoonshotModelProbe(keyFile, probeCommand(exitCode, envelope))("kimi-k2-5"));

  const boardCall = { setting: { provider: "moonshot", model: "kimi-k2-5", effort: null }, usage: BOARD_CALL_USAGE };
  expect(results).toEqual([
    { status: "runs", boardCall },
    { status: "unauthorized", reason: "API returned 401" },
    { status: "refused", reason: "API returned 404 for this model id" },
    { status: "unknown", reason: "probe did not return a JSON envelope" },
  ]);
});

/** 上限到達による中断の 429 は usage の欄を持っても行を書かない —— 判定は 429 の証拠で、usage の値ではない(ADR 0299 追記、#2486)。 */
const capped = probeCommand(1, { ...CLI_ENVELOPE_USAGE, is_error: true, api_error_status: 429 });
const cappedProbes = {
  "Claude の認証 probe": async () => createClaudeCliAuthCheck(capped)(),
  "Claude の model probe": async () => createClaudeModelProbe(capped)("claude-fable-5-1"),
  "Moonshot の認証 probe": async () => createMoonshotCliAuthCheck(await moonshotKeyFile(), capped)(),
  "Moonshot の model probe": async () => createMoonshotModelProbe(await moonshotKeyFile(), capped)("kimi-k2-5"),
};
for (const [name, probe] of Object.entries(cappedProbes)) {
  it(`${name}は usage つきの 429 で usage を返さない(ADR 0299 追記、#2486)`, async () => {
    expect(await probe()).not.toHaveProperty("boardCall");
  });
}

const probes = {
  "Claude の認証 probe": async (command: CliAuthCommand) => createClaudeCliAuthCheck(command)(),
  "Claude の model probe": async (command: CliAuthCommand) => createClaudeModelProbe(command)("claude-fable-5-1"),
  "Moonshot の認証 probe": async (command: CliAuthCommand) => createMoonshotCliAuthCheck(await moonshotKeyFile(), command)(),
  "Moonshot の model probe": async (command: CliAuthCommand) => createMoonshotModelProbe(await moonshotKeyFile(), command)("kimi-k2-5"),
};
for (const [name, probe] of Object.entries(probes)) {
  it(`${name}は CLI が認証を諦めた失敗を、usage があっても行を返さない unauthorized と読む(ADR 0542 決定1)`, async () => {
    let args: string[] = [];
    const result = await probe(async (_command, observed) => {
      args = observed;
      return { exitCode: 1, stdout: cliFailureStream("authentication_failed", null, CLI_ENVELOPE_USAGE) };
    });

    expect(result).toEqual({ status: "unauthorized", reason: "CLI reported authentication_failed with no API status" });
    // 失敗の種類は json の envelope に無く、stream-json の合成の行だけが持つ(#394 の実測)
    expect(args.join(" ")).toContain("--output-format stream-json --verbose");
  });
}

/** 4本の probe は口へ `ambient` の姿勢で出る —— `--safe-mode` は姿勢が1度だけ運ぶ(ADR 0341 決定1・2)。 */
for (const [name, probe] of Object.entries(probes)) {
  it(`${name}は ambient の姿勢で撃つ`, async () => {
    const { call, specs } = specRecordingCall();
    await probe(cliAuthCommandThrough(call, name));
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({ harness: "claude-code", posture: "ambient" });
    expect(specs[0]!.args[0]).toBe("--safe-mode");
    expect(specs[0]!.args.filter((arg) => arg === "--safe-mode")).toHaveLength(1);
  });
}

async function moonshotKeyFile(): Promise<string> {
  const keyFile = join(await tempDir("tidepool-moonshot-key-"), "moonshot-api-key");
  writeFileSync(keyFile, "sk-moonshot-test-key\n", { mode: 0o600 });
  return keyFile;
}

it.each(["authentication", "model"])("Claude %s probe disables prompt caching", async (kind) => {
  let observed: NodeJS.ProcessEnv | undefined;
  const command: CliAuthCommand = async (_command, _args, { env }) => {
    observed = env;
    return { exitCode: 0, stdout: boardCallStream({ is_error: false, result: "OK" }) };
  };
  if (kind === "authentication") await createClaudeCliAuthCheck(command)();
  else await createClaudeModelProbe(command)("claude-sonnet-5-5");
  expect(observed?.DISABLE_PROMPT_CACHING).toBe("1");
});
