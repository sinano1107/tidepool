/** 所属の印(GLOSSARY.md、ADR 0436 決定3・4): 家の外に置く名前の場所に付く、それを使う盤面の家の識別子。印は名前の場所の git dir に
 *  置く —— worker は task の checkout と task temp にしか書けず(sandbox.ts / codex-worker.ts)、名前の場所の git dir はどちらの外にある。 */
import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";
import { gitWithInput } from "./git.js";
import { REGISTRY_DOOR_REFUSAL, type RegistryDoorRefusalKind } from "./registry-door-refusal.js";

/** 印を置き・付け替える人間のコマンド。食い違いの文が出口として名指す。 */
const MARK_COMMAND = "npm run mark-belonging";
const REGISTRY_MARK_COMMAND = `${MARK_COMMAND} -- --registry`;

/** 印の file の名前 —— 名前の場所では git dir の中、registry の repo では commit した tree の根に置く。 */
const MARK_FILE = "tidepool-board-home";

const markPath = (place: string) => join(place, ".git", MARK_FILE);

/** 書き切った印の一時 file —— 読み手が空の印を見ないよう、印の在り処へは link か rename で一度に置く。 */
function writeMarkDraft(place: string, homeId: string): string {
  const draft = `${markPath(place)}.${randomUUID()}`;
  writeFileSync(draft, `${homeId}\n`);
  return draft;
}

/** 印の家の識別子。印が無ければ undefined。 */
export function readBelongingMark(place: string): string | undefined {
  try {
    return readFileSync(markPath(place), "utf8").trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

/** ADR 0436 決定4: 名前の場所の印が別の家を指す。止め方は呼び手(登録の扉は拒み、登録済みの workspace はその Quarantine)。 */
export class BelongingMarkMismatchError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "belongingMark";
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(
    public readonly place: string,
    public readonly markHomeId: string,
    public readonly boardHomeId: string,
  ) {
    super(
      `${place} carries the belonging mark of board home ${markHomeId}, not this board's home ${boardHomeId} — another board uses it. ` +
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
    let draft: string;
    try {
      draft = writeMarkDraft(place, homeId);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw err;
    }
    try {
      // link は在り処に既にある印を上書きしない —— 同時に付けた別の盤面の印は EEXIST で読み直す
      linkSync(draft, markPath(place));
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      mark = readBelongingMark(place)!;
    } finally {
      rmSync(draft, { force: true });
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
  renameSync(writeMarkDraft(place, homeId), markPath(place));
}

/** seed・印のコマンド・テストの fixture が registry の working tree に印を書く1つの口。commit は呼び手。返すのは書いた file の相対パス。
 *  registry の印は commit した file(ADR 0436 決定3)—— 盤面は registry を commit からしか読まない(ADR 0020 決定1)。 */
export function writeRegistryMark(tree: string, homeId: string): string {
  writeFileSync(join(tree, MARK_FILE), `${homeId}\n`);
  return MARK_FILE;
}

/** registry の `commit` が持つ印の家の識別子。印が無い・blob でない・空なら undefined。 */
export function readRegistryMark(dir: string, commit: string): string | undefined {
  // `cat-file --batch` は無い file を失敗でなく `<name> missing` で返す —— git の他の失敗と「印が無い」を分ける。
  // 見出しは `<sha> <type> <size>`(無ければ `<name> missing`)
  const [header = "", ...body] = gitWithInput(`${commit}:${MARK_FILE}\n`, dir, "cat-file", "--batch").split("\n");
  if (header.split(" ")[1] !== "blob") return undefined;
  const mark = body.join("\n").trim();
  return mark === "" ? undefined : mark;
}

/** 盤面の registry の読みと push の前の照合(ADR 0436 決定3・4): `commit` の印が自分の家でなければ投げる。止め方は呼び手。 */
export function assertRegistryBelongs(dir: string, commit: string, homeId: string): void {
  const mark = readRegistryMark(dir, commit);
  if (mark === homeId) return;
  const exit = `run \`${REGISTRY_MARK_COMMAND}\` with this board's TIDEPOOL_HOME and have a human merge the branch it pushes into main`;
  throw new Error(
    mark === undefined
      ? `the registry at ${commit} carries no belonging mark of a board home. To let this board use it, ${exit}.`
      : `the registry at ${commit} carries the belonging mark of board home ${mark}, not this board's home ${homeId} — another board uses it. ` +
          `Only a human re-marks the registry: if this board should use it, make sure the other board no longer does, then ${exit}.`,
  );
}
