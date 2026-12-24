import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { GitToolError } from "../src/git.js";
import { submitAnswer } from "../src/human-verbs.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { openQuarantineValues } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { getTask, registerTask } from "../src/tasks.js";
import { workbenchPath } from "../src/workbench.js";
import {
  CheckoutHostError,
  DeclaredRepoMismatchError,
  FirstCaptureRefusedError,
  FirstCaptureRegistryReadError,
  openHumanContentWorkbench,
  openIntakeQuestionId,
  openInterviewRoom,
  PickupGateError,
  prepareFetchCommitIfMissing,
  stopContainmentPair,
  UnknownWorkspaceError,
  type WorkspaceConfig,
  WorkspaceRepoMismatchError,
  type WorkspaceResolver,
  withProtectedTipCheckout,
} from "../src/workspace.js";
import { interceptGit } from "./carried-verification-fixture.js";
import { unusedLanding } from "./fakes.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, leaveBaseline, makeRemoteBackedWorkspace, makeWorkspace, pickUpInterviewRoot, seedZeroPaddedTree, shimGit } from "./harness.js";
import { tempDir } from "./temp-dir.js";
import { answer, conflicted, openReceiver, resolveInWorkbench } from "./workbench-fixture.js";

// What the board answers when a checkout cannot be made, a place it reads cannot be prepared, or one of its hands on a workbench fails, for the
// cells and declarations of the failure table (ADR 0522) no other test covers. This pins today's behaviour: the issues the table names
// (src/failure-table.ts) decide the cells marked "copied". The failures of the named place's side, and a full disk while `board/*` is fetched, are
// in intake-workbench.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** Runs when the board records that it took a workbench in: after its writes to the named place, before it settles the workbench. */
const eventHook = vi.hoisted(() => ({ onTakenIn: undefined as (() => void) | undefined }));
vi.mock("../src/events.js", async (importOriginal) => {
  const events = await importOriginal<typeof import("../src/events.js")>();
  const appendEvent: typeof events.appendEvent = (db, event) => {
    if (event.payload.kind === "workbench_taken_in") eventHook.onTakenIn?.();
    return events.appendEvent(db, event);
  };
  return { ...events, appendEvent };
});
afterEach(() => {
  eventHook.onTakenIn = undefined;
  vi.unstubAllEnvs();
});

const NOW = new Date("2026-12-25T00:00:00.000Z");
const NO_SPACE = "fatal: write error: No space left on device";
const BROKEN = "fatal: the reader broke";
const GIT_FAILURES = [["git の道具の失敗", BROKEN], ["host の失敗", NO_SPACE]] as const;

function board(): Db {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  return db;
}

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("nothing was thrown");
}

/** From now on, the git calls that carry `argument` fail with `stderr`; the result ends that. */
async function failGit(argument: string, stderr: string, dir?: string): Promise<() => void> {
  const path = process.env.PATH;
  await shimGit({ fails: [argument, stderr, dir] });
  return () => {
    process.env.PATH = path;
  };
}

const registryStop = () => new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });

/** `ws` whose declaration cannot be compared: the check throws `failure`. */
const failingAtCheck = (ws: WorkspaceConfig, failure: Error): WorkspaceConfig => ({
  ...ws,
  checkRememberedRepo: () => {
    throw failure;
  },
});

it("使い捨ての checkout を作れず、作りかけの片付けも落ちれば、作れなかった理由のほうを投げる", async () => {
  const named = await makeWorkspace("throwaway");
  const area = await tempDir("tidepool-area-");
  const inTheWay = join(area, "@containment-check");
  writeFileSync(inTheWay, "not a directory\n");

  const failure = thrownBy(() => withProtectedTipCheckout(named, area, async () => {}));

  expect(failure).toBeInstanceOf(CheckoutHostError);
  expect((failure as Error).message).toMatch(/^the throwaway checkout of main cannot be created: /);
  expect(existsSync(inTheWay)).toBe(true);
});

