/** 所属の印(GLOSSARY.md、ADR 0436 決定3・4): 家の外に置く名前の場所に付く、それを使う盤面の家の識別子。印は名前の場所の git dir に
 *  置く —— worker は task の checkout と task temp にしか書けず(sandbox.ts / codex-worker.ts)、名前の場所の git dir はどちらの外にある。 */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 印を置き・付け替える人間のコマンド。食い違いの文が出口として名指す。 */
export const MARK_COMMAND = "npm run mark-belonging";

/** 名前の場所 `place` の印の在り処。 */
export function belongingMarkPath(place: string): string {
  return join(place, ".git", "tidepool-board-home");
}

/** 印の家の識別子。印が無ければ undefined。 */
export function readBelongingMark(place: string): string | undefined {
  try {
    return readFileSync(belongingMarkPath(place), "utf8").trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

/** ADR 0436 決定4: 名前の場所の印が別の家を指す。止め方は呼び手(登録の扉は拒み、pickup はその workspace の Quarantine)。 */
export class BelongingMarkMismatchError extends Error {
  constructor(
    public readonly place: string,
    public readonly markHome: string,
    public readonly boardHome: string,
  ) {
    super(
      `${place} carries the belonging mark of board home ${markHome}, not this board's home ${boardHome} — another board uses it. ` +
        `Only a human re-marks a place: if this board should use it, make sure the other board no longer does, then run \`${MARK_COMMAND} -- ${place}\` with this board's TIDEPOOL_HOME.`,
    );
    this.name = "BelongingMarkMismatchError";
  }
}

/** 照合の1点(ADR 0436 決定3・4): 印が無ければ自分の家の印を排他的に付け、自分の家なら通し、別の家なら `BelongingMarkMismatchError`。
 *  git dir がまだ無い場所(作る前の面接室)には何も付けない —— 最初に使うときに付く。 */
export function claimBelongingMark(place: string, homeId: string): void {
  let mark = readBelongingMark(place);
  if (mark === undefined) {
    try {
      // flag "wx": 同時に付けた別の盤面の印を上書きしない
      writeFileSync(belongingMarkPath(place), `${homeId}\n`, { flag: "wx" });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      if (code !== "EEXIST") throw err;
      mark = readBelongingMark(place)!;
    }
  }
  if (mark !== homeId) throw new BelongingMarkMismatchError(place, mark, homeId);
}

/** 印を置く・付け替えるコマンドの本体(ADR 0436 決定3: 付け替えるのは人間だけ)。前の印があれば書く前に `report` へ渡す。 */
export function markNamedPlace(place: string, homeId: string, report: (previous: string) => void): void {
  if (!statSync(join(place, ".git"), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${place} has no .git directory — a belonging mark goes on a named place's own git directory`);
  }
  const previous = readBelongingMark(place);
  if (previous !== undefined) report(previous);
  writeFileSync(belongingMarkPath(place), `${homeId}\n`);
}
