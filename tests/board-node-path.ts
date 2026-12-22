import { onTestFinished } from "vitest";

/** このテストの間だけ、盤面の node を `path` にする(ADR 0520 決定2)。worker の中と CI の `worker-env` job ではテスト自身が道具立ての node で
 *  走るので、盤面の node と道具立ての node を分ける主張は、走らせている node に頼らずここで path を置く。 */
export function stubBoardNode(path: string): void {
  const real = process.execPath;
  process.execPath = path;
  onTestFinished(() => {
    process.execPath = real;
  });
}
