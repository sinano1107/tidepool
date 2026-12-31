import type { Db } from "./db.js";
import { anthropicBoardCallRows, type EntryExclusion, type ExecutionSettingRow, exclusionsOf, windowMatchesModel } from "./execution-setting.js";
import { getHumanShare } from "./human-share.js";
import { getProviderPaceOffset } from "./pace-offsets.js";
import type { Provider } from "./provider.js";
import { openQuarantineValues } from "./quarantine.js";
import { isQuietHours, quietHoursTurnAt } from "./quiet-hours.js";
import { getSpendDown, isSpendDownActive } from "./spend-down.js";
import type { Tier } from "./tier.js";

/** 観測した窓の事実 —— Provider を問わない共通の形(ADR 0144)。保存するのはこれだけ(ADR 0530 決定1)。 */
export interface ProviderUsageWindow {
  window: string;
  model: string | null;
  usedPercent: number;
  durationMs: number;
  resetsAt: Date;
}

/** 読んだ時刻で評価器が導いた窓の状態。保存しない(ADR 0530 決定1)。 */
export interface ProviderUsageWindowState extends ProviderUsageWindow {
  offset: number;
  /** 今の時刻のペース線(%、オフセット込み)。上限がこれと違うときも、どれだけ先に使っているかを画面が示すために持つ。負にもなる。 */
  paceLine: number;
  /** 使ってよい上限(%)。使用率がこれを超えるか 100% に達すると閉じる。オフセットが大きく開いたばかりの窓では負になる。 */
  limit: number;
  /** 上限が起きる時刻の線のとき(ADR 0532 決定2)、その時刻。 */
  limitUntil: Date | null;
  /** Spend-down がこの窓の線を外しているか。fable は week の arm でも true。 */
  spendDown: boolean;
  throttled: boolean;
  resumesAt: Date | null;
}

export interface ProviderUsageObservation {
  provider: Provider;
  status: "observed" | "unauthorized" | "unobservable" | "absent";
  plan: string | null;
  cliVersion: string | null;
  reason?: string;
  observedAt: Date;
  windows: ProviderUsageWindow[];
}

const startsAt = (window: ProviderUsageWindow) => window.resetsAt.getTime() - window.durationMs;

/** 観測した事実を保存し、保存した形を返す。逆算の不整合(観測がリセット時刻 − 窓幅より前)の窓は観測から落とす。Provider 全体の窓なら
 *  Provider ごと観測不能に倒す —— model 固有の窓の不在はプランの正常な姿でありうる(ADR 0144 決定3)。整合は観測の時点の事実なので、
 *  読むときでなくここで見る(ADR 0530 決定1)。 */
