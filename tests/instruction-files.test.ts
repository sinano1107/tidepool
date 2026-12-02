import { expect, it } from "vitest";
import { instructionFileChanges, reassignableMaintainersText, untrustedInstructionEntries } from "../src/instruction-files.js";

const entries = (...paths: string[]) => paths.map((path) => ({ path, dstMode: "100644" }));
const tree = (files: Record<string, string>) => ({ paths: Object.keys(files), read: (path: string) => files[path] });

it("指示の file の basename は深さを問わず大文字に畳んで当たり、似た名前は当たらない(ADR 0448 決定2 / ADR 0362)", () => {
  const delta = entries(
    "CLAUDE.md",
    "pkg/deep/claude.MD",
    "CLAUDE.local.md",
    "a/AGENTS.md",
    "b/agents.override.md",
    "docs/AGENTſ.md",
    "CLAUDE.md.bak",
    "NOTCLAUDE.md",
    "src/index.ts",
  );
  expect(instructionFileChanges(delta).map(({ path }) => path)).toEqual([
    "CLAUDE.md",
    "pkg/deep/claude.MD",
    "CLAUDE.local.md",
    "a/AGENTS.md",
    "b/agents.override.md",
    "docs/AGENTſ.md",
  ]);
});

it("skill・rules・commands の dir の下と、それらの tree でない entry は深さを問わず当たる", () => {
  const delta = [
    ...entries(".claude/skills/x/SKILL.md", "pkg/.Agents/Skills/y/SKILL.md", ".codex/skills/z.md", ".claude/rules/a.md", ".claude/commands/go.md"),
    { path: ".claude/skills", dstMode: "120000" },
    { path: "sub/.agents", dstMode: "120000" },
    { path: ".claude/rules", dstMode: "160000" },
    ...entries(".claude/agents/x.md", ".claude/skillset/a.md", "skills/a.md"),
  ];
  expect(instructionFileChanges(delta).map(({ path }) => path)).toEqual([
    ".claude/skills/x/SKILL.md",
    "pkg/.Agents/Skills/y/SKILL.md",
    ".codex/skills/z.md",
    ".claude/rules/a.md",
    ".claude/commands/go.md",
    ".claude/skills",
    "sub/.agents",
    ".claude/rules",
  ]);
});

it("workspace の instruction_paths の glob は大文字に畳んで当たり、tree でない entry も先の glob で当たる", () => {
  const delta = [...entries("coding_standards.MD", "docs/agents/workflow.md", "docs/other.md"), { path: "docs/agents", dstMode: "120000" }];
  expect(instructionFileChanges(delta, { declared: ["CODING_STANDARDS.md", "docs/agents/**"] }).map(({ path }) => path)).toEqual([
    "coding_standards.MD",
    "docs/agents/workflow.md",
    "docs/agents",
  ]);
  expect(instructionFileChanges(delta)).toEqual([]);
});

it("どの版の CLAUDE.md の @import の先も、推移的に、tree の中を指すものだけ当たる(code span・code block の中と tree の外は数えない)", () => {
  const base = tree({
    "CLAUDE.md": "Read @docs/a.md first. Then see @docs/end.md.\n",
    "docs/a.md": "see @./b.md and `see @in-span.md`\n```\n@in-block.md\n```\n",
    "docs/b.md": "plain\n",
  });
  const tip = tree({
    "CLAUDE.md": "Read @docs/a.md and @notes/new.md and @~/home.md and @/etc/passwd and @../outside.md\n",
    "pkg/CLAUDE.local.md": "@../shared/x.md\n",
    "notes/new.md": "@cycle.md\n",
    "notes/cycle.md": "@new.md\n",
  });
  const delta = entries("docs/a.md", "docs/end.md", "docs/b.md", "notes/new.md", "notes/cycle.md", "shared/x.md", "docs/in-span.md", "docs/in-block.md", "home.md", "src/x.ts");
  expect(instructionFileChanges(delta, { trees: [base, tip] }).map(({ path }) => path)).toEqual([
    "docs/a.md",
    "docs/end.md",
    "docs/b.md",
    "notes/new.md",
    "notes/cycle.md",
    "shared/x.md",
  ]);
});

