import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IssueGoneError, IssueRepoMismatchError } from "../src/github.js";
import { registerQuarantine } from "../src/quarantine.js";
import { registerTask } from "../src/tasks.js";
import { UnknownWorkspaceError } from "../src/workspace.js";
import {
  api,
  bootTidepool,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  humanDecomposeTaskViaWebui,
  makeIssueWorkspace,
  nextPoll,
  questions,
  queueWork,
  seedTaskBranch,
  servedQuarantineQuestion,
  type Tidepool,
} from "./harness.js";

/** issue 展開の一時的失敗(ADR 0328): pickup で GitHub を読む task をその poll から外して次の head へ進み、
 *  成功を挟まず10分続けば確認 question を立てる。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const MINUTE = 60 * 1000;

/** 開いている、続く remote の側の失敗の question。 */
const remoteQuestion = async () => (await questions(t)).find((q: any) => q.question_quarantine_kind === "remoteFailure" && q.status === "todo");
/** キューの行。 */
const rowOf = async (id: string) => (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.find((row: any) => row.id === id);

const issueBacked = (number: number, issue_repo: string) =>
  registerTask(t.db, { type: "work", workspace: "tidepool", github_issue_number: number, issue_repo }, t.clock.now(), ...HUMAN_WEBUI);

it("依存で待つ根の文面を展開せず、後ろの issue の根を拾う", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  issueBacked(49, issue_repo);
  const ready = issueBacked(50, issue_repo);
  t.github.scriptIssue(50, { title: "ready", body: "b", comments: [] });
  vi.spyOn(t.github, "waitingOn").mockResolvedValueOnce([{ kind: "unreadable" }]);

  await t.clock.advance(HOUR);
  expect(t.github.issueFetches.map(ref => ref.number)).toEqual([50]);
  expect(t.worker.started.map(task => task.id)).toEqual([ready.id]);
});

it("依存の読みが10分失敗すれば question を立て、読み直しと回答は同じ読みで回復を確かめる", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  issueBacked(49, issue_repo);
  issueBacked(50, issue_repo);
  const read = vi.spyOn(t.github, "waitingOn").mockRejectedValue(new Error("dependencies unavailable"));
  await t.clock.advance(HOUR);
  await t.clock.advance(10 * MINUTE);
  expect(new Set(read.mock.calls.map(([ref]) => ref.number))).toEqual(new Set([49]));
  expect(t.github.issueFetches).toEqual([]);
  const question = await remoteQuestion();
  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired"] });
  expect((await answer()).json.error).toContain("dependencies unavailable");
  read.mockResolvedValue([]);
  expect((await answer()).status).toBe(200);
  expect(await remoteQuestion()).toBeUndefined();
});

it("依存の見張りは60秒ごとに待つ根だけを読み、失敗の次に依存が外れたら pickup を撃つ", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const read = vi.spyOn(t.github, "waitingOn").mockResolvedValue([]);
  await t.clock.advance(MINUTE);
  expect(read).not.toHaveBeenCalled();
  const root = issueBacked(49, issue_repo);
  t.github.scriptIssue(49, { title: "ready", body: "b", comments: [] });
  read.mockResolvedValueOnce([{ kind: "issue", repo: "acme/widget", number: 1 }])
    .mockRejectedValueOnce(new Error("offline"));
  await nextPoll(t);
  await t.clock.advance(MINUTE - 1);
  expect(read).toHaveBeenCalledTimes(1);
  await t.clock.advance(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining(root.id), expect.objectContaining({ message: "offline" }));
  // 見張りの失敗は、issue の読みの失敗に数えない
  expect((await rowOf(root.id)).waiting_on).toBeUndefined();
  await t.clock.advance(MINUTE);
  await vi.waitFor(() => expect(t.worker.started.map(task => task.id)).toEqual([root.id]));
  await t.clock.advance(MINUTE);
  // 1回はキューの行の表示の読み
  expect(read).toHaveBeenCalledTimes(5);
});

