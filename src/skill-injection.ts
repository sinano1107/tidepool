import { closeSync, constants, cpSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative } from "node:path";
import { parse as parseYaml, parseDocument as parseYamlDocument, stringify as stringifyYaml } from "yaml";
import type { PrBodyDeclaration } from "./completion-records.js";
import type { TreeDeltaEntry } from "./git.js";
import { CHECKOUT_SKILL_DIRS, TIDEPOOL_SKILLS_DIR } from "./instruction-files.js";
import { NamedPlaceSideError } from "./named-place-side-error.js";
import { type AgentDefinition, type AgentDefinitionCheck, type Harness, normalizeCheckoutFrontmatter, splitFrontmatter } from "./registry.js";
import { resolveSkillAllowlist, skillReferenceNames } from "./skill-allowlist.js";
import { type CheckedFrontmatter, type CheckoutRead, checkSkillFrontmatter, childPath, gitTreeReader, parseAllowedSkillFrontmatter, passes, type SkillKeyViolation, under } from "./skill-frontmatter.js";

type SkillFile = { path: string; source: string; fromWriteTarget?: true };
type SkillBody = { name: string; path: string; body: string };
/** 着地する根に渡す PR 本文の形(ADR 0453 決定5): skill の本文か、直書きの text。 */
export type PrBodyForm = SkillBody | { body: string };

/** ADR 0497 決定4: 組を止める名前を列ごとに持つ —— 注入の列はその Harness の置き場に無い名前、解錠の列はどの置き場にも無い名前。
 *  `prBody` は workspace の `pr_body` が名指す skill で、注入の列と同じ置き場に無い名前(ADR 0453 決定5)。 */
export type MissingSkills = { inject: readonly string[]; unlock: readonly string[]; prBody?: string };

/** ADR 0536 決定1: merge の途中で開いた checkout の、書く先の側の版(HEAD)を展開した `checkout`(実体の綴り)と、その merge で conflict した path。 */
export type WriteTargetSide = { checkout: string; conflicted: readonly string[] };

/** agent 定義の2つの列(ADR 0448 決定7)と、着地する根なら workspace が宣言した PR 本文の形(`prBodyFormFor`、ADR 0453 決定5)—— 後者は定義の
 *  `skills` の列に照らさない。 */
export type SkillColumns = Pick<AgentDefinitionCheck, "injectSkills" | "unlockSkills"> & { prBody?: PrBodyDeclaration };

const prBodySkillOf = ({ prBody }: SkillColumns): string | undefined => (prBody && "skill" in prBody ? prBody.skill : undefined);

/** この定義で盤面が本文か写しを届ける skill の名前(在否は問わない)。 */
export const deliveredSkillNames = (definition: SkillColumns): string[] => {
  const prBody = prBodySkillOf(definition);
  return [...(definition.injectSkills ?? []), ...(definition.unlockSkills ?? []), ...(prBody === undefined ? [] : [prBody])];
};

export class MissingInjectionSkillsError extends Error {
  constructor(readonly missing: MissingSkills) {
    const quoted = (names: readonly string[]) => names.map((name) => JSON.stringify(name)).join(", ");
    super([
      ...(missing.inject.length > 0 ? [`Required checkout skills are missing: ${quoted(missing.inject)}.`] : []),
      // codexSkillFiles が落とす曖昧な名前(同じ name の別の file)も止める側に数える(fail-closed)
      ...(missing.unlock.length > 0 ? [`Skills on the agent's unlock list are in no skill place of the checkout, or are ambiguous there (two different skills share the name): ${quoted(missing.unlock)}.`] : []),
      ...(missing.prBody === undefined ? [] : [`The skill the workspace's pr_body names is missing from the checkout: ${quoted([missing.prBody])}.`]),
    ].join(" "));
  }
}

function missingPath(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
}

/** ADR 0448 決定1・5・7: 本文の実体も線が数えた場所(`dirs`)にあるものだけを読む。 */
function locateSkillFile(checkout: string, path: string, dirs: readonly string[] = CHECKOUT_SKILL_DIRS): SkillFile | undefined {
  try {
    const source = realpathSync(join(checkout, path));
    const target = relative(checkout, source);
    if (!isAbsolute(target) && dirs.some((dir) => target.startsWith(`${dir}/`)) && statSync(source).isFile()) {
      return { path, source };
    }
  } catch (error) {
    if (!missingPath(error)) throw error;
  }
}

