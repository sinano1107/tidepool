import { expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { AssigneeDeps } from "../src/assignee.js";
import { appendEvent, type EventPayload } from "../src/events.js";
import { GhVersionError } from "../src/gh-cli-version.js";
import { editThroughHumanDoor, submitAnswer } from "../src/human-verbs.js";
import { createLanding, landingAnnotation, landingWait, lastPushedHead, PROTECTED_BRANCH_CI_HISTORY, rootPrOutcome } from "../src/landing.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import type { MergeDial } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { getTask, listBoard, listChildren, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { sessionInTeardown } from "../src/teardown.js";
import type { StopSession } from "../src/watchdog.js";
import { acceptWorkerTip, DeclaredRepoMismatchError, UnknownWorkspaceError, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { FakeGitHubClient } from "./fakes.js";
import {
  checkoutTaskBranch,
  commitWork,
  completeAtGate,
  completeOnTaskBranch,
  DROPPED_ROOT,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  makeLandingWorkspace,
  prepareAtPickup,
  settleReviews,
} from "./harness.js";
import {
  answerMergeQuestion,
  answerPromotion,
  attachUnsettledChild,
  boardEvents,
  CI_RED_PURPOSE,
  CI_RED_QUESTION,
  completeThroughTaskCheckout,
  finish,
  landingWork,
  mergeQuestions,
  openBoard,
  profile,
  promotionFailures,
  pushOutsideBoard,
  readOnNextTick,
  tearDownRepair,
} from "./landing-fixture.js";

// ADR 0516 決定1・2・5・6: 盤面の開いた PR の CI が、盤面が最後に push した head でコードの失敗なら、CI 修理子を立てる。
// 観測点は立った task・記録された event・question・GitHub の fake への呼び出し(spec #4917 Testing Decisions)。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 収束が PR #1 を開いた根(`worker` が完了した agent の根、`human` なら人間が完了した根)。CI はまだ緑。 */
async function prRoot(
  name: string,
  merge: MergeDial,
  { executor = "worker", reviewBy, assigneeDeps, isProtected = false }: { executor?: string; reviewBy?: string[]; assigneeDeps?: AssigneeDeps; isProtected?: boolean } = {},
) {
  const { workspace, publish } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  let wakes = 0;
  const landingDeps = {
    defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: () => profile(merge), assigneeDeps, isProtectedWorkspace: () => isProtected,
    pollNow: () => void wakes++,
  };
  const landing = createLanding(landingDeps);
  const human = executor === HUMAN_ACTOR_ID;
  const registered = registerTask(
    db,
    { type: "work", title: "ship", purpose: "ship an agreed change", completion_criteria: "the change is ready", review_by: reviewBy, ...(human && { assignee: HUMAN_ACTOR_ID }) },
    clock.now(),
    ...HUMAN_WEBUI,
  );
  checkoutTaskBranch(db, workspace, registered.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  git(workspace.path, "checkout", "main");
  if (human) completeOnTaskBranch(db, getTask(db, registered.id)!, HUMAN_ACTOR_ID, clock.now(), undefined, "webui");
  else finish(db, clock, registered);
  await landing.converge();
  return { workspace, publish, db, clock, github, landing, landingDeps, wakes: () => wakes, root: getTask(db, registered.id)! };
}

type Scene = Awaited<ReturnType<typeof prRoot>>;

/** escalate の PR が CI 赤に倒れたときの merge question の文。 */
const REPAIRS_DID_NOT_FIX = `"ship"'s PR #1 has CI red that the board's CI repairs did not fix. ${CI_RED_QUESTION}`;

const ciRepairs = ({ db, root }: Scene) => listChildren(db, root.id).filter((child) => child.type === "work");
const recipientQuestions = ({ db, root }: Scene) => listChildren(db, root.id).filter((child) => child.type === "question");
const tickFor = (merge: MergeDial) => (merge === "auto_if_ci_green" ? "auto_merge" : "outside_merge");
const openMergeQuestion = ({ db }: Scene) => getTask(db, listBoard(db).find((q) => q.question_pending_merge_pr === 1)!.id)!;

/** CI 修理子が commit せずに完了し、その完了時レビューが決着する —— 門は開き、帰る内容は無い。 */
function completeRepairWithoutCommit({ db, clock }: Scene, repair: Task) {
  completeOnTaskBranch(db, getTask(db, repair.id)!, "worker", clock.now());
  settleReviews(db, clock.now());
}

/** CI 修理子を盤面の経路で完了させる: 拾い、task の checkout で commit し、完了の門を通り、完了時レビューを決着させ、帰り先(根)へ merge back する。 */
async function completeRepairWithCommit({ db, clock, workspace }: Scene, repair: Task, file: string) {
  const place = await prepareAtPickup(db, workspace, repair);
  commitWork(place.path, file, "fixed\n");
  completeAtGate(db, repair, acceptWorkerTip(db, place, repair.id, clock.now(), "completion_gate").tip, clock.now());
  settleReviews(db, clock.now());
  tearDownRepair(db, clock, workspace, getTask(db, repair.id)!);
}

it.each([
  ["escalate", false],
  ["auto_if_ci_green", false],
  ["external", false],
  ["auto_if_ci_green", true],
] as const)("%s(保護 %s)の PR で、盤面が push した head のコードの失敗を読むと、根の Executor に根の review_by を継いだ CI 修理子を盤面の名義で立てる", async (merge, isProtected) => {
  const scene = await prRoot(`ci-repair-${merge}-${isProtected}`, merge, { reviewBy: ["kani"], isProtected });
  const head = git(scene.workspace.path, "rev-parse", `task/${scene.root.id}`);
  scene.github.scriptChecks([{ name: "test (ubuntu)", verdict: "FAILURE" }, { name: "lint", verdict: "SUCCESS" }]);
  const wakes = scene.wakes();

  await scene.landing.tick(tickFor(isProtected ? "escalate" : merge));

  const [repair] = ciRepairs(scene);
  expect(ciRepairs(scene)).toHaveLength(1);
  expect(repair).toMatchObject({ parent_id: scene.root.id, assignee: "worker", review_flag: 1, review_by: ["kani"] });
  expect(repair!.purpose).toContain("test (ubuntu)");
  expect(repair!.purpose).not.toContain("lint");
  expect(boardEvents(scene.db, repair!.id, "task_registered")).toEqual([
    expect.objectContaining({ actor_id: BOARD_ACTOR_ID, origin: "board", payload: expect.objectContaining({ ci_repair: { pr_number: 1, head } }) }),
  ]);
  expect(boardEvents(scene.db, scene.root.id, "ci_red_read")).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "ci_red_read", pr_number: 1, head, failed_checks: ["test (ubuntu)"] } },
  ]);
  expect(boardEvents(scene.db, scene.root.id, "ci_repair_registered")).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "ci_repair_registered", pr_number: 1, head, failed_checks: ["test (ubuntu)"], task_id: repair!.id } },
  ]);
  // ADR 0119 決定2: 登録は pickup の契機
  expect(scene.wakes() - wakes).toBe(1);
  // auto の赤は question に倒さない —— merge question は立たず(escalate・保護は開いたまま)、PR は merge されない
  expect(mergeQuestions(scene.db)).toHaveLength(merge === "escalate" || isProtected ? 1 : 0);
  expect(scene.github.merged).toEqual([]);
});

// ADR 0516 決定2・4: 修理の前に、同じ head で失敗したジョブだけを1回再実行し、その結果を後の tick で読む。回数は記録から導く
const RERUNNABLE_RED = [{ name: "test (ubuntu)", verdict: "FAILURE", runId: "101" }, { name: "lint", verdict: "SUCCESS", runId: "102" }];
const RERUNNING = [{ name: "test (ubuntu)", verdict: null, runId: "101" }, { name: "lint", verdict: "SUCCESS", runId: "102" }];
const rerunEvents = ({ db, root }: Scene) => boardEvents(db, root.id, "ci_failed_jobs_rerun");

it.each(["escalate", "auto_if_ci_green", "external"] as const)("%s の PR は、赤を読むとまず失敗したジョブだけを1回再実行し、その結果がまた赤のときだけ CI 修理子を立てる", async (merge) => {
  const scene = await prRoot(`ci-rerun-red-${merge}`, merge);
  const head = git(scene.workspace.path, "rev-parse", `task/${scene.root.id}`);
  const questions = mergeQuestions(scene.db);
  scene.github.scriptChecks(RERUNNABLE_RED);

  await scene.landing.tick(tickFor(merge));

  expect(scene.github.failedJobReruns).toEqual(["101"]);
  expect(rerunEvents(scene)).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "ci_failed_jobs_rerun", pr_number: 1, head, run_ids: ["101"] } },
  ]);
  expect(ciRepairs(scene)).toEqual([]);
  expect(mergeQuestions(scene.db)).toEqual(questions);
  scene.github.scriptChecks(RERUNNING);
  await scene.landing.tick(tickFor(merge));
  expect(ciRepairs(scene)).toEqual([]);

  scene.github.scriptChecks(RERUNNABLE_RED);
  await scene.landing.tick(tickFor(merge));

  expect(ciRepairs(scene)).toHaveLength(1);
  expect(scene.github.failedJobReruns).toEqual(["101"]);
  expect(mergeQuestions(scene.db)).toEqual(questions);
});

it("再実行の結果が緑なら CI 修理子は立たない", async () => {
  const scene = await prRoot("ci-rerun-green", "escalate");
  scene.github.scriptChecks(RERUNNABLE_RED);
  await scene.landing.tick("outside_merge");

  scene.github.scriptChecks([{ name: "test (ubuntu)", verdict: "SUCCESS", runId: "101" }]);
  await scene.landing.tick("outside_merge");

  expect(ciRepairs(scene)).toEqual([]);
});

it("同じ head の再実行は、起動し直した盤面も撃ち直さず、また赤なら CI 修理子へ進む", async () => {
  const scene = await prRoot("ci-rerun-restart", "escalate");
  scene.github.scriptChecks(RERUNNABLE_RED);
  await scene.landing.tick("outside_merge");

  const restarted = createLanding(scene.landingDeps);
  await restarted.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual(["101"]);
  expect(rerunEvents(scene)).toHaveLength(1);
  expect(ciRepairs(scene)).toHaveLength(1);
});

it.each(["escalate", "auto_if_ci_green", "external"] as const)("%s の cancel だけの PR は1回再実行され、また cancel されると修理も question も立たない", async (merge) => {
  const scene = await prRoot(`ci-rerun-cancelled-${merge}`, merge);
  const questions = mergeQuestions(scene.db);
  scene.github.scriptChecks([{ name: "test", verdict: "CANCELLED", runId: "101" }]);

  await scene.landing.tick(tickFor(merge));
  await scene.landing.tick(tickFor(merge));
  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual(["101"]);
  expect(rerunEvents(scene)).toHaveLength(1);
  expect(ciRepairs(scene)).toEqual([]);
  expect(recipientQuestions(scene)).toEqual([]);
  expect(mergeQuestions(scene.db)).toEqual(questions);
  expect(scene.github.issueComments.filter(({ body }) => body.startsWith("The tidepool board stopped"))).toEqual([]);
  expect(boardEvents(scene.db, scene.root.id, "ci_red_read")).toEqual([]);
});

it("GitHub が再実行を受けなかった回は何も刻まず、次の tick が撃ち直す", async () => {
  const scene = await prRoot("ci-rerun-refused", "escalate");
  scene.github.scriptChecks(RERUNNABLE_RED);
  scene.github.scriptRerunFailures({ "101": new Error("HTTP 403: Resource not accessible by integration") });

  await scene.landing.tick("outside_merge");

  expect(rerunEvents(scene)).toEqual([]);
  expect(ciRepairs(scene)).toEqual([]);
  scene.github.scriptRerunFailures({});
  await scene.landing.tick("outside_merge");
  expect(scene.github.failedJobReruns).toEqual(["101", "101"]);
  expect(rerunEvents(scene)).toHaveLength(1);
  expect(ciRepairs(scene)).toEqual([]);
});

