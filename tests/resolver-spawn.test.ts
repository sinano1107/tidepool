import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { latestEventOfTask } from "../src/events.js";
import { recordInstructionTrust } from "../src/instruction-stop.js";
import { bootClaudeOn, callAsTask, checkoutOf, claudeSpawnOf, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, questions, servedQuarantineQuestion, type Tidepool, WORK_COMPLETION } from "./harness.js";
import { approveOurInstructions, conflictedResolver, type ResolverSides, resolveConflict } from "./resolver-fixture.js";

// ADR 0531 決定1: scheduler と Claude の起動は、解き手の checkout を盤面がそこに開いた tree(merge の結果)で判じる。tree の出所と、節を落とす処理が
// それをどう読むかは tests/resolver-opened-tree.test.ts が述べる —— ここは盤面の境界に現れる起動と失敗だけ。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

const guide = (tests: string) => `# Guide\n\n## Local\n\nUse gh.\n\n## Tests\n\n${tests}\n`;
const DECLARATION = ".tidepool/worker-instructions.yaml";
const SETTINGS = '{"env":{"FOO":"bar"}}\n';
const skill = (name: string) => `---\nname: ${name}\ndescription: d\n---\nBody.\n`;

/** 実物の Claude adapter の盤面で、conflict した解き手を拾わせる。`before` は拾う前の仕込み。 */
async function pickedUpResolver(name: string, sides: ResolverSides, before: (board: Tidepool, ws: { name: string; path: string }, resolver: { id: string; parent_id: string | null }) => void = () => {}, registryFiles?: Record<string, string>) {
  const ws = await makeWorkspace(name);
  const booted = await bootClaudeOn(ws, { registryFiles });
  t = booted.t;
  const resolver = conflictedResolver(t.db, ws, t.clock.now(), sides);
  before(t, ws, resolver);
  await t.clock.advance(HOUR);
  return { t, ws, resolver, spawn: () => claudeSpawnOf(booted.proc, resolver.id) };
}

it("保護ブランチが指示の file を変え Claude の settings を足しても解き手は起動し、節と settings は worker に届かず、完了した解決は保護ブランチの版を持つ", async () => {
  const s = await pickedUpResolver("resolver-spawn-protected-side", {
    base: { "AGENTS.md": guide("Run npm test."), [DECLARATION]: 'AGENTS.md: ["## Local"]\n' },
    theirs: { "AGENTS.md": guide("Run npm run check."), ".claude/settings.json": SETTINGS },
  });

  await vi.waitFor(() => expect(s.spawn()).toBeDefined());
  const checkout = checkoutOf(s.t.db, s.resolver.id);
  expect(readFileSync(join(checkout, "AGENTS.md"), "utf8")).toBe("# Guide\n\n## Tests\n\nRun npm run check.\n");
  expect(existsSync(join(checkout, ".claude/settings.json"))).toBe(false);

  resolveConflict({ path: checkout });
  const completed = await callAsTask(s.t, s.resolver.id, "complete_task", WORK_COMPLETION);

  expect(completed.isError ?? false, JSON.stringify(completed)).toBe(false);
  expect(git(s.ws.path, "show", `task/${s.resolver.id}:AGENTS.md`)).toBe(guide("Run npm run check.").trimEnd());
  expect(git(s.ws.path, "show", `task/${s.resolver.id}:.claude/settings.json`)).toBe(SETTINGS.trimEnd());
});

/** 解き手が起動せずに、その task の失敗(出口は abandon だけ)になり、workspace も組も止まっていない。失敗の本文を返す。 */
async function failedAlone({ t: board, ws, resolver, spawn }: Awaited<ReturnType<typeof pickedUpResolver>>): Promise<string> {
  const failure = (await questions(board)).find((q: any) => q.parent_id === resolver.id && q.status === "todo" && q.title.startsWith("worker never started"));
  expect(failure?.question_items[0].options).toEqual(["abandon"]);
  expect(spawn()).toBeUndefined();
  expect(await servedQuarantineQuestion(board, "workspace", ws.name)).toBeUndefined();
  expect(await servedQuarantineQuestion(board, "workspaceContainment", `claude-code/${ws.name}`)).toBeUndefined();
  return failure.purpose;
}

it("merge で初めて重なった skill の名前は、解き手の task の失敗になり、workspace は止まらない", async () => {
  const s = await pickedUpResolver("resolver-spawn-skill-overlap", {
    base: { ".tidepool/skills/deploy/SKILL.md": skill("deploy") },
    theirs: { ".claude/skills/deploy/SKILL.md": skill("deploy") },
    counterpart: "child",
  });

  expect(await failedAlone(s)).toContain('"deploy"');
});

