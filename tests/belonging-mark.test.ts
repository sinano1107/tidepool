import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertRegistryBelongs, BelongingMarkMismatchError, claimBelongingMark, markNamedPlace, readBelongingMark, writeRegistryMark } from "../src/belonging-mark.js";
import { permissionConfig } from "../src/codex-worker.js";
import { type Db, openDb } from "../src/db.js";
import { assertLandingRefs, LandingRefCheckError } from "../src/landing.js";
import { openQuarantineQuestion } from "../src/quarantine.js";
import { loadRegistryOrStop } from "../src/registry-unreadable.js";
import { buildSandboxSettings } from "../src/sandbox.js";
import { registerTask } from "../src/tasks.js";
import { holdsBaseline, runPlaceReadPaths } from "../src/workspace.js";
import { FakeClock } from "./fakes.js";
import { HUMAN_WEBUI, initWorkspaceCheckout, makeWorkspace, prepareAtPickup } from "./harness.js";
import { breakRegistry, makeRegistry } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

let db: Db | undefined;
afterEach(() => db?.close());

// ADR 0436 決定3・4: 名前の場所の所属の印は、印が無ければ最初に使った家の識別子が付き、別の家の印なら食い違いとして止まる
describe("claimBelongingMark: 名前の場所の所属の印を照合する", () => {
  it("印の無い名前の場所には自分の家の印が付く", async () => {
    const { path } = await makeWorkspace("lagoon");

    claimBelongingMark(path, "home-a");

    expect(readBelongingMark(path)).toBe("home-a");
  });

  it("自分の家の印なら通り、印は変わらない", async () => {
    const { path } = await makeWorkspace("lagoon");
    claimBelongingMark(path, "home-a");

    expect(() => claimBelongingMark(path, "home-a")).not.toThrow();
    expect(readBelongingMark(path)).toBe("home-a");
  });

  it("別の家の印なら、印の家と自分の家の識別子を持つ食い違いで拒み、印を書き換えない —— workspaces の基点の外の名前の場所でも", async () => {
    // 照合は基点を受け取らない —— registry の entry の `path` が基点の外を指す名前の場所(この一時 dir)も同じに守る
    const { path } = await makeWorkspace("lagoon");
    claimBelongingMark(path, "home-a");

    const err = (() => {
      try {
        claimBelongingMark(path, "home-b");
      } catch (e) {
        return e;
      }
    })();

    expect(err).toBeInstanceOf(BelongingMarkMismatchError);
    expect(err).toMatchObject({ markHomeId: "home-a", boardHomeId: "home-b" });
    // 文は両方の家の識別子と、付け替えの出口のコマンドを名指す
    expect((err as Error).message).toContain("home-a");
    expect((err as Error).message).toContain("home-b");
    expect((err as Error).message).toContain("npm run mark-belonging");
    expect(readBelongingMark(path)).toBe("home-a");
  });

  it("git dir がまだ無い場所には何も付けない", async () => {
    const path = join(await tempDir("tidepool-unborn-"), "room");

    claimBelongingMark(path, "home-a");

    expect(readBelongingMark(path)).toBeUndefined();
  });
});

// ADR 0436 決定3: 印を付け替えるのは人間だけ —— 人間が打つコマンドが置き、付け替えは前の家の識別子を言ってから書く
describe("markNamedPlace: 印を置く・付け替えるコマンド", () => {
  it("印の無い名前の場所には印を置き、前の印を言わない", async () => {
    const { path } = await makeWorkspace("lagoon");
    const reported: string[] = [];

    markNamedPlace(path, "home-a", (previous) => reported.push(previous));

    expect(reported).toEqual([]);
    expect(readBelongingMark(path)).toBe("home-a");
  });

  it("付け替えは前の家の識別子を書く前に言い、新しい家の印を書く", async () => {
    const { path } = await makeWorkspace("lagoon");
    claimBelongingMark(path, "home-a");
    const reported: Array<{ previous: string; onDisk: string | undefined }> = [];

    markNamedPlace(path, "home-b", (previous) => reported.push({ previous, onDisk: readBelongingMark(path) }));

    expect(reported).toEqual([{ previous: "home-a", onDisk: "home-a" }]);
    expect(readBelongingMark(path)).toBe("home-b");
  });

  it("自分の git dir を持たない場所には置かずに拒む", async () => {
    const path = await tempDir("tidepool-not-a-place-");

    expect(() => markNamedPlace(path, "home-a", () => {})).toThrow("has no .git directory");
    expect(readBelongingMark(path)).toBeUndefined();
  });
});

