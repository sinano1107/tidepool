import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { listEventsOfKinds } from "../src/events.js";
import { CheckoutUnreadableError, GitToolError, UnreadableRefError } from "../src/git.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { judgedTip, judgeIntakeInstructions } from "../src/instruction-stop.js";
import { assertLandingRefs } from "../src/landing.js";
import { conventionCheckoutPath, roomForkSource, taskRoomPickupPredicates } from "../src/pickup-predicates.js";
import { openQuarantineValues } from "../src/quarantine.js";
import { HOURLY, startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { getTask, registerTask, type Task } from "../src/tasks.js";
import { queueReturnHandler } from "../src/watchdog.js";
import { foreignTaskBranches, humanWorkLeft, WorkbenchGitError, workbenchPath } from "../src/workbench.js";
import { acceptWorkerTip, boardRefWriter, commitRoomCopy, holdsBaseline, openInterviewRoom, quarantineWorkspace, refusedOnceHead, releaseWorkspace, restoreBaseline, stopContainmentPair, taskBranchTip, type WorkspaceConfig, withProtectedTipCheckout } from "../src/workspace.js";
import { BROKEN, DANGLING, FORMS, KEEP, looseHolding } from "./broken-refs.js";
import { FakeClock, fakeContainers, noRetrospectiveCalls, ScriptedWorker, unusedLanding } from "./fakes.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, leaveBaseline, makeWorkspace, pickedInterviewRoot, prepareAtPickup, quarantineQuestion, restedInterviewRoom, SETUP_REF_WRITE } from "./harness.js";
import { tempDir } from "./temp-dir.js";
import { openedWorkbench } from "./workbench-fixture.js";

// ADR 0427 / ADR 0526: a ref git could not read is "unreadable", never "absent". What git itself answers to each form of damage is in #3913.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-25T00:00:00.000Z");

function board(): Db {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  return db;
}

const work = (db: Db, title: string) => registerTask(db, { type: "work", title, purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);

/** A named place with two branches beside `main`; `keep` is neither the first ref nor the last. */
async function place(name = "reef"): Promise<WorkspaceConfig> {
  const workspace = await makeWorkspace(name);
  git(workspace.path, "branch", "aaa");
  git(workspace.path, "branch", "keep");
  return workspace;
}

/** The same place, with a baseline the board holds. */
async function rested(db: Db, name?: string): Promise<WorkspaceConfig> {
  const workspace = await place(name);
  await leaveBaseline(db, workspace);
  return workspace;
}

function thrownBy(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("nothing was thrown");
}

const checkBeforeLanding = (db: Db, workspace: WorkspaceConfig) => assertLandingRefs(db, workspace, undefined, undefined, NOW);

it.each([...BROKEN, DANGLING])("基準の比較は、%sを「削除された」と言わず、ref と場所を名指して workspace を1回だけ止める", async (_, ref, breaks) => {
  const db = board();
  const reef = await rested(db);
  const repair = breaks(reef, ref);

  for (const { message } of [thrownBy(() => checkBeforeLanding(db, reef)), thrownBy(() => checkBeforeLanding(db, reef))]) {
    expect(message).toContain("before landing: git could not read ");
    expect(message).toContain(ref);
    expect(message).toContain(reef.path);
    expect(message).not.toContain("refs changed");
  }
  expect(openQuarantineValues(db, "workspace")).toEqual(["reef"]);
  expect(quarantineQuestion(db, "workspace", "reef")!.purpose).toContain(ref);

  repair();
  expect(() => checkBeforeLanding(db, reef)).not.toThrow();
});

it.each(BROKEN)("最初の撮りは、%sがあれば基準を残さずに止まり、直した後の撮りは通る", async (_, ref, breaks) => {
  const db = board();
  const reef = await place();
  const repair = breaks(reef, ref);

  expect(() => checkBeforeLanding(db, reef)).toThrow();
  expect(holdsBaseline(db, "reef")).toBe(false);
  expect(openQuarantineValues(db, "workspace")).toEqual(["reef"]);
  const { purpose } = quarantineQuestion(db, "workspace", "reef")!;
  expect(purpose).toContain(ref);
  expect(purpose).toContain(reef.path);

  repair();
  await leaveBaseline(db, reef);
  expect(holdsBaseline(db, "reef")).toBe(true);
});

const garbage = BROKEN[0]!;

/** Two polls on a board whose next task is `task`: the place it opens is stopped once under `stopped`, the task goes back to todo and nothing runs. */
async function pickupStops(db: Db, reef: WorkspaceConfig, workspacesDir: string, task: Task, stopped: string): Promise<void> {
  const clock = new FakeClock();
  const worker = new ScriptedWorker(clock);
  const slot = new Slot();
  const containers = fakeContainers();
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot,
    worker,
    containers,
    onSpawnFailed: () => {},
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler({ db, clock, slot, resolve: () => reef, pollNow: () => scheduler.pollNow() }, containers, { defaultWorkspaceName: reef.name }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    workspace: reef,
    resolveWorkspace: () => reef,
    workspacesDir,
  });

  await clock.advance(HOURLY);
  await vi.waitFor(() => expect(getTask(db, task.id)!.status === "todo" && quarantineQuestion(db, "workspace", stopped)).toBeTruthy());
  await clock.advance(HOURLY);
  scheduler.stop();

  expect(openQuarantineValues(db, "workspace")).toEqual([stopped]);
  expect(worker.started).toEqual([]);
}

it("pickup が読めない ref に当たれば、workspace の Quarantine が1つ立ち、task は todo へ戻る", async () => {
  const db = board();
  const reef = await rested(db);
  garbage[2](reef, KEEP);

  await pickupStops(db, reef, await tempDir("unreadable-ref-rooms-"), work(db, "would run beside the broken ref"), "reef");

  const { purpose } = quarantineQuestion(db, "workspace", "reef")!;
  expect(purpose).toContain(`git could not read a ref in ${reef.path}`);
  expect(purpose).toContain(KEEP);
});

it("解放が読めない ref に当たれば、「削除された」と言わずに、ref を名指す workspace の Quarantine を1つ立てる", async () => {
  const db = board();
  const reef = await place();
  const task = work(db, "runs while a ref breaks");
  const run = await prepareAtPickup(db, reef, task);
  garbage[2](reef, KEEP);

  releaseWorkspace(db, run, task, NOW);

  expect(openQuarantineValues(db, "workspace")).toEqual(["reef"]);
  const { purpose } = quarantineQuestion(db, "workspace", "reef")!;
  expect(purpose).toContain(KEEP);
  expect(purpose).not.toContain("refs changed");
});

/** The forms, and a task branch that points nowhere: that ref is the one being read (ADR 0526 決定3). */
const OWN_BRANCH = [...FORMS, [DANGLING[0], DANGLING[2]] as const];

it.each(OWN_BRANCH)("session の間に task 自身のブランチが%sになれば、完了の門は「動いた」「無い」と言わずに ref を名指して投げる", async (_, breaks) => {
  const db = board();
  const reef = await place();
  const task = work(db, "its own branch breaks");
  const run = await prepareAtPickup(db, reef, task);
  breaks(reef, `refs/heads/task/${task.id}`);

  const { message } = thrownBy(() => acceptWorkerTip(db, run, task.id, NOW, "completion_gate"));

  expect(message).toMatch(new RegExp(`^git could not read .*refs/heads/task/${task.id}`, "s"));
});

it.each(OWN_BRANCH)("session の間に task 自身のブランチが%sになれば、解放は「動いた」「無い」と言わずに、ref を名指す workspace の Quarantine を1つ立てる", async (_, breaks) => {
  const db = board();
  const reef = await place();
  const task = work(db, "its own branch breaks");
  const run = await prepareAtPickup(db, reef, task);
  breaks(reef, `refs/heads/task/${task.id}`);

  releaseWorkspace(db, run, task, NOW);

  expect(openQuarantineValues(db, "workspace")).toEqual(["reef"]);
  const { purpose } = quarantineQuestion(db, "workspace", "reef")!;
  expect(purpose).toMatch(new RegExp(`git could not read .*refs/heads/task/${task.id}`, "s"));
  expect(purpose).not.toContain("refs changed");
});

const boardClock = new FakeClock();
await boardClock.advance(NOW.getTime());

const answer = (db: Db, workspace: WorkspaceConfig, text: string) =>
  submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock, workspace }) }, quarantineQuestion(db, "workspace", workspace.name)!, [text], undefined, () => NOW, "webui");

