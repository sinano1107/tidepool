import { beforeEach, expect, it, vi } from "vitest";
import { listEvents } from "../src/events.js";
import { GitToolError } from "../src/git.js";
import { GhProcessError, GitHubCallError, RunRerunRefusedError } from "../src/github.js";
import { RemoteSideError } from "../src/github-auth.js";
import { createLanding, type Landing, LandingRefCheckError, lastPushedHead, registerPrPromotionFailureQuestion } from "../src/landing.js";
import { createRemoteFailures } from "../src/lasting-failures.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { cancelTaskDirectly, clearPendingAutoMerge, issueRepoOf, listBoard } from "../src/tasks.js";
import { DeclaredRepoMismatchError, UnknownWorkspaceError, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { GIT_FIXTURE_TEST_TIMEOUT, settleReviews, whenPrepared } from "./harness.js";
import {
  answerHoldOnPr, answerPromotion, askedPr, attachUnsettledChild, boardEvents, closedPr, completeThroughTaskCheckout, externalPr, failForTenMinutes, landingWork, MINUTE, mergeQuestions,
  profile, promotionFailures, queuedPr, resolvedPr,
} from "./landing-fixture.js";

// ADR 0549 決定3・4・6: 盤面が GitHub の側の失敗で PR を10分処理できなければ、宣言の repo ごとに確認 question が1枚立ち、読めれば盤面が閉じる。
// domain 層の釘(ADR 0107): 着地の tick と走査を fake の GitHub と時計で回し、盤面の question を読む。回答は landing-github-failure-answer.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});

const down = (message = "HTTP 502: Bad Gateway") => new GitHubCallError(new Error(message));

type Queued = Awaited<ReturnType<typeof queuedPr>>;

const asked = ({ db }: Pick<Queued, "db">) => listBoard(db).filter((task) => task.question_quarantine_kind === "remoteFailure" && task.status === "todo");

it("PR を読めない失敗は、10分に届くまで question を立てず、届けば1枚だけ立て、いつから・何回・最初と最新の原因・PR を言う", async () => {
  const pr = await queuedPr("github-failure-line");
  const since = pr.clock.now().toISOString();
  pr.github.scriptUnreadable(1, down("no token"));
  await pr.landing.tick("auto_merge");
  pr.github.scriptUnreadable(1, down());
  await pr.clock.advance(10 * MINUTE - 1);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([]);

  await pr.clock.advance(1);
  await pr.landing.tick("auto_merge");
  await pr.landing.tick("auto_merge");

  const [question, ...rest] = asked(pr);
  expect(rest).toEqual([]);
  const repo = issueRepoOf(pr.workspace)!;
  expect(question!.question_quarantine_value).toBe(repo);
  for (const said of [repo, "3 times", since, "PR #1", "First failure: no token", "Latest failure: HTTP 502: Bad Gateway"]) expect(question!.purpose).toContain(said);
  // PR の状態を読めないことは log に出ない
  expect(logged).not.toHaveBeenCalled();
});

/** 同じ repo の、キューで待つもう1つの根。 */
async function alongside(pr: Pick<Queued, "db" | "clock" | "workspace" | "landing">) {
  const root = await completeThroughTaskCheckout(pr.db, pr.clock, pr.workspace, landingWork(pr.db, pr.clock), "two.txt", "ready\n");
  settleReviews(pr.db, pr.clock.now());
  await pr.landing.converge();
  return root;
}

const REGISTRY_STOP = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });

