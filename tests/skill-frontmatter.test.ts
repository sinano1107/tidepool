import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  type CheckoutEntry,
  type CheckoutRead,
  checkoutFileReader,
  checkSkillFrontmatter,
  claudeWithheldSkills,
  gitTreeReader,
  passes,
} from "../src/skill-frontmatter.js";
import { git } from "./harness.js";
import { tempDir } from "./temp-dir.js";

/** ADR 0472 決定1: the board checks the frontmatter of the checkout's skills and commands against the keys it allows. The
 *  verdicts are stated here through an in-memory read port, and what Claude withholds from the checkout files; the spawn's
 *  deny tokens and record are stated at the server boundary. */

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

  it("frontmatter が無い file と、空の frontmatter は通る", () => {
    expect(verdictOf("# Just a body\n")).toEqual({ keys: [] });
    expect(verdictOf("---\n---\nThe body.\n")).toEqual({ keys: [] });
  });

  it.each([
    ["BOM", "\uFEFF---\nname: x\nhooks: {}\n---\nbody\n"],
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

  it("SKILL.md(大文字小文字を問わない)を持つ command の dir は dir の path を : でつないだ1つの command で、同じ dir の .md と下の dir は読まない。拡張子が大文字の file は command でない", () => {
    const bad = skill("model: opus\n");
    const read = checkout({
      ".claude/commands/sk/SKILL.md": bad,
      ".claude/commands/sk/other.md": bad,
      ".claude/commands/a/b/SKILL.md": bad,
      ".claude/commands/a/b/deep.md": bad,
      ".claude/commands/a/b/c/x.md": bad,
      ".claude/commands/grp/skill.md": bad,
      ".claude/commands/grp/inner.md": bad,
      ".claude/commands/UP.MD": bad,
      ".claude/commands/mx.Md": bad,
    });
    expect(checkSkillFrontmatter(read, ROOT).map(({ path, name }) => ({ path, name }))).toEqual([
      { path: ".claude/commands/a/b/SKILL.md", name: "a:b" },
      { path: ".claude/commands/grp/skill.md", name: "grp" },
      { path: ".claude/commands/sk/SKILL.md", name: "sk" },
    ]);
    // measured on 2.1.337: the place itself with a SKILL.md is the one command `commands`
    const root = checkout({ ".claude/commands/SKILL.md": bad, ".claude/commands/top.md": bad });
    expect(checkSkillFrontmatter(root, ROOT).map(({ path, name }) => ({ path, name }))).toEqual([{ path: ".claude/commands/SKILL.md", name: "commands" }]);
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
      ".claude/skills/crlf/SKILL.md": "\uFEFF---\r\nname: crlf\r\nhooks: {}\r\n---",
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

  it("先に読む blob が object store に無い tree は、空の file と読まずに blob の sha を名指して投げる", async () => {
    const repo = await tempDir("tidepool-skill-missing-blob-");
    writeFileSync(join(repo, "SKILL.md"), skill("name: gone\n"));
    git(repo, "init", "--quiet");
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "skill");
    const sha = git(repo, "rev-parse", "HEAD:SKILL.md");
    rmSync(join(repo, ".git/objects", sha.slice(0, 2), sha.slice(2)));

    expect(() => gitTreeReader(repo, "HEAD", [], () => true)).toThrow(`cannot read blob ${sha}`);
  });

  it("Claude には、違反した .claude/skills の entry と command に加え、鍵の検査が通ると判じなかった carried の entry と、CLI が link を辿って読む command を届けない", async () => {
    const parent = await tempDir("tidepool-withheld-");
    const root = join(parent, "ws");
    const outside = join(parent, "outside");
    const files: Record<string, string> = {
      ".claude/skills/clean/SKILL.md": skill("name: clean\n"),
      ".claude/skills/forked/SKILL.md": skill("context: fork\n"),
      ".agents/skills/codex-only/SKILL.md": skill("effort: high\n"),
      ".claude/commands/fine.md": skill("description: Fine.\n"),
      ".claude/commands/bad.md": skill("allowed-tools: Bash\n"),
      "shared/cmds/run.md": skill("description: Fine.\n"),
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    mkdirSync(join(outside, "dir"), { recursive: true });
    writeFileSync(join(outside, "lnk.md"), skill("description: Fine.\n"));
    writeFileSync(join(outside, "dir", "oy.md"), skill("description: Fine.\n"));
    const commands = join(root, ".claude/commands");
    symlinkSync(join(outside, "lnk.md"), join(commands, "lnk.md"));
    symlinkSync(join(outside, "dir"), join(commands, "lnd"));
    // leaves the checkout and comes back in: the lexical check does not follow it, the CLI does
    symlinkSync("../../../ws/shared/cmds", join(commands, "grp"));
    symlinkSync(".", join(commands, "loop"));
    const alias = join(parent, "alias");
    symlinkSync(root, alias);
    // inside by realpath, outside lexically (the spawn's `carried` reads realpath)
    symlinkSync(join(alias, ".claude/skills/clean"), join(root, ".claude/skills/aliased"));

    const withheld = claudeWithheldSkills(root, ["aliased", "clean", "forked"]);
    expect(withheld.map(({ name, path }) => ({ name, path }))).toEqual([
      { name: "forked", path: ".claude/skills/forked/SKILL.md" },
      { name: "bad", path: ".claude/commands/bad.md" },
      { name: "lnk", path: ".claude/commands/lnk.md" },
      { name: "aliased", path: ".claude/skills/aliased/SKILL.md" },
      { name: "grp:run", path: ".claude/commands/grp/run.md" },
      { name: "lnd:oy", path: ".claude/commands/lnd/oy.md" },
    ]);
    expect(withheld.slice(2).every((entry) => "unparseable" in entry)).toBe(true);
  });

  it("link で外を指す .claude/commands の command も Claude には届けない", async () => {
    const parent = await tempDir("tidepool-withheld-");
    const root = join(parent, "ws");
    mkdirSync(join(root, ".claude"), { recursive: true });
    mkdirSync(join(parent, "cmds"));
    writeFileSync(join(parent, "cmds", "run.md"), "body\n");
    symlinkSync(join(parent, "cmds"), join(root, ".claude/commands"));
    expect(claudeWithheldSkills(root, []).map(({ name }) => name)).toEqual(["run"]);
  });

  it("読めない file は checkout に無いのと同じに読む —— CLI の辿り方で開けた command だけが、鍵を判じられないものとして閉じる", async () => {
    const root = join(await tempDir("tidepool-unreadable-"), "ws");
    const unreadable = [".claude/skills/shut/SKILL.md", ".claude/commands/shut.md", ".claude/commands/grp"];
    for (const path of [...unreadable.slice(0, 2), ".claude/commands/grp/run.md"]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), skill("hooks: x\n"));
    }
    symlinkSync("gone.md", join(root, ".claude/commands/dangling.md"));
    for (const path of unreadable) chmodSync(join(root, path), 0);
    onTestFinished(() => chmodSync(join(root, ".claude/commands/grp"), 0o755));

    const read = checkoutFileReader(root);
    expect([...unreadable, ".claude/commands/gone.md"].map(read)).toEqual([undefined, undefined, undefined, undefined]);
    expect(claudeWithheldSkills(root, ["shut"])).toEqual([
      { name: "shut", path: ".claude/commands/shut.md", unparseable: "the command is behind a link the board does not follow inside the checkout" },
    ]);
  });

  it("この repo の skill は許す鍵だけなので全部通る", () => {
    const root = join(import.meta.dirname, "..");
    const checked = checkSkillFrontmatter(checkoutFileReader(root), root);
    expect(checked.filter(({ place }) => place === ".claude/skills").length).toBeGreaterThan(0);
    expect(checked.filter(({ verdict }) => !passes(verdict))).toEqual([]);
  });
});
