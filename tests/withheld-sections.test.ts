import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { diffTreeEntries } from "../src/git.js";
import { describeRefusal } from "../src/refused-entries.js";
import { ownWithheldSectionsMismatch, WithheldSectionsMismatchError, withheldSectionsPlan } from "../src/withheld-sections.js";
import { leaks } from "./board-term-check.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace, shimGit } from "./harness.js";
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

// ADR 0498 決定2: 完了の門と門の無い解放が呼ぶ判定 —— 始点で合い、tip で合わず、task 自身の commit が宣言か宣言が名指す file に触れたときだけ当たる。
// 書き手の読み(指示の線と同じ)は呼び手が渡す。門と解放の配線は tests/release-refused-entries.test.ts。

/** `base` から `commit` で tip を作り、判定を呼ぶ。`own` は task 自身が書いたと読む path を選ぶ(既定はすべて)。 */
function judgeOwn(ws: { name: string; path: string }, base: string, own: (paths: string[]) => string[] = (paths) => paths) {
  const tip = git(ws.path, "rev-parse", "HEAD");
  return ownWithheldSectionsMismatch(ws, { base, tip, delta: diffTreeEntries(ws.path, base, tip) }, own);
}

it("task 自身の commit が宣言の名指す見出しを消したら、file と見出しを名指す理由を返す", async () => {
  const { ws } = await declaredRepo('AGENTS.md: ["## Agent skills"]\n');
  const base = git(ws.path, "rev-parse", "HEAD");
  commitWork(ws.path, "AGENTS.md", "# Guide\n\n## Testing\n\nRun npm test.\n");

  expect(judgeOwn(ws, base)).toBe('AGENTS.md has no heading "## Agent skills"');
});

it("task 自身の commit が無い見出しを名指す宣言を足したら当たる —— 宣言の無い始点は合うと数える", async () => {
  const ws = await makeWorkspace("withheld-own-added");
  commitWork(ws.path, "AGENTS.md", GUIDE);
  const base = git(ws.path, "rev-parse", "HEAD");
  mkdirSync(join(ws.path, ".tidepool"), { recursive: true });
  commitWork(ws.path, ".tidepool/worker-instructions.yaml", 'AGENTS.md: ["## Release"]\n');

  expect(judgeOwn(ws, base)).toBe('AGENTS.md has no heading "## Release"');
});

it("始点で既に合わない宣言を受け継いだだけなら、task が名指す file に触れても当たらない", async () => {
  const { ws } = await declaredRepo('AGENTS.md: ["## Release"]\n');
  const base = git(ws.path, "rev-parse", "HEAD");
  commitWork(ws.path, "AGENTS.md", `${GUIDE}\nMore.\n`);

  expect(judgeOwn(ws, base)).toBeUndefined();
});

it.each([
  ["YAML でない", "AGENTS.md: [unclosed\n", undefined],
  ["git の道具の失敗で読めない", 'AGENTS.md: ["## Agent skills"]\n', "fatal: the object store cannot be read"],
  ["host の失敗で読めない", 'AGENTS.md: ["## Agent skills"]\n', "error: unable to write file: No space left on device"],
])("宣言が%sなら、宣言は何も名指さず、file への commit では当たらない", async (_, declaration, stderr) => {
  const { ws } = await declaredRepo(declaration);
  const base = git(ws.path, "rev-parse", "HEAD");
  commitWork(ws.path, "AGENTS.md", "# Guide\n");
  if (stderr !== undefined) await shimGit({ fails: ["cat-file blob", stderr] });

  expect(judgeOwn(ws, base)).toBeUndefined();
});

it("宣言にも名指す file にも task 自身が書いていなければ(子の merge back が組み合わせた壊れ)当たらない", async () => {
  const { ws } = await declaredRepo('AGENTS.md: ["## Agent skills"]\n');
  const base = git(ws.path, "rev-parse", "HEAD");
  commitWork(ws.path, "AGENTS.md", "# Guide\n");
  commitWork(ws.path, "work.txt", "work\n");

  expect(judgeOwn(ws, base, (paths) => paths.filter((path) => path === "work.txt"))).toBeUndefined();
});

it("task 自身が書いた名指す file が合わない理由の file でなければ(子の merge back が別の file を壊した)当たらない", async () => {
  const ws = await makeWorkspace("withheld-own-other-file");
  commitWork(ws.path, "AGENTS.md", GUIDE);
  commitWork(ws.path, "CLAUDE.md", GUIDE);
  mkdirSync(join(ws.path, ".tidepool"), { recursive: true });
  commitWork(ws.path, ".tidepool/worker-instructions.yaml", 'AGENTS.md: ["## Agent skills"]\nCLAUDE.md: ["## Agent skills"]\n');
  const base = git(ws.path, "rev-parse", "HEAD");
  commitWork(ws.path, "AGENTS.md", `${GUIDE}\nMore.\n`);
  commitWork(ws.path, "CLAUDE.md", "# Guide\n");

  expect(judgeOwn(ws, base, (paths) => paths.filter((path) => path === "AGENTS.md"))).toBeUndefined();
});

it("task 自身の commit が、子の merge back が足した宣言だけが名指す見出しを消したら当たる", async () => {
  const ws = await makeWorkspace("withheld-own-tip-named");
  commitWork(ws.path, "AGENTS.md", GUIDE);
  const base = git(ws.path, "rev-parse", "HEAD");
  mkdirSync(join(ws.path, ".tidepool"), { recursive: true });
  commitWork(ws.path, ".tidepool/worker-instructions.yaml", 'AGENTS.md: ["## Agent skills"]\n');
  commitWork(ws.path, "AGENTS.md", "# Guide\n");

  expect(judgeOwn(ws, base, (paths) => paths.filter((path) => path === "AGENTS.md"))).toBe('AGENTS.md has no heading "## Agent skills"');
});

it("拒否の文は宣言の file と理由を名指し、宣言を直すか名指すものを戻して commit し直す手を言い、盤面の語を定義なしに使わない", () => {
  const text = describeRefusal({ axis: "withheld_sections", reason: 'AGENTS.md has no heading "## Agent skills"' });

  expect(text).toBe(
    "the task's own commits on the task branch tip break the declaration in .tidepool/worker-instructions.yaml of the sections withheld from workers: " +
      'AGENTS.md has no heading "## Agent skills" — fix the declaration, or put back the file or heading it names, and commit, then call complete_task again',
  );
  expect(leaks(new Map([["withheld sections refusal", text]]))).toEqual([]);
});