/** 盤面が届ける skill の版を選ぶ。ADR 0536 決定2・3: link を解いた先の dir に conflict した file があれば、dir ごと書く先の側の版 —— その版に
 *  SKILL.md が無ければ checkout に残った版。書く先の側では、相手側が足したか付け替えた link の先を引けるよう、merge の結果の実体の path を先に探す。
 *  merge が SKILL.md を別の名前へ動かすと checkout では見つからないので、そのときだけ書く先の側の dir で照らす。 */
function locateDeliveredSkill(checkout: string, path: string, writeTarget?: WriteTargetSide, dirs?: readonly string[]): SkillFile | undefined {
  const opened = locateSkillFile(checkout, path, dirs);
  if (!writeTarget) return opened;
  const conflictedIn = (root: string, file: SkillFile) => {
    const dir = `${relative(root, dirname(file.source))}/`;
    return writeTarget.conflicted.some((conflict) => conflict.startsWith(dir));
  };
  if (opened && !conflictedIn(checkout, opened)) return opened;
  const keptReal = opened && locateSkillFile(writeTarget.checkout, relative(checkout, opened.source), dirs);
  const kept = keptReal ?? locateSkillFile(writeTarget.checkout, path, dirs);
  return kept && (opened || conflictedIn(writeTarget.checkout, kept)) ? { ...kept, path, fromWriteTarget: true } : opened;
}

function readRegularSkill<T>(file: SkillFile, read: (fd: number) => T): T | undefined {
  const fd = openSync(file.source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (fstatSync(fd).isFile()) return read(fd);
  } finally {
    closeSync(fd);
  }
}

/** Read just the YAML for names and presence checks. Stop at the closing fence before decoding any body text. */
function readSkillFrontmatter(fd: number): string | undefined {
  const chunk = Buffer.allocUnsafe(4096);
  const header: Buffer[] = [];
  let pending: Buffer = Buffer.alloc(0);
  let opening = true;
  while (true) {
    const length = readSync(fd, chunk, 0, chunk.length, null);
    pending = Buffer.concat([pending, chunk.subarray(0, length)]);
    for (let end = pending.indexOf(10); end >= 0 || (length === 0 && pending.length > 0); end = pending.indexOf(10)) {
      const line = end < 0 ? pending : pending.subarray(0, end + 1);
      pending = pending.subarray(line.length);
      const fence = /^(?:\uFEFF)?---\r?\n?$/.test(line.toString("utf8"));
      if (opening && !fence) return;
      if (!opening && fence) return Buffer.concat(header).toString("utf8");
      if (!opening) header.push(line);
      opening = false;
    }
    if (length === 0) return;
  }
}

/** Codex の呼び名(ADR 0337 決定2): frontmatter の `name` を空白で畳んだもの、frontmatter か `name` が無ければ dir 名。読めない frontmatter と
 *  文字列でない `name` は skill を名指さない(undefined)。 */
function codexSkillNameOf(header: string | undefined, directory: string): string | undefined {
  if (header === undefined) return directory;
  try {
    const name: unknown = parseYaml(header)?.name;
    if (name === undefined) return directory;
    if (typeof name === "string") return name.trim().replace(/\s+/g, " ");
  } catch {
    // Unparseable metadata does not identify a skill.
  }
}

/** SKILL.md の全文からの呼び名。 */
const codexSkillNameIn = (content: string, directory: string): string | undefined => codexSkillNameOf(splitFrontmatter(normalizeCheckoutFrontmatter(content))?.frontmatter, directory);

const codexSkillName = (file: SkillFile,directory: string): string | undefined => codexSkillNameOf(readRegularSkill(file, readSkillFrontmatter), directory);

/** 重なった1つの名前: `.tidepool/skills/` の entry と、同じ名前の checkout の置き場の entry(どれも tree の path)。 */
export type SkillNameOverlap = { name: string; paths: string[] };

/** 重なりを作りうる置き場 —— `.tidepool/skills/` と checkout の skill の置き場。 */
export const SKILL_NAME_PLACES = [TIDEPOOL_SKILLS_DIR, ...CHECKOUT_SKILL_DIRS] as const;
const CODEX_SKILL_PLACES: ReadonlySet<string> = new Set(CHECKOUT_SKILL_DIRS.filter((place) => place !== ".claude/skills"));

/** ADR 0497 決定5: `.tidepool/skills/` の entry の名前(dir 名)と同じ名前の、checkout の置き場(どちらの Harness でも)の entry。
 *  Claude は entry 名で、Codex は frontmatter の `name`(無ければ dir 名)で呼ぶ —— Codex の置き場は entry 名と、その entry の下で Codex が読む
 *  すべての SKILL.md の名前を数える(fail-closed)。置き場そのもの・その親が tree の中の link なら辿る。同梱の skill は tree に無く数えない
 *  (写しを届けた spawn が同梱の側を閉じる、ADR 0501 決定1)。 */
