import { join } from "node:path";
import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { applyExecutionSettingsChange, executionSettingsFor, readExecutionSettings, SEED_EXECUTION_SETTINGS } from "../src/execution-setting.js";
import { tempDir } from "./temp-dir.js";

/** 表を読む口は production の呼び手(`executionSettingsFor`)しかない
 *  (ADR 0107 決定5)。schema 層のテストは行を SQL で直に言い、読めていることは
 *  その呼び手を通して確かめる。行は段を id で指すので(ADR 0200 決定2)、SQL は段の名前を tiers から引く。 */
const tierId = (name: string) => `(SELECT id FROM tiers WHERE name = '${name}')`;
const deckhand = { provider: ["anthropic"], tier: undefined };

async function boardPath(name: string): Promise<string> {
  return join(await tempDir(`tidepool-${name}-`), "board.sqlite");
}

it("実行設定の表は種の7行から DB へ初期化される —— 価格2列つきのモデル分類の行で、moonshot は economy の1行(ADR 0110 決定3 / ADR 0114 決定2)", async () => {
  const db = openDb(await boardPath("execution-settings-seed"));
  expect(
    db
      .prepare(
        "SELECT provider, t.name AS tier, model, effort, price_in, price_out FROM execution_settings JOIN tiers t ON t.id = tier_id ORDER BY provider, model",
      )
      .all(),
  ).toEqual(
    [...SEED_EXECUTION_SETTINGS].sort(
      (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
    ),
  );
  expect(db.prepare("SELECT t.name AS tier FROM execution_settings JOIN tiers t ON t.id = tier_id WHERE provider = 'moonshot'").all()).toEqual([
    { tier: "economy" },
  ]);
  expect(executionSettingsFor(db, deckhand, undefined)[0]).toMatchObject({ model: "claude-sonnet-5-5", effort: "medium" });
  db.close();
});

it("主キーは (provider, model) —— 同じ Provider × ティアに複数行を置ける。負の価格は拒む", async () => {
  const db = openDb(await boardPath("execution-settings-pk"));
  const insert = db.prepare(
    "INSERT INTO execution_settings (provider, tier_id, model, effort, price_in, price_out) VALUES (?, (SELECT id FROM tiers WHERE name = ?), ?, ?, ?, ?)",
  );
  insert.run("anthropic", "economy", "haiku", "high", 1, 5);
  expect(() => insert.run("anthropic", "standard", "haiku", "high", 1, 5)).toThrow(/UNIQUE|PRIMARY KEY/);
  expect(() => insert.run("anthropic", "economy", "free", "high", -1, 0)).toThrow(/CHECK/);
  db.close();
});

it("effort「無い」(NULL)の行は (provider, model) ごとに1行まで —— 主キーの列の NULL は互いに別の値なので、主キーでは塞がらない(ADR 0218 決定5 / ADR 0200 決定5)", async () => {
  const db = openDb(await boardPath("execution-settings-no-effort"));
  const insert = db.prepare(
    "INSERT INTO execution_settings (provider, tier_id, model, effort, price_in, price_out) VALUES (?, (SELECT id FROM tiers WHERE name = ?), ?, ?, ?, ?)",
  );
  insert.run("anthropic", "economy", "claude-haiku-4-5-20251001", null, 1, 5);
  expect(() => insert.run("anthropic", "standard", "claude-haiku-4-5-20251001", null, 1, 5)).toThrow(/UNIQUE/);
  insert.run("moonshot", "standard", "claude-haiku-4-5-20251001", null, 1, 5);
  db.close();
});

it("初期化の後は DB が正本 — 書き換えた行は再オープンで種へ戻らない", async () => {
  const path = await boardPath("execution-settings-authority");
  const first = openDb(path);
  first.prepare(`UPDATE execution_settings SET model = 'haiku' WHERE provider = 'anthropic' AND tier_id = ${tierId("economy")}`).run();
  first.prepare(`DELETE FROM execution_settings WHERE provider = 'openai' AND tier_id = ${tierId("frontier")}`).run();
  first.close();

  const second = openDb(path);
  expect(
    second.prepare(`SELECT model FROM execution_settings WHERE provider = 'anthropic' AND tier_id = ${tierId("economy")}`).get(),
  ).toEqual({ model: "haiku" });
  expect(
    second.prepare(`SELECT count(*) AS n FROM execution_settings WHERE provider = 'openai' AND tier_id = ${tierId("frontier")}`).get(),
  ).toEqual({ n: 0 });
  second.close();
});

it("全行を消した表も再オープンで種へ戻らない —— 種で初期化するのは表を作ったときだけ(issue #545)", async () => {
  const path = await boardPath("execution-settings-emptied");
  const first = openDb(path);
  first.prepare("DELETE FROM execution_settings").run();
  first.close();

  const second = openDb(path);
  expect(second.prepare("SELECT count(*) AS n FROM execution_settings").get()).toEqual({ n: 0 });
  second.close();
});

it("execution_defaults の priority 列は quality / cost 以外を拒む(ADR 0114 決定1 / issue #545)", async () => {
  const db = openDb(await boardPath("execution-defaults-columns"));
  expect(() => db.prepare("UPDATE execution_defaults SET priority = 'speed'").run()).toThrow(/CHECK/);
  db.close();
});

it("events.task_id は盤面スコープの操作イベントのために NULL を許す(issue #545)", async () => {
  const db = openDb(await boardPath("events-task-less"));
  db.prepare(
    "INSERT INTO events (task_id, actor_id, origin, kind, payload, created_at) VALUES (NULL, 'human', 'mcp', 'execution_settings_changed', '{}', '2026-09-14T00:00:00.000Z')",
  ).run();
  expect(db.prepare("SELECT task_id, origin FROM events").all()).toEqual([{ task_id: null, origin: "mcp" }]);
  db.close();
});

// ADR 0514 決定4: migration は書かない —— 列と CHECK の緩い古い表の盤面をそのまま開き、行の記録も読み書きも止まらない
it("advisor の上限の列を持つ execution_defaults と、advisor のマーカーを持つ episode_markers の古い盤面も開けて、実行設定を読み書きできる", async () => {
  const path = await boardPath("retired-advisor-columns");
  const old = openDb(path);
  old.pragma("foreign_keys = OFF");
  old.exec(`
    ALTER TABLE execution_defaults ADD COLUMN advisor_ceiling TEXT NOT NULL DEFAULT 'off' CHECK (advisor_ceiling IN ('off', 'sonnet', 'opus', 'fable'));
    UPDATE execution_defaults SET advisor_ceiling = 'fable';
    DROP TABLE episode_markers;
    CREATE TABLE episode_markers (
      episode_id INTEGER NOT NULL REFERENCES episodes(id), seq INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('decision', 'compaction', 'commit', 'advisor', 'memory', 'memory_write')),
      position INTEGER, event_id INTEGER, missing_reason TEXT CHECK (missing_reason IN ('no_event_id', 'unmatched')), transcript_ref TEXT,
      PRIMARY KEY (episode_id, seq)
    );
    INSERT INTO episode_markers (episode_id, seq, kind, position) VALUES (1, 0, 'advisor', 0);
  `);
  old.close();

  const db = openDb(path);
  expect(readExecutionSettings(db)).toMatchObject({ priority: "quality", defaultTier: "economy" });
  applyExecutionSettingsChange(db, { setting: "priority", value: "cost" }, "webui", new Date());
  applyExecutionSettingsChange(db, { setting: "default_tier", value: "standard" }, "webui", new Date());
  expect(readExecutionSettings(db)).toMatchObject({ priority: "cost", defaultTier: "standard" });
  expect(executionSettingsFor(db, deckhand, undefined)[0]).toMatchObject({ model: "claude-opus-5-5" });
  expect(db.prepare("SELECT kind FROM episode_markers").all()).toEqual([{ kind: "advisor" }]);
  db.close();
});

it("新しい盤面の execution_defaults は advisor の上限の列を持たず、episode_markers は advisor のマーカーを拒む(ADR 0514 決定1)", async () => {
  const db = openDb(await boardPath("no-advisor-columns"));
  db.pragma("foreign_keys = OFF");
  expect(db.prepare("SELECT name FROM pragma_table_info('execution_defaults')").pluck().all()).not.toContain("advisor_ceiling");
  expect(() => db.prepare("INSERT INTO episode_markers (episode_id, seq, kind) VALUES (1, 0, 'advisor')").run()).toThrow(/CHECK/);
  db.close();
});
