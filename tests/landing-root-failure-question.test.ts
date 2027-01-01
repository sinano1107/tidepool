import { beforeEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { GitToolError } from "../src/git.js";
import { GhProcessError, GitHubCallError, RunRerunRefusedError } from "../src/github.js";
import { editThroughHumanDoor } from "../src/human-verbs.js";
import { createLanding, type LandingDeps, landingState, registerPrPromotionFailureQuestion, settledByObservation } from "../src/landing.js";
import { openQuarantineQuestion, openQuarantineValues } from "../src/quarantine.js";
import { questionKindOf } from "../src/question-kind.js";
import type { MergeDial } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { cancelTaskDirectly, clearPendingAutoMerge, getTask, issueRepoOf, settleQuestionAsObserved } from "../src/tasks.js";
import { quarantineWorkspace, UnknownWorkspaceError } from "../src/workspace.js";
import { awaitWindow } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, whenPrepared } from "./harness.js";
import {
  answerPromotion, askedPr, attachUnsettledChild, boardEvents, externalPr, failForTenMinutes, MINUTE, mergeQuestion, mergeQuestions, openPromotionQuestions, profile, queuedPr, resolvedPr,
  resolversOf, settleRepairNotMergedBack, tearDownRepair,
} from "./landing-fixture.js";

// ADR 0549 決定3〜6: GitHub の側でない失敗で PR を10分処理できなければ、その根の昇格失敗 question が1枚立ち、処理し終えれば盤面が閉じる。
// domain 層の釘(ADR 0107): 着地の tick と走査を fake の GitHub と時計と本物の git で回し、盤面の question を読む。GitHub の側は
// landing-github-failure-question.test.ts、失敗の型ごとの行き先は landing-tick-failures.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});

const BUG = new TypeError("a board bug");
const DRIFT = new UnknownWorkspaceError("reef");

type Queued = Awaited<ReturnType<typeof queuedPr>>;
const asked = ({ db, work }: Pick<Queued, "db" | "work">) => openPromotionQuestions(db, work.id);

it("GitHub の側でない失敗は、10分に届くまで question を立てず、届けば根に1枚だけ立て、いつから・何回・最初と最新の原因・PR を言う", async () => {
  const pr = await queuedPr("root-failure-line");
  const since = pr.clock.now().toISOString();
  pr.github.scriptUnreadable(1, BUG);
  await pr.landing.tick("auto_merge");
  pr.github.scriptUnreadable(1, DRIFT);
  await pr.clock.advance(10 * MINUTE - 1);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([]);

  await pr.clock.advance(1);
  await pr.landing.tick("auto_merge");
  await pr.landing.tick("auto_merge");

  const [question, ...rest] = asked(pr);
  expect(rest).toEqual([]);
  for (const said of ["PR #1", "ship", "3 times", since, "First failure: a board bug", `Latest failure: ${DRIFT.message}`]) expect(question!.purpose).toContain(said);
  expect(question!.question_items![0]).toMatchObject({ options: ["retry", "drop this work"], recommendation: "retry" });
  expect(question!.purpose).not.toContain("abandoned");
  expect(questionKindOf(getTask(pr.db, question!.id)!)).toEqual({ kind: "pr_promotion_retry", task_id: pr.work.id, tip: null });
  expect(mergeQuestions(pr.db)).toEqual([]);
});

it("question が開いていても tick は PR を処理し続け、直れば merge する", async () => {
  const pr = await queuedPr("root-failure-goes-on");
  pr.github.scriptUnreadable(1, BUG);
  await failForTenMinutes(pr);
  expect(asked(pr)).toHaveLength(1);

  pr.github.scriptUnreadable(1, null);
  await pr.landing.tick("auto_merge");

  expect(pr.github.merged).toHaveLength(1);
  expect(asked(pr)).toEqual([]);
});

const REGISTRY_STOP = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });

/** 盤面を起動し直した着地。 */
const restarted = ({ db, clock, workspace, github }: Pick<Queued, "db" | "clock" | "workspace" | "github">, dial: () => MergeDial = () => "auto_if_ci_green", more: Partial<LandingDeps> = {}) =>
  createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: () => profile(dial()), ...more });

