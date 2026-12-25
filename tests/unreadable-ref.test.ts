import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { listEventsOfKinds } from "../src/events.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { judgedTip, judgeIntakeInstructions } from "../src/instruction-stop.js";
import { assertLandingRefs } from "../src/landing.js";
import { conventionCheckoutPath } from "../src/pickup-predicates.js";
import { openQuarantineValues } from "../src/quarantine.js";
import { HOURLY, startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { getTask, registerTask } from "../src/tasks.js";
import { queueReturnHandler } from "../src/watchdog.js";
import { foreignTaskBranches } from "../src/workbench.js";
import { boardRefWriter, holdsBaseline, openInterviewRoom, quarantineWorkspace, recordTaskCheckoutTip, releaseWorkspace, type WorkspaceConfig } from "../src/workspace.js";
import { BROKEN, DANGLING, FORMS, KEEP } from "./broken-refs.js";
import { FakeClock, fakeContainers, noRetrospectiveCalls, ScriptedWorker, unusedLanding } from "./fakes.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, leaveBaseline, makeWorkspace, prepareAtPickup, quarantineQuestion, SETUP_REF_WRITE } from "./harness.js";
import { tempDir } from "./temp-dir.js";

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

it("pickup が読めない ref に当たれば、workspace の Quarantine が1つ立ち、task は todo へ戻る", async () => {
  const db = board();
  const reef = await rested(db);
  garbage[2](reef, KEEP);
  const next = work(db, "would run beside the broken ref");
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
    onPickupStopped: queueReturnHandler({ db, clock, slot, resolve: () => reef, pollNow: () => scheduler.pollNow() }, containers, { defaultWorkspaceName: "reef" }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    workspace: reef,
    resolveWorkspace: () => reef,
    workspacesDir: await tempDir("unreadable-ref-rooms-"),
  });

  await clock.advance(HOURLY);
  await vi.waitFor(() => expect(getTask(db, next.id)!.status === "todo" && quarantineQuestion(db, "workspace", "reef")).toBeTruthy());
  await clock.advance(HOURLY);
  scheduler.stop();

  expect(openQuarantineValues(db, "workspace")).toEqual(["reef"]);
  const { purpose } = quarantineQuestion(db, "workspace", "reef")!;
  expect(purpose).toContain(`git could not read a ref in ${reef.path}`);
  expect(purpose).toContain(KEEP);
  expect(worker.started).toEqual([]);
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

  const { message } = thrownBy(() => recordTaskCheckoutTip(db, run, task.id, NOW));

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
