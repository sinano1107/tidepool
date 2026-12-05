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