it.each<[string, (pr: Queued) => unknown]>([
  ["PR を読めた tick", ({ github }) => github.scriptUnreadable(1, null)],
  ["着地の門で止まった tick", ({ db, clock, work }) => {
    const child = attachUnsettledChild(db, clock, work.id);
    return () => cancelTaskDirectly(db, child, null, clock.now(), {}, "webui");
  }],
  ["question を立てた停止で止まった tick", ({ github }) => github.scriptUnreadable(1, REGISTRY_STOP)],
])("間に%sを挟めば、計測は戻る", async (_, interrupt) => {
  const pr = await queuedPr("github-failure-reset");
  pr.github.scriptCiStatus("pending");
  pr.github.scriptUnreadable(1);
  await pr.landing.tick("auto_merge");
  await pr.clock.advance(5 * MINUTE);
  const resume = await interrupt(pr);
  await pr.landing.tick("auto_merge");
  if (typeof resume === "function") resume();
  pr.github.scriptUnreadable(1);

  await pr.clock.advance(MINUTE);
  await pr.landing.tick("auto_merge");
  await pr.clock.advance(9 * MINUTE);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([]);

  await pr.clock.advance(MINUTE);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);
});

it("1つの PR だけを読めないことは、同じ repo の PR が読めても隠れず、読めた PR は question を閉じない", async () => {
  const pr = await queuedPr("github-failure-one-pr");
  await alongside(pr);
  pr.github.scriptCiStatus("pending");
  pr.github.scriptUnreadable(2);

  await failForTenMinutes(pr);
  await pr.landing.tick("auto_merge");

  expect(asked(pr).map(({ purpose }) => purpose)).toEqual([expect.stringContaining("PR #2")]);
});

it("同じ repo の PR が何本落ちても question は1枚で、最後の1つを読めるまで開いている", async () => {
  const pr = await queuedPr("github-failure-many");
  await alongside(pr);
  pr.github.scriptCiStatus("pending");
  pr.github.scriptUnreadable(1);
  pr.github.scriptUnreadable(2);
  await failForTenMinutes(pr);
  expect(asked(pr)).toHaveLength(1);

  pr.github.scriptUnreadable(1, null);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);

  pr.github.scriptUnreadable(2, null);
  const [question] = asked(pr);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([]);
  expect(listEvents(pr.db, question!.id).at(-1)!.payload).toEqual({ kind: "quarantine_released", quarantine: "remoteFailure", value: issueRepoOf(pr.workspace) });
});

const BASE = "b".repeat(40);
const RED = [{ name: "test", verdict: "FAILURE", runId: "101", jobId: "9001" }];
/** PR の赤を読んだ run が試した、保護ブランチの commit の run が cancel された。 */
const cancelledBase = ({ db, github, work }: Pick<Queued, "db" | "github" | "work">) => {
  github.scriptChecks(RED);
  github.scriptJobLogs({ "9001": `HEAD is now at 0ecf3fe Merge ${lastPushedHead(db, work.id)} into ${BASE}` });
  github.scriptProtectedBranchCommits([{ sha: BASE, checks: [{ name: "test", verdict: "CANCELLED", runId: "201" }] }]);
};
/** PR の赤を読んだ run が試した base を、ジョブのログから読めない。 */
const unreadJobLog = ({ github }: Pick<Queued, "github">) => {
  github.scriptChecks(RED);
  github.scriptJobLogs({ "9001": down() });
  github.scriptProtectedBranchCommits([{ sha: BASE, checks: [{ name: "test", verdict: "SUCCESS" }] }]);
};
const TOKEN = new RemoteSideError("the broker refused a token");
/** `fragment` を含む SQL を、`failure` で落とし続ける。 */
const failPrepare = (db: Queued["db"], fragment: string, failure: Error) => {
  const prepare = db.prepare.bind(db);
  return vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    if (sql.includes(fragment)) throw failure;
    return prepare(sql);
  }) as typeof db.prepare);
};
/** 積み残しを比べる git の相手を選ぶ SQL。 */
const CONTENT_SQL = "(id = @root OR (type = 'work' AND status = 'done'))";
/** 最後に push した head の内容を、`failure` で比べられない。 */
const uncompared = (failure: Error) => ({ db }: Queued) =>
  void whenPrepared(db, CONTENT_SQL, () => { throw failure; });