function skillNameOverlaps(read: CheckoutRead): SkillNameOverlap[] {
  // 置き場の entry —— 置き場の綴りの path と、link を解いた tree の path
  const entries = (place: string) => {
    const real = resolveInTree(read, place);
    const entry = real === undefined ? undefined : read(real);
    return entry?.kind === "dir" ? [...entry.entries].sort().map((name) => ({ name, path: `${place}/${name}`, real: childPath(real!, name) })) : [];
  };
  // 直下の regular file は skill ではない(写しと注入は `<名前>/SKILL.md` だけを読む)。link は dir を指しうるので数える
  const tidepoolNames = entries(TIDEPOOL_SKILLS_DIR).filter(({ real }) => read(real)?.kind !== "file").map(({ name }) => name);
  if (tidepoolNames.length === 0) return [];
  const named = new Map<string, string[]>();
  for (const place of CHECKOUT_SKILL_DIRS) {
    for (const { name: entry, path, real } of entries(place)) {
      const aliases = CODEX_SKILL_PLACES.has(place) ? codexSkillNamesUnder(read, path, real) : [];
      for (const name of new Set([entry, ...aliases])) named.set(name, [...(named.get(name) ?? []), path]);
    }
  }
  return tidepoolNames.flatMap((name) => (named.has(name) ? [{ name, paths: [`${TIDEPOOL_SKILLS_DIR}/${name}`, ...named.get(name)!] }] : []));
}

/** Codex の skill の探し方の盤面側の写し: root を再帰的に、link も辿って読み、SKILL.md ごとに frontmatter の `name`(無ければその dir 名)で呼ぶ。
 *  ADR 0259 決定2 は、この規則が CLI の版に従うので盤面に写さず Codex 自身に列挙させた —— ここは tree の重なりを spawn の前に読むために写すので、
 *  版上げの前提の表と適合試験の `skill closure` の行(入れ子・link の先が載ること)が写しの正しさを守る。tree の外(絶対 path・root の上)を
 *  指す link は読めず数えない —— その skill は翻訳が checkout の外として閉じる(ADR 0335 決定1)。link の輪は同じ dir を2度読まずに止める。 */
function codexSkillNamesUnder(read: CheckoutRead, start: string, startReal: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  // `path` は Codex が見る綴り(dir 名の出所)、`real` は link を解く前の tree の path
  const walk = (path: string, real: string) => {
    const at = resolveInTree(read, real);
    if (at === undefined) return;
    const entry = read(at);
    if (entry?.kind === "file" && posix.basename(path) === "SKILL.md") {
      const name = codexSkillNameIn(entry.content, posix.basename(posix.dirname(path)));
      if (name !== undefined) names.push(name);
    }
    if (entry?.kind !== "dir" || seen.has(at)) return;
    seen.add(at);
    for (const child of entry.entries) walk(`${path}/${child}`, childPath(at, child));
  };
  walk(start, startReal);
  return names;
}

/** 解き終わらない link の連なりを打ち切る段数 —— Linux の MAXSYMLINKS と同じ。 */
const MAX_LINK_HOPS = 40;

/** tree の path の link を、どの段でも解いた tree の path(root は `""`)。tree の外を指す link と、解き終わらない link の輪は undefined。 */
function resolveInTree(read: CheckoutRead, path: string, hops = 0): string | undefined {
  if (hops > MAX_LINK_HOPS) return undefined;
  let at = "";
  for (const part of path === "" ? [] : path.split("/")) {
    at = childPath(at, part);
    const entry = read(at);
    if (entry?.kind !== "link") continue;
    const target = posix.normalize(posix.join(posix.dirname(at), entry.target)).replace(/\/+$/, "");
    if (posix.isAbsolute(entry.target) || target === ".." || target.startsWith("../")) return undefined;
    const resolved = resolveInTree(read, target === "." ? "" : target, hops + 1);
    if (resolved === undefined) return undefined;
    at = resolved;
  }
  return at;
}

/** `commit` の tree にある skill `name` の本文 —— checkout を開かない読み手(完了の起草)のもの。
 *  shortcut: dir 名だけで探すので、frontmatter の `name` が dir 名と違う Codex の skill は見つからない。その形の宣言が現れたら `codexSkillNamesUnder` で引く。 */