it.each<[string, (pr: Queued) => unknown]>([
  ["PR が CI の待ちに着いた tick", ({ github }) => github.scriptUnreadable(1, null)],
  ["着地の門で止まった tick", ({ db, clock, work }) => {
    const child = attachUnsettledChild(db, clock, work.id);
    return () => cancelTaskDirectly(db, child, null, clock.now(), {}, "webui");
  }],
  ["question を立てた停止で止まった tick", ({ github }) => github.scriptUnreadable(1, REGISTRY_STOP)],
])("間に%sを挟めば、計測は戻る", async (_, interrupt) => {
  const pr = await queuedPr("root-failure-reset");
  pr.github.scriptCiStatus("pending");
  pr.github.scriptUnreadable(1, BUG);
  await pr.landing.tick("auto_merge");
  await pr.clock.advance(5 * MINUTE);
  const resume = await interrupt(pr);
  await pr.landing.tick("auto_merge");
  if (typeof resume === "function") resume();
  pr.github.scriptUnreadable(1, BUG);

  await pr.clock.advance(MINUTE);
  await pr.landing.tick("auto_merge");
  await pr.clock.advance(9 * MINUTE);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([]);

  await pr.clock.advance(MINUTE);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);
});

it("GitHub の側の失敗は、この計測に数えず、戻しもしない", async () => {
  const pr = await queuedPr("root-failure-sides");
  pr.github.scriptUnreadable(1, BUG);
  await pr.landing.tick("auto_merge");
  pr.github.scriptUnreadable(1);
  await pr.clock.advance(10 * MINUTE);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([]);

  pr.github.scriptUnreadable(1, BUG);
  await pr.landing.tick("auto_merge");
  expect(asked(pr).map(({ purpose }) => purpose)).toEqual([expect.stringContaining("2 times")]);
});

/** 失敗が10分続いて question が立った、キューの PR。 */
async function failedPr(name: string) {
  const pr = await queuedPr(name);
  pr.github.scriptUnreadable(1, BUG);
  await failForTenMinutes(pr);
  const [question] = asked(pr);
  return { ...pr, question: question! };
}

it("workspace の Quarantine が開いている間は根に問わず、受理された後も落ち続ければ問う", async () => {
  const pr = await queuedPr("root-failure-quarantined");
  quarantineWorkspace(pr.db, pr.workspace.name, new Error("the checkout is broken"), pr.clock.now());
  pr.github.scriptUnreadable(1, BUG);
  await failForTenMinutes(pr);
  expect(asked(pr)).toEqual([]);

  const quarantine = openQuarantineQuestion(pr.db, "workspace", pr.workspace.name)!;
  settleQuestionAsObserved(pr.db, quarantine.id, { kind: "quarantine_released", quarantine: "workspace", value: pr.workspace.name }, pr.clock.now());
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);
});

it("`retry` の回答は計測を戻し、まだ落ち続ければ10分後にまた問う", async () => {
  const pr = await failedPr("root-failure-retry");
  await answerPromotion(pr.db, pr.clock, pr.landing, pr.workspace, pr.question, "retry");

  await pr.landing.tick("auto_merge");
  await pr.clock.advance(10 * MINUTE - 1);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([]);

  await pr.clock.advance(1);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);
});

// ADR 0225 の Status 追記: 受理された `retry` は断念を終える
it("昇格を断念した根の PR を merge question に倒せない失敗が続けば、question は、断念されていることと `retry` がそれを終えることを言い、`retry` を推奨しない", async () => {
  const pr = await queuedPr("root-failure-abandoned");
  registerPrPromotionFailureQuestion(pr.db, pr.work, "push failed", pr.clock.now(), undefined, git(pr.workspace.path, "rev-parse", `task/${pr.work.id}`));
  await answerPromotion(pr.db, pr.clock, pr.landing, pr.workspace, asked(pr)[0]!, "abandon promotion");
  pr.github.scriptUnreadable(1, BUG);

  await failForTenMinutes(pr);

  const [question] = asked(pr);
  expect(question!.purpose).toContain("Promotion of this task was abandoned");
  expect(question!.purpose).toContain("`retry` ends that");
  expect(question!.question_items![0]).toMatchObject({ options: ["retry", "drop this work"], recommendation: "drop this work" });
});

