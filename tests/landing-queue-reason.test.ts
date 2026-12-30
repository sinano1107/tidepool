import { expect, it, vi } from "vitest";
import { quarantineFailedTeardown } from "../src/failed-teardown.js";
import { GhVersionError } from "../src/gh-cli-version.js";
import { GitToolError } from "../src/git.js";
import { createLanding, landingWait, lastPushedHead, registerPrPromotionFailureQuestion } from "../src/landing.js";
import { openQuarantineQuestion } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { cancelTaskDirectly, getTask, listChildren } from "../src/tasks.js";
import { markTeardown } from "../src/teardown.js";
import type { QueueReason } from "../src/wire-contract.js";
import { DeclaredRepoMismatchError, quarantineWorkspace, UnknownWorkspaceError, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, settleReviews, whenPrepared } from "./harness.js";
import {
  answerPromotion,
  attachUnsettledChild,
  breakPackedRefs,
  completeThroughTaskCheckout,
  finish,
  landingWork,
  mergeQuestions,
  openPushedPr,
  profile,
  promotionFailures,
  raiseUnbundledObjection,
  resolversOf,
  unresolvable,
} from "./landing-fixture.js";

// ADR 0549 決定1・2: 無人 merge のキューに残る PR が、最後の tick がなぜ残したかを根の行で言う。merge・question・log は各経路のテストが持つ。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type Queued = Awaited<ReturnType<typeof queuedPr>>;

/** 無人 merge のキューで PR #1 が待つ、完了した根。CI は緑。 */
async function queuedPr(name: string) {
  const pr = await openPushedPr(name, "auto_if_ci_green");
  git(pr.workspace.path, "checkout", "main");
  finish(pr.db, pr.clock, pr.work);
  return pr;
}

/** 根の行が運ぶ、PR が動いていない理由。 */
const shown = ({ db, work, workspace, landing }: Pick<Queued, "db" | "work" | "workspace" | "landing">, root = work) =>
  landingWait(db, getTask(db, root.id)!, () => workspace, landing);
const waiting = (wait: Extract<QueueReason, { waiting: unknown }>["waiting"]) => ({ queue_reason: { waiting: wait } });
const failing = (failure: Extract<QueueReason, { failing: unknown }>["failing"]) => ({ queue_reason: { failing: failure } });

const moveProtectedBranch = ({ publish }: Queued) => publish("direct.txt", "advanced\n", "commit on main");
const abandonPromotion = async ({ db, clock, landing, workspace, work }: Queued) => {
  registerPrPromotionFailureQuestion(db, work, "push failed", clock.now());
  await answerPromotion(db, clock, landing, workspace, promotionFailures(db, work.id)[0]!, "abandon promotion");
};
const RED = [{ name: "test", verdict: "FAILURE", runId: "101", jobId: "9001" }];
const BASE = "b".repeat(40);
/** PR の赤を読んだ run が試した保護ブランチの commit と、その CI。 */
const failOnBase = ({ db, github, work }: Queued, verdict: string | null) => {
  github.scriptChecks(RED);
  github.scriptJobLogs({ "9001": `HEAD is now at 0ecf3fe Merge ${lastPushedHead(db, work.id)} into ${BASE}` });
  github.scriptProtectedBranchCommits([{ sha: BASE, checks: [{ name: "test", verdict }] }]);
};

