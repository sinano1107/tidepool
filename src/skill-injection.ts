import { closeSync, constants, cpSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { CHECKOUT_SKILL_DIRS, TIDEPOOL_SKILLS_DIR } from "./instruction-files.js";
import { type AgentDefinition, type AgentDefinitionCheck, type Harness, normalizeCheckoutFrontmatter, splitFrontmatter } from "./registry.js";
import { skillReferenceNames } from "./skill-allowlist.js";
import { type CheckoutRead, gitTreeReader, parseAllowedSkillFrontmatter } from "./skill-frontmatter.js";

type SkillFile = { path: string; source: string };
type SkillBody = { name: string; path: string; body: string };

/** ADR 0497 決定4: 組を止める名前を列ごとに持つ —— 注入の列はその Harness の置き場に無い名前、解錠の列はどの置き場にも無い名前。 */
export type MissingSkills = { inject: readonly string[]; unlock: readonly string[] };

/** agent 定義の2つの列(ADR 0448 決定7)。 */
export type SkillColumns = Pick<AgentDefinitionCheck, "injectSkills" | "unlockSkills">;

export class MissingInjectionSkillsError extends Error {
  constructor(readonly missing: MissingSkills) {
    const quoted = (names: readonly string[]) => names.map((name) => JSON.stringify(name)).join(", ");
    super([
      ...(missing.inject.length > 0 ? [`Required checkout skills are missing: ${quoted(missing.inject)}.`] : []),
      // codexSkillFiles が落とす曖昧な名前(同じ name の別の file)も止める側に数える(fail-closed)
      ...(missing.unlock.length > 0 ? [`Skills on the agent's unlock list are in no skill place of the checkout, or are ambiguous there (two different skills share the name): ${quoted(missing.unlock)}.`] : []),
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

const codexSkillName = (file: SkillFile, directory: string): string | undefined => codexSkillNameOf(readRegularSkill(file, readSkillFrontmatter), directory);

/** 重なった1つの名前: `.tidepool/skills/` の entry と、同じ名前の checkout の置き場の entry(どれも tree の path)。 */
export type SkillNameOverlap = { name: string; paths: string[] };

/** 重なりを作りうる置き場 —— `.tidepool/skills/` と checkout の skill の置き場。 */
const SKILL_NAME_PLACES = [TIDEPOOL_SKILLS_DIR, ...CHECKOUT_SKILL_DIRS];
const CODEX_SKILL_PLACES: ReadonlySet<string> = new Set(CHECKOUT_SKILL_DIRS.filter((place) => place !== ".claude/skills"));

/** ADR 0497 決定5: `.tidepool/skills/` の entry の名前(dir 名)と同じ名前の、checkout の置き場(どちらの Harness でも)の entry。
 *  Claude は entry 名で、Codex は frontmatter の `name`(無ければ dir 名)で呼ぶ —— Codex の置き場は両方を数える(fail-closed)。
 *  同梱の skill は tree に無く数えない(写しを届けた spawn が同梱の側を閉じる、ADR 0501 決定1)。
 *  shortcut: 置き場の直下の entry だけを読み、link は辿らない(`codexSkillFiles` と同じ深さ)—— link の先の frontmatter の名前と入れ子の SKILL.md
 *  の名前は数えない(entry 名は数える)。Codex に写しが届く(#4710)前に、その名前で重なりが観測されたら辿る。 */
function skillNameOverlaps(read: CheckoutRead): SkillNameOverlap[] {
  const entries = (dir: string) => {
    const entry = read(dir);
    return entry?.kind === "dir" ? [...entry.entries].sort() : [];
  };
  // 直下の regular file は skill ではない(写しと注入は `<名前>/SKILL.md` だけを読む)。link は dir を指しうるので数える
  const tidepoolNames = entries(TIDEPOOL_SKILLS_DIR).filter((name) => read(`${TIDEPOOL_SKILLS_DIR}/${name}`)?.kind !== "file");
  if (tidepoolNames.length === 0) return [];
  const named = new Map<string, string[]>();
  for (const place of CHECKOUT_SKILL_DIRS) {
    for (const entry of entries(place)) {
      const path = `${place}/${entry}`;
      const skill = CODEX_SKILL_PLACES.has(place) ? read(`${path}/SKILL.md`) : undefined;
      const alias = skill?.kind === "file" ? codexSkillNameOf(splitFrontmatter(normalizeCheckoutFrontmatter(skill.content))?.frontmatter, entry) : undefined;
      for (const name of new Set([entry, ...(alias ? [alias] : [])])) named.set(name, [...(named.get(name) ?? []), path]);
    }
  }
  return tidepoolNames.flatMap((name) => (named.has(name) ? [{ name, paths: [`${TIDEPOOL_SKILLS_DIR}/${name}`, ...named.get(name)!] }] : []));
}

/** 重なりを読む置き場だけの、名前の場所の `commit` の tree。読む blob(置き場の直下の entry と、その SKILL.md)は1回の `cat-file --batch` で読む。 */
export function skillNameOverlapsAt(repo: string, commit: string): SkillNameOverlap[] {
  const prefetch = (path: string) => {
    const place = SKILL_NAME_PLACES.find((candidate) => path.startsWith(`${candidate}/`));
    if (place === undefined) return false;
    const rest = path.slice(place.length + 1).split("/");
    return rest.length === 1 || (rest.length === 2 && rest[1] === "SKILL.md" && CODEX_SKILL_PLACES.has(place));
  };
  return skillNameOverlaps(gitTreeReader(repo, commit, SKILL_NAME_PLACES, prefetch));
}

/** ADR 0498 決定2・6: その task 自身の commit が作った skill の名前の重なり —— 始点 `base` に無く `tip` にある重なりの entry の下を、task 自身が
 *  最後に書いた(`writtenByTask` が path のうち task 自身が最後に書いたものを返す)。子の merge back や人間の commit が組み合わせただけの重なりは
 *  返さない(spawn の時点の task の失敗が持つ)。返すのはその重なりの entry の path。置き場に触れない差分では tree を読まない。 */
export function ownSkillNameOverlaps(
  repo: string,
  { base, tip, delta }: { base: string; tip: string; delta: readonly { path: string }[] },
  writtenByTask: (paths: string[]) => string[],
): string[] {
  const under = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);
  const touched = delta.map(({ path }) => path).filter((path) => SKILL_NAME_PLACES.some((place) => under(path, place)));
  if (touched.length === 0) return [];
  const before = new Set(skillNameOverlapsAt(repo, base).map(({ name }) => name));
  const created = skillNameOverlapsAt(repo, tip).filter(({ name }) => !before.has(name));
  if (created.length === 0) return [];
  const own = writtenByTask(touched);
  return created.filter(({ paths }) => own.some((path) => paths.some((dir) => under(path, dir)))).flatMap(({ paths }) => paths);
}

/** ADR 0498 決定6: 重なり —— 保護ブランチの tree なら pickup の門の項で workspace の Quarantine にする。spawn の時点の tree では呼び手が
 *  `SpawnSkillNameOverlapError` に包む。 */
export class SkillNameOverlapError extends Error {}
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

function claudeSkillFiles(checkout: string, names: ReadonlySet<string>): Map<string, SkillFile> {
  const files = new Map<string, SkillFile>();
  for (const name of names) {
    const file = locateSkillFile(checkout, `.claude/skills/${name}/SKILL.md`);
    if (file) files.set(name, file);
  }
  return files;
}

function codexSkillFiles(checkout: string, names: ReadonlySet<string>): Map<string, SkillFile> {
  const files = new Map<string, SkillFile>();
  if (names.size === 0) return files;
  const ambiguous = new Set<string>();
  for (const dir of CODEX_SKILL_PLACES) {
    for (const entry of skillDirectories(checkout, dir)) {
      const file = locateSkillFile(checkout, `${dir}/${entry}/SKILL.md`);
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
function resolveSkillFiles(checkout: string, harness: Harness, names: ReadonlySet<string>): Map<string, SkillFile> {
  if (names.size === 0) return new Map();
  const root = realpathSync(checkout);
  return harness === "claude-code" ? claudeSkillFiles(root, names) : codexSkillFiles(root, names);
}

/** ADR 0497 決定3 / ADR 0493 決定6: どちらの Harness でも写しと注入の元になる `.tidepool/skills/<名前>`。名前は dir 名で、実体は
 *  `.tidepool/skills/` の中に限る(checkout の置き場とは別の入口 —— `CHECKOUT_SKILL_DIRS` は指示の file の集合と Edit の deny も作る)。 */
function tidepoolSkillFiles(checkout: string, names: Iterable<string>): Map<string, SkillFile> {
  const files = new Map<string, SkillFile>();
  const root = realpathSync(checkout);
  for (const name of names) {
    const file = locateSkillFile(root, `${TIDEPOOL_SKILLS_DIR}/${name}/SKILL.md`, [TIDEPOOL_SKILLS_DIR]);
    if (file) files.set(name, file);
  }
  return files;
}

/** pickup の検査・spawn・回答時の再検査が共有する在庫の判定。本文は読まない。注入の列はその Harness の置き場に無ければ止める。
 *  ADR 0497 決定4: 解錠の列の名前は、もう一方の Harness の置き場にあれば workspace の分け方として走らせ(呼び手が記録する)、
 *  どの置き場にも無ければ組を止める側に数える。 */
function skillStock(checkout: string, harness: Harness, definition: SkillColumns, references: readonly string[] = []) {
  const unlock = definition.unlockSkills ?? [];
  const wanted = new Set([...(definition.injectSkills ?? []), ...unlock, ...references]);
  const files = resolveSkillFiles(checkout, harness, wanted);
  // checkout の置き場と同じ名前は重なりの止まり(`skillNameOverlaps`)が持つ —— ここでは置き場の側を取る
  const tidepoolFiles = tidepoolSkillFiles(checkout, [...wanted].filter((name) => !files.has(name)));
  const found = (name: string) => files.has(name) || tidepoolFiles.has(name);
  const elsewhere = resolveSkillFiles(checkout, harness === "claude-code" ? "codex" : "claude-code", new Set(unlock.filter((name) => !found(name))));
  const inject = [...new Set(definition.injectSkills)].filter((name) => !found(name));
  const unlockNowhere = unlock.filter((name) => !found(name) && !elsewhere.has(name));
  const missing: MissingSkills | undefined = inject.length > 0 || unlockNowhere.length > 0 ? { inject, unlock: unlockNowhere } : undefined;
  return { files, tidepoolFiles, missing };
}

export function assertCheckoutInjectionSkills(checkout: string, harness: Harness, definition: SkillColumns): void {
  const { missing } = skillStock(checkout, harness, definition);
  if (missing) throw new MissingInjectionSkillsError(missing);
}

/** ADR 0497 決定8: 解錠の列の写しの呼び名は `repo:<skill>`。 */
const UNLOCK_PLUGIN = "repo";

/** ADR 0497 決定2: 許す鍵で写しを組み直し、盤面が呼び名を決め、model から呼べるようにする。 */
function copyUnlockedSkill(file: SkillFile, name: string, pluginDirOf: () => string): string[] {
  const invalid = (reason: string) => new Error(`Cannot copy Claude skill ${JSON.stringify(name)} from ${file.path}: ${reason}.`);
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
  const pluginDir = pluginDirOf();
  const target = join(pluginDir, "skills", name);
  cpSync(dirname(file.source), target, {
    recursive: true,
    // ADR 0448 決定7: link と、別の skill として読まれうる入れ子の SKILL.md は写さない。
    filter: (source) => !lstatSync(source).isSymbolicLink() && basename(source).toLowerCase() !== "skill.md",
  });
  writeFileSync(join(target, "SKILL.md"), `---\n${stringifyYaml(parsed.doc.contents)}---\n${split.body}`);
  mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true });
  writeFileSync(join(pluginDir, ".claude-plugin/plugin.json"), JSON.stringify({ name: UNLOCK_PLUGIN }));
  return parsed.disallowedKeys;
}

/** issue #4060: Codex の model がその skill を自分から呼べないのは、skill の `agents/openai.yaml` が `policy.allow_implicit_invocation: false`
 *  を書くとき。無ければ開いていて、regular file でない・読めない・解けないものは閉じる側に数える。 */
function codexImplicitInvocationClosed(file: SkillFile): boolean {
  const source = join(dirname(file.source), "agents/openai.yaml");
  try {
    const raw = readRegularSkill({ path: source, source }, (fd) => readFileSync(fd, "utf8"));
    return raw === undefined || parseYaml(raw)?.policy?.allow_implicit_invocation === false;
  } catch (error) {
    return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

export function checkoutSkillInjection(
  checkout: string,
  harness: Harness,
  definition: SkillColumns & Pick<AgentDefinition, "systemPrompt">,
  /** Claude の解錠の列の写しを置く盤面所有の dir を作って返す(最初の写しを置くときに呼ぶ)。 */
  makePluginDir?: () => string,
) {
  const { files, tidepoolFiles, missing } = skillStock(checkout, harness, definition, skillReferenceNames(definition.systemPrompt));
  const injected: SkillBody[] = [];
  for (const name of missing ? [] : new Set(definition.injectSkills)) {
    const file = (files.get(name) ?? tidepoolFiles.get(name))!;
    const text = readRegularSkill(file, (fd) => normalizeCheckoutFrontmatter(readFileSync(fd, "utf8")));
    // locateSkillFile が regular file だと確かめた後に差し替わったときだけ —— 本文の無い注入で走らせない
    if (text === undefined) throw new Error(`checkout skill ${file.path} is no longer a regular file`);
    injected.push({ name, path: file.path, body: splitFrontmatter(text)?.body ?? text });
  }
  const skillCallNames = new Map<string, string>();
  const unlockMissing: string[] = [];
  const unlockDroppedKeys: { name: string; keys: string[] }[] = [];
  let pluginDir: string | undefined;
  const pluginDirOf = () => {
    if (!makePluginDir) throw new Error("Claude unlock copies require a plugin directory");
    return (pluginDir ??= makePluginDir());
  };
  // 止まる spawn には写しを置かない
  for (const name of missing ? [] : (definition.unlockSkills ?? [])) {
    const file = files.get(name) ?? tidepoolFiles.get(name);
    if (harness === "codex") {
      // issue #4060: Codex には何も置かない —— 呼べない名前(Codex の置き場に無い・暗黙の呼び出しを閉じた)だけを記録する。
      // `.tidepool/skills/` の名前は写しが届くまで(#4710)記録だけで止めない
      if (!file || tidepoolFiles.has(name) || codexImplicitInvocationClosed(file)) unlockMissing.push(name);
    } else if (file) {
      if (skillCallNames.has(name)) continue;
      // 写せない元を通常の許可で開かないよう、この spawn 自体を止める。
      const disallowedKeys = copyUnlockedSkill(file, name, pluginDirOf);
      skillCallNames.set(name, `${UNLOCK_PLUGIN}:${name}`);
      if (disallowedKeys.length > 0) unlockDroppedKeys.push({ name, keys: disallowedKeys });
    } else unlockMissing.push(name);
  }
  return { injected, missing, carried: new Set(files.keys()), skillCallNames, unlockMissing, unlockDroppedKeys, pluginDir };
}
