import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import { latestEventOfTask } from "../src/events.js";
import { getTask, pickupTask } from "../src/tasks.js";
import { SpawnWithheldSectionsMismatchError } from "../src/withheld-sections.js";
import { boardRefWriter, openedCheckoutTree, prepareWithheldSections, recordTaskCheckoutTip, refusedEntries, releaseWorkspace } from "../src/workspace.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace, prepareAtPickup, SETUP_REF_WRITE } from "./harness.js";
import { conflictedResolver, type ResolverSides, resolveConflict } from "./resolver-fixture.js";

// ADR 0531: 起動前の判定が読むのは、盤面が checkout に開いた tree —— 解き手の checkout では HEAD と記録した相手側の merge の結果。
// scheduler と Claude の起動がこれを読むことは tests/resolver-spawn.test.ts が述べる。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-26T00:00:00.000Z");
const DECLARATION = ".tidepool/worker-instructions.yaml";
const DECLARED = 'AGENTS.md: ["## Local"]\n';
const guide = (tests: string) => `# Guide\n\n## Local\n\nUse gh.\n\n## Tests\n\n${tests}\n`;
const withheld = (tests: string) => `# Guide\n\n## Tests\n\n${tests}\n`;

type Opened = Awaited<ReturnType<typeof openedResolver>>;

/** 解き手(`conflictedResolver`)を拾って checkout を開く。 */
async function openedResolver(name: string, sides: ResolverSides) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace(name);
  const resolver = pickupTask(db, conflictedResolver(db, ws, NOW, sides), "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, resolver);
  return {
    db,
    ws,
    resolver,
    place,
    read: (path: string) => readFileSync(join(place.path, path), "utf8"),
    prepare: () => {
      const { tree, conflicted } = openedCheckoutTree(db, ws, resolver.id, git(place.path, "rev-parse", "HEAD"));
      prepareWithheldSections(db, ws, resolver, { checkout: place.path, source: tree, checkoutTree: tree, conflicted }, NOW);
    },
  };
}

const recorded = (s: Opened) => latestEventOfTask(s.db, s.resolver.id, "worker_withheld_sections")?.payload;

it.each(["protected branch", "child"] as const)("相手側(%s)が変えた指示の file は相手側の版から節を落として届き、解決の commit は相手側の版を持って完了の門を通る", async (counterpart) => {
  const s = await openedResolver("opened-tree-changed-guide", {
    base: { "AGENTS.md": guide("Run npm test."), [DECLARATION]: DECLARED },
    theirs: { "AGENTS.md": guide("Run npm run check.") },
    counterpart,
  });

  s.prepare();

  expect(s.read("AGENTS.md")).toBe(withheld("Run npm run check."));
  resolveConflict(s.place);
  const judged = recordTaskCheckoutTip(s.db, s.place, s.resolver.id, NOW, (tip, changedPaths, beyondBranch) => ({
    tip,
    changed: changedPaths(),
    beyondBranch,
    refusal: refusedEntries(s.db, s.ws, getTask(s.db, s.resolver.id)!, () => NOW, tip).refusal,
  }));
  expect(judged).toMatchObject({ refusal: undefined, changed: [], beyondBranch: [] });
  expect(git(s.ws.path, "show", `${judged.tip}:AGENTS.md`)).toBe(guide("Run npm run check.").trimEnd());
});

it("merge で初めて入った宣言が名指す節も落ちる", async () => {
  const s = await openedResolver("opened-tree-new-declaration", { base: { "AGENTS.md": guide("Run npm test.") }, theirs: { [DECLARATION]: DECLARED } });

  s.prepare();

  expect(s.read("AGENTS.md")).toBe(withheld("Run npm test."));
});

const CONFLICTED_GUIDE = {
  ours: { "AGENTS.md": guide("Run npm run ours.") },
  theirs: { "AGENTS.md": guide("Run npm run theirs.") },
};

// ADR 0531 決定3: 落とせば印が途中で切れて解けない
it("conflict した指示の file は印の付いたまま届き、ほかに落とす file が無くても、落とさなかったことが記録に残る", async () => {
  const s = await openedResolver("opened-tree-conflicted-guide", { ...CONFLICTED_GUIDE, base: { "AGENTS.md": guide("Run npm test."), [DECLARATION]: DECLARED } });
  const marked = s.read("AGENTS.md");
  expect(marked).toContain("<<<<<<< HEAD");

  s.prepare();

  expect(s.read("AGENTS.md")).toBe(marked);
  expect(recorded(s)).toMatchObject({ sections: [], written: [], conflicted: ["AGENTS.md"] });
});

