import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { assertCheckoutInjectionSkills, checkoutSkillInjection } from "../src/skill-injection.js";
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

it("解錠の列の skill は frontmatter を全部外した写しを隣の file ごと plugin に置き、link と入れ子の SKILL.md は写さず、plugin 名つきの呼び名を返す(ADR 0448 決定7 / ADR 0472)", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  const plugin = await tempDir("tidepool-unlock-plugin-");
  writeSkill(checkout, ".claude/skills/guide/SKILL.md", "---\nname: guide\ndisable-model-invocation: true\nallowed-tools: Write\n---\nFollow the chart in references/chart.md.\n");
  writeSkill(checkout, ".claude/skills/guide/references/chart.md", "the chart\n");
  writeSkill(checkout, ".claude/skills/guide/references/deep/SKILL.md", "---\nallowed-tools: Write\n---\nnested\n");
  symlinkSync("/etc/hosts", join(checkout, ".claude/skills/guide/hosts"));

  const result = checkoutSkillInjection(checkout, "claude-code", { unlockSkills: ["guide"], systemPrompt: "" }, () => plugin);

  expect(result).toMatchObject({ skillCallNames: new Map([["guide", "tidepool-unlocked:guide"]]), unlockMissing: [], pluginDir: plugin });
  expect(readFileSync(join(plugin, "skills/guide/SKILL.md"), "utf8")).toBe("Follow the chart in references/chart.md.\n");
  expect(readdirSync(join(plugin, "skills/guide"), { recursive: true }).sort()).toEqual(["SKILL.md", "references", "references/chart.md", "references/deep"]);
  expect(JSON.parse(readFileSync(join(plugin, ".claude-plugin/plugin.json"), "utf8"))).toEqual({ name: "tidepool-unlocked" });
});

it.each([
  ["外した後の本文も --- で始まる", "---\nname: guide\n---\n---\nallowed-tools: Write\n---\nbody\n"],
  ["frontmatter の閉じが無い", "---\nname: guide\nallowed-tools: Write\n"],
])("解錠の列の skill は%sとき置き場を作らず、届けなかった名前に載る(ADR 0448 決定7)", async (_case, text) => {
  const checkout = await tempDir("tidepool-unlock-");
  if (text) writeSkill(checkout, ".claude/skills/guide/SKILL.md", text);
  const made: string[] = [];

  const result = checkoutSkillInjection(checkout, "claude-code", { unlockSkills: ["guide"], systemPrompt: "" }, () => {
    made.push("dir");
    return "/never";
  });

  expect(result).toMatchObject({ skillCallNames: new Map(), unlockMissing: ["guide"], pluginDir: undefined });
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

  expect(checkoutSkillInjection(checkout, harness, { unlockSkills: ["guide"], systemPrompt: "" }, () => "/never")).toMatchObject({ missing: { inject: [], unlock: ["guide"] }, pluginDir: undefined });
  expect(() => assertCheckoutInjectionSkills(checkout, harness, { unlockSkills: ["guide"] })).toThrow('Skills on the agent\'s unlock list are in no skill place of the checkout, or are ambiguous there (two different skills share the name): "guide".');
});

it.each<[string, (checkout: string) => void, string[]]>([
  ["openai.yaml が無い", () => {}, []],
  ["暗黙の呼び出しを閉じない", (c) => writeSkill(c, ".agents/skills/guide/agents/openai.yaml", "policy:\n  allow_implicit_invocation: true\n"), []],
  ["暗黙の呼び出しを閉じる", (c) => writeSkill(c, ".agents/skills/guide/agents/openai.yaml", "policy:\n  allow_implicit_invocation: false\n"), ["guide"]],
  ["openai.yaml が link", (c) => {
    mkdirSync(join(c, ".agents/skills/guide/agents"), { recursive: true });
    symlinkSync("/etc/hosts", join(c, ".agents/skills/guide/agents/openai.yaml"));
  }, ["guide"]],
  ["openai.yaml が FIFO", (c) => {
    mkdirSync(join(c, ".agents/skills/guide/agents"), { recursive: true });
    execFileSync("mkfifo", [join(c, ".agents/skills/guide/agents/openai.yaml")]);
  }, ["guide"]],
])("Codex では写しを置かず、呼べない skill だけを届けなかった名前に載せる(%s、issue #4060)", async (_case, arrange, unlockMissing) => {
  const checkout = await tempDir("tidepool-unlock-");
  writeSkill(checkout, ".agents/skills/guide/SKILL.md", "---\nname: guide\n---\nbody\n");
  arrange(checkout);

  expect(checkoutSkillInjection(checkout, "codex", { unlockSkills: ["guide"], systemPrompt: "" })).toMatchObject({ skillCallNames: new Map(), unlockMissing });
});

it("Codex が読まない .claude/skills にしか無い skill は、届けなかった名前に載る(issue #4060)", async () => {
  const checkout = await tempDir("tidepool-unlock-");
  writeSkill(checkout, ".claude/skills/guide/SKILL.md", "---\nname: guide\n---\nbody\n");

  expect(checkoutSkillInjection(checkout, "codex", { unlockSkills: ["guide"], systemPrompt: "" })).toMatchObject({ unlockMissing: ["guide"] });
});
