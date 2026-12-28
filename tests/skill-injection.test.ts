import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { splitFrontmatter } from "../src/registry.js";
import { resolveSkillAllowlist } from "../src/skill-allowlist.js";
import { assertCheckoutInjectionSkills, checkoutSkillInjection, skillNameOverlapsAt } from "../src/skill-injection.js";
import { commitSkill, git, makeWorkspace } from "./harness.js";
import { tempDir } from "./temp-dir.js";

it("SKILL.md が閉じの --- で終わっても、注入する本文に frontmatter を入れない(CLI と同じ正規化)", async () => {
  const checkout = await tempDir("tidepool-injection-");
  mkdirSync(join(checkout, ".claude/skills/guide"), { recursive: true });
  writeFileSync(join(checkout, ".claude/skills/guide/SKILL.md"), "﻿---\r\nname: guide\r\n---");
  expect(checkoutSkillInjection(checkout, "claude-code", { injectSkills: ["guide"], systemPrompt: "" }).injected).toEqual([
    { name: "guide", path: ".claude/skills/guide/SKILL.md", body: "" },
  ]);
});

const writeSkill = (checkout: string, path: string, text: string) => {
  mkdirSync(join(checkout, path, ".."), { recursive: true });
  writeFileSync(join(checkout, path), text);
};

it("解錠の列の skill は、元の呼べる・呼べないに依らず、許す frontmatter と隣の file を repo plugin に写す(ADR 0497 決定1・2・8)", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  const plugin = await tempDir("tidepool-unlock-plugin-");
  writeSkill(checkout, ".claude/skills/guide/SKILL.md", "---\nname: !!int 17\ndescription: Follow the chart.\nargument-hint: '[port]'\narguments: [port]\nmetadata: { author: harbor }\ndisable-model-invocation: true\nallowed-tools: Write\ncontext: fork\n---\nFollow the chart in references/chart.md.\n");
  writeSkill(checkout, ".claude/skills/chart/SKILL.md", "---\ndescription: Read the chart.\n---\nRead the chart.\n");
  writeSkill(checkout, ".claude/skills/tide/SKILL.md", "---\ndescription: Check the tide.\nmodel: opus\n---\nCheck the tide.\n");
  writeSkill(checkout, ".claude/skills/guide/references/chart.md", "the chart\n");
  writeSkill(checkout, ".claude/skills/guide/references/deep/SKILL.md", "---\nallowed-tools: Write\n---\nnested\n");
  symlinkSync("/etc/hosts", join(checkout, ".claude/skills/guide/hosts"));

  const result = checkoutSkillInjection(checkout, "claude-code", { unlockSkills: ["guide", "chart", "tide"], systemPrompt: "" }, () => plugin);

  expect(result).toMatchObject({
    skillCallNames: new Map([["guide", "repo:guide"], ["chart", "repo:chart"], ["tide", "repo:tide"]]),
    unlockDroppedKeys: [{ name: "guide", keys: ["allowed-tools", "context"] }, { name: "tide", keys: ["model"] }],
    unlockMissing: [],
    copyDir: plugin,
  });
  const guide = splitFrontmatter(readFileSync(join(plugin, "skills/guide/SKILL.md"), "utf8"))!;
  expect(parse(guide.frontmatter)).toEqual({ name: "guide", description: "Follow the chart.", "argument-hint": "[port]", arguments: ["port"], metadata: { author: "harbor" } });
  expect(guide.body).toBe("Follow the chart in references/chart.md.\n");
  const chart = splitFrontmatter(readFileSync(join(plugin, "skills/chart/SKILL.md"), "utf8"))!;
  expect(parse(chart.frontmatter)).toEqual({ name: "chart", description: "Read the chart." });
  const tide = splitFrontmatter(readFileSync(join(plugin, "skills/tide/SKILL.md"), "utf8"))!;
  expect(parse(tide.frontmatter)).toEqual({ name: "tide", description: "Check the tide." });
  expect(readdirSync(join(plugin, "skills/guide"), { recursive: true }).sort()).toEqual(["SKILL.md", "references", "references/chart.md", "references/deep"]);
  expect(JSON.parse(readFileSync(join(plugin, ".claude-plugin/plugin.json"), "utf8"))).toEqual({ name: "repo" });
});

