import { expect, it } from "vitest";
import { instructionFileChanges, reassignableMaintainersText, untrustedInstructionEntries, withholdSections } from "../src/instruction-files.js";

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

it("trust follows the writer commit for identical entries, including deletions (ADR 0454)", () => {
  const recorded = new Set(["CLAUDE.md|approved", "gone.md|deleted"]);
  const trusted = ({ path, commit }: { path: string; commit: string }) => recorded.has(`${path}|${commit}`);
  const all = [
    { path: "a/CLAUDE.md", version: "100644 h", commit: "human", writer: { kind: "human" as const } },
    { path: "b/CLAUDE.md", version: "100644 r", commit: "board", writer: { kind: "board_revert" as const } },
    { path: "CLAUDE.md", version: "100644 identical", commit: "approved", writer: task(false) },
    { path: "gone.md", version: null, commit: "deleted", writer: task(false) },
    { path: "m/CLAUDE.md", version: "100644 m", commit: "maintainer", writer: task(true) },
    { path: "merge/CLAUDE.md", version: "100644 combined", commit: "merge", writer: { kind: "board_merge" as const } },
    { path: "CLAUDE.md", version: "100644 identical", commit: "independent", writer: task(false) },
    { path: "gone.md", version: null, commit: "second deletion", writer: task(false) },
    { path: "other/CLAUDE.md", version: "100644 identical", commit: "approved", writer: task(false) },
  ].map((entry) => ({ ...entry, base: "100644 base", author: "name" }));

  expect(untrustedInstructionEntries(all, { maintainerSpawn: false, trusted }).map(({ path, commit }) => [path, commit])).toEqual([
    ["m/CLAUDE.md", "maintainer"],
    ["merge/CLAUDE.md", "merge"],
    ["CLAUDE.md", "independent"],
    ["gone.md", "second deletion"],
    ["other/CLAUDE.md", "approved"],
  ]);
  expect(untrustedInstructionEntries(all, { maintainerSpawn: true, trusted }).map(({ path }) => path)).toEqual(["merge/CLAUDE.md", "CLAUDE.md", "gone.md", "other/CLAUDE.md"]);
});

