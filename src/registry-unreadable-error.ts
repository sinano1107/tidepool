// 葉(実行時の依存は同じ葉の failure-family.ts と registry-door-refusal.ts だけ) —— tasks.ts(宛先の question の候補、ADR 0459 決定5)が import の循環なしに読めるように、registry-unreadable.ts から分けた。

import type { ResourceStop } from "./events.js";
import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";
import { REGISTRY_DOOR_REFUSAL, type RegistryDoorRefusalKind } from "./registry-door-refusal.js";

/** 盤面の registry の読み込み(YAML・schema・git・所属の印)の失敗の1つの型。文は止まりを名指し、`reason` は読み込みの失敗そのもの。
 *  ADR 0522 決定7: it is built from the stop its thrower already raised, so it cannot be thrown without one. */
export class RegistryUnreadableError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "registryUnreadable";
  static readonly [FAILURE_FAMILY]: FailureFamily = "stopRaised";
  constructor(readonly stop: ResourceStop, options?: ErrorOptions) {
    super(`${stop.reason}; pickup and landing are stopped until the registry question is answered`, options);
  }

  get reason(): string {
    return this.stop.reason;
  }
}

/** registry の止まりの回答を拒む文(読み直しの検査と、受理の撃ち直しが共有する)。 */
export function registryStillUnavailable(reason: string): string {
  return `registry is still unavailable: ${reason}`;
}