it("「打ち切る」と答えた PR は、キューを外れ、merge されない", async () => {
  const pr = await failedPr("root-failure-end");
  await answerPromotion(pr.db, pr.clock, pr.landing, pr.workspace, pr.question, "drop this work");
  pr.github.scriptUnreadable(1, null);

  await pr.landing.tick("auto_merge");

  expect(pr.github.merged).toEqual([]);
  expect(landingState(pr.db, getTask(pr.db, pr.work.id)!)).toBe("dropped");
});

it("昇格失敗の question が開いている根には足さず、その question は PR を処理し終えても閉じない", async () => {
  const pr = await queuedPr("root-failure-unmarked");
  pr.github.scriptCiStatus("pending");
  registerPrPromotionFailureQuestion(pr.db, pr.work, "push failed", pr.clock.now());
  pr.github.scriptUnreadable(1, BUG);
  await failForTenMinutes(pr);
  expect(asked(pr)).toHaveLength(1);

  pr.github.scriptUnreadable(1, null);
  await pr.landing.tick("auto_merge");
  await pr.landing.tick("outside_merge");
  // キューを外れても閉じない
  clearPendingAutoMerge(pr.db, pr.work.id);
  await pr.landing.tick("auto_merge");

  expect(asked(pr).map(({ purpose }) => purpose)).toEqual([expect.stringContaining("push failed")]);
});

it.each([
  ["同じ盤面", (pr: Queued) => pr.landing],
  ["起動し直した盤面", (pr: Queued) => restarted(pr)],
])("%sが PR を失敗せずに処理して待ちに着けば、question は回答なしで閉じる", async (_, board) => {
  const pr = await failedPr("root-failure-recovers");
  const landing = board(pr);
  await landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);

  pr.github.scriptUnreadable(1, null);
  pr.github.scriptCiStatus("pending");
  await landing.tick("auto_merge");

  expect(asked(pr)).toEqual([]);
  expect(settledByObservation(pr.db, getTask(pr.db, pr.question.id)!)).toBe("landing_failure_over");
});

it("着地の門で止まった tick は、直ったとは読まず、question を閉じない", async () => {
  const pr = await failedPr("root-failure-gate");
  pr.github.scriptUnreadable(1, null);
  attachUnsettledChild(pr.db, pr.clock, pr.work.id);

  await pr.landing.tick("auto_merge");

  expect(asked(pr)).toHaveLength(1);
});

it.each<[string, (pr: Queued) => unknown]>([
  ["キューから外れた", ({ db, work }) => clearPendingAutoMerge(db, work.id)],
  ["merge question に移った", ({ db, work, clock }) => {
    clearPendingAutoMerge(db, work.id);
    mergeQuestion(db, clock, { pending_merge_pr: 1, root: work.id });
  }],
])("盤面が落ちている間に PR が%sなら、起動後の tick が question を閉じる", async (_, leave) => {
  const pr = await failedPr("root-failure-left");
  leave(pr);

  await restarted(pr).tick("auto_merge");

  expect(asked(pr)).toEqual([]);
});

it("人間が答えている途中の question は、PR を処理し終えても閉じず、回答が受理される", async () => {
  const pr = await failedPr("root-failure-answering");
  const poll = awaitWindow();
  const landing = restarted(pr, undefined, { pickupIdle: poll.hold });
  const answer = answerPromotion(pr.db, pr.clock, landing, pr.workspace, pr.question, "retry");
  pr.github.scriptUnreadable(1, null);
  pr.github.scriptCiStatus("pending");

  await landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);

  poll.open();
  await answer;
  expect(settledByObservation(pr.db, getTask(pr.db, pr.question.id)!)).toBeNull();
  expect(asked(pr)).toEqual([]);
});

