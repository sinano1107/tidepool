import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { BelongingMarkMismatchError, claimBelongingMark } from "../src/belonging-mark.js";
import { type Db, openDb } from "../src/db.js";
import { listEventsOfKinds } from "../src/events.js";
import { CheckoutHostError, GitToolError } from "../src/git.js";
import { assertLandingRefs, LandingRefCheckError } from "../src/landing.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { openQuarantineValues } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import {
  assertWorkspaceBelongingMark,
  boardRefWriter,
  DeclaredRepoMismatchError,
  holdsBaseline,
  leftoverStateExit,
  NamedPlaceSideError,
  UnknownWorkspaceError,
  type WorkspaceConfig,
  WorkspaceRepoMismatchError,
  type WorkspaceResolver,
} from "../src/workspace.js";
import { dropBoardBeforeFold, GIT_FIXTURE_TEST_TIMEOUT, git, leaveBaseline, makeWorkspace, quarantineQuestion, SETUP_REF_WRITE, shimGit } from "./harness.js";
import { breakPackedRefs, repairPackedRefs } from "./landing-fixture.js";
import { commitWorkspaceDeletion, makeRegistry, setWorkspaceEntry } from "./registry-fixture.js";

// Where the landing's ref check, the confirmation before a first capture and the reads of the ref baseline send a failure (ADR 0522), where no
// other test says it, or says it without the exact reason and refusal. What a git that cannot read the refs does to a rested place is in
// landing-3 and landing-4.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-24T00:00:00.000Z");
const HOME = { homeId: "this-board-home" };
const NO_SPACE = "fatal: write error: No space left on device";

function board(): Db {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  return db;
}

/** A named place the board holds a baseline for. */
async function rested(db: Db, name: string): Promise<WorkspaceConfig> {
  const workspace = await makeWorkspace(name);
  await leaveBaseline(db, workspace);
  return workspace;
}

/** From now on, the git calls that carry `argument` in `dir` fail with `stderr`; the result ends that. */
async function failGit(argument: string, stderr: string, dir: string): Promise<() => void> {
  const path = process.env.PATH;
  await shimGit({ fails: [argument, stderr, realpathSync(dir)] });
  return () => {
    process.env.PATH = path;
  };
}

function thrownBy(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("nothing was thrown");
}

/** The reason an open workspace Quarantine gives: its text up to the board's own sentences. */
const reasonOf = (db: Db, name: string) => quarantineQuestion(db, "workspace", name)!.purpose.replace(/ (?:Workspaces that have not captured|Tasks in this workspace)[\s\S]*$/, "");

/** `refused` is the subclass the convergence reads as a Quarantine; `failed` is the class it reads as the root's own failure. */
function refCheck(db: Db, workspace: WorkspaceConfig, { resolve, boardState }: { resolve?: WorkspaceResolver; boardState?: typeof HOME } = {}) {
  const error = thrownBy(() => assertLandingRefs(db, workspace, resolve, boardState, NOW));
  const kind = !(error instanceof LandingRefCheckError) ? "as thrown" : error.constructor === LandingRefCheckError ? "failed" : "refused";
  return { kind, error, message: error.message };
}

const unverified = (name: string, why: string) => `could not verify refs for workspace "${name}" before landing: ${why}`;
const answerFirst = (name: string) => `; answer the quarantine question of workspace "${name}" before landing`;
const isQuarantined = (name: string) => `workspace "${name}" is quarantined and needs human attention before landing; answer its quarantine question`;

// landing-3 and landing-4 pin that a moved ref stops the workspace; this adds the question's exact reason and the refusal's end
it("基準の比較が動いた ref を見つければ、その文のまま workspace を止め、着地には答える question を足して返す", async () => {
  const db = board();
  const reef = await rested(db, "reef");
  git(reef.path, "tag", "intruder");
  const reason = `workspace reef: refs changed before landing read them — now: ${git(reef.path, "rev-parse", "main")} refs/tags/intruder`;

  expect(refCheck(db, reef)).toMatchObject({ kind: "refused", message: `${reason}${answerFirst("reef")}` });
  expect(reasonOf(db, "reef")).toBe(`${reason}.`);
});

it("基準を持つ workspace の ref が host の失敗で読めなければ、どこも止めず、確かめられなかったと言う根の失敗になる(ADR 0545 決定2)", async () => {
  const db = board();
  const reef = await rested(db, "reef");
  await failGit("for-each-ref", NO_SPACE, reef.path);

  const { kind, message } = refCheck(db, reef);

  expect(kind).toBe("failed");
  expect(message).toContain(unverified("reef", "the host is out of space: Command failed: git for-each-ref "));
  expect(openQuarantineValues(db, "workspace")).toEqual([]);
});