/** Picks up an Interview's root that also reads a place, and answers what the pickup threw. */
async function reading(db: Db, real: WorkspaceConfig) {
  const root = registerTask(
    db,
    {
      type: "interview",
      title: "interview",
      hypothesis: "h",
      tier: "standard",
      workspace: real.name,
      interview_targets: [{ provider: "anthropic", model: "claude-opus-5-6", effort: "high" }],
    },
    NOW,
    ...HUMAN_WEBUI,
  );
  openInterviewRoom(db, root, await tempDir("tidepool-rooms-"), NOW);
  return (place: WorkspaceConfig, resolveRegistered?: WorkspaceResolver) =>
    pickUpInterviewRoot(db, root, real, { reads: [{ place, predicates: [] }], resolveRegistered }).then(() => undefined, (error: unknown) => error);
}

it("読む場所の基準を確かめる手の失敗は、host の失敗と止まりを立て済みの失敗だけが素のまま届き、残りは読む場所を運ぶ包みに入る(ADR 0443 決定3 / ADR 0444 決定4)", async () => {
  const db = board();
  const real = await makeWorkspace("read-place");
  const pickUp = await reading(db, real);

  for (const failure of [new CheckoutHostError("the host is out of space"), registryStop()]) expect(await pickUp(failingAtCheck(real, failure))).toBe(failure);
  const wrapped = [
    new GitToolError("git failed"),
    new WorkspaceRepoMismatchError("remembered another repo"),
    new RemoteRepositoryMismatchError("origin points elsewhere"),
    new UnknownWorkspaceError("reef"),
    new TypeError("a board bug"),
  ];
  for (const cause of wrapped) {
    const thrown = await pickUp(failingAtCheck(real, cause));
    expect(thrown, cause.message).toBeInstanceOf(PickupGateError);
    expect(thrown).toMatchObject({ cause, message: cause.message, place: { name: real.name } });
  }
});

it("読む場所の最初の撮りの確認に落ちた失敗は、読む場所で包まれずに届く(ADR 0373 決定13)", async () => {
  const db = board();
  await leaveBaseline(db, await makeWorkspace("held"));
  const fresh = await makeWorkspace("fresh");
  const pickUp = await reading(db, fresh);
  const throwing = (failure: Error): WorkspaceResolver => () => {
    throw failure;
  };

  expect(await pickUp(fresh, throwing(new TypeError("a board bug")))).toBeInstanceOf(FirstCaptureRegistryReadError);
  expect(openQuarantineValues(db, "workspace")).toEqual([]);

  expect(await pickUp(fresh, throwing(new UnknownWorkspaceError("held")))).toBeInstanceOf(FirstCaptureRefusedError);
  expect(openQuarantineValues(db, "workspace")).toEqual(["held"]);
});

it.each(GIT_FAILURES)("commit が手元に在るかの読みが%sで落ちれば、手元に在っても無いと読んで fetch へ進む", async (_, stderr) => {
  const db = board();
  const { workspace } = await makeRemoteBackedWorkspace("commit-presence");
  const head = git(workspace.path, "rev-parse", "HEAD");
  const prepare = () => prepareFetchCommitIfMissing(db, workspace, head, undefined, () => NOW, "origin");
  expect(prepare()).toBeUndefined();

  await failGit("cat-file -e", stderr);

  expect(await prepare()).toBeInstanceOf(Function);
});

/** A board whose human content workbench is open. */
async function openedWorkbench(name: string) {
  const db = board();
  const ws = await makeWorkspace(name);
  const base = await tempDir("tidepool-workbenches-");
  const open = () => openHumanContentWorkbench(db, ws, base, { actorId: HUMAN_ACTOR_ID, origin: "webui" }, () => NOW, { resolveRegistered: undefined });
  await open();
  const workbench = realpathSync(workbenchPath(base, { workspace: ws.name }));
  const takeIn = () => {
    const question = getTask(db, openIntakeQuestionId(db, ws.name)!)!;
    return submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, workspace: ws, workspacesDir: base }, question, ["take in"], undefined, () => NOW, "webui");
  };
  /** The human commits in the workbench; the result is its tip. */
  const commit = () => {
    commitWork(workbench, "notes.txt", "the human's\n");
    return git(workbench, "rev-parse", "main");
  };
  return { db, ws, base, open, workbench, takeIn, commit };
}

