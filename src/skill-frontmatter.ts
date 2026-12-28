import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isAlias, isMap, isScalar, parseDocument, visit } from "yaml";
import { gitTextWithoutHistoryOverrides, gitWithoutHistoryOverrides, objectTextsWithoutHistoryOverrides } from "./git.js";
import { CHECKOUT_SKILL_DIRS } from "./instruction-files.js";
import { normalizeCheckoutFrontmatter, splitFrontmatter } from "./registry.js";
import { tryRead } from "./unattended-failure.js";

/** ADR 0472 決定1: the frontmatter keys a checkout skill or command may carry. A board constant, so the floor does not
 *  depend on data (ADR 0013); a key the vendor adds next falls outside it. */
const ALLOWED_SKILL_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "when_to_use",
  "argument-hint",
  "arguments",
  "version",
  "user-invocable",
  "disable-model-invocation",
  "license",
  "compatibility",
  "metadata",
]);

/** ADR 0472 決定1 / ADR 0473 決定4: the four root places, read the same for every Provider. */
const SKILL_PLACES = CHECKOUT_SKILL_DIRS;
const COMMAND_PLACE = ".claude/commands";
export type SkillPlace = (typeof SKILL_PLACES)[number] | typeof COMMAND_PLACE;

/** What one path of a checkout version is, without following it: a file's text, a link's target, a directory's entries. */
export type CheckoutEntry = { kind: "file"; content: string } | { kind: "link"; target: string } | { kind: "dir"; entries: string[] };
/** The read port: a path relative to the checkout root (no leading `/`) → its entry, or undefined when nothing readable is there. */
export type CheckoutRead = (path: string) => CheckoutEntry | undefined;

/** Passes when `keys` is empty; otherwise the keys outside the allowed set, or why the board could not read the frontmatter. */
export type FrontmatterVerdict = { keys: string[] } | { unparseable: string };

/** One skill (a directory, named by its path in the place) or command (named as the CLI's Skill tool names it). */
export type CheckedFrontmatter = { place: SkillPlace; path: string; name: string; verdict: FrontmatterVerdict };

/** ADR 0472 決定4: a skill or command a spawn did not let the worker reach, recorded in `worker_spawned.skills`. */
export type WithheldSkill = { name: string; path: string } & FrontmatterVerdict;

export const passes = (verdict: FrontmatterVerdict) => "keys" in verdict && verdict.keys.length === 0;

const MAX_LINK_HOPS = 40;
const LINKS_OUTSIDE = "the file links outside the checkout";

/** ADR 0335: a path resolved inside the checkout by following links component by component, or undefined when it leaves the
 *  checkout (or is the root itself, or the links loop). Lexical, so a git tree and the files of the same version resolve alike. */
function resolveInside(read: CheckoutRead, root: string, path: string): string | undefined {
  let pending = path.split("/");
  const resolved: string[] = [];
  for (let hops = 0; pending.length > 0; ) {
    const part = pending.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (resolved.pop() === undefined) return undefined;
      continue;
    }
    resolved.push(part);
    const entry = read(resolved.join("/"));
    if (entry?.kind !== "link") continue;
    if (++hops > MAX_LINK_HOPS) return undefined;
    resolved.pop();
    let target = entry.target;
    if (target.startsWith("/")) {
      if (target !== root && !target.startsWith(`${root}/`)) return undefined;
      target = target.slice(root.length);
      resolved.length = 0;
    }
    pending = [...target.split("/"), ...pending];
  }
  // the root itself is not inside the checkout, as the spawn's realpath scan reads it
  return resolved.length > 0 ? resolved.join("/") : undefined;
}

/** ADR 0472 決定1: the frontmatter's keys against the allowed set. A frontmatter the board cannot read the way the CLI might
 *  — no closing fence, a duplicate key, YAML that does not parse, an alias, anchor or merge key — is a violation, since the
 *  difference between the two readings is what a key would slip through. No frontmatter at all, or an empty one, passes. */
