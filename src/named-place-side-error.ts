// A leaf —— `github-auth.ts` throws it too, and `workspace.ts` imports that module.

import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";

/** ADR 0433 決定4: 盤面が名前の場所の状態か宣言(ADR 0443 決定5)を観測して投げる失敗 —— 名前の場所を直せば通る。fetch の失敗
 *  (`NamedPlaceFetchError`)の読み手は子の型だけを読む: 文の整形と拒否が違う。 */
export class NamedPlaceSideError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "namedPlaceSide";
}
