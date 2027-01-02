import type { Db } from "./db.js";
import type { EventOrigin } from "./events.js";
import { changeSetting } from "./setting-change.js";

/** Canonical values are English language names, not ISO codes or labels —
 *  the single source of truth for what a board's display language can be
 *  (issue #115). Normalization happens once at the write boundary
 *  (api.ts's displayLanguageSchema); nothing downstream re-checks a value
 *  against this list. */
export const SUPPORTED_DISPLAY_LANGUAGES = ["Japanese", "English"] as const;

export type DisplayLanguage = (typeof SUPPORTED_DISPLAY_LANGUAGES)[number];

const DEFAULT_DISPLAY_LANGUAGE: DisplayLanguage = "Japanese";

export function getDisplayLanguage(db: Db): DisplayLanguage {
  const row = db.prepare("SELECT language FROM display_language WHERE id = 1").get() as
    | { language: DisplayLanguage }
    | undefined;
  return row?.language ?? DEFAULT_DISPLAY_LANGUAGE;
}

export function setDisplayLanguage(
  db: Db,
  language: DisplayLanguage,
  origin: EventOrigin,
  at: Date,
): void {
  const write = db.prepare(
    `INSERT INTO display_language (id, language) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET language = excluded.language`,
  );
  changeSetting(db, () => ({ kind: "display_language_changed", language: getDisplayLanguage(db) }), () => write.run(language), origin, at);
}