it("Claude の写しは YAML の非文字列の鍵を落とし、文字列の description を保つ(ADR 0472 決定1 / ADR 0497 決定2)", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  const plugin = await tempDir("tidepool-unlock-plugin-");
  writeSkill(checkout, ".claude/skills/guide/SKILL.md", "---\ndescription: Guide.\nnull: outside\n!!binary ZGVzY3JpcHRpb24=: outside\n---\nRead the guide.\n");

  const result = checkoutSkillInjection(checkout, "claude-code", { unlockSkills: ["guide"], systemPrompt: "" }, () => plugin);

  const copy = splitFrontmatter(readFileSync(join(plugin, "skills/guide/SKILL.md"), "utf8"))!;
  expect(parse(copy.frontmatter)).toEqual({ name: "guide", description: "Guide." });
  expect(result.unlockDroppedKeys).toEqual([{ name: "guide", keys: ["null", "description"] }]);
});

it("Claude の写しは許す metadata のキーの型と整数値を保つ(ADR 0497 決定2)", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  const plugin = await tempDir("tidepool-unlock-plugin-");
  writeSkill(checkout, ".claude/skills/guide/SKILL.md", "---\ndescription: Guide.\nmetadata:\n  1: number key\n  '1': string key\n  count: 9007199254740993\n---\nRead the guide.\n");

  checkoutSkillInjection(checkout, "claude-code", { unlockSkills: ["guide"], systemPrompt: "" }, () => plugin);

  const copy = splitFrontmatter(readFileSync(join(plugin, "skills/guide/SKILL.md"), "utf8"))!;
  expect(parse(copy.frontmatter, { mapAsMap: true, intAsBigInt: true }).get("metadata")).toEqual(new Map<unknown, unknown>([
    [1n, "number key"], ["1", "string key"], ["count", 9007199254740993n],
  ]));
});

it("Claude の解錠の列で同じ名前を繰り返しても、落とした鍵は名前ごとに一度だけ記録する(ADR 0497 決定2)", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  const plugin = await tempDir("tidepool-unlock-plugin-");
  writeSkill(checkout, ".claude/skills/guide/SKILL.md", "---\ndescription: Guide.\nmodel: opus\n---\nRead the guide.\n");

  const result = checkoutSkillInjection(checkout, "claude-code", { unlockSkills: ["guide", "guide"], systemPrompt: "" }, () => plugin);

  expect(result.unlockDroppedKeys).toEqual([{ name: "guide", keys: ["model"] }]);
});

it.each([
  ["本文が2つ目の frontmatter で始まる", "---\ndescription: Guide.\n---\n \n---\nallowed-tools: Write\n---\nbody\n", "the body starts with ---"],
  ["frontmatter の閉じが無い", "---\ndescription: Guide.\n", "the frontmatter is missing its closing ---"],
  ["YAML が壊れている", "---\ndescription: [Guide.\n---\nbody\n", "invalid frontmatter"],
  ["鍵が重複する", "---\ndescription: First.\ndescription: Second.\n---\nbody\n", "invalid frontmatter"],
  ["別の鍵から alias を参照する", "---\nallowed-tools: &value Write\ndescription: *value\n---\nbody\n", "invalid frontmatter: the frontmatter uses a YAML alias, anchor or merge key"],
  ["description が無い", "---\nname: guide\n---\nbody\n", "the frontmatter requires a non-empty string description"],
  ["description が空白", "---\ndescription: ' '\n---\nbody\n", "the frontmatter requires a non-empty string description"],
  ["description が配列", "---\ndescription: [Guide.]\n---\nbody\n", "the frontmatter requires a non-empty string description"],
  ["frontmatter が空で本文に別の frontmatter がある", "---\n---\ndescription: Guide.\n---\nbody\n", "the frontmatter requires a non-empty string description"],
  ["frontmatter が無い", "body\n", "the frontmatter requires a non-empty string description"],
])("解錠の列の skill は元があるが%sとき、写しを置かず spawn を止める(ADR 0497 決定2)", async (_case, text, reason) => {
  const checkout = await tempDir("tidepool-unlock-");
  writeSkill(checkout, ".claude/skills/guide/SKILL.md", text);
  const made: string[] = [];

  expect(() => checkoutSkillInjection(checkout, "claude-code", { unlockSkills: ["guide"], systemPrompt: "" }, () => {
    made.push("dir");
    return "/never";
  })).toThrow(`Cannot copy skill "guide" from .claude/skills/guide/SKILL.md: ${reason}`);
  expect(made).toEqual([]);
});