it.each<[string, (pr: Queued) => unknown]>([
  ["保護ブランチの先端の読み", ({ github }) => github.scriptCommitChecksFailure(down())],
  ["token を取れない読み", ({ github }) => github.scriptUnreadable(1, TOKEN)],
  ["保護ブランチの CI の読み", ({ github }) => {
    github.scriptChecks(RED);
    github.scriptCommitChecksFailure(down());
  }],
  ["base を読むジョブのログ", unreadJobLog],
  ["PR の head の内容の取り込み", ({ db }) => failPrepare(db, CONTENT_SQL, TOKEN)],
  ["PR 自身の run の再実行の依頼", ({ github }) => {
    github.scriptChecks(RED);
    github.scriptRerunFailures({ "101": down() });
  }],
  ["保護ブランチの run の再実行の依頼", (pr) => {
    cancelledBase(pr);
    pr.github.scriptRerunFailures({ "201": down() });
  }],
  ["保護ブランチの run の attempt の読み", (pr) => {
    cancelledBase(pr);
    pr.github.scriptRunAttempts({ "201": down() });
  }],
  ["merge の token", ({ github }) => vi.spyOn(github, "prepareMerge").mockRejectedValue(TOKEN)],
  ["merge が失敗した後の PR の読み直し", ({ github }) => {
    github.scriptMergeFailure(1, new GhProcessError("HTTP 502: Bad Gateway"));
    const read = github.readPullRequest.bind(github);
    let reads = 0;
    vi.spyOn(github, "readPullRequest").mockImplementation(async (ref) => (++reads % 2 === 0 ? { ci: "pending", state: "unreadable", reason: down() } : read(ref)));
  }],
])("%sが10分落ち続ければ、PR の状態を読めていても question が立ち、PR はキューに残る", async (_, arrange) => {
  const pr = await queuedPr("github-failure-step");
  await arrange(pr);

  await failForTenMinutes(pr);

  expect(asked(pr)).toHaveLength(1);
  expect(pr.landing.queueReasonOf(pr.work.id)).toMatchObject({ failing: expect.any(String) });
  expect(pr.github.merged).toEqual([]);
  expect(mergeQuestions(pr.db)).toEqual([]);
  expect(promotionFailures(pr.db, pr.work.id)).toEqual([]);
});

// GitHub が答えて断ったことと、GitHub の側でない失敗。根に問うことは landing-root-failure-question.test.ts
it.each<[string, (pr: Queued) => unknown]>([
  ["GitHub が PR 自身の run の再実行を断る", ({ github }) => {
    github.scriptChecks(RED);
    github.scriptRerunFailures({ "101": new RunRerunRefusedError("101", "This workflow run cannot be retried") });
  }],
  ["GitHub が保護ブランチの run の再実行を断る", (pr) => {
    cancelledBase(pr);
    pr.github.scriptRerunFailures({ "201": new RunRerunRefusedError("201", "This workflow run cannot be retried") });
  }],
  ["盤面のバグで PR を読めない", ({ github }) => github.scriptUnreadable(1, new TypeError("a board bug"))],
  ["宣言と実態のずれで PR を読めない", ({ github }) => github.scriptUnreadable(1, new UnknownWorkspaceError("reef"))],
  ["registry の停止で PR を読めない", ({ github }) => github.scriptUnreadable(1, REGISTRY_STOP)],
  ["手元の git で head の内容を比べられない", uncompared(new GitToolError("git failed"))],
])("%s状態が10分続いても、この question は立たない", async (_, arrange) => {
  const pr = await queuedPr("github-failure-other-side");
  await arrange(pr);

  await failForTenMinutes(pr);

  expect(asked(pr)).toEqual([]);
});

// #5638 のコメント: 原因が届いたので、理由も言い分ける
it.each<[string, (pr: Queued) => unknown, object]>([
  ["PR の読みの中で起きた registry の停止は question を待つ", ({ github }) => github.scriptUnreadable(1, REGISTRY_STOP), { waiting: "question" }],
  ["届かなかった保護ブランチの run の再実行は失敗", (pr) => {
    cancelledBase(pr);
    pr.github.scriptRerunFailures({ "201": down() });
  }, { failing: "step_failed" }],
  ["GitHub が断った保護ブランチの run の再実行は、保護ブランチの CI を待つ", (pr) => {
    cancelledBase(pr);
    pr.github.scriptRerunFailures({ "201": new RunRerunRefusedError("201", "This workflow run cannot be retried") });
  }, { waiting: "protected_branch_ci" }],
])("キューに残った理由: %s", async (_, arrange, reason) => {
  const pr = await queuedPr("github-failure-reason");
  await arrange(pr);

  await pr.landing.tick("auto_merge");

  expect(pr.landing.queueReasonOf(pr.work.id)).toEqual(reason);
});