function checkFrontmatter(raw: string): FrontmatterVerdict {
  const text = normalizeCheckoutFrontmatter(raw);
  // the CLI's split reads `---\n---` as an empty frontmatter; `splitFrontmatter` needs a line between the fences
  if (!text.startsWith("---") || text.startsWith("---\n---\n")) return { keys: [] };
  const split = splitFrontmatter(text);
  if (!split) return { unparseable: "the frontmatter has no closing ---" };
  const parsed = parseAllowedSkillFrontmatter(split.frontmatter);
  return "disallowedKeys" in parsed ? { keys: parsed.disallowedKeys } : parsed;
}

/** ADR 0472 決定1: Select allowed YAML pairs before conversion to an object can change their keys. */
export function parseAllowedSkillFrontmatter(frontmatter: string): { doc: ReturnType<typeof parseDocument>; disallowedKeys: string[] } | { unparseable: string } {
  const doc = parseDocument(frontmatter, { intAsBigInt: true });
  if (doc.errors.length > 0) return { unparseable: doc.errors[0]!.message };
  let reused = false;
  visit(doc, (_key, node) => {
    if (isAlias(node) || (node as { anchor?: string } | null)?.anchor || (isMap(node) && node.items.some(({ key }) => isScalar(key) && key.value === "<<"))) {
      reused = true;
      return visit.BREAK;
    }
  });
  if (reused) return { unparseable: "the frontmatter uses a YAML alias, anchor or merge key" };
  if (doc.contents === null) return { doc, disallowedKeys: [] };
  if (!isMap(doc.contents)) return { unparseable: "the frontmatter is not a mapping" };
  const allowedPairs = [];
  const disallowedKeys: string[] = [];
  for (const pair of doc.contents.items) {
    const { key } = pair;
    if (!isScalar(key)) return { unparseable: "the frontmatter has a key that is not a scalar" };
    if (typeof key.value === "string" && ALLOWED_SKILL_KEYS.has(key.value)) allowedPairs.push(pair);
    else disallowedKeys.push(String(key.value));
  }
  doc.contents.items = allowedPairs;
  return { doc, disallowedKeys };
}

/** A path as a walk sees it: a directory's entries, a file (no `dir`), or a link leaving what the walk may follow. `id` is the
 *  followed path, which ends a link loop. */
type Opened = { id: string; dir?: string[] } | "outside" | undefined;
type CommandFile = { name: string; path: string; id: string | undefined };

/** The commands the CLI loads from `.claude/commands` (measured on 2.1.337, issue #4427): a `.md` file (lower-case extension)
 *  is a command named by its path there without `.md` and with `/` as `:`. A directory holding a `SKILL.md` (any case) is one
 *  command named by its path (the place itself: `commands`), and nothing else under it is read. `id` is undefined for a file
 *  behind a link the walk does not follow. */
function walkCommands(open: (path: string) => Opened): CommandFile[] {
  const found: CommandFile[] = [];
  const walk = (rel: string[], ancestors: string[]) => {
    const path = [COMMAND_PLACE, ...rel].join("/");
    const opened = open(path);
    const md = rel.length > 0 && rel.at(-1)!.endsWith(".md");
    if (opened === undefined || (opened !== "outside" && ancestors.includes(opened.id))) return;
    if (opened === "outside" || !opened.dir) {
      if (md) found.push({ name: rel.join(":").slice(0, -3), path, id: opened === "outside" ? undefined : opened.id });
      return;
    }
    const skill = opened.dir.find((entry) => entry.toLowerCase() === "skill.md");
    const skillFile = skill === undefined ? undefined : open(`${path}/${skill}`);
    if (skillFile === "outside" || (skillFile !== undefined && !skillFile.dir)) {
      found.push({ name: rel.length > 0 ? rel.join(":") : "commands", path: `${path}/${skill}`, id: skillFile === "outside" ? undefined : skillFile.id });
      return;
    }
    for (const child of [...opened.dir].sort()) walk([...rel, child], [...ancestors, opened.id]);
  };
  walk([], []);
  return found;
}

/** ADR 0472 決定1: every skill and command in the four root places with its verdict. A skill is a directory with a `SKILL.md`
 *  at any depth (Codex scans nested ones), and every directory directly in a place is listed too — one without `SKILL.md`
 *  passes — so the Claude spawn can close a `.claude/skills` entry this check did not reach. Commands are named as
 *  `walkCommands` says. Links inside the checkout are followed; a skill entry leaving it is not listed (ADR 0335 keeps it
 *  outside every allowlist), and a command or `SKILL.md` leaving it is unparseable. */
