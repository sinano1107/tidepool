import { expect, it } from "vitest";
import { instructionFileChanges, untrustedInstructionEntries } from "../src/instruction-files.js";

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

it("信頼できる書き手: 分かれた時点の版・人間名義・盤面の戻す commit・承認済みの (path, blob)、保守役の spawn では保守役の task の変更(ADR 0448 決定1)", () => {
  const approved = new Set(["CLAUDE.md\0blob-approved", "gone.md\0"]);
  const isApproved = (path: string, blob: string | null) => approved.has(`${path}\0${blob ?? ""}`);
  const all = [
    { path: "AGENTS.md", blob: "base", base: "base", writer: task(false) },
    { path: "a/CLAUDE.md", blob: "h", base: null, writer: { kind: "human" as const } },
    { path: "b/CLAUDE.md", blob: "r", base: "x", writer: { kind: "board_revert" as const } },
    { path: "CLAUDE.md", blob: "blob-approved", base: "x", writer: task(false) },
    { path: "gone.md", blob: null, base: "x", writer: task(false) },
    { path: "m/CLAUDE.md", blob: "m", base: "x", writer: task(true) },
    { path: "CLAUDE.md", blob: "rewritten", base: "x", writer: task(false) },
    { path: "kept.md", blob: null, base: "x", writer: task(false) },
  ];

  expect(untrustedInstructionEntries(all, { maintainerSpawn: false, approved: isApproved }).map(({ path, blob }) => [path, blob])).toEqual([
    ["m/CLAUDE.md", "m"],
    ["CLAUDE.md", "rewritten"],
    ["kept.md", null],
  ]);
  expect(untrustedInstructionEntries(all, { maintainerSpawn: true, approved: isApproved }).map(({ path, blob }) => [path, blob])).toEqual([
    ["CLAUDE.md", "rewritten"],
    ["kept.md", null],
  ]);
});