// ADR 0535 決定3: 届かない再実行は、後の commit の緑での走らせ直しを止めない
it("保護ブランチの run の再実行が届かなくても、後の commit が緑なら保護ブランチを取り込む", async () => {
  const pr = await queuedPr("github-failure-later-green");
  cancelledBase(pr);
  pr.github.scriptRerunFailures({ "201": down() });
  pr.github.scriptProtectedBranchCommits([
    { sha: "c".repeat(40), checks: [{ name: "test", verdict: "SUCCESS" }] },
    { sha: BASE, checks: [{ name: "test", verdict: "CANCELLED", runId: "201" }] },
  ]);

  await pr.landing.tick("auto_merge");

  expect(boardEvents(pr.db, pr.work.id, "ci_protected_branch_wait_ended")).toHaveLength(1);
  expect(asked(pr)).toEqual([]);
});

// ADR 0549 決定3: 止まりは自分の question を持つので log に出さず、計測も戻す
it.each([REGISTRY_STOP, new WorkspaceRepoMismatchError("remembered another repo")].flatMap((stop) => ([
  ["PR 自身の run の再実行の依頼", ({ github }) => {
    github.scriptChecks(RED);
    github.scriptRerunFailures({ "101": stop });
  }],
  ["保護ブランチの run の再実行の依頼", (pr) => {
    cancelledBase(pr);
    pr.github.scriptRerunFailures({ "201": stop });
  }],
  ["保護ブランチの run の attempt の読み", (pr) => {
    cancelledBase(pr);
    pr.github.scriptRunAttempts({ "201": stop });
  }],
] satisfies Array<[string, (pr: Queued) => unknown]>).map(([call, arrange]) => [call, stop.constructor.name, arrange] as const)))("%sが %s に当たった PR は、question の答えを待ち、log に出ず、計測も戻る", async (_, __, arrange) => {
  const pr = await queuedPr("github-failure-rerun-stop");
  pr.github.scriptUnreadable(1);
  await pr.landing.tick("auto_merge");
  pr.github.scriptUnreadable(1, null);
  await arrange(pr);
  await pr.clock.advance(5 * MINUTE);

  await pr.landing.tick("auto_merge");

  expect(pr.landing.queueReasonOf(pr.work.id)).toEqual({ waiting: "question" });
  expect(logged).not.toHaveBeenCalled();
  pr.github.scriptUnreadable(1);
  await pr.clock.advance(5 * MINUTE);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([]);
});

/** 昇格を断念し、倒れた merge question に `hold` と答えた PR #1 の根。走査が決着だけを読む(ADR 0225 の Status 追記)。 */
async function abandonedPr(name: string) {
  const pr = await queuedPr(name);
  registerPrPromotionFailureQuestion(pr.db, pr.work, "push failed", pr.clock.now());
  await answerPromotion(pr.db, pr.clock, pr.landing, pr.workspace, promotionFailures(pr.db, pr.work.id)[0]!, "abandon promotion");
  await pr.landing.tick("auto_merge");
  await answerHoldOnPr(pr);
  return pr;
}

