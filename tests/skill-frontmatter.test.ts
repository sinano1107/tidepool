import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { diffTreeEntries } from "../src/git.js";
import { describeRefusal } from "../src/refused-entries.js";
import {
  type CheckoutEntry,
  type CheckoutRead,
  checkoutFileReader,
  checkSkillFrontmatter,
  claudeWithheldSkills,
  gitTreeReader,
  passes,
} from "../src/skill-frontmatter.js";
import { ownSkillKeyViolations, permittedSkillKeyViolations } from "../src/skill-injection.js";
import { leaks } from "./board-term-check.js";
import { commitSkill, git, makeWorkspace } from "./harness.js";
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
      { place: ".claude/skills", path: ".claude/skills/x/SKILL.md", name: "x", resolved: ".claude/skills/x/SKILL.md", verdict: { keys: [] } },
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
      { place: ".claude/skills", path: ".claude/skills/absolute/SKILL.md", name: "absolute", resolved: ".agents/skills/inner/SKILL.md", verdict: { keys: ["allowed-tools"] } },
      { place: ".claude/skills", path: ".claude/skills/alias/SKILL.md", name: "alias", resolved: ".agents/skills/inner/SKILL.md", verdict: { keys: ["allowed-tools"] } },
      { place: ".claude/skills", path: ".claude/skills/plain/SKILL.md", name: "plain", verdict: { unparseable: "the file links outside the checkout" } },
      { place: ".claude/commands", path: ".claude/commands/run.md", name: "run", resolved: "shared/commands/run.md", verdict: { keys: ["shell"] } },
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