export function skillBodyAt(repo: string, commit: string, name: string): string | undefined {
  const read = gitTreeReader(repo, commit);
  for (const place of [...CHECKOUT_SKILL_DIRS, TIDEPOOL_SKILLS_DIR]) {
    const at = resolveInTree(read, `${place}/${name}/SKILL.md`);
    const entry = at === undefined ? undefined : read(at);
    if (entry?.kind !== "file") continue;
    const text = normalizeCheckoutFrontmatter(entry.content);
    return splitFrontmatter(text)?.body ?? text;
  }
}

/** 重なりを読む置き場の最上段の dir(置き場とその親の link も読めるように、置き場ではなくここで tree を狭める)。 */
const PLACE_ROOTS = [...new Set(SKILL_NAME_PLACES.map((place) => place.split("/")[0]!))];

/** 重なりを読む置き場の、名前の場所の `commit` の tree。読む blob(置き場の直下の entry と、Codex の置き場の SKILL.md)は1回の
 *  `cat-file --batch` で読む。置き場の外を指す link の先だけは、要るときに tree 全体の読みで読む。 */
export function skillNameOverlapsAt(repo: string, commit: string): SkillNameOverlap[] {
  const prefetch = (path: string) => {
    const place = SKILL_NAME_PLACES.find((candidate) => path.startsWith(`${candidate}/`));
    if (place === undefined) return false;
    const rest = path.slice(place.length + 1).split("/");
    return rest.length === 1 || (rest.at(-1) === "SKILL.md" && CODEX_SKILL_PLACES.has(place));
  };
  return skillNameOverlaps(skillPlacesReader(repo, commit, prefetch));
}

/** 名前の場所の `commit` の tree を読む口。置き場の最上段の dir だけを先に読み、その外(link の先)は要るときに tree 全体の読みで読む。 */
function skillPlacesReader(repo: string, commit: string, prefetch?: (path: string) => boolean): CheckoutRead {
  const places = gitTreeReader(repo, commit, PLACE_ROOTS, prefetch);
  let whole: ReturnType<typeof gitTreeReader> | undefined;
  const inPlace = (path: string) => PLACE_ROOTS.some((root) => under(path, root));
  const load = (paths: readonly string[]) => {
    places.load(paths.filter(inPlace));
    // 置き場の外の path は tree 全体の読みが見つけたもの —— 1つも無ければ、その読みを始めない
    whole?.load(paths.filter((path) => !inPlace(path)));
  };
  return Object.assign((path: string) => (inPlace(path) ? places(path) : (whole ??= gitTreeReader(repo, commit))(path)), { load });
}

/** ADR 0472 決定5: その task 自身の commit が書いた skill と command の鍵の違反 —— 違反した file(link なら解いた先)か、そこへ着く道の link を、
 *  task 自身が最後に書いた(`writtenByTask` は `ownSkillNameOverlaps` と同じ)。子の merge back や人間の commit の違反は返さない(次の spawn が受け持つ)。
 *  shortcut: link の先がまた link のとき、後の link だけを書き換えた違反は数えず、次の spawn が受け持つ。観測されたら途中の link の path も照らす。 */
export function ownSkillKeyViolations(
  repo: string,
  { tip, delta }: { tip: string; delta: readonly TreeDeltaEntry[] },
  writtenByTask: (paths: string[]) => string[],
): SkillKeyViolation[] {
  if (delta.length === 0) return [];
  const read = skillPlacesReader(repo, tip);
  const violating = (own: ReadonlySet<string>) => checkSkillFrontmatter(read, repo, { skillPlaces: SKILL_NAME_PLACES, own }).filter(({ verdict }) => !passes(verdict));
  // 書き手を引くと path ごとに履歴を読むので、違反があるときだけ、違反した file と link に限って引く
  const violations = violating(new Set());
  if (violations.length === 0) return [];
  const files = new Set(violations.map(({ resolved }) => resolved));
  const own = new Set(writtenByTask(delta.filter(({ path, dstMode }) => dstMode === "120000" || files.has(path)).map(({ path }) => path)));
  return violating(own)
    .filter((violation) => violation.own || (violation.resolved !== undefined && own.has(violation.resolved)))
    .map(({ path, verdict }) => ({ path, ...verdict }));
}

/** ADR 0472 決定3・6: `commit` の tree の skill のうち、鍵が違反していて、定義の `skills` がその Harness の呼び名で許すもの。盤面が本文か写しを届ける名前は
 *  鍵が効かないので数えない。command は許可リストの外(#2988)。Codex の `name` が読めない skill は dir 名で数える —— 許した人間が知る名前はそれだけ。
 *  Codex の置き場の別の file と名前が重なる skill は、Codex の spawn がどれも許さない(ADR 0337 決定2)ので数えない。 */