it("直った後、保護ブランチへの追いつきが要る PR は、回答なしに push される", async () => {
  const pr = await failedPr("root-failure-catch-up");
  pr.publish("other.txt", "moved\n", "move main on GitHub");
  pr.github.scriptMergeable(1, "CONFLICTING");
  await pr.landing.tick("auto_merge");
  expect(boardEvents(pr.db, pr.work.id, "pr_branch_pushed")).toEqual([]);

  pr.github.scriptUnreadable(1, null);
  await pr.landing.tick("auto_merge");
  await pr.landing.tick("auto_merge");

  expect(boardEvents(pr.db, pr.work.id, "pr_branch_pushed")).toHaveLength(1);
});

it("question が止めていた修理の push は、閉じた tick の収束が撃つ", async () => {
  const pr = await failedPr("root-failure-unpushed");
  tearDownRepair(pr.db, pr.clock, pr.workspace, await settleRepairNotMergedBack(pr.db, pr.clock, pr.workspace, pr.work.id));
  await pr.landing.converge();
  expect(boardEvents(pr.db, pr.work.id, "pr_branch_pushed")).toEqual([]);

  pr.github.scriptUnreadable(1, null);
  await pr.landing.tick("auto_merge");

  expect(boardEvents(pr.db, pr.work.id, "pr_branch_pushed")).toHaveLength(1);
});

const HEAD_CONTENT_SQL = "(id = @root OR (type = 'work' AND status = 'done'))";
/** 盤面が最後に push した head の内容を、比べ続けられない。 */
const uncompared = ({ db }: Pick<Queued, "db">) => {
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    if (sql.includes(HEAD_CONTENT_SQL)) throw new GitToolError("the object store cannot be read");
    return prepare(sql);
  }) as typeof db.prepare);
};
const RED = [{ name: "test", verdict: "FAILURE", runId: "101", jobId: "9001" }];
/** PR 自身の run の再実行を、GitHub が断り続ける。 */
const rerunRefused = ({ github }: Pick<Queued, "github">) => {
  github.scriptChecks(RED);
  github.scriptRerunFailures({ "101": new RunRerunRefusedError("101", "This workflow run cannot be retried") });
};

it.each<[string, (pr: Queued) => unknown, string]>([
  ["盤面が最後に push した緑の head の内容を比べられない", uncompared, "the object store cannot be read"],
  ["赤を追う前に head の内容を比べられない", (pr) => {
    pr.github.scriptChecks(RED);
    uncompared(pr);
  }, "the object store cannot be read"],
  ["merge の直前の読み直しで head の内容を比べられない", (pr) => {
    const prepare = pr.github.prepareMerge.bind(pr.github);
    vi.spyOn(pr.github, "prepareMerge").mockImplementation(async (ref) => {
      const merge = await prepare(ref);
      whenPrepared(pr.db, HEAD_CONTENT_SQL, () => { throw new GitToolError("the object store cannot be read"); });
      return merge;
    });
  }, "the object store cannot be read"],
  ["PR 自身の run の再実行を GitHub が断る", rerunRefused, "GitHub refused to rerun run 101"],
])("%sことも、続く失敗に数える", async (_, arrange, cause) => {
  const pr = await queuedPr("root-failure-counted");
  await arrange(pr);

  await failForTenMinutes(pr);

  expect(asked(pr).map(({ purpose }) => purpose)).toEqual([expect.stringContaining(cause)]);
  expect(pr.github.merged).toEqual([]);
  expect(mergeQuestions(pr.db)).toEqual([]);
});

/** 走査が PR の状態を読んだ後の、盤面のバグ。 */
const scanBug = ({ github }: Pick<Queued, "github">) => {
  github.scriptChecks(RED);
  github.scriptCommitChecksFailure(BUG);
};

