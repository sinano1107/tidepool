import { parse as parseYaml } from "yaml";
import { entryAt, gitTextWithoutHistoryOverrides, type InstructionPlace, instructionTreeAt } from "./git.js";
import { instructionFilePathTest, WORKER_INSTRUCTIONS_PATH, withholdSections } from "./instruction-files.js";
import { NamedPlaceSideError } from "./named-place-side-error.js";
import { tryRead } from "./unattended-failure.js";

/** ADR 0493 決定3 / ADR 0498 決定1・4: 保護ブランチの宣言が合わない —— pickup の門の項で workspace の Quarantine にする。
 *  spawn の時点の不一致は直す所が保護ブランチでないので、この型の Quarantine にしない。 */
export class WithheldSectionsMismatchError extends NamedPlaceSideError {
  /** 合わない理由だけ(名指した file と見出し)—— 完了の門の拒否は workspace と commit を言わずにこれを名指す(ADR 0498 決定2)。
   *  `path` は理由が言う名指した file —— 宣言そのものが読めないときは無い。 */
  constructor(message: string, readonly reason: string, readonly path?: string) {
    super(message);
  }
}
/** ADR 0498 決定4: spawn の時点で worker の版を作る tree の宣言が合わない —— 書き手に返せない、その task の失敗。
 *  門の経路の型と分けるのは、投げた場所で分類し保護ブランチの Quarantine を取り違えないため。 */
export class SpawnWithheldSectionsMismatchError extends Error {}

/** 節を落とした1つの file: tree の mode、落とした後の本文、落とした見出しの名指し。 */
type WithheldFile = { path: string; mode: string; body: string; headings: string[] };

/** 宣言と名指した file を tree から空白を落とさずに読む git —— 記録の読みか、まだ運んでいない写しの有界の読み(ADR 0364 決定3)。 */
type TreeText = (repo: string, ...args: string[]) => string;
const literally = (read: TreeText): TreeText => (repo, ...args) => read(repo, "--literal-pathspecs", ...args);

/** ADR 0493 決定2: path は tree の regular file で、その途中にも symlink が無い —— 盤面は symlink を辿って書かない。 */
function regularFileAt(repo: string, commit: string, path: string, fail: (reason: string) => never, read: TreeText): { mode: string; sha: string } | undefined {
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth++) {
    const prefix = parts.slice(0, depth).join("/");
    const entry = entryAt(repo, commit, prefix, literally(read));
    if (!entry) return undefined;
    if (entry.mode === "120000") fail(`${prefix} is a symlink — the board does not write through symlinks`);
    const last = depth === parts.length;
    if (!last && entry.type !== "tree") return undefined;
    if (last && (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode))) fail(`${path} is not a regular file`);
    if (last) return entry;
  }
  return undefined;
}

/** ADR 0493 決定2・3: `commit` の tree の宣言から、節を落とした file の列を作る。宣言が無ければ undefined(今と同じ)、中身が空(null)なら落とす節は無い。
 *  宣言が読めない、指示の file の集合の外や md 以外を名指す、名指した file や見出しが無い・曖昧、名指した path かその途中が symlink —— のどれでも
 *  投げる。`repair` は直し方の文 —— spawn の時点の task の失敗には人間が直す文が無い(ADR 0498 決定4)。
 *  `conflicts` は `commit` が進行中の merge の結果のとき conflict した path。ADR 0531 決定3: その指示の file からは節を落とさず本文も見出しも読まず、
 *  `conflicted` に返す —— 落とせば印が途中で切れて解けない。 */