it("conflict した指示の file があっても、conflict していない宣言された file からは節が落ちる", async () => {
  const s = await openedResolver("opened-tree-other-guide", {
    ...CONFLICTED_GUIDE,
    base: { "AGENTS.md": guide("Run npm test."), "docs/AGENTS.md": guide("Run the docs build."), [DECLARATION]: `${DECLARED}docs/AGENTS.md: ["## Local"]\n` },
  });

  s.prepare();

  expect(s.read("docs/AGENTS.md")).toBe(withheld("Run the docs build."));
  expect(recorded(s)).toMatchObject({ sections: [{ path: "docs/AGENTS.md", heading: "## Local" }], conflicted: ["AGENTS.md"] });
});

// 見出しの行が conflict に入れば、印の付いた本文では見出しの数が当てにならない
it("conflict した指示の file の見出しは検査しない", async () => {
  const s = await openedResolver("opened-tree-conflicted-heading", {
    base: { "AGENTS.md": guide("Run npm test."), [DECLARATION]: DECLARED },
    ours: { "AGENTS.md": guide("Run npm test.").replace("## Local", "## Local (ours)") },
    theirs: { "AGENTS.md": guide("Run npm test.").replace("## Local", "Read this first.\n## Local") },
  });
  expect(s.read("AGENTS.md").match(/^## Local$/gm)).toHaveLength(2);

  expect(() => s.prepare()).not.toThrow();
});

// ADR 0531 決定4: 片側の削除との conflict は印を残さず、読める宣言に見える
it.each([
  ["両側が変えた", 'AGENTS.md: ["## Tests"]\n'],
  ["片側が消した", undefined],
])("節の宣言そのものが conflict していれば(%s)、task の失敗の型で投げる", async (_, theirs) => {
  const s = await openedResolver("opened-tree-conflicted-declaration", {
    base: { "AGENTS.md": guide("Run npm test."), [DECLARATION]: DECLARED },
    ours: { [DECLARATION]: 'AGENTS.md: ["# Guide > ## Local"]\n' },
    theirs: { [DECLARATION]: theirs },
  });

  const thrown = (() => {
    try {
      s.prepare();
    } catch (err) {
      return err;
    }
  })();

  expect(thrown).toBeInstanceOf(SpawnWithheldSectionsMismatchError);
  expect((thrown as Error).message).toContain("it has merge conflicts");
});

it("checkout を開いた後に保護ブランチが進んでも、開いたときに記録した相手側の値で判じる", async () => {
  const s = await openedResolver("opened-tree-protected-advances", {
    base: { "AGENTS.md": guide("Run npm test."), [DECLARATION]: DECLARED },
    theirs: { "AGENTS.md": guide("Run npm run check.") },
  });
  commitWork(s.ws.path, "AGENTS.md", guide("Run npm run later."));

  s.prepare();

  expect(s.read("AGENTS.md")).toBe(withheld("Run npm run check."));
});

/** 解き手が merge を解いて commit し、完了せずに終わって拾い直される。`between` は拾い直しの前に起きること。 */
async function repickedAfterResolving(name: string, between: (s: Opened) => void = () => {}) {
  const s = await openedResolver(name, {});
  resolveConflict(s.place);
  releaseWorkspace(s.db, s.place, getTask(s.db, s.resolver.id)!, NOW);
  between(s);
  const { path } = await prepareAtPickup(s.db, s.ws, getTask(s.db, s.resolver.id)!);
  const head = git(path, "rev-parse", "HEAD");
  return { ws: s.ws, head, opened: openedCheckoutTree(s.db, s.ws, s.resolver.id, head) };
}

it("HEAD がすでに相手側を含む拾い直しでは、HEAD で判じる", async () => {
  const { head, opened } = await repickedAfterResolving("opened-tree-repicked");

  expect(opened).toEqual({ tree: head, conflicted: [] });
});

// ADR 0531 決定2: 差分の始点の ref は書く先と相手側の merge なので、解いた後の HEAD から始めた merge とは違う
it("解いた後に保護ブランチが進んだ拾い直しでは、その HEAD と新しく記録した相手側の merge の結果で判じる", async () => {
  const { ws, opened } = await repickedAfterResolving("opened-tree-repicked-moved", ({ db, ws: named }) => {
    git(named.path, "checkout", "--quiet", "--detach", "main");
    commitWork(named.path, "later.txt", "later\n");
    const moved = git(named.path, "rev-parse", "HEAD");
    git(named.path, "checkout", "--quiet", "main");
    boardRefWriter(db, named, SETUP_REF_WRITE)("refs/heads/main", moved, () => git(named.path, "merge", "--quiet", "--ff-only", moved));
  });

  expect(opened.conflicted).toEqual([]);
  expect(git(ws.path, "show", `${opened.tree}:conflict.txt`)).toBe("our version\ntheir version");
  expect(git(ws.path, "show", `${opened.tree}:later.txt`)).toBe("later");
});