// ADR 0549 決定6
it.each<[string, (pr: Queued) => unknown]>([
  ["状態の読みの盤面のバグ", ({ github }) => github.scriptStateReadFailure(1, BUG)],
  ["赤を追う途中の盤面のバグ", scanBug],
  ["GitHub が断った PR 自身の run の再実行", rerunRefused],
  ["head の内容を比べられないこと", (pr) => {
    pr.github.scriptChecks(RED);
    uncompared(pr);
  }],
])("`external` の PR の走査で%sが10分続けば、根に question が立ち、直った走査が閉じる", async (_, arrange) => {
  const pr = await externalPr("root-failure-external");
  await arrange(pr);
  await pr.landing.tick("outside_merge");
  await pr.clock.advance(10 * MINUTE - 1);
  await pr.landing.tick("outside_merge");
  // 走査の間に回るキューの tick は、計測も question も動かさない
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([]);
  await pr.clock.advance(1);
  await pr.landing.tick("outside_merge");
  await pr.landing.tick("auto_merge");
  expect(asked(pr).map(({ purpose }) => purpose)).toEqual([expect.stringContaining("PR #1")]);

  vi.mocked(pr.db.prepare).mockRestore?.();
  pr.github.scriptStateReadFailure(1, null);
  pr.github.scriptChecks([{ name: "test", verdict: "SUCCESS" }]);
  await pr.landing.tick("outside_merge");
  expect(asked(pr)).toEqual([]);
});

it("GitHub の側の失敗で読めなかった走査は、`external` の PR の question を閉じず、計測も戻さない", async () => {
  const pr = await externalPr("root-failure-external-github");
  pr.github.scriptStateReadFailure(1, BUG);
  await failForTenMinutes(pr, "outside_merge");
  pr.github.scriptStateReadFailure(1, new GitHubCallError(new Error("HTTP 502: Bad Gateway")));

  await pr.landing.tick("outside_merge");

  expect(asked(pr)).toHaveLength(1);
});

it("着地の門が閉じている `external` の PR でも、走査が落ち続ければ question が立つ", async () => {
  const pr = await externalPr("root-failure-external-gate");
  attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  pr.github.scriptStateReadFailure(1, BUG);

  await failForTenMinutes(pr, "outside_merge");

  expect(asked(pr)).toHaveLength(1);
});

it("`external` の PR の question は、dial を引けない間は閉じず、ダイヤルが変わって走査を離れれば閉じる", async () => {
  const pr = await externalPr("root-failure-external-dial");
  let dial = (): MergeDial => "external";
  const landing = restarted(pr, () => dial());
  pr.github.scriptStateReadFailure(1, BUG);
  await failForTenMinutes({ landing, clock: pr.clock }, "outside_merge");
  pr.github.scriptStateReadFailure(1, null);

  dial = () => { throw REGISTRY_STOP; };
  await landing.tick("outside_merge");
  expect(asked(pr)).toHaveLength(1);

  dial = () => "escalate";
  await landing.tick("outside_merge");
  expect(asked(pr)).toEqual([]);
});

it("走査が GitHub を待つ間に打ち切った `external` の根には、その読みが落ちても、もう問わない", async () => {
  const pr = await externalPr("root-failure-external-ended");
  pr.github.scriptStateReadFailure(1, BUG);
  await failForTenMinutes(pr, "outside_merge");
  const [question] = asked(pr);
  const window = awaitWindow();
  vi.spyOn(pr.github, "getPullRequestState").mockImplementationOnce(async () => {
    await window.hold();
    throw BUG;
  });
  const scan = pr.landing.tick("outside_merge");
  await window.entered;
  // 回答の直前の読みも落ちるが、PR を読めないことを問う question では「打ち切る」が出口なので受ける
  await answerPromotion(pr.db, pr.clock, pr.landing, pr.workspace, question!, "drop this work");
  window.open();
  await scan;

  // 立てた question は同じ走査の終わりに閉じるので、立てた記録を数える
  expect(boardEvents(pr.db, pr.work.id, "landing_failure_asked").map(({ payload }) => payload)).toEqual([{ kind: "landing_failure_asked", question_id: question!.id, by: "auto_merge" }]);
});

/** 保護ブランチとの conflict の解き手を待つ、`external` の PR #1 の根。 */
async function resolvedExternalPr(name: string) {
  const pr = await externalPr(name);
  pr.publish("feature.txt", "protected version\n", "move main on GitHub");
  pr.github.scriptMergeable(1, "CONFLICTING");
  await pr.landing.tick("outside_merge");
  expect(resolversOf(pr.db, pr.work.id)).toHaveLength(1);
  return pr;
}