export function permittedSkillKeyViolations(repo: string, commit: string, harness: Harness, definition: SkillColumns & Pick<AgentDefinition, "skills">): SkillKeyViolation[] {
  const read = skillPlacesReader(repo, commit);
  const checkedSkills = checkSkillFrontmatter(read, repo);
  const codexSkillsOf = ({ place, name, resolved }: CheckedFrontmatter) => {
    const entry = CODEX_SKILL_PLACES.has(place) && resolved !== undefined ? read(resolved) : undefined;
    if (entry?.kind !== "file") return [];
    const directory = posix.basename(name);
    return [{ file: resolved, directory, name: codexSkillNameIn(entry.content, directory) }];
  };
  const codexSkills = harness === "codex" ? checkedSkills.flatMap(codexSkillsOf) : [];
  const nameOf = (checked: CheckedFrontmatter): string | undefined => {
    if (harness === "claude-code") return checked.place === ".claude/skills" && !checked.name.includes("/") ? checked.name : undefined;
    const [skill] = codexSkillsOf(checked);
    const name = skill?.name ?? skill?.directory;
    return codexSkills.some((other) => other.name === name && other.file !== skill?.file) ? undefined : name;
  };
  const delivered = new Set(deliveredSkillNames(definition));
  const permits = (name: string) => resolveSkillAllowlist([...definition.skills], [name], { carried: [name], entries: [name] }, []).permitted.length > 0;
  return checkedSkills.flatMap((checked) => {
    const name = passes(checked.verdict) ? undefined : nameOf(checked);
    return name === undefined || delivered.has(name) || !permits(name) ? [] : [{ path: checked.path, ...checked.verdict }];
  });
}

/** ADR 0498 決定2・6: その task 自身の commit が作った skill の名前の重なり —— 始点 `base`(合わせた始点なら、合わせた値 `before` のどれも、ADR 0561)に無く `tip` にある重なりの entry の下を、task 自身が
 *  最後に書いた(`writtenByTask` が path のうち task 自身が最後に書いたものを返す)。子の merge back や人間の commit が組み合わせただけの重なりは
 *  返さない(spawn の時点の task の失敗が持つ)。返すのはその重なりの entry の path。置き場に触れない差分では tree を読まない。 */
export function ownSkillNameOverlaps(
  repo: string,
  { base, before: starts = [base], tip, delta }: { base: string; before?: readonly string[]; tip: string; delta: readonly { path: string }[] },
  writtenByTask: (paths: string[]) => string[],
): string[] {
  // shortcut: 置き場の外の link の先(Codex の置き場の entry、置き場そのもの・その親が指す dir)への書き込みは task のものと数えず、その重なりは spawn の時点の task の
  // 失敗に落ちる。link の先を書き換えて重なりを作る task が観測されたら、重なりの path に link の先を足す
  const touched = delta.map(({ path }) => path).filter((path) => SKILL_NAME_PLACES.some((place) => under(path, place)));
  if (touched.length === 0) return [];
  const before = new Set(starts.flatMap((commit) => skillNameOverlapsAt(repo, commit)).map(({ name }) => name));
  const created = skillNameOverlapsAt(repo, tip).filter(({ name }) => !before.has(name));
  if (created.length === 0) return [];
  const own = writtenByTask(touched);
  return created.filter(({ paths }) => own.some((path) => paths.some((dir) => under(path, dir)))).flatMap(({ paths }) => paths);
}

/** ADR 0498 決定6: 重なり —— 保護ブランチの tree なら pickup の門の項で workspace の Quarantine にする。spawn の時点の tree では呼び手が
 *  `SpawnSkillNameOverlapError` に包む。 */
export class SkillNameOverlapError extends NamedPlaceSideError {}
/** ADR 0498 決定6(決定4 の形): spawn の時点で worker の版を作る tree の重なり —— 書き手に返せない、その task の失敗。門の経路の型と分けるのは、
 *  投げた場所で分類し保護ブランチの Quarantine を取り違えないため。 */
export class SpawnSkillNameOverlapError extends Error {}

/** 名前の場所の `commit` の tree に重なりがあれば `SkillNameOverlapError` を投げる。`repair` は直し方の文 —— spawn の時点の task の失敗には
 *  人間が直す文が無い(ADR 0498 決定4)。 */