it("信頼できる書き手の判定は git の author 欄を読まない —— 人間の名義を騙った commit も、記録の書き手が agent なら信頼できない(ADR 0448 決定1)", () => {
  const forged = { path: "CLAUDE.md", version: "100644 forged", base: "100644 x", writer: task(false), commit: "c0ffee", author: "A Human <human@example.com>" };
  const realHuman = { ...forged, path: "a/CLAUDE.md", writer: { kind: "human" as const }, commit: "beef", author: "deckhand <bot@example.com>" };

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

it("`.tidepool/` では worker-instructions.yaml と skills の下だけが指示の file で、root に限る(ADR 0493 決定7)", () => {
  const delta = [
    ...entries(".tidepool/worker-instructions.yaml", ".tidepool/skills/file-issue/SKILL.md", ".TIDEPOOL/Skills/x.md"),
    { path: ".tidepool", dstMode: "120000" },
    { path: ".tidepool/skills", dstMode: "120000" },
    ...entries(".tidepool/agents/kani.md", ".tidepool/config.yaml", "docs/worker-instructions.yaml", "pkg/.tidepool/skills/x.md", ".tidepool/skillset/a.md"),
  ];
  expect(instructionFileChanges(delta).map(({ path }) => path)).toEqual([
    ".tidepool/worker-instructions.yaml",
    ".tidepool/skills/file-issue/SKILL.md",
    ".TIDEPOOL/Skills/x.md",
    ".tidepool",
    ".tidepool/skills",
  ]);
});

const GUIDE = [
  "# Guide",
  "intro",
  "## Agent skills",
  "### Issue tracker",
  "use gh",
  "### Workflow",
  "read workflow.md",
  "```sh",
  "# not a heading",
  "## also not a heading",
  "```",
  "#### Deeper",
  "deep line",
  "### Test runtime",
  "use node 22",
  "## Workflow",
  "top-level workflow",
  "",
].join("\n");

it("名指した見出しの節を、同じかそれより上の階層の次の見出しの直前まで落とし、fenced code の中の # は見出しと読まない(ADR 0493 決定2)", () => {
  const { body, results } = withholdSections(GUIDE, ["## Agent skills > ### Workflow"]);
  expect(body).toBe(["# Guide", "intro", "## Agent skills", "### Issue tracker", "use gh", "### Test runtime", "use node 22", "## Workflow", "top-level workflow", ""].join("\n"));
  expect(results).toEqual([{ name: "## Agent skills > ### Workflow", dropped: true }]);
});

it("入れ子の名指しは親の節の中だけを探し、見つからない名指しを報告する", () => {
  const { body, results } = withholdSections(GUIDE, ["## Workflow", "## Agent skills > ### Missing", "### Deeper", "## Agent skills"]);
  expect(results).toEqual([
    { name: "## Workflow", dropped: true },
    { name: "## Agent skills > ### Missing", dropped: false, step: "### Missing", matches: 0 },
    { name: "### Deeper", dropped: false, step: "### Deeper", matches: 0 },
    { name: "## Agent skills", dropped: true },
  ]);
  expect(body).toBe(["# Guide", "intro", ""].join("\n"));
});

it("親と子を両方名指しても、両方を落としたと報告する", () => {
  const { body, results } = withholdSections(GUIDE, ["## Agent skills", "## Agent skills > ### Workflow"]);
  expect(results.map(({ dropped }) => dropped)).toEqual([true, true]);
  expect(body).toBe(["# Guide", "intro", "## Workflow", "top-level workflow", ""].join("\n"));
});

it("段が2つ以上の見出しに当たれば落とさず、当たった数を報告する —— 親を名指せば1つに絞れる", () => {
  const body = "# Guide\n## Claude\n### Setup\nclaude setup\n## Codex\n### Setup\ncodex setup\n";
  expect(withholdSections(body, ["### Setup"])).toEqual({ body, results: [{ name: "### Setup", dropped: false, step: "### Setup", matches: 2 }] });
  expect(withholdSections(body, ["## Codex > ### Setup"]).body).toBe("# Guide\n## Claude\n### Setup\nclaude setup\n## Codex\n");
});

it("CRLF と BOM の file でも見出しに当たり、残す行は元の byte のまま", () => {
  const body = "\uFEFF## Drop\r\ndropped\r\n## Keep\r\nkept\r\n";
  expect(withholdSections(body, ["## Drop"])).toEqual({ body: "\uFEFF## Keep\r\nkept\r\n", results: [{ name: "## Drop", dropped: true }] });
  expect(withholdSections(body, ["## Keep"]).body).toBe("\uFEFF## Drop\r\ndropped\r\n");
});

it("setext の見出しも節の終わりになり、名指せる", () => {
  const body = "Guide\n=====\n\nWorkflow\n--------\nread workflow.md\n\nTesting\n-------\nrun npm test\n";
  expect(withholdSections(body, ["## Workflow"]).body).toBe("Guide\n=====\n\nTesting\n-------\nrun npm test\n");
  expect(withholdSections(body, ["# Guide > ## Testing"]).body).toBe("Guide\n=====\n\nWorkflow\n--------\nread workflow.md\n\n");
});

it("HTML コメントの中の # の行は見出しと読まない", () => {
  const body = "## Drop\n<!--\n## Hidden\n-->\nstill dropped\n## Keep\nkept\n";
  const { body: kept, results } = withholdSections(body, ["## Drop", "## Hidden"]);
  expect(results).toEqual([{ name: "## Drop", dropped: true }, { name: "## Hidden", dropped: false, step: "## Hidden", matches: 0 }]);
  expect(kept).toBe("## Keep\nkept\n");
});
