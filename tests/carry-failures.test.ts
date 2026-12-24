import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { CheckoutHostError } from "../src/git.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { pickupTask, registerTask, type Task } from "../src/tasks.js";
import { NamedPlaceFetchError, recordTaskCheckoutTip, type TaskCheckoutPlace, UnknownWorkspaceError, type WorkspaceConfig, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { interceptGit, packingAt } from "./carried-verification-fixture.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, seedOtherTaskBranch, withHistoryOnlyBlob } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// What carrying a worker's tip into the named place answers when one of its own reads fails, for the declarations and cells of the failure table
// (ADR 0522) no other test covers. This pins today's behaviour: the issues the table names (src/failure-table.ts) decide the cells marked "copied".
// The reads that hit the time limit are in tests/worker-tree-git-timeout.test.ts.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
afterEach(() => void vi.unstubAllEnvs());

const NOW = new Date("2026-12-25T00:00:00.000Z");

interface Scene {
  db: Db;
  named: WorkspaceConfig;
  task: Task;
  place: TaskCheckoutPlace;
}

const register = (db: Db, title: string, parent_id?: string) => registerTask(db, { type: "work", title, purpose: "why", completion_criteria: "done", parent_id }, NOW, ...HUMAN_WEBUI);

async function pickedUp(name: string, seed?: (ws: WorkspaceConfig) => void): Promise<Scene> {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  const named = await makeWorkspace(name);
  seed?.(named);
  const task = pickupTask(db, register(db, "one"), "deckhand", NOW)!;
  return { db, named, task, place: (await prepareAtPickup(db, named, task)) as TaskCheckoutPlace };
}

const carry = ({ db, place, task }: Scene) => recordTaskCheckoutTip(db, place, task.id, NOW);

function failureOf(run: () => unknown): Error {
  try {
    run();
  } catch (err) {
    return err as Error;
  }
  throw new Error("nothing was thrown");
}

const objectsOf = (named: WorkspaceConfig) => join(named.path, ".git", "objects");
const corrupt = (named: WorkspaceConfig, id: string) => {
  const loose = join(objectsOf(named), id.slice(0, 2), id.slice(2));
  rmSync(loose);
  writeFileSync(loose, "not zlib");
};
/** The packs of the named place, and the loose files the board moved aside there. */
const putThere = (named: WorkspaceConfig) => ({
  packs: readdirSync(join(objectsOf(named), "pack")).filter((name) => name.endsWith(".pack")).length,
  movedAside: readdirSync(objectsOf(named)).filter((name) => name.startsWith("tidepool-damaged-")).length,
});

/** The fetch passes. */
async function sound(name: string): Promise<Scene> {
  const scene = await pickedUp(name);
  commitWork(scene.place.path, "work.txt", "work\n");
  return scene;
}

/** The fetch passes, and the check after it finds the blob `kept` damaged. */
async function damagedBlob(name: string): Promise<Scene & { kept: string }> {
  const scene = await pickedUp(name);
  commitWork(scene.place.path, "kept.txt", "kept by the worker\n");
  carry(scene);
  const kept = git(scene.place.path, "rev-parse", "HEAD:kept.txt");
  corrupt(scene.named, kept);
  commitWork(scene.place.path, "more.txt", "more\n");
  return { ...scene, kept };
}

/** The fetch itself fails on a damaged tree of the closure (ADR 0425 決定1). */
async function damagedTree(name: string): Promise<Scene> {
  const scene = await pickedUp(name, withHistoryOnlyBlob);
  corrupt(scene.named, git(scene.named.path, "rev-parse", "HEAD~1^{tree}"));
  commitWork(scene.place.path, "old.txt", "only in the history\n");
  return scene;
}

/** A git that fails without naming an object, and one that names a pack it never wrote, which fails the board's own rename. */
const UNNAMED = "cat >/dev/null; echo 'fatal: the reader broke' >&2; exit 128";
const NO_PACK = "cat >/dev/null; echo 0000; exit 0";
const DISK_FULL = "cat >/dev/null; echo 'fatal: write error: No space left on device' >&2; exit 128";
const FAILURES = [["git の道具の失敗", UNNAMED], ["型の付かない失敗", NO_PACK]] as const;

it.each(FAILURES)("fetch が落ちた後、名前の場所で読めない object を%sで名指せなければ、何も入れ直さず最初の失敗のまま投げる(ADR 0425 決定1)", async (_, failing) => {
  const scene = await damagedTree("carry-unnamed-damage");
  const before = putThere(scene.named);
  await interceptGit(packingAt("*/loose/read|*/carried/read", failing));

  const failure = failureOf(() => carry(scene));

  expect(failure).toBeInstanceOf(NamedPlaceFetchError);
  expect(failure.message).toContain("cannot be fetched into the named workspace");
  expect(failure.message).not.toMatch(/reinsert/i);
  expect(putThere(scene.named)).toEqual(before);
});

it("fetch が落ちた後の判定が tmp の容量切れで落ちれば、写しの host の失敗である(ADR 0433 決定5)", async () => {
  const scene = await damagedTree("carry-judging-disk-full");
  await interceptGit(packingAt("*/loose/read|*/carried/read", DISK_FULL));

  const failure = failureOf(() => carry(scene));

  expect(failure).toBeInstanceOf(CheckoutHostError);
  expect(failure.message).toContain("the board cannot make its copy of the task checkout's git files");
});

it.each(FAILURES)("運んだ後の確かめが%sで落ちれば、破損に数えて入れ直し、それでも読めなければ名前の場所の側の失敗である(ADR 0388 決定2)", async (_, failing) => {
  const scene = await sound("carry-check-fails");
  const { packs } = putThere(scene.named);
  await interceptGit(packingAt("*/carried/read", failing));

  const failure = failureOf(() => carry(scene));

  expect(failure).toBeInstanceOf(NamedPlaceFetchError);
  expect(failure.message).toMatch(/does not read whole in the named workspace: an object it holds is missing or corrupt there$/);
  expect(putThere(scene.named).packs).toBe(packs + 1);
});

it.each([
  ["運んだ後の確かめ", damagedBlob, "does not read whole in the named workspace: ", ", and reinserting it failed: "],
  ["落ちた fetch", damagedTree, "cannot be fetched into the named workspace: ", " Reinserting what did not read whole there failed: "],
] as const)("%sの後の入れ直しが落ちれば、名前の場所の側の失敗の文に理由を足し、容量切れなら host の失敗のまま投げる(ADR 0388 決定2 / ADR 0433 決定5)", async (_, damaged, carried, reinserting) => {
  const scene = await damaged("carry-reinsertion-fails");
  await interceptGit(packingAt("*/tidepool-reinsert-*", UNNAMED));

  const refused = failureOf(() => carry(scene));

  expect(refused).toBeInstanceOf(NamedPlaceFetchError);
  expect(refused.message).toContain(carried);
  expect(refused.message.split(reinserting)[1]).toContain("fatal: the reader broke");

  vi.unstubAllEnvs();
  await interceptGit(packingAt("*/tidepool-reinsert-*", DISK_FULL));
  const full = failureOf(() => carry(scene));

  expect(full).toBeInstanceOf(CheckoutHostError);
  expect(full.message).toContain("No space left on device");
  expect(full.message).not.toContain(reinserting);
});

it.each([
  ...FAILURES.map(([name, failing]) => [name, failing, NamedPlaceFetchError, ", and reinserting it failed: "] as const),
  ["host の失敗", DISK_FULL, CheckoutHostError, "the board cannot make its copy of the task checkout's git files"] as const,
])("入れ直した後、壊れた loose を退ける読みが%sで落ちれば、loose をその場に残して投げる(ADR 0388 決定2)", async (_, failing, type, said) => {
  const scene = await damagedBlob("carry-moving-aside-fails");
  const { packs } = putThere(scene.named);
  const checked = join(await tempDir("tidepool-carry-"), "checked");
  // the first read of the loose files is the check that finds the damage
  await interceptGit(packingAt("*/loose/read", `if [ -e "${checked}" ]; then ${failing}; fi; touch "${checked}"`));

  const failure = failureOf(() => carry(scene));

  expect(failure).toBeInstanceOf(type);
  expect(failure.message).toContain(said);
  expect(putThere(scene.named)).toEqual({ packs: packs + 1, movedAside: 0 });
  expect(readFileSync(join(objectsOf(scene.named), scene.kept.slice(0, 2), scene.kept.slice(2)), "utf8")).toBe("not zlib");
});

it.each([["git の道具の失敗", UNNAMED], ["host の失敗", DISK_FULL]])("欠けた object を名指す読みが%sで落ちても、運べない理由は変わらず名前の場所の側の失敗である", async (_, failing) => {
  const scene = await damagedBlob("carry-naming-fails");
  const asked = join(await tempDir("tidepool-carry-"), "asked");
  await interceptGit(`${packingAt("*/tidepool-reinsert-*", UNNAMED)}\nif [ "$1 $2" = "cat-file --batch-check" ]; then touch "${asked}"; ${failing}; fi`);

  const failure = failureOf(() => carry(scene));

  expect(existsSync(asked)).toBe(true);
  expect(failure).toBeInstanceOf(NamedPlaceFetchError);
  expect(failure.message).toMatch(/does not read whole in the named workspace: .* missing or corrupt there, and reinserting it failed: /);
});

/** A child whose tip merged its return branch, which had moved on since the child's branch was made. */
async function mergedReturnBranch(name: string): Promise<Scene & { parent: Task }> {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  const named = await makeWorkspace(name);
  const parent = register(db, "the parent");
  const forked = seedOtherTaskBranch(db, named, parent.id);
  const task = register(db, "the child", parent.id);
  const place = (await prepareAtPickup(db, named, task)) as TaskCheckoutPlace;
  const advanced = git(named.path, "commit-tree", `${forked}^{tree}`, "-p", forked, "-m", "a sibling's merge back");
  git(named.path, "update-ref", `refs/heads/task/${parent.id}`, advanced, forked);
  commitWork(place.path, "mine.txt", "my work\n");
  git(place.path, "fetch", "--quiet", named.path, `task/${parent.id}`);
  git(place.path, "merge", "--quiet", "--no-ff", "-m", "take in the return branch", "FETCH_HEAD");
  return { db, named, task, place, parent };
}

/** The tip is counted as holding the parent's commits: the return branch did not take them out of the count. */
function expectCounted(failure: Error, parent: Task, reason?: string): void {
  expect(failure, reason).toBeInstanceOf(DomainError);
  expect(failure.message, reason).toContain(`the task branch tip contains commits of task/${parent.id}, `);
}

// ADR 0417 決定2 takes the return branch's value out of the count
it.each([["git の道具の失敗", UNNAMED], ["host の失敗", DISK_FULL]])("帰り先の値が%sで読めなければ、除かずに他の task の commit に数える", async (_, failing) => {
  const { parent, ...scene } = await mergedReturnBranch("carry-return-value-git");
  await interceptGit(`if [ "$*" = "rev-parse --verify refs/heads/task/${parent.id}" ]; then ${failing}; fi`);

  expectCounted(failureOf(() => carry(scene)), parent);

  vi.unstubAllEnvs();
  expect(carry(scene)).toBe(git(scene.place.path, "rev-parse", "HEAD"));
});

it("帰り先を引く途中の宣言の読み直しが落ちても、型に依らず除かずに他の task の commit に数える", async () => {
  const { parent, ...scene } = await mergedReturnBranch("carry-return-value-declaration");
  const { db, named, place } = scene;
  const failures = [
    new UnknownWorkspaceError("reef"),
    new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" }),
    new WorkspaceRepoMismatchError("remembered another repo"),
    new RemoteRepositoryMismatchError("origin points elsewhere"),
    new TypeError("a board bug"),
  ];
  const prepare = db.prepare.bind(db);
  for (const failure of failures) {
    // The count reads the task's registration, then the declaration for the protected branch, then again for the return branch
    let reads: number | undefined;
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      const statement = prepare(sql);
      if (!sql.startsWith("SELECT * FROM events WHERE task_id = ? AND kind = ?")) return statement;
      return { get: (...args: [string, string, number]) => {
        if (args[1] === "task_registered") reads ??= 0;
        return statement.get(...args);
      } };
    }) as typeof db.prepare);
    const checkRememberedRepo = (declared: WorkspaceConfig) => {
      if (reads !== undefined && ++reads === 2) throw failure;
      return declared;
    };

    const refused = failureOf(() => carry({ ...scene, place: { ...place, namedPlace: { ...named, checkRememberedRepo } } }));

    expect(reads, failure.message).toBeGreaterThanOrEqual(2);
    expectCounted(refused, parent, failure.message);
    vi.restoreAllMocks();
  }
});