it.each<[string, (pr: Queued) => unknown, ReturnType<typeof waiting>]>([
  ["CI の実行中", ({ github }) => github.scriptCiStatus("pending"), waiting("ci")],
  ["check が未報告の猶予の間", ({ github }) => github.scriptCiStatus("unreported"), waiting("ci")],
  ["赤でも実行中の check が残る間", ({ github }) => github.scriptChecks([...RED, { name: "lint", verdict: null }]), waiting("ci")],
  ["付帯子の決着", ({ db, clock, work }) => attachUnsettledChild(db, clock, work.id), waiting("landing_gate")],
  ["異議の決着", ({ db, clock, work }) => raiseUnbundledObjection(db, clock, work.id), waiting("landing_gate")],
  ["盤面が頼んだジョブの再実行", ({ github }) => github.scriptChecks(RED), waiting("ci_rerun")],
  ["実行中の保護ブランチの CI", (pr) => failOnBase(pr, null), waiting("protected_branch_ci")],
  ["保護ブランチを取り込む push", moveProtectedBranch, waiting("catch_up")],
  ["conflict の追いつき", (pr) => {
    moveProtectedBranch(pr);
    pr.github.scriptMergeable(1, "CONFLICTING");
  }, waiting("conflict")],
  ["追いつきを止めている昇格失敗の question", (pr) => {
    moveProtectedBranch(pr);
    registerPrPromotionFailureQuestion(pr.db, pr.work, "push failed", pr.clock.now());
  }, waiting("question")],
  ["追いつきを止めている workspace の Quarantine", async (pr) => {
    // ref の基準がもうある —— 無ければ、追いつきの前に ref の比較がこの Quarantine で止まる
    await pr.landing.converge();
    moveProtectedBranch(pr);
    quarantineWorkspace(pr.db, pr.workspace.name, new Error("broken"), pr.clock.now());
  }, waiting("question")],
  ["昇格の断念のために push しない追いつき", async (pr) => {
    await abandonPromotion(pr);
    moveProtectedBranch(pr);
  }, waiting("promotion_abandoned")],
])("%sを待つ PR は、最初の tick の後にそう言う", async (_, arrange, reason) => {
  const pr = await queuedPr("reason-wait");
  await arrange(pr);
  expect(shown(pr)).toBeNull();

  await pr.landing.tick("auto_merge");

  expect(shown(pr)).toEqual(reason);
});

// 収束は、後始末が未了の木に push しない
it.each([
  ["追いつき", "MERGEABLE", "catch_up"],
  ["conflict の追いつき", "CONFLICTING", "conflict"],
] as const)("%sを子孫の後始末が止めていれば、後始末の失敗の question が開いた後だけ、その答えを待つと言う", async (_, mergeable, wait) => {
  const pr = await queuedPr("reason-teardown");
  moveProtectedBranch(pr);
  pr.github.scriptMergeable(1, mergeable);
  const child = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  cancelTaskDirectly(pr.db, child, null, pr.clock.now(), {}, "webui");
  markTeardown(pr.db, child.id, pr.clock.now());

  await pr.landing.tick("auto_merge");
  expect(shown(pr)).toEqual(waiting(wait));

  quarantineFailedTeardown(pr.db, child.id, new Error("the merge back threw"), pr.clock.now());
  await pr.landing.tick("auto_merge");
  expect(shown(pr)).toEqual(waiting("question"));
});

it("保護ブランチとの conflict を解き手が受けた後も、PR は conflict を待つと言う", async () => {
  const pr = await queuedPr("reason-resolver");
  pr.publish("feature.txt", "protected version\n", "move main on GitHub");
  pr.github.scriptMergeable(1, "CONFLICTING");
  await pr.landing.tick("auto_merge");
  expect(resolversOf(pr.db, pr.work.id)).toHaveLength(1);

  await pr.landing.tick("auto_merge");

  expect(shown(pr)).toEqual(waiting("conflict"));
});

it("緑の PR は、組が古くても新しくても、別の PR の走らせ直しの順番を待つと言う", async () => {
  const pr = await queuedPr("reason-turn");
  const root = async (file: string) => {
    const done = await completeThroughTaskCheckout(pr.db, pr.clock, pr.workspace, landingWork(pr.db, pr.clock), file, "ready\n");
    settleReviews(pr.db, pr.clock.now());
    await pr.landing.converge();
    return done;
  };
  const stale = await root("two.txt");
  moveProtectedBranch(pr);

  await pr.landing.tick("auto_merge");
  expect(shown(pr)).toEqual(waiting("catch_up"));
  expect(shown(pr, stale)).toEqual(waiting("retest_turn"));

  const fresh = await root("three.txt");
  const read = pr.github.readPullRequest.bind(pr.github);
  vi.spyOn(pr.github, "readPullRequest").mockImplementation(async (ref) => {
    pr.github.scriptCiStatus(ref.number === 1 ? "pending" : "success");
    return read(ref);
  });
  await pr.landing.tick("auto_merge");

  expect(shown(pr)).toEqual(waiting("ci"));
  expect([stale, fresh].map((waits) => shown(pr, waits))).toEqual([waiting("retest_turn"), waiting("retest_turn")]);
});