it.each([...BROKEN, DANGLING])("%sを直すまで `repaired by hand` は ref を名指した拒否文で返り、直した後は通る", async (_, ref, breaks) => {
  const db = board();
  const reef = await rested(db);
  const repair = breaks(reef, ref);
  quarantineWorkspace(db, "reef", new Error("a ref cannot be read"), NOW);
  const question = quarantineQuestion(db, "workspace", "reef")!;

  const refused = (await answer(db, reef, "repaired by hand").catch((err: unknown) => err)) as Error;

  expect(refused).toBeInstanceOf(DomainError);
  expect(refused.message).toContain(ref);
  expect(refused.message).toContain(reef.path);
  expect(refused.message).not.toContain("refs changed");
  expect(getTask(db, question.id)!.status).toBe("todo");
  expect(openQuarantineValues(db, "workspace")).toEqual(["reef"]);

  repair();
  await answer(db, reef, "repaired by hand");
  expect(getTask(db, question.id)!.status).toBe("done");
});

const refsOf = ({ path }: Pick<WorkspaceConfig, "path">) => git(path, "for-each-ref", "--format=%(objectname) %(refname)");
/** The refusal of an answer. It names `ref`, asks for a repair by hand, and never for the removal of the place (ADR 0427 決定4). */
async function refusedFor(db: Db, workspace: WorkspaceConfig, text: string, ref: string): Promise<void> {
  const refused = (await answer(db, workspace, text).catch((err: unknown) => err)) as Error;
  expect(refused).toBeInstanceOf(DomainError);
  expect(refused.message).toContain(ref);
  expect(refused.message).toContain(workspace.path);
  expect(refused.message).toMatch(/(Repair it by hand|fix what git reports there), then answer again\.$/);
  expect(refused.message).not.toMatch(/remove|re-clone/);
  expect(getTask(db, quarantineQuestion(db, "workspace", workspace.name)!.id)!.status).toBe("todo");
}

