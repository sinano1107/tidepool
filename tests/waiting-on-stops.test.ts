import { beforeEach, expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { readQueue, readTask } from "../src/human-reads.js";
import { IssueContentCache } from "../src/issue-view.js";
import { openQuarantineQuestion, type QuarantineKind, registerAllotmentStop, registerQuarantine, workspaceContainmentValue } from "../src/quarantine.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { getTask, poseProbe, type RegisterTaskInput, registerTask } from "../src/tasks.js";
import { FakeClock, FakeGitHubClient } from "./fakes.js";
import { HUMAN_WEBUI, humanDecomposeTaskViaWebui, interviewExaminee, leaveBaseline, makeWorkspace, POSED_HEAD } from "./harness.js";

// 資源の停止と読めない GitHub で外れた行が、答える question を言う(ADR 0543 決定1・2)。2つの口に同じ一覧が出ることは human-reads.test.ts が言う(ADR 0107 決定3)。

let db: Db;
let clock: FakeClock;
let github: FakeGitHubClient;
let deps: Parameters<typeof readQueue>[0];
beforeEach(() => {
  db = openDb(":memory:");
  clock = new FakeClock();
  github = new FakeGitHubClient();
  deps = {
    db,
    clock,
    github,
    workspace: { name: "reef", path: "/reef", repo: "https://github.com/acme/widget.git" },
    defaultAgentName: "kipper",
    auditorName: "scallop",
    interviewerName: "urchin",
    issueContent: new IssueContentCache(db),
    queueFailuresJson: () => ({}),
    reclaim: { pendingReclaim: () => undefined },
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
  };
});

const work = (more: Partial<RegisterTaskInput> = {}) =>
  registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", ...more }, clock.now(), ...HUMAN_WEBUI);
/** setup: Quarantine を開き、その question の id を返す。 */
const stop = (kind: QuarantineKind, value: string | null): string => {
  registerQuarantine(db, kind, value, "broken", clock.now());
  return openQuarantineQuestion(db, kind, value)!.id;
};
const queued = async ({ id }: { id: string }) => {
  const { status, waiting_on } = (await readQueue(deps, {})).tasks.find((row) => row.id === id)!;
  return { status, waiting_on };
};
const detail = async ({ id }: { id: string }) => {
  const { status, waiting_on } = await readTask(deps, getTask(db, id)!, {});
  return { status, waiting_on };
};
const RUNS = { status: "todo", waiting_on: undefined };

it("止まった workspace の行は、既定に落ちる行も、その question と workspace の名前をキューでも詳細でも言う。別の workspace の行は todo のまま", async () => {
  const [named, unnamed, elsewhere] = [work({ workspace: "reef" }), work(), work({ workspace: "lagoon" })];
  const waiting_on = [{ kind: "question", question_id: stop("workspace", "reef"), quarantine: "workspace", workspace: "reef" }];

  for (const row of [named, unnamed]) {
    expect(await queued(row)).toEqual({ status: "skipped", waiting_on });
    expect(await detail(row)).toEqual({ status: "todo", waiting_on });
  }
  expect(await queued(elsewhere)).toEqual(RUNS);
});

it("止まった agent の行は、その名前へ解決される行だけが question と agent の名前を言う", async () => {
  const kipper = work();
  const review = work({ type: "review" });
  const other = work({ assignee: "deckhand" });
  const by = (question_id: string, agent: string) => [{ kind: "question", question_id, quarantine: "agent", agent }];

  const kipperStop = stop("agent", "kipper");
  expect(await queued(kipper)).toEqual({ status: "skipped", waiting_on: by(kipperStop, "kipper") });
  expect(await queued(review)).toEqual(RUNS);
  const scallopStop = stop("agent", "scallop");
  expect(await queued(review)).toEqual({ status: "skipped", waiting_on: by(scallopStop, "scallop") });
  expect(await queued(other)).toEqual(RUNS);
});

it("skill の注入の停止は、その agent と workspace の組の行だけが両方の名前を言う", async () => {
  const pair = work({ workspace: "lagoon", assignee: "deckhand" });
  const others = [work({ workspace: "reef", assignee: "deckhand" }), work({ workspace: "lagoon" })];
  const question_id = stop("skillInjection", JSON.stringify(["deckhand", "lagoon"]));

  expect(await queued(pair)).toEqual({ status: "skipped", waiting_on: [{ kind: "question", question_id, quarantine: "skillInjection", agent: "deckhand", workspace: "lagoon" }] });
  for (const row of others) expect(await queued(row)).toEqual(RUNS);
});

it("不正な宣言の停止は、Interview の root・監査・受験者の行も外して組を言う。skill の注入の停止は、その3つを外さない(ADR 0453 決定5、ADR 0448 決定7・8)", async () => {
  const interview = () =>
    registerTask(db, { type: "interview", title: "i", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-6", effort: "high" }] }, clock.now(), ...HUMAN_WEBUI);
  const audit = poseProbe(db, interview(), { title: "p", probe: "solve it", completion_criteria: "solved", rubric: "correct" }, "urchin", clock.now(), "worker", POSED_HEAD);

  for (const [agent, row] of [["urchin", interview()], ["scallop", audit], ["kipper", interviewExaminee(db, clock.now())]] as const) {
    const pair = JSON.stringify([agent, "reef"]);
    stop("skillInjection", pair);
    expect(await queued(row)).toEqual(RUNS);
    const question_id = stop("workspaceDeclaration", pair);
    expect(await queued(row)).toEqual({ status: "skipped", waiting_on: [{ kind: "question", question_id, quarantine: "workspaceDeclaration", agent, workspace: "reef" }] });
  }
});

it("取り分の停止は、当たった session の task だけがどの量かを言い、ほかの行は todo のまま。Board call の停止は、どの行にも出ない", async () => {
  const [hit, other] = [work(), work()];
  const { value } = registerAllotmentStop(db, { unit: "worker_session", resource: "memory", amount: 1, task_id: hit.id }, "The worker session", clock.now());
  const { id: question_id } = openQuarantineQuestion(db, "workerAllotment", value)!;

  expect(await queued(hit)).toEqual({ status: "skipped", waiting_on: [{ kind: "question", question_id, quarantine: "workerAllotment", resource: "memory" }] });
  expect(await queued(other)).toEqual(RUNS);

  db = deps.db = openDb(":memory:");
  const row = work();
  registerAllotmentStop(db, { unit: "board_call", resource: "memory", amount: 1 }, "A Board call", clock.now());
  expect(await queued(row)).toEqual(RUNS);
});

it("最初の撮りを待つ行は、待たせている別の workspace の停止と組の封じ込めの停止を、名前つきで全部言う。撮り終えた workspace の行は待たない", async () => {
  const [prod, lagoon] = [await makeWorkspace("prod"), await makeWorkspace("lagoon")];
  await leaveBaseline(db, prod);
  await leaveBaseline(db, lagoon);
  const fresh = work({ workspace: "reef" });
  const captured = work({ workspace: "lagoon" });
  const ofWorkspace = stop("workspace", "prod");
  const ofContainment = stop("workspaceContainment", workspaceContainmentValue("claude-code", "prod"));

  expect(await queued(fresh)).toEqual({
    status: "skipped",
    waiting_on: [
      { kind: "question", question_id: ofWorkspace, quarantine: "workspace", workspace: "prod" },
      { kind: "question", question_id: ofContainment, quarantine: "workspaceContainment", harness: "claude-code", workspace: "prod" },
    ],
  });
  expect(await queued(captured)).toEqual(RUNS);
});

it("子を待つ行と人間担当の行は、資源の停止を言わない(ADR 0543 決定9)", async () => {
  const parent = work({ workspace: "reef" });
  humanDecomposeTaskViaWebui(db, parent, { reason: "split", children: [{ title: "part", purpose: "p", completion_criteria: "c" }] }, clock.now());
  const byHand = work({ workspace: "reef", assignee: HUMAN_ACTOR_ID });
  stop("workspace", "reef");

  expect(await queued(parent)).toEqual({ status: "blocked", waiting_on: undefined });
  expect(await detail(byHand)).toEqual(RUNS);
});

const issueBacked = (number: number) =>
  registerTask(db, { type: "work", workspace: "reef", github_issue_number: number, issue_repo: "acme/widget" }, clock.now(), ...HUMAN_WEBUI);

it("issue の展開が失敗し続ける間、GitHub を読む行は GitHub を理由に持つ。question が立てばそれも言い、待てば消える理由より先に並ぶ。ほかの行は todo のまま", async () => {
  const [backed, ordinary] = [issueBacked(49), work()];
  github.scriptWaitingOn(49, [{ kind: "issue", repo: "acme/widget", number: 1 }]);
  await queued(backed);
  let question_id: string | null = null;
  const waited = () => ({ kind: "remote" as const, reason: "issue_read" as const, repo: "acme/widget", since: clock.now().toISOString(), cause: "down", question_id });
  deps.queueFailuresJson = () => ({ issueReads: [waited()] });
  const dependency = expect.objectContaining({ kind: "issue", number: 1 });

  expect(await queued(backed)).toEqual({ status: "skipped", waiting_on: [waited(), dependency] });
  expect(await queued(ordinary)).toEqual(RUNS);

  question_id = stop("remoteFailure", "acme/widget");
  expect(await queued(backed)).toEqual({ status: "skipped", waiting_on: [waited(), dependency] });

  // 失敗が続いていなければ、question が開いているだけでは外れない
  deps.queueFailuresJson = () => ({});
  expect(await queued(backed)).toEqual({ status: "skipped", waiting_on: [dependency] });
});

it("workspace の fetch が remote を待つ間、その場所を開く行は、既定に落ちる行も、その待ちをキューでも詳細でも言う。question が立てばそれも言う。別の workspace の行は todo のまま(ADR 0553 決定3)", async () => {
  const [named, unnamed, elsewhere] = [work({ workspace: "reef" }), work(), work({ workspace: "lagoon" })];
  const wait = (question_id: string | null) =>
    ({ kind: "remote" as const, reason: "workspace_fetch" as const, repo: "acme/widget", since: clock.now().toISOString(), cause: "down", question_id });

  for (const question_id of [null, stop("remoteFailure", "acme/widget")]) {
    deps.queueFailuresJson = () => ({ workspaceFetches: [{ scope: "place", name: "reef", by: wait(question_id) }] });
    for (const row of [named, unnamed]) {
      expect(await queued(row)).toEqual({ status: "skipped", waiting_on: [wait(question_id)] });
      expect(await detail(row)).toEqual({ status: "todo", waiting_on: [wait(question_id)] });
    }
    for (const read of [queued, detail]) expect(await read(elsewhere)).toEqual(RUNS);
  }
});

it("gh の版の question が開いている間、GitHub を読む行だけがその question を言う。同じ行に当たる停止も全部並ぶ", async () => {
  const [backed, ordinary] = [issueBacked(49), work({ workspace: "lagoon" })];
  const ghVersion = { kind: "question", question_id: stop("ghVersion", null), quarantine: "ghVersion" };
  expect(await queued(backed)).toEqual({ status: "skipped", waiting_on: [ghVersion] });
  expect(await queued(ordinary)).toEqual(RUNS);

  const workspace = { kind: "question", question_id: stop("workspace", "reef"), quarantine: "workspace", workspace: "reef" };
  const agent = { kind: "question", question_id: stop("agent", "kipper"), quarantine: "agent", agent: "kipper" };
  expect(await queued(backed)).toEqual({ status: "skipped", waiting_on: [workspace, agent, ghVersion] });
  expect(await detail(backed)).toEqual({ status: "todo", waiting_on: [workspace, agent, ghVersion] });
});
