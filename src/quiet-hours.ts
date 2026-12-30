import { whyInvalidClockTime } from "./clock-time.js";
import type { Db } from "./db.js";
import type { EventOrigin } from "./events.js";
import { changeSetting } from "./setting-change.js";
import { offsetMinutesEastOfUtc } from "./tz.js";

export interface QuietHoursConfig {
  /** "HH:MM", inclusive start of the quiet window, read against tz's wall
   *  clock. */
  start: string;
  /** "HH:MM", exclusive end of the quiet window, read against tz's wall
   *  clock. */
  end: string;
  /** The one board timezone (GLOSSARY.md's Timezone, ADR 0022) this window is
   *  read against — set only via POST /api/settings/timezone, never by
   *  setQuietHours. */
  tz: string;
}

const DEFAULT_QUIET_HOURS: QuietHoursConfig = { start: "23:00", end: "07:00", tz: "Asia/Tokyo" };

export function getQuietHours(db: Db): QuietHoursConfig {
  const row = db.prepare("SELECT start, end, tz FROM quiet_hours WHERE id = 1").get() as
    | QuietHoursConfig
    | undefined;
  return row ?? DEFAULT_QUIET_HOURS;
}

function minutesSinceMidnight(hhmm: string): number {
  const reason = whyInvalidClockTime(hhmm);
  if (reason) throw new Error(reason);
  const [hours, minutes] = hhmm.split(":");
  return Number(hours) * 60 + Number(minutes);
}

/** `now` on tz's wall clock, in minutes since midnight. */
function wallClockMinutes(tz: string, now: Date): number {
  // + 2 days before the mod keeps the sum positive for any real-world tz
  // offset (-12:00..+14:00) without a second modulo pass.
  return (now.getUTCHours() * 60 + now.getUTCMinutes() + offsetMinutesEastOfUtc(tz, now) + 2 * 1440) % 1440;
}

/** Start inclusive, end exclusive. A start > end range wraps past midnight
 *  (e.g. the 23:00–07:00 default) — nowMinutes is "inside" if it's past start
 *  OR before end, rather than between them. `now` is converted to tz's wall
 *  clock first (issue #63 / ADR 0022) — quiet hours is when the human is
 *  asleep, which is a tz-local concept, not a UTC one. */
export function isQuietHours(db: Db, now: Date): boolean {
  const { start, end, tz } = getQuietHours(db);
  const startMin = minutesSinceMidnight(start);
  const endMin = minutesSinceMidnight(end);
  const nowMin = wallClockMinutes(tz, now);
  if (startMin <= endMin) return nowMin >= startMin && nowMin < endMin;
  return nowMin >= startMin || nowMin < endMin;
}

/** `now` より後で `isQuietHours` の答えが変わる最初の瞬間 —— Quiet hours の中なら今の終わり(起きる時刻)、外なら次の始まり
 *  (ADR 0532 決定2・3)。答えが変わりうるのは壁時計が start / end に届く時と夏時間で壁時計が跳ぶ時だけで、跳びは15分の倍数の
 *  瞬間に起きるので、その3つのうち近いほうへ進んで確かめる。start と end が同じなら Quiet hours は無く、null。 */
export function quietHoursTurnAt(db: Db, now: Date): Date | null {
  const { start, end, tz } = getQuietHours(db);
  if (start === end) return null;
  const edges = [start, end].map(minutesSinceMidnight);
  const quietNow = isQuietHours(db, now);
  let at = now;
  do {
    const minute = Math.floor(at.getTime() / 60_000);
    const wall = wallClockMinutes(tz, at);
    const steps = edges.map((edge) => (edge - wall + 1440) % 1440 || 1440);
    at = new Date((minute + Math.min(...steps, 15 - (minute % 15))) * 60_000);
  } while (isQuietHours(db, at) === quietNow);
  return at;
}

const quietHoursChanged = (db: Db) => ({ kind: "quiet_hours_changed" as const, ...getQuietHours(db) });

/** Sets the human-configured start/end (issue #14's own quiet-hours API) —
 *  never touches tz, which is only ever set via POST /api/settings/timezone
 *  (ADR 0022's decision to keep the two senders separate). */
export function setQuietHours(db: Db, config: Pick<QuietHoursConfig, "start" | "end">, origin: EventOrigin, at: Date): void {
  const write = db.prepare(
    `INSERT INTO quiet_hours (id, start, end) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET start = excluded.start, end = excluded.end`,
  );
  changeSetting(db, () => quietHoursChanged(db), () => write.run(config.start, config.end), origin, at);
}

/** Sets the one board timezone (issue #63 / ADR 0022) — never touches
 *  start/end, which are only ever set via POST /api/settings/quiet-hours. A
 *  first-ever call (no row yet) seeds start/end with the quiet-hours
 *  default rather than leaving them unset. */
export function setBoardTimezone(db: Db, tz: string, origin: EventOrigin, at: Date): void {
  const write = db.prepare(
    `INSERT INTO quiet_hours (id, start, end, tz) VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET tz = excluded.tz`,
  );
  changeSetting(db, () => quietHoursChanged(db), () => write.run(DEFAULT_QUIET_HOURS.start, DEFAULT_QUIET_HOURS.end, tz), origin, at);
}