const RESTORE = "restore the baseline";
const GIVE_UP = "give up the lost refs and restore the baseline";

it("基準が無くても、読めない ref を直すまで復元も諦める回答も拒む", async () => {
  const db = board();
  const reef = await place();
  const repair = garbage[2](reef, KEEP);
  expect(() => checkBeforeLanding(db, reef)).toThrow(KEEP);
  await refusedFor(db, reef, GIVE_UP, KEEP);
  await refusedFor(db, reef, RESTORE, KEEP);

  repair();
  await expect(answer(db, reef, GIVE_UP)).rejects.toThrow("no ref of workspace reef is lost");
  await answer(db, reef, RESTORE);
  expect(openQuarantineValues(db, "workspace")).toEqual([]);
});

/** A workspace in Quarantine with a branch the baseline does not have, for the board to remove. For `GIVE_UP`, `refs/heads/lost` and its commit are gone too. */
async function toRestore(db: Db, text: string): Promise<{ reef: WorkspaceConfig; lost: { ref: string; sha: string }[] }> {
  const reef = await place();
  const sha = commitAfterMain(reef);
  if (text === GIVE_UP) git(reef.path, "branch", "lost", sha);
  await leaveBaseline(db, reef);
  git(reef.path, "branch", "extra", "main");
  if (text === GIVE_UP) {
    git(reef.path, "branch", "-D", "lost");
    rmSync(join(reef.path, ".git", "objects", sha.slice(0, 2), sha.slice(2)));
  }
  quarantineWorkspace(db, "reef", new Error("a human touched the checkout"), NOW);
  return { reef, lost: text === GIVE_UP ? [{ ref: "refs/heads/lost", sha }] : [] };
}

it.each([RESTORE, GIVE_UP].flatMap((text) => [...BROKEN, DANGLING].map(([form, ref, breaks]) => [form, text, ref, breaks] as const)))("%sを直すまで `%s` は ref を名指して拒まれ、何も書かない。直した後は通り、読めなかった ref は失われた ref に数えない(ADR 0427 決定4、ADR 0409)", async (_, text, ref, breaks) => {
  const db = board();
  const { reef, lost } = await toRestore(db, text);
  const before = refsOf(reef);
  const repair = breaks(reef, ref);

  await refusedFor(db, reef, text, ref);

  repair();
  expect(refsOf(reef)).toBe(before);
  expect(listEventsOfKinds(db, ["baseline_restored", "lost_refs_accepted"])).toEqual([]);
  await answer(db, reef, text);
  expect(refsOf(reef)).not.toContain("refs/heads/extra");
  expect(listEventsOfKinds(db, ["lost_refs_accepted"]).flatMap(({ payload }) => payload.lost)).toEqual(lost);
});

it("回答の途中で行き先の無い symref になった ref を、基準へ戻す手は「無い」と読んで書き戻さず、ref を名指して投げる", async () => {
  const db = board();
  const { reef } = await toRestore(db, RESTORE);
  const before = refsOf(reef);
  const repair = DANGLING[2](reef, KEEP);

  expect(thrownBy(() => restoreBaseline(db, reef, NOW)).message).toMatch(new RegExp(`^git could not read ${KEEP} in .*Repair it by hand, then answer again\\.$`));

  repair();
  expect(refsOf(reef)).toBe(before);
});

