import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import { getTask, pickupTask, registerTask } from "../src/tasks.js";
import { recordTaskCheckoutTip, refusedEntries, type WorkspaceConfig } from "../src/workspace.js";
import { addSubmodule, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, submoduleSource } from "./harness.js";

// ADR 0494 決定1: 記録が持てない入れ子の repo は、完了の門が拒む entry の4つ目の軸

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-12T00:00:00.000Z");

/** `seed` は pickup の前に名前の場所へ置く setup。 */
async function session(seed?: (ws: WorkspaceConfig) => void | Promise<void>) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("nested-repo-gate");
  await seed?.(ws);
  const task = pickupTask(db, registerTask(db, { type: "work", title: "w", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI), "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, task);
  /** 完了の門の判定(mcp の `recordedTipCheck` と同じく、記録した tip と同じ写しの worktree の読みを渡す)の最初の当たり。 */
  const judge = () =>
    recordTaskCheckoutTip(db, place, task.id, NOW, (tip, _changed, _beyond, nestedRepos) => refusedEntries(db, ws, getTask(db, task.id)!, () => NOW, tip, nestedRepos).refusal);
  /** 同じ写しで数えた入れ子の repo と、同じ読みで判じたブランチ外の作業。 */
  const read = () => recordTaskCheckoutTip(db, place, task.id, NOW, (_tip, _changed, beyond, nestedRepos) => ({ nested: nestedRepos(), beyond }));
  return { db, ws, task, place, judge, read };
}

/** `dir` を中身を1つ commit した入れ子の repo にする。 */
function nestedRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet");
  writeFileSync(join(dir, "main.rs"), "fn main() {}\n");
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "scaffold");
}

it("checkout に置いた untracked の入れ子の repo を、完了の門の判定は path で名指して拒む", async () => {
  const s = await session();
  nestedRepo(join(s.place.path, "scaffold"));

  expect(s.judge()).toEqual({ axis: "nested_repo", paths: ["scaffold"] });
});

it.each([
  ["tracked な dir", "src"],
  ["tracked な file", "README.md"],
])("%s を入れ子の repo にした形も、完了の門の判定は path で名指して拒む", async (_, path) => {
  const s = await session();
  if (path === "src") {
    mkdirSync(join(s.place.path, "src"));
    commitWork(s.place.path, "src/lib.rs", "pub fn f() {}\n");
  } else rmSync(join(s.place.path, path));
  nestedRepo(join(s.place.path, path));

  expect(s.judge()).toEqual({ axis: "nested_repo", paths: [path] });
});

it("複数の入れ子の repo は、1つの当たりで全部名指される", async () => {
  const s = await session();
  nestedRepo(join(s.place.path, "scaffold"));
  nestedRepo(join(s.place.path, "tools", "vendor"));
  nestedRepo(join(s.place.path, "README.md.d"));

  expect(s.judge()).toEqual({ axis: "nested_repo", paths: ["README.md.d", "scaffold", "tools/vendor"] });
});

it("ignore された入れ子の repo と、base の gitlink を populate した submodule は数えない(ADR 0494 決定1・射程の境界)", async () => {
  const source = await submoduleSource("nested-repo-gate-source");
  const s = await session((ws) => {
    addSubmodule(ws.path, source);
    commitWork(ws.path, ".gitignore", "ign/\n");
  });
  rmSync(join(s.place.path, "mod"), { recursive: true, force: true });
  git(s.place.path, "-c", "protocol.file.allow=always", "clone", "--quiet", source, "mod");
  nestedRepo(join(s.place.path, "ign", "repo"));

  expect(s.read().nested).toEqual([]);
  expect(s.judge()).toBeUndefined();
});

it("checkout の中に実体がある linked worktree は入れ子の repo に数えず、ブランチ外の作業が名指す(ADR 0481)", async () => {
  const s = await session();
  git(s.place.path, "worktree", "add", "--quiet", "-b", "side", join(s.place.path, "side"));

  const { nested, beyond } = s.read();

  expect(nested).toEqual([]);
  expect(beyond).toContainEqual({ kind: "linked_worktree", name: "side" });
});

it.each(["scaffold", "src", "README.md"])("入れ子の repo %s の .git/config の filter.*.clean と hook は、判定の間に走らない", async (path) => {
  const s = await session();
  if (path === "src") {
    mkdirSync(join(s.place.path, "src"));
    commitWork(s.place.path, "src/lib.rs", "pub fn f() {}\n");
  } else if (path === "README.md") rmSync(join(s.place.path, path));
  const dir = join(s.place.path, path);
  nestedRepo(dir);
  const marker = join(s.place.path, "..", `ran-${path}`);
  git(dir, "config", "filter.probe.clean", `touch ${marker}; cat`);
  writeFileSync(join(dir, ".gitattributes"), "* filter=probe\n");
  for (const hook of ["post-index-change", "pre-commit", "post-checkout"]) {
    writeFileSync(join(dir, ".git", "hooks", hook), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(dir, ".git", "hooks", hook), 0o755);
  }
  writeFileSync(join(dir, "main.rs"), "fn main() { edited(); }\n");

  expect(s.judge()).toEqual({ axis: "nested_repo", paths: [path] });
  expect(existsSync(marker)).toBe(false);
});

it("tracked な path に置いた linked worktree も入れ子の repo に数えず、門の status の読みはその path を外す(ADR 0494 決定1)", async () => {
  const s = await session();
  rmSync(join(s.place.path, "README.md"));
  git(s.place.path, "worktree", "add", "--quiet", "-b", "side", join(s.place.path, "README.md"));

  const read = recordTaskCheckoutTip(s.db, s.place, s.task.id, NOW, (_tip, changed, _beyond, nestedRepos) => ({ nested: nestedRepos(), changed: changed() }));

  expect(read).toEqual({ nested: [], changed: [] });
});