export function assertNoSkillNameOverlap(place: { name: string; path: string }, commit: string, repair?: string): void {
  const overlaps = skillNameOverlapsAt(place.path, commit);
  if (overlaps.length === 0) return;
  const named = overlaps.map(({ name, paths }) => `${JSON.stringify(name)} (${paths.join(", ")})`).join("; ");
  throw new SkillNameOverlapError(
    `workspace ${place.name}: at ${commit}, a skill in ${TIDEPOOL_SKILLS_DIR}/ has the same name as a checkout skill, so the name does not say which one a worker gets: ${named}.${repair === undefined ? "" : ` ${repair}`}`,
  );
}

function skillDirectories(checkout: string, root: string): string[] {
  try {
    return readdirSync(join(checkout, root));
  } catch (error) {
    if (!missingPath(error)) throw error;
    return [];
  }
}

function claudeSkillFiles(checkout: string, names: ReadonlySet<string>, writeTarget?: WriteTargetSide): Map<string, SkillFile> {
  const files = new Map<string, SkillFile>();
  for (const name of names) {
    const file = locateDeliveredSkill(checkout, `.claude/skills/${name}/SKILL.md`, writeTarget);
    if (file) files.set(name, file);
  }
  return files;
}

function codexSkillFiles(checkout: string, names: ReadonlySet<string>, writeTarget?: WriteTargetSide): Map<string, SkillFile> {
  const files = new Map<string, SkillFile>();
  if (names.size === 0) return files;
  const ambiguous = new Set<string>();
  for (const dir of CODEX_SKILL_PLACES) {
    for (const entry of skillDirectories(checkout, dir)) {
      const file = locateDeliveredSkill(checkout, `${dir}/${entry}/SKILL.md`, writeTarget);
      if (!file) continue;
      const name = codexSkillName(file, entry);
      if (name === undefined || !names.has(name) || ambiguous.has(name)) continue;
      const previous = files.get(name);
      if (previous && previous.source !== file.source) {
        files.delete(name);
        ambiguous.add(name);
      } else if (!previous) files.set(name, file);
    }
  }
  return files;
}

/** ADR 0448 決定7: 盤面の注入は Harness が直接呼べる skill と違い、線が数える checkout root が在庫。Codex の root は YAML name
 *  (無ければ dir 名)を使う。ADR 0497 決定3: その Harness が自分で読む置き場だけを探し、もう一方の Harness の置き場へは行かない。
 *  実際の Codex の呼び出し許可は CLI が列挙する(ADR 0337 決定2)。 */
function resolveSkillFiles(checkout: string, harness: Harness, names: ReadonlySet<string>, writeTarget?: WriteTargetSide): Map<string, SkillFile> {
  if (names.size === 0) return new Map();
  const root = realpathSync(checkout);
  return harness === "claude-code" ? claudeSkillFiles(root, names, writeTarget) : codexSkillFiles(root, names, writeTarget);
}

/** ADR 0497 決定3 / ADR 0493 決定6: どちらの Harness でも写しと注入の元になる `.tidepool/skills/<名前>`。名前は dir 名で、実体は
 *  `.tidepool/skills/` の中に限る(checkout の置き場とは別の入口 —— `CHECKOUT_SKILL_DIRS` は指示の file の集合と Edit の deny も作る)。 */
function tidepoolSkillFiles(checkout: string, names: Iterable<string>, writeTarget?: WriteTargetSide): Map<string, SkillFile> {
  const files = new Map<string, SkillFile>();
  const root = realpathSync(checkout);
  for (const name of names) {
    const file = locateDeliveredSkill(root, `${TIDEPOOL_SKILLS_DIR}/${name}/SKILL.md`, writeTarget, [TIDEPOOL_SKILLS_DIR]);
    if (file) files.set(name, file);
  }
  return files;
}

/** pickup の検査・spawn・回答時の再検査が共有する在庫の判定。本文は読まない。注入の列はその Harness の置き場に無ければ止める。
 *  ADR 0497 決定4: 解錠の列の名前は、もう一方の Harness の置き場にあれば workspace の分け方として走らせ(呼び手が記録する)、
 *  どの置き場にも無ければ組を止める側に数える。 */