it("依存で待っていた根が候補から外れたら、次の poll の後は見張らない", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  issueBacked(49, issue_repo);
  const read = vi.spyOn(t.github, "waitingOn").mockResolvedValue([{ kind: "unreadable" }]);
  await nextPoll(t);
  await t.clock.advance(MINUTE);
  expect(read).toHaveBeenCalledTimes(2);
  registerQuarantine(t.db, "workspace", "tidepool", "stopped by hand", t.clock.now());
  await nextPoll(t);
  await t.clock.advance(3 * MINUTE);
  expect(read).toHaveBeenCalledTimes(2);
});

it("slot が塞がっている間の契機は、依存で待つ根を見張りから外さない", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  issueBacked(49, issue_repo);
  const ordinary = queueWork(t, "ordinary");
  const read = vi.spyOn(t.github, "waitingOn").mockResolvedValue([{ kind: "unreadable" }]);
  await nextPoll(t);
  await vi.waitFor(() => expect(t.worker.started.map(task => task.id)).toEqual([ordinary.id]));
  await nextPoll(t);
  await t.clock.advance(MINUTE);
  expect(read).toHaveBeenCalledTimes(2);
});

it("依存の解けた根は、見張りの残りの読みが返らなくても拾われる", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const released = issueBacked(49, issue_repo);
  issueBacked(50, issue_repo);
  t.github.scriptIssue(49, { title: "ready", body: "b", comments: [] });
  const read = vi.spyOn(t.github, "waitingOn").mockResolvedValue([{ kind: "unreadable" }]);
  await nextPoll(t);
  await vi.waitFor(() => expect(read.mock.calls.map(([ref]) => ref.number)).toEqual([49, 50]));
  read.mockImplementation(({ number }) => number === 49 ? Promise.resolve([]) : new Promise(() => {}));
  await t.clock.advance(MINUTE);
  await vi.waitFor(() => expect(t.worker.started.map(task => task.id)).toEqual([released.id]));
});

it("依存で待つ根の読みが通っても本文の失敗の連続は戻らず、question は本文の展開が通るまで開いている", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  issueBacked(49, issue_repo);
  const failing = issueBacked(50, issue_repo);
  let blocked = [49];
  vi.spyOn(t.github, "waitingOn").mockImplementation(async ({ number }) => blocked.includes(number) ? [{ kind: "unreadable" }] : []);
  t.github.scriptIssueFailure(new Error("body unavailable"));
  await nextPoll(t);
  await t.clock.advance(9 * MINUTE);
  await nextPoll(t);
  expect(await remoteQuestion()).toBeUndefined();
  await t.clock.advance(MINUTE);
  await nextPoll(t);
  const question = await remoteQuestion();

  blocked = [49, 50];
  await nextPoll(t);
  expect((await remoteQuestion()).id).toBe(question.id);

  blocked = [49];
  t.github.scriptIssueFailure(null);
  t.github.scriptIssue(50, { title: "restored", body: "b", comments: [] });
  await nextPoll(t);
  await vi.waitFor(() => expect(t.worker.started.map(task => task.id)).toEqual([failing.id]));
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("done");
});

it("本文の失敗の後に依存の読みが失敗しても、依存で待つ根の読みだけでは連続は戻らず、回答の検査は本文を読む", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  issueBacked(49, issue_repo);
  const read = vi.spyOn(t.github, "waitingOn").mockResolvedValueOnce([]);
  t.github.scriptIssueFailure(new Error("body unavailable"));
  await nextPoll(t);
  read.mockRejectedValue(new Error("dependencies unavailable"));
  await t.clock.advance(10 * MINUTE);
  await nextPoll(t);
  const question = await remoteQuestion();
  read.mockResolvedValue([{ kind: "unreadable" }]);
  await nextPoll(t);
  expect((await remoteQuestion())?.id).toBe(question.id);
  const answer = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired"] });
  expect(answer.json.error).toContain("body unavailable");
});