// ADR 0549 決定6
it.each([["merge question の開いている", askedPr], ["`external` の", externalPr], ["解き手が外の変化を待つ", resolvedPr], ["昇格を断念した", abandonedPr]] as const)("%s PR を走査が10分読めなければ question が立ち、読めれば閉じる", async (_, scene) => {
  const pr = await scene("github-failure-scan");
  logged.mockClear();
  pr.github.scriptStateReadFailure(1, down());
  await pr.landing.tick("outside_merge");
  await pr.clock.advance(10 * MINUTE - 1);
  // 走査の間にも、キューの tick は回る
  await pr.landing.tick("auto_merge");
  await pr.landing.tick("outside_merge");
  expect(asked(pr)).toEqual([]);
  await pr.clock.advance(1);
  await pr.landing.tick("outside_merge");

  expect(asked(pr).map(({ purpose }) => purpose)).toEqual([expect.stringContaining("PR #1")]);
  expect(logged).not.toHaveBeenCalled();

  pr.github.scriptStateReadFailure(1, null);
  await pr.landing.tick("outside_merge");
  expect(asked(pr)).toEqual([]);
});

it("走査が PR の状態を読めても、赤を追う読みが10分落ち続ければ question が立つ", async () => {
  const pr = await askedPr("github-failure-scan-ci");
  pr.github.scriptChecks(RED);
  pr.github.scriptRerunFailures({ "101": down() });

  await failForTenMinutes(pr, "outside_merge");

  expect(asked(pr)).toHaveLength(1);
});

it("走査の失敗は、キューの tick の失敗と同じ計測に足される", async () => {
  const { db, clock, workspace, github, work } = await queuedPr("github-failure-same-measure");
  let dial: "auto_if_ci_green" | "external" = "auto_if_ci_green";
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: () => profile(dial) });
  github.scriptUnreadable(1);
  await landing.tick("auto_merge");
  // PR はキューを外れ、走査が読む面へ移る
  dial = "external";
  clearPendingAutoMerge(db, work.id);
  github.scriptStateReadFailure(1, down());
  await clock.advance(10 * MINUTE);
  await landing.tick("outside_merge");

  expect(asked({ db }).map(({ purpose }) => purpose)).toEqual([expect.stringContaining("2 times")]);
});

it("最後の失敗中の PR がキューと走査から外れれば、question は回答なしで閉じる", async () => {
  const pr = await askedPr("github-failure-left");
  pr.github.scriptStateReadFailure(1, down());
  await failForTenMinutes(pr, "outside_merge");
  expect(asked(pr)).toHaveLength(1);

  // GitHub が一瞬答えて hold が受理され、PR はどの面にも無くなる
  pr.github.scriptStateReadFailure(1, null);
  await answerHoldOnPr(pr);
  pr.github.scriptStateReadFailure(1, down());
  await pr.landing.tick("auto_merge");

  expect(asked(pr)).toEqual([]);
});

// ADR 0553 決定10
it("起動し直した盤面は、読めない PR の計測を確かめ直しから始め、その全部を読めるまで question を閉じない", async () => {
  const pr = await queuedPr("github-failure-restart");
  await alongside(pr);
  pr.github.scriptCiStatus("pending");
  for (const number of [1, 2]) {
    pr.github.scriptUnreadable(number);
    pr.github.scriptStateReadFailure(number, down());
  }
  await failForTenMinutes(pr);
  const { landing, remoteFailures } = boardWithRegistry(pr, "auto_if_ci_green");
  await remoteFailures.resume();
  expect(asked(pr)).toHaveLength(1);

  pr.github.scriptUnreadable(1, null);
  await landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);

  pr.github.scriptUnreadable(2, null);
  await landing.tick("auto_merge");
  expect(asked(pr)).toEqual([]);
});

/** 回答の検査: 落ちた PR があれば、その原因で投げる。 */
const recheckPrs = (landing: Landing, repo: string) =>
  landing.recheckPrReads(repo, (failure) => {
    throw failure;
  });