export function checkSkillFrontmatter(read: CheckoutRead, root: string): CheckedFrontmatter[] {
  const open = (path: string): Opened => {
    const resolved = resolveInside(read, root, path);
    if (resolved === undefined) return "outside";
    const entry = read(resolved);
    if (entry?.kind === "dir") return { id: resolved, dir: entry.entries };
    return entry?.kind === "file" ? { id: resolved } : undefined;
  };
  const verdictAt = (id: string | undefined): FrontmatterVerdict => {
    const entry = id === undefined ? undefined : read(id);
    return entry?.kind === "file" ? checkFrontmatter(entry.content) : { unparseable: LINKS_OUTSIDE };
  };
  const checked: CheckedFrontmatter[] = [];
  // shortcut: no depth or entry cap, and every entry is resolved from the root. It runs synchronously in the Claude spawn, so
  // a tree fanned out by links (28 diamond links measured ≈ 30 s) freezes the whole board; only a writer the ADR 0448 line
  // trusts can put one there. Cap it if that is ever seen.
  const walkSkills = (place: (typeof SKILL_PLACES)[number], rel: string[], ancestors: string[]) => {
    const opened = open([place, ...rel].join("/"));
    if (opened === undefined || opened === "outside" || !opened.dir || ancestors.includes(opened.id)) return;
    if (rel.length > 0) {
      const skillFile = open(`${opened.id}/SKILL.md`);
      const verdict = skillFile === undefined || (skillFile !== "outside" && skillFile.dir) ? undefined : verdictAt(skillFile === "outside" ? undefined : skillFile.id);
      if (verdict || rel.length === 1) checked.push({ place, path: [place, ...rel, "SKILL.md"].join("/"), name: rel.join("/"), verdict: verdict ?? { keys: [] } });
    }
    for (const child of [...opened.dir].sort()) walkSkills(place, [...rel, child], [...ancestors, opened.id]);
  };
  for (const place of SKILL_PLACES) walkSkills(place, [], []);
  for (const { name, path, id } of walkCommands(open)) checked.push({ place: COMMAND_PLACE, path, name, verdict: verdictAt(id) });
  return checked;
}

/** The names Claude loads a checked entry under: a `.claude/skills` entry directly in the place, and every command. */
const claudeLoads = ({ place, name }: CheckedFrontmatter) => place === COMMAND_PLACE || (place === ".claude/skills" && !name.includes("/"));

/** ADR 0472 決定2・4: what Claude's spawn must not let the worker reach from the checkout files at `root` (a realpath), by the
 *  name the CLI's Skill tool takes. Besides the violating entries, the closed side takes every name this check did not judge
 *  as passing: a `carried` entry (the spawn's realpath scan) it did not reach, and a command the CLI loads through a link the
 *  lexical check does not follow — the allowlist's complement never closes a command, since the ping's `skills` does not list
 *  commands (#2988), so only this check closes one (with `skillOverrides` `off`, ADR 0501 決定1). */
export function claudeWithheldSkills(root: string, carried: readonly string[]): WithheldSkill[] {
  const checked = checkSkillFrontmatter(checkoutFileReader(root), root).filter(claudeLoads);
  const withheld: WithheldSkill[] = checked.filter(({ verdict }) => !passes(verdict)).map(({ name, path, verdict }) => ({ name, path, ...verdict }));
  const reached = new Set(checked.filter(({ place }) => place === ".claude/skills").map(({ name }) => name));
  for (const name of carried) {
    if (!reached.has(name)) withheld.push({ name, path: `.claude/skills/${name}/SKILL.md`, unparseable: "the board could not read this entry inside the checkout" });
  }
  const judged = new Set(checked.filter(({ place }) => place === COMMAND_PLACE).map(({ name }) => name));
  for (const { name, path } of walkCommands(followingOpen(root))) {
    if (!judged.has(name)) withheld.push({ name, path, unparseable: "the command is behind a link the board does not follow inside the checkout" });
  }
  return withheld;
}

