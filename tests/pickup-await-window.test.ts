import { afterEach, describe, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import { IssueGoneError, type WaitingOn } from "../src/github.js";
import { logDecision, registerTask, type Task } from "../src/tasks.js";
import { awaitWindow, healthyOpenai } from "./fakes.js";
import { api, bootTidepool, defaultingTo, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, humanDecomposeTaskViaWebui, makeIssueWorkspace, makeWorkspace, questions, queueWork, seedTaskBranch, type Tidepool } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

it("a root workspace Edit during candidate checks defers its unstarted child's pickup (#3436)", async () => {
  const a = await makeWorkspace("edit-before-pickup-a");
  const b = await makeWorkspace("edit-before-pickup-b");
  const window = awaitWindow();
  let holdPick = false;
  t = await bootTidepool({
    workspace: a,
    resolveWorkspace: defaultingTo(a, b),
    registryAvailability: async () => {
      if (holdPick) await window.hold();
      return { available: true };
    },
  });
  const root = queueWork(t, "unstarted root", a.name);
  const [child] = humanDecomposeTaskViaWebui(t.db, root, {
    reason: "split the work",
    children: [{ title: "child", purpose: "p", completion_criteria: "c" }],
  }, t.clock.now());

  holdPick = true;
  const tick = t.clock.advance(HOUR);
  await window.entered;
  try {
    expect((await api(t.baseUrl, "PATCH", `/api/tasks/${root.id}`, { workspace: b.name })).status).toBe(200);
  } finally {
    window.open();
  }
  await tick;

  const events = (await api(t.baseUrl, "GET", `/api/tasks/${child!.id}/events`)).json;
  expect(events.some((event: { kind: string }) => event.kind === "task_picked_up")).toBe(false);

  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(t.worker.started).toEqual([expect.objectContaining({ id: child!.id, workspace: b.name })]));
});

// scheduler は head を選んでから issue 本文の取得を await する(issue #972)。その窓で人間の
// 扉が head を書き換えたら、scheduler は pickup を取りやめ、slot を空けたまま次の poll で選び直す
it.each([
  ["assignee を human に付け替えた", (id: string) => api(t.baseUrl, "PATCH", `/api/tasks/${id}`, { assignee: "human" })],
  ["直接 cancel した", (id: string) => api(t.baseUrl, "POST", `/api/tasks/${id}/cancel`, {})],
])("issue 本文の取得中に %s task は走らず、slot は次の task に空いたままになる(issue #972)", async (_, mutate) => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const head = registerTask(t.db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo }, t.clock.now(), ...HUMAN_WEBUI);
  t.github.scriptIssue(49, { title: "t", body: "b", comments: [] });
  let release!: () => void;
  t.github.scriptIssueGate(new Promise((r) => (release = r)));

  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(t.github.issueFetches.length).toBe(1));
  // 保留するのは scheduler の取得だけ —— 扉の応答が issue を live 表示する取得は通す
  t.github.scriptIssueGate(null);
  expect((await mutate(head.id)).status).toBe(200);
  release();
  await new Promise((r) => setImmediate(r));

  expect(t.worker.started).toEqual([]);

  const next = queueWork(t, "next");
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.id)).toEqual([next.id]);
});