// 回答の検査(受理と拒否が届くことは landing-github-failure-answer.test.ts)
it.each<[string, (pr: Queued) => unknown, string | null]>([
  ["PR の状態は読めても、保護ブランチの先端をまだ読めなければ拒む", ({ github }) => github.scriptCommitChecksFailure(down()), "HTTP 502: Bad Gateway"],
  ["PR の状態は読めても、Actions がまだ答えなければ拒む", ({ github }) => {
    github.scriptChecks(RED);
    github.scriptRunAttempts({ "101": down() });
  }, "HTTP 502: Bad Gateway"],
  ["PR の状態は読めても、base を読むジョブのログをまだ読めなければ拒む", unreadJobLog, "HTTP 502: Bad Gateway"],
  ["PR の状態は読めても、head の内容をまだ取り込めなければ拒む", ({ db }) => failPrepare(db, CONTENT_SQL, TOKEN), TOKEN.message],
  ["PR の状態は読めても、保護ブランチの run の attempt をまだ読めなければ拒む", (pr) => {
    cancelledBase(pr);
    pr.github.scriptRunAttempts({ "201": down() });
  }, "HTTP 502: Bad Gateway"],
  ["GitHub に run がもう無いことは答えなので通す", ({ github }) => {
    github.scriptChecks(RED);
    github.scriptRunAttempts({ "101": new RunRerunRefusedError("101", "Not Found") });
  }, null],
  ["自分の question を持つ repo の食い違いは通す", ({ github }) => github.scriptStateReadFailure(1, new DeclaredRepoMismatchError("recorded another repo")), null],
])("回答の検査: %s", async (_, arrange, cause) => {
  const pr = await queuedPr("github-failure-recheck");
  await arrange(pr);
  const repo = issueRepoOf(pr.workspace)!;

  const recheck = recheckPrs(pr.landing, repo);

  if (cause === null) await expect(recheck).resolves.toBeUndefined();
  else await expect(recheck).rejects.toThrow(`the board still cannot read PR #1 of ${repo}: ${cause}`);
});

it("回答の検査はその repo の PR だけを読み、読めた PR の計測を戻す", async () => {
  const pr = await queuedPr("github-failure-recheck-reset");
  pr.github.scriptUnreadable(1);
  await pr.landing.tick("auto_merge");
  await recheckPrs(pr.landing, "acme/elsewhere");
  expect(pr.github.stateChecks).toEqual([]);
  await recheckPrs(pr.landing, issueRepoOf(pr.workspace)!);
  await pr.clock.advance(10 * MINUTE);

  await pr.landing.tick("auto_merge");

  expect(asked(pr)).toEqual([]);
});

const DRIFT = new UnknownWorkspaceError("reef");
const surfaces = [["merge question の開いている", askedPr], ["`external` の", externalPr], ["解き手が外の変化を待つ", resolvedPr], ["閉じたと記録した", closedPr]] as const;

/** `pr` の盤面を組み直す。`registry` に失敗を置くと、workspace か dial を引けない。 */
function boardWithRegistry(pr: Pick<Queued, "db" | "clock" | "workspace" | "github">, merge: "auto_if_ci_green" | "external" | "escalate") {
  const registry: { workspace?: Error; dial?: Error } = {};
  const remoteFailures = createRemoteFailures({ db: pr.db, clock: pr.clock, github: pr.github, rechecks: () => [landing.recheckPrReads] });
  const landing: Landing = createLanding({
    remoteFailures,
    defaultAgentName: "tako", db: pr.db, clock: pr.clock, github: pr.github,
    resolveWorkspace: () => {
      if (registry.workspace) throw registry.workspace;
      return pr.workspace;
    },
    resolveAuthority: () => {
      if (registry.dial) throw registry.dial;
      return profile(merge);
    },
  });
  return { registry, landing, remoteFailures };
}
const DIAL = { askedPr: "escalate", externalPr: "external", resolvedPr: "auto_if_ci_green", closedPr: "escalate" } as const;
const dialOf = (scene: (typeof surfaces)[number][1]) => DIAL[scene.name as keyof typeof DIAL];

