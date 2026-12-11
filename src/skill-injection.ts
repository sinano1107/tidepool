import { closeSync, constants, cpSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { CHECKOUT_SKILL_DIRS } from "./instruction-files.js";
import { type AgentDefinition, type Harness, normalizeCheckoutFrontmatter, splitFrontmatter } from "./registry.js";
import { skillReferenceNames } from "./skill-allowlist.js";

type SkillFile = { path: string; source: string };
type SkillBody = { name: string; path: string; body: string };

export class MissingInjectionSkillsError extends Error {
  constructor(names: readonly string[]) {
    super(`Required checkout skills are missing: ${names.map((name) => JSON.stringify(name)).join(", ")}.`);
  }
}

function missingPath(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
}

/** ADR 0448 決定1・5・7: 本文の実体も線が数えた場所にあるものだけを読む。 */
function locateSkillFile(checkout: string, path: string): SkillFile | undefined {
  try {
    const source = realpathSync(join(checkout, path));
    const target = relative(checkout, source);
    if (!isAbsolute(target) && CHECKOUT_SKILL_DIRS.some((dir) => target.startsWith(`${dir}/`)) && statSync(source).isFile()) {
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

function codexSkillName(file: SkillFile, directory: string): string | undefined {
  const header = readRegularSkill(file, readSkillFrontmatter);
  if (header === undefined) return directory;
  try {
    const name: unknown = parseYaml(header)?.name;
    if (name === undefined) return directory;
    if (typeof name === "string") return name.trim().replace(/\s+/g, " ");
  } catch {
    // Unparseable metadata does not identify a skill.
  }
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
  for (const dir of [".agents/skills", ".codex/skills"]) {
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

/** ADR 0448 決定7: 盤面の注入は Harness が直接呼べる skill と違い、線が数える checkout root が在庫。
 *  自身の root の名を先に探し、無ければ相手側も探す。Codex の root は YAML name（無ければ dir 名）を使う。
 *  実際の Codex の呼び出し許可は CLI が列挙する(ADR 0337 決定2)。 */
function resolveSkillFiles(checkout: string, harness: Harness, names: ReadonlySet<string>): Map<string, SkillFile> {
  if (names.size === 0) return new Map();
  const root = realpathSync(checkout);
  const [native, fallback] = harness === "claude-code" ? [claudeSkillFiles, codexSkillFiles] : [codexSkillFiles, claudeSkillFiles];
  const files = native(root, names);
  const remaining = new Set([...names].filter((name) => !files.has(name)));
  for (const [name, file] of fallback(root, remaining)) files.set(name, file);
  return files;
}

export function assertCheckoutInjectionSkills(checkout: string, harness: Harness, names: readonly string[]): void {
  const files = resolveSkillFiles(checkout, harness, new Set(names));
  const missing = names.filter((name) => !files.has(name));
  if (missing.length > 0) throw new MissingInjectionSkillsError(missing);
}

/** ADR 0448 決定7: 解錠の列の写しを置く plugin の名前。呼び名は `<plugin>:<skill>`(固定版 2.1.337 の init 行と Skill の呼び出しで実測)。 */
const UNLOCK_PLUGIN = "tidepool-unlocked";

/** ADR 0448 決定7 / ADR 0472: frontmatter を全部外した写しを `pluginDir()` の plugin に置き、隣の file も写す。link と入れ子の SKILL.md は
 *  写さない —— 入れ子の SKILL.md は frontmatter を持ったまま別の skill になりうる。外した後も先頭が `---` なら CLI が frontmatter と読んで
 *  鍵が効くので、何も置かない。 */
function copyUnlockedSkill(file: SkillFile, name: string, pluginDir: () => string): boolean {
  const text = readRegularSkill(file, (fd) => normalizeCheckoutFrontmatter(readFileSync(fd, "utf8")));
  const body = text?.startsWith("---") ? splitFrontmatter(text)?.body : text;
  if (body === undefined || /^\s*---/.test(body)) return false;
  const target = join(pluginDir(), "skills", name);
  cpSync(dirname(file.source), target, {
    recursive: true,
    filter: (source) => !lstatSync(source).isSymbolicLink() && basename(source).toLowerCase() !== "skill.md",
  });
  writeFileSync(join(target, "SKILL.md"), body);
  mkdirSync(join(pluginDir(), ".claude-plugin"), { recursive: true });
  writeFileSync(join(pluginDir(), ".claude-plugin/plugin.json"), JSON.stringify({ name: UNLOCK_PLUGIN }));
  return true;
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
  definition: Pick<AgentDefinition, "injectSkills" | "unlockSkills" | "systemPrompt">,
  /** Claude の解錠の列の写しを置く盤面所有の dir を作って返す(最初の写しを置くときに呼ぶ)。 */
  makePluginDir?: () => string,
) {
  const required = new Set(definition.injectSkills);
  const files = resolveSkillFiles(checkout, harness, new Set([...required, ...(definition.unlockSkills ?? []), ...skillReferenceNames(definition.systemPrompt)]));
  const injected: SkillBody[] = [];
  const missing: string[] = [];
  for (const name of required) {
    const file = files.get(name);
    const text = file && readRegularSkill(file, (fd) => normalizeCheckoutFrontmatter(readFileSync(fd, "utf8")));
    if (file && text !== undefined) {
      injected.push({ name, path: file.path, body: splitFrontmatter(text)?.body ?? text });
    } else {
      missing.push(name);
    }
  }
  // ADR 0448 決定7: 解錠の列で届かない名前は組を止めず、spawn の記録に残すだけ
  const skillCallNames = new Map<string, string>();
  const unlockMissing: string[] = [];
  let pluginDir: string | undefined;
  const pluginDirOf = () => (pluginDir ??= makePluginDir!());
  for (const name of definition.unlockSkills ?? []) {
    const file = files.get(name);
    if (harness === "codex") {
      // issue #4060: Codex には何も置かない —— 呼べない名前(Codex が読まない `.claude/` にしか無い・暗黙の呼び出しを閉じた)だけを記録する
      if (!file || file.path.startsWith(".claude/") || codexImplicitInvocationClosed(file)) unlockMissing.push(name);
    } else if (file && makePluginDir && copyUnlockedSkill(file, name, pluginDirOf)) {
      skillCallNames.set(name, `${UNLOCK_PLUGIN}:${name}`);
    } else {
      unlockMissing.push(name);
    }
  }
  return { injected, missing, carried: new Set(files.keys()), skillCallNames, unlockMissing, pluginDir };
}