const boardRefs = (workbench: string) => git(workbench, "for-each-ref", "--format=%(refname)", "refs/heads/board/").split("\n").filter(Boolean);
const refusesNamedPlace = (ws: WorkspaceConfig) => new RegExp(`^workspace ${ws.name}: the board cannot give the named workspace's branches to the workbench`);

/** spec #3273 text C6 */
const tookIn = (tip: string, commit: string, target: string) =>
  `took ${tip} in as ${commit} on ${target}. In a clone, fetch the workbench and fast-forward to \`board/${target}\` before you write on.`;
const mergeFirst = (target: string) => ` Merge \`board/${target}\` into your branch before the next take-in.`;

it.each(GIT_FAILURES)("引き直せなかった `board/*` の1つを消す git が%sで落ちても、残りを消し、名前の場所の側の拒否を変えない", async (_, stderr) => {
  const b = await openedWorkbench("locked-board-ref");
  git(b.ws.path, "branch", "other");
  await b.open();
  expect(boardRefs(b.workbench)).toEqual(["refs/heads/board/main", "refs/heads/board/other"]);
  seedZeroPaddedTree(b.ws, "refs/heads/side");
  const repair = await failGit("update-ref -d refs/heads/board/main", stderr, b.workbench);

  await expect(b.open()).rejects.toThrow(refusesNamedPlace(b.ws));

  repair();
  expect(boardRefs(b.workbench)).toEqual(["refs/heads/board/main"]);
});

it.each(GIT_FAILURES)("引き直せなかった `board/*` の一覧が%sで読めなければ、何も消さず、名前の場所の側の拒否を変えない", async (_, stderr) => {
  const b = await openedWorkbench("unlisted-board-refs");
  seedZeroPaddedTree(b.ws, "refs/heads/side");
  const repair = await failGit("--format=%(refname) refs/heads/board/", stderr, b.workbench);

  await expect(b.open()).rejects.toThrow(refusesNamedPlace(b.ws));

  repair();
  expect(boardRefs(b.workbench)).toEqual(["refs/heads/board/main"]);
});

/** The fetch inside the workbench that moves what it received to `board/*`: its failure is not the named place's. */
const MOVE_REFSPEC = "+refs/tidepool-incoming/*:refs/heads/board/*";

it("引き直しが作業台の中の git の道具の失敗で落ちれば、拒否の文にも取り込みの応答にも理由を足さず、作業台は包む commit へ進む", async () => {
  const b = await openedWorkbench("repoint-inside");
  const repair = await failGit(MOVE_REFSPEC, BROKEN);

  const refused = await b.takeIn().catch((error: Error) => error);

  expect((refused as Error).message).toBe(`nothing to take in: main in the workbench at ${b.workbench} is the value the board already has.`);

  repair();
  const tip = b.commit();
  await failGit(MOVE_REFSPEC, BROKEN);
  const { notice } = await b.takeIn();

  const commit = git(b.ws.path, "rev-parse", "main");
  expect(notice).toBe(tookIn(tip, commit, "main"));
  expect(git(b.workbench, "rev-parse", "main")).toBe(commit);
  expect(git(b.workbench, "rev-parse", "board/main")).not.toBe(commit);
});

// A push that moved the branch meanwhile, a git tool failure, is in intake-workbench
it("取り込みの後に作業台の branch を進める手が host の失敗で落ちても、取り込みは拒まれず、応答が merge を言う", async () => {
  const b = await openedWorkbench("advance-disk-full");
  const tip = b.commit();
  await interceptGit(`case "$PWD: $* " in "${b.workbench}: "*"update-ref refs/heads/main "*) echo '${NO_SPACE}' >&2; exit 128;; esac`);

  const { notice } = await b.takeIn();

  expect(notice).toBe(tookIn(tip, git(b.ws.path, "rev-parse", "main"), "main") + mergeFirst("main"));
  expect(git(b.workbench, "rev-parse", "main")).toBe(tip);
});

