import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isAlias, isMap, isScalar, parseDocument, visit } from "yaml";
import { gitWithoutHistoryOverrides, objectTextsWithoutHistoryOverrides } from "./git.js";
import { CHECKOUT_SKILL_DIRS, type TIDEPOOL_SKILLS_DIR } from "./instruction-files.js";
import { normalizeCheckoutFrontmatter, splitFrontmatter } from "./registry.js";
import { tryRead } from "./unattended-failure.js";

/** ADR 0472 決定1: the frontmatter keys a checkout skill or command may carry. A board constant, so the floor does not
 *  depend on data (ADR 0013); a key the vendor adds next falls outside it. */
export const ALLOWED_SKILL_KEYS: ReadonlySet<string> = new Set([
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
type SkillDir = (typeof SKILL_PLACES)[number] | typeof TIDEPOOL_SKILLS_DIR;
export type SkillPlace = SkillDir | typeof COMMAND_PLACE;

/** What one path of a checkout version is, without following it: a file's text, a link's target, a directory's entries. */
export type CheckoutEntry = { kind: "file"; content: string } | { kind: "link"; target: string } | { kind: "dir"; entries: string[] };
/** The read port: a path relative to the checkout root (no leading `/`) → its entry, or undefined when nothing readable is there.
 *  `load`, where reading a file costs a process, reads the files at these paths in one. */
export type CheckoutRead = ((path: string) => CheckoutEntry | undefined) & { load?: (paths: readonly string[]) => void };

/** Passes when `keys` is empty; otherwise the keys outside the allowed set, or why the board could not read the frontmatter. */
export type FrontmatterVerdict = { keys: string[] } | { unparseable: string };

/** One skill (a directory, named by its path in the place) or command (named as the CLI's Skill tool names it). `resolved` is the
 *  file `path` leads to, absent when there is none inside the checkout; `own` says one of the gate's `own` paths is on the way there. */
export type CheckedFrontmatter = { place: SkillPlace; path: string; name: string; resolved?: string; own?: boolean; verdict: FrontmatterVerdict };

/** ADR 0472 決定5: a violating skill or command the completion gate names. */
export type SkillKeyViolation = { path: string } & FrontmatterVerdict;

/** ADR 0472 決定4: a skill or command a spawn did not let the worker reach, recorded in `worker_spawned.skills`. */
export type WithheldSkill = { name: string; path: string } & FrontmatterVerdict;

export const passes = (verdict: FrontmatterVerdict) => "keys" in verdict && verdict.keys.length === 0;

/** Linux's MAXSYMLINKS and PATH_MAX: no CLI opens a path past either. */
const MAX_LINK_HOPS = 40;
const MAX_PATH = 4096;
const LINKS_OUTSIDE = "the file links outside the checkout";

/** The path of a directory's entry; the root is `""`. */
export const childPath = (dir: string, name: string) => (dir === "" ? name : `${dir}/${name}`);
export const under = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

/** ADR 0335: resolves the path `name` of the followed directory `dir` inside the checkout by following links component by component;
 *  undefined when it leaves the checkout (or is the root itself, or the links loop). Lexical, so a git tree and the files of the same
 *  version resolve alike. Each link is resolved once, so links through links cost no more than the text of each. */
function insideResolver(read: CheckoutRead, root: string): (dir: string, name: string) => string | undefined {
  // undefined: the link leads nowhere inside, or is still being resolved (a loop) — a failure fails every link waiting on it
  const links = new Map<string, { to: string; hops: number } | undefined>();
  return (dir, name) => {
    const waiting = [{ link: "", parts: name.split("/"), next: 0, at: dir, hops: 0 }];
    for (;;) {
      const current = waiting.at(-1)!;
      const part = current.parts[current.next];
      if (part === undefined) {
        waiting.pop();
        // the root itself is not inside the checkout, as the spawn's realpath scan reads it
        if (waiting.length === 0) return current.at || undefined;
        links.set(current.link, { to: current.at, hops: current.hops });
        continue;
      }
      if (part === "..") {
        if (current.at === "") return undefined;
        current.at = current.at.slice(0, Math.max(current.at.lastIndexOf("/"), 0));
      } else if (part !== "" && part !== ".") {
        const path = childPath(current.at, part);
        const entry = links.has(path) ? undefined : read(path);
        if (entry?.kind === "link") {
          links.set(path, undefined);
          const absolute = entry.target.startsWith("/");
          if (absolute && !under(entry.target, root)) return undefined;
          const target = absolute ? entry.target.slice(root.length) : entry.target;
          waiting.push({ link: path, parts: target.split("/"), next: 0, at: absolute ? "" : current.at, hops: 1 });
          continue; // `current` takes this part again once the link is resolved
        }
        const link = links.get(path);
        if (links.has(path) && (!link || (current.hops += link.hops) > MAX_LINK_HOPS)) return undefined;
        current.at = link ? link.to : path;
      }
      current.next++;
    }
  };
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
 *  followed path. */
type Opened = { id: string; dir?: string[] } | "outside" | undefined;
/** Opens the entry `name` of the directory whose `id` is `dir` (`""` is the checkout root). */
type Open = (dir: string, name: string) => Opened;
/** What a walk reached: the path as spelled from the place, and whether one of the gate's `own` paths leads there. */
type Step = { path: string; depth: number; opened: Exclude<Opened, undefined>; own: boolean };
type CheckedFile = { name: string; path: string; file: Exclude<Opened, undefined>; own: boolean };

/** Walks a place depth-first in name order, through links; `visit` says whether to go into a directory.
 *  Without `own` (the Claude spawn) every spelling is walked, since the CLI loads each under its own name, and only a link loop ends.
 *  shortcut: that has no cap, and it is synchronous, so a tree fanned out by links (the work doubles per level that holds two links to
 *  the next) freezes the whole board; only a writer the ADR 0448 line trusts can put one there. Cap it if that is ever seen.
 *  With `own` (the completion gate) nobody has approved the tree, so a directory is entered at most twice per place: once by a way
 *  that none of the `own` paths is on, once by a way that one is. No file is missed, so no cut has to be reported. */
function walkPlace(place: string, open: Open, own: ReadonlySet<string> | undefined, visit: (step: Step) => boolean): void {
  const entered = new Set<string>();
  const stack = [{ dir: "", name: place, path: place, depth: 0, own: [...(own ?? [])].some((path) => under(place, path)), ancestors: [] as string[] }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { dir, name, path, depth, ancestors } = next;
    const opened = open(dir, name);
    if (opened === undefined) continue;
    const step = { path, depth, opened, own: next.own || own?.has(childPath(dir, name)) === true };
    if (opened === "outside" || !opened.dir) {
      visit(step);
      continue;
    }
    const { id } = opened;
    const key = `${step.own} ${id}`;
    if (own ? entered.has(key) : ancestors.includes(id)) continue;
    entered.add(key);
    if (!visit(step)) continue;
    // links from directory to directory can spell a path no CLI opens: from there on, name the directory by its followed path
    const spelled = own && path.length > MAX_PATH ? id : path;
    for (const child of [...opened.dir].sort().reverse()) {
      stack.push({ dir: id, name: child, path: `${spelled}/${child}`, depth: depth + 1, own: step.own, ancestors: own ? ancestors : [...ancestors, id] });
    }
  }
}

/** The commands the CLI loads from `.claude/commands` (measured on 2.1.337, issue #4427): a `.md` file (lower-case extension)
 *  is a command named by its path there without `.md` and with `/` as `:`. A directory holding a `SKILL.md` (any case) is one
 *  command named by its path (the place itself: `commands`), and nothing else under it is read. `file` is "outside" for a file
 *  behind a link the walk does not follow. */
function walkCommands(open: Open, own?: ReadonlySet<string>): CheckedFile[] {
  const found: CheckedFile[] = [];
  walkPlace(COMMAND_PLACE, open, own, ({ path, depth, opened, own: viaOwn }) => {
    const name = path.slice(COMMAND_PLACE.length + 1).replaceAll("/", ":");
    if (opened === "outside" || !opened.dir) {
      if (depth > 0 && path.endsWith(".md")) found.push({ name: name.slice(0, -3), path, file: opened, own: viaOwn });
      return false;
    }
    const skill = opened.dir.find((entry) => entry.toLowerCase() === "skill.md");
    const file = skill === undefined ? undefined : open(opened.id, skill);
    if (file === undefined || (file !== "outside" && file.dir)) return true;
    found.push({ name: depth > 0 ? name : "commands", path: `${path}/${skill}`, file, own: viaOwn || own?.has(childPath(opened.id, skill!)) === true });
    return false;
  });
  return found;
}

/** ADR 0472 決定1: every skill and command in the four root places with its verdict. A skill is a directory with a `SKILL.md`
 *  at any depth (Codex scans nested ones), and every directory directly in a place is listed too — one without `SKILL.md`
 *  passes — so the Claude spawn can close a `.claude/skills` entry this check did not reach. Commands are named as
 *  `walkCommands` says. Links inside the checkout are followed; a skill entry leaving it is not listed (ADR 0335 keeps it
 *  outside every allowlist), and a command or `SKILL.md` leaving it is unparseable. `gate` is the completion gate's reading (ADR 0472
 *  決定5): `skillPlaces` widens the skill places, since it also reads `.tidepool/skills` (ADR 0497 決定6), which no CLI reads on its
 *  own, and `own` marks and bounds the walk (`walkPlace`), so a file with several paths may be listed under only one. */
export function checkSkillFrontmatter(
  read: CheckoutRead,
  root: string,
  gate?: { skillPlaces: readonly SkillDir[]; own: ReadonlySet<string> },
): CheckedFrontmatter[] {
  const resolveInside = insideResolver(read, root);
  const open: Open = (dir, name) => {
    const resolved = resolveInside(dir, name);
    if (resolved === undefined) return "outside";
    const entry = read(resolved);
    if (entry?.kind === "dir") return { id: resolved, dir: entry.entries };
    return entry?.kind === "file" ? { id: resolved } : undefined;
  };
  const own = gate?.own;
  const found: (Omit<CheckedFile, "file"> & { place: SkillPlace; file?: CheckedFile["file"] })[] = [];
  for (const place of gate?.skillPlaces ?? SKILL_PLACES) {
    walkPlace(place, open, own, ({ path, depth, opened, own: viaOwn }) => {
      if (opened === "outside" || !opened.dir) return false;
      if (depth === 0) return true;
      const skillFile = open(opened.id, "SKILL.md");
      const file = skillFile === "outside" || !skillFile?.dir ? skillFile : undefined;
      if (file !== undefined || depth === 1) {
        found.push({ place, path: `${path}/SKILL.md`, name: path.slice(place.length + 1), file, own: viaOwn || own?.has(childPath(opened.id, "SKILL.md")) === true });
      }
      return true;
    });
  }
  for (const command of walkCommands(open, own)) found.push({ place: COMMAND_PLACE, ...command });

  const resolvedOf = (file: CheckedFile["file"] | undefined) => (file === undefined || file === "outside" ? undefined : file.id);
  read.load?.(found.flatMap(({ file }) => resolvedOf(file) ?? []));
  // many paths can lead to one text
  const verdicts = new Map<string, FrontmatterVerdict>();
  const verdictAt = (resolved: string | undefined): FrontmatterVerdict => {
    const entry = resolved === undefined ? undefined : read(resolved);
    if (entry?.kind !== "file") return { unparseable: LINKS_OUTSIDE };
    const text = entry.content;
    let verdict = verdicts.get(text);
    if (!verdict) verdicts.set(text, (verdict = checkFrontmatter(text)));
    return verdict;
  };
  return found.map(({ place, path, name, file, own: viaOwn }) => {
    const resolved = resolvedOf(file);
    const verdict = file === undefined ? { keys: [] } : verdictAt(resolved);
    return { place, path, name, ...(resolved !== undefined && { resolved }), ...(gate && { own: viaOwn }), verdict };
  });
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
const followingOpen = (root: string): Open => (dir, name) => {
  const opened = tryRead("checkoutSkillPath", (): Opened => {
    const id = realpathSync(resolve(root, dir, name));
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
 *  `paths` narrows the listing to those subtrees (their parent trees still read as directories). Every link, and the files `prefetch`
 *  picks, are read in one `cat-file --batch` up front; any other file is read once, by `load` or when asked for. */
export function gitTreeReader(repo: string, commit: string, paths: readonly string[] = [], prefetch?: (path: string) => boolean): CheckoutRead & Required<Pick<CheckoutRead, "load">> {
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
  const texts = new Map<string, string>();
  const readBlobs = (shas: readonly string[]) => {
    const unread = [...new Set(shas)].filter((sha) => !texts.has(sha));
    for (const [index, text] of objectTextsWithoutHistoryOverrides(repo, unread).entries()) texts.set(unread[index]!, text);
  };
  const text = (sha: string) => {
    readBlobs([sha]);
    return texts.get(sha)!;
  };
  const isFile = (mode: string | undefined) => mode === "100644" || mode === "100755";
  readBlobs([...objects].filter(([path, { mode }]) => mode === "120000" || (isFile(mode) && prefetch?.(path))).map(([, { sha }]) => sha));
  const read: CheckoutRead = (path) => {
    // root は path を持たない tree
    if (path === "") return { kind: "dir", entries: children.get("") ?? [] };
    const object = objects.get(path);
    if (object?.mode === "040000") return { kind: "dir", entries: children.get(path) ?? [] };
    if (object?.mode === "120000") return { kind: "link", target: text(object.sha) };
    // 本文は読むときに読む —— 種別だけを問う読み手(Codex の置き場の再帰的な読み)に blob ごとの `cat-file` を払わせない
    if (object && isFile(object.mode)) return { kind: "file", get content() { return text(object.sha); } };
    return undefined;
  };
  const load = (files: readonly string[]) => readBlobs(files.flatMap((path) => objects.get(path)?.sha ?? []));
  return Object.assign(read, { load });
}
