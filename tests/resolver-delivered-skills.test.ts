import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import type { Harness } from "../src/registry.js";
import { pickupTask } from "../src/tasks.js";
import { spawnSkillInjection } from "../src/workspace.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace, prepareAtPickup } from "./harness.js";
import { conflictedResolver, type ResolverSides } from "./resolver-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0536: 解き手の merge で conflict した skill を、盤面は書く先の側の版(checkout の HEAD)から dir ごと届ける。
// spawn の prompt と記録、Codex の root の指示の file は tests/resolver-spawn.test.ts と tests/codex-worker.test.ts が述べる。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-28T00:00:00.000Z");
const HARNESSES = ["claude-code", "codex"] as const;
const skill = (body: string, description = "d") => `---\nname: guide\ndescription: ${description}\n---\n${body}\n`;
/** 祖先と両側が違う本文を持つ `path`。 */
const conflicting = (path: string, text: (side: string) => string) => ({
  base: { [path]: text("base") },
  ours: { [path]: text("ours") },
  theirs: { [path]: text("theirs") },
});

/** 解き手(`conflictedResolver`)を拾い、その spawn の skill を組む。`links` は両側の祖先に、`theirLinks` は相手側だけに置く link(path → 先)。 */
async function delivered(
  harness: Harness,
  definition: { injectSkills?: string[]; unlockSkills?: string[]; systemPrompt?: string },
  sides: ResolverSides,
  links: Record<string, string> = {},
  theirLinks: Record<string, string> = {},
) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("delivered-skills");
  const link = (entries: Record<string, string>) => {
    for (const [path, target] of Object.entries(entries)) {
      mkdirSync(join(ws.path, dirname(path)), { recursive: true });
      rmSync(join(ws.path, path), { force: true });
      symlinkSync(target, join(ws.path, path));
      git(ws.path, "add", path);
      git(ws.path, "commit", "--quiet", "-m", `link ${path}`);
    }
  };
  link(links);
  const registered = conflictedResolver(db, ws, NOW, sides);
  link(theirLinks); // 相手側は保護ブランチで、fixture はそこを開いたまま返す
  const resolver = pickupTask(db, registered, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, resolver);
  const copies = await tempDir("delivered-skills-copies-");
  const injection = spawnSkillInjection(db, place, resolver, await tempDir("delivered-skills-area-"), harness, { skills: [], systemPrompt: "", ...definition }, () => copies);
  const copied = (file: string) => join(copies, harness === "codex" ? ".agents/skills" : "skills", "guide", file);
  return {
    injection,
    copy: (file: string) => (existsSync(copied(file)) ? readFileSync(copied(file), "utf8") : undefined),
    checkout: (path: string) => readFileSync(join(place.path, path), "utf8"),
  };
}

it.each(HARNESSES)("%s の注入の列の skill の本文が conflict していれば、書く先の側の本文を注入し、checkout には印を残す", async (harness) => {
  const path = ".tidepool/skills/guide/SKILL.md";
  const s = await delivered(harness, { injectSkills: ["guide"] }, conflicting(path, (side) => skill(`${side} rule.`)));

  expect(s.injection).toMatchObject({ missing: undefined, injected: [{ name: "guide", path, body: "ours rule.\n" }] });
  expect(s.checkout(path)).toContain("<<<<<<< HEAD");
});

// conflict の一覧に載る path は link の先の側
it.each([".agents/skills/guide", ".agents/skills/harbor/guide"])("名指された置き場が %s への link でも、実体の conflict を見て書く先の側の本文を注入する", async (real) => {
  const s = await delivered("claude-code", { injectSkills: ["guide"] }, conflicting(`${real}/SKILL.md`, (side) => skill(`${side} rule.`)), {
    ".claude/skills/guide": `../../${real}`,
  });

  expect(s.injection.injected).toEqual([{ name: "guide", path: ".claude/skills/guide/SKILL.md", body: "ours rule.\n" }]);
  expect(s.checkout(`${real}/SKILL.md`)).toContain("<<<<<<< HEAD");
});