const task = (maintainer: boolean) => ({ kind: "task" as const, maintainer });

it("信頼できる書き手: 分かれた時点の版・人間名義・盤面の戻す commit・記録が信頼できるとした (path, version)、保守役の spawn では保守役の task の変更 —— 版は mode と blob で、mode だけの変更も版の違い(ADR 0448 決定1)", () => {
  const recorded = new Set(["CLAUDE.md|100644 approved", "gone.md|"]);
  const trusted = (path: string, version: string | null) => recorded.has(`${path}|${version ?? ""}`);
  const all = [
    { path: "AGENTS.md", version: "100644 base", base: "100644 base", writer: task(false) },
    { path: "a/CLAUDE.md", version: "100644 h", base: null, writer: { kind: "human" as const } },
    { path: "b/CLAUDE.md", version: "100644 r", base: "100644 x", writer: { kind: "board_revert" as const } },
    { path: "CLAUDE.md", version: "100644 approved", base: "100644 x", writer: task(false) },
    { path: "gone.md", version: null, base: "100644 x", writer: task(false) },
    { path: "m/CLAUDE.md", version: "100644 m", base: "100644 x", writer: task(true) },
    { path: "CLAUDE.md", version: "100644 rewritten", base: "100644 x", writer: task(false) },
    { path: "kept.md", version: null, base: "100644 x", writer: task(false) },
    { path: "linked/CLAUDE.md", version: "120000 same", base: "100644 same", writer: task(false) },
  ];

  expect(untrustedInstructionEntries(all, { maintainerSpawn: false, trusted }).map(({ path, version }) => [path, version])).toEqual([
    ["m/CLAUDE.md", "100644 m"],
    ["CLAUDE.md", "100644 rewritten"],
    ["kept.md", null],
    ["linked/CLAUDE.md", "120000 same"],
  ]);
  expect(untrustedInstructionEntries(all, { maintainerSpawn: true, trusted }).map(({ path }) => path)).toEqual(["CLAUDE.md", "kept.md", "linked/CLAUDE.md"]);
});

it("信頼できる書き手の判定は git の author 欄を読まない —— 人間の名義を騙った commit も、記録の書き手が agent なら信頼できない(ADR 0448 決定1)", () => {
  const forged = { path: "CLAUDE.md", version: "100644 forged", base: "100644 x", writer: task(false), commit: { sha: "c0ffee", author: "A Human <human@example.com>" } };
  const realHuman = { ...forged, path: "a/CLAUDE.md", writer: { kind: "human" as const }, commit: { sha: "beef", author: "deckhand <bot@example.com>" } };

  expect(untrustedInstructionEntries([forged, realHuman], { maintainerSpawn: false, trusted: () => false }).map(({ path }) => path)).toEqual(["CLAUDE.md"]);
});

const CAVEAT = "If an agent that is not an instruction maintainer wrote a change on an ancestor's branch, a maintainer's spawn stops on that change too.";

it("割り当て直せる保守役は親の assignable_to の内を先に、外は承認 question になると添えて名前で並べる(ADR 0448 決定4 ③)", () => {
  expect(reassignableMaintainersText(["kelp", "wrasse", "goby"], (name) => name === "kelp")).toBe(
    'Instruction maintainers you can assign: "wrasse", "goby".\n' +
      'Instruction maintainers outside your assignable_to (assigning one becomes an approval question): "kelp".\n' +
      CAVEAT,
  );
});

it("保守役が registry に居なければ、割り当てられる agent が無いと書く(ADR 0448 決定4 ③)", () => {
  expect(reassignableMaintainersText([], () => false)).toBe(
    `No agent in the registry is an instruction maintainer, so no agent can be assigned to change these files.\n${CAVEAT}`,
  );
});