it.each([
  ["claude-code", ".agents/skills/guide/SKILL.md"],
  ["codex", ".claude/skills/guide/SKILL.md"],
] as const)("%s の注入の列は、もう一方の Harness の置き場(%s)にしか無い名前を探しに行かず、組を止める(ADR 0497 決定3)", async (harness, path) => {
  const checkout = await tempDir("tidepool-injection-");
  writeSkill(checkout, path, "---\nname: guide\n---\nbody\n");

  expect(checkoutSkillInjection(checkout, harness, { injectSkills: ["guide"], systemPrompt: "" })).toMatchObject({ injected: [], missing: { inject: ["guide"], unlock: [] } });
  expect(() => assertCheckoutInjectionSkills(checkout, harness, { injectSkills: ["guide"] })).toThrow('Required checkout skills are missing: "guide".');
});

it("the skill a workspace's pr_body names is delivered as the PR body form, and one the checkout does not have holds the pair by that name (ADR 0453 決定5)", async () => {
  const checkout = await tempDir("tidepool-pr-body-");
  writeSkill(checkout, ".claude/skills/pr/SKILL.md", "---\nname: pr\n---\nSummary, then evidence.\n");

  expect(checkoutSkillInjection(checkout, "claude-code", { prBody: { skill: "pr" }, systemPrompt: "" })).toMatchObject({
    injected: [], missing: undefined, prBodyForm: { name: "pr", path: ".claude/skills/pr/SKILL.md", body: "Summary, then evidence.\n" },
  });
  expect(checkoutSkillInjection(checkout, "codex", { prBody: { skill: "pr" }, systemPrompt: "" })).toMatchObject({ missing: { inject: [], unlock: [], prBody: "pr" }, prBodyForm: undefined });
  expect(() => assertCheckoutInjectionSkills(checkout, "codex", { prBody: { skill: "pr" } })).toThrow('The skill the workspace\'s pr_body names is missing from the checkout: "pr".');
  expect(checkoutSkillInjection(checkout, "codex", { prBody: { text: "Say what changed." }, systemPrompt: "" })).toMatchObject({ missing: undefined, prBodyForm: { body: "Say what changed." } });
});

it("Claude の解錠の列は、Codex の置き場にしか無い名前を写さず、届けなかった名前に載せて走らせる(ADR 0497 決定3・4 の (b))", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  writeSkill(checkout, ".agents/skills/guide/SKILL.md", "---\nname: guide\n---\nbody\n");
  const made: string[] = [];

  const result = checkoutSkillInjection(checkout, "claude-code", { unlockSkills: ["guide"], systemPrompt: "" }, () => {
    made.push("dir");
    return "/never";
  });

  expect(result).toMatchObject({ skillCallNames: new Map(), unlockMissing: ["guide"], missing: undefined });
  expect(made).toEqual([]);
  expect(() => assertCheckoutInjectionSkills(checkout, "claude-code", { unlockSkills: ["guide"] })).not.toThrow();
});

it.each([
  ["claude-code", "", () => {}],
  ["codex", "", () => {}],
  ["codex", "(Codex の置き場の名前が曖昧)", (c: string) => {
    // Codex の置き場で同じ YAML name の別の file は曖昧で、どの置き場にも在るとは数えない(fail-closed)
    writeSkill(c, ".agents/skills/guide/SKILL.md", "---\nname: guide\n---\none\n");
    writeSkill(c, ".codex/skills/other/SKILL.md", "---\nname: guide\n---\ntwo\n");
  }],
] as const)("%s の解錠の列で、どの置き場にも無い名前は組を止める%s(ADR 0497 決定4 の (c))", async (harness, _case, arrange) => {
  const checkout = await tempDir("tidepool-unlock-");
  arrange(checkout);

  expect(checkoutSkillInjection(checkout, harness, { unlockSkills: ["guide"], systemPrompt: "" }, () => "/never")).toMatchObject({ missing: { inject: [], unlock: ["guide"] }, copyDir: undefined });
  expect(() => assertCheckoutInjectionSkills(checkout, harness, { unlockSkills: ["guide"] })).toThrow('Skills on the agent\'s unlock list are in no skill place of the checkout, or are ambiguous there (two different skills share the name): "guide".');
});