// belonging-mark pins that the workspace stops; this adds which text the question and the refusal carry
it("基準を持つ workspace の印が別の家を指せば、照合が印の文で止め、着地には確かめられなかったと返す(ADR 0436 決定4)", async () => {
  const db = board();
  const reef = await rested(db, "reef");
  claimBelongingMark(reef.path, "another-board-home");
  const { message } = new BelongingMarkMismatchError(reef.path, "another-board-home", HOME.homeId);

  expect(refCheck(db, reef, { boardState: HOME })).toMatchObject({ kind: "refused", message: `${unverified("reef", message)}${answerFirst("reef")}` });
  expect(reasonOf(db, "reef")).toBe(message);
});

/** A mark the file system cannot read: the named place's side, with a baseline or without one (ADR 0545 決定3). */
const unreadableMark = (place: WorkspaceConfig) => mkdirSync(join(place.path, ".git", "tidepool-board-home"));

it("基準を持つ workspace の印が読めなければ、照合は止めず、ref の確認が確かめられなかったと言って止める", async () => {
  const db = board();
  const reef = await rested(db, "reef");
  unreadableMark(reef);
  const reason = unverified("reef", "EISDIR: illegal operation on a directory, read");

  expect(refCheck(db, reef, { boardState: HOME })).toMatchObject({ kind: "refused", message: `${reason}${answerFirst("reef")}` });
  expect(reasonOf(db, "reef")).toBe(`${reason}.`);
});

it("印の照合は、別の家の印なら workspace を止めてから、読めない印なら止めずに、受けた失敗を投げる", async () => {
  const db = board();
  const [foreign, unreadable] = [await makeWorkspace("foreign"), await makeWorkspace("unreadable")];
  claimBelongingMark(foreign.path, "another-board-home");
  unreadableMark(unreadable);

  const mismatch = thrownBy(() => assertWorkspaceBelongingMark(db, foreign, HOME.homeId, NOW));
  expect(mismatch).toBeInstanceOf(BelongingMarkMismatchError);
  expect(reasonOf(db, "foreign")).toBe(mismatch.message);

  const unread = thrownBy(() => assertWorkspaceBelongingMark(db, unreadable, HOME.homeId, NOW));
  expect(unread).toBeInstanceOf(NamedPlaceSideError);
  expect(unread.message).toBe("EISDIR: illegal operation on a directory, read");
  expect(openQuarantineValues(db, "workspace")).toEqual(["foreign"]);
});

it.each<[string, (reef: WorkspaceConfig) => { workspace?: WorkspaceConfig; boardState?: typeof HOME } | void, string]>([
  ["宣言と実態のずれ", (reef) => void git(reef.path, "remote", "add", "origin", "https://github.com/acme/other"), "declares no remote source of truth (no repo) but its checkout has an 'origin' remote"],
  ["所属の印の食い違い", (reef) => (claimBelongingMark(reef.path, "another-board-home"), { boardState: HOME }), "carries the belonging mark of board home another-board-home"],
  ["名前の場所の側の失敗(読めない印)", (reef) => (unreadableMark(reef), { boardState: HOME }), "EISDIR: illegal operation on a directory, read"],
])("基準を持たない workspace が開く前の項の%sに落ちれば、落ちた項の説明つきで workspace を止め、着地には止まっているとだけ返す", async (_, arrange, why) => {
  const db = board();
  const reef = await makeWorkspace("reef");
  const { boardState } = arrange(reef) ?? {};

  expect(refCheck(db, reef, { boardState })).toMatchObject({ kind: "refused", message: isQuarantined("reef") });

  const reason = reasonOf(db, "reef");
  expect(reason).toContain(why);
  expect(reason).toContain("\n\nThe check that failed: ");
  expect(reason).not.toContain("could not verify refs");
  expect(holdsBaseline(db, "reef")).toBe(false);
});

it("基準を持たない workspace の宣言が覚えた出元 repo と違えば、包みを外した失敗がそのまま届き、止まりは検査が立てたものだけである(ADR 0378 決定8)", async () => {
  const db = board();
  const reef = { ...(await makeWorkspace("reef")), head_repo: "acme/fork" };

  const { kind, error } = refCheck(db, reef);

  expect(kind).toBe("as thrown");
  expect(error.constructor).toBe(WorkspaceRepoMismatchError);
  expect(reasonOf(db, "reef")).toBe(error.message);
});

