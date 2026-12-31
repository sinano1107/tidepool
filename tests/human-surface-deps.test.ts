import { renameSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { type GitHubAuth, RemoteSideError } from "../src/github-auth.js";
import { registerQuarantine } from "../src/quarantine.js";
import { decomposeTask, getTask, pickupTask, poseProbe, type RegisterTaskInput, registerResolver, registerTask } from "../src/tasks.js";
import {
  answerQuestionViaWebui,
  api,
  auditorRcaOn,
  type BootOptions,
  bootTidepool,
  checkoutOf,
  checkoutTaskBranch,
  commitWork,
  completeIntegrationReviews,
  completeOnTaskBranch,
  completeViaMcp,
  defaultingTo,
  failureQuestion,
  GIT_FIXTURE_TEST_TIMEOUT,
  HUMAN_WEBUI,
  HUMAN_WORK_COMPLETION,
  makeIssueWorkspace,
  makeLandingWorkspace,
  makeWorkspace,
  markPickedUp,
  POSED_HEAD,
  poseAccepted,
  questions,
  queueWork,
  registerWork,
  seedTaskBranch,
  servedQuarantineQuestion,
  settleReviews,
  type Tidepool,
} from "./harness.js";

/** 人間面の依存(ADR 0525 決定7)が HTTP から人間の扉へ届くこと。扉がその依存で何をするかは domain 層のテストが言う。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const TEXT = { title: "a task", purpose: "p", completion_criteria: "c" };
const INTERVIEW = { type: "interview" as const, title: "interview", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic" as const, model: "claude-opus-5-6", effort: "high" }] };
const DEFAULTS = { workerId: "kipper", auditorName: "scallop", interviewerName: "urchin" };

const PROBE = { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" };
const QUARANTINED = { error: expect.stringContaining("while an open quarantine confirmation stands over this subtree's resource") };

const register = (input: RegisterTaskInput) => registerTask(t.db, input, t.clock.now(), ...HUMAN_WEBUI);
const post = (path: string, body: object = {}) => api(t.baseUrl, "POST", `/api/tasks${path}`, body);
/** 出題を終えて受験者を待つ Interview の root(retry の対象)。 */
function posedInterview() {
  const root = register(INTERVIEW);
  poseAccepted(t.db, root, PROBE, "auditor", t.clock.now(), "worker", POSED_HEAD);
  return root;
}
/** 登録も Edit も pickup させない盤面。 */
async function bootPaused(options: BootOptions = {}) {
  t = await bootTidepool(options);
  expect((await api(t.baseUrl, "POST", "/api/pause", { paused: true })).status).toBe(200);
}

it("登録・Edit・cancel の応答は、空の assignee を work は既定 agent、review は Auditor、interview は Interviewer で示す", async () => {
  await bootPaused(DEFAULTS);
  const seen = [];
  for (const input of [{ type: "work", ...TEXT }, { type: "review", ...TEXT }, INTERVIEW]) {
    const registered = await post("", input);
    const id = registered.json.id;
    const edited = await api(t.baseUrl, "PATCH", `/api/tasks/${id}`, { title: "renamed" });
    const cancelled = await post(`/${id}/cancel`);
    seen.push([registered, edited, cancelled].map(({ json }) => json.assignee));
  }
  expect(seen).toEqual([["kipper", "kipper", "kipper"], ["scallop", "scallop", "scallop"], ["urchin", "urchin", "urchin"]]);
});

it("「別の workspace に置く」と retry の応答も、空の assignee を同じ既定で示す", async () => {
  await bootPaused(DEFAULTS);
  const placed = await post(`/${register({ type: "work", ...TEXT, assignee: "human" }).id}/place`, { reason: "r", ...TEXT, workspace: "elsewhere" });
  const retried = await post(`/${posedInterview().id}/retry`);
  expect([placed, retried].map(({ json }) => json.assignee)).toEqual(["kipper", "urchin"]);
});

it("「別の workspace に置く」は registry に無い agent を、「別の workspace に置く」と Edit は work を組み込みに解決される agent へ渡すことを、400 で拒む", async () => {
  const workspace = await makeWorkspace("home");
  await bootPaused({ workspace, agentRegistered: (name) => name !== "nobody", resolvesToBuiltIn: (name) => name === "fugu" });
  const { id } = register({ type: "work", ...TEXT, assignee: "human" });
  const place = (assignee: string) => post(`/${id}/place`, { reason: "r", ...TEXT, workspace: "home", assignee });
  const builtIn = { status: 400, json: { error: expect.stringContaining("fugu") } };
  expect(await place("nobody")).toEqual({ status: 400, json: { error: "unknown agent: nobody" } });
  expect(await place("fugu")).toEqual(builtIn);
  expect(await api(t.baseUrl, "PATCH", `/api/tasks/${id}`, { assignee: "fugu" })).toEqual(builtIn);
});

it("「別の workspace に置く」・cancel・retry は pickup の契機になる", async () => {
  for (const act of [
    () => post(`/${register({ type: "work", ...TEXT, assignee: "human" }).id}/place`, { reason: "r", ...TEXT, workspace: "elsewhere", assignee: "human" }),
    () => post(`/${register({ type: "work", ...TEXT, assignee: "human" }).id}/cancel`),
    () => post(`/${posedInterview().id}/retry`),
  ]) {
    t = await bootTidepool();
    const waiting = queueWork(t, "waiting");
    expect((await act()).status).toBeLessThan(300);
    await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([waiting.id]));
    await t.stop();
  }
});