it("Codex の解錠の列の skill は、元の呼べる・呼べないに依らず、HOME の .agents/skills に同じ名前で写し、openai.yaml は暗黙の呼び出しの鍵だけを外す(ADR 0497 決定1・2 / ADR 0510 決定2)", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  const home = await tempDir("tidepool-unlock-home-");
  writeSkill(checkout, ".agents/skills/different-directory/SKILL.md", "---\nname: guide\ndescription: Follow the chart.\nmetadata: { short-description: chart }\nallowed-tools: Write\n---\nFollow references/chart.md.\n");
  writeSkill(checkout, ".agents/skills/different-directory/agents/openai.yaml", "interface:\n  display_name: Guide\npolicy:\n  allow_implicit_invocation: false\n");
  writeSkill(checkout, ".agents/skills/different-directory/references/chart.md", "the chart\n");
  writeSkill(checkout, ".agents/skills/different-directory/references/deep/SKILL.md", "---\nname: deep\ndescription: Nested.\n---\nnested\n");
  writeSkill(checkout, ".agents/skills/tide/SKILL.md", "---\nname: tide\ndescription: Check the tide.\n---\nCheck the tide.\n");

  const result = checkoutSkillInjection(checkout, "codex", { unlockSkills: ["guide", "tide"], systemPrompt: "" }, () => home);

  expect(result).toMatchObject({
    skillCallNames: new Map([["guide", "guide"], ["tide", "tide"]]),
    unlockDroppedKeys: [{ name: "guide", keys: ["allowed-tools"] }],
    unlockMissing: [],
  });
  const guide = splitFrontmatter(readFileSync(join(home, ".agents/skills/guide/SKILL.md"), "utf8"))!;
  expect(parse(guide.frontmatter)).toEqual({ name: "guide", description: "Follow the chart.", metadata: { "short-description": "chart" } });
  expect(guide.body).toBe("Follow references/chart.md.\n");
  expect(parse(readFileSync(join(home, ".agents/skills/guide/agents/openai.yaml"), "utf8"))).toEqual({ interface: { display_name: "Guide" }, policy: {} });
  // Codex は root を再帰的に読む —— 入れ子の SKILL.md は別の skill になるので写さない
  expect(readdirSync(join(home, ".agents/skills/guide"), { recursive: true }).sort()).toEqual(["SKILL.md", "agents", "agents/openai.yaml", "references", "references/chart.md", "references/deep"]);
  expect(readdirSync(join(home, ".agents/skills")).sort()).toEqual(["guide", "tide"]);
});

it.each([
  ["link", (path: string) => symlinkSync("/etc/hosts", path)],
  ["FIFO", (path: string) => execFileSync("mkfifo", [path])],
])("Codex の写しは、元の openai.yaml が regular file でない(%s)なら写さない —— 写しの暗黙の呼び出しは開いたまま", async (_case, arrange) => {
  const checkout = await tempDir("tidepool-unlock-");
  const home = await tempDir("tidepool-unlock-home-");
  writeSkill(checkout, ".agents/skills/guide/SKILL.md", "---\nname: guide\ndescription: Guide.\n---\nbody\n");
  mkdirSync(join(checkout, ".agents/skills/guide/agents"), { recursive: true });
  arrange(join(checkout, ".agents/skills/guide/agents/openai.yaml"));

  expect(checkoutSkillInjection(checkout, "codex", { unlockSkills: ["guide"], systemPrompt: "" }, () => home)).toMatchObject({ skillCallNames: new Map([["guide", "guide"]]) });
  expect(readdirSync(join(home, ".agents/skills/guide"), { recursive: true }).sort()).toEqual(["SKILL.md", "agents"]);
});

it("Codex の写しは、元の agents/ が link なら openai.yaml を link の先から読まず、写さない(ADR 0448 決定7)", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  const home = await tempDir("tidepool-unlock-home-");
  const elsewhere = await tempDir("tidepool-unlock-elsewhere-");
  writeSkill(checkout, ".agents/skills/guide/SKILL.md", "---\nname: guide\ndescription: Guide.\n---\nbody\n");
  writeSkill(elsewhere, "openai.yaml", "policy:\n  allow_implicit_invocation: false\n");
  symlinkSync(elsewhere, join(checkout, ".agents/skills/guide/agents"));

  expect(checkoutSkillInjection(checkout, "codex", { unlockSkills: ["guide"], systemPrompt: "" }, () => home)).toMatchObject({ skillCallNames: new Map([["guide", "guide"]]) });
  expect(readdirSync(join(home, ".agents/skills/guide"), { recursive: true })).toEqual(["SKILL.md"]);
});