it.each([["merge question の開いている", askedPr], ["キューで解き手を待つ", resolvedPr], ["`external` で解き手を待つ", resolvedExternalPr]] as const)("%s PR の走査の失敗は、10分続いても根に問わず、log に出すだけ", async (_, scene) => {
  const pr = await scene("root-failure-received");
  vi.spyOn(pr.github, "getPullRequestState").mockImplementation(async () => ({ get state(): never { throw BUG; } }) as never);
  logged.mockClear();

  await failForTenMinutes(pr, "outside_merge");

  expect(asked(pr)).toEqual([]);
  expect(logged).toHaveBeenCalledWith(expect.stringMatching(/scan of (external )?PR #1 /), BUG);
});

it("「追わない」赤を告げるコメントを書けないことは、GitHub の側に数え、根に問わない", async () => {
  const pr = await externalPr("root-failure-comment");
  editThroughHumanDoor({ db: pr.db, pollNow: () => {} }, pr.work.id, { leave_ci_red: true }, () => pr.clock.now(), "webui");
  pr.github.scriptChecks(RED);
  pr.github.scriptCommentFailure(new GhProcessError("HTTP 502: Bad Gateway"));

  await failForTenMinutes(pr, "outside_merge");

  expect(asked(pr)).toEqual([]);
  expect(openQuarantineValues(pr.db, "remoteFailure")).toEqual([issueRepoOf(pr.workspace)]);
  expect(logged).toHaveBeenCalledTimes(2);

  pr.github.scriptCommentFailure(null);
  await pr.landing.tick("outside_merge");
  expect(pr.github.issueComments).toHaveLength(1);
  expect(openQuarantineValues(pr.db, "remoteFailure")).toEqual([]);
});

// ADR 0229 決定1
it("question を立てられなくても、tick は落ちずに理由を log に出し、次の tick が立てる", async () => {
  const pr = await queuedPr("root-failure-unasked");
  pr.github.scriptUnreadable(1, BUG);
  pr.db.exec("CREATE TEMP TRIGGER fail_mark BEFORE INSERT ON events WHEN NEW.kind = 'landing_failure_asked' BEGIN SELECT RAISE(ABORT, 'mark insert failed'); END");
  await failForTenMinutes(pr);
  // 印と question は一緒に巻き戻る
  expect(asked(pr)).toEqual([]);
  expect(logged.mock.calls).toEqual([[expect.stringContaining("a PR that keeps failing"), expect.objectContaining({ message: "mark insert failed" })]]);

  pr.db.exec("DROP TRIGGER fail_mark");
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);
});

// ADR 0553 決定7: 閉じるのは立てた側だけ
it("着地が通っても、tick が立てた question は閉じない", async () => {
  const pr = await failedPr("root-failure-landing-passes");
  registerPrPromotionFailureQuestion(pr.db, pr.work, "push failed", pr.clock.now());
  const other = asked(pr).find(({ id }) => id !== pr.question.id)!;

  await answerPromotion(pr.db, pr.clock, pr.landing, pr.workspace, other, "retry");

  expect(asked(pr).map(({ id }) => id)).toEqual([pr.question.id]);
});

it("立てた側を言わない古い印の question は、無人 merge が立てたものとして、PR を処理し終えた tick が閉じる", async () => {
  const pr = await queuedPr("root-failure-old-mark");
  registerPrPromotionFailureQuestion(pr.db, pr.work, "a board bug", pr.clock.now());
  const payload = { kind: "landing_failure_asked" as const, question_id: asked(pr)[0]!.id };
  appendEvent(pr.db, { taskId: pr.work.id, actorId: BOARD_ACTOR_ID, origin: "board", payload, at: pr.clock.now() });
  await pr.landing.converge();
  expect(asked(pr)).toHaveLength(1);

  pr.github.scriptUnreadable(1, null);
  pr.github.scriptCiStatus("pending");
  await pr.landing.tick("auto_merge");

  expect(asked(pr)).toEqual([]);
});