it("依存の読みの失敗は、依存で待つ根の読みが通れば連続を戻す", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  issueBacked(49, issue_repo);
  const read = vi.spyOn(t.github, "waitingOn").mockRejectedValue(new Error("dependencies unavailable"));
  await nextPoll(t);
  await t.clock.advance(10 * MINUTE);
  await nextPoll(t);
  const question = await remoteQuestion();
  read.mockResolvedValue([{ kind: "unreadable" }]);
  await nextPoll(t);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("done");
});

it("自分の issue の展開が一時的に失敗しても、同じ poll で後ろの通常 task を拾い、2つ目の gh は撃たず、poll は成功に数える", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const failing = issueBacked(49, issue_repo);
  issueBacked(50, issue_repo);
  const ordinary = queueWork(t, "ordinary");
  registerQuarantine(t.db, "pollFailure", null, "an earlier poll threw", t.clock.now());
  t.github.scriptIssueFailure(new Error("GitHub is down"));

  await t.clock.advance(HOUR);
  expect(t.github.issueFetches.length).toBe(1);

  expect(t.worker.started.map((task) => task.id)).toEqual([ordinary.id]);
  const queue = (await api(t.baseUrl, "GET", "/api/queue")).json;
  expect(queue.lastPollFailure).toBeUndefined();
  expect(queue.tasks.find((row: any) => row.id === failing.id).waiting_on).toEqual([
    { kind: "remote", reason: "issue_read", repo: issue_repo, since: t.clock.now().toISOString(), cause: "GitHub is down", question_id: null },
  ]);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.filter((task: any) => task.type === "question" && task.status === "todo")).toEqual([]);
});

it("issue-backed の親の文面の読みで投げても、同じ poll で後ろの通常 task を拾い、後ろの issue-backed task の gh は撃たない", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const parent = issueBacked(49, issue_repo);
  seedTaskBranch(t.db, workspace, parent.id);
  const [child] = humanDecomposeTaskViaWebui(t.db, parent, {
    reason: "split off the implementation",
    children: [{ title: "implement", purpose: "implement the plan", completion_criteria: "implemented" }],
  }, t.clock.now());
  issueBacked(50, issue_repo);
  const ordinary = queueWork(t, "ordinary");
  t.github.scriptIssueFailure(new Error("GitHub is down"));

  await t.clock.advance(HOUR);
  expect(t.github.issueFetches.map((ref) => ref.number)).toEqual([49]);

  expect(t.worker.started.map((task) => task.id)).toEqual([ordinary.id]);
  expect((await rowOf(child!.id)).waiting_on).toEqual([expect.objectContaining({ kind: "remote", reason: "issue_read", cause: "GitHub is down" })]);
});

it("registry drift で門が止めた head はその head だけを外し、同じ poll で次の head を拾う", async () => {
  const { workspace } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({
    workspace,
    resolveWorkspace: (name) => {
      if (name === "gone") throw new UnknownWorkspaceError("gone");
      return workspace;
    },
  });
  registerTask(t.db, { type: "work", workspace: "gone", github_issue_number: 49 }, t.clock.now(), ...HUMAN_WEBUI);
  const ordinary = queueWork(t, "ordinary");

  await t.clock.advance(HOUR);

  expect(t.worker.started.map((task) => task.id)).toEqual([ordinary.id]);
  expect(await servedQuarantineQuestion(t, "workspace", "gone")).toBeDefined();
});

it("Registry availability の検査は、門が head を外して次へ進んでも poll で1回だけ走る", async () => {
  let checks = 0;
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({
    workspace,
    registryAvailability: async () => {
      checks++;
      return { available: true };
    },
  });
  issueBacked(49, issue_repo);
  const ordinary = queueWork(t, "ordinary");
  t.github.scriptIssueFailure(new Error("GitHub is down"));

  await t.clock.advance(HOUR);

  expect(t.worker.started.map((task) => task.id)).toEqual([ordinary.id]);
  expect(checks).toBe(1);
});

