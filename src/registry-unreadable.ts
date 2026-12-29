import { assertRegistryBelongs } from "./belonging-mark.js";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { requiredRef } from "./git.js";
import { openQuarantineQuestion, quarantineUnlessClear, registerResourceStop } from "./quarantine.js";
import { loadRegistry, type Registry, type RegistryAvailabilityCheck, type RegistrySource, registryRef } from "./registry.js";
import { RegistryUnreadableError } from "./registry-unreadable-error.js";
import { loggedAs, settleFailure, tryRead } from "./unattended-failure.js";

export { RegistryUnreadableError } from "./registry-unreadable-error.js";

/** Candidate-time fail-closed gate. The open Confirmation question is the durable
 *  half of this board-wide quarantine: it short-circuits the live check so repair
 *  cannot silently resume pickup before a human confirms it. */
export function registryUnreadablePickupBlocked(
  db: Db,
  reachability: RegistryAvailabilityCheck,
  now: () => Date,
): Promise<boolean> {
  return quarantineUnlessClear(
    db,
    "registryUnreadable",
    async () => {
      const result = await reachability();
      return result.available
        ? { available: true }
        : { available: false, reason: result.reason ?? "registry check failed" };
    },
    now,
  );
}

/** 盤面全体の registry の止まりが開いているか —— 収束と poll の catch が、自分の question・計測・行を足さない判定(ADR 0403 決定5)。
 *  読みが投げたら log に出して「開いていない」に倒す —— 呼び手は自分の question・計測・行を足し、失敗は人間に届く。
 *  投げ返すと poll の失敗の行も根ごとの question も立たず、黙って止まる(#3711)。 */
export function registryUnreadableOpen(db: Db): boolean {
  const open = tryRead("registryStopOpen", () => openQuarantineQuestion(db, "registryUnreadable", null) !== undefined);
  if (open.ok) return open.value;
  console.error("[registry] could not read whether the registry stop is open; treating it as not open:", open.reason);
  return false;
}

/** agent の verb が盤面の registry を読む1点(ADR 0442 決定1): 読めなければ止まりを立てずに投げ、verb の runner が session を回収する。止まりを
 *  立てるのは観測者(pickup の門と後始末)で、`loadRegistryOrStop` を通る。止まりを持たないので `RegistryUnreadableError` では投げない(ADR 0522 決定7)。 */
export function loadRegistryForVerb(source: RegistrySource): Registry {
  try {
    // ADR 0436 決定3・4: 印を中身より先に照合し、両方を同じ1つの commit から読む —— 別の家の registry は中身が壊れていても印で止まる
    const commit = requiredRef(source.dir, registryRef(source.mode));
    assertRegistryBelongs(source.dir, commit, source.homeId);
    return loadRegistry(source.dir, source.mode, commit);
  } catch (err) {
    throw new Error(`the board could not read the registry: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** 盤面が自分から動く経路と人間の要求が registry を読む1点(ADR 0403 決定5 / ADR 0442 決定1): 読めなければ `registryUnreadable` を立ててから投げる —— 呼び手は何もしない。
 *  開いていれば重ねない(`registerQuarantine` は冪等)。名前ごとの解決の失敗はここを通らない。止まりは拒否の前に書く記録で、
 *  呼び手の状態の変化が起きても起きなくても真なので、呼び手の transaction の外に置く(ADR 0405 決定3(a))。 */
export function loadRegistryOrStop(db: Db, source: RegistrySource, clock: Pick<Clock, "now">): Registry {
  try {
    return loadRegistryForVerb(source);
  } catch (err) {
    const { message: reason, cause } = err as Error;
    const stop = () => registerResourceStop(db, "registryUnreadable", null, reason, clock.now());
    const error = new RegistryUnreadableError(stop(), { cause });
    // ADR 0403 決定5: 止まりは呼び手の transaction の rollback で消えない —— 同じ接続しか無い(:memory: も、書き込み中の transaction の
    // 下の2本目の接続も使えない)ので、transaction の中なら抜けた後にもう一度立てる。commit されていれば2度目は何もしない
    if (db.inTransaction) {
      queueMicrotask(() => {
        try {
          stop();
        } catch (stopErr) {
          settleFailure("loggedHand", stopErr, loggedAs("[registry] could not raise the registry stop after the caller's transaction ended"));
        }
      });
    }
    throw error;
  }
}
