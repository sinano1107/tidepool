import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readRegistryMark } from "../src/belonging-mark.js";
import { createBoardHome, resolveBoardPlaces } from "../src/board-home.js";
import { openDb } from "../src/db.js";
import { loadRegistryOrStop } from "../src/registry-unreadable.js";
import { makeRegistry } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

/** 家を作り、`mark` の印を持つ既存の registry を家の registry clone の場所へ clone する。`origin` が false なら remote を外す(purely-local)。 */
async function homeWithRegistry(mark: string | null, origin: boolean) {
  const root = await tempDir("tidepool-mark-registry-");
  const home = join(root, "home");
  const { identifier } = createBoardHome(home);
  const remote = join(root, "origin.git");
  git(root, "clone", "--quiet", "--bare", await makeRegistry({}, undefined, mark), remote);
  const clone = resolveBoardPlaces({ TIDEPOOL_HOME: home }).registryDir;
  git(root, "clone", "--quiet", remote, clone);
  git(clone, "config", "user.name", "Registry Owner");
  git(clone, "config", "user.email", "owner@example.com");
  if (!origin) git(clone, "remote", "remove", "origin");
  return { home, identifier, remote, clone };
}

function runMark(home: string) {
  return spawnSync("npm", ["run", "--silent", "mark-belonging", "--", "--registry"], { cwd: ROOT, env: { ...process.env, TIDEPOOL_HOME: home }, encoding: "utf8" });
}

// ADR 0436 決定3 / ADR 0052: 既存の registry に印の commit を作る。保護ブランチへは人間の merge を通して入れる
describe("npm run mark-belonging -- --registry", () => {
  it("origin を持つ registry には、印の commit を新しいブランチへ push し、main は動かさない —— 人間が merge すれば盤面が読める", async () => {
    const { home, identifier, remote, clone } = await homeWithRegistry("another-board-home", true);
    const main = git(remote, "rev-parse", "main");

    const result = runMark(home);

    expect(result.status, result.stderr).toBe(0);
    // 付け替えは前の家の識別子を表示する
    expect(result.stdout).toContain("another-board-home");
    expect(git(remote, "rev-parse", "main")).toBe(main);
    const branch = git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n").find((name) => name !== "main")!;
    expect(result.stdout).toContain(branch);
    expect(result.stdout).toContain("merge");
    expect(git(remote, "merge-base", "--is-ancestor", main, branch)).toBe("");

    // 人間の merge の代わり
    git(remote, "update-ref", "refs/heads/main", git(remote, "rev-parse", branch));
    git(clone, "fetch", "--quiet", "origin");
    expect(() => loadRegistryOrStop(openDb(":memory:"), { dir: clone, mode: "remote-backed", homeId: identifier })).not.toThrow();
  });

  it("origin の無い registry には、印の commit を local の main へ直接置く。印が既に自分の家なら commit を作らない", async () => {
    const { home, identifier, clone } = await homeWithRegistry(null, false);
    const before = git(clone, "rev-parse", "main");

    const first = runMark(home);
    const marked = git(clone, "rev-parse", "main");
    const second = runMark(home);

    expect(first.status, first.stderr).toBe(0);
    expect(git(clone, "rev-parse", "main^")).toBe(before);
    expect(readRegistryMark(clone, marked)).toBe(identifier);
    // registry clone の checkout も着地に揃う
    expect(git(clone, "status", "--porcelain")).toBe("");
    expect(second.status, second.stderr).toBe(0);
    expect(git(clone, "rev-parse", "main")).toBe(marked);
    expect(second.stdout).toContain("already");
  });
});