// 実行設定と task_picked_up の帰属は選んだ head の assignee から決まる(issue #973)。窓の間に別の agent へ
// 付け替えられた head は旧 agent の設定で走らせず、次の poll が新しい agent で選び直す
it("issue 本文の取得中に assignee を別の agent へ付け替えた task は、次の poll で新しい agent の実行設定で走る(issue #973)", async () => {
  const providers: Record<string, string> = { "claude-agent": "anthropic", "codex-agent": "openai" };
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({
    workspace,
    openaiUsage: healthyOpenai,
    taskExecutionCandidates: (task) =>
      executionSettingsFor(t.db, { provider: [providers[task.assignee!]!] }, task),
  });
  const head = registerTask(
    t.db,
    { type: "work", workspace: "tidepool", github_issue_number: 49, assignee: "claude-agent", issue_repo },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
  t.github.scriptIssue(49, { title: "t", body: "b", comments: [] });
  let release!: () => void;
  t.github.scriptIssueGate(new Promise((r) => (release = r)));

  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(t.github.issueFetches.length).toBe(1));
  t.github.scriptIssueGate(null);
  expect((await api(t.baseUrl, "PATCH", `/api/tasks/${head.id}`, { assignee: "codex-agent" })).status).toBe(200);
  release();
  await new Promise((r) => setImmediate(r));

  expect(t.worker.started).toEqual([]);

  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.id)).toEqual([head.id]);
  expect(t.worker.startedSettings[0]!.provider).toBe("openai");
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${head.id}/events`)).json;
  expect(events.filter((e: any) => e.kind === "task_picked_up").map((e: any) => e.actor_id)).toEqual(["codex-agent"]);
});

// IssueGone の failure question は、行がまだ選んだ head のときだけ立つ(issue #973)。窓の間の人間の扉の決定は上書きしない
it.each([
  ["直接 cancel した", (id: string) => api(t.baseUrl, "POST", `/api/tasks/${id}/cancel`, {}), "cancelled"],
  ["assignee を human に付け替えた", (id: string) => api(t.baseUrl, "PATCH", `/api/tasks/${id}`, { assignee: "human" }), "todo"],
])("issue 本文の取得中に %s task には、issue が消えていても failure question が立たない(issue #973)", async (_, mutate, status) => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const head = registerTask(t.db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo }, t.clock.now(), ...HUMAN_WEBUI);
  t.github.scriptIssue(49, { title: "t", body: "b", comments: [] });
  let release!: () => void;
  t.github.scriptIssueGate(new Promise((r) => (release = r)));

  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(t.github.issueFetches.length).toBe(1));
  t.github.scriptIssueGate(null);
  expect((await mutate(head.id)).status).toBe(200);
  t.github.scriptIssueFailure(new IssueGoneError({ number: 49 }, "closed"));
  release();
  await new Promise((r) => setImmediate(r));

  expect((await api(t.baseUrl, "GET", `/api/tasks/${head.id}`)).json.status).toBe(status);
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json.filter((x: any) => x.parent_id === head.id)).toEqual([]);
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${head.id}/events`)).json;
  expect(events.some((e: any) => e.kind === "task_escalated")).toBe(false);
});

/** 登録の後に信頼できない書き手が本文を編集した issue(ADR 0451 決定6)。 */
const editedByStranger = { title: "t", body: "b", author: "stranger", editor: "stranger", lastEditedAt: "2026-12-02T00:00:00Z", comments: [], roles: { stranger: "read" } };
const openQuestions = async () => (await questions(t)).filter(({ status }) => status === "todo");
const escalatedOf = async (id: string) =>
  (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json.filter(({ kind }: { kind: string }) => kind === "task_escalated").length;

describe.each(["head 自身", "親"])("信頼できない版の %s の issue を読む窓で", (reads) => {
  it.each<[string, ((id: string) => Promise<{ status: number }>) | undefined, number]>([
    ["何も起きなければ、版の question が1枚立つ", undefined, 1],
    ["head を直接 cancel すると、question も task_escalated も書かれない", (id) => api(t.baseUrl, "POST", `/api/tasks/${id}/cancel`, {}), 0],
    ["head の assignee を付け替えると、question も task_escalated も書かれない", (id) => api(t.baseUrl, "PATCH", `/api/tasks/${id}`, { assignee: "human" }), 0],
  ])("%s", async (_, change, raised) => {
    const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
    t = await bootTidepool({ workspace });
    // 親は human 担当にする —— 子が外れた後に、親自身が head になって正しく question を立てないように
    const owner = registerTask(
      t.db,
      { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo, ...(reads === "親" && { assignee: "human" }) },
      t.clock.now(),
      ...HUMAN_WEBUI,
    );
    const head = reads === "親"
      ? humanDecomposeTaskViaWebui(t.db, owner, { reason: "split", children: [{ title: "child", purpose: "p", completion_criteria: "c" }] }, t.clock.now())[0]!
      : owner;
    t.github.scriptIssue(49, editedByStranger);
    let release!: () => void;
    t.github.scriptIssueGate(new Promise((r) => (release = r)));

    const tick = t.clock.advance(HOUR);
    await vi.waitFor(() => expect(t.github.issueFetches.length).toBe(1));
    t.github.scriptIssueGate(null);
    if (change) expect((await change(head.id)).status).toBe(200);
    release();
    await tick;
    await new Promise((r) => setImmediate(r));

    expect(t.worker.started).toEqual([]);
    expect((await openQuestions()).map(({ parent_id }) => parent_id)).toEqual(raised ? [owner.id] : []);
    expect(await escalatedOf(owner.id)).toBe(raised);
  });
});

// 輪は head を通り、付ける先は head の親(ADR 0528 決定5)。輪の task を読んだ後に、輪の途中の task の祖先の依存を読む await が残る
it.each<[string, "head" | "middle" | undefined, number]>([
  ["何も起きなければ、輪の question が1枚立つ", undefined, 1],
  ["head を直接 cancel すると、輪の question はどの task にも立たない", "head", 0],
  ["輪の途中の task を直接 cancel すると、輪の question はどの task にも立たない", "middle", 0],
])("依存を読む窓で%s", async (_, cancelled, raised) => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const issueTask = (number: number, parent?: Task) => {
    t.github.scriptIssue(number, { title: `issue ${number}`, body: "b", comments: [] });
    const task = registerTask(
      t.db,
      { type: "work", workspace: "tidepool", github_issue_number: number, issue_repo, ...(parent && { parent_id: parent.id, decompose_reason: "split" }) },
      t.clock.now(),
      ...HUMAN_WEBUI,
    );
    if (!parent) seedTaskBranch(t.db, workspace, task.id);
    return task;
  };
  const owner = issueTask(1);
  const head = issueTask(2, owner);
  const middle = issueTask(3, issueTask(4));
  const on = (number: number): WaitingOn[] => [{ kind: "issue", repo: issue_repo, number }];
  t.github.scriptWaitingOn(1, on(3));
  t.github.scriptWaitingOn(3, on(2));
  const window = awaitWindow();
  const waitingOn = t.github.waitingOn.bind(t.github);
  vi.spyOn(t.github, "waitingOn").mockImplementation(async (ref) => {
    if (ref.number === 4) await window.hold();
    return waitingOn(ref);
  });

  const tick = t.clock.advance(HOUR);
  await window.entered;
  try {
    const target = cancelled && { head, middle }[cancelled];
    if (target) expect((await api(t.baseUrl, "POST", `/api/tasks/${target.id}/cancel`, {})).status).toBe(200);
  } finally {
    window.open();
  }
  await tick;
  await new Promise((r) => setImmediate(r));

  expect((await openQuestions()).map(({ parent_id }) => parent_id)).toEqual(raised ? [owner.id] : []);
});