// ADR 0472 決定5: 完了の門が拒む違反 —— task 自身の commit が書いた skill と command だけ。書き手の読み(指示の線と同じ)は呼び手が渡す
describe("ownSkillKeyViolations", () => {
  const bad = skill("allowed-tools: Bash\n");

  /** `base` から今の HEAD までを判じ、違反した path を返す。`own` は task 自身が最後に書いたと読む path を選ぶ(既定はすべて)。 */
  function judged(repo: string, base: string, own: (path: string) => boolean = () => true) {
    const tip = git(repo, "rev-parse", "HEAD");
    return ownSkillKeyViolations(repo, { tip, delta: diffTreeEntries(repo, base, tip) }, (paths) => paths.filter(own)).map(({ path }) => path);
  }

  function commitLinks(repo: string, links: Record<string, string>) {
    for (const [path, target] of Object.entries(links)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      symlinkSync(target, join(repo, path));
    }
    git(repo, "add", "--", ...Object.keys(links));
    git(repo, "commit", "-m", "links");
  }

  it.each([
    ".claude/skills/a/SKILL.md",
    ".agents/skills/a/SKILL.md",
    ".codex/skills/a/SKILL.md",
    ".claude/commands/grp/a.md",
    ".tidepool/skills/a/SKILL.md",
  ])("task が書いた %s の違反を返す", async (path) => {
    const { path: repo } = await makeWorkspace("own-skill-keys");
    const base = git(repo, "rev-parse", "HEAD");
    commitSkill(repo, path, bad);

    expect(judged(repo, base)).toEqual([path]);
  });

  it("受け継いだ違反は、task がその file を書かない限り返さない。子の merge back や人間の commit が書いた違反も返さない", async () => {
    const { path: repo } = await makeWorkspace("own-skill-keys-inherited");
    commitSkill(repo, ".claude/skills/old/SKILL.md", bad);
    const base = git(repo, "rev-parse", "HEAD");
    commitSkill(repo, ".claude/skills/old/notes.md", "Notes.\n");
    commitSkill(repo, ".claude/skills/theirs/SKILL.md", bad);

    expect(judged(repo, base, (path) => !path.includes("theirs"))).toEqual([]);
  });

  it("置き場の外の link の先を書いた違反と、違反した skill を指す link を足した違反を返す", async () => {
    const { path: repo } = await makeWorkspace("own-skill-keys-links");
    commitSkill(repo, "vendor/a/SKILL.md", skill("name: a\n"));
    commitSkill(repo, "vendor/b/SKILL.md", bad);
    mkdirSync(join(repo, ".claude/skills"), { recursive: true });
    symlinkSync("../../vendor/a", join(repo, ".claude/skills/a"));
    git(repo, "add", ".claude/skills/a");
    git(repo, "commit", "-m", "link a");
    const base = git(repo, "rev-parse", "HEAD");
    commitSkill(repo, "vendor/a/SKILL.md", bad);
    symlinkSync("../../vendor/b", join(repo, ".claude/skills/b"));
    git(repo, "add", ".claude/skills/b");
    git(repo, "commit", "-m", "link b");

    expect(judged(repo, base)).toEqual([".claude/skills/a/SKILL.md", ".claude/skills/b/SKILL.md"]);
  });

  it("checkout の root の下を絶対 path で指す link の先を書いた違反も返す", async () => {
    const { path: repo } = await makeWorkspace("own-skill-keys-absolute");
    commitSkill(repo, "vendor/a/SKILL.md", skill("name: a\n"));
    commitLinks(repo, { ".claude/skills/a": join(repo, "vendor/a") });
    const base = git(repo, "rev-parse", "HEAD");
    commitSkill(repo, "vendor/a/SKILL.md", bad);

    expect(judged(repo, base)).toEqual([".claude/skills/a/SKILL.md"]);
  });

  // 段ごとに2つの link が次の dir を指す tree —— 道の数は段ごとに倍になる(39段で 2^39)
  it.each([
    [".agents/skills", "SKILL.md"],
    [".claude/commands", "x.md"],
  ])("%s の下の link が扇状に開く tree も判じ終わり、底の違反は task が書いたときだけ返す", async (place, file) => {
    const { path: repo } = await makeWorkspace("own-skill-keys-fan");
    const levels = 39;
    const fan = Array.from({ length: levels }, (_, i) => ["l", "r"].map((side) => [`fan/d${i}/${side}`, `../d${i + 1}`])).flat();
    commitSkill(repo, `fan/d${levels}/${file}`, bad);
    commitLinks(repo, { ...Object.fromEntries(fan), [`${place}/top`]: "../../fan/d0" });
    const base = git(repo, "rev-parse", "HEAD");
    commitSkill(repo, `${place}/fine/${file}`, skill("description: Fine.\n"));
    expect(judged(repo, base)).toEqual([]);

    commitSkill(repo, `fan/d${levels}/${file}`, skill("hooks: x\n"));
    expect(judged(repo, base)).toEqual([`${place}/top/${"l/".repeat(levels)}${file}`]);
  });

  it("受け継いだ link で先に着いた dir でも、task が足した link を通る違反は返す", async () => {
    const { path: repo } = await makeWorkspace("own-skill-keys-second-route");
    commitSkill(repo, "vendor/a/SKILL.md", bad);
    commitSkill(repo, "vendor/file.md", bad);
    commitSkill(repo, ".agents/skills/z/notes.md", "Notes.\n");
    commitLinks(repo, { ".agents/skills/a": "../../vendor/a", ".agents/skills/g": "z" });
    const base = git(repo, "rev-parse", "HEAD");
    commitLinks(repo, { ".agents/skills/b": "../../vendor/a", ".agents/skills/z/SKILL.md": "../../../vendor/file.md" });

    // z の違反は、同じ dir に先に着いた g の path で1度だけ言う
    expect(judged(repo, base)).toEqual([".agents/skills/b/SKILL.md", ".agents/skills/g/SKILL.md"]);
    expect(judged(repo, base, () => false)).toEqual([]);
  });

  it("拒否の文は path ごとに違反した鍵か読めない理由を名指し、許す鍵と直し方を言い、盤面の語を定義なしに使わない", () => {
    const text = describeRefusal({ axis: "skill_keys", violations: [
      { path: ".claude/skills/a/SKILL.md", keys: ["allowed-tools", "context"] },
      { path: ".claude/commands/b.md", unparseable: "the frontmatter has no closing ---" },
      { path: ".claude/commands/c.md", unparseable: "the file links outside the checkout" },
    ] });

    expect(text).toBe(
      "the task's own commits on the task branch tip write skills or commands whose frontmatter has keys the board does not allow or cannot be read" +
        " — keep only these frontmatter keys: name, description, when_to_use, argument-hint, arguments, version, user-invocable, disable-model-invocation, license, compatibility, metadata;" +
        " use no duplicate key and no YAML alias, anchor or merge key; replace a link that leads outside the checkout with a file inside it, and commit, then call complete_task again" +
        '\n- .claude/skills/a/SKILL.md: "allowed-tools", "context"\n- .claude/commands/b.md: the frontmatter has no closing ---\n- .claude/commands/c.md: the file links outside the checkout',
    );
    expect(leaks(new Map([["skill keys refusal", text]]))).toEqual([]);
  });
});