// 回の頭の走査(`observeOutsideChanges`)が解決できた後で解決できなくなる窓 —— 決着だけを刻む走査が別の根の PR を読む間
it("閉じた PR の根の読み取りの失敗の間に、決着だけを刻む走査だけが workspace を解決できない回を挟めば、計測は戻る", async () => {
  const pr = await closedPr("github-failure-closed-reset");
  const second = await alongside(pr);
  attachUnsettledChild(pr.db, pr.clock, second.id);
  pr.github.scriptClosedOutside(2);
  const { registry, landing } = boardWithRegistry(pr, "escalate");
  await landing.tick("outside_merge");
  // 走査が閉じた PR を読むのは、残った仕事を問う question が開いている間だけ(ADR 0555 決定8)
  await landing.converge();
  pr.github.scriptStateReadFailure(2, down());
  await landing.tick("outside_merge");
  await pr.clock.advance(5 * MINUTE);
  const read = pr.github.getPullRequestState.bind(pr.github);
  vi.spyOn(pr.github, "getPullRequestState").mockImplementationOnce((ref) => {
    registry.workspace = DRIFT;
    return read(ref);
  });
  await landing.tick("outside_merge");
  registry.workspace = undefined;

  await pr.clock.advance(MINUTE);
  await landing.tick("outside_merge");
  await pr.clock.advance(9 * MINUTE);
  await landing.tick("outside_merge");
  expect(asked(pr)).toEqual([]);

  await pr.clock.advance(MINUTE);
  await landing.tick("outside_merge");
  expect(asked(pr)).toHaveLength(1);
});

// 「読まれるか分からない」は「もう読まれない」ではない
it.each(surfaces.flatMap(([name, scene]) => ([
  [name, "registry を読めなく", scene, { workspace: REGISTRY_STOP, dial: REGISTRY_STOP }],
  [name, "workspace だけを解決できなく", scene, { workspace: DRIFT }],
] as const)))("%s PR の question は、%sなっても閉じず、回答は原因つきで拒まれ、読めるようになれば閉じる", async (_, __, scene, failure) => {
  const pr = await scene("github-failure-unresolved");
  const { registry, landing } = boardWithRegistry(pr, dialOf(scene));
  if (scene === closedPr) await landing.converge();
  pr.github.scriptStateReadFailure(1, down());
  await failForTenMinutes({ landing, clock: pr.clock }, "outside_merge");
  expect(asked(pr)).toHaveLength(1);

  Object.assign(registry, failure);
  await landing.tick("auto_merge");
  await landing.tick("outside_merge");
  await landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);
  const recheck = `the board still cannot read PR #1 of ${issueRepoOf(pr.workspace)}: ${failure.workspace.message}`;
  await expect(recheckPrs(landing, issueRepoOf(pr.workspace)!)).rejects.toThrow(recheck);
  // 起動し直して計測が空でも同じ
  const restarted = boardWithRegistry(pr, dialOf(scene));
  Object.assign(restarted.registry, failure);
  await restarted.remoteFailures.resume();
  expect(asked(pr)).toHaveLength(1);
  await expect(restarted.remoteFailures.recheck(issueRepoOf(pr.workspace)!)).rejects.toThrow(recheck);

  registry.workspace = registry.dial = undefined;
  pr.github.scriptStateReadFailure(1, null);
  await landing.tick("outside_merge");
  expect(asked(pr)).toEqual([]);
});

it("dial だけを引けない `external` の PR も、question は閉じず、回答は原因つきで拒まれる", async () => {
  const pr = await externalPr("github-failure-dial");
  const { registry, landing } = boardWithRegistry(pr, "external");
  pr.github.scriptStateReadFailure(1, down());
  await failForTenMinutes({ landing, clock: pr.clock }, "outside_merge");
  registry.dial = REGISTRY_STOP;
  pr.github.scriptStateReadFailure(1, null);

  await landing.tick("outside_merge");

  expect(asked(pr)).toHaveLength(1);
  await expect(recheckPrs(landing, issueRepoOf(pr.workspace)!)).rejects.toThrow(REGISTRY_STOP.message);
  await expect(recheckPrs(landing, "acme/elsewhere")).resolves.toBeUndefined();
});

