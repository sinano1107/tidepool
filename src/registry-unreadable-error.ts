// 依存を持たない葉 —— tasks.ts(宛先の question の候補、ADR 0459 決定5)が import の循環なしに読めるように、registry-unreadable.ts から分けた。

/** 盤面の registry の読み込み(YAML・schema・git・所属の印)の失敗の1つの型。文は止まりを名指し、`reason` は読み込みの失敗そのもの。 */
export class RegistryUnreadableError extends Error {
  readonly reason: string;
  constructor(cause: unknown) {
    const reason = `the board could not read the registry: ${cause instanceof Error ? cause.message : String(cause)}`;
    super(`${reason}; pickup and landing are stopped until the registry question is answered`, { cause });
    this.reason = reason;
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