describe("permittedSkillKeyViolations", () => {
  const CLAUDE = ".claude/skills/forked/SKILL.md";
  const CODEX = ".agents/skills/dir/SKILL.md";
  const NESTED = ".codex/skills/group/inner/SKILL.md";

  /** 違反した skill(Claude の `forked`、Codex の `named` と入れ子の `inner`)と command、許す鍵だけの `clean` を持つ commit を判じる口。 */
  async function violatingHead() {
    const { path: repo } = await makeWorkspace("permitted-skill-keys");
    commitSkill(repo, CLAUDE, skill("context: fork\n"));
    commitSkill(repo, CODEX, skill("name: named\nhooks: {}\n"));
    commitSkill(repo, NESTED, "---\ndescription: never closed\n");
    commitSkill(repo, ".claude/commands/run.md", skill("allowed-tools: Bash\n"));
    commitSkill(repo, ".claude/skills/clean/SKILL.md", skill("name: clean\n"));
    const head = git(repo, "rev-parse", "HEAD");
    return (harness: "claude-code" | "codex", skills: string[], columns: { injectSkills?: string[]; unlockSkills?: string[] } = {}) =>
      permittedSkillKeyViolations(repo, head, harness, { skills, ...columns }).map(({ path }) => path);
  }

  it("skills が許す違反だけを、その Harness の置き場と呼び名で返す。command は返さない", async () => {
    const judged = await violatingHead();

    for (const scope of ["*", "@workspace"]) {
      expect(judged("claude-code", [scope])).toEqual([CLAUDE]);
      expect(judged("codex", [scope])).toEqual([CODEX, NESTED]);
    }
    expect(judged("claude-code", ["forked"])).toEqual([CLAUDE]);
    expect(judged("codex", ["named"])).toEqual([CODEX]);
    expect(judged("codex", ["inner"])).toEqual([NESTED]);
    for (const skills of [["clean", "run", "named"], ["@host"], []]) expect(judged("claude-code", skills)).toEqual([]);
    expect(judged("codex", ["dir", "forked"])).toEqual([]);
  });

  it("注入の列と解錠の列が名指す skill は、鍵が効かないので返さない(ADR 0472 決定3)", async () => {
    const judged = await violatingHead();

    expect(judged("claude-code", ["@workspace"], { unlockSkills: ["forked"] })).toEqual([]);
    expect(judged("codex", ["@workspace"], { injectSkills: ["named"] })).toEqual([NESTED]);
  });

  it("Codex の置き場の別の skill と名前が重なる違反は、spawn が許さない名前なので返さない(ADR 0337 決定2)", async () => {
    const { path: repo } = await makeWorkspace("permitted-skill-keys-duplicate");
    const FOO = ".agents/skills/foo/SKILL.md";
    const judged = () =>
      ["@workspace", "foo"].map((entry) => permittedSkillKeyViolations(repo, git(repo, "rev-parse", "HEAD"), "codex", { skills: [entry] }).map(({ path }) => path));
    commitSkill(repo, FOO, skill("name: foo\nhooks: {}\n"));
    // a skill whose `name` cannot be read has no name to share
    commitSkill(repo, ".codex/skills/foo/SKILL.md", skill("name: [foo]\n"));
    expect(judged()).toEqual([[FOO], [FOO]]);

    commitSkill(repo, ".codex/skills/other/SKILL.md", skill("name: foo\n"));
    expect(judged()).toEqual([[], []]);
    commitSkill(repo, ".codex/skills/other/SKILL.md", skill("name: foo\ncontext: fork\n"));
    expect(judged()).toEqual([[], []]);
  });

  it("Codex の2つの置き場から link で届く1つの file は名前の重なりではなく、違反を返す", async () => {
    const { path: repo } = await makeWorkspace("permitted-skill-keys-linked");
    commitSkill(repo, ".agents/skills/x/SKILL.md", skill("name: x\nhooks: {}\n"));
    mkdirSync(join(repo, ".codex/skills"), { recursive: true });
    symlinkSync("../../.agents/skills/x", join(repo, ".codex/skills/x"));
    git(repo, "add", "-f", "--", ".codex/skills/x");
    git(repo, "commit", "-m", "link the skill");

    const violations = permittedSkillKeyViolations(repo, git(repo, "rev-parse", "HEAD"), "codex", { skills: ["@workspace"] });
    expect(violations.map(({ path }) => path)).toEqual([".agents/skills/x/SKILL.md", ".codex/skills/x/SKILL.md"]);
  });
});