const stashFile = ({ path }: WorkspaceConfig, under: "refs" | "logs/refs") => join(path, ".git", under, "stash");

it.each<[form: string, inBaseline: boolean, breaks: (reef: WorkspaceConfig) => void]>([
  ["基準に無い refs/stash にゴミが入り", false, (reef) => writeFileSync(stashFile(reef, "refs"), "garbage\n")],
  ["基準に在る refs/stash の file だけが消え", true, (reef) => rmSync(stashFile(reef, "refs"))],
])("%s、reflog が残っていれば、`restore the baseline` は keep-around を1つも書かずに拒まれ、reflog は残り、直した後は通る", async (_, inBaseline, breaks) => {
  const db = board();
  const reef = await place();
  const stash = (body: string) => {
    writeFileSync(join(reef.path, "README.md"), body);
    git(reef.path, "stash", "push", "--quiet");
  };
  if (inBaseline) stash("first\n");
  await leaveBaseline(db, reef);
  if (!inBaseline) stash("first\n");
  stash("second\n");
  quarantineWorkspace(db, "reef", new Error("a human touched the checkout"), NOW);
  const [before, reflog, top] = [refsOf(reef), readFileSync(stashFile(reef, "logs/refs"), "utf8"), git(reef.path, "rev-parse", "refs/stash")];
  const entries = git(reef.path, "stash", "list", "--format=%H").split("\n");
  breaks(reef);

  await refusedFor(db, reef, RESTORE, "refs/stash");

  expect(readFileSync(stashFile(reef, "logs/refs"), "utf8")).toBe(reflog);
  writeFileSync(stashFile(reef, "refs"), `${top}\n`);
  expect(refsOf(reef)).toBe(before);
  await answer(db, reef, RESTORE);
  for (const sha of entries) expect(refsOf(reef)).toContain(`${sha} refs/keep-around/${sha}`);
});

it("行き先の無い `origin/HEAD` が残る workspace では、最初の撮りも、後の pickup と解放も、着地の比較も今どおり通る", async () => {
  const db = board();
  const reef = await place();
  git(reef.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/renamed-away");

  await leaveBaseline(db, reef);
  await leaveBaseline(db, reef);
  checkBeforeLanding(db, reef);

  expect(holdsBaseline(db, "reef")).toBe(true);
  expect(openQuarantineValues(db, "workspace")).toEqual([]);
});

it("規約の在り処に残った repo の HEAD のブランチが壊れていれば、面接室を開く手は未生の HEAD と読まずに ref を名指し、何も書かない", async () => {
  const db = board();
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-6", effort: "high" }] }, NOW, ...HUMAN_WEBUI);
  const base = await tempDir("unreadable-ref-rooms-");
  const room = conventionCheckoutPath(root.id, base);
  git(base, "init", "--quiet", "--initial-branch=main", room);
  git(room, "commit", "--quiet", "--allow-empty", "-m", "left here before the board opened it");
  git(room, "checkout", "--quiet", "-b", "elsewhere");
  garbage[2]({ path: room }, "refs/heads/elsewhere");

  expect(() => openInterviewRoom(db, root, base, NOW)).toThrow("refs/heads/elsewhere");
  // git answers nothing about a HEAD whose branch is broken, so the file says where it stands
  expect(readFileSync(join(room, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/elsewhere\n");
});

/** What the pickup's gate asks of the room for the Interview's root. */
const roomItem = (db: Db, root: Task, base: string) => () => void taskRoomPickupPredicates(db, [root], root.id, base)[0]!.check({} as never);

it.each(OWN_BRANCH)("面接室の root のブランチが%sなら、pickup の門の項は、「無い」と読んで保護ブランチへ進まずに ref を名指して投げ、直した後は通る", async (_, breaks) => {
  const { db, root, room, base } = await restedInterviewRoom("unreadable-room", false);
  onTestFinished(() => void db.close());
  const ref = `refs/heads/task/${root.id}`;
  const repair = breaks(room, ref);

  expect(thrownBy(roomItem(db, root, base)).message).toMatch(new RegExp(`^git could not read .*${ref}`, "s"));

  repair();
  expect(roomItem(db, root, base)).not.toThrow();
});

it.each(OWN_BRANCH)("面接室の保護ブランチが%sなら、それを切る元にする項と読みは「引けない」でなく、読めない ref を名指す", async (_, breaks) => {
  const { db, root, room, base } = await restedInterviewRoom("unreadable-room", false);
  onTestFinished(() => void db.close());
  git(room.path, "branch", "-D", `task/${root.id}`);
  const repair = breaks(room, "refs/heads/main");

  for (const { message } of [thrownBy(roomItem(db, root, base)), thrownBy(() => roomForkSource(db, room, root))]) {
    expect(message).toMatch(/ignoring broken ref|unexpected line in .git\/packed-refs|symbolic ref to/);
    expect(message).not.toContain("cannot be resolved");
    expect(message).toContain("refs/heads/main");
  }

  repair();
  expect(roomForkSource(db, room, root)).toBe(git(room.path, "rev-parse", "main"));
});

it.each([...FORMS.map(([form, breaks]) => [`別の ref が${form}`, KEEP, breaks] as const), ...FORMS.map(([form, breaks]) => [`HEAD のブランチが${form}`, "refs/heads/main", breaks] as const)])("面接室の%sなら、pickup は面接室の Quarantine を1つ立てて ref を名指し、回答も直すまで ref を名指して拒まれる", async (_, ref, breaks) => {
  const { db, ws, root, room, base } = await restedInterviewRoom("unreadable-room", false);
  onTestFinished(() => void db.close());
  boardWrites(db, room, KEEP, git(room.path, "rev-parse", "main"));
  const repair = breaks(room, ref);

  await pickupStops(db, ws, base, root, root.id);

  const question = quarantineQuestion(db, "workspace", root.id)!;
  expect(question.purpose).toContain(ref);
  const answerRoom = () => submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock, workspacesDir: base }) }, question, ["repaired by hand"], undefined, () => NOW, "webui");
  await expect(answerRoom()).rejects.toThrow(ref);

  repair();
  await answerRoom();
  expect(getTask(db, question.id)!.status).toBe("done");
});