const REGISTRY_STOP = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });
const failRead = (failure: Error) => ({ github }: Queued) => vi.spyOn(github, "readPullRequest").mockRejectedValueOnce(failure);

it.each<[string, (pr: Queued) => unknown, ReturnType<typeof waiting> | ReturnType<typeof failing>]>([
  // ADR 0549 決定3: question を立てる失敗は、その答えを待つ
  ["registry の停止は question の答えを待つ", failRead(REGISTRY_STOP), waiting("question")],
  ["gh の版の不一致は question の答えを待つ", failRead(new GhVersionError("gh version mismatch")), waiting("question")],
  ["覚えた repo との違いは question の答えを待つ", failRead(new WorkspaceRepoMismatchError("remembered another repo")), waiting("question")],
  ["repo の食い違いは question の答えを待つ", failRead(new DeclaredRepoMismatchError("recorded another repo")), waiting("question")],
  ["ref の比較が止めた workspace は question の答えを待つ", ({ workspace }) => breakPackedRefs(workspace), waiting("question")],
  ["食い違いの question を立てられなければ失敗", (pr) => {
    failRead(new DeclaredRepoMismatchError("recorded another repo"))(pr);
    pr.db.exec("CREATE TEMP TRIGGER fail_question BEFORE INSERT ON tasks WHEN NEW.type = 'question' BEGIN SELECT RAISE(ABORT, 'question insert failed'); END");
  }, failing("step_failed")],
  ["PR の状態を読めなければ失敗", ({ github }) => github.scriptUnreadable(1), failing("pr_unreadable")],
  ["盤面のバグは失敗", failRead(new TypeError("a board bug")), failing("step_failed")],
  ["宣言と実態のずれは失敗", failRead(new UnknownWorkspaceError("reef")), failing("step_failed")],
  ["GitHub が再実行を受けなければ失敗", ({ github }) => {
    github.scriptChecks(RED);
    github.scriptRerunFailures({ "101": new Error("HTTP 502: Bad Gateway") });
  }, failing("step_failed")],
  ["保護ブランチの先端を読めなければ失敗", ({ github }) => github.scriptCommitChecksFailure(new Error("HTTP 502: Bad Gateway")), failing("step_failed")],
  ["merge の直前の手が落ちれば失敗", ({ github }) => github.scriptMergeFailure(1, new UnknownWorkspaceError("reef")), failing("step_failed")],
])("%s", async (_, arrange, reason) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const pr = await queuedPr("reason-failure");
  await arrange(pr);

  await pr.landing.tick("auto_merge");

  expect(shown(pr)).toMatchObject(reason);
  expect(pr.github.merged).toEqual([]);
});

it("agent の定義が解決しない根の PR は、その question の答えを待つと言う", async () => {
  const { db, clock, workspace, github, work } = await queuedPr("reason-agent");
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: unresolvable });

  await landing.tick("auto_merge");

  expect(openQuarantineQuestion(db, "agent", "tako")).toBeDefined();
  expect(shown({ db, work, workspace, landing })).toEqual(waiting("question"));
});

// ADR 0242 決定3: 比べられない head は merge しない。ADR 0549: tick の理由としては積み残しと言わない
it.each([
  ["緑", [{ name: "test", verdict: "SUCCESS" }]],
  ["赤", RED],
])("CI が%sの、盤面が最後に push した head の内容を比べられなければ、積み残しでなく失敗と言う", async (_, checks) => {
  const pr = await queuedPr("reason-uncompared");
  pr.github.scriptChecks(checks);
  // 落ちるのは tick の比較の1回だけ —— 表示の積み残しの欄は、後で自分で比べる
  whenPrepared(pr.db, "(id = @root OR (type = 'work' AND status = 'done'))", () => { throw new GitToolError("git failed"); });

  await pr.landing.tick("auto_merge");

  expect(shown(pr)).toEqual(failing("head_uncomparable"));
  expect(pr.github.merged).toEqual([]);
  expect(mergeQuestions(pr.db)).toEqual([]);
});