/** 書く先の持ち主と、その merge back の解き手(todo)。 */
function ownerWithResolver() {
  const owner = register({ type: "work", ...TEXT });
  const resolver = registerResolver(t.db, owner, { mark: { target: `task/${owner.id}`, counterpart: `refs/heads/task/${owner.id}-carried` }, conflicted: ["a.txt"], prNumber: null }, t.clock.now())!;
  return { owner, resolver };
}

it("Edit の人間担当への付け替えは、待っている解き手を倒して pickup の契機になる", async () => {
  t = await bootTidepool();
  const { owner, resolver } = ownerWithResolver();
  const waiting = queueWork(t, "waiting");

  expect((await api(t.baseUrl, "PATCH", `/api/tasks/${owner.id}`, { assignee: "human" })).status).toBe(200);

  expect((await api(t.baseUrl, "GET", `/api/tasks/${resolver.id}`)).json.status).toBe("cancelled");
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([waiting.id]));
});

// 止める口が届いていれば、slot を持たない session は「nothing running」で断られる。届かなければ「止められない」で断られる
it("Edit の付け替え・持ち主の cancel・持ち主を倒す回答が倒す走っている解き手は、盤面の停止の口で止める", async () => {
  t = await bootTidepool({ watchdog: { timeLimits: {}, grace: 60_000 } });
  const { owner, resolver } = ownerWithResolver();
  const question = failureQuestion(t.db, owner.id, t.clock.now());
  pickupTask(t.db, resolver, "deckhand", t.clock.now());
  const refusal = { error: `cannot stop task ${resolver.id}: nothing running` };

  expect(await api(t.baseUrl, "PATCH", `/api/tasks/${owner.id}`, { assignee: "human" })).toEqual({ status: 400, json: refusal });
  expect(await post(`/${question.id}/answer`, { answers: ["abandon"] })).toEqual({ status: 409, json: refusal });
  answerQuestionViaWebui(t.db, getTask(t.db, question.id)!, ["retry"], t.clock.now());
  expect(await post(`/${owner.id}/cancel`)).toEqual({ status: 400, json: refusal });
});