it.each([
  ["claude-code", ".claude/skills/guide"],
  ["codex", ".codex/skills/guide"],
] as const)("%s の置き場の link を相手側だけが足していても、link の先の実体が conflict していれば書く先の側の本文を注入する", async (harness, named) => {
  const real = ".agents/skills/guide";
  const s = await delivered(harness, { injectSkills: ["guide"] }, conflicting(`${real}/SKILL.md`, (side) => skill(`${side} rule.`)), {}, { [named]: `../../${real}` });

  // Codex は実体の置き場も自分で探し、そちらを先に見つける
  const path = harness === "codex" ? real : named;
  expect(s.injection).toMatchObject({ missing: undefined, injected: [{ name: "guide", path: `${path}/SKILL.md`, body: "ours rule.\n" }] });
  expect(s.injection.fromWriteTarget).toEqual([{ skill: "guide", path }]);
  expect(s.checkout(`${named}/SKILL.md`)).toContain("<<<<<<< HEAD");
});

it("相手側が link を付け替えた先の skill が conflict していなければ、元の先が conflict していても merge の結果の版を注入する", async () => {
  const old = conflicting(".agents/skills/old/SKILL.md", (side) => skill(`${side} rule.`));
  const s = await delivered(
    "claude-code",
    { injectSkills: ["guide"] },
    { ...old, theirs: { ...old.theirs, ".agents/skills/new/SKILL.md": skill("New rule.") } },
    { ".claude/skills/guide": "../../.agents/skills/old" },
    { ".claude/skills/guide": "../../.agents/skills/new" },
  );

  expect(s.injection.injected).toMatchObject([{ name: "guide", body: "New rule.\n" }]);
  expect(s.injection.fromWriteTarget).toEqual([]);
});

it("相手側が link を付け替えた先の skill が conflict していれば、元の先でなく付け替えた先の書く先の側の版を注入する", async () => {
  const next = conflicting(".agents/skills/new/SKILL.md", (side) => skill(`${side} rule.`));
  const s = await delivered(
    "claude-code",
    { injectSkills: ["guide"] },
    { ...next, base: { ...next.base, ".agents/skills/old/SKILL.md": skill("Old rule.") } },
    { ".claude/skills/guide": "../../.agents/skills/old" },
    { ".claude/skills/guide": "../../.agents/skills/new" },
  );

  expect(s.injection.injected).toMatchObject([{ name: "guide", body: "ours rule.\n" }]);
  expect(s.injection.fromWriteTarget).toEqual([{ skill: "guide", path: ".claude/skills/guide" }]);
});

it.each([
  ["claude-code", ".tidepool/skills"],
  ["claude-code", ".claude/skills"],
  ["codex", ".tidepool/skills"],
  ["codex", ".agents/skills"],
] as const)("%s の解錠の列の skill(%s)の frontmatter が conflict していれば、書く先の側の版を写す", async (harness, place) => {
  const path = `${place}/guide/SKILL.md`;
  const s = await delivered(harness, { unlockSkills: ["guide"] }, conflicting(path, (side) => skill("Same.", `${side} description`)));

  expect(s.injection).toMatchObject({ missing: undefined, unlockMissing: [] });
  expect(s.copy("SKILL.md")).toBe("---\ndescription: ours description\nname: guide\n---\nSame.\n");
  expect(s.checkout(path)).toContain("<<<<<<< HEAD");
});

it("Codex の置き場の skill の frontmatter が conflict しても、注入の列の名前を無いと数えない", async () => {
  const s = await delivered("codex", { injectSkills: ["guide"] }, conflicting(".agents/skills/guide/SKILL.md", (side) => skill("Same.", `${side} description`)));

  expect(s.injection).toMatchObject({ missing: undefined, injected: [{ name: "guide", body: "Same.\n" }] });
});

it("Claude の解錠の列の名前が Codex の置き場にだけあり frontmatter が conflict しても、どこにも無いとは数えない", async () => {
  const s = await delivered("claude-code", { unlockSkills: ["guide"] }, conflicting(".agents/skills/guide/SKILL.md", (side) => skill("Same.", `${side} description`)));

  expect(s.injection).toMatchObject({ missing: undefined, unlockMissing: ["guide"] });
});