function skillStock(checkout: string, harness: Harness, definition: SkillColumns, writeTarget?: WriteTargetSide) {
  const unlock = definition.unlockSkills ?? [];
  const wanted = new Set(deliveredSkillNames(definition));
  const files = resolveSkillFiles(checkout, harness, wanted, writeTarget);
  // checkout の置き場と同じ名前は重なりの止まり(`skillNameOverlaps`)が持つ —— ここでは置き場の側を取る
  const tidepoolFiles = tidepoolSkillFiles(checkout, [...wanted].filter((name) => !files.has(name)), writeTarget);
  const found = (name: string) => files.has(name) || tidepoolFiles.has(name);
  const elsewhere = resolveSkillFiles(checkout, harness === "claude-code" ? "codex" : "claude-code", new Set(unlock.filter((name) => !found(name))), writeTarget);
  const inject = [...new Set(definition.injectSkills)].filter((name) => !found(name));
  const unlockNowhere = unlock.filter((name) => !found(name) && !elsewhere.has(name));
  const prBodySkill = prBodySkillOf(definition);
  const prBody = prBodySkill === undefined || found(prBodySkill) ? undefined : prBodySkill;
  const missing: MissingSkills | undefined =
    inject.length > 0 || unlockNowhere.length > 0 || prBody !== undefined ? { inject, unlock: unlockNowhere, ...(prBody !== undefined && { prBody }) } : undefined;
  return { wanted, files, tidepoolFiles, missing };
}

export function assertCheckoutInjectionSkills(checkout: string, harness: Harness, definition: SkillColumns): void {
  const { missing } = skillStock(checkout, harness, definition);
  if (missing) throw new MissingInjectionSkillsError(missing);
}

/** ADR 0497 決定8: 解錠の列の写しの呼び名は `repo:<skill>`。 */
const UNLOCK_PLUGIN = "repo";
/** Codex の skill の隣の UI と呼び出しの方針の file(issue #4060)。 */
const OPENAI_YAML = "agents/openai.yaml";

/** ADR 0497 決定2: 許す鍵で写しを組み直し、盤面が呼び名を決め、model から呼べるようにする。Claude は plugin の `skills/<名前>/`、
 *  Codex は spawn ごとの `HOME` の `.agents/skills/<名前>/`(ADR 0510 決定2)に置く。 */
function copyUnlockedSkill(file: SkillFile, name: string, harness: Harness, copyDirOf: () => string): string[] {
  const invalid = (reason: string) => new Error(`Cannot copy skill ${JSON.stringify(name)} from ${file.path}: ${reason}.`);
  const text = readRegularSkill(file, (fd) => normalizeCheckoutFrontmatter(readFileSync(fd, "utf8")));
  if (text === undefined) throw invalid("the source is no longer a regular file");
  if (!text.startsWith("---\n") || text.startsWith("---\n---\n")) throw invalid("the frontmatter requires a non-empty string description");
  const split = splitFrontmatter(text);
  if (!split) throw invalid("the frontmatter is missing its closing ---");
  if (/^\s*---/.test(split.body)) throw invalid("the body starts with --- after the frontmatter");
  const parsed = parseAllowedSkillFrontmatter(split.frontmatter);
  if ("unparseable" in parsed) throw invalid(`invalid frontmatter: ${parsed.unparseable}`);
  if (parsed.doc.warnings.length > 0) throw invalid(`invalid frontmatter: ${parsed.doc.warnings[0]!.message}`);
  const description = parsed.doc.get("description");
  if (typeof description !== "string" || !description.trim()) throw invalid("the frontmatter requires a non-empty string description");
  parsed.doc.delete("disable-model-invocation");
  parsed.doc.delete("name");
  parsed.doc.set("name", name);
  const source = dirname(file.source);
  // ADR 0497 決定2: Codex の `agents/openai.yaml` は暗黙の呼び出しの鍵だけを外す。ADR 0448 決定7: link(`agents/` 自体の link も)と
  // regular file でないものは写さない —— O_NOFOLLOW は最後の段しか守らないので、`agents/` は lstat で確かめる
  const openaiYaml = harness === "codex" ? join(source, OPENAI_YAML) : undefined;
  let policy: string | undefined;
  try {
    if (openaiYaml && lstatSync(dirname(openaiYaml)).isDirectory()) {
      policy = readRegularSkill({ path: openaiYaml, source: openaiYaml }, (fd) => readFileSync(fd, "utf8"));
    }
  } catch (error) {
    if (!missingPath(error)) throw error;
  }
  let metadata: string | undefined;
  if (policy !== undefined) {
    const doc = parseYamlDocument(policy);
    if (doc.errors.length > 0) throw invalid(`invalid ${OPENAI_YAML}: ${doc.errors[0]!.message}`);
    if (doc.hasIn(["policy", "allow_implicit_invocation"])) doc.deleteIn(["policy", "allow_implicit_invocation"]);
    // alias で運ばれた鍵は deleteIn が届かない —— 外しきれない写しは作らない
    if (doc.toJS()?.policy?.allow_implicit_invocation !== undefined) throw invalid(`${OPENAI_YAML} still closes implicit invocation after the board removed the key`);
    metadata = doc.toString();
  }
  const copyDir = copyDirOf();
  const target = harness === "codex" ? join(copyDir, ".agents/skills", name) : join(copyDir, "skills", name);
  cpSync(source, target, {
    recursive: true,
    // ADR 0448 決定7: link と、別の skill として読まれうる入れ子の SKILL.md は写さない。openai.yaml は下で書く
    filter: (entry) => !lstatSync(entry).isSymbolicLink() && basename(entry).toLowerCase() !== "skill.md" && entry !== openaiYaml,
  });
  writeFileSync(join(target, "SKILL.md"), `---\n${stringifyYaml(parsed.doc.contents)}---\n${split.body}`);
  if (metadata !== undefined) writeFileSync(join(target, OPENAI_YAML), metadata);
  if (harness === "claude-code") {
    mkdirSync(join(copyDir, ".claude-plugin"), { recursive: true });
    writeFileSync(join(copyDir, ".claude-plugin/plugin.json"), JSON.stringify({ name: UNLOCK_PLUGIN }));
  }
  return parsed.disallowedKeys;
}