export function withheldSectionsPlan(
  place: InstructionPlace, commit: string, repair?: string, conflicts: readonly string[] = [], read: TreeText = gitTextWithoutHistoryOverrides,
): { declaration: string; files: WithheldFile[]; conflicted?: string[] } | undefined {
  const fail = (reason: string, path?: string): never => {
    throw new WithheldSectionsMismatchError(
      `workspace ${place.name}: the worker-withheld sections declared in ${WORKER_INSTRUCTIONS_PATH} at ${commit} cannot be applied: ${reason}.${repair === undefined ? "" : ` ${repair}`}`,
      reason,
      path,
    );
  };
  // ADR 0531 決定4: 片側が消した conflict は印を残さず、読める宣言に見える —— 本文でなく conflict した path で拒む
  if (conflicts.includes(WORKER_INSTRUCTIONS_PATH)) fail("it has merge conflicts");
  const declaration = regularFileAt(place.path, commit, WORKER_INSTRUCTIONS_PATH, fail, read);
  if (!declaration) return undefined;
  // try の外で読む —— git の失敗と上限超過を YAML の誤りと言わない
  const text = read(place.path, "cat-file", "blob", declaration.sha);
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    return fail(`it is not valid YAML (${error instanceof Error ? error.message : String(error)})`);
  }
  // コメントだけの宣言は null —— 落とす節が無いという宣言
  if (parsed === null) return { declaration: declaration.sha, files: [] };
  if (typeof parsed !== "object" || Array.isArray(parsed)) return fail("it is not a mapping from file paths to lists of headings");
  const declared = Object.entries(parsed);
  for (const [path, headings] of declared) {
    if (!Array.isArray(headings) || !headings.every((heading) => typeof heading === "string" && heading.trim() !== "")) {
      fail(`the entry for ${path} is not a list of headings`);
    }
  }
  const isInstructionFile = instructionFilePathTest({ declared: place.instruction_paths, trees: [instructionTreeAt(place.path, commit, literally(read))] });
  const conflicted: string[] = [];
  const files = declared.flatMap(([path, headings]: [string, string[]]): WithheldFile[] => {
    const failAt = (reason: string): never => fail(reason, path);
    if (!path.toLowerCase().endsWith(".md")) failAt(`it names ${path}, which is not a Markdown file`);
    if (!isInstructionFile(path)) failAt(`it names ${path}, which is not an instruction file`);
    if (conflicts.includes(path)) {
      if (headings.length > 0) conflicted.push(path);
      return [];
    }
    const entry = regularFileAt(place.path, commit, path, failAt, read) ?? failAt(`it names ${path}, which is not in the tree`);
    const { body, results } = withholdSections(read(place.path, "cat-file", "blob", entry.sha), headings);
    for (const result of results) {
      if (result.dropped) continue;
      const name = JSON.stringify(result.name);
      if (result.matches === 0) failAt(`${path} has no heading ${name}`);
      failAt(`${path} has the heading ${JSON.stringify(result.step)} ${result.matches} times, so ${name} is ambiguous — name its parent heading too`);
    }
    return [{ path, mode: entry.mode, body, headings }];
  });
  return { declaration: declaration.sha, files: files.filter(({ headings }) => headings.length > 0), ...(conflicted.length > 0 && { conflicted }) };
}

/** `commit` の tree で宣言が合わない理由と、理由が言う名指した file。合えば(宣言が無いときも)undefined。 */
export function withheldSectionsMismatchAt(place: InstructionPlace, commit: string, read?: TreeText): { reason: string; path?: string } | undefined {
  try {
    withheldSectionsPlan(place, commit, undefined, [], read);
    return undefined;
  } catch (error) {
    if (error instanceof WithheldSectionsMismatchError) return { reason: error.reason, path: error.path };
    throw error;
  }
}

/** `commit` の宣言が名指す path —— 読めない宣言は何も名指さない(その tree は合わないので、呼び手は当てない)。 */
function declaredPaths(repo: string, commit: string): string[] {
  const entry = entryAt(repo, commit, WORKER_INSTRUCTIONS_PATH);
  if (entry?.type !== "blob") return [];
  const declared = tryRead("withheldSectionPaths", (): unknown => parseYaml(gitTextWithoutHistoryOverrides(repo, "cat-file", "blob", entry.sha)));
  if (!declared.ok) return [];
  const parsed = declared.value;
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : [];
}

/** ADR 0498 決定2: その task 自身の commit が壊した宣言 —— 始点 `base`(合わせた始点なら、合わせた値 `before` のどれも、ADR 0561)で合い(宣言が無くても合う)、`tip` で合わず、宣言か tip の理由が言う
 *  file を task 自身が最後に書いた(`writtenByTask` が path のうち task 自身が最後に書いたものを返す)ときだけ、合わない理由を返す。受け継いだ壊れと
 *  子の merge back が組み合わせただけの壊れ(task が書いたのが別の名指す file でも)は返さない(spawn の時点の task の失敗が持つ)。宣言にも
 *  始点か tip の宣言が名指す file にも触れない差分では宣言を検査しない。 */
export function ownWithheldSectionsMismatch(
  place: InstructionPlace,
  { base, before = [base], tip, delta }: { base: string; before?: readonly string[]; tip: string; delta: readonly { path: string }[] },
  writtenByTask: (paths: string[]) => string[],
): string | undefined {
  const named = new Set([WORKER_INSTRUCTIONS_PATH, ...before.flatMap((commit) => declaredPaths(place.path, commit)), ...declaredPaths(place.path, tip)]);
  const touched = new Set(delta.map(({ path }) => path).filter((path) => named.has(path)));
  if (touched.size === 0) return undefined;
  const mismatch = withheldSectionsMismatchAt(place, tip);
  if (mismatch === undefined || before.some((commit) => withheldSectionsMismatchAt(place, commit) !== undefined)) return undefined;
  const broken = [WORKER_INSTRUCTIONS_PATH, ...(mismatch.path === undefined ? [] : [mismatch.path])].filter((path) => touched.has(path));
  return broken.length > 0 && writtenByTask(broken).length > 0 ? mismatch.reason : undefined;
}
