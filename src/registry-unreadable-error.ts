// 葉(実行時の依存は同じ葉の failure-family.ts だけ) —— tasks.ts(宛先の question の候補、ADR 0459 決定5)が import の循環なしに読めるように、registry-unreadable.ts から分けた。

import type { ResourceStop } from "./events.js";
import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";

/** 盤面の registry の読み込み(YAML・schema・git・所属の印)の失敗の1つの型。文は止まりを名指し、`reason` は読み込みの失敗そのもの。
 *  ADR 0522 決定7: it is built from the stop its thrower already raised, so it cannot be thrown without one. */
export class RegistryUnreadableError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "stopRaised";
  constructor(readonly stop: ResourceStop, options?: ErrorOptions) {
    super(`${stop.reason}; pickup and landing are stopped until the registry question is answered`, options);
  }

  get reason(): string {
    return this.stop.reason;
  }
}

/** 止まりを立て済みの失敗か(ADR 0444 決定1): 無人の catch は真なら自分の question・計測・行を足さない。止まりの状態でなく型で判定する ——
 *  状態で判定すると、止まりが開いている間に起きた無関係な盤面のバグまで黙る。 */
export function raisedRegistryStop(err: unknown): err is RegistryUnreadableError {
  return err instanceof RegistryUnreadableError;
}

/** registry の止まりの回答を拒む文(読み直しの検査と、受理の撃ち直しが共有する)。 */
export function registryStillUnavailable(reason: string): string {
  return `registry is still unavailable: ${reason}`;
}
