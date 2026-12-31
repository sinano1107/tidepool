import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { savePushSubscription } from "../src/push.js";
import { registerQuarantine } from "../src/quarantine.js";
import { issueRepoOf, registerTask } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import {
  addTaskChange, api, bootTidepool, checkoutOf, completeIntegrationReviews, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, makeIssueWorkspace, makeLandingWorkspace, mcpClient, nextPoll,
  questions, registerWork, type Tidepool, WORK_COMPLETION,
} from "./harness.js";

// ADR 0553 決定9・10 のサーバー境界: issue の読みと PR の読みが repo ごとの1枚に載ること、確かめ直し、再起動。用途が1つだけの計測は、issue の読みが
// issue-expansion-transient-failure.test.ts、PR の読みが landing-github-failure-question.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const MINUTE = 60_000;
const DOWN = new Error("HTTP 502: Bad Gateway");
const answer = (id: string) => api(t.baseUrl, "POST", `/api/tasks/${id}/answer`, { answers: ["repaired by hand"] });
const statusOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json.status;
const asked = async () => (await questions(t)).filter((q: any) => q.question_quarantine_kind === "remoteFailure" && q.status === "todo");
const issueBacked = (number: number, issue_repo: string, workspace: string) =>
  registerTask(t.db, { type: "work", workspace, github_issue_number: number, issue_repo }, t.clock.now(), ...HUMAN_WEBUI);

const prDown = (down: boolean) => {
  t.github.scriptUnreadable(1, down ? undefined : null);
  t.github.scriptStateReadFailure(1, down ? DOWN : null);
};
const issueDown = (down: boolean) => {
  t.github.scriptIssueFailure(down ? new Error("the issue API is down") : null);
  if (!down) t.github.scriptIssue(49, { title: "restored", body: "b", comments: [] });
};

/** 無人 merge のキューで CI を待つ PR #1 と、同じ repo の issue #49 を待つ task。どちらもまだ読める。 */
async function prAndIssue() {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace, resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }) });
  const work = await registerWork(t, "ship it");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, work.id), work.id);
  const client = await mcpClient(t.mcpBaseUrl, work.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, work.id);
  await vi.waitFor(() => expect(t.github.requests).toHaveLength(1));
  t.github.scriptCiStatus("pending");
  await t.clock.advance(MINUTE);
  const repo = issueRepoOf(workspace)!;
  return { workspace, repo, register: () => issueBacked(49, repo, "sandbox") };
}

/** issue の読みを落とし、最初の poll の失敗まで進める。 */
async function failIssue(register: () => unknown) {
  issueDown(true);
  register();
  const reads = t.github.issueFetches.length;
  await nextPoll(t);
  await vi.waitFor(() => expect(t.github.issueFetches.length).toBeGreaterThan(reads));
}

it("PR の読みの question が開いている間に issue の読みも10分落ちれば、同じ question の本文に足され、通知は送り直されない。両方が通るまで閉じない", async () => {
  const { repo, register } = await prAndIssue();
  savePushSubscription(t.db, { endpoint: "https://push.example/abc", p256dh: "k", auth: "a" });
  prDown(true);
  await t.clock.advance(5 * MINUTE);
  await failIssue(register);
  await t.clock.advance(7 * MINUTE);

  const [question] = await asked();
  expect(question.question_quarantine_value).toBe(repo);
  expect(question.purpose).toContain(`PR #1 of ${repo} have failed`);
  expect(question.purpose).not.toContain("GitHub issues of");
  const notified = () => t.push.sent.filter(({ payload }) => payload.url === `/?question=${question.id}`).length;
  expect(notified()).toBe(1);

  await t.clock.advance(4 * MINUTE);
  const [both, ...rest] = await asked();
  expect(rest).toEqual([]);
  expect(both.id).toBe(question.id);
  for (const said of [`PR #1 of ${repo} have failed`, `GitHub issues of ${repo} have failed`, "First failure: the issue API is down", "Latest failure: the issue API is down"]) {
    expect(both.purpose).toContain(said);
  }
  expect(both.purpose.match(/times since \d{4}-/g)).toHaveLength(2);
  expect(notified()).toBe(1);

  // 片方だけが通る
  prDown(false);
  await t.clock.advance(2 * MINUTE);
  const [left] = await asked();
  expect(left.id).toBe(question.id);
  expect(left.purpose).not.toContain("PR #1");

  issueDown(false);
  await t.clock.advance(MINUTE);
  expect(await asked()).toEqual([]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.settled_by_observation).toBe("quarantine_released");
});