it("Codex の写しは、alias で暗黙の呼び出しの鍵を運ぶ openai.yaml を、鍵を外しきれないので写さず spawn を止める", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  writeSkill(checkout, ".agents/skills/guide/SKILL.md", "---\nname: guide\ndescription: Guide.\n---\nbody\n");
  writeSkill(checkout, ".agents/skills/guide/agents/openai.yaml", "defaults: &d\n  allow_implicit_invocation: false\npolicy: *d\n");

  expect(() => checkoutSkillInjection(checkout, "codex", { unlockSkills: ["guide"], systemPrompt: "" }, () => "/never")).toThrow(
    'Cannot copy skill "guide" from .agents/skills/guide/SKILL.md: agents/openai.yaml still closes implicit invocation after the board removed the key',
  );
});

it("Codex の写しは、元の openai.yaml が読めない YAML なら写しを置かず spawn を止める", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  writeSkill(checkout, ".agents/skills/guide/SKILL.md", "---\nname: guide\ndescription: Guide.\n---\nbody\n");
  writeSkill(checkout, ".agents/skills/guide/agents/openai.yaml", "policy: [\n");

  expect(() => checkoutSkillInjection(checkout, "codex", { unlockSkills: ["guide"], systemPrompt: "" }, () => "/never")).toThrow(
    'Cannot copy skill "guide" from .agents/skills/guide/SKILL.md: invalid agents/openai.yaml',
  );
});

it("Codex が読まない .claude/skills にしか無い skill は、届けなかった名前に載る(issue #4060)", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  writeSkill(checkout, ".claude/skills/guide/SKILL.md", "---\nname: guide\n---\nbody\n");

  expect(checkoutSkillInjection(checkout, "codex", { unlockSkills: ["guide"], systemPrompt: "" })).toMatchObject({ unlockMissing: ["guide"] });
});

// ADR 0497 決定1・3・4 / ADR 0493 決定6: `.tidepool/skills/` はどちらの Harness でも写しと注入の元
it("Claude の解錠の列は .tidepool/skills/ の skill を repo plugin に写し、checkout が運ぶ名前には数えない", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  const plugin = await tempDir("tidepool-unlock-plugin-");
  writeSkill(checkout, ".tidepool/skills/filing/SKILL.md", "---\ndescription: File an issue.\ndisable-model-invocation: true\n---\nFile it.\n");

  const result = checkoutSkillInjection(checkout, "claude-code", { unlockSkills: ["filing"], systemPrompt: "" }, () => plugin);

  expect(result).toMatchObject({ missing: undefined, skillCallNames: new Map([["filing", "repo:filing"]]), unlockMissing: [], carried: new Set() });
  const copy = splitFrontmatter(readFileSync(join(plugin, "skills/filing/SKILL.md"), "utf8"))!;
  expect(parse(copy.frontmatter)).toEqual({ name: "filing", description: "File an issue." });
  expect(copy.body).toBe("File it.\n");
});

it("Codex の解錠の列は .tidepool/skills/ の skill を HOME の .agents/skills に写し、checkout が運ぶ名前には数えない", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  const home = await tempDir("tidepool-unlock-home-");
  writeSkill(checkout, ".tidepool/skills/filing/SKILL.md", "---\ndescription: File an issue.\ndisable-model-invocation: true\n---\nFile it.\n");

  expect(checkoutSkillInjection(checkout, "codex", { unlockSkills: ["filing"], systemPrompt: "" }, () => home)).toMatchObject({
    missing: undefined, skillCallNames: new Map([["filing", "filing"]]), unlockMissing: [], carried: new Set(),
  });
  const copy = splitFrontmatter(readFileSync(join(home, ".agents/skills/filing/SKILL.md"), "utf8"))!;
  expect(parse(copy.frontmatter)).toEqual({ name: "filing", description: "File an issue." });
  expect(copy.body).toBe("File it.\n");
});

it.each(["claude-code", "codex"] as const)("%s の注入の列は .tidepool/skills/ の本文を注入する", async (harness) => {
  const checkout = await tempDir("tidepool-injection-");
  writeSkill(checkout, ".tidepool/skills/filing/SKILL.md", "---\ndescription: File an issue.\n---\nFile it.\n");

  expect(checkoutSkillInjection(checkout, harness, { injectSkills: ["filing"], systemPrompt: "" })).toMatchObject({
    missing: undefined,
    injected: [{ name: "filing", path: ".tidepool/skills/filing/SKILL.md", body: "File it.\n" }],
    carried: new Set(),
  });
});