// The verb refuses a checkout the agent can fix, and reclaims the session for anything else (`pose-probe-reclaim` pins that at the server)
it.each([KEEP, "refs/heads/main"].flatMap((ref) => FORMS.map(([form, breaks]) => [ref, form, breaks] as const)))("面接室の %s が%sなら、出題の写しは root の checkout のせいにせず、面接室の ref を名指して投げ、面接室に何も書かない。直した後は写せる", async (ref, _, breaks) => {
  const db = board();
  const { root, room, place } = await pickedInterviewRoot(db, "unreadable-room", NOW);
  boardWrites(db, room, KEEP, git(room.path, "rev-parse", "main"));
  const before = refsOf(room);
  const repair = breaks(room, ref);

  const thrown = thrownBy(() => commitRoomCopy(db, place, root.id, NOW));
  expect(thrown).not.toBeInstanceOf(CheckoutUnreadableError);
  expect(thrown).not.toBeInstanceOf(DomainError);
  expect(thrown.message).toContain(ref);

  repair();
  expect(refsOf(room)).toBe(before);
  const head = commitRoomCopy(db, place, root.id, NOW);
  expect(refsOf(room)).toContain(`${head} refs/keep-around/${head}`);
});

/** The board's records of its writes, but for the task branch that `leaveBaseline` made. */
const recorded = (db: Db) =>
  listEventsOfKinds(db, ["ref_written", "ref_written_without_task"])
    .map(({ payload }) => ({ ref: payload.ref, old: payload.old, new: payload.new, reason: payload.reason }))
    .filter(({ ref }) => !ref.startsWith("refs/heads/task/"));

/** The board writes `sha` to `ref`; `afterWrite` runs once git has, before the board reads the ref back. */
function boardWrites(db: Db, workspace: WorkspaceConfig, ref: string, sha: string, afterWrite = () => {}): void {
  boardRefWriter(db, workspace, SETUP_REF_WRITE)(ref, sha, () => {
    git(workspace.path, "update-ref", ref, sha);
    afterWrite();
  });
}

const commitAfterMain = ({ path }: WorkspaceConfig) => git(path, "commit-tree", "main^{tree}", "-p", "main", "-m", "next");