const FAILED_AND_CANCELLED = [{ name: "test (ubuntu)", verdict: "FAILURE", runId: "101" }, { name: "test (macos)", verdict: "CANCELLED", runId: "102" }];

it("失敗した run と cancel された run が別でも、両方を再実行する", async () => {
  const scene = await prRoot("ci-rerun-failed-and-cancelled", "escalate");
  scene.github.scriptChecks(FAILED_AND_CANCELLED);

  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual(["101", "102"]);
  expect(rerunEvents(scene).map(({ payload }) => payload.kind === "ci_failed_jobs_rerun" && payload.run_ids)).toEqual([["101", "102"]]);
});

it("GitHub が一部の run の再実行だけを受けると、受けた run だけを刻み、次の tick は受けなかった run だけを撃ち直し、その後の赤で CI 修理子へ進む", async () => {
  const scene = await prRoot("ci-rerun-partial", "escalate");
  scene.github.scriptChecks(FAILED_AND_CANCELLED);
  scene.github.scriptRerunFailures({ "102": new Error("HTTP 502: Bad Gateway") });

  await scene.landing.tick("outside_merge");

  expect(rerunEvents(scene).map(({ payload }) => payload.kind === "ci_failed_jobs_rerun" && payload.run_ids)).toEqual([["101"]]);
  scene.github.scriptRerunFailures({});
  await scene.landing.tick("outside_merge");
  expect(scene.github.failedJobReruns).toEqual(["101", "102", "102"]);
  expect(rerunEvents(scene).map(({ payload }) => payload.kind === "ci_failed_jobs_rerun" && payload.run_ids)).toEqual([["101"], ["102"]]);
  expect(ciRepairs(scene)).toEqual([]);

  await scene.landing.tick("outside_merge");

  expect(ciRepairs(scene)).toHaveLength(1);
  expect(scene.github.failedJobReruns).toHaveLength(3);
});

it("再実行を待つ間に重なった tick が同じ run の再実行を刻んでも、待ち終えた tick は刻み直さない", async () => {
  const scene = await prRoot("ci-rerun-overlapping-ticks", "escalate");
  scene.github.scriptChecks(RERUNNABLE_RED);
  let release!: () => void;
  scene.github.scriptRerunGate(new Promise((resolve) => (release = resolve)));

  const first = scene.landing.tick("outside_merge");
  await vi.waitFor(() => expect(scene.github.failedJobReruns).toHaveLength(1));
  scene.github.scriptRerunGate(null);
  await scene.landing.tick("outside_merge");
  expect(rerunEvents(scene)).toHaveLength(1);
  release();
  await first;

  expect(rerunEvents(scene)).toHaveLength(1);
  expect(ciRepairs(scene)).toEqual([]);
});

// ADR 0516 決定7: 失敗の詳細は盤面が自分の身元で取り、ジョブごとのエラー箇所を指示と分けた引用のデータとして purpose に入れる。切り出しと文面は
// domain 層(tests/ci-log.test.ts・tests/ci-repair-purpose.test.ts)が釘を打つ —— ここは run ごとの読みと、それが purpose に届くことだけを見る
// 下の run を持つ失敗は、最初の tick で再実行され(決定4)、また赤と読んだ次の tick でログを読む
const FAILED_JOBS = [
  { name: "test (macos-latest, 5/5)", verdict: "FAILURE", runId: "101" },
  { name: "test (ubuntu-latest, 1/2)", verdict: "FAILURE", runId: "101" },
  { name: "check", verdict: "FAILURE", runId: "102" },
];
/** `--log-failed` の形で、ジョブごとに落ちた step の1行 `marker` を持つ run のログ。 */
const runLog = (jobs: Record<string, string>) =>
  Object.entries(jobs)
    .flatMap(([job, marker]) => ["##[endgroup]", marker, "##[error]Process completed with exit code 1."].map((text) => `${job}\tRun step\t2026-12-21T07:29:47.6426882Z ${text}`))
    .join("\n");
const LOGS = { "101": runLog({ "test (macos-latest, 5/5)": "macos marker", "test (ubuntu-latest, 1/2)": "ubuntu marker" }), "102": runLog({ check: "check ```marker```" }) };

it("CI 修理子の purpose は、失敗したジョブのログを run ごとに1回読み、ジョブの見出しと fence で囲んだ引用のデータとして運ぶ", async () => {
  const scene = await prRoot("ci-repair-excerpts", "escalate");
  scene.github.scriptChecks(FAILED_JOBS);
  scene.github.scriptFailedJobLogs(LOGS);
  await scene.landing.tick("outside_merge");

  await scene.landing.tick("outside_merge");

  const [repair] = ciRepairs(scene);
  expect(scene.github.failedJobLogReads).toEqual(["101", "102"]);
  expect(repair!.purpose).toContain("### test (macos-latest, 5/5)\n\n```text\nmacos marker\n```");
  expect(repair!.purpose).toContain("### test (ubuntu-latest, 1/2)\n\n```text\nubuntu marker\n```");
  expect(repair!.purpose).toContain("### check\n\n````text\ncheck ```marker```\n````");
});

it("読めない run があっても CI 修理子は立ち、読めた run の抜粋を運び、読めなかった run を名指す", async () => {
  const scene = await prRoot("ci-repair-log-unreadable", "escalate");
  scene.github.scriptChecks(FAILED_JOBS);
  scene.github.scriptFailedJobLogs({ ...LOGS, "101": new Error("HTTP 403: Resource not accessible by integration") });
  await scene.landing.tick("outside_merge");

  await scene.landing.tick("outside_merge");

  const [repair] = ciRepairs(scene);
  expect(ciRepairs(scene)).toHaveLength(1);
  expect(repair!.purpose).toContain("Failing checks: test (macos-latest, 5/5), test (ubuntu-latest, 1/2), check.");
  expect(repair!.purpose).toContain("The board could not read the failed job logs of run 101; the jobs in them have only their names above.");
  expect(repair!.purpose).toContain("### check\n\n````text\ncheck ```marker```\n````");
  expect(repair!.purpose).not.toContain("macos marker");
});

/** The typed failures a call to GitHub can meet, besides the two that stop the repair, with how many lines each leaves in the log: none when its stop
 *  has a question of its own (ADR 0549 決定3). */
const TYPED_FAILURES = ([
  [new UnknownWorkspaceError("tidepool"), 1],
  [new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" }), 0],
  [new WorkspaceRepoMismatchError("remembered another repo"), 0],
  [new RemoteRepositoryMismatchError("origin points elsewhere"), 1],
] as const).map(([error, logs]) => [error.constructor.name, error, logs] as const);
/** ADR 0399 決定5 (repo の食い違い) / ADR 0402 決定3 (gh の版の不一致): the two that stop it, with how many questions of the mismatch the scan then leaves. */
const STOPS = [
  ["repo の食い違い", new DeclaredRepoMismatchError("recorded another repo"), 1],
  ["gh の版の不一致", new GhVersionError("gh version mismatch"), 0],
] as const;
const rerunRuns = (scene: Scene) => rerunEvents(scene).map(({ payload }) => payload.kind === "ci_failed_jobs_rerun" && payload.run_ids);

it.each(TYPED_FAILURES)("run のログを %s で読めなくても、CI 修理子は読めなかった run を名指して立つ", async (_, failure) => {
  const scene = await prRoot("ci-repair-log-typed-failure", "escalate");
  vi.spyOn(console, "error").mockImplementation(() => {});
  scene.github.scriptChecks(FAILED_JOBS);
  scene.github.scriptFailedJobLogs({ ...LOGS, "101": failure });
  await scene.landing.tick("outside_merge");

  await scene.landing.tick("outside_merge");

  expect(ciRepairs(scene).map(({ purpose }) => purpose)).toEqual([expect.stringContaining("The board could not read the failed job logs of run 101;")]);
});

it.each(STOPS)("run のログの読みが%sに当たれば、読めなかった run に数えず、CI 修理子を立てず、log にも出さない", async (_, failure, questions) => {
  const scene = await prRoot("ci-repair-log-stopped", "escalate");
  scene.github.scriptChecks(FAILED_JOBS);
  await scene.landing.tick("outside_merge");
  scene.github.scriptFailedJobLogs({ ...LOGS, "101": failure });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobLogReads).toEqual(["101", "102"]);
  expect(ciRepairs(scene)).toEqual([]);
  expect(promotionFailures(scene.db, scene.root.id)).toHaveLength(questions);
  expect(logged).not.toHaveBeenCalled();
});

const RERUN_SURFACES = ["escalate", "auto_if_ci_green"] as const;

it.each(RERUN_SURFACES.flatMap((merge) => TYPED_FAILURES.map((failure) => [merge, ...failure] as const)))("%s の PR の run の再実行が %s で落ちれば、受けた run だけを刻み、question の無い失敗だけを log に出して、次の tick が撃ち直す", async (merge, _, failure, logs) => {
  const scene = await prRoot("ci-rerun-typed-failure", merge);
  scene.github.scriptChecks(FAILED_AND_CANCELLED);
  scene.github.scriptRerunFailures({ "102": failure });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  await scene.landing.tick(tickFor(merge));
  await scene.landing.tick(tickFor(merge));

  const refused = [expect.stringContaining("GitHub did not rerun run 102's failed jobs"), failure];
  expect(logged.mock.calls).toEqual(logs === 0 ? [] : [refused, refused]);
  expect(rerunRuns(scene)).toEqual([["101"]]);
  expect(scene.github.failedJobReruns).toEqual(["101", "102", "102"]);
});

it.each(RERUN_SURFACES.flatMap((merge) => STOPS.map((stop) => [merge, ...stop] as const)))("%s の PR の run の再実行が%sに当たれば、受けた run を刻んだ後に、log にも出さずに止まる", async (merge, _, failure, questions) => {
  const scene = await prRoot("ci-rerun-stopped", merge);
  scene.github.scriptChecks(FAILED_AND_CANCELLED);
  scene.github.scriptRerunFailures({ "101": failure });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  await scene.landing.tick(tickFor(merge));

  expect(rerunRuns(scene)).toEqual([["102"]]);
  expect(promotionFailures(scene.db, scene.root.id)).toHaveLength(questions);
  expect(logged).not.toHaveBeenCalled();
});

it("ログを読む間に人間が hold と答えた PR には、読み終えても CI 修理子を立てない", async () => {
  const scene = await prRoot("ci-repair-held-mid-read", "escalate");
  scene.github.scriptChecks(FAILED_JOBS);
  scene.github.scriptFailedJobLogs(LOGS);
  await scene.landing.tick("outside_merge");
  let release!: () => void;
  scene.github.scriptFailedJobLogGate(new Promise((resolve) => (release = resolve)));

  const ticking = scene.landing.tick("outside_merge");
  await vi.waitFor(() => expect(scene.github.failedJobLogReads).toHaveLength(2));
  await submitAnswer(
    { db: scene.db, pollNow: () => {}, landing: scene.landing, workspace: scene.workspace, github: scene.github },
    openMergeQuestion(scene), ["hold"], undefined, () => scene.clock.now(), "webui",
  );
  release();
  await ticking;

  expect(ciRepairs(scene)).toEqual([]);
});

it("ログを読む間に重なった tick が同じ head の CI 修理子を立てても、読み終えた tick は2つ目を立てない", async () => {
  const scene = await prRoot("ci-repair-overlapping-ticks", "escalate");
  scene.github.scriptChecks(FAILED_JOBS);
  scene.github.scriptFailedJobLogs(LOGS);
  await scene.landing.tick("outside_merge");
  let release!: () => void;
  scene.github.scriptFailedJobLogGate(new Promise((resolve) => (release = resolve)));

  const first = scene.landing.tick("outside_merge");
  await vi.waitFor(() => expect(scene.github.failedJobLogReads).toHaveLength(2));
  scene.github.scriptFailedJobLogGate(null);
  await scene.landing.tick("outside_merge");
  expect(ciRepairs(scene)).toHaveLength(1);
  release();
  await first;

  expect(ciRepairs(scene)).toHaveLength(1);
});

