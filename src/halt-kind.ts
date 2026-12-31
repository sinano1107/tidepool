/** 盤面全体の停止の kind 語彙。並びは表示優先順位そのもので、出どころは1本ではない
 *  —— ADR 0068 決定1 が順序ごと固定し、`failedTeardown` は ADR 0112 決定1 が
 *  containment の直後に足し、`unclosedSession` は ADR 0344 決定1 がその直後に足し、`recordContainer` は ADR 0266 決定3 が末尾に足し、`workerAllotment` は ADR 0477 決定6 がその後ろに足し、throttle は ADR 0140 決定1 が外した。順序つき列挙を
 *  返す唯一の場所は `board-halt.ts` のままで、ここが持つのは綴りだけである。
 *
 *  依存ゼロの leaf module にしてあるのは、この語彙をブラウザ側のプログラムが
 *  `type HaltKind = import("../src/halt-kind").HaltKind;` で引くためである
 *  (ADR 0133 決定3)。`board-halt.ts` は Db を含む7本を import しており、そこから
 *  引くと node の世界が WebUI の型検査へ流れ込む。`board-halt.ts` が re-export する
 *  ので、サーバ側の importer から見た形は変わらない。 */
export const HALT_KINDS = [
  "triage",
  "pause",
  "containment",
  "failedTeardown",
  "unclosedSession",
  "registryUnreadable",
  "recordContainer",
  "workerAllotment",
  // ADR 0553 決定3: 盤面が自分で再開する待ちなので、人間が直す停止の後ろ
  "registryRemoteWait",
] as const;
export type HaltKind = (typeof HALT_KINDS)[number];