it.each([
  ...[...BROKEN, DANGLING].map(([form, broken, breaks]) => [`書く ref 自身が${form}`, broken, broken, breaks] as const),
  ...BROKEN.map(([form, broken, breaks]) => [`書く ref は本当に無く、別の ref が${form}`, "refs/heads/new", broken, breaks] as const),
])("%sなら、盤面は壊れた ref を名指して投げ、git にも基準にも記録にも書かない(ADR 0526 決定2・4)", async (_, ref, broken, breaks) => {
  const db = board();
  const reef = await rested(db);
  const next = commitAfterMain(reef);
  const repair = breaks(reef, broken);

  const { message } = thrownBy(() => boardWrites(db, reef, ref, next));

  expect(message).toContain(broken);
  expect(message).toContain(reef.path);
  repair();
  expect(recorded(db)).toEqual([]);
  checkBeforeLanding(db, reef);
  // no announcement is left either: the value the board was going to write is a move like any other
  git(reef.path, "update-ref", ref, next);
  expect(() => checkBeforeLanding(db, reef)).toThrow(`now: ${next} ${ref}`);
});

it("書く ref が在って読めれば、別の ref が壊れていても、盤面は今どおり書いて記録する", async () => {
  const db = board();
  const reef = await rested(db);
  const [main, next] = [git(reef.path, "rev-parse", "main"), commitAfterMain(reef)];
  garbage[2](reef, "refs/heads/aaa");

  boardWrites(db, reef, KEEP, next);

  expect(recorded(db)).toEqual([{ ref: KEEP, old: main, new: next, reason: SETUP_REF_WRITE.reason }]);
});

