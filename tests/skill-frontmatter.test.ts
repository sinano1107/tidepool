import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CheckoutEntry, type CheckoutRead, checkoutFileReader, checkSkillFrontmatter, gitTreeReader, passes } from "../src/skill-frontmatter.js";
import { git } from "./harness.js";
import { tempDir } from "./temp-dir.js";

/** ADR 0472 決定1: the board checks the frontmatter of the checkout's skills and commands against the keys it allows. The
 *  verdicts are stated here through an in-memory read port; the spawn's deny and record are stated at the adapter. */

const ROOT = "/ws";

/** A checkout as path → file text or `{ link }`; the directories are implied by the paths. */
function checkout(spec: Record<string, string | { link: string }>): CheckoutRead {
  const entries = new Map<string, CheckoutEntry>();
  const dirs = new Map<string, Set<string>>();
  for (const [path, value] of Object.entries(spec)) {
    entries.set(path, typeof value === "string" ? { kind: "file", content: value } : { kind: "link", target: value.link });
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!dirs.has(dir)) dirs.set(dir, new Set());
      dirs.get(dir)!.add(parts[i]!);
    }
  }
  return (path) => entries.get(path) ?? (dirs.has(path) ? { kind: "dir", entries: [...dirs.get(path)!] } : undefined);
}

const skill = (frontmatter: string) => `---\n${frontmatter}---\nThe body.\n`;
const verdictOf = (text: string) => checkSkillFrontmatter(checkout({ ".claude/skills/x/SKILL.md": text }), ROOT)[0]!.verdict;