it("節の宣言そのものの conflict は、解き手の task の失敗になり、workspace は止まらない", async () => {
  const s = await pickedUpResolver(
    "resolver-spawn-conflicted-declaration",
    {
      base: { "AGENTS.md": guide("Run npm test."), [DECLARATION]: 'AGENTS.md: ["## Local"]\n' },
      ours: { [DECLARATION]: 'AGENTS.md: ["# Guide > ## Local"]\n' },
      theirs: { [DECLARATION]: undefined },
    },
    // 書く先の側の宣言は人間が承認した版 —— spawn の線(ADR 0448 決定1)を通してからこの止まりを見る
    ({ db }, ws, { parent_id }) =>
      recordInstructionTrust(db, ws.name, [{ path: DECLARATION, commit: git(ws.path, "log", "-1", "--format=%H", `task/${parent_id}`, "--", DECLARATION) }], "approved", parent_id!, new Date(0)),
  );

  // 本文は resolver-opened-tree.test.ts の「節の宣言そのものが conflict していれば」が言う(ADR 0107 決定3)
  await failedAlone(s);
});

it("merge で初めて入った隠せない .claude は解き手の task の失敗になり、本文は task ブランチの tree を名指さない", async () => {
  const s = await pickedUpResolver("resolver-spawn-symlinked-claude", { counterpart: "child" }, (_, ws, resolver) => {
    const child = git(ws.path, "for-each-ref", "--format=%(refname:short)", "refs/heads/task/").split("\n").find((branch) => branch !== `task/${resolver.parent_id}`)!;
    git(ws.path, "checkout", "--quiet", child);
    symlinkSync("shared", join(ws.path, ".claude"));
    git(ws.path, "add", ".claude");
    git(ws.path, "commit", "--quiet", "-m", "link .claude");
    git(ws.path, "checkout", "--quiet", "main");
  });

  const purpose = await failedAlone(s);

  expect(purpose).toContain("the merge result the board opened in the task checkout has .claude as a symlink");
  expect(purpose).not.toContain(`task/${s.resolver.id}`);
});

// ADR 0536 決定5: どの版が届くかは tests/resolver-delivered-skills.test.ts が述べる —— ここは prompt と記録
const INJECTED_SKILL = ".tidepool/skills/guide/SKILL.md";
const rule = (side: string) => skill("guide").replace("Body.", `${side} rule.`);

/** guide を注入の列に持つ agent で解き手を拾わせ、起動した session の system prompt と spawn の記録を返す。 */
async function injectedResolver(name: string, sides: ResolverSides) {
  const s = await pickedUpResolver(
    name,
    sides,
    ({ db }, ws, resolver) => approveOurInstructions(db, ws, resolver, Object.keys(sides.ours ?? {})),
    { "agents/deckhand.md": "---\nversion: 1\nauthority: standard\ndescription: d\nprovider: anthropic\nskills: ['@workspace']\ninject_skills: [guide]\n---\nDeckhand body.\n" },
  );
  await vi.waitFor(() => expect(s.spawn()).toBeDefined());
  const { args } = s.spawn()!;
  return {
    system: readFileSync(args[args.indexOf("--append-system-prompt-file") + 1]!, "utf8"),
    spawned: latestEventOfTask(s.t.db, s.resolver.id, "worker_spawned")!.payload,
  };
}

it("conflict した skill を書く先の側の版から届けた spawn は、代えた skill を記録に残し、代えた path と版を prompt の1文で知らせる", async () => {
  const { system, spawned } = await injectedResolver("resolver-spawn-conflicted-skill", {
    base: { [INJECTED_SKILL]: rule("Base") },
    ours: { [INJECTED_SKILL]: rule("Our") },
    theirs: { [INJECTED_SKILL]: rule("Their") },
  });

  expect(system).toContain("Our rule.");
  expect(system).not.toContain("<<<<<<<");
  expect(system).toContain('The board gave you the text of ".tidepool/skills/guide" from your own task branch as it was before the merge in your checkout began, because that merge left conflicts there.');
  expect(spawned.write_target_instructions).toEqual([{ skill: "guide", path: ".tidepool/skills/guide" }]);
});

it("skill が conflict していない解き手の spawn は、merge の結果の版を届け、記録の欄も prompt の文も持たない", async () => {
  const { system, spawned } = await injectedResolver("resolver-spawn-merged-skill", {
    base: { [INJECTED_SKILL]: rule("Base") },
    theirs: { [INJECTED_SKILL]: rule("Their") },
  });

  expect(system).toContain("Their rule.");
  expect(system).not.toContain("before the merge in your checkout began");
  expect(spawned).not.toHaveProperty("write_target_instructions");
});