it("auto の PR は CI 修理子の間もキューに残り、修理が完了して門が開いた後の tick で CI を読み直される", async () => {
  const scene = await prRoot("ci-repair-auto-queue", "auto_if_ci_green");
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("auto_merge");
  const [repair] = ciRepairs(scene);

  expect(await readOnNextTick(scene.landing, scene.github)).toEqual([]);
  completeRepairWithoutCommit(scene, repair!);
  scene.github.scriptCiStatus("success");

  expect(await readOnNextTick(scene.landing, scene.github)).toEqual([1]);
  expect(scene.github.merged.map(({ number }) => number)).toEqual([1]);
});

it("人間が完了した根の CI 修理子は人間が担い、review の欄を持たない", async () => {
  const scene = await prRoot("ci-repair-human-root", "escalate", { executor: HUMAN_ACTOR_ID });
  scene.github.scriptCiStatus("failure");

  await scene.landing.tick("outside_merge");

  expect(ciRepairs(scene)).toEqual([expect.objectContaining({ assignee: HUMAN_ACTOR_ID, review_flag: 0, review_by: null })]);
});

it.each([
  ["実行中の check が残る", [{ name: "test (ubuntu)", verdict: "FAILURE" }, { name: "test (macos)", verdict: null }]],
  ["cancel だけ", [{ name: "test", verdict: "CANCELLED" }]],
  ["承認待ち", [{ name: "test", verdict: "ACTION_REQUIRED" }]],
] as const)("%s間は CI 修理子を立てない —— escalate の merge question はそのまま", async (_, checks) => {
  const scene = await prRoot(`ci-repair-none-${checks[checks.length - 1]!.verdict}`, "escalate");
  const before = mergeQuestions(scene.db);
  scene.github.scriptChecks([...checks]);

  await scene.landing.tick("outside_merge");

  expect(ciRepairs(scene)).toEqual([]);
  expect(mergeQuestions(scene.db)).toEqual(before);
  expect(boardEvents(scene.db, scene.root.id, "ci_red_read")).toEqual([]);
});

it("auto の PR は、実行中と cancel だけの間はキューに残って待ち、承認待ちは今の CI 赤の question になる", async () => {
  const scene = await prRoot("ci-repair-auto-none", "auto_if_ci_green");
  for (const checks of [[{ name: "test", verdict: "FAILURE" }, { name: "test (macos)", verdict: null }], [{ name: "test", verdict: "CANCELLED" }]]) {
    scene.github.scriptChecks(checks);
    expect(await readOnNextTick(scene.landing, scene.github)).toEqual([1]);
    expect(mergeQuestions(scene.db)).toEqual([]);
  }
  scene.github.scriptChecks([{ name: "test", verdict: "ACTION_REQUIRED" }]);

  await scene.landing.tick("auto_merge");

  expect(ciRepairs(scene)).toEqual([]);
  expect(mergeQuestions(scene.db).map(({ purpose }) => purpose)).toEqual([CI_RED_PURPOSE]);
});

it("盤面の外で push された head の赤には CI 修理子を立てない", async () => {
  const scene = await prRoot("ci-repair-outside-head", "escalate");
  await pushOutsideBoard(scene.workspace, scene.root.id);
  scene.github.scriptCiStatus("failure");

  await scene.landing.tick("outside_merge");

  expect(ciRepairs(scene)).toEqual([]);
});

it("猶予を過ぎても check が未報告の auto の PR は今の未報告の question になり、CI 修理子は立たない", async () => {
  const scene = await prRoot("ci-repair-unreported", "auto_if_ci_green");
  scene.github.scriptCiStatus("unreported");
  await scene.landing.tick("auto_merge");
  await scene.clock.advance(5 * 60_000);

  await scene.landing.tick("auto_merge");

  expect(ciRepairs(scene)).toEqual([]);
  expect(mergeQuestions(scene.db).map(({ purpose }) => purpose)).toEqual([expect.stringMatching(/no CI check reported.*Merge anyway, or hold\?$/)]);
});

it("未報告の question の PR に赤が報告されれば、走査はキューに戻すだけで赤を追わず、次の tick が CI 修理子を立てる", async () => {
  const scene = await prRoot("ci-repair-requeued-red", "auto_if_ci_green");
  scene.github.scriptCiStatus("unreported");
  await scene.clock.advance(5 * 60_000);
  await scene.landing.tick("auto_merge");
  scene.github.scriptCiStatus("failure");

  await scene.landing.tick("outside_merge");
  expect(ciRepairs(scene)).toEqual([]);
  expect(boardEvents(scene.db, scene.root.id, "ci_red_read")).toEqual([]);

  await scene.landing.tick("auto_merge");
  expect(ciRepairs(scene)).toHaveLength(1);
  expect(listBoard(scene.db).filter((q) => q.question_pending_merge_pr === 1 && q.status === "todo")).toEqual([]);
});

it("hold と答えた PR には CI 修理子を立てない", async () => {
  const scene = await prRoot("ci-repair-held", "escalate");
  await submitAnswer(
    { db: scene.db, pollNow: () => {}, landing: scene.landing, workspace: scene.workspace, github: scene.github },
    openMergeQuestion(scene), ["hold"], undefined, () => scene.clock.now(), "webui",
  );
  scene.github.scriptCiStatus("failure");

  await scene.landing.tick("outside_merge");

  expect(ciRepairs(scene)).toEqual([]);
});

it.each(["escalate", "auto_if_ci_green"] as const)("%s の PR の読みが失敗した回は何もしない", async (merge) => {
  const scene = await prRoot(`ci-repair-unreadable-${merge}`, merge);
  scene.github.scriptCiStatus("failure");
  scene.github.scriptStateReadFailure(1, new Error("GitHub is down"));
  scene.github.scriptUnreadable(1);

  await scene.landing.tick(tickFor(merge));

  expect(ciRepairs(scene)).toEqual([]);
  expect(boardEvents(scene.db, scene.root.id, "ci_repair_registered")).toEqual([]);
});

it("未決着の CI 修理子がある間、merge 回答は拒まれ、merge question の注釈がその修理子を名指し、tick を重ねても2つ目は立たない", async () => {
  const scene = await prRoot("ci-repair-gate", "escalate");
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("outside_merge");
  const [repair] = ciRepairs(scene);
  scene.github.scriptCiStatus("success");

  await expect(answerMergeQuestion(scene)).rejects.toThrow("cannot merge yet: 1 attached child task(s) unsettled");
  expect(landingAnnotation(scene.db, openMergeQuestion(scene))).toEqual({ blocked_by: "attached_children", ci_repair: repair!.id });
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("outside_merge");
  expect(ciRepairs(scene)).toHaveLength(1);
  // 門が閉じて待つ tick は赤の読みを刻まない
  expect(boardEvents(scene.db, scene.root.id, "ci_red_read")).toHaveLength(1);
});

it("担当が取れなければ代わりの担当の question が付帯子として着地の門を閉じ、その head の1つに数え、登録しないと答えた後は CI 赤の question に倒れる", async () => {
  const scene = await prRoot("ci-repair-recipient", "escalate", { assigneeDeps: { agentRegistered: () => false } });
  scene.github.scriptCiStatus("failure");
  const wakes = scene.wakes();

  await scene.landing.tick("outside_merge");
  await scene.landing.tick("outside_merge");

  // 拾える task は立っていない —— pickup を突かない
  expect(scene.wakes() - wakes).toBe(0);
  const [question] = recipientQuestions(scene);
  expect(recipientQuestions(scene)).toHaveLength(1);
  expect(ciRepairs(scene)).toEqual([]);
  expect(boardEvents(scene.db, question!.id, "task_registered")).toEqual([expect.objectContaining({ actor_id: BOARD_ACTOR_ID, origin: "board" })]);
  expect(landingAnnotation(scene.db, openMergeQuestion(scene))).toEqual({ blocked_by: "attached_children", ci_repair: question!.id });

  await submitAnswer({ db: scene.db, pollNow: () => {}, landing: scene.landing }, question!, ["Don't register this CI repair"], undefined, () => scene.clock.now(), "webui");
  await scene.landing.tick("outside_merge");

  expect(recipientQuestions(scene).filter((q) => q.status === "todo")).toEqual([]);
  expect(mergeQuestions(scene.db).map(({ purpose }) => purpose)).toEqual([REPAIRS_DID_NOT_FIX]);
});

it("代わりの担当の question に agent の名前で答えると、根の review_by を継いだ CI 修理子が立ち、注釈がそれを名指し、修理の登録は数え直さない", async () => {
  const scene = await prRoot("ci-repair-recipient-named", "escalate", { reviewBy: ["kani"], assigneeDeps: { agentRegistered: (name) => name !== "worker" } });
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("outside_merge");
  const [question] = recipientQuestions(scene);

  await submitAnswer(
    {
      db: scene.db, pollNow: () => {}, landing: scene.landing, defaultAgentName: "tako",
      registryCandidates: () => ({ assignees: ["tako", "deckhand", "human"], builtIns: [], workspaces: [], icons: {} }),
    },
    question!, ["deckhand"], undefined, () => scene.clock.now(), "webui",
  );

  const [repair] = ciRepairs(scene);
  expect(repair).toMatchObject({ assignee: "deckhand", review_flag: 1, review_by: ["kani"] });
  expect(landingAnnotation(scene.db, openMergeQuestion(scene))).toEqual({ blocked_by: "attached_children", ci_repair: repair!.id });
  expect(boardEvents(scene.db, scene.root.id, "ci_repair_registered").map(({ payload }) => payload.kind === "ci_repair_registered" && payload.task_id)).toEqual([question!.id]);
});

// ADR 0516 決定2: conflict した PR は追いつきが受け持つ —— 追いつきに渡らない古い CONFLICTING の読みは、今どおり CI 赤の question に倒れる
it("auto の PR が CONFLICTING と読まれれば、追いつきに渡らなくても CI 修理子を立てず、今の CI 赤の question になる", async () => {
  const scene = await prRoot("ci-repair-auto-conflicting", "auto_if_ci_green");
  scene.github.scriptCiStatus("failure");
  scene.github.scriptMergeable(1, "CONFLICTING");

  await scene.landing.tick("auto_merge");

  expect(ciRepairs(scene)).toEqual([]);
  expect(mergeQuestions(scene.db).map(({ purpose }) => purpose)).toEqual([CI_RED_PURPOSE]);
});

it("その head の修理が commit せずに完了して赤が残ると、起動し直した盤面も立て直さず、開いている merge question を CI 赤の文で立て直し、tick を重ねても question は増えない", async () => {
  const scene = await prRoot("ci-repair-settled-red", "escalate");
  const head = git(scene.workspace.path, "rev-parse", `task/${scene.root.id}`);
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("outside_merge");
  const original = openMergeQuestion(scene);
  completeRepairWithoutCommit(scene, ciRepairs(scene)[0]!);
  const restarted = createLanding(scene.landingDeps);

  await restarted.tick("outside_merge");
  await restarted.tick("outside_merge");

  expect(ciRepairs(scene)).toHaveLength(1);
  expect(mergeQuestions(scene.db)).toEqual([
    { pr: 1, registrant: [BOARD_ACTOR_ID, "board"], recommendation: "hold", purpose: REPAIRS_DID_NOT_FIX },
  ]);
  expect(getTask(scene.db, original.id)!.status).not.toBe("todo");
  expect(boardEvents(scene.db, scene.root.id, "ci_red_fell")).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "ci_red_fell", pr_number: 1, head, failed_checks: ["test"], reason: "repaired_red" } },
  ]);
});

