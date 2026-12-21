import { expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { AssigneeDeps } from "../src/assignee.js";
import { submitAnswer } from "../src/human-verbs.js";
import { createLanding, landingAnnotation } from "../src/landing.js";
import type { MergeDial } from "../src/registry.js";
import { getTask, listBoard, listChildren, registerTask, type Task } from "../src/tasks.js";
import { recordTaskCheckoutTip } from "../src/workspace.js";
import { FakeGitHubClient } from "./fakes.js";
import {
  checkoutTaskBranch,
  commitWork,
  completeAtGate,
  completeOnTaskBranch,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  makeLandingWorkspace,
  prepareAtPickup,
  settleReviews,
} from "./harness.js";
import {
  answerMergeQuestion,
  boardEvents,
  CI_RED_PURPOSE,
  CI_RED_QUESTION,
  finish,
  mergeQuestions,
  openBoard,
  profile,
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
  const { workspace } = await makeLandingWorkspace(name);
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
  return { workspace, db, clock, github, landing, landingDeps, wakes: () => wakes, root: getTask(db, registered.id)! };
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
  completeAtGate(db, repair, recordTaskCheckoutTip(db, place, repair.id, clock.now()), clock.now());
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