it.each<[string, (pr: Queued) => unknown, (pr: Queued) => object]>([
  ["CI 修理子", ({ github }) => github.scriptCiStatus("failure"), ({ db, work }) => ({ ci_repair: listChildren(db, work.id).find(({ type }) => type === "work")!.id })],
  ["赤い保護ブランチの待ち", (pr) => failOnBase(pr, "FAILURE"), () => ({ ci_protected_branch_wait: { base: BASE, result: "failure" } })],
  ["積み残し", ({ workspace, work }) => {
    git(workspace.path, "checkout", `task/${work.id}`);
    commitWork(workspace.path, "repair.txt", "fixed\n");
    git(workspace.path, "checkout", "main");
  }, () => ({ content_left_behind: true })],
])("記録と手元の git から導く%sは、tick の理由と二重に出ない", async (_, arrange, derived) => {
  const pr = await queuedPr("reason-derived");
  await arrange(pr);

  await pr.landing.tick("auto_merge");
  expect(shown(pr)).toEqual(derived(pr));

  await pr.landing.tick("auto_merge");
  expect(shown(pr)).toEqual(derived(pr));
});

it("CI 修理子のほかにも付帯子があれば、着地の門の待ちも並ぶ", async () => {
  const pr = await queuedPr("reason-repair-and-child");
  pr.github.scriptCiStatus("failure");
  await pr.landing.tick("auto_merge");
  attachUnsettledChild(pr.db, pr.clock, pr.work.id);

  await pr.landing.tick("auto_merge");

  expect(shown(pr)).toEqual({ ci_repair: expect.any(String), ...waiting("landing_gate") });
});

it("理由は次の tick の理由に置き換わり、処理中の印を取れずに飛ばした回は前の理由を残し、起動し直した盤面は最初の tick まで何も言わない", async () => {
  const pr = await queuedPr("reason-kept");
  pr.github.scriptUnreadable(1);
  await pr.landing.tick("auto_merge");
  const release = pr.landing.takeInFlightMark(pr.work.id)!;
  attachUnsettledChild(pr.db, pr.clock, pr.work.id);

  await pr.landing.tick("auto_merge");
  expect(shown(pr)).toEqual(failing("pr_unreadable"));

  release();
  await pr.landing.tick("auto_merge");
  expect(shown(pr)).toEqual(waiting("landing_gate"));
  expect(shown({ ...pr, landing: createLanding({ defaultAgentName: "tako", db: pr.db, clock: pr.clock, workspace: pr.workspace, github: pr.github, resolveAuthority: () => profile("auto_if_ci_green") }) })).toBeNull();
});

it("同じ tick の後ろに回した PR は、もう一度処理するまで前の理由を残す", async () => {
  const pr = await queuedPr("reason-later");
  pr.github.scriptCiStatus("pending");
  await pr.landing.tick("auto_merge");
  pr.github.scriptCiStatus("success");
  moveProtectedBranch(pr);
  const read = pr.github.readPullRequest.bind(pr.github);
  const atRead: unknown[] = [];
  vi.spyOn(pr.github, "readPullRequest").mockImplementation((ref) => {
    atRead.push(shown(pr));
    return read(ref);
  });

  await pr.landing.tick("auto_merge");

  expect(atRead).toEqual([waiting("ci"), waiting("ci")]);
  expect(shown(pr)).toEqual(waiting("catch_up"));
});

it("PR がキューを外れて走査が戻せば、前にいたときの理由は残っていない", async () => {
  const pr = await queuedPr("reason-requeued");
  pr.github.scriptCiStatus("unreported");
  await pr.landing.tick("auto_merge");
  expect(shown(pr)).toEqual(waiting("ci"));

  await pr.clock.advance(6 * 60 * 1000);
  await pr.landing.tick("auto_merge");
  expect(mergeQuestions(pr.db)).toHaveLength(1);
  expect(shown(pr)).toBeNull();

  pr.github.scriptCiStatus("success");
  await pr.landing.tick("outside_merge");
  expect(shown(pr)).toBeNull();
  await pr.landing.tick("auto_merge");
  expect(pr.github.merged).toHaveLength(1);
});