// ADR 0549 決定3: tick がこの question に数えない失敗は、確かめ直しも数えない。数えるほうは「起動し直した盤面は、読めない PR の計測を…」
it.each<[string, typeof queuedPr | typeof externalPr, (pr: Pick<Queued, "db" | "github">) => unknown, { workspace?: Error; dial?: Error }]>([
  ["ref の比較の失敗", queuedPr, ({ github }) => github.scriptStateReadFailure(1, new LandingRefCheckError("could not verify refs")), {}],
  ["手元の git の失敗", queuedPr, ({ db }) => failPrepare(db, CONTENT_SQL, new GitToolError("git failed")), {}],
  ["workspace を解決できない失敗", queuedPr, () => {}, { workspace: DRIFT }],
  ["dial を引けない失敗", externalPr, () => {}, { dial: REGISTRY_STOP }],
])("確かめ直しが出会った%sは、回答を拒むが、10分続いても question を立てない", async (_, scene, arrange, failure) => {
  const pr = await scene("github-failure-recheck-other-side");
  await arrange(pr);
  const { registry, landing } = boardWithRegistry(pr, scene === externalPr ? "external" : "auto_if_ci_green");
  Object.assign(registry, failure);
  const refused = () => expect(recheckPrs(landing, issueRepoOf(pr.workspace)!)).rejects.toThrow("the board still cannot read PR #1");

  await refused();
  await pr.clock.advance(10 * MINUTE);
  await refused();

  expect(asked(pr)).toEqual([]);
});

/** キューの PR を10分読めずに question が立った後、起動し直した盤面。GitHub はもう答える。 */
async function restartedAfterFailure(name: string) {
  const pr = await queuedPr(name);
  pr.github.scriptUnreadable(1);
  await failForTenMinutes(pr);
  expect(asked(pr)).toHaveLength(1);
  pr.github.scriptUnreadable(1, null);
  return { ...pr, ...boardWithRegistry(pr, "auto_if_ci_green") };
}

it.each<[string, (pr: Queued) => unknown]>([
  ["開いたままな", () => {}],
  ["外で merge されていた", ({ github }) => github.scriptMergedOutside(1)],
  ["外で閉じられていた", ({ github }) => github.scriptClosedOutside(1)],
])("起動し直した盤面が確かめ直した PR が%sら、その読みで question を閉じる", async (_, arrange) => {
  const pr = await restartedAfterFailure("github-failure-restart-settled");
  await arrange(pr);

  await pr.remoteFailures.resume();

  expect(asked(pr)).toEqual([]);
});

it("着地の門が計測を戻した後に、失敗中だった PR が読まれないままキューと走査から外れれば、question は閉じる", async () => {
  const pr = await queuedPr("github-failure-gate-left");
  pr.github.scriptUnreadable(1);
  await failForTenMinutes(pr);
  const child = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);

  // 未決着の子が残る根の PR は、キューを外れても走査が読む(ADR 0265 決定6 の Status 追記)
  cancelTaskDirectly(pr.db, child, null, pr.clock.now(), {}, "webui");
  clearPendingAutoMerge(pr.db, pr.work.id);
  await pr.landing.tick("auto_merge");

  expect(asked(pr)).toEqual([]);
});

it("起動し直した盤面で PR が読まれないままキューと走査から外れれば、question は確かめ直しまで開いていて、確かめ直しが閉じる", async () => {
  const pr = await restartedAfterFailure("github-failure-restart-left");
  const child = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  await pr.landing.tick("auto_merge");
  // 走査からも外れるように、未決着の子を残さない
  cancelTaskDirectly(pr.db, child, null, pr.clock.now(), {}, "webui");
  clearPendingAutoMerge(pr.db, pr.work.id);

  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toHaveLength(1);

  await pr.remoteFailures.resume();
  expect(asked(pr)).toEqual([]);
});

// ADR 0229 決定1
it("失敗中の PR がまだ読まれるかを調べられなくても、tick は落ちない", async () => {
  const pr = await queuedPr("github-failure-watch-throws");
  pr.github.scriptUnreadable(1);
  failPrepare(pr.db, "SELECT t.id, t.pr_number FROM tasks t WHERE t.pr_number IS NOT NULL", new Error("disk I/O error"));

  await expect(pr.landing.tick("auto_merge")).resolves.toBeUndefined();

  expect(logged).toHaveBeenCalledWith(expect.stringContaining("failing GitHub calls"), expect.objectContaining({ message: "disk I/O error" }));
});