export function checkoutSkillInjection(
  checkout: string,
  harness: Harness,
  definition: SkillColumns & Pick<AgentDefinition, "systemPrompt">,
  /** 解錠の列の写しを置く盤面所有の dir を作って返す(最初の写しを置くときに呼ぶ)—— Claude は plugin の dir、Codex は spawn の `HOME`。 */
  makeCopyDir?: () => string,
  writeTarget?: WriteTargetSide,
) {
  const { wanted, files, tidepoolFiles, missing } = skillStock(checkout, harness, definition, writeTarget);
  // ADR 0536 決定1: 定義の本文だけが名指す skill は盤面が届けず CLI が checkout から読むので、いつも checkout の版で在否を判じる
  const referenced = resolveSkillFiles(checkout, harness, new Set(skillReferenceNames(definition.systemPrompt).filter((name) => !wanted.has(name))));
  const bodyOf = (name: string): SkillBody => {
    const file = (files.get(name) ?? tidepoolFiles.get(name))!;
    const text = readRegularSkill(file, (fd) => normalizeCheckoutFrontmatter(readFileSync(fd, "utf8")));
    // locateSkillFile が regular file だと確かめた後に差し替わったときだけ —— 本文の無い注入で走らせない
    if (text === undefined) throw new Error(`checkout skill ${file.path} is no longer a regular file`);
    return { name, path: file.path, body: splitFrontmatter(text)?.body ?? text };
  };
  const injected = missing ? [] : [...new Set(definition.injectSkills)].map(bodyOf);
  const { prBody } = definition;
  const prBodyForm: PrBodyForm | undefined = missing || !prBody ? undefined : "text" in prBody ? { body: prBody.text } : bodyOf(prBody.skill);
  const skillCallNames = new Map<string, string>();
  const unlockMissing: string[] = [];
  const unlockDroppedKeys: { name: string; keys: string[] }[] = [];
  let copyDir: string | undefined;
  const copyDirOf = () => {
    if (!makeCopyDir) throw new Error("unlock copies require a directory to put them in");
    return (copyDir ??= makeCopyDir());
  };
  // 止まる spawn には写しを置かない
  for (const name of missing ? [] : (definition.unlockSkills ?? [])) {
    const file = files.get(name) ?? tidepoolFiles.get(name);
    if (!file) {
      unlockMissing.push(name);
      continue;
    }
    if (skillCallNames.has(name)) continue;
    // 写せない元を通常の許可で開かないよう、この spawn 自体を止める。
    const disallowedKeys = copyUnlockedSkill(file, name, harness, copyDirOf);
    // Codex の写しは元と同じ名前で、元はその spawn の `skills.config` が path で閉じる(ADR 0497 決定7)
    skillCallNames.set(name, harness === "codex" ? name : `${UNLOCK_PLUGIN}:${name}`);
    if (disallowedKeys.length > 0) unlockDroppedKeys.push({ name, keys: disallowedKeys });
  }
  const fromWriteTarget = [...files, ...tidepoolFiles].flatMap(([skill, file]) => (file.fromWriteTarget ? [{ skill, path: dirname(file.path) }] : []));
  return { injected, prBodyForm, missing, carried: new Set([...files.keys(), ...referenced.keys()]), fromWriteTarget, skillCallNames, unlockMissing, unlockDroppedKeys, copyDir };
}