// ADR 0536 決定2: 本文と添付の版を混ぜない —— conflict していない SKILL.md は、相手側の変更が入った merge の結果でなく書く先の側から写る
it("添付の file だけが conflict していれば、SKILL.md も添付も書く先の側の版を写す", async () => {
  const dir = ".tidepool/skills/guide";
  const notes = conflicting(`${dir}/notes.md`, (side) => `${side} notes\n`);
  const s = await delivered("claude-code", { unlockSkills: ["guide"] }, {
    base: { ...notes.base, [`${dir}/SKILL.md`]: skill("Base rule.") },
    ours: notes.ours,
    theirs: { ...notes.theirs, [`${dir}/SKILL.md`]: skill("Their rule."), [`${dir}/added.md`]: "their file\n" },
  });

  expect(s.copy("notes.md")).toBe("ours notes\n");
  expect(s.copy("SKILL.md")).toContain("Base rule.");
  expect(s.copy("added.md")).toBeUndefined();
  expect(s.checkout(`${dir}/notes.md`)).toContain("<<<<<<< HEAD");
});

it("agents/openai.yaml だけが conflict していても、Codex の写しは書く先の側の版で作れる", async () => {
  const dir = ".agents/skills/guide";
  const policy = conflicting(`${dir}/agents/openai.yaml`, (side) => `interface:\n  display_name: ${side}\n`);
  const s = await delivered("codex", { unlockSkills: ["guide"] }, { ...policy, base: { ...policy.base, [`${dir}/SKILL.md`]: skill("Same.") } });

  expect(s.copy("agents/openai.yaml")).toBe("interface:\n  display_name: ours\n");
  expect(s.checkout(`${dir}/agents/openai.yaml`)).toContain("<<<<<<< HEAD");
});

// git は書く先の側の file を `SKILL.md~HEAD` へ動かすので、checkout の置き場には SKILL.md の file が無い
it("相手側が SKILL.md を dir に変えて conflict していても、無いと数えず書く先の側の版を注入する", async () => {
  const path = ".tidepool/skills/guide/SKILL.md";
  const s = await delivered("claude-code", { injectSkills: ["guide"] }, {
    base: { [path]: skill("Base rule.") },
    ours: { [path]: skill("Our rule.") },
    theirs: { [path]: undefined, [`${path}/part.md`]: "their part\n" },
  });

  expect(s.injection).toMatchObject({ missing: undefined, injected: [{ name: "guide", body: "Our rule.\n" }] });
  expect(s.checkout(`${path}/part.md`)).toBe("their part\n");
});

it.each(HARNESSES)("%s は、書く先の側が消した SKILL.md なら checkout に残った相手側の版を写す", async (harness) => {
  const path = ".tidepool/skills/guide/SKILL.md";
  const s = await delivered(harness, { unlockSkills: ["guide"] }, { base: { [path]: skill("Base rule.") }, ours: { [path]: undefined }, theirs: { [path]: skill("Their rule.") } });

  expect(s.injection.missing).toBeUndefined();
  expect(s.copy("SKILL.md")).toContain("Their rule.");
});

it.each([
  ["変えた", { ".agents/skills/guide/SKILL.md": skill("Base rule.") }],
  ["新しく足した", {}],
])("別の skill が conflict していても、相手側が%s skill は merge の結果の版を注入する", async (_, base) => {
  const other = conflicting(".agents/skills/other/SKILL.md", (side) => skill(`${side} rule.`).replace("name: guide", "name: other"));
  const s = await delivered("codex", { injectSkills: ["guide"] }, {
    base: { ...other.base, ...base },
    ours: other.ours,
    theirs: { ...other.theirs, ".agents/skills/guide/SKILL.md": skill("Their rule.") },
  });

  expect(s.injection).toMatchObject({ missing: undefined, injected: [{ name: "guide", body: "Their rule.\n" }] });
});

// CLI は checkout から読むので、書く先の側の版で数えると呼べない skill を在ると記録する
it("どちらの列にも無く定義の本文だけが名指す skill は、書く先の側の版があっても checkout の版で在否を判じる", async () => {
  const guide = conflicting(".agents/skills/guide/SKILL.md", (side) => skill("Same.", `${side} description`));
  const other = conflicting(".tidepool/skills/other/SKILL.md", (side) => skill(`${side} rule.`));
  const s = await delivered("codex", { injectSkills: ["other"], systemPrompt: "Use {{skill:guide}}." }, {
    base: { ...guide.base, ...other.base },
    ours: { ...guide.ours, ...other.ours },
    theirs: { ...guide.theirs, ...other.theirs },
  });

  expect(s.injection.injected).toMatchObject([{ name: "other", body: "ours rule.\n" }]);
  expect(s.injection.carried).toEqual(new Set());
});
