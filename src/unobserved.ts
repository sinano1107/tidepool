/** 封じ込めの観測不能(GLOSSARY.md「Containment capability」、ADR 0537 決定2・3)の共有の部品: 検査が答えを出さずに終わったことの運び方と、その場の撃ち直し。 */
import type { ContainmentCapability } from "./containment.js";

/** 検査の途中の一手が答えを出さずに終わった。破れの証拠も例外で返るので、この型で投げられたものだけを観測不能に数える(ADR 0537 決定2)。
 *  失敗の族は持たせない —— `untypedOnly` の読みは族の付いた失敗を投げ直し、検査ごと投げてしまう。 */
export class NoAnswerError extends Error {}

/** `execFile` の失敗が timeout か signal での終了か。exit code での終了と ENOENT は、`killed` も `signal` も立てない。 */
export function endedWithoutAnswer(error: unknown): boolean {
  const { killed, signal } = (error ?? {}) as { killed?: boolean; signal?: string | null };
  return killed === true || typeof signal === "string";
}

/** 観測不能のときだけ、その場で1回撃ち直す(ADR 0537 決定3)。1回目の理由は log に残す —— 撃ち直しが合格すれば、測り損ねた事実を持つのはここだけ。
 *  `mayRetry` は1回目の後に読む。 */
export async function retriedOnce(subject: string, check: () => Promise<ContainmentCapability>, mayRetry: () => boolean = () => true): Promise<ContainmentCapability> {
  const first = await check();
  if (first.available || !first.unobservable || !mayRetry()) return first;
  console.error(`[containment] the check of ${subject} got no answer; checking once more: ${first.reason}`);
  return check();
}