it("盤面の外で閉じた PR の根に塞がれた盤面名義の付帯子の cancel は、registry が解決した workspace で塞がれているかを読む", async () => {
  const workspace = await makeWorkspace("registered");
  await bootPaused({ resolveWorkspace: defaultingTo(workspace) });
  const root = register({ type: "work", ...TEXT });
  checkoutTaskBranch(t.db, workspace, root.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  completeOnTaskBranch(t.db, root, "deckhand", t.clock.now());
  const rca = auditorRcaOn(t.db, root, t.clock.now());
  expect((await post(`/${rca.id}/cancel`)).status).toBe(400);
  appendEvent(t.db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_close_observed", pr_number: 1 }, at: t.clock.now() });
  expect((await post(`/${rca.id}/cancel`)).status).toBe(200);
});

it("PR への merge 回答は、手元に無い head を盤面の GitHub 身元で取る", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  let answering = false;
  const ensureToken = async () => {
    if (answering) throw new Error("no token");
  };
  t = await bootTidepool({
    workspace,
    githubAuth: { ensureToken, env: () => process.env } as unknown as GitHubAuth,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship it");
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "ready\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  t.github.scriptCiStatus("success");
  const [question] = await questions(t);
  // 手元に無い head は、比べる前に盤面の身元で取る
  t.github.scriptHead(1, "f".repeat(40));
  answering = true;
  expect(await post(`/${question.id}/answer`, { answers: ["merge"] })).toEqual({ status: 409, json: { error: expect.stringContaining("no token") } });
  expect(t.github.merged).toEqual([]);
});

it("宛先の question への回答は、盤面の registry の候補と門で照らす", async () => {
  const resolvesToBuiltIn = (name: string) => name === "kani";
  await bootPaused({
    agentRegistered: () => true,
    resolvesToBuiltIn,
    registryCandidates: { assignees: ["deckhand", "kani"], builtIns: ["kani"], workspaces: [], icons: {} },
  });
  const work = register({ type: "work", ...TEXT });
  markPickedUp(t.db, work.id, t.clock.now(), "kani");
  decomposeTask(t.db, work, { reason: "split", children: [TEXT] }, "kani", t.clock.now(), undefined, undefined, "worker", { agentRegistered: () => true, resolvesToBuiltIn });
  const [question] = await questions(t);
  const answer = (name: string) => post(`/${question.id}/answer`, { answers: [name] });
  expect(await answer("kani")).toEqual({ status: 409, json: { error: expect.stringContaining("built-in agent") } });
  expect(await answer("nobody-registered")).toEqual({ status: 409, json: { error: expect.stringContaining("nobody-registered") } });
  expect((await answer("deckhand")).status).toBe(200);
});

it("壊れた probe の question への retry の回答は、既定 agent が走らせられない対象を拒む", async () => {
  await bootPaused({ ...DEFAULTS, taskExecutionCandidates: () => [] });
  const question = register({ type: "question", ...TEXT, parent_id: posedInterview().id, question: [{ title: "next", options: ["retry", "abandon"], recommendation: "retry" }], question_kind: { kind: "broken_probe", reason: "it broke" } });
  expect(await post(`/${question.id}/answer`, { answers: ["retry"] })).toEqual({ status: 409, json: { error: expect.stringContaining("cannot run as kipper") } });
});

it("保護ブランチへの merge 回答は、盤面の固定点と重なる workspace を停止する", async () => {
  const workspace = await makeWorkspace("home");
  await bootPaused({ workspace, boardState: { paths: [{ label: "board home (TIDEPOOL_HOME)", path: workspace.path }], listWorkspaces: () => [] } });
  const root = register({ type: "work", ...TEXT });
  checkoutTaskBranch(t.db, workspace, root.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  completeOnTaskBranch(t.db, root, "deckhand", t.clock.now());
  settleReviews(t.db, t.clock.now());
  const question = register({ type: "question", ...TEXT, question: [{ title: "land it", options: ["merge", "hold"], recommendation: "merge" }], question_kind: { kind: "local_merge", task_id: root.id, tip: null } });
  expect((await post(`/${question.id}/answer`, { answers: ["merge"] })).status).toBe(409);
  expect((await servedQuarantineQuestion(t, "workspace", "home")).purpose).toContain("board home (TIDEPOOL_HOME)");
});

it("完了の扉は、registry に無い reviewer の指名を拒む", async () => {
  const workspace = await makeWorkspace("home");
  await bootPaused({ workspace, agentRegistered: (name) => name !== "nobody" });
  const { id } = register({ type: "work", ...TEXT, assignee: "human" });
  seedTaskBranch(t.db, workspace, id);
  expect(await post(`/${id}/complete`, { ...HUMAN_WORK_COMPLETION, review_by: ["nobody"] })).toEqual({ status: 409, json: { error: "unknown agent: nobody" } });
});

it("issue へのコメントは、registry が解決した workspace の repo へ書く", async () => {
  const { workspace } = await makeIssueWorkspace("registered");
  t = await bootTidepool({ resolveWorkspace: defaultingTo(workspace) });
  t.github.scriptIssue(49, { title: "an issue", body: "b", comments: [] });
  expect((await api(t.baseUrl, "POST", "/api/issue-comments", { workspace: "registered", github_issue_number: 49, body: "approved" })).status).toBe(201);
});

it("cancel と retry は、既定の workspace の停止が開いている間、拒む", async () => {
  await bootPaused({ workspace: await makeWorkspace("home") });
  const task = register({ type: "work", ...TEXT });
  const root = posedInterview();
  registerQuarantine(t.db, "workspace", "home", "it broke", t.clock.now());
  expect(await post(`/${task.id}/cancel`)).toEqual({ status: 400, json: QUARANTINED });
  expect(await post(`/${root.id}/retry`)).toEqual({ status: 409, json: QUARANTINED });
});

// 出題は受理前 —— 監査の review も倒れるので、Auditor と Interviewer のどちらの停止も当たる
it.each(["scallop", "urchin"])("retry は、盤面の resolver が空の assignee の行き先 %s に写した停止が開いている間、拒む", async (stopped) => {
  await bootPaused({ ...DEFAULTS, quarantineResolvers: { providerAuth: () => [stopped] } });
  const root = register(INTERVIEW);
  poseProbe(t.db, root, PROBE, "auditor", t.clock.now(), "worker", POSED_HEAD);
  registerQuarantine(t.db, "providerAuth", "moonshot", "logged out", t.clock.now());
  expect(await post(`/${root.id}/retry`)).toEqual({ status: 409, json: QUARANTINED });
});

const HUMAN_WORK_DOORS = ["start-work", "take-in", "complete"] as const;
/** registry だけが知る remote 正本つきの workspace と、着手済みの人間担当の work。 */
async function startedWork(options: Omit<BootOptions, "resolveWorkspace">, repo?: string) {
  const { workspace } = await makeIssueWorkspace("registered", repo);
  await bootPaused({ ...options, resolveWorkspace: defaultingTo(workspace) });
  const task = register({ type: "work", ...TEXT, assignee: "human" });
  seedTaskBranch(t.db, workspace, task.id);
  return { workspace, task };
}
const workspaceStop = async () => (await servedQuarantineQuestion(t, "workspace", "registered")).purpose;

it("人間担当の work の扉は、registry が解決した workspace を盤面の GitHub 身元で準備する", async () => {
  const ensureToken = vi.fn(async () => {});
  const { task } = await startedWork({ githubAuth: { ensureToken, env: () => process.env } as unknown as GitHubAuth });
  for (const door of HUMAN_WORK_DOORS) {
    ensureToken.mockClear();
    const { status, json } = await post(`/${task.id}/${door}`, door === "complete" ? HUMAN_WORK_COMPLETION : {});
    if (door === "start-work") commitWork(json.path, "one.txt", "one\n");
    expect([door, status]).toEqual([door, 200]);
    expect(ensureToken).toHaveBeenCalled();
  }
});

// ADR 0553 決定3
it.each([
  ["盤面が token を求めた GitHub の repo", "https://github.com/acme/registered.git", ["the token broker is unreachable", "/installations/new"]],
  ["GitHub でない remote", undefined, ["does not appear to be a git repository"]],
])("人間担当の work の扉の準備が%sに届かなければ、理由と修復案内を言って拒み、停止も question も残さず、remote が戻ればやり直しが通る", async (_, repo, reasons) => {
  let down = false;
  const ensureToken = async () => {
    if (down && repo) throw new RemoteSideError("the token broker is unreachable");
  };
  const { workspace, task } = await startedWork({ githubAuth: { ensureToken, env: () => process.env } as unknown as GitHubAuth }, repo);
  if (repo) t.github.scriptUnreachable("acme/registered");
  const setDown = (next: boolean) => {
    down = next;
    if (!repo) renameSync(next ? workspace.repo! : `${workspace.repo}-away`, next ? `${workspace.repo}-away` : workspace.repo!);
  };

  for (const door of HUMAN_WORK_DOORS) {
    const enter = () => post(`/${task.id}/${door}`, door === "complete" ? HUMAN_WORK_COMPLETION : {});
    setDown(true);
    const refusal = await enter();
    expect([door, refusal.status]).toEqual([door, 409]);
    expect(refusal.json.error).toMatch(new RegExp(`^cannot ${door.replace("-", " ")}: `));
    for (const reason of reasons) expect(refusal.json.error).toContain(reason);
    expect(await questions(t)).toEqual([]);

    setDown(false);
    const { status, json } = await enter();
    expect([door, status]).toEqual([door, 200]);
    if (door === "start-work") commitWork(json.path, "one.txt", "one\n");
  }
});

it.each(HUMAN_WORK_DOORS)("%s は、盤面の固定点と重なる workspace を停止する", async (door) => {
  const paths: { label: string; path: string }[] = [];
  const { workspace, task } = await startedWork({ boardState: { paths, listWorkspaces: () => [] } });
  paths.push({ label: "board home (TIDEPOOL_HOME)", path: workspace.path });
  expect((await post(`/${task.id}/${door}`, door === "complete" ? HUMAN_WORK_COMPLETION : {})).status).toBe(409);
  expect(await workspaceStop()).toContain("board home (TIDEPOOL_HOME)");
});