it("auto の PR は、その head の修理が commit せずに完了して赤が残るとキューを外れて CI 赤の question に倒れ、tick を重ねても question は増えない", async () => {
  const scene = await prRoot("ci-repair-auto-fall", "auto_if_ci_green");
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("auto_merge");
  completeRepairWithoutCommit(scene, ciRepairs(scene)[0]!);

  await scene.landing.tick("auto_merge");
  await scene.landing.tick("auto_merge");
  await scene.landing.tick("outside_merge");

  expect(ciRepairs(scene)).toHaveLength(1);
  expect(mergeQuestions(scene.db).map(({ purpose }) => purpose)).toEqual([CI_RED_PURPOSE]);
  expect(boardEvents(scene.db, scene.root.id, "ci_red_fell")).toHaveLength(1);
});

it("external の PR は、その head の修理が commit せずに完了して赤が残ると question でなく PR のコメントに書き、tick を重ねてもコメントは1つ", async () => {
  const scene = await prRoot("ci-repair-external-fall", "external");
  const head = git(scene.workspace.path, "rev-parse", `task/${scene.root.id}`);
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("outside_merge");
  completeRepairWithoutCommit(scene, ciRepairs(scene)[0]!);

  await scene.landing.tick("outside_merge");
  await scene.landing.tick("outside_merge");

  expect(mergeQuestions(scene.db)).toEqual([]);
  const boardComments = scene.github.issueComments.filter(({ body }) => body.startsWith("The tidepool board stopped"));
  expect(boardComments.map(({ ref, body }) => ({ number: ref.number, body }))).toEqual([{
    number: 1,
    body: `The tidepool board stopped repairing this PR's red CI on ${head}: the CI repair for this head settled with CI still red. Failing checks: test. ` +
      "If the failure is flaky, re-run the failed jobs here.",
  }]);
});

it("修理の commit が merge back と収束の push で PR に届き、新しい head の CI が読まれて2つ目が立ち、PR の3つ目は立たずに上限で倒れる", async () => {
  const scene = await prRoot("ci-repair-loop", "escalate");
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("outside_merge");
  const [first] = ciRepairs(scene);

  await completeRepairWithCommit(scene, first!, "fix-1.txt");
  // 修理が帰った後、収束が push する前の tick は、まだ push していない内容を待って倒れない
  await scene.landing.tick("outside_merge");
  expect(boardEvents(scene.db, scene.root.id, "ci_red_fell")).toEqual([]);
  await scene.landing.converge();
  const second = git(scene.workspace.head_repo!, "rev-parse", `task/${scene.root.id}`);
  expect(git(scene.workspace.head_repo!, "show", `${second}:fix-1.txt`)).toBe("fixed");

  await scene.landing.tick("outside_merge");
  const repairs = ciRepairs(scene);
  expect(repairs.map(({ status }) => status)).toEqual(["done", "todo"]);
  expect(boardEvents(scene.db, scene.root.id, "ci_repair_registered").map(({ payload }) => payload.kind === "ci_repair_registered" && payload.head)).toEqual([
    expect.any(String),
    second,
  ]);

  await completeRepairWithCommit(scene, repairs[1]!, "fix-2.txt");
  await scene.landing.converge();
  await scene.landing.tick("outside_merge");

  expect(ciRepairs(scene)).toHaveLength(2);
  expect(boardEvents(scene.db, scene.root.id, "ci_red_fell").map(({ payload }) => payload.kind === "ci_red_fell" && payload.reason)).toEqual(["limit"]);
  expect(mergeQuestions(scene.db).map(({ purpose }) => purpose)).toEqual([REPAIRS_DID_NOT_FIX]);
});

// ADR 0516 決定3: 再実行の前に、落ちた run が試した merge ref の base(保護ブランチの commit)の CI を確かめる。保護ブランチが赤い間は待ち、base より
// 後の commit が緑になったら追いつきで PR の CI を走らせ直し、それを1回の再実行に数える。保護ブランチに CI が無い repo では確かめない
const BASE = "b".repeat(40);
const LATER = "c".repeat(40);
/** 保護ブランチの commit と、その commit に報告された check(`verdict` が undefined なら check も status も無い)。 */
const protectedCommit = (sha: string, verdict?: string | null) => ({ sha, checks: verdict === undefined ? [] : [{ name: "test", verdict }] });
const BRANCH = Array.from({ length: PROTECTED_BRANCH_CI_HISTORY }, (_, i) => `refs/heads/main~${i}`);
const branchChecks = ({ db, root }: Scene) => boardEvents(db, root.id, "ci_protected_branch_checked").map(({ payload }) => payload);
const waitEnds = ({ db, root }: Scene) => boardEvents(db, root.id, "ci_protected_branch_wait_ended").map(({ payload }) => payload);
const pushes = ({ db, root }: Scene) => boardEvents(db, root.id, "pr_branch_pushed");
const checkoutLine = (head: string, base: string) =>
  `test (ubuntu)\tRun actions/checkout@v7\t2026-12-21T02:17:01.3023041Z HEAD is now at 0ecf3fe Merge ${head} into ${base}`;

/** 盤面が最後に push した head が、run 101 のジョブ 9001 で落ちる —— そのログの checkout が、head を保護ブランチの `base` に merge した merge ref を名指す。 */
function failOnBase(scene: Scene, base = BASE) {
  const head = lastPushedHead(scene.db, scene.root.id)!;
  scene.github.scriptChecks([{ name: "test (ubuntu)", verdict: "FAILURE", runId: "101", jobId: "9001" }]);
  scene.github.scriptJobLogs({ "9001": checkoutLine(head, base) });
  return head;
}

/** 保護ブランチの CI を直し、base より後の commit を緑にする —— 追いつきが取り込むものを GitHub の保護ブランチに置く。 */
function fixProtectedBranch(scene: Scene, base = BASE, baseVerdict: string | undefined = "FAILURE") {
  scene.publish("fixed-main.txt", "fixed\n", "fix main on GitHub");
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, "SUCCESS"), protectedCommit(base, baseVerdict)]);
}

it("base の CI が緑なら、保護ブランチの確認を盤面の名義で刻み、失敗したジョブの再実行へ進む", async () => {
  const scene = await prRoot("ci-branch-green", "escalate");
  const head = failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, null), protectedCommit(BASE, "SUCCESS")]);

  await scene.landing.tick("outside_merge");

  expect(scene.github.commitChecksReads).toEqual([BRANCH]);
  expect(scene.github.jobLogReads).toEqual(["9001"]);
  expect(boardEvents(scene.db, scene.root.id, "ci_protected_branch_checked")).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "ci_protected_branch_checked", pr_number: 1, head, base: BASE, result: "success" } },
  ]);
  expect(scene.github.failedJobReruns).toEqual(["101"]);
});

it.each(["escalate", "auto_if_ci_green", "external"] as const)("%s の PR は、base の CI が赤なら再実行も修理も question もせずに待ち、待ちの始まりを1回刻む", async (merge) => {
  const scene = await prRoot(`ci-branch-red-${merge}`, merge);
  const questions = mergeQuestions(scene.db);
  const head = failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, "FAILURE"), protectedCommit(BASE, "FAILURE")]);

  await scene.landing.tick(tickFor(merge));
  await scene.landing.tick(tickFor(merge));

  expect(branchChecks(scene)).toEqual([{ kind: "ci_protected_branch_checked", pr_number: 1, head, base: BASE, result: "failure" }]);
  expect(scene.github.failedJobReruns).toEqual([]);
  expect(ciRepairs(scene)).toEqual([]);
  expect(recipientQuestions(scene)).toEqual([]);
  expect(mergeQuestions(scene.db)).toEqual(questions);
  expect(scene.github.issueComments.filter(({ body }) => body.startsWith("The tidepool board stopped"))).toEqual([]);
  expect(scene.github.merged).toEqual([]);
  // 待つ間の base は記録から読む —— ログは読み直さない
  expect(scene.github.jobLogReads).toEqual(["9001"]);
  if (merge === "auto_if_ci_green") expect(await readOnNextTick(scene.landing, scene.github)).toEqual([1]);
});

it.each([
  ["cancel され、再実行できる Actions の run を持たない", "CANCELLED", "cancelled"],
  ["報告されていない", undefined, "unreported"],
] as const)("base の check が%sときも、後の commit の結果を待つ", async (_, verdict, result) => {
  const scene = await prRoot(`ci-branch-${result}`, "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, null), protectedCommit(BASE, verdict)]);

  await scene.landing.tick("outside_merge");

  expect(branchChecks(scene).map((payload) => payload.kind === "ci_protected_branch_checked" && payload.result)).toEqual([result]);
  expect(scene.github.failedJobReruns).toEqual([]);
  expect(pushes(scene)).toEqual([]);

  fixProtectedBranch(scene, BASE, verdict);
  await scene.landing.tick("outside_merge");

  expect(waitEnds(scene).map((payload) => payload.kind === "ci_protected_branch_wait_ended" && payload.reason)).toEqual(["later_green"]);
  expect(pushes(scene)).toHaveLength(1);
});

it("待っている PR は、後の保護ブランチの commit が緑になると保護ブランチを取り込んで push し、その head の赤は再実行せずに CI 修理子へ進む", async () => {
  const scene = await prRoot("ci-branch-restart", "escalate");
  const head = failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);
  await scene.landing.tick("outside_merge");
  expect(pushes(scene)).toEqual([]);

  fixProtectedBranch(scene);
  await scene.landing.tick("outside_merge");

  expect(waitEnds(scene)).toEqual([{ kind: "ci_protected_branch_wait_ended", pr_number: 1, head, reason: "later_green", green: LATER }]);
  const restarted = lastPushedHead(scene.db, scene.root.id)!;
  expect(restarted).not.toBe(head);
  expect(git(scene.workspace.head_repo!, "rev-parse", `task/${scene.root.id}`)).toBe(restarted);
  expect(git(scene.workspace.head_repo!, "show", `${restarted}:fixed-main.txt`)).toBe("fixed");
  expect(scene.github.failedJobReruns).toEqual([]);

  failOnBase(scene, LATER);
  await scene.landing.tick("outside_merge");

  expect(branchChecks(scene).map((payload) => payload.kind === "ci_protected_branch_checked" && [payload.head, payload.result])).toEqual([[head, "failure"], [restarted, "success"]]);
  expect(scene.github.failedJobReruns).toEqual([]);
  expect(boardEvents(scene.db, scene.root.id, "ci_repair_registered").map(({ payload }) => payload.kind === "ci_repair_registered" && payload.head)).toEqual([restarted]);
});

it("走らせ直した head の赤も、その run の base がまた赤なら、CI 修理子を立てずにもう一度待つ", async () => {
  const scene = await prRoot("ci-branch-restart-red-again", "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);
  await scene.landing.tick("outside_merge");
  fixProtectedBranch(scene);
  await scene.landing.tick("outside_merge");
  const restarted = lastPushedHead(scene.db, scene.root.id)!;

  failOnBase(scene, LATER);
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, "FAILURE"), protectedCommit(BASE, "FAILURE")]);
  await scene.landing.tick("outside_merge");

  expect(branchChecks(scene).at(-1)).toEqual({ kind: "ci_protected_branch_checked", pr_number: 1, head: restarted, base: LATER, result: "failure" });
  expect(ciRepairs(scene)).toEqual([]);
  expect(scene.github.failedJobReruns).toEqual([]);
});

it("base が赤く、今の保護ブランチがもう緑なら、最初の tick で待ちを始めて終え、すぐ走らせ直す", async () => {
  const scene = await prRoot("ci-branch-already-green", "auto_if_ci_green");
  const head = failOnBase(scene);
  fixProtectedBranch(scene);

  await scene.landing.tick("auto_merge");

  expect(branchChecks(scene).map((payload) => payload.kind === "ci_protected_branch_checked" && payload.result)).toEqual(["failure"]);
  expect(waitEnds(scene)).toEqual([{ kind: "ci_protected_branch_wait_ended", pr_number: 1, head, reason: "later_green", green: LATER }]);
  expect(pushes(scene)).toHaveLength(1);
  expect(scene.github.failedJobReruns).toEqual([]);
  expect(mergeQuestions(scene.db)).toEqual([]);
});