it("行き先の無い `origin/HEAD` の隣では、盤面は今どおり新しい ref を書いて記録する", async () => {
  const db = board();
  const reef = await rested(db);
  const main = git(reef.path, "rev-parse", "main");
  git(reef.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/renamed-away");

  boardWrites(db, reef, "refs/heads/new", main);

  expect(recorded(db)).toEqual([{ ref: "refs/heads/new", old: "", new: main, reason: SETUP_REF_WRITE.reason }]);
});

it.each([...BROKEN, DANGLING].filter(([, ref]) => ref === KEEP))("書いた後の ref が%sで読み返せなければ投げ、直した後の比較が1値に畳んで、理由の分からない書き込みとして記録する(ADR 0526 決定4)", async (_, ref, breaks) => {
  const db = board();
  const reef = await rested(db);
  const [main, next] = [git(reef.path, "rev-parse", "main"), commitAfterMain(reef)];
  let repair = () => {};

  const { message } = thrownBy(() => boardWrites(db, reef, ref, next, () => {
    repair = breaks(reef, ref);
  }));

  expect(message).toContain(ref);
  expect(message).toContain(reef.path);
  expect(recorded(db)).toEqual([]);

  repair();
  checkBeforeLanding(db, reef);
  expect(recorded(db)).toEqual([{ ref, old: main, new: next, reason: "unknown" }]);
  // one value is left: the one before the write is a move again
  git(reef.path, "update-ref", ref, main);
  expect(() => checkBeforeLanding(db, reef)).toThrow(`was: ${next} ${ref}`);
});

const boardBranches = (workbench: string) => git(workbench, "for-each-ref", "--format=%(refname)", "refs/heads/board/").split("\n").filter(Boolean);

/** The refusal of `open_workbench`: it names `ref` and its place, asks for a repair by hand, and never for the removal of either place. */
async function openingRefused(open: () => Promise<unknown>, ref: string, at: string): Promise<void> {
  const refused = (await open().catch((err: unknown) => err)) as Error;
  expect(refused).toBeInstanceOf(DomainError);
  expect(refused.message).toContain(ref);
  expect(refused.message).toContain(at);
  expect(refused.message).toMatch(/repair it by hand/i);
  expect(refused.message).not.toMatch(/remove|re-clone/);
}

// git's own fetch of every branch leaves the broken packed one out with exit 0
it.each(BROKEN)("名前の場所に%sがあれば、作業台を開く手は、ブランチの欠けた `board/*` を見せずに ref を名指して拒み、直した後は全部のブランチを見せる", async (_, ref, breaks) => {
  const b = await openedWorkbench("reef");
  for (const branch of ["aaa", "keep"]) git(b.ws.path, "branch", branch);
  const repair = breaks(b.ws, ref);

  await openingRefused(b.open, ref, b.ws.path);
  expect(boardBranches(b.workbench)).toEqual([]);
  rmSync(b.workbench, { recursive: true });
  await openingRefused(b.open, ref, b.ws.path);
  expect(existsSync(b.workbench)).toBe(false);

  repair();
  await b.open();
  expect(boardBranches(b.workbench)).toEqual(["aaa", "keep", "main"].map((branch) => `refs/heads/board/${branch}`));
});

it("名前の場所に行き先の無い `origin/HEAD` が残っていても、作業台は今どおり開く", async () => {
  const b = await openedWorkbench("reef");
  git(b.ws.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/renamed-away");
  await b.open();
  expect(boardBranches(b.workbench)).toEqual(["refs/heads/board/main"]);
});

it.each([...BROKEN, ...FORMS.map(([form, breaks]) => [`書く先のブランチとしての${form}`, "refs/heads/main", breaks] as const)])("取り込んでいない commit を持つ作業台に%sがあれば、開く手は名前の場所のせいにせず、読めない作業台として ref を名指して拒む。直した後は commit ごと開く(ADR 0382 決定2)", async (_, ref, breaks) => {
  const b = await openedWorkbench("reef");
  const tip = b.commit();
  for (const branch of ["aaa", "keep"]) git(b.workbench, "branch", branch);
  const repair = breaks({ path: b.workbench }, ref);

  await openingRefused(b.open, ref, `the board cannot read the workbench at ${workbenchPath(b.base, { workspace: b.ws.name })} (`);

  repair();
  await b.open();
  expect(git(b.workbench, "rev-parse", "main")).toBe(tip);
  expect(boardBranches(b.workbench)).toEqual(["refs/heads/board/main"]);
});

it("組の停止は、既にある作業台の読めない ref を名指す", async () => {
  const b = await openedWorkbench("reef");
  git(b.workbench, "branch", "keep");
  garbage[2]({ path: b.workbench }, KEEP);

  const { reason } = stopContainmentPair(board(), "claude-code", b.ws, "the pair's reason", b.base, NOW);

  expect(reason).toContain(KEEP);
});

it.each(OWN_BRANCH)("一度だけ拒んだ印が%sなら、作業台の印の読みは「印は無い」と答えず、作業台と印を名指して手で直すよう言う", async (_, breaks) => {
  const reef = await makeWorkspace("reef");
  const base = await tempDir("unreadable-ref-workbenches-");
  const at = workbenchPath(base, { task: "root" }, "origin/task/root");
  git(reef.path, "clone", "--quiet", reef.path, at);
  const mark = () => refusedOnceHead(reef, base, "root");
  expect(mark()).toBeUndefined();
  git(at, "update-ref", "refs/board/refused-once", "main");
  expect(mark()).toBe(git(at, "rev-parse", "main"));

  breaks({ path: at }, "refs/board/refused-once");

  const thrown = thrownBy(mark);
  expect(thrown).toBeInstanceOf(WorkbenchGitError);
  expect(thrown.message).toContain(at);
  expect(thrown.message).toContain("refs/board/refused-once");
  expect(thrown.message).toMatch(/; repair it by hand$/);
});

// ADR 0427 決定1: a broken task branch is not left out of the count, so a tip that holds its commits does not get through
it("commit を含むブランチの絞り込みは、数えるブランチの loose ref が壊れていれば、「どのブランチにも無い」と答えずに ref を名指して投げる", async () => {
  const reef = await makeWorkspace("reef");
  const base = git(reef.path, "rev-parse", "main");
  const theirs = commitAfterMain(reef);
  git(reef.path, "branch", "task/other", theirs);
  const holding = () => foreignTaskBranches(reef.path, reef.path, theirs, [base], new Map([["task/other", theirs]]));
  expect(holding()).toEqual(["task/other"]);

  garbage[2](reef, "refs/heads/task/other");

  expect(thrownBy(holding).message).toMatch(/^git could not read .*refs\/heads\/task\/other/s);
});

it.each(FORMS)("指示の file を書いた者の判定は、書いた task のブランチが%sなら、人間が書いたことにせずに ref を名指して投げる", async (_, breaks) => {
  const db = board();
  const reef = await makeWorkspace("reef");
  const base = git(reef.path, "rev-parse", "main");
  const task = work(db, "writes a guide");
  git(reef.path, "switch", "--quiet", "-c", `task/${task.id}`);
  commitWork(reef.path, "AGENTS.md", "Use short notes.\n");
  const tip = git(reef.path, "rev-parse", "HEAD");
  git(reef.path, "switch", "--quiet", "main");
  const judge = () => judgeIntakeInstructions(db, reef, reef.path, tip, [base], judgedTip(reef, base, tip).delta, true);
  expect(judge()).toEqual({ untrusted: ["AGENTS.md"], human: [] });

  breaks(reef, `refs/heads/task/${task.id}`);

  expect(thrownBy(judge).message).toMatch(new RegExp(`^git could not read .*refs/heads/task/${task.id}`, "s"));
});

it("取り込み後に作業台の ref が読めなければ古い board/main に誘わず、手で直すよう言う", async () => {
  const b = await openedWorkbench("reef");
  const tip = b.commit();
  git(b.workbench, "branch", "keep");
  const repair = garbage[2]({ path: b.workbench }, KEEP);

  const { notice } = await b.takeIn();
  expect(notice).toContain(`took ${tip} in as`);
  expect(notice).toContain(b.workbench);
  expect(notice).toContain(KEEP);
  expect(notice).toContain("repair it by hand");
  expect(notice).not.toContain("board/main");

  repair();
  await b.open();
  expect(git(b.workbench, "rev-parse", "board/main")).toBe(git(b.ws.path, "rev-parse", "main"));
});

it.each(FORMS)("作業台の書く先が%sなら、手で直して答え直すまで取り込まない", async (_, breaks) => {
  const b = await openedWorkbench("reef");
  const before = git(b.ws.path, "rev-parse", "main");
  const tip = b.commit();
  const repair = breaks({ path: b.workbench }, "refs/heads/main");

  const refused = await b.takeIn().catch((err: Error) => err);
  expect(refused).toBeInstanceOf(DomainError);
  const { message } = refused as Error;
  expect(message).toContain(b.workbench);
  expect(message).toContain("refs/heads/main");
  expect(message.match(/repair it by hand, then answer again/g)).toHaveLength(1);
  expect(message).not.toMatch(/has no main branch|open it again/i);
  expect(git(b.ws.path, "rev-parse", "main")).toBe(before);

  repair();
  expect((await b.takeIn()).notice).toContain(`took ${tip} in as`);
});

it("取り込みの拒否でも、作業台の別の読めない ref を名指す", async () => {
  const b = await openedWorkbench("reef");
  git(b.workbench, "branch", "keep");
  const repair = garbage[2]({ path: b.workbench }, KEEP);

  await expect(b.takeIn()).rejects.toThrow(/the workbench.*refs\/heads\/keep.*repair it by hand/s);

  repair();
  b.commit();
  await b.takeIn();
});

it.each(OWN_BRANCH)("タスクブランチの tip の読みは、ブランチが%sなら ref を名指して投げ、無いだけなら git の失敗のまま投げる", async (_, breaks) => {
  const reef = await place();
  git(reef.path, "branch", "task/t1");
  const tip = git(reef.path, "rev-parse", "task/t1");
  const repair = breaks(reef, "refs/heads/task/t1");

  const unreadable = thrownBy(() => taskBranchTip(reef, "t1"));
  repair();

  expect(unreadable).toBeInstanceOf(UnreadableRefError);
  expect(unreadable.message).toMatch(/^git could not read .*refs\/heads\/task\/t1/s);
  expect(taskBranchTip(reef, "t1")).toBe(tip);
  expect(thrownBy(() => taskBranchTip(reef, "t2"))).toBeInstanceOf(GitToolError);
});

it("別の ref が壊れていても、在って読めるタスクブランチの tip は今どおり答える(ADR 0526 決定2)", async () => {
  const reef = await place();
  git(reef.path, "branch", "task/t1");
  const tip = git(reef.path, "rev-parse", "task/t1");
  looseHolding("garbage\n")(reef, KEEP);

  expect(taskBranchTip(reef, "t1")).toBe(tip);
});

it.each(OWN_BRANCH)("保護ブランチが%sなら、その tip の使い捨ての checkout は「名前の場所に無い」と読まずに ref を名指して投げる", async (_, breaks) => {
  const reef = await place();
  git(reef.path, "checkout", "--quiet", "--detach");
  breaks(reef, "refs/heads/main");
  const area = await tempDir("tidepool-area-");

  const failure = thrownBy(() => withProtectedTipCheckout(reef, area, async () => {}));

  expect(failure).toBeInstanceOf(UnreadableRefError);
  expect(failure.message).toContain("refs/heads/main");
});

it("書く先の branch の無い作業台で `MERGE_HEAD` が壊れていれば、「merge は無い」と読まずに読めない作業台として拒む", async () => {
  const reef = await place();
  const at = await tempDir("tidepool-unfinished-workbench-");
  git(at, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(at, ".git", "MERGE_HEAD"), "garbage\n");

  const failure = thrownBy(() => humanWorkLeft({ at, target: "main", targetSha: git(reef.path, "rev-parse", "main"), tip: undefined, verified: reef.path }));

  expect(failure).toBeInstanceOf(WorkbenchGitError);
  expect(failure.message).toContain("MERGE_HEAD");
});