/** `workspace` whose destination check throws `failure` the `nth` time it runs: 2 = in the checks before the open, whose failure the gate's
 *  wrapper carries, 3 = right before the first capture, bare. The first run is the destination read before the check's own `try`. */
function failingAt(nth: number, workspace: WorkspaceConfig, failure: Error): WorkspaceConfig {
  let runs = 0;
  return {
    ...workspace,
    checkRememberedRepo: (place) => {
      if (++runs === nth) throw failure;
      return place;
    },
  };
}

const MISMATCH: [string, Error] = ["宣言と実態のずれ", new RemoteRepositoryMismatchError("origin points elsewhere")];

/** The failures that say nothing about the named place (ADR 0433 決定2, ADR 0545 決定2). */
const NOT_THE_PLACE: [string, Error][] = [
  ["drift", new UnknownWorkspaceError("reef")],
  ["型の無い失敗", new TypeError("a board bug")],
  ["host の失敗", new CheckoutHostError("no checkout")],
];

it.each([MISMATCH])("最初の撮りの直前の%sは、包まれずに届き、確かめられなかったと言って workspace を止める", async (_, failure) => {
  const db = board();
  const reef = failingAt(3, await makeWorkspace("reef"), failure);
  const reason = unverified("reef", failure.message);

  expect(refCheck(db, reef)).toMatchObject({ kind: "refused", message: `${reason}${answerFirst("reef")}` });
  expect(reasonOf(db, "reef")).toBe(`${reason}.`);
});

it.each<[string, Error]>([["git の道具の失敗", new GitToolError("git failed")], MISMATCH])("開く前の項の%sは、包みのまま届き、包みの文で workspace を止める", async (_, failure) => {
  const db = board();
  const reef = failingAt(2, await makeWorkspace("reef"), failure);

  expect(refCheck(db, reef)).toMatchObject({ kind: "refused", message: isQuarantined("reef") });
  expect(reasonOf(db, "reef").startsWith(`${failure.message}\n\nThe check that failed: `)).toBe(true);
});

it.each(NOT_THE_PLACE.flatMap(([name, failure]) => [2, 3].map((nth) => [name, nth, failure] as const)))("%s は、%i 回目の宛先の検査から、どこも止めずに、確かめられなかったと言う根の失敗になる", async (_, nth, failure) => {
  const db = board();

  const { kind, message } = refCheck(db, failingAt(nth, await makeWorkspace("reef"), failure));

  expect(kind).toBe("failed");
  expect(message).toContain(unverified("reef", failure.message));
  expect(openQuarantineValues(db, "workspace")).toEqual([]);
});

const PASSED: [string, Error][] = [
  ["repo の食い違い", new DeclaredRepoMismatchError("another repo")],
  ["宣言が覚えた repo と違う失敗", new WorkspaceRepoMismatchError("remembered another")],
];

it.each(PASSED.flatMap(([name, failure]) => [2, 3].map((nth) => [name, nth, failure] as const)))("%s は、%i 回目の宛先の検査から、同じ object のまま届き、どこも止めない", async (_, nth, failure) => {
  const db = board();

  expect(refCheck(db, failingAt(nth, await makeWorkspace("reef"), failure)).error).toBe(failure);
  expect(openQuarantineValues(db, "workspace")).toEqual([]);
});

it.each([2, 3])("止まりを立て済みの失敗は、%i 回目の宛先の検査から、どこも止めずに根の失敗になる(ADR 0444 決定4)", async (nth) => {
  const db = board();
  const failure = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });

  expect(refCheck(db, failingAt(nth, await makeWorkspace("reef"), failure))).toMatchObject({ kind: "failed", message: unverified("reef", failure.message) });
  expect(openQuarantineValues(db, "workspace")).toEqual([]);
});

/** A board that holds a baseline for `held` and none for `fresh`. */
async function freshBesideHeld() {
  const db = board();
  const held = await rested(db, "held");
  const fresh = await makeWorkspace("fresh");
  return { db, held, fresh };
}

/** A resolver that finds `held` in its place, or throws. */
const holding = (held: WorkspaceConfig | Error): WorkspaceResolver => () => {
  if (held instanceof Error) throw held;
  return held;
};

