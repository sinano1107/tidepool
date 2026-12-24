// A leaf with no imports: the modules that define the error classes mark them here without an import cycle.

/** The rows of the failure table (`failure-table.ts`), named in GLOSSARY.md「失敗の族」(ADR 0522 決定2). */
export type FailureFamily =
  | "namedPlaceSide" // 名前の場所の側の失敗
  | "gitTool" // git の道具の失敗
  | "remoteSide" // remote の側の失敗 —— no type carries it yet (#3999)
  | "host" // host の失敗
  | "copyOverLimit" // 上限を超える写し
  | "stopRaised" // 止まりを立て済みの失敗
  | "refsMoved" // 動いた ref
  | "drift" // drift
  | "declaredRepo" // repo の食い違い
  | "rememberedRepo" // 宣言が覚えた repo と違う失敗
  | "ghVersion" // gh の版の不一致
  | "firstCaptureRefused" // 最初の撮りの確認に落ちた失敗
  | "firstCaptureUnresolved" // 最初の撮りの確認で名前を引けなかった失敗
  | "unresolvableAgent" // 解決できない agent
  | "recordContainer" // 記録の器が書けない失敗
  | "noReturnLineage" // 帰り先の無い系譜
  | "remoteMismatch" // 宣言と実態のずれ
  | "belongingMark" // 所属の印の食い違い
  | "checkoutUnreadable" // 読めない checkout
  | "unclassified"; // どの族にも属さない失敗

/** ADR 0522 決定2: an error class says its family once, as `static readonly [FAILURE_FAMILY]: FailureFamily`. A subclass inherits it, or
 *  names its own. */
export const FAILURE_FAMILY: unique symbol = Symbol("failure family");
