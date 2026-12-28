import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { describeBeyondBranch } from "../src/beyond-branch.js";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { describeRefusal } from "../src/refused-entries.js";
import { pickupTask, registerTask } from "../src/tasks.js";
import { acceptWorkerTip, type WorkspaceConfig } from "../src/workspace.js";
import { addSubmodule, beyondBranchRefusal, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, submoduleSource } from "./harness.js";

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
  /** 書く口が完了を拒んだ文 —— 受理すれば undefined。 */
  const refusal = () => {
    try {
      acceptWorkerTip(db, place, task.id, NOW, "completion_gate");
      return undefined;
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      return err.message;
    }
  };
  return { db, task, place, refusal };
}

/** 入れ子の repo `paths` だけを名指す拒否文 —— 言い方そのものは tests/completion-commit-gate.test.ts が固定する。 */
const nestedRefusal = (...paths: string[]) => describeRefusal({ axis: "nested_repo", paths }, "complete_task");

/** `dir` を中身を1つ commit した入れ子の repo にする。 */
function nestedRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet");
  writeFileSync(join(dir, "main.rs"), "fn main() {}\n");
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "scaffold");
}

it.each([
  ["commit のある repo", (dir: string) => nestedRepo(dir)],
  ["git init だけの unborn な repo", (dir: string) => void git(dir, "init", "--quiet")],
  ["無関係の repo を指す gitfile", async (dir: string) => writeFileSync(join(dir, ".git"), `gitdir: ${join(await submoduleSource("nested-gate-gitfile-source"), ".git")}\n`)],
  [".git が他の repo への symlink", async (dir: string) => symlinkSync(join(await submoduleSource("nested-gate-symlink-source"), ".git"), join(dir, ".git"))],
])("checkout に置いた untracked の入れ子の repo(%s)を、完了の門の判定は path で名指して拒む", async (_, arrange) => {
  const s = await session();
  const dir = join(s.place.path, "scaffold");
  mkdirSync(dir);
  writeFileSync(join(dir, "main.rs"), "fn main() {}\n");
  await arrange(dir);

  expect(s.refusal()).toBe(nestedRefusal("scaffold"));
});

it("submodule だけを持つ tracked な dir を入れ子の repo にした形も名指す", async () => {
  const source = await submoduleSource("nested-gate-gitlink-parent-source");
  const s = await session((ws) => {
    git(ws.path, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source, "vendor/lib");
    git(ws.path, "commit", "-m", "add the library as a submodule");
  });
  git(join(s.place.path, "vendor"), "init", "--quiet");

  expect(s.refusal()).toBe(nestedRefusal("vendor"));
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

  expect(s.refusal()).toBe(nestedRefusal(path));
});

it("複数の入れ子の repo は、1つの当たりで全部名指される", async () => {
  const s = await session();
  nestedRepo(join(s.place.path, "scaffold"));
  nestedRepo(join(s.place.path, "tools", "vendor"));
  nestedRepo(join(s.place.path, "README.md.d"));

  expect(s.refusal()).toBe(nestedRefusal("README.md.d", "scaffold", "tools/vendor"));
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

  expect(s.refusal()).toBeUndefined();
});

it.each(["side", "README.md"])("checkout の中の linked worktree %s は、完了の門がブランチ外の作業として path で名指して拒む(ADR 0481)", async (path) => {
  const s = await session();
  if (path === "README.md") rmSync(join(s.place.path, path));
  git(s.place.path, "worktree", "add", "--quiet", "-b", "side", join(s.place.path, path));

  expect(beyondBranchRefusal(s.db, s.place, s.task.id, NOW)).toEqual([describeBeyondBranch({ kind: "linked_worktree", name: path }, `task/${s.task.id}`, path)]);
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

  expect(s.refusal()).toBe(nestedRefusal(path));
  expect(existsSync(marker)).toBe(false);
});
