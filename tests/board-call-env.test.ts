import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  answerBoardCallEnv,
  boardCallEnv,
  boardCallEnvWithoutThinking,
  claudeMcpReachabilityThrough,
  moonshotCliAuthEnv,
} from "../src/claude-worker.js";
import { specRecordingCall } from "./fakes.js";
import { stubHostEnvDecoys } from "./harness.js";
import { tempDir } from "./temp-dir.js";

/** Board call(盤面呼び出し / ADR 0044): 盤面が自分の機能のために回す CLI 呼び出しは
 *  worker session ではないが、同じく advisor を持たない(ADR 0514 決定2)。ここが見張るのは
 *  「不在がホストの設定に委ねられていないこと」—— issue #174 の実測(2026-08-04)では、
 *  下書き・翻訳が既に渡していた `--safe-mode` も `--max-turns 1` も advisor を塞がず、
 *  ホストの `advisorModel` が opus を焼いていた。
 *
 *  各呼び出しが実際にこの env を渡していることは、それぞれの seam のテストが見る
 *  (claude-draft-client / claude-translation-client / claude-worker の checkUsage)。 */
describe("Board call の env", () => {
  it("advisor を明示的に閉じる", () => {
    expect(boardCallEnv().CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");
  });

  // ADR 0186 決定4: 盤面が起こす `claude` は自分で更新しない(`DISABLE_UPDATES` ではない)
  it("CLI の自動更新を閉じる", () => {
    expect(boardCallEnv().DISABLE_AUTOUPDATER).toBe("1");
  });

  // 差分ではなく完全な env を返す契約(ADR 0044 決定3)は保ったまま、中身は盤面が列挙したものだけ(ADR 0358 決定1・2)。
  // 答えの Board call も anthropic を喋る(ADR 0096)ので盤面 env の token を受け取り、API key は列挙に無い(ADR 0070 決定1)。
  // TMPDIR も、道具の書き込み先(XDG の4変数・npm の固定値 —— ADR 0460 決定3)も持たない(task temp が無い)。
  it("答えの Board call の env は列挙と完全一致し、host の囮は届かない", () => {
    stubHostEnvDecoys();
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "board-oauth-token");

    expect(answerBoardCallEnv()).toStrictEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/board",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "board-oauth-token",
      CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_PROMPT_CACHING: "1",
    });
  });

  // worker の形の Board call(ADR 0341)は盤面所有の config dir(ADR 0354 決定1)を運び、MCP 到達性 probe だけは
  // 使い捨て dir を TMPDIR に渡す(sandbox の proxy socket を閉じた /tmp に置かない)—— temp を渡すので、道具の書き込み先も
  // その dir の下に向く(ADR 0460 決定3)
  it("worker の形の Board call の env は列挙と完全一致し、host の囮は届かない", async () => {
    stubHostEnvDecoys();
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "board-oauth-token");
    const { call, specs } = specRecordingCall();

    await claudeMcpReachabilityThrough(call)("http://localhost:4589/mcp");

    const { env, cwd } = specs[0]!;
    expect(env).toStrictEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/board",
      TMPDIR: cwd,
      XDG_CONFIG_HOME: join(cwd!, "xdg", "config"),
      XDG_CACHE_HOME: join(cwd!, "xdg", "cache"),
      XDG_DATA_HOME: join(cwd!, "xdg", "data"),
      XDG_STATE_HOME: join(cwd!, "xdg", "state"),
      npm_config_cache: join(cwd!, "npm-cache"),
      npm_config_userconfig: "/dev/null",
      npm_config_update_notifier: "false",
      NODE_NO_WARNINGS: "1",
      NODE_USE_ENV_PROXY: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "board-oauth-token",
      CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "",
    });
    expect(env.CLAUDE_CONFIG_DIR).toEqual(expect.any(String));
  });

  // Moonshot の認証 probe は Moonshot の worker spawn と同じ組み立て: Claude の subscription は列挙に無く、
  // routing 一式は key file から。資格情報は provider ごとに分かれる(ADR 0097 決定4 / ADR 0358 決定2)
  it("Moonshot の認証 probe の env は列挙と完全一致し、host の囮も Claude の token も届かない", async () => {
    stubHostEnvDecoys();
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "board-oauth-token");
    const keyFile = join(await tempDir("tidepool-moonshot-key-"), "moonshot-api-key");
    await writeFile(keyFile, "sk-moonshot-test-key\n", { mode: 0o600 });

    expect(moonshotCliAuthEnv(keyFile)).toStrictEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/board",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
      DISABLE_AUTOUPDATER: "1",
      ANTHROPIC_BASE_URL: "https://api.moonshot.ai/anthropic",
      ANTHROPIC_AUTH_TOKEN: "sk-moonshot-test-key",
      ANTHROPIC_MODEL: "kimi-k3[1m]",
    });
  });

  // 盤面プロセスの env に立てる案を採らなかったことの裏返し —— それを採ると
  // process.env を継ぐ呼び出し(`/usage` scrape、ADR 0358 決定1 の外)と盤面自身の読み手に
  // 漏れる(ADR 0044)。ここで閉じるのは呼び出し1回ぶんだけである。
  it("盤面プロセス自身の env は汚さない", () => {
    // 「呼んでも変わらない」を見る —— `undefined` であることを直接主張すると、それは
    // コードではなく**テストホストの性質**の検査になり、まさに決定4 が想定した
    // 「env を export しているホスト」で偽陽性になる。
    const before = process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL;
    boardCallEnv();
    expect(process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe(before);
  });

  // Board call は anthropic 固定(ADR 0096)なので、anthropic の worker spawn と
  // 同じく Moonshot の routing 一式は列挙に無い(ADR 0358 決定2 / issue #445)—— 盤面 env
  // に Moonshot 系があっても、下書き・翻訳・probe が静かに Moonshot へ流れない。
  // ANTHROPIC_MODEL を含めて一式届かなくてよいのは、モデルを伴う全 Board call が
  // --model をフラグでピン留めしており(下書き sonnet・翻訳/probe/ping haiku)、
  // 唯一フラグを持たない /usage スクレイプはモデルターンを一切起こさないから —
  // env の ANTHROPIC_MODEL はどの Board call でも legitimate には効いていない。
  it("Moonshot の routing 一式(向き先・トークン・モデル)は列挙に無く、Board call の env に届かない(Board call は anthropic 固定)", () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://api.moonshot.ai/anthropic");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "sk-leaked-moonshot-token");
    vi.stubEnv("ANTHROPIC_MODEL", "kimi-k3[1m]");
    try {
      const env = boardCallEnv();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_MODEL).toBeUndefined();
      // 上に重ねる形の no-thinking 版も同じ scrub の上に載る
      const noThinking = boardCallEnvWithoutThinking();
      expect(noThinking.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(noThinking.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(noThinking.ANTHROPIC_MODEL).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // issue #2351: Board call も --model / --effort をフラグで pin するが、翻訳と probe の --model は
  // `haiku` の alias で、CLAUDE_CODE_EFFORT_LEVEL は --effort に勝つ(2.1.286 実測)。host の値は
  // ここでも消す —— 盤面側の値は入れず「無い」を固定する(ADR 0005)。
  it("main の pin を上書きする host env(effort / alias 差し替え)は列挙に無く、Board call の env に届かない", () => {
    const names = ["CLAUDE_CODE_EFFORT_LEVEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"];
    for (const name of names) vi.stubEnv(name, "low");
    try {
      const env = boardCallEnv();
      for (const name of names) expect(env[name]).toBeUndefined();
      const noThinking = boardCallEnvWithoutThinking();
      for (const name of names) expect(noThinking[name]).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("host が止めていても refusal の再試行と model の差し替えを許す(ADR 0323)", () => {
    const names = ["CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK", "CLAUDE_CODE_NO_MODEL_FALLBACK", "CLAUDE_CODE_DISABLE_REFUSAL_RETRY"];
    for (const name of names) vi.stubEnv(name, "1");
    try {
      for (const name of names) {
        expect(boardCallEnv()[name]).toBeUndefined();
        expect(boardCallEnvWithoutThinking()[name]).toBeUndefined();
        expect(process.env[name]).toBe("1");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // ADR 0062 決定2: 「推論しない」は全 Board call について真ではないので
  // `boardCallEnv()` には畳み込まず、上に重ねる形で綴る。重ねる側が advisor の
  // 宣言を落とせば ADR 0044 が黙って失効するので、そこをここで見張る。
  it("推論を閉じる env は Board call の env の上に重なる(advisor の宣言を落とさない)", () => {
    expect(boardCallEnvWithoutThinking().MAX_THINKING_TOKENS).toBe("0");
    expect(boardCallEnvWithoutThinking().CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");
    expect(boardCallEnvWithoutThinking().PATH).toBe(process.env.PATH);
  });
});