/** 1時間の tick で最初に落ち、その後は poll を撃たずに10分落ち続ける。 */
async function failForTenMinutes() {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const task = issueBacked(49, issue_repo);
  t.github.scriptIssueFailure(new Error("down 1"));
  await t.clock.advance(HOUR);
  const firstAt = t.clock.now().toISOString();
  t.github.scriptIssueFailure(new Error("down 2"));
  await t.clock.advance(9 * MINUTE);
  const before = await remoteQuestion();
  t.github.scriptIssueFailure(new Error("down 3"));
  await t.clock.advance(MINUTE);
  return { task, issue_repo, firstAt, before };
}

it("1分ごとの読み直しも失敗に数え、10分に届けばその repo の question を1枚立て、本文はいつから・何回・最初と最新の原因を言い、行は question を指す", async () => {
  const { task, issue_repo, firstAt, before } = await failForTenMinutes();
  expect(before).toBeUndefined();

  const question = await remoteQuestion();
  expect(question.question_quarantine_value).toBe(issue_repo);
  expect(question.purpose).toContain(`The board's reads of the GitHub issues of ${issue_repo} have failed 11 times since ${firstAt} with no success in between.`);
  expect(question.purpose).toContain("First failure: down 1");
  expect(question.purpose).toContain("Latest failure: down 3");
  expect((await rowOf(task.id)).waiting_on).toEqual([{ kind: "remote", reason: "issue_read", repo: issue_repo, since: firstAt, cause: "down 3", question_id: question.id }]);

  await t.clock.advance(MINUTE);
  await nextPoll(t);
  expect((await questions(t)).filter((q: any) => q.question_quarantine_kind === "remoteFailure")).toHaveLength(1);
  expect(t.worker.started).toEqual([]);
});

it("読み直しが通れば、次の poll の時刻を待たずに question が回答なしで閉じ、task が始まる", async () => {
  const { task } = await failForTenMinutes();
  const question = await remoteQuestion();
  t.github.scriptIssueFailure(null);
  t.github.scriptIssue(49, { title: "restored", body: "b", comments: [] });

  await t.clock.advance(MINUTE);

  await vi.waitFor(() => expect(t.worker.started.map((started) => started.id)).toEqual([task.id]));
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json).toMatchObject({ status: "done", settled_by_observation: "quarantine_released" });
  const reads = t.github.issueFetches.length;
  await t.clock.advance(5 * MINUTE);
  expect(t.github.issueFetches).toHaveLength(reads);
});

it("前の読み直しが返るまで、次の読み直しを重ねない", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  issueBacked(49, issue_repo);
  t.github.scriptIssueFailure(new Error("GitHub is down"));
  await nextPoll(t);
  await vi.waitFor(() => expect(t.github.issueFetches).toHaveLength(1));
  let answer!: () => void;
  t.github.scriptIssueGate(new Promise((resolve) => (answer = resolve)));

  await t.clock.advance(3 * MINUTE);
  expect(t.github.issueFetches).toHaveLength(2);

  answer();
  await new Promise((resolve) => setImmediate(resolve));
  await t.clock.advance(MINUTE);
  expect(t.github.issueFetches).toHaveLength(3);
});