// Every entrance receives these as the same `FirstCaptureRefusedError`, so the failures are listed here only (ADR 0107 決定3); the pickup's own
// mapping of it is in first-capture-guard, the workbench door's in intake-workbench
it.each<[string, (held: WorkspaceConfig) => unknown, RegExp]>([
  ["引けない名前", () => new UnknownWorkspaceError("held"), /^unknown workspace: held\. The board holds a baseline for "held"/],
  ["動いた ref", (held) => (git(held.path, "tag", "intruder"), held), /^workspace held: refs changed while the checkout rested since the last session — now: \S+ refs\/tags\/intruder\.$/],
  ["git の道具の失敗", (held) => (breakPackedRefs(held), held), /^git could not read a ref in \S+ \(fatal: .*not a packed ref/s],
])("最初の撮りの前の確認が%sに落ちれば、落ちた名前だけを止め、着地にはその question を名指す", async (_, arrange, why) => {
  const { db, held, fresh } = await freshBesideHeld();
  const resolve = holding((await arrange(held)) as WorkspaceConfig | Error);

  expect(refCheck(db, fresh, { resolve })).toMatchObject({ kind: "refused", message: isQuarantined("held") });
  expect(openQuarantineValues(db, "workspace")).toEqual(["held"]);
  expect(reasonOf(db, "held")).toMatch(why);
  expect(holdsBaseline(db, "fresh")).toBe(false);
});

it.each<[string, (held: WorkspaceConfig) => WorkspaceConfig | Promise<WorkspaceConfig>, string]>([
  ["host の失敗", (held) => failGit("for-each-ref", NO_SPACE, held.path).then(() => held), "the host is out of space: Command failed: git for-each-ref "],
  ["型の無い失敗", () => ({ name: "held", get path(): string { throw new TypeError("a board bug"); } }), "a board bug"],
])("最初の撮りの前の確認の比較が%sに落ちれば、どの名前も止めず、着地には根の失敗を返す(ADR 0433 決定2・5)", async (_, arrange, why) => {
  const { db, held, fresh } = await freshBesideHeld();

  const { kind, message } = refCheck(db, fresh, { resolve: holding(await arrange(held)) });

  expect(kind).toBe("failed");
  expect(message).toContain(unverified("fresh", why));
  expect(openQuarantineValues(db, "workspace")).toEqual([]);
  expect(holdsBaseline(db, "fresh")).toBe(false);
});

// landing-4 pins that the root fails and no name stops; this adds the exact text
it("確認の中で名前を引く口が型の無い失敗で投げれば、どの名前も止めず、着地には根の失敗を返す", async () => {
  const { db, fresh } = await freshBesideHeld();

  expect(refCheck(db, fresh, { resolve: holding(new TypeError("a board bug")) })).toMatchObject({ kind: "failed", message: unverified("fresh", "a board bug") });
  expect(openQuarantineValues(db, "workspace")).toEqual([]);
});

/** The board's records of its writes to `ref`: the value before and after. */
const written = (db: Db, ref: string) =>
  listEventsOfKinds(db, ["ref_written", "ref_written_without_task"]).flatMap(({ payload }) => (payload.ref === ref ? [{ old: payload.old, new: payload.new }] : []));

// What each form of a broken ref does to the board's write is in unreadable-ref; here are a git that reads no ref at all and a host that fails it
it.each<[string, (reef: WorkspaceConfig) => (() => void) | Promise<() => void>, RegExp]>([
  ["git の道具の失敗", (reef) => (breakPackedRefs(reef), () => repairPackedRefs(reef)), /^git could not read refs\/heads\/keep in .*not a packed ref/s],
  ["host の失敗", (reef) => failGit("--verify", NO_SPACE, reef.path), /^the host is out of space: /],
])("ref が%sで読めなければ、盤面は書かずにその失敗を投げ、基準も記録も変えない(ADR 0526 決定4)", async (_, breakReads, why) => {
  const db = board();
  const reef = await rested(db, "reef");
  const ref = "refs/heads/keep";
  const sha = git(reef.path, "rev-parse", "main");
  git(reef.path, "update-ref", ref, sha);
  const repair = await breakReads(reef);
  const write = vi.fn();

  expect(thrownBy(() => boardRefWriter(db, reef, SETUP_REF_WRITE)(ref, sha, write)).message).toMatch(why);
  repair();

  expect(write).not.toHaveBeenCalled();
  expect(written(db, ref)).toEqual([]);
  expect(refCheck(db, reef).message).toContain(`refs changed before landing read them — now: ${sha} ${ref};`);
});

it("書いた後の ref が host の失敗で読み返せなければ、その失敗を投げて2値の行を残し、次の比較が畳んで記録する(ADR 0526 決定4)", async () => {
  const db = board();
  const reef = await rested(db, "reef");
  const main = git(reef.path, "rev-parse", "main");
  const next = git(reef.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "next");
  const repair = await failGit("--verify", NO_SPACE, reef.path);
  const failing = process.env.PATH;
  repair();

  const failure = thrownBy(() =>
    boardRefWriter(db, reef, SETUP_REF_WRITE)("refs/heads/main", next, () => {
      git(reef.path, "update-ref", "refs/heads/main", next, main);
      process.env.PATH = failing;
    }),
  );
  repair();

  expect(failure).toBeInstanceOf(CheckoutHostError);
  expect(written(db, "refs/heads/main")).toEqual([]);
  assertLandingRefs(db, reef, undefined, undefined, NOW);
  expect(written(db, "refs/heads/main")).toEqual([{ old: main, new: next }]);
});

it.each<[string, string, RegExp]>([
  ["git の道具の失敗", "fatal: cannot read HEAD", /^git could not read HEAD in .*cannot read HEAD/s],
  ["host の失敗", NO_SPACE, /^the host is out of space: /],
])("HEAD が%sで読めなければ、盤面は HEAD を書かずにその失敗を投げ、基準も記録も変えない(ADR 0526 決定4)", async (_, stderr, why) => {
  const db = board();
  const reef = await rested(db, "reef");
  const repair = await failGit("-q", stderr, reef.path);
  const write = vi.fn();

  expect(thrownBy(() => boardRefWriter(db, reef, SETUP_REF_WRITE)("HEAD", "symref=refs/heads/keep", write)).message).toMatch(why);
  repair();

  expect(write).not.toHaveBeenCalled();
  expect(written(db, "HEAD")).toEqual([]);
  assertLandingRefs(db, reef, undefined, undefined, NOW);
});

it("書き込みが落ちた後に ref も読み返せなければ、書き込みの失敗を同じ object のまま投げ、2値の行は次の比較が畳む", async () => {
  const db = board();
  const reef = await rested(db, "reef");
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => void warned.mockRestore());
  const refused = new Error("git refused");
  const main = git(reef.path, "rev-parse", "main");
  const write = () => {
    breakPackedRefs(reef);
    throw refused;
  };

  expect(thrownBy(() => boardRefWriter(db, reef, SETUP_REF_WRITE)("refs/heads/keep", main, write))).toBe(refused);
  expect(warned).toHaveBeenCalledTimes(1);
  repairPackedRefs(reef);

  assertLandingRefs(db, reef, undefined, undefined, NOW);
  expect(written(db, "refs/heads/keep")).toEqual([]);
  git(reef.path, "update-ref", "refs/heads/keep", main);
  expect(refCheck(db, reef).message).toContain(`now: ${main} refs/heads/keep;`);
});