// 選んだ側と今の行の両方に既定の名前を当てて比べる —— 片側だけなら、列が空の task はいつも「変わった」になる
it.each([
  ["消えた issue", () => t.github.scriptIssueFailure(new IssueGoneError({ number: 49 }, "closed")), "issue reference is gone"],
  ["信頼できない版の issue", () => {}, "issue version awaits approval"],
])("workspace の列が空で既定の workspace で走る head にも、%sの question が立つ", async (_, script, title) => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const head = registerTask(t.db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo }, t.clock.now(), ...HUMAN_WEBUI);
  // 今の登録は issue つきの task に workspace を求めるので、列が空の行は直接作る
  t.db.prepare("UPDATE tasks SET workspace = NULL WHERE id = ?").run(head.id);
  t.github.scriptIssue(49, editedByStranger);
  script();

  await t.clock.advance(HOUR);

  expect(await openQuestions()).toEqual([expect.objectContaining({ parent_id: head.id, title: expect.stringContaining(title) })]);
});

// RCA の子は親の cancel を生き延びて親の issue を読む(ADR 0458 決定5)
it("cancel 済みの issue つきの task の下に残る RCA の子は、親の issue の版が信頼できなければ、親の下の question を1枚待つ", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const owner = registerTask(t.db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo }, t.clock.now(), ...HUMAN_WEBUI);
  const decision = logDecision(t.db, owner, "a decision", HUMAN_WEBUI[0], t.clock.now(), "webui");
  const rca = registerTask(
    t.db,
    { type: "review", title: "rca", purpose: "p", completion_criteria: "c", parent_id: owner.id, opened_on_event_ids: [decision] },
    t.clock.now(),
    BOARD_ACTOR_ID,
    "board",
  );
  t.github.scriptIssue(49, editedByStranger);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${owner.id}/cancel`, {})).status).toBe(200);

  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(t.worker.started).toEqual([]);
  const open = await openQuestions();
  expect(open.map(({ parent_id }) => parent_id)).toEqual([owner.id]);
  const row = (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.find(({ id }: { id: string }) => id === rca.id);
  expect(row).toMatchObject({ status: "held", awaiting_issue_version: { task_id: owner.id, question_id: open[0].id } });
  expect(await escalatedOf(owner.id)).toBe(0);
});
