import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { BoardSchemaMismatchError, openDb } from "../src/db.js";
import { tempDir } from "./temp-dir.js";

it("fresh 盤面の tasks は human 担当 × in_progress の行を CHECK で拒む(issue #972)", () => {
  const db = openDb(":memory:");
  const task = db.prepare(
    "INSERT INTO tasks (id, type, status, assignee, title, purpose, completion_criteria, sort_key, created_at) VALUES (?, 'work', ?, ?, 't', 'p', 'c', 1, '2026-09-25T00:00:00.000Z')",
  );
  task.run("h", "todo", "human");
  task.run("a", "in_progress", "deckhand");
  expect(() => task.run("x", "in_progress", "human")).toThrow(/CHECK/);
  db.close();
});

it.each(["done", "cancelled"])("%s の行の status を別の値へ変える UPDATE は失敗して行が変わらず、同じ値とほかの列の UPDATE は通る(ADR 0304)", (settled) => {
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO tasks (id, type, status, title, purpose, completion_criteria, sort_key, created_at) VALUES ('a', 'work', ?, 't', 'p', 'c', 1, '2026-09-25T00:00:00.000Z')",
  ).run(settled);
  const row = () => db.prepare("SELECT status, title FROM tasks WHERE id = 'a'").get();
  const setStatus = db.prepare("UPDATE tasks SET status = ?, title = 'changed' WHERE id = 'a'");
  for (const other of ["todo", "in_progress", "done", "cancelled"].filter((status) => status !== settled)) {
    expect(() => setStatus.run(other)).toThrow("a settled task never changes its status");
  }
  expect(row()).toEqual({ status: settled, title: "t" });
  setStatus.run(settled);
  expect(row()).toEqual({ status: settled, title: "changed" });
  db.prepare("UPDATE tasks SET title = 'renamed' WHERE id = 'a'").run();
  expect(row()).toEqual({ status: settled, title: "renamed" });
  db.close();
});

it("盤面に残った列の不足と index・trigger の変更と追加を DDL の前にすべて報告する", async () => {
  const path = join(await tempDir("board-shape-"), "board.sqlite");
  const db = openDb(path);
  db.exec(`
    ALTER TABLE tasks DROP COLUMN leave_ci_red;
    DROP INDEX events_task_kind_id;
    CREATE INDEX events_task_kind_id ON events(kind);
    CREATE UNIQUE INDEX memory_fts_block ON events(kind);
    DROP TRIGGER events_no_update;
    CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT 1; END;
    CREATE TRIGGER extra BEFORE INSERT ON events BEGIN SELECT 1; END;
    DROP TABLE meta_review_defaults;
  `);
  const before = db.prepare("SELECT * FROM sqlite_master").all();
  db.close();
  try {
    openDb(path).close();
    expect.fail("incompatible board opened");
  } catch (error) {
    expect(error).toBeInstanceOf(BoardSchemaMismatchError);
    const message = (error as Error).message;
    expect(message).toContain("tasks: code only leave_ci_red INTEGER");
    for (const name of ["events_task_kind_id", "memory_fts_block", "events_no_update", "extra"]) {
      expect(message).toMatch(new RegExp("events: DB only CREATE .* " + name + " "));
    }
    expect(message).toContain("events: code only CREATE INDEX events_task_kind_id");
    expect(message).toContain("events: code only CREATE TRIGGER events_no_update");
  }
  const kept = new Database(path);
  expect(kept.prepare("SELECT * FROM sqlite_master").all()).toEqual(before);
  kept.close();
});

it("コードの trigger・index の名前が盤面外の表に付いている DB を、両方の持ち主と定義を名指して拒む", async () => {
  const path = join(await tempDir("board-name-taken-"), "board.sqlite");
  const db = openDb(path);
  db.exec(`
    CREATE TABLE retired (id INTEGER);
    DROP TRIGGER events_no_update;
    CREATE TRIGGER events_no_update BEFORE UPDATE ON retired BEGIN SELECT 1; END;
    DROP INDEX events_task_kind_id;
    CREATE INDEX events_task_kind_id ON retired(id);
  `);
  const before = db.prepare("SELECT * FROM sqlite_master").all();
  db.close();
  try {
    openDb(path).close();
    expect.fail("incompatible board opened");
  } catch (error) {
    expect(error).toBeInstanceOf(BoardSchemaMismatchError);
    const message = (error as Error).message;
    expect(message).toMatch(/^events: code only CREATE TRIGGER events_no_update BEFORE UPDATE ON events /m);
    expect(message).toMatch(/^retired: DB only CREATE TRIGGER events_no_update BEFORE UPDATE ON retired /m);
    expect(message).toMatch(/^events: code only CREATE INDEX events_task_kind_id ON events /m);
    expect(message).toMatch(/^retired: DB only CREATE INDEX events_task_kind_id ON retired /m);
  }
  const kept = new Database(path);
  expect(kept.prepare("SELECT * FROM sqlite_master").all()).toEqual(before);
  kept.close();
});

it("SQLite が同じ表として扱う大文字の名前でも、CHECK だけの差を拒む", async () => {
  const path = join(await tempDir("board-check-"), "board.sqlite");
  const db = new Database(path);
  db.exec("CREATE TABLE META_REVIEW_DEFAULTS(id INTEGER PRIMARY KEY CHECK(id = 1), period_days INTEGER CHECK(period_days >= 0))");
  db.close();
  expect(() => openDb(path)).toThrow(/meta_review_defaults: code only period_days INTEGER CHECK .* > 0/);
});

it("列順・引用符・コメントの差と盤面外の表・Memory の索引を許し、欠けた表・index・trigger を作る", async () => {
  const path = join(await tempDir("board-compatible-"), "board.sqlite");
  const kept = openDb(path);
  kept.exec(`
    DROP TABLE meta_review_defaults;
    CREATE TABLE "meta_review_defaults" (
      [period_days] INTEGER CHECK(/* , ) */ "period_days">0),
      "id" INTEGER PRIMARY KEY CHECK(id=1)
    );
    CREATE TABLE retired (id INTEGER);
    CREATE INDEX retired_id ON retired(id);
    DROP TABLE memory_fts;
    CREATE VIRTUAL TABLE memory_fts USING fts5(text);
    DROP TABLE memory_defaults;
    DROP INDEX events_task_kind_id;
    DROP TRIGGER events_no_update;
  `);
  kept.close();
  const db = openDb(path);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('memory_defaults','events_task_kind_id','events_no_update') ORDER BY name").pluck().all())
    .toEqual(["events_no_update", "events_task_kind_id", "memory_defaults"]);
  db.close();
});