/** ADR 0472 決定2・4: the verdict on one skill file Codex listed, `path` being its realpath under the checkout `root` (a realpath).
 *  Codex closes a skill by the file it listed, so that file is judged rather than the places walked: whatever Codex loads is
 *  covered, however it is linked there. */
export function skillFileVerdict(root: string, path: string): FrontmatterVerdict {
  const entry = checkoutFileReader(root)(relative(root, path));
  return entry?.kind === "file" ? checkFrontmatter(entry.content) : { unparseable: "the board could not read this file inside the checkout" };
}

/** Opens a path under `root` following links wherever they go, as the CLI does; only directories and regular files open. */
const followingOpen = (root: string) => (path: string): Opened => {
  const opened = tryRead("checkoutSkillPath", (): Opened => {
    const id = realpathSync(join(root, path));
    const stat = statSync(id);
    if (stat.isDirectory()) return { id, dir: readdirSync(id) };
    return stat.isFile() ? { id } : undefined;
  });
  return opened.ok ? opened.value : undefined; // unreadable is the same as absent
};

/** The read port over a checkout's files. Only regular files are read, so a FIFO never blocks the spawn (#2935); anything
 *  unreadable is undefined. */
export function checkoutFileReader(root: string): CheckoutRead {
  return (path) => {
    const entry = tryRead("checkoutSkillPath", (): CheckoutEntry | undefined => {
      const full = join(root, path);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) return { kind: "link", target: readlinkSync(full) };
      if (stat.isDirectory()) return { kind: "dir", entries: readdirSync(full) };
      return stat.isFile() ? { kind: "file", content: readFileSync(full, "utf8") } : undefined;
    });
    return entry.ok ? entry.value : undefined; // unreadable is the same as absent
  };
}

/** The read port over one commit's tree, read without history overrides (ADR 0369 決定7). A gitlink is not a directory.
 *  `paths` narrows the listing to those subtrees (their parent trees still read as directories). The blobs `prefetch` picks are read
 *  in one `cat-file --batch` up front; any other blob is read when asked for. */
export function gitTreeReader(repo: string, commit: string, paths: readonly string[] = [], prefetch?: (path: string) => boolean): CheckoutRead {
  const objects = new Map<string, { mode: string; sha: string }>();
  const children = new Map<string, string[]>();
  for (const line of gitWithoutHistoryOverrides(repo, "ls-tree", "-r", "-t", "-z", commit, ...(paths.length > 0 ? ["--", ...paths] : [])).split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    const [mode, , sha] = line.slice(0, tab).split(" ");
    const path = line.slice(tab + 1);
    objects.set(path, { mode: mode!, sha: sha! });
    const slash = path.lastIndexOf("/");
    const parent = path.slice(0, Math.max(slash, 0));
    const siblings = children.get(parent);
    if (siblings) siblings.push(path.slice(slash + 1));
    else children.set(parent, [path.slice(slash + 1)]);
  }
  const blob = (mode: string) => ["120000", "100644", "100755"].includes(mode);
  const picked = prefetch ? [...objects].filter(([path, { mode }]) => blob(mode) && prefetch(path)) : [];
  const texts = objectTextsWithoutHistoryOverrides(repo, picked.map(([, { sha }]) => sha));
  const read = new Map(picked.map(([path], index) => [path, texts[index]!]));
  const text = (path: string, sha: string) => read.get(path) ?? gitTextWithoutHistoryOverrides(repo, "cat-file", "blob", sha);
  return (path) => {
    // root は path を持たない tree
    if (path === "") return { kind: "dir", entries: children.get("") ?? [] };
    const object = objects.get(path);
    if (object?.mode === "040000") return { kind: "dir", entries: children.get(path) ?? [] };
    if (object?.mode === "120000") return { kind: "link", target: text(path, object.sha) };
    // 本文は読むときに読む —— 種別だけを問う読み手(Codex の置き場の再帰的な読み)に blob ごとの `cat-file` を払わせない
    if (object?.mode === "100644" || object?.mode === "100755") {
      const { sha } = object;
      return { kind: "file", get content() { return text(path, sha); } };
    }
    return undefined;
  };
}
