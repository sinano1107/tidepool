import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { listBoardCalls, listTranslationUsage } from "../src/board-call-usage.js";
import { ClaudeTranslationClient } from "../src/claude-translation-client.js";
import { type Db, openDb } from "../src/db.js";
import { reportProviderUsage } from "../src/throttle.js";
import { translateSource } from "../src/translation.js";
import { getCachedTranslation, hashSource } from "../src/translation-cache.js";
import { BOARD_CALL_USAGE, boardCallStream, CLI_ENVELOPE_USAGE, FakeTranslationClient, syntheticRefusalLine } from "./fakes.js";
import { tempDir } from "./temp-dir.js";

let db: Db | undefined;
afterEach(() => db?.close());

async function freshDb(): Promise<Db> {
  const dir = await tempDir("tidepool-translation-");
  db = openDb(join(dir, "board.sqlite"));
  return db;
}

const NOW = new Date("2026-07-21T00:00:00Z");

function reportSession(db: Db, usedPercent: number, status: "observed" | "unobservable" = "observed"): void {
  reportProviderUsage(db, {
    provider: "anthropic",
    status,
    plan: null,
    cliVersion: null,
    observedAt: NOW,
    windows: [
      {
        window: "session",
        model: null,
        usedPercent,
        durationMs: 5 * 60 * 60 * 1000,
        resetsAt: new Date(NOW.getTime() + 60 * 60 * 1000),
      },
    ],
  });
}

it("キャッシュミス時は断片1つのまとめとして TranslationClient を1回呼び、訳文をキャッシュへ保存する", async () => {
  const db = await freshDb();
  const client = new FakeTranslationClient();
  client.scriptTranslation("盤面は決着したツリーを退ける");

  const outcome = await translateSource(db, client, "the board retires a settled tree", "Japanese", () => NOW, "human");

  expect(outcome).toEqual({ status: "translated", text: "盤面は決着したツリーを退ける", cached: false });
  expect(client.calls).toEqual([{ fragments: ["the board retires a settled tree"], language: "Japanese" }]);
  expect(getCachedTranslation(db, hashSource("the board retires a settled tree"), "Japanese")).toBe(
    "盤面は決着したツリーを退ける",
  );
});

it("同じソース+言語の2回目の呼び出しはキャッシュから返し、クライアントを再度呼ばない(完了基準)", async () => {
  const db = await freshDb();
  const client = new FakeTranslationClient();
  client.scriptTranslation("訳文");

  await translateSource(db, client, "same text", "Japanese", () => NOW, "human");
  const second = await translateSource(db, client, "same text", "Japanese", () => NOW, "human");

  expect(second).toEqual({ status: "translated", text: "訳文", cached: true });
  expect(client.calls).toHaveLength(1);
});

it("Anthropic window が throttled のとき、translateSource は throttled を返しクライアントを呼ばず、同じ記録のまま時計が再開時刻を過ぎれば訳す(ADR 0530 決定1)", async () => {
  const db = await freshDb();
  reportSession(db, 100);
  const client = new FakeTranslationClient();
  client.scriptTranslation("訳文");
  let now = NOW;
  const translate = () => translateSource(db, client, "waits for the window", "Japanese", () => now, "human");

  expect(await translate()).toEqual({ status: "throttled" });
  expect(client.calls).toHaveLength(0);

  now = new Date(NOW.getTime() + 60 * 60 * 1000);
  expect(await translate()).toEqual({ status: "translated", text: "訳文", cached: false });
});

// 窓は経過 80% で、既定オフセット 20 の線は 60
it.each([
  ["ペース線を越えた 100% 未満の窓", 99, "observed"],
  ["使用量が観測できない記録", 100, "unobservable"],
] as const)("%s は、人間が始めた翻訳を止めず、盤面が始めた翻訳だけを throttled にする(ADR 0554)", async (_, usedPercent, status) => {
  const db = await freshDb();
  reportSession(db, usedPercent, status);
  const client = new FakeTranslationClient();
  client.scriptTranslation("訳文");

  expect(await translateSource(db, client, "source", "Japanese", () => NOW, "board")).toEqual({ status: "throttled" });
  expect(client.calls).toHaveLength(0);
  expect(await translateSource(db, client, "source", "Japanese", () => NOW, "human")).toEqual({ status: "translated", text: "訳文", cached: false });
});

