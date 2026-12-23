import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createBoardHome, resolveBoardPlaces } from "../src/board-home.js";
import { openDb } from "../src/db.js";
import { loadRegistryOrStop } from "../src/registry-unreadable.js";
import { FakeClock } from "./fakes.js";
import { makeRegistry } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

/** 家を作り、`mark` の印を持つ既存の registry(bare な origin を持つ)を家の registry clone の場所へ clone する。 */
async function homeWithRegistry(mark: string | null) {
  const root = await tempDir("tidepool-mark-registry-");
  const home = join(root, "home");
  const { identifier } = createBoardHome(home);
  const remote = join(root, "origin.git");
  git(root, "clone", "--quiet", "--bare", await makeRegistry({}, undefined, mark), remote);
  const clone = resolveBoardPlaces({ TIDEPOOL_HOME: home }).registryDir;
  git(root, "clone", "--quiet", remote, clone);
  git(clone, "config", "user.name", "Registry Owner");
  git(clone, "config", "user.email", "owner@example.com");
  return { home, identifier, remote, clone };
}

const branchesOf = (remote: string) => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n");

function runMark(home: string) {
  return spawnSync("npm", ["run", "--silent", "mark-belonging", "--", "--registry"], { cwd: ROOT, env: { ...process.env, TIDEPOOL_HOME: home }, encoding: "utf8" });
}

// ADR 0436 決定3 / ADR 0052 決定1: 既存の registry に印の commit を作る。保護ブランチへは人間の merge を通して入れる
describe("npm run mark-belonging -- --registry", () => {
  it("印の commit を新しいブランチへ push し、main は動かさない —— 人間が merge すれば盤面が読め、打ち直しても commit を作らない", async () => {
    const { home, identifier, remote, clone } = await homeWithRegistry("another-board-home");
    const main = git(remote, "rev-parse", "main");

    const result = runMark(home);

    expect(result.status, result.stderr).toBe(0);
    // 付け替えは前の家の識別子を表示する
    expect(result.stdout).toContain("another-board-home");
    expect(git(remote, "rev-parse", "main")).toBe(main);
    const branch = branchesOf(remote).find((name) => name !== "main")!;
    expect(result.stdout).toContain(branch);
    expect(result.stdout).toContain("merge");
    expect(git(remote, "merge-base", "--is-ancestor", main, branch)).toBe("");

    // 人間の merge の代わり
    git(remote, "update-ref", "refs/heads/main", git(remote, "rev-parse", branch));
    git(clone, "fetch", "--quiet", "origin");
    expect(() => loadRegistryOrStop(openDb(":memory:"), { dir: clone, mode: "remote-backed", homeId: identifier }, new FakeClock())).not.toThrow();

    const again = runMark(home);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain("already");
    expect(branchesOf(remote)).toHaveLength(2);
  });
});