it("待つ間に base 自身が緑になれば、待ちを終えて失敗したジョブの再実行へ進み、走らせ直しはしない", async () => {
  const scene = await prRoot("ci-branch-base-turns-green", "escalate");
  const head = failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);
  await scene.landing.tick("outside_merge");

  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "SUCCESS")]);
  await scene.landing.tick("outside_merge");

  expect(scene.github.commitChecksReads).toEqual([BRANCH, [...BRANCH, BASE]]);
  expect(waitEnds(scene)).toEqual([{ kind: "ci_protected_branch_wait_ended", pr_number: 1, head, reason: "base_green" }]);
  expect(scene.github.failedJobReruns).toEqual(["101"]);
  expect(pushes(scene)).toEqual([]);
});

it("待つ間に PR の CI が緑になれば(人間が GitHub で再実行した)、待ちを終え、注釈から待ちが消える", async () => {
  const scene = await prRoot("ci-branch-pr-turns-green", "escalate");
  const head = failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);
  await scene.landing.tick("outside_merge");

  scene.github.scriptChecks([{ name: "test (ubuntu)", verdict: "SUCCESS", runId: "101", jobId: "9001" }]);
  await scene.landing.tick("outside_merge");
  await scene.landing.tick("outside_merge");

  expect(waitEnds(scene)).toEqual([{ kind: "ci_protected_branch_wait_ended", pr_number: 1, head, reason: "pr_green" }]);
  expect(landingAnnotation(scene.db, openMergeQuestion(scene))).toEqual({ blocked_by: null });
  expect(pushes(scene)).toEqual([]);
});

it("保護ブランチの直近の commit に check も status も無い repo では、ログも base も読まずに再実行へ進む", async () => {
  const scene = await prRoot("ci-branch-no-ci", "escalate");
  const head = failOnBase(scene);
  scene.github.scriptProtectedBranchCommits(BRANCH.map((_, i) => protectedCommit(String(i).repeat(40))));

  await scene.landing.tick("outside_merge");
  await scene.landing.tick("outside_merge");

  expect(branchChecks(scene)).toEqual([{ kind: "ci_protected_branch_checked", pr_number: 1, head, result: "no_ci" }]);
  expect(scene.github.commitChecksReads).toEqual([BRANCH]);
  expect(scene.github.jobLogReads).toEqual([]);
  expect(scene.github.failedJobReruns).toEqual(["101"]);
  expect(ciRepairs(scene)).toHaveLength(1);
});

it("直近の commit の報告が実行中の check 1件だけでも、CI のある repo と読んで base を確かめる", async () => {
  const scene = await prRoot("ci-branch-running-only", "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, null), protectedCommit(BASE)]);

  await scene.landing.tick("outside_merge");

  expect(branchChecks(scene).map((payload) => payload.kind === "ci_protected_branch_checked" && payload.result)).toEqual(["unreported"]);
  expect(scene.github.failedJobReruns).toEqual([]);
});

it("base より古い commit が緑でも走らせ直さない", async () => {
  const scene = await prRoot("ci-branch-older-green", "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, null), protectedCommit(BASE, "FAILURE"), protectedCommit("d".repeat(40), "SUCCESS")]);

  await scene.landing.tick("outside_merge");

  expect(waitEnds(scene)).toEqual([]);
  expect(pushes(scene)).toEqual([]);
});

it("base が直近の commit に無ければ、その commit だけを読み直して確かめる", async () => {
  const scene = await prRoot("ci-branch-old-base", "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([...BRANCH.map((_, i) => protectedCommit(String(i).repeat(40), null)), protectedCommit(BASE, "SUCCESS")]);

  await scene.landing.tick("outside_merge");

  expect(scene.github.commitChecksReads).toEqual([BRANCH, [BASE]]);
  expect(scene.github.failedJobReruns).toEqual(["101"]);
});

it("base の実行中の間は何も刻まず、次の tick で読み直す", async () => {
  const scene = await prRoot("ci-branch-base-running", "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, null)]);

  await scene.landing.tick("outside_merge");

  expect(branchChecks(scene)).toEqual([]);
  expect(scene.github.failedJobReruns).toEqual([]);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "SUCCESS")]);
  await scene.landing.tick("outside_merge");
  expect(scene.github.failedJobReruns).toEqual(["101"]);
});

it("どのジョブのログも merge ref の checkout を名指さなければ、base を確かめずに再実行へ進む", async () => {
  const scene = await prRoot("ci-branch-no-base", "escalate");
  const head = failOnBase(scene);
  scene.github.scriptJobLogs({ "9001": "test (ubuntu)\tRun actions/checkout@v7\t2026-12-21T02:17:01.3023041Z HEAD is now at 0ecf3fe Fix" });
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);

  await scene.landing.tick("outside_merge");

  expect(branchChecks(scene)).toEqual([{ kind: "ci_protected_branch_checked", pr_number: 1, head, result: "no_base" }]);
  expect(scene.github.failedJobReruns).toEqual(["101"]);
});

it("base は落ちた・cancel された run のジョブのログから読み、ログの無いジョブは飛ばす", async () => {
  const scene = await prRoot("ci-branch-log-not-found", "escalate");
  const head = lastPushedHead(scene.db, scene.root.id)!;
  scene.github.scriptChecks([
    { name: "lint", verdict: "SUCCESS", runId: "100", jobId: "9000" },
    { name: "test (macos)", verdict: "CANCELLED", runId: "101", jobId: "9001" },
    { name: "test (ubuntu)", verdict: "FAILURE", runId: "101", jobId: "9002" },
  ]);
  // 9001 は step を走らせずに cancel されたジョブ —— 本物の client は `log not found` を空のログとして返す
  scene.github.scriptJobLogs({ "9000": checkoutLine(head, BASE), "9002": checkoutLine(head, BASE) });
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);

  await scene.landing.tick("outside_merge");

  expect(scene.github.jobLogReads).toEqual(["9001", "9002"]);
  expect(branchChecks(scene).map((payload) => payload.kind === "ci_protected_branch_checked" && payload.result)).toEqual(["failure"]);
});

it("盤面を起動し直しても待ちは続き、走らせ直しを決めた後に起動し直した盤面は push を1回だけ撃つ", async () => {
  const scene = await prRoot("ci-branch-board-restart", "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);
  await scene.landing.tick("outside_merge");

  await createLanding(scene.landingDeps).tick("outside_merge");
  expect(scene.github.failedJobReruns).toEqual([]);
  expect(branchChecks(scene)).toHaveLength(1);

  // 走らせ直しを決めたが、取り込む commit がまだ GitHub の保護ブランチに無く push は届かない —— 起動し直した盤面が追いつきを突き直す
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, "SUCCESS"), protectedCommit(BASE, "FAILURE")]);
  await scene.landing.tick("outside_merge");
  expect(waitEnds(scene)).toHaveLength(1);
  expect(pushes(scene)).toEqual([]);
  scene.publish("fixed-main.txt", "fixed\n", "fix main on GitHub");
  await createLanding(scene.landingDeps).tick("outside_merge");
  await createLanding(scene.landingDeps).tick("outside_merge");

  expect(waitEnds(scene)).toHaveLength(1);
  expect(pushes(scene)).toHaveLength(1);
  expect(scene.github.failedJobReruns).toEqual([]);
});

it("保護ブランチを待つ PR の merge question の注釈は、待っている base とその理由を名指す", async () => {
  const scene = await prRoot("ci-branch-annotation", "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);

  await scene.landing.tick("outside_merge");

  expect(landingAnnotation(scene.db, openMergeQuestion(scene))).toEqual({ blocked_by: null, ci_protected_branch_wait: { base: BASE, result: "failure" } });
});

// #4924: merge question の無い PR も、動いていない理由を根の行が運ぶ
it.each(["auto_if_ci_green", "external"] as const)("merge question の無い %s の PR の根は、待っている base とその理由を運ぶ", async (merge) => {
  const scene = await prRoot(`landing-wait-branch-${merge}`, merge);
  expect(landingWait(scene.db, scene.root)).toBeNull();
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);

  await scene.landing.tick(tickFor(merge));

  expect(landingWait(scene.db, scene.root)).toEqual({ ci_protected_branch_wait: { base: BASE, result: "failure" } });
});

it.each([
  ["CI 修理子", undefined, ciRepairs],
  ["CI 修理子の宛先の question", { agentRegistered: () => false }, recipientQuestions],
] as const)("PR の根は、決着していない%sを名指し、その子は何も運ばない", async (_, assigneeDeps, raised) => {
  const scene = await prRoot("landing-wait-repair", "auto_if_ci_green", { assigneeDeps });
  scene.github.scriptCiStatus("failure");

  await scene.landing.tick("auto_merge");

  const [child] = raised(scene);
  expect(landingWait(scene.db, scene.root)).toEqual({ ci_repair: child!.id });
  expect(landingWait(scene.db, child!)).toBeNull();
});

it.each([
  ["PR が決着した", { kind: "pr_close_observed", pr_number: 1 }],
  ["人間が打ち切った", DROPPED_ROOT],
] satisfies Array<[string, EventPayload]>)("%s根は、待ちの記録が残っていても何も運ばない", async (_, payload) => {
  const scene = await prRoot("landing-wait-ended", "external");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);
  await scene.landing.tick("outside_merge");
  expect(landingWait(scene.db, scene.root)).not.toBeNull();

  appendEvent(scene.db, { taskId: scene.root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload, at: scene.clock.now() });

  expect(landingWait(scene.db, scene.root)).toBeNull();
});

it.each([
  ["保護ブランチの commit の読み", "commits", (scene: Scene) => scene.github.scriptCommitChecksFailure(new Error("HTTP 502: Bad Gateway"))],
  ["ジョブのログの読み", "job-log", (scene: Scene) => scene.github.scriptJobLogs({ "9001": new Error("HTTP 502: Bad Gateway") })],
] as const)("%sが失敗した回は何も刻まず、再実行もせず、次の tick が読み直す", async (_, slug, fail) => {
  const scene = await prRoot(`ci-branch-unreadable-${slug}`, "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "SUCCESS")]);
  fail(scene);

  await scene.landing.tick("outside_merge");

  expect(branchChecks(scene)).toEqual([]);
  expect(scene.github.failedJobReruns).toEqual([]);
  scene.github.scriptCommitChecksFailure(null);
  failOnBase(scene);
  await scene.landing.tick("outside_merge");
  expect(scene.github.failedJobReruns).toEqual(["101"]);
});

// ADR 0229 決定1 / ADR 0399 決定5 / ADR 0378 決定8 / ADR 0549 決定3: PR の状態を読んだ後の失敗は、走査の catch が受ける
it.each((["escalate", "external"] as const).flatMap((merge) => [
  ...TYPED_FAILURES.map(([name, failure, logs]) => [merge, name, failure, 0, logs] as const),
  ...STOPS.map((stop) => [merge, ...stop, 0] as const),
]))("%s の PR の走査が、状態を読んだ後に %s で落ちれば、根の食い違いだけを根の question にし、question が既にある止まりは黙って、残りは log に出して次の tick を待つ", async (merge, _, failure, questions, logs) => {
  const scene = await prRoot("ci-branch-typed-failure", merge);
  failOnBase(scene);
  scene.github.scriptCommitChecksFailure(failure);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  await scene.landing.tick("outside_merge");

  expect(promotionFailures(scene.db, scene.root.id)).toHaveLength(questions);
  const line = [expect.stringContaining(merge === "escalate" ? "outside-merge scan of PR #1 " : "conflict scan of external PR #1 "), failure];
  expect(logged.mock.calls).toEqual(Array.from({ length: logs }, () => line));
  expect(branchChecks(scene)).toEqual([]);
});

// ADR 0516 決定3: base の run が cancel されていれば、その run を1回だけ再実行して待つ。回数は PR をまたいで記録から導く
const MAIN_RUN = "201";
const cancelledBase = (verdict: string | null = "CANCELLED") => ({ sha: BASE, checks: [{ name: "test", verdict, runId: MAIN_RUN }] });
const mainReruns = ({ db, root }: Scene) => boardEvents(db, root.id, "ci_protected_branch_rerun");

it.each([
  ["緑なら待ちを終えて失敗したジョブの再実行へ進む", "SUCCESS", [MAIN_RUN, "101"], ["cancelled"], ["base_green"]],
  ["赤なら赤を理由に待ち続ける", "FAILURE", [MAIN_RUN], ["cancelled", "failure"], []],
] as const)("base の run が cancel されていると盤面の名義で1回だけ再実行し、結果が%s", async (_, verdict, reruns, results, ends) => {
  const scene = await prRoot(`ci-main-rerun-${verdict}`, "escalate");
  const head = failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([cancelledBase()]);

  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual([MAIN_RUN]);
  expect(mainReruns(scene)).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "ci_protected_branch_rerun", pr_number: 1, head, base: BASE, run_ids: [MAIN_RUN] } },
  ]);
  scene.github.scriptProtectedBranchCommits([cancelledBase(null)]);
  await scene.landing.tick("outside_merge");
  expect(scene.github.failedJobReruns).toEqual([MAIN_RUN]);

  scene.github.scriptProtectedBranchCommits([cancelledBase(verdict)]);
  await scene.landing.tick("outside_merge");
  await scene.landing.tick("outside_merge");

  expect(branchChecks(scene).map((payload) => payload.kind === "ci_protected_branch_checked" && payload.result)).toEqual(results);
  expect(waitEnds(scene).map((payload) => payload.kind === "ci_protected_branch_wait_ended" && payload.reason)).toEqual(ends);
  expect(scene.github.failedJobReruns).toEqual(reruns);
});