it("回答は、その repo の落ちている用途を全部確かめ直し、1つでも落ちれば原因つきで拒む", async () => {
  const { repo, register } = await prAndIssue();
  prDown(true);
  await failIssue(register);
  await t.clock.advance(12 * MINUTE);
  const [question] = await asked();

  prDown(false);
  const issueLeft = await answer(question.id);
  expect([issueLeft.status, issueLeft.json.error]).toEqual([409, `the board still cannot read issue #49 of ${repo}: the issue API is down`]);

  prDown(true);
  issueDown(false);
  const prLeft = await answer(question.id);
  expect(prLeft.status).toBe(409);
  expect(prLeft.json.error).toContain(`the board still cannot read PR #1 of ${repo}: `);
  expect(await statusOf(question.id)).toBe("todo");

  prDown(false);
  expect((await answer(question.id)).status).toBe(200);
  expect(await statusOf(question.id)).toBe("done");
});

/** 別々の repo を宣言する2つの workspace。 */
async function twoRepos() {
  const reef = await makeIssueWorkspace("reef");
  const lagoon = await makeIssueWorkspace("lagoon");
  const byName: Record<string, WorkspaceConfig> = { reef: reef.workspace, lagoon: lagoon.workspace };
  t = await bootTidepool({ resolveWorkspace: (name) => byName[name ?? "reef"]! });
  return { reef: reef.issue_repo, lagoon: lagoon.issue_repo };
}

it("別の repo の issue が読めても、落ちている repo の計測は戻らない", async () => {
  const { reef, lagoon } = await twoRepos();
  t.github.scriptIssueFailureFor(49, new Error("reef is down"));
  issueBacked(49, reef, "reef");
  await nextPoll(t);
  await vi.waitFor(() => expect(t.github.issueFetches).toHaveLength(1));

  await t.clock.advance(5 * MINUTE);
  t.github.scriptIssue(50, { title: "readable", body: "b", comments: [] });
  const readable = issueBacked(50, lagoon, "lagoon");
  t.db.prepare("UPDATE tasks SET sort_key = -1 WHERE id = ?").run(readable.id);
  await nextPoll(t);
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([readable.id]));

  await t.clock.advance(5 * MINUTE);
  expect((await asked()).map((q: any) => q.question_quarantine_value)).toEqual([reef]);
});

it("仲介が token を出せなければ、本文に修復案内と再ログインのコマンドが入り、問い合わせは question を立てるときの1回だけである", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool", "https://github.com/acme/widget.git");
  t = await bootTidepool({ workspace });
  t.github.scriptUnreachable("acme/widget");
  await failIssue(() => issueBacked(49, issue_repo, "tidepool"));
  const before = t.github.repoAccessCalls;
  await t.clock.advance(15 * MINUTE);

  const [question] = await asked();
  for (const said of ["installations/new", "HTTP 404: repo_unreachable", "npm run github-login"]) expect(question.purpose).toContain(said);
  expect(t.github.repoAccessCalls - before).toBe(1);
});

it("仲介が token を出せるなら、本文に修復案内は入らない", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool", "https://github.com/acme/widget.git");
  t = await bootTidepool({ workspace });
  await failIssue(() => issueBacked(49, issue_repo, "tidepool"));
  await t.clock.advance(11 * MINUTE);

  const [question] = await asked();
  expect(question.purpose).not.toContain("github-login");
});

/** question を開いたまま盤面を止め、同じ家で起こし直す。`restore` は、止まっている間に GitHub の側で起きること。 */
async function restarted(restore: () => void) {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  const first = await bootTidepool({ workspace });
  t = first;
  const task = issueBacked(49, issue_repo, "tidepool");
  issueDown(true);
  await first.clock.advance(HOUR);
  await first.clock.advance(11 * MINUTE);
  const [question] = await asked();
  expect(question).toBeDefined();
  restore();
  await first.stopServer();
  t = await bootTidepool({ dir: first.dir, workspace, github: first.github });
  return { task, question };
}

it("再起動の後、落ちていた用途が通れば question は閉じる", async () => {
  const { task, question } = await restarted(() => issueDown(false));

  await vi.waitFor(async () => expect(await statusOf(question.id)).toBe("done"));
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([task.id]));
});

it("再起動の後もまだ落ちていれば question は開いたままで、計測はそこから始まり、戻れば閉じる", async () => {
  const { task, question } = await restarted(() => {});

  await vi.waitFor(async () => {
    const row = (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.find((row: any) => row.id === task.id);
    expect(row.waiting_on).toEqual([expect.objectContaining({ kind: "github", since: t.clock.now().toISOString(), question_id: question.id })]);
  });
  await t.clock.advance(2 * MINUTE);
  expect(await statusOf(question.id)).toBe("todo");

  issueDown(false);
  await t.clock.advance(MINUTE);
  await vi.waitFor(async () => expect(await statusOf(question.id)).toBe("done"));
});

it("再起動の後、その repo の用途がもう無ければ question は閉じる", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  const first = await bootTidepool({ workspace });
  t = first;
  registerQuarantine(first.db, "remoteFailure", issue_repo, "GitHub was down.", first.clock.now());
  await first.stopServer();
  t = await bootTidepool({ dir: first.dir, workspace, github: first.github });

  await vi.waitFor(async () => expect(await asked()).toEqual([]));
  expect(t.github.issueFetches).toEqual([]);
});