it(".tidepool/skills/ の entry が指示の file の集合の外を指す link なら、その名前は無いと数える(ADR 0448 決定2 / ADR 0493 決定7)", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  writeSkill(checkout, "docs/filing/SKILL.md", "---\ndescription: File an issue.\n---\nFile it.\n");
  mkdirSync(join(checkout, ".tidepool/skills"), { recursive: true });
  symlinkSync("../../docs/filing", join(checkout, ".tidepool/skills/filing"));

  expect(checkoutSkillInjection(checkout, "claude-code", { unlockSkills: ["filing"], systemPrompt: "" }, () => "/never")).toMatchObject({ missing: { inject: [], unlock: ["filing"] } });
});

// ADR 0497 決定5: `.tidepool/skills/` の名前と checkout の skill の名前(どちらの Harness の置き場でも)の重なりを、名前の場所の commit の tree で読む
it.each([
  [".claude/skills の dir 名", ".claude/skills/filing/SKILL.md", "---\ndescription: Other.\n---\nbody\n", ".claude/skills/filing"],
  [".agents/skills の frontmatter の name", ".agents/skills/issue-filer/SKILL.md", "---\nname: '  filing '\n---\nbody\n", ".agents/skills/issue-filer"],
  // Codex は frontmatter の name で呼ぶが、dir 名も数える(fail-closed)
  [".codex/skills の dir 名(frontmatter の name は別)", ".codex/skills/filing/SKILL.md", "---\nname: filer\n---\nbody\n", ".codex/skills/filing"],
])(".tidepool/skills/ の名前は %s と重なる", async (_case, path, text, place) => {
  const ws = await makeWorkspace("overlap");
  commitSkill(ws.path, ".tidepool/skills/filing/SKILL.md");
  commitSkill(ws.path, ".tidepool/skills/notes/SKILL.md");
  commitSkill(ws.path, path, text);
  commitSkill(ws.path, ".claude/skills/guide/SKILL.md");

  expect(skillNameOverlapsAt(ws.path, "HEAD")).toEqual([{ name: "filing", paths: [".tidepool/skills/filing", place] }]);
});

// #4710: Codex の置き場は Codex の読み方で —— 入れ子の SKILL.md も、link の先の SKILL.md も、名前は frontmatter から
it.each([
  ["入れ子の SKILL.md", (repo: string) => commitSkill(repo, ".agents/skills/pack/deep/inner/SKILL.md", "---\nname: filing\n---\nbody\n"), ".agents/skills/pack"],
  ["checkout の中を指す link の先の SKILL.md", (repo: string) => {
    commitSkill(repo, "vendor/issue-filer/SKILL.md", "---\nname: filing\n---\nbody\n");
    mkdirSync(join(repo, ".codex/skills"), { recursive: true });
    symlinkSync("../../vendor", join(repo, ".codex/skills/vendored"));
    git(repo, "add", "-f", "--", ".codex/skills/vendored");
    git(repo, "commit", "-m", "link");
  }, ".codex/skills/vendored"],
  ["別の link を途中に通る link の先の SKILL.md", (repo: string) => {
    commitSkill(repo, "third_party/pack/SKILL.md", "---\nname: filing\n---\nbody\n");
    mkdirSync(join(repo, ".agents/skills"), { recursive: true });
    symlinkSync("third_party", join(repo, "vendor"));
    symlinkSync("../../vendor/pack", join(repo, ".agents/skills/pack"));
    git(repo, "add", "-f", "--", "vendor", ".agents/skills/pack");
    git(repo, "commit", "-m", "links");
  }, ".agents/skills/pack"],
  ["末尾に / の付いた link の先の SKILL.md", (repo: string) => {
    commitSkill(repo, "vendor/issue-filer/SKILL.md", "---\nname: filing\n---\nbody\n");
    mkdirSync(join(repo, ".codex/skills"), { recursive: true });
    symlinkSync("../../vendor/", join(repo, ".codex/skills/vendored"));
    git(repo, "add", "-f", "--", ".codex/skills/vendored");
    git(repo, "commit", "-m", "link");
  }, ".codex/skills/vendored"],
  ["repository の root を指す link の下の SKILL.md", (repo: string) => {
    commitSkill(repo, "docs/issue-filer/SKILL.md", "---\nname: filing\n---\nbody\n");
    mkdirSync(join(repo, ".agents/skills"), { recursive: true });
    symlinkSync("../..", join(repo, ".agents/skills/everything"));
    git(repo, "add", "-f", "--", ".agents/skills/everything");
    git(repo, "commit", "-m", "link");
  }, ".agents/skills/everything"],
  ["置き場そのものが link(.agents/skills)の先の SKILL.md", (repo: string) => {
    commitSkill(repo, "vendor/skills/issue-filer/SKILL.md", "---\nname: filing\n---\nbody\n");
    mkdirSync(join(repo, ".agents"), { recursive: true });
    symlinkSync("../vendor/skills", join(repo, ".agents/skills"));
    git(repo, "add", "-f", "--", ".agents/skills");
    git(repo, "commit", "-m", "link");
  }, ".agents/skills/issue-filer"],
  ["置き場の親が link(.agents)の先の SKILL.md", (repo: string) => {
    commitSkill(repo, "config/agents/skills/issue-filer/SKILL.md", "---\nname: filing\n---\nbody\n");
    symlinkSync("config/agents", join(repo, ".agents"));
    git(repo, "add", "-f", "--", ".agents");
    git(repo, "commit", "-m", "link");
  }, ".agents/skills/issue-filer"],
])(".tidepool/skills/ の名前は Codex の置き場の%sの frontmatter の name と重なる", async (_case, arrange, place) => {
  const ws = await makeWorkspace("overlap-codex");
  commitSkill(ws.path, ".tidepool/skills/filing/SKILL.md");
  arrange(ws.path);

  expect(skillNameOverlapsAt(ws.path, "HEAD")).toEqual([{ name: "filing", paths: [".tidepool/skills/filing", place] }]);
});