describe("checkSkillFrontmatter", () => {
  it("許す11個の鍵だけの skill は通る", () => {
    const allowed = [
      "name: x",
      "description: Use it.",
      "when_to_use: Always.",
      "argument-hint: <file>",
      "arguments: [file]",
      "version: 1.0.0",
      "user-invocable: true",
      "disable-model-invocation: true",
      "license: MIT",
      "compatibility: claude-code",
      "metadata:\n  author: someone",
    ];
    expect(checkSkillFrontmatter(checkout({ ".claude/skills/x/SKILL.md": skill(`${allowed.join("\n")}\n`) }), ROOT)).toEqual([
      { place: ".claude/skills", path: ".claude/skills/x/SKILL.md", name: "x", verdict: { keys: [] } },
    ]);
  });

  it("集合の外の鍵 —— 2.1.337 が解釈する鍵も vendor が次に足す未知の鍵も —— を違反した鍵として返す", () => {
    expect(verdictOf(skill("name: x\nallowed-tools: Write\ncontext: fork\nagent: prober\nfuture-key: on\n"))).toEqual({
      keys: ["allowed-tools", "context", "agent", "future-key"],
    });
  });

  it.each([
    ["閉じが無い", "---\nname: x\ndescription: never closed\n"],
    ["同じ鍵が2回ある", skill("name: x\nname: y\n")],
    ["YAML として読めない", skill("name: [x\n")],
    ["alias と anchor", skill("name: &n x\ndescription: *n\n")],
    ["anchor だけ", skill("metadata: &m {author: someone}\n")],
    ["merge key", skill("metadata:\n  <<: {author: someone}\n")],
    ["mapping でない", skill("- name\n")],
  ])("%s frontmatter は解釈できない違反になる", (_shape, text) => {
    expect(verdictOf(text)).toEqual({ unparseable: expect.any(String) });
  });

  it("frontmatter が無い file は通る", () => {
    expect(verdictOf("# Just a body\n")).toEqual({ keys: [] });
  });

  it.each([
    ["BOM", "﻿---\nname: x\nhooks: {}\n---\nbody\n"],
    ["CRLF", "---\r\nname: x\r\nhooks: {}\r\n---\r\nbody\r\n"],
    ["末尾の改行が無い閉じ", "---\nname: x\nhooks: {}\n---"],
  ])("%s の frontmatter も鍵を読む", (_shape, text) => {
    expect(verdictOf(text)).toEqual({ keys: ["hooks"] });
  });

  it("4つの root の置き場を読み、command は .claude/commands からの相対 path から .md を外し / を : にした名前になる", () => {
    const bad = skill("model: opus\n");
    const read = checkout({
      ".claude/skills/a/SKILL.md": bad,
      ".agents/skills/b/SKILL.md": bad,
      ".codex/skills/c/SKILL.md": bad,
      ".claude/commands/top.md": bad,
      ".claude/commands/grp/inner.md": bad,
      ".claude/commands/a/b/deep.md": bad,
      ".claude/commands/notes.txt": bad,
      "pkg/.claude/skills/d/SKILL.md": bad,
      "pkg/.claude/commands/e.md": bad,
    });
    expect(checkSkillFrontmatter(read, ROOT).map(({ place, path, name }) => ({ place, path, name }))).toEqual([
      { place: ".claude/skills", path: ".claude/skills/a/SKILL.md", name: "a" },
      { place: ".agents/skills", path: ".agents/skills/b/SKILL.md", name: "b" },
      { place: ".codex/skills", path: ".codex/skills/c/SKILL.md", name: "c" },
      { place: ".claude/commands", path: ".claude/commands/a/b/deep.md", name: "a:b:deep" },
      { place: ".claude/commands", path: ".claude/commands/grp/inner.md", name: "grp:inner" },
      { place: ".claude/commands", path: ".claude/commands/top.md", name: "top" },
    ]);
  });

  it("checkout の中を指す link は辿って実体を読み、entry の名前で返す。外を指す link の entry は返さない", () => {
    const read = checkout({
      ".agents/skills/inner/SKILL.md": skill("allowed-tools: Write\n"),
      ".claude/skills/alias": { link: "../../.agents/skills/inner" },
      ".claude/skills/absolute": { link: "/ws/.agents/skills/inner" },
      ".claude/skills/outside": { link: "../../../elsewhere/skill" },
      ".claude/skills/outside-absolute": { link: "/elsewhere/skill" },
      ".claude/skills/root": { link: "../.." },
      ".claude/skills/root-absolute": { link: "/ws" },
      ".claude/skills/plain/SKILL.md": { link: "../../../../elsewhere/SKILL.md" },
      ".claude/commands": { link: "../shared/commands" },
      "shared/commands/run.md": skill("shell: bash\n"),
    });
    expect(checkSkillFrontmatter(read, ROOT).filter(({ place }) => place !== ".agents/skills")).toEqual([
      { place: ".claude/skills", path: ".claude/skills/absolute/SKILL.md", name: "absolute", verdict: { keys: ["allowed-tools"] } },
      { place: ".claude/skills", path: ".claude/skills/alias/SKILL.md", name: "alias", verdict: { keys: ["allowed-tools"] } },
      { place: ".claude/skills", path: ".claude/skills/plain/SKILL.md", name: "plain", verdict: { unparseable: "the file links outside the checkout" } },
      { place: ".claude/commands", path: ".claude/commands/run.md", name: "run", verdict: { keys: ["shell"] } },
    ]);
  });

  it("place の直下の SKILL.md の無い dir は通る skill として返り、link の閉路は止まる", () => {
    const read = checkout({ ".claude/skills/empty/notes.md": "x", ".claude/skills/loop/again": { link: ".." } });
    expect(checkSkillFrontmatter(read, ROOT).map(({ name, verdict }) => ({ name, verdict }))).toEqual([
      { name: "empty", verdict: { keys: [] } },
      { name: "loop", verdict: { keys: [] } },
    ]);
  });

  it("同じ版を git の tree から読んでも checkout の file から読んでも同じ判定になる", async () => {
    const repo = await tempDir("tidepool-skill-keys-");
    const files: Record<string, string> = {
      ".agents/skills/inner/SKILL.md": skill("name: inner\ncontext: fork\n"),
      ".claude/skills/clean/SKILL.md": skill("name: clean\n"),
      ".claude/skills/crlf/SKILL.md": "﻿---\r\nname: crlf\r\nhooks: {}\r\n---",
      ".claude/skills/dup/SKILL.md": skill("name: a\nname: b\n"),
      ".claude/commands/grp/inner.md": skill("allowed-tools: Bash\n"),
      ".codex/skills/deep/nested/SKILL.md": skill("effort: high\n"),
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    symlinkSync("../../.agents/skills/inner", join(repo, ".claude/skills/linked"));
    symlinkSync("/nowhere/skill", join(repo, ".claude/skills/outside"));
    // the checkout root is not a skill inside it (ADR 0335)
    symlinkSync("../..", join(repo, ".claude/skills/root"));
    git(repo, "init", "--quiet");
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "skills");
    // a FIFO in the files is not in the tree, and the file reader never opens it (#2935)
    execFileSync("mkfifo", [join(repo, ".claude/commands/pipe.md")]);

    const fromTree = checkSkillFrontmatter(gitTreeReader(repo, "HEAD"), repo);
    expect(checkSkillFrontmatter(checkoutFileReader(repo), repo)).toEqual(fromTree);
    expect(fromTree.filter(({ verdict }) => !passes(verdict)).map(({ path }) => path)).toEqual([
      ".claude/skills/crlf/SKILL.md",
      ".claude/skills/dup/SKILL.md",
      ".claude/skills/linked/SKILL.md",
      ".agents/skills/inner/SKILL.md",
      ".codex/skills/deep/nested/SKILL.md",
      ".claude/commands/grp/inner.md",
    ]);
  });

  it("この repo の skill は許す鍵だけなので全部通る", () => {
    const root = join(import.meta.dirname, "..");
    const checked = checkSkillFrontmatter(checkoutFileReader(root), root);
    expect(checked.filter(({ place }) => place === ".claude/skills").length).toBeGreaterThan(0);
    expect(checked.filter(({ verdict }) => !passes(verdict))).toEqual([]);
  });
});