it("再実行した base の run がまた cancel されると、起動し直した盤面ももう再実行も question もせず、後の commit の結果を待つ", async () => {
  const scene = await prRoot("ci-main-rerun-cancelled-again", "escalate");
  const questions = mergeQuestions(scene.db);
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, null), cancelledBase()]);
  await scene.landing.tick("outside_merge");

  await scene.landing.tick("outside_merge");
  const restarted = createLanding(scene.landingDeps);
  await restarted.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual([MAIN_RUN]);
  expect(mainReruns(scene)).toHaveLength(1);
  expect(waitEnds(scene)).toEqual([]);
  expect(mergeQuestions(scene.db)).toEqual(questions);

  scene.publish("fixed-main.txt", "fixed\n", "fix main on GitHub");
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, "SUCCESS"), cancelledBase()]);
  await restarted.tick("outside_merge");

  expect(waitEnds(scene).map((payload) => payload.kind === "ci_protected_branch_wait_ended" && payload.reason)).toEqual(["later_green"]);
  expect(pushes(scene)).toHaveLength(1);
  expect(scene.github.failedJobReruns).toEqual([MAIN_RUN]);
});

it("GitHub が base の run の再実行を受けなければ何も刻まず、後の commit の結果を待ちながら次の tick が撃ち直す", async () => {
  const scene = await prRoot("ci-main-rerun-refused", "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, null), cancelledBase()]);
  scene.github.scriptRerunFailures({ [MAIN_RUN]: new Error("HTTP 403") });
  await scene.landing.tick("outside_merge");
  expect(mainReruns(scene)).toEqual([]);

  scene.publish("fixed-main.txt", "fixed\n", "fix main on GitHub");
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, "SUCCESS"), cancelledBase()]);
  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual([MAIN_RUN, MAIN_RUN]);
  expect(mainReruns(scene)).toEqual([]);
  expect(pushes(scene)).toHaveLength(1);
});

/** 2つの PR の head が、cancel された同じ base の上で落ちる。 */
function failOnTwoPrs(first: Scene, second: Scene) {
  const log = [first, second].map((pr) => checkoutLine(failOnBase(pr), BASE)).join("\n");
  first.github.scriptJobLogs({ "9001": log });
  first.github.scriptProtectedBranchCommits([protectedCommit(LATER, null), cancelledBase()]);
}

const expectWaitingOnCancelledBase = (pr: Scene) => expect(branchChecks(pr)).toEqual([expect.objectContaining({ base: BASE, result: "cancelled" })]);

/** 同じ workspace の2つ目の根が PR #2 を開く。 */
async function secondPrRoot({ db, clock, workspace, landing }: Scene) {
  const task = landingWork(db, clock);
  await completeThroughTaskCheckout(db, clock, workspace, task, "second.txt", "ready\n");
  await landing.converge();
  return getTask(db, task.id)!;
}

it("同じ base を待つ PR が2つあっても、base の run の再実行は1回だけで、どちらの PR も待つ", async () => {
  const scene = await prRoot("ci-main-rerun-two-prs", "escalate");
  const second = { ...scene, root: await secondPrRoot(scene) };
  failOnTwoPrs(scene, second);

  await scene.landing.tick("outside_merge");
  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual([MAIN_RUN]);
  expect([...mainReruns(scene), ...mainReruns(second)]).toHaveLength(1);
  for (const pr of [scene, second]) expectWaitingOnCancelledBase(pr);
});

it("base の run の再実行を待つ間に重なった tick は、同じ run を撃たない", async () => {
  const scene = await prRoot("ci-main-rerun-overlapping", "escalate");
  const second = { ...scene, root: await secondPrRoot(scene) };
  failOnTwoPrs(scene, second);
  let release!: () => void;
  scene.github.scriptRerunGate(new Promise((resolve) => (release = resolve)));

  const first = scene.landing.tick("outside_merge");
  await vi.waitFor(() => expect(scene.github.failedJobReruns).toHaveLength(1));
  scene.github.scriptRerunGate(null);
  await scene.landing.tick("outside_merge");
  release();
  await first;

  expect(scene.github.failedJobReruns).toEqual([MAIN_RUN]);
  expect([...mainReruns(scene), ...mainReruns(second)]).toHaveLength(1);
  for (const pr of [scene, second]) expectWaitingOnCancelledBase(pr);
});

it("base の run の再実行を待つ間に人間が hold と答えた PR は、GitHub が再実行を受けず後の commit が緑でも、待ちを終えず push もしない", async () => {
  const scene = await prRoot("ci-main-rerun-held", "escalate");
  failOnBase(scene);
  scene.publish("fixed-main.txt", "fixed\n", "fix main on GitHub");
  scene.github.scriptProtectedBranchCommits([protectedCommit(LATER, "SUCCESS"), cancelledBase()]);
  scene.github.scriptRerunFailures({ [MAIN_RUN]: new Error("HTTP 403") });
  let release!: () => void;
  scene.github.scriptRerunGate(new Promise((resolve) => (release = resolve)));

  const ticking = scene.landing.tick("outside_merge");
  await vi.waitFor(() => expect(scene.github.failedJobReruns).toEqual([MAIN_RUN]));
  await submitAnswer(
    { db: scene.db, pollNow: () => {}, landing: scene.landing, workspace: scene.workspace, github: scene.github },
    openMergeQuestion(scene), ["hold"], undefined, () => scene.clock.now(), "webui",
  );
  release();
  await ticking;

  expect(waitEnds(scene)).toEqual([]);
  expect(pushes(scene)).toEqual([]);
});

it("base の結果を読む間に重なった tick が同じ結果を刻んだら、読み終えた tick は刻み直さない", async () => {
  const scene = await prRoot("ci-main-rerun-result-overlapping", "escalate");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([cancelledBase()]);
  await scene.landing.tick("outside_merge");
  scene.github.scriptProtectedBranchCommits([cancelledBase("FAILURE")]);
  let release!: () => void;
  scene.github.scriptCommitChecksGate(new Promise((resolve) => (release = resolve)));

  const first = scene.landing.tick("outside_merge");
  await vi.waitFor(() => expect(scene.github.commitChecksReads).toHaveLength(2));
  scene.github.scriptCommitChecksGate(null);
  await scene.landing.tick("outside_merge");
  release();
  await first;

  expect(branchChecks(scene).map((payload) => payload.kind === "ci_protected_branch_checked" && payload.result)).toEqual(["cancelled", "failure"]);
});

// ADR 0516 決定8・9: 根の「CI の赤を追わない」(`leave_ci_red`)と hold は、盤面に CI の赤を追うのをやめさせる
const LEFT_RED = `"ship"'s PR #1 had CI red while its root was marked to leave CI red, so the board raised this question instead of rerunning or repairing it. ${CI_RED_QUESTION}`;
const pursuitStops = ({ db, root }: Scene) => boardEvents(db, root.id, "ci_pursuit_stopped");
const boardStopComments = ({ github }: Scene) => github.issueComments.flatMap(({ body }) => (body.startsWith("The tidepool board stopped") ? [body] : []));
/** 走っている session を止める口の偽物: 止めた task を記録し、記録の手を撃つ。 */
function recordingStop(): { stopped: string[]; stopSession: StopSession } {
  const stopped: string[] = [];
  return { stopped, stopSession: (taskId, recordStop) => (stopped.push(taskId), recordStop(), undefined) };
}
const leaveCiRed = ({ db, clock, root }: Scene, leave_ci_red = true, stopSession?: StopSession) =>
  editThroughHumanDoor({ db, pollNow: () => {}, stopSession }, root.id, { leave_ci_red }, () => clock.now(), "webui");
const hold = (scene: Scene, stopSession?: StopSession) =>
  submitAnswer(
    { db: scene.db, pollNow: () => {}, landing: scene.landing, workspace: scene.workspace, github: scene.github, stopSession },
    openMergeQuestion(scene), ["hold"], undefined, () => scene.clock.now(), "webui",
  );

it.each(["escalate", "auto_if_ci_green", "external"] as const)("%s の、CI の赤を追わない根の PR は、赤を読むと再実行も CI 修理子も立てずにすぐ倒れ、tick を重ねても倒し直さない", async (merge) => {
  const scene = await prRoot(`ci-left-${merge}`, merge);
  expect(leaveCiRed(scene).ok).toBe(true);
  // 追っていないので、止めた事実も無い
  expect(pursuitStops(scene)).toEqual([]);
  const head = failOnBase(scene);

  await scene.landing.tick(tickFor(merge));
  await scene.landing.tick(tickFor(merge));
  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual([]);
  expect(scene.github.commitChecksReads).toEqual([]);
  expect([...ciRepairs(scene), ...recipientQuestions(scene)]).toEqual([]);
  expect(boardEvents(scene.db, scene.root.id, "ci_red_fell")).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "ci_red_fell", pr_number: 1, head, failed_checks: ["test (ubuntu)"], reason: "leave_ci_red" } },
  ]);
  expect(mergeQuestions(scene.db).map(({ purpose }) => purpose)).toEqual({ escalate: [LEFT_RED], auto_if_ci_green: [CI_RED_PURPOSE], external: [] }[merge]);
  expect(boardStopComments(scene)).toEqual(merge !== "external" ? [] : [
    `The tidepool board stopped repairing this PR's red CI on ${head}: this PR's task is marked to leave CI red. Failing checks: test (ubuntu). ` +
      "If the failure is flaky, re-run the failed jobs here.",
  ]);
});

it("CI の赤を追わない根の PR は、cancel だけの CI を再実行も question もせずに待つ", async () => {
  const scene = await prRoot("ci-left-cancelled", "escalate");
  leaveCiRed(scene);
  const questions = mergeQuestions(scene.db);
  scene.github.scriptChecks([{ name: "test", verdict: "CANCELLED", runId: "101" }]);

  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual([]);
  expect(mergeQuestions(scene.db)).toEqual(questions);
});