it("Codex の置き場の link の輪は読みを止めず、.claude/skills の入れ子の SKILL.md は数えない(Claude は entry 名で呼ぶ)", async () => {
  const ws = await makeWorkspace("overlap-loop");
  commitSkill(ws.path, ".tidepool/skills/filing/SKILL.md");
  commitSkill(ws.path, ".claude/skills/pack/inner/SKILL.md", "---\nname: filing\n---\nbody\n");
  commitSkill(ws.path, ".agents/skills/guide/SKILL.md", "---\nname: guide\n---\nbody\n");
  symlinkSync("..", join(ws.path, ".agents/skills/guide/loop"));
  git(ws.path, "add", "-f", "--", ".agents/skills/guide/loop");
  git(ws.path, "commit", "-m", "loop");

  expect(skillNameOverlapsAt(ws.path, "HEAD")).toEqual([]);
});

it(".tidepool/skills/ の直下の file(README など)は skill でなく、置き場の同じ名前の file と重ならない", async () => {
  const ws = await makeWorkspace("overlap-file");
  commitSkill(ws.path, ".tidepool/skills/README.md", "the board's skills\n");
  commitSkill(ws.path, ".claude/skills/README.md", "the checkout's skills\n");

  expect(skillNameOverlapsAt(ws.path, "HEAD")).toEqual([]);
});

// ADR 0497 決定1 / ADR 0493 決定6: 写しは解錠の列が名指したときだけ —— `skills` のスコープ語と glob は写しを作らず、呼び名も開かない
it.each([["*"], ["@workspace"], ["repo:*"]])("`skills` が %s でも、解錠の列が名指さない .tidepool/skills/ の skill には写しも repo: の呼び名も無い", async (entry) => {
  const checkout = await tempDir("tidepool-unlock-");
  writeSkill(checkout, ".tidepool/skills/filing/SKILL.md", "---\ndescription: File an issue.\n---\nFile it.\n");

  const injection = checkoutSkillInjection(checkout, "claude-code", { unlockSkills: [], systemPrompt: "" }, () => "/never");

  expect(injection).toMatchObject({ skillCallNames: new Map(), copyDir: undefined, carried: new Set() });
  const resolved = resolveSkillAllowlist([entry], ["repo:filing"], { carried: [...injection.carried], entries: [] }, [], [...injection.skillCallNames.values()]);
  expect(resolved).toMatchObject({ permitted: [], deny: ["repo:filing"] });
});
