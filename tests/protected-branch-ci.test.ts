import { beforeEach, expect, it, vi } from "vitest";
import { GhVersionError } from "../src/gh-cli-version.js";
import { type PrCheck, RunRerunRefusedError } from "../src/github.js";
import { createLanding } from "../src/landing.js";
import { createProtectedBranchCiWatch } from "../src/protected-branch-ci.js";
import { registerQuarantine } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { cancelTaskDirectly, getTask, listBoard } from "../src/tasks.js";
import { DeclaredRepoMismatchError, UnknownWorkspaceError, type WorkspaceConfig, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { FakeGitHubClient } from "./fakes.js";
import { completeOnTaskBranch, settleReviews } from "./harness.js";
import { boardEvents, landingWork, openBoard, settle } from "./landing-fixture.js";

// ADR 0535: 盤面は保護ブランチの CI を10分ごとに読み、赤ければ失敗したジョブを1回再実行し、それでも赤なら確認 question 1枚で知らせる。
// domain 層の釘(ADR 0107): 見張りの口(`tick` / `recheck`)を撃ち、GitHub の fake への呼び出しと盤面の question を読む。

const [NEW, OLD, OLDER] = ["c", "b", "a"].map((digit) => digit.repeat(40)) as [string, string, string];
const RUN = "201";

const reef = (over: Partial<WorkspaceConfig> = {}): WorkspaceConfig => ({ name: "reef", path: "/reef", repo: "https://github.com/acme/reef.git", ...over });
/** 保護ブランチの commit 1つ —— `verdict` を渡さなければ check も status も無い。 */
const commit = (sha: string, verdict?: string | null, check: Partial<PrCheck> = { runId: RUN }) => ({
  sha, checks: verdict === undefined ? [] : [{ name: "test (ubuntu)", verdict, ...check }],
});

/** `workspaces` を宣言した盤面と、その見張り。宣言は `declared` を書き換えて動かす。`start` は同じ DB と GitHub の上で起動し直した盤面を組む。 */
async function board(...workspaces: WorkspaceConfig[]) {
  const { db, clock } = await openBoard();
  const declared = new Map((workspaces.length === 0 ? [reef()] : workspaces).map((workspace) => [workspace.name, workspace]));
  const resolveWorkspace = (name: string | null) => {
    const found = declared.get(name ?? "reef");
    if (!found) throw new UnknownWorkspaceError(name ?? "reef");
    return found;
  };
  const github = new FakeGitHubClient();
  const start = () => {
    const landing = createLanding({ defaultAgentName: "tako", db, clock, github, resolveWorkspace });
    return { landing, watch: createProtectedBranchCiWatch({ db, clock, github, resolveWorkspace, landing }) };
  };
  return { db, clock, github, declared, start, ...start() };
}
type Board = Awaited<ReturnType<typeof board>>;

/** `reef` に未決着の task があり、保護ブランチの先端が run 201 で落ちている盤面。 */
async function redBoard() {
  const b = await board();
  const task = landingWork(b.db, b.clock, "reef");
  b.github.scriptProtectedBranchCommits([commit(NEW, "FAILURE"), commit(OLD, "SUCCESS")]);
  return { ...b, task };
}

const ciQuestions = ({ db }: Pick<Board, "db">) =>
  listBoard(db).filter((task) => task.question_quarantine_kind === "protectedBranchCi" && task.status === "todo");

/** 再実行の後も赤いと読ませ、立った question を返す。 */
async function confirmRed(b: Board) {
  b.github.scriptProtectedBranchCommits([commit(NEW, "FAILURE"), commit(OLD, "SUCCESS")]);
  await b.watch.tick();
  await b.watch.tick();
  const [question] = ciQuestions(b);
  expect(question).toBeDefined();
  return question!;
}

/** 解けるまで呼び出しを待たせる口と、それを解く手。 */
function gate() {
  let open = () => {};
  const held = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { held, open: () => open() };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

it("PR が無くても、未決着の task がある workspace の保護ブランチが赤ければ失敗したジョブを1回だけ再実行し、まだ赤なら question を1枚立てる", async () => {
  const b = await redBoard();

  await b.watch.tick();
  expect(b.github.failedJobReruns).toEqual([RUN]);
  expect(ciQuestions(b)).toEqual([]);

  // 再実行が走っている間は赤と読まない
  b.github.scriptProtectedBranchCommits([commit(NEW, null), commit(OLD, "SUCCESS")]);
  await b.watch.tick();
  expect(ciQuestions(b)).toEqual([]);

  b.github.scriptProtectedBranchCommits([commit(NEW, "FAILURE"), commit(OLD, "SUCCESS")]);
  await b.watch.tick();
  await b.watch.tick();

  expect(b.github.failedJobReruns).toEqual([RUN]);
  const [question, ...rest] = ciQuestions(b);
  expect(rest).toEqual([]);
  expect(question!.title).toBe("CI on main of workspace reef is red");
  for (const said of [NEW, `- test (ubuntu): https://github.com/acme/reef/actions/runs/${RUN}`, "does not repair", "closes without an answer"]) {
    expect(question!.purpose).toContain(said);
  }
});

it("再実行で緑になれば question は立たない", async () => {
  const b = await redBoard();
  await b.watch.tick();

  b.github.scriptProtectedBranchCommits([commit(NEW, "SUCCESS")]);
  await b.watch.tick();

  expect(ciQuestions(b)).toEqual([]);
  expect(b.github.failedJobReruns).toEqual([RUN]);
});

it("起動し直した盤面も、赤を理由に同じ run を再実行し直さず、まだ赤なら question を立てる", async () => {
  const b = await redBoard();
  await b.watch.tick();

  await b.start().watch.tick();

  expect(b.github.failedJobReruns).toEqual([RUN]);
  expect(ciQuestions(b)).toHaveLength(1);
});

it("人間か PR の経路がもう再実行した run は済んだと数え、再実行せずに question を立てる", async () => {
  const b = await redBoard();
  b.github.scriptRunAttempts({ [RUN]: 2 });

  await b.watch.tick();

  expect(b.github.failedJobReruns).toEqual([]);
  expect(ciQuestions(b)).toHaveLength(1);
});

it.each([
  ["Actions の外の赤い status", "FAILURE", {}, "- test (ubuntu)"],
  ["承認待ちの workflow", "ACTION_REQUIRED", { runId: RUN }, `- test (ubuntu): https://github.com/acme/reef/actions/runs/${RUN}`],
] as const)("%sは再実行できないので、その時点で question を立てる", async (_, verdict, check, line) => {
  const b = await redBoard();
  b.github.scriptProtectedBranchCommits([commit(NEW, verdict, check)]);

  await b.watch.tick();

  expect(b.github.failedJobReruns).toEqual([]);
  expect(ciQuestions(b).map(({ purpose }) => purpose.split("\n"))).toEqual([expect.arrayContaining([line])]);
});

it("GitHub が再実行を断った run があれば、その時点で question を立てる", async () => {
  const b = await redBoard();
  b.github.scriptRerunFailures({ [RUN]: new RunRerunRefusedError(RUN, "created over a month ago") });

  await b.watch.tick();

  expect(ciQuestions(b)).toHaveLength(1);
});

it("再実行の呼び出しが届かなかっただけなら断ったと数えず、次の回が撃ち直す", async () => {
  const b = await redBoard();
  b.github.scriptRerunFailures({ [RUN]: new Error("HTTP 502: Bad Gateway") });
  await b.watch.tick();
  expect(ciQuestions(b)).toEqual([]);

  b.github.scriptRerunFailures({});
  await b.watch.tick();

  expect(b.github.failedJobReruns).toEqual([RUN, RUN]);
  expect(ciQuestions(b)).toEqual([]);
});

// run ごとの attempt の読みは、ほかの run と、再実行できない赤の知らせを止めない
const BAD_GATEWAY = new Error("HTTP 502: Bad Gateway");
const failing = (name: string, check: Partial<PrCheck>): PrCheck => ({ name, verdict: "FAILURE", ...check });

it.each<[string, PrCheck, number]>([
  ["Actions の外の赤い status", failing("external", {}), 1],
  ["承認待ちの workflow", failing("approval", { runId: "202", verdict: "ACTION_REQUIRED" }), 1],
  ["もう再実行した run の赤", failing("rerun", { runId: "203" }), 2],
])("ある run の attempt を読めなくても、%sは question で知らせ、まだ再実行していない run は1回だけ再実行し、読めなかった run は次の回が読み直す", async (_, sibling, attempt) => {
  const b = await redBoard();
  b.github.scriptProtectedBranchCommits([{ sha: NEW, checks: [failing("unread", { runId: RUN }), failing("fresh", { runId: "204" }), sibling] }]);
  b.github.scriptRunAttempts({ [RUN]: BAD_GATEWAY, "203": attempt });

  await b.watch.tick();
  await b.watch.tick();
  expect(b.github.failedJobReruns).toEqual(["204"]);
  expect(ciQuestions(b)).toHaveLength(1);

  b.github.scriptRunAttempts({ [RUN]: 1 });
  await b.watch.tick();
  expect(b.github.failedJobReruns).toEqual(["204", RUN]);
  expect(ciQuestions(b)).toHaveLength(1);
});

it("attempt を読めなかっただけの run は断られたと数えず、GitHub にもう無い run はその時点で question にする", async () => {
  const b = await redBoard();
  b.github.scriptRunAttempts({ [RUN]: BAD_GATEWAY });
  await b.watch.tick();
  expect(ciQuestions(b)).toEqual([]);

  b.github.scriptRunAttempts({ [RUN]: new RunRerunRefusedError(RUN, "HTTP 404: Not Found") });
  await b.watch.tick();

  expect(b.github.failedJobReruns).toEqual([]);
  expect(ciQuestions(b)).toHaveLength(1);
});

it("前の回が走っている間の回は何もしない", async () => {
  const b = await redBoard();
  const { held, open } = gate();
  b.github.scriptRerunGate(held);
  const first = b.watch.tick();
  await b.watch.tick();
  open();
  await first;

  expect(b.github.failedJobReruns).toEqual([RUN]);
});

it.each([
  ["実行中", null],
  ["cancel", "CANCELLED"],
  ["未報告", undefined],
])("先端が%sなら、その前の結果の出た commit で判定する", async (_, verdict) => {
  const b = await redBoard();
  b.github.scriptProtectedBranchCommits([commit(NEW, verdict, { runId: "202" }), commit(OLD, "FAILURE"), commit(OLDER, "SUCCESS")]);

  await b.watch.tick();
  await b.watch.tick();

  expect(b.github.failedJobReruns).toEqual([RUN]);
  expect(ciQuestions(b).map(({ purpose }) => purpose)).toEqual([expect.stringContaining(OLD)]);
});

it("結果の出た commit が無い間は、question を立ても閉じもしない", async () => {
  const b = await redBoard();
  const undecided = [commit(NEW, null), commit(OLD, "CANCELLED"), commit(OLDER)];
  b.github.scriptProtectedBranchCommits(undecided);
  await b.watch.tick();
  expect(ciQuestions(b)).toEqual([]);

  await confirmRed(b);
  b.github.scriptProtectedBranchCommits(undecided);
  await b.watch.tick();
  expect(ciQuestions(b)).toHaveLength(1);
});

it.each([
  ["赤と知らせた commit", [commit(NEW, "SUCCESS"), commit(OLD, "FAILURE")]],
  ["それより後の commit", [commit("d".repeat(40), "SUCCESS"), commit(NEW, "FAILURE")]],
])("%sが緑になると、question は回答なしで閉じる", async (_, commits) => {
  const b = await redBoard();
  const question = await confirmRed(b);

  b.github.scriptProtectedBranchCommits(commits);
  await b.watch.tick();

  expect(ciQuestions(b)).toEqual([]);
  expect(boardEvents(b.db, question.id, "quarantine_released")).toHaveLength(1);
});

it("赤と知らせた commit が走り直している間、それより前の commit の緑では閉じない", async () => {
  const b = await redBoard();
  await confirmRed(b);

  b.github.scriptProtectedBranchCommits([commit(NEW, null), commit(OLD, "SUCCESS")]);
  await b.watch.tick();

  expect(ciQuestions(b)).toHaveLength(1);
});

it("question が開いている workspace は、task が無くなっても読み続けて、緑で閉じる", async () => {
  const b = await redBoard();
  await confirmRed(b);
  cancelTaskDirectly(b.db, b.task, null, b.clock.now(), { quarantined: [] }, "webui");

  b.github.scriptProtectedBranchCommits([commit(NEW, "SUCCESS")]);
  await b.watch.tick();

  expect(ciQuestions(b)).toEqual([]);
});

it.each<[string, (b: Board) => void]>([
  ["repo の変更", (b) => b.declared.set("reef", reef({ repo: "https://github.com/acme/moved.git" }))],
  ["保護ブランチの変更", (b) => b.declared.set("reef", reef({ branch: "trunk" }))],
  ["repo の宣言を外したこと", (b) => b.declared.set("reef", reef({ repo: undefined }))],
  ["registry から名前が消えたこと", (b) => b.declared.delete("reef")],
])("%sで、question は回答なしで閉じる", async (_, change) => {
  const b = await redBoard();
  const question = await confirmRed(b);

  change(b);
  b.github.scriptProtectedBranchCommits([]);
  await b.watch.tick();

  expect(ciQuestions(b)).toEqual([]);
  expect(boardEvents(b.db, question.id, "quarantine_released")).toHaveLength(1);
});

it("CI を読む間に workspace が消えたら、question を立てない", async () => {
  const b = await redBoard();
  b.github.scriptRunAttempts({ [RUN]: 2 });
  const { held, open } = gate();
  b.github.scriptCommitChecksGate(held);
  const tick = b.watch.tick();
  await settle();
  b.declared.delete("reef");
  open();
  await tick;

  expect(ciQuestions(b)).toEqual([]);
});

it.each<[string, (b: Board) => void]>([
  ["task が無い workspace", () => {}],
  ["盤面の question だけが開いている既定の workspace", (b) => registerQuarantine(b.db, "pollFailure", null, "threw", b.clock.now())],
  ["GitHub と連携しない workspace の task", (b) => {
    b.declared.set("shore", { name: "shore", path: "/shore" });
    landingWork(b.db, b.clock, "shore");
  }],
  ["registry に無い名前の task", (b) => landingWork(b.db, b.clock, "drifted")],
])("%sでは、保護ブランチの CI を読まない", async (_, arrange) => {
  const b = await board();
  b.github.scriptProtectedBranchCommits([commit(NEW, "FAILURE")]);
  arrange(b);

  await b.watch.tick();

  expect(b.github.commitChecksReads).toEqual([]);
  expect(ciQuestions(b)).toEqual([]);
});

it("着地の終わっていない完了 task だけの workspace も読む", async () => {
  const b = await redBoard();
  completeOnTaskBranch(b.db, b.task, "worker", b.clock.now());
  expect(getTask(b.db, b.task.id)!.status).toBe("done");
  settleReviews(b.db, b.clock.now());

  await b.watch.tick();

  expect(b.github.failedJobReruns).toEqual([RUN]);
});

it("直近の commit に check も status も無い repo では何もしない", async () => {
  const b = await redBoard();
  b.github.scriptProtectedBranchCommits([commit(NEW), commit(OLD)]);

  await b.watch.tick();

  expect(b.github.failedJobReruns).toEqual([]);
  expect(ciQuestions(b)).toEqual([]);
});

it("1つの workspace の読みの失敗は、その workspace の状態を変えず、ほかの workspace を止めない", async () => {
  const b = await board(reef(), reef({ name: "cove", repo: "https://github.com/acme/cove.git" }));
  landingWork(b.db, b.clock, "reef");
  landingWork(b.db, b.clock, "cove");
  b.github.scriptRunAttempts({ [RUN]: 2 });
  b.github.scriptProtectedBranchCommits([commit(NEW, "FAILURE")]);
  const read = b.github.readCommitChecks.bind(b.github);
  vi.spyOn(b.github, "readCommitChecks").mockImplementation(async (ref, revisions) => {
    if (ref.workspace.name === "reef") throw new Error("HTTP 502: Bad Gateway");
    return read(ref, revisions);
  });

  await b.watch.tick();

  expect(ciQuestions(b).map(({ title }) => title)).toEqual(["CI on main of workspace cove is red"]);
});

// ADR 0549 決定3: これらの止まりは自分の question を既に持つので、log に出さない
const RAISED_STOPS = [
  ["registry の止まり", new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" })],
  ["gh の版の不一致", new GhVersionError("gh version mismatch")],
  ["覚えた repo との違い", new WorkspaceRepoMismatchError("remembered another repo")],
  ["repo の食い違い", new DeclaredRepoMismatchError("recorded another repo")],
] as const;

it.each([...RAISED_STOPS.map((stop) => [...stop, 0] as const), ["question の無い失敗", BAD_GATEWAY, 1] as const])("CI の読みが%sで落ちれば、question の無い失敗だけを log に出し、次の回が読み直す", async (_, failure, logs) => {
  const b = await redBoard();
  b.github.scriptCommitChecksFailure(failure);

  await b.watch.tick();

  expect(vi.mocked(console.error).mock.calls).toEqual(logs === 0 ? [] : [[expect.stringContaining("workspace reef's protected branch"), failure]]);
  expect(ciQuestions(b)).toEqual([]);
  b.github.scriptCommitChecksFailure(null);
  await b.watch.tick();
  expect(b.github.failedJobReruns).toEqual([RUN]);
});

it.each(RAISED_STOPS)("失敗したジョブの再実行が%sに当たれば、attempt の読みでも再実行の呼び出しでも log に出さず、断られたと数えず、次の回が撃ち直す", async (_, failure) => {
  const b = await redBoard();
  b.github.scriptRunAttempts({ [RUN]: failure });
  await b.watch.tick();
  expect(b.github.failedJobReruns).toEqual([]);

  b.github.scriptRunAttempts({ [RUN]: 1 });
  b.github.scriptRerunFailures({ [RUN]: failure });
  await b.watch.tick();
  await b.watch.tick();

  expect(b.github.failedJobReruns).toEqual([RUN, RUN]);
  expect(console.error).not.toHaveBeenCalled();
  expect(ciQuestions(b)).toEqual([]);
});

it("回答の検査は CI を読み直し、赤いままか結果待ちなら拒み、緑か、立てた時の宣言がもう無ければ通す", async () => {
  const b = await redBoard();
  const { question_quarantine_value: value } = await confirmRed(b);

  await expect(b.watch.recheck(value!)).rejects.toThrow(`CI on main is still red on commit ${NEW}`);
  b.github.scriptProtectedBranchCommits([commit(NEW, null), commit(OLD, "SUCCESS")]);
  await expect(b.watch.recheck(value!)).rejects.toThrow(`there is no green CI on main yet for commit ${NEW} or a later one`);
  expect(b.github.failedJobReruns).toEqual([RUN]);

  b.github.scriptProtectedBranchCommits([commit(NEW, "SUCCESS"), commit(OLD, "SUCCESS")]);
  await expect(b.watch.recheck(value!)).resolves.toBeUndefined();
  b.declared.delete("reef");
  await expect(b.watch.recheck(value!)).resolves.toBeUndefined();
});
