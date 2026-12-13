import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { keptWorktreeRef } from "../src/events.js";
import { quarantineWorkspace } from "../src/workspace.js";
import { api, bootTidepool, callAsTask, checkoutOf, driftable, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, managementMcpClient, readFollowingNext, registerWork, type Tidepool } from "./harness.js";
import { failureQuestionOf, keptQuestions, leaveUntreeablePath } from "./kept-work-fixture.js";

// ADR 0485 決定2・3: 盤面が持つ checkout への人間の扉 —— 取り置きの question の答え(捨てる・取り置きをやり直す)と、一覧・中身の読み口の配線。
// 一覧と中身の上限・拒否の規則は tests/held-checkout-read.test.ts(読みの module)、持つ・取り置く解放は tests/worktree-set-aside.test.ts が言う。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

const ESCALATION = { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] };

const settle = (board: Tidepool) =>
  vi.waitFor(async () => expect((await api(board.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });

const answer = (board: Tidepool, questionId: string, option: string, extra: Record<string, unknown> = {}) =>
  api(board.baseUrl, "POST", `/api/tasks/${questionId}/answer`, { answers: [option], ...extra });
const read = async (board: Tidepool, id: string) => (await api(board.baseUrl, "GET", `/api/tasks/${id}`)).json;
const kinds = async (board: Tidepool, id: string): Promise<string[]> => (await api(board.baseUrl, "GET", `/api/tasks/${id}/events`)).json.map(({ kind }: { kind: string }) => kind);

/** worker が `.git` を消し、worktree も取り置けない形で escalate して終わった —— 盤面が checkout を持つ。`arrange` は消す前の worktree に置く。 */
async function heldOnBoard(name: string, arrange: (checkout: string) => void = () => {}) {
  const ws = await makeWorkspace(name);
  const registry = driftable(ws);
  const board = (t = await bootTidepool({ workspace: ws, resolveWorkspace: registry.resolveWorkspace }));
  const task = await registerWork(board, "a task");
  await board.clock.advance(HOUR);
  const checkout = checkoutOf(board.db, task.id);
  arrange(checkout);
  rmSync(join(checkout, ".git"), { recursive: true });
  leaveUntreeablePath(checkout);
  await callAsTask(board, task.id, "escalate", ESCALATION);
  board.worker.exit(task.id);
  await settle(board);
  const question = keptQuestions(board.db, task.id)[0]!;
  expect(await kinds(board, task.id)).toContain("task_checkout_held");
  return { ws, registry, board, task, checkout, question };
}

it("盤面が持つ間、取り置きの question は discard と redo_set_aside だけを選ばせ、continue・acknowledge・直接の cancel を拒み、持つ checkout の数と大きさを出す", async () => {
  const { board, question } = await heldOnBoard("held-answers");

  const shown = await read(board, question.id);
  expect(shown.question_items[0].options).toEqual(["discard", "redo_set_aside"]);
  expect(Object.keys(shown.option_descriptions)).toEqual(["discard", "redo_set_aside"]);
  // README.md(10 byte)と git~1/x(2 byte)
  expect(shown.held_checkout).toEqual({ held: true, board: { count: 1, bytes: 12, at_least: false } });
  for (const option of ["continue", "acknowledge"]) {
    const refused = await answer(board, question.id, option);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toContain('takes only "discard" or "redo_set_aside"');
  }
  // 盤面の名義の question は直接 cancel の範囲の外(ADR 0198)—— 持つ間も変わらない
  expect((await api(board.baseUrl, "POST", `/api/tasks/${question.id}/cancel`, {})).status).toBe(400);
  expect((await read(board, question.id)).status).toBe("todo");
});

it("discard と redo_set_aside は理由の comment も修正値も受けない", async () => {
  const { board, question } = await heldOnBoard("held-no-comment");

  for (const extra of [{ comment: "why" }, { amendment: { tier: "standard" } }]) {
    const refused = await answer(board, question.id, "discard", extra);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toBe('"discard" takes no comment and no amendment');
  }
  expect((await read(board, question.id)).held_checkout.held).toBe(true);
});

it("管理 MCP も盤面が持つ間の2つの答えの説明を出す", async () => {
  const { board, question } = await heldOnBoard("held-admin-mcp");
  const client = await managementMcpClient(board.baseUrl);
  onTestFinished(() => client.close());

  const [served] = await readFollowingNext(client, "get_task", { task_id: question.id });

  expect(served!.payload.option_descriptions).toEqual({
    discard: expect.stringContaining("Removes the task checkout the board holds"),
    redo_set_aside: expect.stringContaining("Tries again to keep the checkout's worktree"),
  });
});

it("discard は持たなくなったことを書いてから checkout を消し、question も塞ぎも残す —— その後の continue が閉じる", async () => {
  const { board, task, checkout, question } = await heldOnBoard("held-discard");

  expect((await answer(board, question.id, "discard")).status).toBe(200);

  expect(existsSync(checkout)).toBe(false);
  expect(await kinds(board, task.id)).toContain("task_checkout_unheld");
  const after = await read(board, question.id);
  expect(after.status).toBe("todo");
  expect(after.blocking).toBe(task.id);
  expect(after.question_items[0].options).toEqual(["continue"]);
  expect(after.held_checkout).toEqual({ held: false, board: { count: 0, bytes: 0, at_least: false } });

  expect((await answer(board, question.id, "continue")).status).toBe(200);
  expect((await read(board, question.id)).status).toBe("done");
});

it("親が cancel された後も discard を受け、その後は acknowledge だけになる", async () => {
  const { board, task, checkout, question } = await heldOnBoard("held-discard-after-cancel");
  expect((await answer(board, failureQuestionOf(board.db, task.id)!.id, "abandon")).status).toBe(200);
  expect((await read(board, task.id)).status).toBe("cancelled");

  expect((await answer(board, question.id, "discard")).status).toBe(200);

  expect(existsSync(checkout)).toBe(false);
  expect((await read(board, question.id)).question_items[0].options).toEqual(["acknowledge"]);
});

/** checkout の親を書けなくする —— 盤面は checkout を消せない。 */
function freezeParent(checkout: string): () => void {
  chmodSync(dirname(checkout), 0o555);
  const thaw = () => {
    if (existsSync(dirname(checkout))) chmodSync(dirname(checkout), 0o755);
  };
  onTestFinished(thaw);
  return thaw;
}

it("消し損ねた discard の checkout は、閉じる答えが閉じる前に消し直す", async () => {
  const { board, checkout, question } = await heldOnBoard("held-discard-unremoved");
  const thaw = freezeParent(checkout);

  const refused = await answer(board, question.id, "discard");
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain('answering "continue" removes it again');
  expect(refused.json.error).not.toContain(checkout);
  expect(existsSync(checkout)).toBe(true);
  expect((await read(board, question.id)).question_items[0].options).toEqual(["continue"]);
  thaw();

  expect((await answer(board, question.id, "continue")).status).toBe(200);
  expect(existsSync(checkout)).toBe(false);
});

it("redo_set_aside は同じ上限で worktree を取り置き直し、取り置ければ checkout を消して同じ question の本文を書き直す —— question は閉じない", async () => {
  const { ws, board, task, checkout, question } = await heldOnBoard("held-redo", (at) => writeFileSync(join(at, "wip.txt"), "in progress\n"));
  rmSync(join(checkout, "git~1"), { recursive: true });

  expect((await answer(board, question.id, "redo_set_aside")).status).toBe(200);

  const ref = keptWorktreeRef(task.id, question.question_kept_pickup!);
  expect(git(ws.path, "show", `${ref}:wip.txt`)).toBe("in progress");
  expect(existsSync(checkout)).toBe(false);
  const after = await read(board, question.id);
  expect(after.status).toBe("todo");
  expect(after.purpose).toContain(`${ref} at `);
  expect(after.question_items[0].options).toEqual(["continue"]);
});

it("redo_set_aside が取り置いた後で checkout を消し損ねれば、discard と同じく閉じる答えが消し直すと言って拒む", async () => {
  const { board, checkout, question } = await heldOnBoard("held-redo-unremoved");
  rmSync(join(checkout, "git~1"), { recursive: true });
  const thaw = freezeParent(checkout);

  const refused = await answer(board, question.id, "redo_set_aside");
  thaw();

  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain('the board no longer holds the task checkout but could not remove it');
  expect(refused.json.error).toContain('answering "continue" removes it again');
  expect(refused.json.error).not.toContain(checkout);
  expect((await read(board, question.id)).question_items[0].options).toEqual(["continue"]);
});

it("redo_set_aside がまた落ちれば、持ったまま同じ question の本文が原因を言い直す", async () => {
  const { board, task, checkout, question } = await heldOnBoard("held-redo-again");

  expect((await answer(board, question.id, "redo_set_aside")).status).toBe(200);

  expect(existsSync(join(checkout, "git~1", "x"))).toBe(true);
  expect((await kinds(board, task.id)).filter((kind) => kind === "task_checkout_held")).toHaveLength(2);
  const after = await read(board, question.id);
  expect(after.purpose).toContain("a human asked the board to keep its worktree again");
  expect(after.purpose).toContain("git cannot make a tree of it");
  expect(after.question_items[0].options).toEqual(["discard", "redo_set_aside"]);
});

it("名前の場所が Quarantine の間は redo_set_aside を拒み、discard は受ける", async () => {
  const { ws, board, checkout, question } = await heldOnBoard("held-redo-quarantined");
  quarantineWorkspace(board.db, ws.name, new Error("a human moved a ref"), board.clock.now());

  const refused = await answer(board, question.id, "redo_set_aside");
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain("redo the set-aside");

  expect((await answer(board, question.id, "discard")).status).toBe(200);
  expect(existsSync(checkout)).toBe(false);
});

it("workspace を外した後は redo_set_aside を拒み、discard は受ける", async () => {
  const { registry, board, checkout, question } = await heldOnBoard("held-redo-removed");
  registry.drifted = true;

  const refused = await answer(board, question.id, "redo_set_aside");
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain("cannot redo the set-aside");

  expect((await answer(board, question.id, "discard")).status).toBe(200);
  expect(existsSync(checkout)).toBe(false);
});

it("一覧と中身の読み口は取り置きの question から盤面が持つ checkout を読み、持たない question と一覧に無い path を 409 で断る", async () => {
  const { board, task, question } = await heldOnBoard("held-read", (at) => writeFileSync(join(at, "page.html"), "<p>\n"));
  const get = (id: string, suffix = "") => api(board.baseUrl, "GET", `/api/tasks/${id}/held-checkout${suffix}`);

  expect((await get(question.id)).json.entries.map(({ path }: { path: string }) => path).sort()).toEqual(["README.md", "git~1/x", "page.html"]);
  expect((await get(question.id, "/file?path=page.html")).json).toMatchObject({ path: "page.html", content: "<p>\n" });
  expect((await get(question.id, "/file?path=missing")).status).toBe(409);
  expect((await get(task.id)).status).toBe(409);
  expect((await get("no-such-task")).status).toBe(404);
});