export function reportProviderUsage(db: Db, observed: ProviderUsageObservation): ProviderUsageObservation {
  const inconsistent = (window: ProviderUsageWindow) => observed.observedAt.getTime() < startsAt(window);
  const unobservable =
    observed.status === "observed" &&
    observed.windows.some((window) => window.model === null && inconsistent(window));
  const observation: ProviderUsageObservation = {
    ...observed,
    ...(unobservable && {
      status: "unobservable",
      reason: "a Provider-wide usage window resets later than its duration allows",
    }),
    windows: observed.windows.filter((window) => !inconsistent(window)),
  };
  const write = db.transaction(() => {
    db.prepare(
      `INSERT INTO provider_usage_observations
         (provider, status, plan, cli_version, reason, observed_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         status = excluded.status,
         plan = excluded.plan,
         cli_version = excluded.cli_version,
         reason = excluded.reason,
         observed_at = excluded.observed_at`,
    ).run(
      observation.provider,
      observation.status,
      observation.plan,
      observation.cliVersion,
      observation.reason ?? null,
      observation.observedAt.toISOString(),
    );
    db.prepare("DELETE FROM provider_usage_windows WHERE provider = ?").run(observation.provider);
    const insert = db.prepare(
      `INSERT INTO provider_usage_windows
         (provider, window, model, used_percent, duration_ms, resets_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const window of observation.windows) {
      insert.run(
        observation.provider,
        window.window,
        window.model ?? "",
        window.usedPercent,
        window.durationMs,
        window.resetsAt.toISOString(),
      );
    }
  });
  write();
  return observation;
}

/** The one pace-line evaluator for every Provider (ADR 0030 / ADR 0144), run at every read: pickup's own observation and
 *  the stored record go through it alike (ADR 0530 決定1). A window whose reset has passed no longer exists, so it is
 *  dropped here (決定2). Account-wide windows block the Provider; model windows block only that model. */
export function evaluateProviderWindows(
  db: Db,
  { provider, windows }: Pick<ProviderUsageObservation, "provider" | "windows">,
  now: Date,
): ProviderUsageWindowState[] {
  const armed = getSpendDown(db);
  return windows.filter((window) => now < window.resetsAt).map((window) => {
    const offset = getProviderPaceOffset(db, provider, window.window);
    const spendDown = isSpendDownActive(armed, provider, window.window, window.resetsAt);
    const kept = getHumanShare(db, provider, window.window);
    // 100 を先に掛ける —— 割り算を先にすると 29% の線が 28.999… になり、線上の使用率が閉じる
    const line = (at: Date) => ((at.getTime() - startsAt(window)) * 100) / window.durationMs - offset;
    // ADR 0532 決定2: 寝ている間は、今の代わりに起きる時刻で線を読む
    const limitAt = (at: Date): { limit: number; limitUntil: Date | null } => {
      if (spendDown || kept === "never") return { limit: 100, limitUntil: null };
      const wakesAt = kept === "awake" && isQuietHours(db, at) ? quietHoursTurnAt(db, at) : null;
      if (wakesAt && window.resetsAt <= wakesAt) return { limit: 100, limitUntil: null };
      return { limit: line(wakesAt ?? at), limitUntil: wakesAt };
    };
    const isClosed = (limit: number) => window.usedPercent >= 100 || window.usedPercent > limit;
    const resumesAt = () => {
      const catchesUpAt = startsAt(window) + ((window.usedPercent + offset) / 100) * window.durationMs;
      const caughtUp = new Date(Math.min(window.resetsAt.getTime(), Math.max(now.getTime(), catchesUpAt)));
      // #5184 / ADR 0532: 次の Quiet hours に入ると上限が起きる時刻の線(か 100%)へ上がるので、catch-up より早く開きうる
      const quietFrom = kept === "awake" && !isQuietHours(db, now) ? quietHoursTurnAt(db, now) : null;
      return quietFrom && quietFrom < caughtUp && !isClosed(limitAt(quietFrom).limit) ? quietFrom : caughtUp;
    };
    const paceLine = line(now);
    const current = limitAt(now);
    const throttled = isClosed(current.limit);
    return { ...window, offset, paceLine, ...current, spendDown, throttled, resumesAt: throttled ? resumesAt() : null };
  });
}

interface ProviderObservationRow {
  provider: Provider;
  status: ProviderUsageObservation["status"];
  plan: string | null;
  cli_version: string | null;
  reason: string | null;
  observed_at: string | null;
}

interface ProviderWindowRow {
  provider: Provider;
  window: string;
  model: string;
  used_percent: number;
  duration_ms: number;
  resets_at: string;
}

export interface DisplayProviderUsage {
  provider: Provider;
  status: ProviderUsageObservation["status"];
  plan: string | null;
  cliVersion: string | null;
  reason?: string;
  observedAt: string | null;
  windows: Array<{
    window: string;
    model: string | null;
    usedPercent: number | null;
    durationMs: number | null;
    resetsAt: string | null;
    offset: number;
    paceLine: number;
    limit: number;
    limitUntil: string | null;
    spendDown: boolean;
    throttled: boolean;
    resumesAt: string | null;
  }>;
}

/** 使用量の読み1つが外す entry(ADR 0110 決定3): 観測できていなければ Provider ごと fail-closed、できていれば閉じている窓ごと。観測できていない
 *  Provider に古い窓の記録が残っていても、理由は読めないことだけ。pickup の観測も保存された記録もここを通る。 */
export function usageExclusions(
  { provider, status }: Pick<ProviderUsageObservation, "provider" | "status">,
  windows: readonly { model: string | null; throttled: boolean; resumesAt: Date | string | null }[],
): EntryExclusion[] {
  if (status !== "observed") return [{ provider, model: null, by: { kind: "usage", status } }];
  return windows.flatMap(({ model, throttled, resumesAt }) =>
    throttled ? [{ provider, model, by: { kind: "window" as const, opens_at: new Date(resumesAt!).toISOString() } }] : [],
  );
}

/** The fail-closed pickup exclusions the stored records give at `now`. */
export function blockedProviderUsageResources(db: Db, now: Date): EntryExclusion[] {
  return getProviderUsage(db, now).flatMap((usage) => usageExclusions(usage, usage.windows));
}

const anthropicAuthQuarantined = (db: Db) => openQuarantineValues(db, "providerAuth").includes("anthropic");

/** Board call を誰が始めたか —— 実行するのはどちらも盤面(ADR 0554 決定1)。 */
export type BoardCallStarter = "human" | "board";

/** Anthropic の使用量が Board call から外すもの。人間が始めた呼び出しでは、使用率 100% の窓だけを数え、使用量を読めない記録は数えない
 *  (ADR 0554 決定2・3)。 */
function anthropicBoardCallExclusions(db: Db, now: Date, startedBy: BoardCallStarter): EntryExclusion[] {
  const usage = getProviderUsage(db, now).find(({ provider }) => provider === "anthropic");
  if (!usage || (startedBy === "human" && usage.status !== "observed")) return [];
  return usageExclusions(usage, startedBy === "human" ? usage.windows.filter(({ usedPercent }) => usedPercent! >= 100) : usage.windows);
}

/** Whether an Anthropic Board call should be skipped right now: an open
 *  Provider 認証の Quarantine on anthropic blocks every call (#1466 / ADR 0164
 *  追記3) — only that kind, since Harness containment stops agents, not Board
 *  calls (GLOSSARY.md「Quarantine」); otherwise the stored observation decides
 *  as of `now` (no live read here), by who started the call (ADR 0554 決定1〜3). The
 *  Provider-wide account window always counts; a model window counts only
 *  against the model the call would pin (translation pins haiku and passes
 *  none; the allocation review pins the frontier row, whose fable window is
 *  exactly the one that matters). No Quarantine and no Anthropic observation yet →
 *  not blocked. */
export function isAnthropicBoardCallBlocked(db: Db, now: Date, startedBy: BoardCallStarter, model?: string): boolean {
  if (anthropicAuthQuarantined(db)) return true;
  return anthropicBoardCallExclusions(db, now, startedBy).some((resource) => windowMatchesModel(resource.model, model));
}

/** 表の行で走る Board call(振り返り・下書き)の行 —— 走れる行のうち、Anthropic の窓が閉じていない最安(#1445)。撃てる行が無ければ投げ、
 *  人間の次の手が違う3つの理由を分けて言う(ADR 0530 決定4)。 */
export function boardCallRow(db: Db, tier: Tier, now: Date, startedBy: BoardCallStarter): ExecutionSettingRow {
  const rows = anthropicBoardCallRows(db, tier);
  const open = rows.find((row) => !isAnthropicBoardCallBlocked(db, now, startedBy, row.model));
  if (open) return open;
  if (anthropicAuthQuarantined(db)) throw new Error("the question about anthropic authentication is waiting for an answer");
  const excluded = anthropicBoardCallExclusions(db, now, startedBy);
  if (excluded.some(({ by }) => by.kind === "usage")) throw new Error("Anthropic usage cannot be read");
  // 行が開くのは、その行を閉じている窓がすべて開く時
  const opensAt = (row: ExecutionSettingRow) =>
    Math.max(...exclusionsOf(row, excluded).flatMap((by) => (by.kind === "window" ? [Date.parse(by.opens_at)] : [])));
  throw new Error(`the Anthropic window is closed until ${new Date(Math.min(...rows.map(opensAt))).toISOString()}`);
}

/** 保存された記録と、`now` で導いた窓の状態。 */
export function getProviderUsage(db: Db, now: Date): DisplayProviderUsage[] {
  const observations = db
    .prepare(
      `SELECT provider, status, plan, cli_version, reason, observed_at
       FROM provider_usage_observations ORDER BY provider`,
    )
    .all() as ProviderObservationRow[];
  const rows = db
    .prepare(
      `SELECT provider, window, model, used_percent, duration_ms, resets_at
       FROM provider_usage_windows
       ORDER BY provider,
                CASE window WHEN 'primary' THEN 0 WHEN 'secondary' THEN 1 ELSE 2 END,
                window, model`,
    )
    .all() as ProviderWindowRow[];
  return observations.map(({ provider, ...observation }) => {
    const windows = rows
      .filter((row) => row.provider === provider)
      .map((row) => ({
        window: row.window,
        model: row.model || null,
        usedPercent: row.used_percent,
        durationMs: row.duration_ms,
        resetsAt: new Date(row.resets_at),
      }));
    return {
      provider,
      status: observation.status,
      plan: observation.plan,
      cliVersion: observation.cli_version,
      ...(observation.reason === null ? {} : { reason: observation.reason }),
      observedAt: observation.observed_at,
      windows: evaluateProviderWindows(db, { provider, windows }, now).map((window) => ({
        ...window,
        resetsAt: window.resetsAt.toISOString(),
        limitUntil: window.limitUntil?.toISOString() ?? null,
        resumesAt: window.resumesAt?.toISOString() ?? null,
      })),
    };
  });
}