// ADR 0436 決定3・4: registry の印は commit した file で、盤面は読みと push の前に自分の家に照らす
describe("assertRegistryBelongs: registry の所属の印を照合する", () => {
  const commitOf = (dir: string) => execFileSync("git", ["rev-parse", "main"], { cwd: dir }).toString().trim();
  const refusal = (dir: string, homeId: string) => {
    try {
      assertRegistryBelongs(dir, commitOf(dir), homeId);
    } catch (err) {
      return (err as Error).message;
    }
    return undefined;
  };

  it("自分の家の印なら通る", async () => {
    const dir = await makeRegistry({}, undefined, "home-a");

    expect(refusal(dir, "home-a")).toBeUndefined();
  });

  it("別の家の印なら、印の家と自分の家の識別子と、印を置くコマンドを言って拒む", async () => {
    const message = refusal(await makeRegistry({}, undefined, "home-a"), "home-b");

    expect(message).toContain("belonging mark of board home home-a");
    expect(message).toContain("this board's home home-b");
    expect(message).toContain("npm run mark-belonging -- --registry");
  });

  // 空の file や file でない印は、印が無いのと同じ —— git の見出しや tree を家の識別子と読まない
  it.each([
    ["無い", async () => makeRegistry({}, undefined, null)],
    ["空", async () => commitMark(await makeRegistry({}, undefined, null), (dir) => writeRegistryMark(dir, ""))],
    ["file でない", async () => commitMark(await makeRegistry({}, undefined, null), (dir) => {
      const name = writeRegistryMark(dir, "home-a");
      rmSync(join(dir, name));
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "inside"), "home-a\n");
    })],
  ])("印が%sと、印が無いと言い、印を置くコマンドを言って拒む", async (_case, registry) => {
    const message = refusal(await registry(), "home-a");

    expect(message).toContain("carries no belonging mark");
    expect(message).toContain("npm run mark-belonging -- --registry");
  });

  // 読みは印を中身より先に照合する —— 別の家の registry は、中身が壊れていても印で止まり出口を名指す
  it("中身の壊れた別の家の registry は、盤面の読みで印の食い違いとして止まる", async () => {
    const dir = await makeRegistry({}, undefined, "home-a");
    breakRegistry(dir);

    expect(() => loadRegistryOrStop(openDb(":memory:"), { dir, mode: "purely-local", homeId: "home-b" }, new FakeClock())).toThrow("npm run mark-belonging -- --registry");
  });
});

/** registry の working tree を `write` で変えて main に commit する。 */
function commitMark(dir: string, write: (dir: string) => void): string {
  write(dir);
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "mark"], { cwd: dir });
  return dir;
}

// ADR 0436 決定3: 印は worker の sandbox が書けない場所に置く —— 書く worker(work)は task の checkout と task temp にだけ書ける
it("Claude と Codex の work worker の sandbox の書ける範囲に、名前の場所の印は入らない", async () => {
  const base = realpathSync(await tempDir("tidepool-workspaces-"));
  mkdirSync(join(base, "lagoon"));
  const named = await initWorkspaceCheckout(join(base, "lagoon"), "lagoon");
  claimBelongingMark(named.path, "home-a");
  db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "work", purpose: "why", completion_criteria: "done" }, new Date(), ...HUMAN_WEBUI);
  const place = await prepareAtPickup(db, named, task, { workspacesBaseDir: base });
  const taskTemp = realpathSync(await tempDir("tidepool-task-temp-"));
  const configDir = realpathSync(await tempDir("tidepool-config-dir-"));

  const claude = buildSandboxSettings({ taskType: "work", workspacePath: place.path, taskTemp, configDir, subagentLedger: "/dev/null", lib64: false, readPaths: runPlaceReadPaths(place) });
  const codexFilesystem = permissionConfig("work", place.path, taskTemp, "/usr/local/bin/codex", [], runPlaceReadPaths(place), []).find((line) => line.includes(".filesystem="))!;
  const codexWritable = [...codexFilesystem.matchAll(/"(\/[^"]*)"="write"/g)].map(([, path]) => path!);
  expect(claude.sandbox.filesystem.allowWrite).toContain(place.path);
  // Codex の work は task の checkout 自身の `.git` に書ける —— 名前の場所の `.git` ではない
  expect(codexWritable).toEqual(expect.arrayContaining([place.path, join(place.path, ".git")]));
  const writable = [...claude.sandbox.filesystem.allowWrite, ...codexWritable];

  // 印は名前の場所の git dir にある —— その dir の祖先か中にある根なら、worker はそこに書ける
  const gitDir = join(named.path, ".git");
  const within = (ancestor: string, path: string) => !relative(ancestor, path).startsWith("..") && !isAbsolute(relative(ancestor, path));
  expect(writable.filter((root) => within(root, gitDir) || within(gitDir, root))).toEqual([]);
});

// ADR 0436 決定3・4: 最初の撮りの後の扉も、名前の場所の git を動かす前に印を照らす —— 着地はその workspace の Quarantine で止まる
it("基準の行を持つ名前の着地の前の比較は、別の家の印の名前の場所をその workspace の Quarantine にして拒む", async () => {
  const workspace = await makeWorkspace("reef");
  db = openDb(":memory:");
  const now = new Date();
  assertLandingRefs(db, workspace, undefined, undefined, now);
  expect(holdsBaseline(db, workspace.name)).toBe(true);
  claimBelongingMark(workspace.path, "another-board-home");

  expect(() => assertLandingRefs(db!, workspace, undefined, { homeId: "this-board-home" }, now)).toThrow(LandingRefCheckError);
  expect(openQuarantineQuestion(db, "workspace", workspace.name)).toBeDefined();
});