it.each<[string, (target: string) => string, string]>([
  ...GIT_FAILURES.map(([name, stderr]): [string, (target: string) => string, string] => [name, (target) => `rev-parse --verify refs/heads/${target}`, stderr]),
  // the read of the named place's objects, for the comparison with the workbench's tip
  ["名前の場所の側の失敗", () => "rev-parse --path-format=absolute --git-path objects", BROKEN],
])("取り込んだ後の作業台の判定が%sで落ちれば、作業台を消さずに残して包む commit へ進め、応答が text C6 を言う", async (_, failing, stderr) => {
  const c = await conflicted();
  const workbench = c.workbench();
  resolveInWorkbench(workbench, c.source);
  const tip = git(workbench, "rev-parse", c.target);
  const taken = join(c.base, "taken-in");
  eventHook.onTakenIn = () => writeFileSync(taken, "");
  await interceptGit(`if [ -e "${taken}" ] && [ "$*" = "${failing(c.target)}" ]; then echo '${stderr}' >&2; exit 128; fi`);

  const { notice } = await answer(c);

  const commit = git(c.ws.path, "rev-parse", c.target);
  expect(notice).toBe(tookIn(tip, commit, c.target));
  expect(git(workbench, "rev-parse", c.target)).toBe(commit);
  expect(openReceiver(c.db)).toBeUndefined();
});

it("取り込んだ後に作業台が読めなくなれば、取り込みは拒まれず、作業台を残して応答が merge を言う", async () => {
  const c = await conflicted();
  const workbench = c.workbench();
  resolveInWorkbench(workbench, c.source);
  const tip = git(workbench, "rev-parse", c.target);
  eventHook.onTakenIn = () => writeFileSync(join(workbench, ".git", "config"), "not a config\n");

  const { notice } = await answer(c);

  expect(notice).toBe(tookIn(tip, git(c.ws.path, "rev-parse", c.target), c.target) + mergeFirst(c.target));
  expect(existsSync(workbench)).toBe(true);
  expect(openReceiver(c.db)).toBeUndefined();
});

it("組の停止が作業台を開けなければ、理由と開き直す手を言って組を止め、registry の止まりだけは素のまま投げて組を止めない(ADR 0444 決定1)", async () => {
  const ws = await makeWorkspace("pair");
  const base = await tempDir("tidepool-workbenches-");
  const stopping = (db: Db, failure: Error) => stopContainmentPair(db, "claude-code", failingAtCheck(ws, failure), "the pair's reason", base, NOW);
  const folded = [
    new DeclaredRepoMismatchError("another repo"),
    new CheckoutHostError("the host is out of space"),
    new UnknownWorkspaceError("reef"),
    new WorkspaceRepoMismatchError("remembered another repo"),
    new RemoteRepositoryMismatchError("origin points elsewhere"),
    new TypeError("a board bug"),
  ];
  for (const failure of folded) {
    expect(stopping(board(), failure).reason).toBe(
      `the pair's reason. The board could not open the workbench (${failure.message}); open it with \`open_workbench\`, commit the fix there on main, then answer.`,
    );
  }

  const db = board();
  const raised = registryStop();
  expect(thrownBy(() => stopping(db, raised))).toBe(raised);
  expect(openQuarantineValues(db, "workspaceContainment")).toEqual([]);
});

it("組の停止が既にある作業台を、中の git の失敗で引き直せなくても、読めなくても、理由と開き直す手を言って組を止める", async () => {
  const b = await openedWorkbench("pair-workbench");
  const reason = () => stopContainmentPair(board(), "claude-code", b.ws, "the pair's reason", b.base, NOW).reason;
  const saying = (why: string) =>
    new RegExp(`^the pair's reason\\. The board could not open the workbench \\([\\s\\S]*${why}[\\s\\S]*\\); open it with \`open_workbench\`, commit the fix there on main, then answer\\.$`);

  const repair = await failGit(MOVE_REFSPEC, BROKEN);
  expect(reason()).toMatch(saying(BROKEN));

  repair();
  writeFileSync(join(b.workbench, ".git", "config"), "not a config\n");
  expect(reason()).toMatch(saying("bad config"));
});