it("呼び出し1回が用途 translation の1行になり、Provider・pin の綴りの model・断片数・使用量を持つ(ADR 0296 決定5)", async () => {
  const db = await freshDb();
  const client = new FakeTranslationClient();

  await translateSource(db, client, "the board retires a settled tree", "Japanese", () => NOW, "human");
  await translateSource(db, client, "the board retires a settled tree", "Japanese", () => NOW, "human");

  expect(listTranslationUsage(db)).toEqual([
    {
      provider: "anthropic",
      model: "haiku",
      fragments: 1,
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        estimated_cost_usd: 0.0001,
      },
      createdAt: NOW.toISOString(),
    },
  ]);
});

it("throttled 中でも既にキャッシュ済みのソースは翻訳を返す(原文の再確認コストを課さない)", async () => {
  const db = await freshDb();
  const client = new FakeTranslationClient();
  client.scriptTranslation("訳文");
  await translateSource(db, client, "same text", "Japanese", () => NOW, "human");

  reportSession(db, 100);
  const outcome = await translateSource(db, client, "same text", "Japanese", () => NOW, "human");

  expect(outcome).toEqual({ status: "translated", text: "訳文", cached: true });
});

it.each([
  ["非ゼロ終了の is_error", { is_error: true, result: "overloaded" }, 1],
  ["id の食い違い", { result: JSON.stringify({ items: [{ id: 7, text: "訳" }] }) }, 0],
])("usage を報告して失敗した呼び出し(%s)も1行を残し、キャッシュには何も書かない(ADR 0299 決定3)", async (_, envelope, exitCode) => {
  const db = await freshDb();
  const stdout = boardCallStream({ ...envelope, ...CLI_ENVELOPE_USAGE });
  const client = new ClaudeTranslationClient({
    exec: async () => {
      if (exitCode !== 0) throw Object.assign(new Error(`Command failed: claude exited ${exitCode}`), { stdout });
      return stdout;
    },
  });

  await expect(translateSource(db, client, "the board retires a settled tree", "Japanese", () => NOW, "human")).rejects.toThrow();
  expect(getCachedTranslation(db, hashSource("the board retires a settled tree"), "Japanese")).toBeUndefined();
  expect(listTranslationUsage(db)).toEqual([
    {
      provider: "anthropic",
      model: "haiku",
      fragments: 1,
      usage: BOARD_CALL_USAGE,
      createdAt: NOW.toISOString(),
    },
  ]);
});

it.each([0, 7])("翻訳の答えと id 不一致の失敗も stream の観測を board_calls に残す(id=%s)", async (id) => {
  const db = await freshDb();
  const stdout = [
    JSON.stringify({ type: "system", subtype: "model_refusal_fallback", original_model: "haiku", fallback_model: "raw target", api_refusal_category: "raw category" }),
    JSON.stringify(syntheticRefusalLine("refused", "raw category")),
    boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ items: [{ id, text: "訳文" }] }) }),
  ].join("\n");
  const client = new ClaudeTranslationClient({ exec: async () => stdout });
  const translated = translateSource(db, client, "source", "Japanese", () => NOW, "human");
  if (id === 0) await expect(translated).resolves.toMatchObject({ text: "訳文" });
  else await expect(translated).rejects.toThrow("ids do not match");
  expect(listBoardCalls(db)).toEqual([{
    use: "translation", provider: "anthropic", model: "haiku", effort: "low", fragments: 1,
    usage: BOARD_CALL_USAGE, createdAt: NOW.toISOString(),
    model_swaps: [{ from: "haiku", to: "raw target", scope: null, category: "raw category" }],
    refusals: ["raw category"],
  }]);
});