it("CI の赤を追わない印を外すと、倒れた後の同じ head でも赤を追い直す", async () => {
  const scene = await prRoot("ci-left-resumed", "escalate");
  leaveCiRed(scene);
  scene.github.scriptChecks(RERUNNABLE_RED);
  await scene.landing.tick("outside_merge");

  leaveCiRed(scene, false);
  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual(["101"]);
});

it.each([
  ["hold", (scene: Scene, stop?: StopSession) => hold(scene, stop), "held"],
  ["CI の赤を追わない印", async (scene: Scene, stop?: StopSession) => leaveCiRed(scene, true, stop), "leave_ci_red"],
] as const)("修理の途中の%sは、走っている CI 修理子の session を止めて盤面の名義で cancel し、その commit は PR へ push されず、起動し直しても止まったまま", async (_, stopPursuit, reason) => {
  const scene = await prRoot(`ci-stop-running-${reason}`, "escalate");
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("outside_merge");
  const [repair] = ciRepairs(scene);
  const head = lastPushedHead(scene.db, scene.root.id)!;
  const place = await prepareAtPickup(scene.db, scene.workspace, pickupTask(scene.db, repair!, "worker", scene.clock.now())!);
  commitWork(place.path, "fix.txt", "half done\n");
  expect(getTask(scene.db, repair!.id)!.status).toBe("in_progress");
  const { stopped, stopSession } = recordingStop();

  await stopPursuit(scene, stopSession);

  expect(stopped).toEqual([repair!.id]);
  expect(getTask(scene.db, repair!.id)!.status).toBe("cancelled");
  expect(sessionInTeardown(scene.db)?.taskId).toBe(repair!.id);
  expect(boardEvents(scene.db, repair!.id, "task_cancelled")).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_cancelled", ci_pursuit_stopped: reason } },
  ]);
  expect(pursuitStops(scene)).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "ci_pursuit_stopped", pr_number: 1, head, reason, cancelled_task_id: repair!.id } },
  ]);

  tearDownRepair(scene.db, scene.clock, scene.workspace, getTask(scene.db, repair!.id)!);
  const restarted = createLanding(scene.landingDeps);
  await restarted.converge();
  await restarted.tick("outside_merge");
  await restarted.tick("outside_merge");

  expect(git(scene.workspace.head_repo!, "rev-parse", `task/${scene.root.id}`)).toBe(head);
  expect(ciRepairs(scene)).toHaveLength(1);
  expect(pursuitStops(scene)).toHaveLength(1);
  // hold した PR はもう問わず、印の付いた根の PR は question に倒れる
  expect(mergeQuestions(scene.db).map(({ purpose }) => purpose)).toEqual(reason === "leave_ci_red" ? [LEFT_RED] : []);
});

it.each([
  ["hold", (scene: Scene, stop: StopSession) => hold(scene, stop).then(() => undefined, (error: Error) => error.message)],
  ["CI の赤を追わない印", async (scene: Scene, stop: StopSession) => {
    const result = leaveCiRed(scene, true, stop);
    return !result.ok && "error" in result.failure ? result.failure.error : undefined;
  }],
] as const)("走っている CI 修理子の session を止められなければ、%sは何も書かずに拒まれる", async (_, stopPursuit) => {
  const scene = await prRoot("ci-stop-refused", "escalate");
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("outside_merge");
  const [repair] = ciRepairs(scene);
  pickupTask(scene.db, repair!, "worker", scene.clock.now());

  expect(await stopPursuit(scene, () => "already ending")).toBe(`cannot stop task ${repair!.id}: already ending`);

  expect(getTask(scene.db, repair!.id)!.status).toBe("in_progress");
  expect(getTask(scene.db, scene.root.id)!.leave_ci_red).toBeNull();
  expect(openMergeQuestion(scene).status).toBe("todo");
  expect(pursuitStops(scene)).toEqual([]);
});

/** 盤面が赤を追っている途中の3つの待ち。 */
const WAITS = {
  "再実行の結果": (scene: Scene) => scene.github.scriptChecks(RERUNNABLE_RED),
  "保護ブランチの緑": (scene: Scene) => {
    failOnBase(scene);
    scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);
  },
  "保護ブランチの再実行": (scene: Scene) => {
    failOnBase(scene);
    scene.github.scriptProtectedBranchCommits([cancelledBase()]);
  },
} as const;

it.each((Object.keys(WAITS) as Array<keyof typeof WAITS>).flatMap((wait) => [[wait, "held"], [wait, "leave_ci_red"]] as const))("%sを待つ間に止める(%s)と、盤面の名義で刻み、起動し直した盤面も再実行・走らせ直し・修理をしない", async (wait, reason) => {
  const scene = await prRoot("ci-stop-wait", "escalate");
  WAITS[wait](scene);
  await scene.landing.tick("outside_merge");
  const head = lastPushedHead(scene.db, scene.root.id)!;
  const reruns = [...scene.github.failedJobReruns];

  if (reason === "held") await hold(scene);
  else leaveCiRed(scene);

  expect(pursuitStops(scene)).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "ci_pursuit_stopped", pr_number: 1, head, reason } },
  ]);
  if (reason === "leave_ci_red") expect(landingAnnotation(scene.db, openMergeQuestion(scene))).toEqual({ blocked_by: null });
  expect(landingWait(scene.db, scene.root)).toBeNull();

  fixProtectedBranch(scene);
  const restarted = createLanding(scene.landingDeps);
  await restarted.tick("outside_merge");
  await restarted.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual(reruns);
  expect(pushes(scene)).toEqual([]);
  expect(ciRepairs(scene)).toEqual([]);
  // 保護ブランチを取り込んでいないので、path の注記が後ろに付く
  expect(mergeQuestions(scene.db).map(({ purpose }) => purpose)).toEqual(reason === "leave_ci_red" ? [expect.stringContaining(LEFT_RED)] : []);
});

/** 走らせ直しを決めた後、その push までに止める手が届く所。`pickupIdle` は tick の終わりの収束の回の始め、残りは根の着地が待つ GitHub の読みと push の準備。 */
const RESTART_AWAITS = ["pickupIdle", "getPullRequestState", "findPullRequestByHead", "preparePush"] as const;

/** `scene` の盤面を、収束が `at` を待つ間に1回だけ `stop` を撃つように組み直す。 */
function stoppingAt(scene: Scene, at: (typeof RESTART_AWAITS)[number], stop: () => unknown) {
  let converging = false;
  let fired = false;
  const once = async () => {
    if (fired) return;
    fired = true;
    await stop();
  };
  if (at !== "pickupIdle") {
    const real = scene.github[at].bind(scene.github) as (input: unknown) => Promise<unknown>;
    vi.spyOn(scene.github, at).mockImplementation((async (input: unknown) => {
      const result = await real(input);
      if (converging) await once();
      return result;
    }) as never);
  }
  return createLanding({
    ...scene.landingDeps,
    pickupIdle: async () => {
      converging = true;
      if (at === "pickupIdle") await once();
    },
  });
}

// ADR 0516 決定9: 走らせ直しの push は、頼んだ後でも撃つ直前まで止められる
it.each(RESTART_AWAITS.flatMap((at) => [[at, "held"], [at, "leave_ci_red"]] as const))("走らせ直しを決めた後、収束が %s を待つ間に止める(%s)と、保護ブランチを取り込まず push もせず、後の収束も撃たない", async (at, reason) => {
  const scene = await prRoot("ci-stop-restart", "escalate");
  const head = failOnBase(scene);
  fixProtectedBranch(scene);
  const landing = stoppingAt(scene, at, () => (reason === "held" ? hold(scene) : leaveCiRed(scene)));

  await landing.tick("outside_merge");
  await landing.converge();

  expect(waitEnds(scene).map((payload) => payload.kind === "ci_protected_branch_wait_ended" && payload.reason)).toEqual(["later_green"]);
  expect(pursuitStops(scene).map(({ payload }) => payload.kind === "ci_pursuit_stopped" && [payload.head, payload.reason])).toEqual([[head, reason]]);
  expect(git(scene.workspace.path, "rev-parse", `task/${scene.root.id}`)).toBe(head);
  expect(git(scene.workspace.head_repo!, "rev-parse", `task/${scene.root.id}`)).toBe(head);
  expect(pushes(scene)).toEqual([]);
  expect(promotionFailures(scene.db, scene.root.id)).toEqual([]);
});

// ADR 0482 決定9: conflict の追いつきは CI の走らせ直しではない
it("保護ブランチと conflict した PR の追いつきは、収束の途中で CI の赤を追うのを止めても push する", async () => {
  const scene = await prRoot("ci-stop-conflict-catch-up", "escalate");
  const head = failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([protectedCommit(BASE, "FAILURE")]);
  await scene.landing.tick("outside_merge");
  fixProtectedBranch(scene);
  scene.github.scriptMergeable(1, "CONFLICTING");

  await stoppingAt(scene, "findPullRequestByHead", () => leaveCiRed(scene)).tick("outside_merge");

  expect(pursuitStops(scene)).toHaveLength(1);
  expect(pushes(scene)).toHaveLength(1);
  expect(git(scene.workspace.head_repo!, "rev-parse", `task/${scene.root.id}^1`)).toBe(head);
});

it.each([["merged", []], ["closed", ["pr_closed"]]] as const)("PR の決着(%s)を刻んだ後の根に CI の赤を追わない印を付けても、止めた事実は決着が刻んだもの(%j)から増えない", async (state, stops) => {
  const scene = await prRoot(`ci-stop-settled-${state}`, "escalate");
  scene.github.scriptChecks(RERUNNABLE_RED);
  await scene.landing.tick("outside_merge");
  expect(rerunEvents(scene)).toHaveLength(1);
  if (state === "merged") scene.github.scriptMergedOutside(1);
  else scene.github.scriptClosedOutside(1);
  await scene.landing.tick("outside_merge");
  expect(rootPrOutcome(scene.db, scene.root.id)?.prNumber).toBe(1);

  expect(leaveCiRed(scene)).toMatchObject({ ok: true, value: { leave_ci_red: 1 } });

  expect(pursuitStops(scene).map(({ payload }) => payload.kind === "ci_pursuit_stopped" && payload.reason)).toEqual(stops);
});

// ADR 0555 決定9: PR が盤面の外で閉じられたと観測したら、盤面はその PR の CI の赤を追うのをやめる
const closedPrStop = (head: string, cancelled?: string) => [
  { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "ci_pursuit_stopped", pr_number: 1, head, reason: "pr_closed", ...(cancelled && { cancelled_task_id: cancelled }) } },
];
/** 閉じたことを最初に読む道。 */
const CLOSE_READERS: Record<string, [MergeDial, (scene: Scene) => Promise<unknown>]> = {
  "無人 merge の tick": ["auto_if_ci_green", (scene) => scene.landing.tick("auto_merge")],
  "10分ごとの走査": ["escalate", (scene) => scene.landing.tick("outside_merge")],
  "external の PR の走査": ["external", (scene) => scene.landing.tick("outside_merge")],
  // 収束が PR を読むのは、根に push していない内容がある時
  "収束": ["escalate", async (scene) => {
    const child = attachUnsettledChild(scene.db, scene.clock, scene.root.id);
    await completeThroughTaskCheckout(scene.db, scene.clock, scene.workspace, child, "late.txt", "late\n");
    await scene.landing.converge();
  }],
  "回答の直前の検証": ["escalate", (scene) => hold(scene)],
};