it("書き込みも畳みも落ちれば、書き込みの失敗を同じ object のまま投げ、畳みの失敗は log にだけ残す", async () => {
  const db = board();
  const reef = await rested(db, "reef");
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => void warned.mockRestore());
  const refused = new Error("git refused");
  dropBoardBeforeFold(db);

  expect(thrownBy(() => boardRefWriter(db, reef, SETUP_REF_WRITE)("refs/heads/keep", git(reef.path, "rev-parse", "main"), () => { throw refused; }))).toBe(refused);
  expect(warned.mock.calls).toEqual([["[workspace] reef: folding the announced baseline failed after the write failed", expect.objectContaining({ message: "the board dropped" })]]);
});

it.each<[string, (registryDir: string) => unknown]>([
  ["git の道具の失敗", (registryDir) => writeFileSync(join(registryDir, ".git", "packed-refs"), "not a packed ref\n")],
  ["host の失敗", (registryDir) => failGit("log", NO_SPACE, registryDir)],
])("削除の扉の commit が%sで探せなければ、消えた名前の出口は、見つからなかったでなく読めなかったと言い、条件つきの戻し方を言う(ADR 0427 決定1)", async (_, arrange) => {
  const dir = await makeRegistry();
  setWorkspaceEntry(dir, "reef", "path", "/reef");
  const deletion = commitWorkspaceDeletion(dir, "reef");
  const registry = { dir, mode: "purely-local" } as const;
  expect(leftoverStateExit("reef", registry)).toContain(`registry commit ${deletion} removed the entry`);

  await arrange(dir);

  const exit = leftoverStateExit("reef", registry);
  expect(exit).toMatch(/^The board could not read the registry's history \(.+\), so it cannot tell whether the deletion door removed "reef"\. /s);
  expect(exit).not.toContain("found no registry commit");
  expect(exit).toContain("put the entry back in the registry under that name as it was before it was removed (in workspaces.yaml at the parent of the commit that removed it, if it was committed)");
});
