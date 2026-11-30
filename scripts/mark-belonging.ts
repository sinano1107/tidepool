/** `npm run mark-belonging -- <path>` — 名前の場所に、この盤面の家の所属の印を置くか付け替える(ADR 0436 決定3: 付け替えるのは人間だけ)。
 *  走っている盤面の横でも打てるよう、家の lock は取らない。付け替えは前の家の識別子を書く前に表示する。 */
import { resolve } from "node:path";
import { markNamedPlace } from "../src/belonging-mark.js";
import { requireBoardHome, resolveBoardPlaces } from "../src/board-home.js";

const [path] = process.argv.slice(2);
try {
  if (!path) throw new Error("give the named place's path: npm run mark-belonging -- <path>");
  const { home } = resolveBoardPlaces(process.env);
  const identifier = requireBoardHome(home);
  const place = resolve(path);
  markNamedPlace(place, identifier, (previous) => console.log(`${place} carried the belonging mark of board home ${previous}`));
  console.log(`${place} now carries the belonging mark of board home ${identifier} (${home})`);
} catch (err) {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
