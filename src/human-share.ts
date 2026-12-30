import type { Db } from "./db.js";
import type { EventOrigin } from "./events.js";
import type { Provider } from "./provider.js";
import { changeSetting } from "./setting-change.js";

/** 人間の取り分をいつ残すか(GLOSSARY.md「Throttle」/ ADR 0532 決定1)。先頭が既定。 */
export const SHARE_KEPT_VALUES = ["always", "awake", "never"] as const;

export interface HumanShare {
  provider: Provider;
  window: string;
  kept: (typeof SHARE_KEPT_VALUES)[number];
}

/** 設定を持つ短い窓。長い窓には置かない(ADR 0532 決定4)。 */
const SHARE_WINDOWS: ReadonlyArray<Pick<HumanShare, "provider" | "window">> = [
  { provider: "anthropic", window: "session" },
  { provider: "openai", window: "primary" },
];

export function isKnownHumanShareTarget(provider: string, window: string): boolean {
  return SHARE_WINDOWS.some((share) => share.provider === provider && share.window === window);
}

export function setHumanShare(db: Db, { provider, window, kept }: HumanShare, origin: EventOrigin, at: Date): void {
  const write = db.prepare(
    `INSERT INTO provider_human_shares (provider, window, kept) VALUES (?, ?, ?)
     ON CONFLICT(provider, window) DO UPDATE SET kept = excluded.kept`,
  );
  const read = () => ({ kind: "human_share_changed" as const, provider, window, kept: getHumanShare(db, provider, window) });
  changeSetting(db, read, () => write.run(provider, window, kept), origin, at);
}

/** 設定の無い窓と読めない値は always —— 線を残す側に倒す。 */
export function getHumanShare(db: Db, provider: Provider, window: string): HumanShare["kept"] {
  if (!isKnownHumanShareTarget(provider, window)) return "always";
  const row = db.prepare("SELECT kept FROM provider_human_shares WHERE provider = ? AND window = ?").get(provider, window) as
    | { kept: string }
    | undefined;
  return SHARE_KEPT_VALUES.find((value) => value === row?.kept) ?? "always";
}

export function listHumanShares(db: Db): HumanShare[] {
  return SHARE_WINDOWS.map(({ provider, window }) => ({ provider, window, kept: getHumanShare(db, provider, window) }));
}
