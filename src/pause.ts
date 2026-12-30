import type { Db } from "./db.js";
import type { EventOrigin } from "./events.js";
import { changeSetting } from "./setting-change.js";

/** Board-wide pickup pause (GLOSSARY.md's Pause): a human-only toggle, one row,
 *  with no auto-resume — clearing it is purely manual (issue #34). No row means
 *  never paused. */
export function setPaused(db: Db, paused: boolean, origin: EventOrigin, at: Date): void {
  const write = db.prepare(
    `INSERT INTO pause_state (id, paused) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET paused = excluded.paused`,
  );
  changeSetting(db, () => ({ kind: "pause_changed", paused: isPaused(db) }), () => write.run(paused ? 1 : 0), origin, at);
}

export function isPaused(db: Db): boolean {
  const row = db.prepare("SELECT paused FROM pause_state WHERE id = 1").get() as
    | { paused: number }
    | undefined;
  return row ? row.paused === 1 : false;
}