// どの道も決着の記録で合流し、どの待ちも同じ記録が捨てるので、道と待ちは掛け合わせない
it.each([
  ...Object.keys(CLOSE_READERS).map((reader) => [reader, "再実行の結果"] as const),
  ["10分ごとの走査", "保護ブランチの緑"],
  ["10分ごとの走査", "保護ブランチの再実行"],
] as const)("%sが PR の閉じたことを最初に読むと、%sの待ちを捨てたことを根に1回だけ刻む", async (reader, wait) => {
  const [merge, read] = CLOSE_READERS[reader]!;
  const scene = await prRoot("ci-closed-wait", merge);
  WAITS[wait](scene);
  await scene.landing.tick(tickFor(merge));
  const head = lastPushedHead(scene.db, scene.root.id)!;
  scene.github.scriptClosedOutside(1);

  await read(scene);

  expect(rootPrOutcome(scene.db, scene.root.id)?.state).toBe("CLOSED");
  expect(pursuitStops(scene)).toEqual(closedPrStop(head));
  await scene.landing.tick("outside_merge");
  expect(pursuitStops(scene)).toHaveLength(1);
});

it.each([
  ["escalate", "10分ごとの走査", (scene: Scene) => scene.landing.tick("outside_merge")],
  ["auto_if_ci_green", "10分ごとの走査", (scene: Scene) => scene.landing.tick("outside_merge")],
  ["external", "10分ごとの走査", (scene: Scene) => scene.landing.tick("outside_merge")],
  ["escalate", "回答の直前の検証", (scene: Scene) => hold(scene)],
] as const)("%s の PR が閉じたと%sが読むと、未着手の CI 修理子だけを盤面の名義で cancel し、ほかの子は残す", async (merge, _, read) => {
  const scene = await prRoot("ci-closed-todo", merge);
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick(tickFor(merge));
  const [repair] = ciRepairs(scene);
  const other = attachUnsettledChild(scene.db, scene.clock, scene.root.id);
  const head = lastPushedHead(scene.db, scene.root.id)!;
  scene.github.scriptClosedOutside(1);

  await read(scene);

  expect(getTask(scene.db, repair!.id)!.status).toBe("cancelled");
  expect(boardEvents(scene.db, repair!.id, "task_cancelled")).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_cancelled", ci_pursuit_stopped: "pr_closed" } },
  ]);
  expect(pursuitStops(scene)).toEqual(closedPrStop(head, repair!.id));
  expect(getTask(scene.db, other.id)!.status).toBe("todo");
});

/** CI 修理子が走っている PR。 */
async function runningRepair(name: string) {
  const scene = await prRoot(name, "escalate");
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("outside_merge");
  const [repair] = ciRepairs(scene);
  pickupTask(scene.db, repair!, "worker", scene.clock.now());
  return { ...scene, repair: repair!, head: lastPushedHead(scene.db, scene.root.id)! };
}

it("PR が閉じたと読むと、走っている CI 修理子の session を止めて cancel する", async () => {
  const scene = await runningRepair("ci-closed-running");
  const { stopped, stopSession } = recordingStop();
  scene.github.scriptClosedOutside(1);

  await createLanding({ ...scene.landingDeps, stopSession }).tick("outside_merge");

  expect(stopped).toEqual([scene.repair.id]);
  expect(getTask(scene.db, scene.repair.id)!.status).toBe("cancelled");
  expect(sessionInTeardown(scene.db)?.taskId).toBe(scene.repair.id);
  expect(pursuitStops(scene)).toEqual(closedPrStop(scene.head, scene.repair.id));
});

it("閉じたことだけが刻まれて CI 修理子が残っていれば、GitHub を読めなくても次の走査が片づける", async () => {
  const scene = await runningRepair("ci-closed-left");
  scene.github.scriptClosedOutside(1);
  // session を止められない回は、閉じたことだけが残る
  await createLanding({ ...scene.landingDeps, stopSession: () => "already ending" }).tick("outside_merge");
  expect(rootPrOutcome(scene.db, scene.root.id)?.state).toBe("CLOSED");
  expect(getTask(scene.db, scene.repair.id)!.status).toBe("in_progress");
  expect(pursuitStops(scene)).toEqual([]);
  vi.spyOn(scene.github, "getPullRequestState").mockRejectedValue(new Error("GitHub is down"));
  const { stopSession } = recordingStop();

  await createLanding({ ...scene.landingDeps, stopSession }).tick("outside_merge");

  expect(getTask(scene.db, scene.repair.id)!.status).toBe("cancelled");
  expect(pursuitStops(scene)).toEqual(closedPrStop(scene.head, scene.repair.id));
});

it("閉じた PR の CI 修理子が残ったまま人間が新しい PR で続けても、次の走査がその session を止めて cancel し、ほかの子は残す", async () => {
  const scene = await runningRepair("ci-closed-continued");
  const { db, clock, github, workspace, root } = scene;
  const other = attachUnsettledChild(db, clock, root.id);
  github.scriptClosedOutside(1);
  // session を止められない回は、閉じたことだけが残る
  const stuck = createLanding({ ...scene.landingDeps, stopSession: () => "already ending" });
  await stuck.tick("outside_merge");
  await stuck.converge();
  const [question] = promotionFailures(db, root.id);
  await answerPromotion(db, clock, stuck, workspace, question!, "continue in a new PR");
  expect(getTask(db, scene.repair.id)!.status).toBe("in_progress");
  const { stopped, stopSession } = recordingStop();

  await createLanding({ ...scene.landingDeps, stopSession }).tick("outside_merge");

  expect(stopped).toEqual([scene.repair.id]);
  expect(getTask(db, scene.repair.id)!.status).toBe("cancelled");
  expect(pursuitStops(scene)).toEqual(closedPrStop(scene.head, scene.repair.id));
  expect(getTask(db, other.id)!.status).toBe("todo");
});

it("PR が merge されたと読んでも、CI 修理子は止めない", async () => {
  const scene = await runningRepair("ci-merged-running");
  const { stopped, stopSession } = recordingStop();
  scene.github.scriptMergedOutside(1);

  await createLanding({ ...scene.landingDeps, stopSession }).tick("outside_merge");

  expect(rootPrOutcome(scene.db, scene.root.id)?.state).toBe("MERGED");
  expect(stopped).toEqual([]);
  expect(getTask(scene.db, scene.repair.id)!.status).toBe("in_progress");
  expect(pursuitStops(scene)).toEqual([]);
});

it("external の PR のログを読む間に閉じたことが刻まれたら、読み終えても CI 修理子を立てない", async () => {
  const scene = await prRoot("ci-closed-mid-read", "external");
  scene.github.scriptChecks(FAILED_JOBS);
  scene.github.scriptFailedJobLogs(LOGS);
  await scene.landing.tick("outside_merge");
  let release!: () => void;
  scene.github.scriptFailedJobLogGate(new Promise((resolve) => (release = resolve)));

  const ticking = scene.landing.tick("outside_merge");
  await vi.waitFor(() => expect(scene.github.failedJobLogReads).toHaveLength(2));
  scene.github.scriptClosedOutside(1);
  await scene.landing.tick("outside_merge");
  release();
  await ticking;

  expect(rootPrOutcome(scene.db, scene.root.id)?.state).toBe("CLOSED");
  expect(ciRepairs(scene)).toEqual([]);
});

// 収束は決着を刻んでも merge question を閉じないので、question が開いているだけでは追い続けてよいとは言えない
it("merge question の PR のログを読む間に収束が閉じたことを刻んだら、読み終えても CI 修理子を立てない", async () => {
  const scene = await prRoot("ci-closed-by-convergence-mid-read", "escalate");
  scene.github.scriptChecks(FAILED_JOBS);
  scene.github.scriptFailedJobLogs(LOGS);
  await scene.landing.tick("outside_merge");
  let release!: () => void;
  scene.github.scriptFailedJobLogGate(new Promise((resolve) => (release = resolve)));
  // 重なった走査が conflict を読んで収束に追いつきを頼み、その収束が PR を読む前に閉じられる
  const overlapping = stoppingAt(scene, "pickupIdle", () => scene.github.scriptClosedOutside(1));

  const ticking = scene.landing.tick("outside_merge");
  await vi.waitFor(() => expect(scene.github.failedJobLogReads).toHaveLength(2));
  scene.github.scriptMergeable(1, "CONFLICTING");
  await overlapping.tick("outside_merge");
  expect(rootPrOutcome(scene.db, scene.root.id)?.state).toBe("CLOSED");
  expect(openMergeQuestion(scene).status).toBe("todo");
  release();
  await ticking;

  expect(ciRepairs(scene)).toEqual([]);
});

it("保護ブランチの run の attempt を読む間に閉じたことが刻まれたら、その run を再実行しない", async () => {
  const scene = await prRoot("ci-closed-mid-attempt-read", "external");
  failOnBase(scene);
  scene.github.scriptProtectedBranchCommits([cancelledBase()]);
  vi.spyOn(scene.github, "readRunAttempt").mockImplementationOnce(async () => {
    scene.github.scriptClosedOutside(1);
    await scene.landing.tick("outside_merge");
    return 1;
  });

  await scene.landing.tick("outside_merge");

  expect(rootPrOutcome(scene.db, scene.root.id)?.state).toBe("CLOSED");
  expect(scene.github.failedJobReruns).toEqual([]);
  expect(mainReruns(scene)).toEqual([]);
});

it("代わりの担当を問う CI 修理子の question も、CI の赤を追わない印で cancel される", async () => {
  const scene = await prRoot("ci-stop-recipient", "escalate", { assigneeDeps: { agentRegistered: () => false } });
  scene.github.scriptCiStatus("failure");
  await scene.landing.tick("outside_merge");
  const [question] = recipientQuestions(scene);

  leaveCiRed(scene);

  expect(getTask(scene.db, question!.id)!.status).toBe("cancelled");
  expect(pursuitStops(scene).map(({ payload }) => payload.kind === "ci_pursuit_stopped" && payload.cancelled_task_id)).toEqual([question!.id]);
});

it("ログを読む間に CI の赤を追わない印が付いた根には、読み終えても CI 修理子を立てない", async () => {
  const scene = await prRoot("ci-left-mid-read", "auto_if_ci_green");
  scene.github.scriptChecks(FAILED_JOBS);
  scene.github.scriptFailedJobLogs(LOGS);
  await scene.landing.tick("auto_merge");
  let release!: () => void;
  scene.github.scriptFailedJobLogGate(new Promise((resolve) => (release = resolve)));

  const ticking = scene.landing.tick("auto_merge");
  await vi.waitFor(() => expect(scene.github.failedJobLogReads).toHaveLength(2));
  leaveCiRed(scene);
  release();
  await ticking;

  expect(ciRepairs(scene)).toEqual([]);
});

it("PR の状態を読む間に人間が hold と答えた PR は、赤と読んでも再実行しない", async () => {
  const scene = await prRoot("ci-held-mid-state-read", "escalate");
  scene.github.scriptChecks(RERUNNABLE_RED);
  const read = scene.github.getPullRequestState.bind(scene.github);
  vi.spyOn(scene.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    const state = await read(ref);
    await hold(scene);
    return state;
  });

  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual([]);
  expect(boardEvents(scene.db, scene.root.id, "ci_red_read")).toEqual([]);
});

it("ダイヤルが external の保護 workspace の PR も、hold と答えた後は赤を追わない", async () => {
  const scene = await prRoot("ci-held-protected-external", "external", { isProtected: true });
  scene.github.scriptChecks(RERUNNABLE_RED);
  await hold(scene);

  await scene.landing.tick("outside_merge");

  expect(scene.github.failedJobReruns).toEqual([]);
  expect(boardStopComments(scene)).toEqual([]);
});

it("PR が開いた後の根の編集は CI の赤を追わない印だけを通し、他の欄を混ぜると拒む", async () => {
  const scene = await prRoot("ci-left-after-pr", "escalate");
  const mixed = editThroughHumanDoor({ db: scene.db, pollNow: () => {} }, scene.root.id, { leave_ci_red: true, title: "other" }, () => scene.clock.now(), "webui");
  expect(mixed).toMatchObject({ ok: false, failure: { error: "a settled task cannot be edited" } });
  expect(getTask(scene.db, scene.root.id)!.leave_ci_red).toBeNull();

  expect(leaveCiRed(scene)).toMatchObject({ ok: true, value: { leave_ci_red: 1 } });
});
