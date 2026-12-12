import { parse as parseYaml } from "yaml";
import { gitTextWithoutHistoryOverrides, gitWithoutHistoryOverrides, instructionTreeAt } from "./git.js";
import { instructionFileChanges, WORKER_INSTRUCTIONS_PATH, withholdSections } from "./instruction-files.js";

/** ADR 0493 決定3: 宣言が合わない —— workspace の Quarantine にする。 */
export class WithheldSectionsMismatchError extends Error {}

/** 節を落とした1つの file: tree の mode、落とした後の本文、落とした見出しの名指し。 */
export type WithheldFile = { path: string; mode: string; body: string; headings: string[] };

type Place = { name: string; path: string; instruction_paths?: string[] };

/** ADR 0360 決定1 / ADR 0369 決定7: 記録の読みでは履歴の差し替えを通さず、path を字義どおりに読む。 */
const boardGit = (repo: string, ...args: string[]) => gitWithoutHistoryOverrides(repo, "--literal-pathspecs", ...args);

/** 記録の tree のちょうどその path の entry(`<mode> <type> <sha>`)。無ければ undefined —— `.` や `a/..` の綴りは別の entry に当たるので数えない。 */
function entryAt(repo: string, commit: string, path: string): { mode: string; type: string; sha: string } | undefined {
  const line = boardGit(repo, "ls-tree", "-z", commit, "--", path).split("\0")[0];
  if (!line || line.slice(line.indexOf("\t") + 1) !== path) return undefined;
  const [mode, type, sha] = line.split("\t")[0]!.split(" ");
  return { mode: mode!, type: type!, sha: sha! };
}

/** ADR 0493 決定2: path は tree の regular file で、その途中にも symlink が無い —— 盤面は symlink を辿って書かない。 */
function regularFileAt(repo: string, commit: string, path: string, fail: (reason: string) => never): { mode: string; sha: string } | undefined {
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth++) {
    const prefix = parts.slice(0, depth).join("/");
    const entry = entryAt(repo, commit, prefix);
    if (!entry) return undefined;
    if (entry.mode === "120000") fail(`${prefix} is a symlink — the board does not write through symlinks`);
    const last = depth === parts.length;
    if (!last && entry.type !== "tree") return undefined;
    if (last && (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode))) fail(`${path} is not a regular file`);
    if (last) return entry;
  }
  return undefined;
}

/** ADR 0493 決定2・3: `commit` の tree の宣言から、節を落とした file の列を作る。宣言が無ければ undefined(今と同じ)。宣言が読めない、
 *  指示の file の集合の外や md 以外を名指す、名指した file や見出しが無い、名指した path かその途中が symlink —— のどれでも投げる。 */
export function withheldSectionsPlan(place: Place, commit: string): { declaration: string; files: WithheldFile[] } | undefined {
  const fail = (reason: string): never => {
    throw new WithheldSectionsMismatchError(
      `workspace ${place.name}: the worker-withheld sections declared in ${WORKER_INSTRUCTIONS_PATH} at ${commit} cannot be applied: ${reason}. ` +
        `Fix ${WORKER_INSTRUCTIONS_PATH} on the protected branch, then answer.`,
    );
  };
  const declaration = regularFileAt(place.path, commit, WORKER_INSTRUCTIONS_PATH, fail);
  if (!declaration) return undefined;
  let parsed: unknown;
  try {
    parsed = parseYaml(gitTextWithoutHistoryOverrides(place.path, "cat-file", "blob", declaration.sha));
  } catch (error) {
    return fail(`it is not valid YAML (${error instanceof Error ? error.message : String(error)})`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fail("it is not a mapping from file paths to lists of headings");
  const declared = Object.entries(parsed);
  for (const [path, headings] of declared) {
    if (!Array.isArray(headings) || !headings.every((heading) => typeof heading === "string" && heading.trim() !== "")) {
      fail(`the entry for ${path} is not a list of headings`);
    }
  }
  const named = declared.map(([path]) => ({ path, dstMode: "100644" }));
  const instructionFiles = new Set(instructionFileChanges(named, { declared: place.instruction_paths, trees: [instructionTreeAt(place.path, commit, boardGit)] }).map(({ path }) => path));
  const files = declared.map(([path, headings]: [string, string[]]): WithheldFile => {
    if (!path.toLowerCase().endsWith(".md")) fail(`it names ${path}, which is not a Markdown file`);
    if (!instructionFiles.has(path)) fail(`it names ${path}, which is not an instruction file`);
    const entry = regularFileAt(place.path, commit, path, fail) ?? fail(`it names ${path}, which is not in the tree`);
    const { body, results } = withholdSections(gitTextWithoutHistoryOverrides(place.path, "cat-file", "blob", entry.sha), headings);
    const missing = results.filter(({ dropped }) => !dropped).map(({ name }) => JSON.stringify(name));
    if (missing.length > 0) fail(`${path} has no heading ${missing.join(", ")}`);
    return { path, mode: entry.mode, body, headings };
  });
  return { declaration: declaration.sha, files: files.filter(({ headings }) => headings.length > 0) };
}
