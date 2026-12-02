import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { CHECKOUT_SKILL_DIRS } from "./instruction-files.js";
import { type AgentDefinition, splitFrontmatter } from "./registry.js";
import { skillReferenceNames } from "./skill-allowlist.js";

type SkillBody = { name: string; path: string; body: string };

export class MissingInjectionSkillsError extends Error {
  constructor(names: readonly string[]) {
    super(`Required checkout skills are missing: ${names.map((name) => JSON.stringify(name)).join(", ")}.`);
  }
}

/** ADR 0448 決定1・5・7: 本文の実体も線が数えた場所にあるものだけを読む。 */
function locateSkill(checkout: string, name: string): { path: string; source: string } | undefined {
  for (const dir of CHECKOUT_SKILL_DIRS) {
    const path = `${dir}/${name}/SKILL.md`;
    try {
      const source = realpathSync(join(checkout, path));
      const target = relative(checkout, source);
      if (isAbsolute(target) || !CHECKOUT_SKILL_DIRS.some((dir) => target.startsWith(`${dir}/`))) continue;
      if (statSync(source).isFile()) return { path, source };
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

function readSkill(checkout: string, name: string): SkillBody | undefined {
  const located = locateSkill(checkout, name);
  if (!located) return;
  const fd = openSync(located.source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return;
    const text = readFileSync(fd, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    return { name, path: located.path, body: splitFrontmatter(text)?.body ?? text };
  } finally {
    closeSync(fd);
  }
}

export function assertCheckoutInjectionSkills(checkout: string, names: readonly string[]): void {
  if (names.length === 0) return;
  const root = realpathSync(checkout);
  const missing = names.filter((name) => !locateSkill(root, name));
  if (missing.length > 0) throw new MissingInjectionSkillsError(missing);
}

export function checkoutSkillInjection(checkout: string, definition: Pick<AgentDefinition, "injectSkills" | "systemPrompt">) {
  const required = new Set(definition.injectSkills);
  const names = new Set([...required, ...skillReferenceNames(definition.systemPrompt)]);
  const injected: SkillBody[] = [];
  const missing: string[] = [];
  const carried = new Set<string>();
  if (names.size > 0) {
    const root = realpathSync(checkout);
    for (const name of names) {
      const found = readSkill(root, name);
      if (found) {
        carried.add(name);
        if (required.has(name)) injected.push(found);
      } else if (required.has(name)) missing.push(name);
    }
  }
  return { injected, missing, carried };
}
