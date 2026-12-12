import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WithheldSectionsMismatchError, withheldSectionsPlan } from "../src/withheld-sections.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// 宣言の読み(ADR 0493 決定2・3): `.tidepool/worker-instructions.yaml` が名指す file と見出しを tree で確かめ、合わなければ投げる。
// Quarantine への写しは tests/worker-withheld-sections.test.ts が server の境界で述べる。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const GUIDE = "# Guide\n\n## Agent skills\n\n### Workflow\n\nRead workflow.md first.\n\n## Testing\n\nRun npm test.\n";
const REPAIR = "Fix it, then answer.";

/** `AGENTS.md` を実体、`CLAUDE.md` をその symlink にし、宣言を置いた repo。 */
async function declaredRepo(declaration: string, arrange?: (path: string) => void | Promise<void>) {
  const ws = await makeWorkspace("withheld-plan");
  commitWork(ws.path, "AGENTS.md", GUIDE);
  symlinkSync("AGENTS.md", join(ws.path, "CLAUDE.md"));
  git(ws.path, "add", "CLAUDE.md");
  git(ws.path, "commit", "-m", "link CLAUDE.md");
  await arrange?.(ws.path);
  mkdirSync(join(ws.path, ".tidepool"), { recursive: true });
  commitWork(ws.path, ".tidepool/worker-instructions.yaml", declaration);
  return { ws, plan: () => withheldSectionsPlan(ws, git(ws.path, "rev-parse", "HEAD"), REPAIR) };
}

const commitLink = (path: string, target: string, name: string) => {
  symlinkSync(target, join(path, name));
  git(path, "add", name);
  git(path, "commit", "-m", `link ${name}`);
};

/** 宣言が合わない形: 宣言の本文と、それが名指す tree を整える手。 */
const MISMATCHES: Record<string, { declaration: string; reason: string; arrange?: (path: string) => void | Promise<void> }> = {
  "an unreadable declaration": { declaration: "AGENTS.md: [unclosed\n", reason: "is not valid YAML" },
  "a declaration that is not a mapping": { declaration: "- AGENTS.md\n", reason: "is not a mapping from file paths to lists of headings" },
  "a missing file": { declaration: 'docs/AGENTS.md: ["## Agent skills"]\n', reason: "docs/AGENTS.md, which is not in the tree" },
  "a missing heading": { declaration: 'AGENTS.md: ["## Agent skills > ### Release"]\n', reason: 'AGENTS.md has no heading "## Agent skills > ### Release"' },
  "an ambiguous heading": {
    declaration: 'AGENTS.md: ["### Setup"]\n',
    reason: 'AGENTS.md has the heading "### Setup" 2 times, so "### Setup" is ambiguous — name its parent heading too',
    arrange: (path) => commitWork(path, "AGENTS.md", "## Claude\n### Setup\n## Codex\n### Setup\n"),
  },
  "a file outside the instruction file set": {
    declaration: 'README.md: ["## Agent skills"]\n',
    reason: "README.md, which is not an instruction file",
    arrange: (path) => commitWork(path, "README.md", GUIDE),
  },
  "a file that is not Markdown": {
    declaration: '.claude/rules/style.txt: ["## Agent skills"]\n',
    reason: ".claude/rules/style.txt, which is not a Markdown file",
    arrange: (path) => {
      mkdirSync(join(path, ".claude/rules"), { recursive: true });
      commitWork(path, ".claude/rules/style.txt", GUIDE);
    },
  },
  "a symlink at the named path": { declaration: 'CLAUDE.md: ["## Agent skills"]\n', reason: "CLAUDE.md is a symlink" },
  "a symlink along the named path": {
    declaration: 'linked/AGENTS.md: ["## Agent skills"]\n',
    reason: "linked is a symlink",
    arrange: (path) => {
      mkdirSync(join(path, "sub"));
      commitWork(path, "sub/AGENTS.md", GUIDE);
      commitLink(path, "sub", "linked");
    },
  },
  "a symlink pointing outside the checkout": {
    declaration: 'outside/AGENTS.md: ["## Agent skills"]\n',
    reason: "outside is a symlink",
    arrange: async (path) => {
      const outside = await tempDir("tidepool-withheld-outside-");
      writeFileSync(join(outside, "AGENTS.md"), GUIDE);
      commitLink(path, outside, "outside");
    },
  },
};

it.each(Object.keys(MISMATCHES))("宣言が %s なら、理由と直し方を名指して投げる", async (row) => {
  const { declaration, reason, arrange } = MISMATCHES[row]!;
  const { plan } = await declaredRepo(declaration, arrange);

  expect(plan).toThrow(WithheldSectionsMismatchError);
  expect(plan).toThrow(reason);
  expect(plan).toThrow(REPAIR);
});

it("宣言が無ければ undefined、コメントだけの宣言は落とす節の無い宣言である", async () => {
  const ws = await makeWorkspace("withheld-plan-none");
  commitWork(ws.path, "AGENTS.md", GUIDE);
  expect(withheldSectionsPlan(ws, git(ws.path, "rev-parse", "HEAD"), REPAIR)).toBeUndefined();

  const { plan } = await declaredRepo("# nothing withheld yet\n");
  expect(plan()).toEqual({ declaration: expect.any(String), files: [] });
});

it("名指した file ごとに、tree の mode と節を落とした本文を返す", async () => {
  const { ws, plan } = await declaredRepo('AGENTS.md: ["## Agent skills > ### Workflow"]\n');
  expect(plan()).toEqual({
    declaration: git(ws.path, "rev-parse", "HEAD:.tidepool/worker-instructions.yaml"),
    files: [{ path: "AGENTS.md", mode: "100644", body: "# Guide\n\n## Agent skills\n\n## Testing\n\nRun npm test.\n", headings: ["## Agent skills > ### Workflow"] }],
  });
});