it("待つ task が cancel されれば、読めないままでも question は閉じ、読み直しも止まる", async () => {
  const { task } = await failForTenMinutes();
  const question = await remoteQuestion();
  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/cancel`, {})).status).toBe(200);
  const reads = t.github.issueFetches.length;

  await t.clock.advance(3 * MINUTE);

  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("done");
  expect(t.github.issueFetches).toHaveLength(reads);
});

it("落ちた読みの task だけが cancel されても、待つ task が残れば question は閉じず、残った task の issue を読み直す", async () => {
  const { task, issue_repo } = await failForTenMinutes();
  issueBacked(50, issue_repo);
  await api(t.baseUrl, "POST", `/api/tasks/${task.id}/cancel`, {});

  await t.clock.advance(MINUTE);

  expect(t.github.issueFetches.at(-1)!.number).toBe(50);
  expect(await remoteQuestion()).toBeDefined();
});

it("回答は最後に失敗した参照の読み直しで確かめる —— まだ投げれば原因つきで拒み、通れば受理する", async () => {
  const { issue_repo } = await failForTenMinutes();
  const question = await remoteQuestion();
  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired by hand"] });

  const refused = await answer();
  expect(refused.status).toBe(409);
  expect(refused.json.error).toBe(`the board still cannot read issue #49 of ${issue_repo}: down 3`);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("todo");

  t.github.scriptIssueFailure(null);
  t.github.scriptIssue(49, { title: "restored", body: "b", comments: [] });
  expect((await answer()).status).toBe(200);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("done");
});

it("読み直しが IssueGoneError なら API が答えた証拠として受理する", async () => {
  await failForTenMinutes();
  const question = await remoteQuestion();
  t.github.scriptIssueFailure(new IssueGoneError({ number: 49 }, "not_found"));

  const accepted = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired by hand"] });

  expect(accepted.status).toBe(200);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("done");
});

// ADR 0430 決定2: 読み直す参照が今の宣言の下で読まれないなら、その参照では GitHub が答えるかを確かめられない
it("読み直す間に参照が今の宣言の下で読まれなくなれば、その旨を言って拒む", async () => {
  const { issue_repo } = await failForTenMinutes();
  const question = await remoteQuestion();
  t.github.scriptIssueFailure(new IssueRepoMismatchError(49, "acme/old", "acme/elsewhere", "tidepool"));

  const refused = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired by hand"] });

  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain(`the board still cannot read issue #49 of ${issue_repo}: issue #49 is not read: it was read from acme/old`);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("todo");
});

it("poll の展開が1つ通っても、question は回答なしで決着する", async () => {
  const { task } = await failForTenMinutes();
  const question = await remoteQuestion();
  t.github.scriptIssueFailure(null);
  t.github.scriptIssue(49, { title: "restored", body: "b", comments: [] });

  await nextPoll(t);

  expect(t.worker.started.map((started) => started.id)).toEqual([task.id]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("done");
});

it("IssueGoneError は連続を戻す —— その後の失敗から10分未満なら question は立たない", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  issueBacked(49, issue_repo);
  t.github.scriptIssueFailure(new Error("GitHub is down"));
  await t.clock.advance(HOUR);
  t.github.scriptIssueFailure(new IssueGoneError({ number: 49 }, "not_found"));
  await t.clock.advance(5 * MINUTE);
  await nextPoll(t);

  const again = issueBacked(50, issue_repo);
  t.github.scriptIssueFailure(new Error("GitHub is down again"));
  await t.clock.advance(6 * MINUTE);
  await nextPoll(t);

  expect((await rowOf(again.id)).waiting_on).toEqual([expect.objectContaining({ kind: "remote", reason: "issue_read", cause: "GitHub is down again" })]);
  expect(await remoteQuestion()).toBeUndefined();
});

it("連続が開いている間、queue は GitHub を読む task を skipped に見せる", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const failing = issueBacked(49, issue_repo);
  const ordinary = queueWork(t, "ordinary");
  const waiting = queueWork(t, "waiting behind the slot");
  t.github.scriptIssueFailure(new Error("GitHub is down"));
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((task) => task.id)).toEqual([ordinary.id]);

  const rows = (await api(t.baseUrl, "GET", "/api/queue")).json.tasks;
  expect(rows.find((row: any) => row.id === failing.id).status).toBe("skipped");
  expect(rows.find((row: any) => row.id === waiting.id).status).toBe("todo");
});
