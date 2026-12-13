import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { keptWorktreeRef, listEvents } from "../src/events.js";
import { getTask, listChildren } from "../src/tasks.js";
import { quarantineWorkspace } from "../src/workspace.js";
import { api, bootTidepool, callAsTask, checkoutOf, driftable, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, managementMcpClient, readFollowingNext, registerWork, type Tidepool } from "./harness.js";
import { heldEvents, keptQuestions } from "./kept-work-fixture.js";

// ADR 0485 決定2・3: 盤面が持つ checkout への人間の扉 —— 取り置きの question の答え(捨てる・取り置きをやり直す)と、盤面が lstat で読んだ一覧と中身。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

const ESCALATION = { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] };

const settle = (board: Tidepool) =>
  vi.waitFor(async () => expect((await api(board.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });

/** git が tree に持てない名前を置く —— worktree の取り置きが落ちる(ADR 0485 決定2 の `untreeable`)。 */
function untreeable(checkout: string): void {
  mkdirSync(join(checkout, "git~1"));
  writeFileSync(join(checkout, "git~1", "x"), "x\n");
}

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
  untreeable(checkout);
  await callAsTask(board, task.id, "escalate", ESCALATION);
  board.worker.exit(task.id);
  await settle(board);
  const question = keptQuestions(board.db, task.id)[0]!;
  expect(heldEvents(board.db, task.id)).toHaveLength(1);
  return { ws, registry, board, task, checkout, question };
}

const answer = (board: Tidepool, questionId: string, option: string) => api(board.baseUrl, "POST", `/api/tasks/${questionId}/answer`, { answers: [option] });
const read = async (board: Tidepool, id: string) => (await api(board.baseUrl, "GET", `/api/tasks/${id}`)).json;

it("盤面が持つ間、取り置きの question は discard と redo_set_aside だけを選ばせ、continue・acknowledge・直接の cancel を拒み、持つ checkout の数と大きさを出す", async () => {
  const { board, question } = await heldOnBoard("held-answers");

  const shown = await read(board, question.id);
  expect(shown.question_items[0].options).toEqual(["discard", "redo_set_aside"]);
  expect(Object.keys(shown.option_descriptions)).toEqual(["discard", "redo_set_aside"]);
  // README.md(10 byte)と git~1/x(2 byte)
  expect(shown.held_checkouts).toEqual({ count: 1, bytes: 12, at_least: false });
  for (const option of ["continue", "acknowledge"]) {
    const refused = await answer(board, question.id, option);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toContain('takes only "discard" or "redo_set_aside"');
  }
  // 盤面の名義の question は直接 cancel の範囲の外(ADR 0198)—— 持つ間も変わらない
  expect((await api(board.baseUrl, "POST", `/api/tasks/${question.id}/cancel`, {})).status).toBe(400);
  expect((await read(board, question.id)).status).toBe("todo");
});

it("管理 MCP も盤面が持つ間の2つの答えの説明を出す", async () => {
  const { board, question } = await heldOnBoard("held-admin-mcp");
  const client = await managementMcpClient(board.baseUrl);
  onTestFinished(() => client.close());

  const [read] = await readFollowingNext(client, "get_task", { task_id: question.id });

  expect(read!.payload.option_descriptions).toEqual({
    discard: expect.stringContaining("Removes the task checkout the board holds"),
    redo_set_aside: expect.stringContaining("Tries again to keep the checkout's worktree"),
  });
});

it("discard は持たなくなったことを書いてから checkout を消し、question も塞ぎも残す —— その後の continue が閉じる", async () => {
  const { board, task, checkout, question } = await heldOnBoard("held-discard");

  expect((await answer(board, question.id, "discard")).status).toBe(200);

  expect(existsSync(checkout)).toBe(false);
  expect(listEvents(board.db, task.id).map(({ kind }) => kind)).toContain("task_checkout_unheld");
  const after = await read(board, question.id);
  expect(after.status).toBe("todo");
  expect(after.blocking).toBe(task.id);
  expect(after.question_items[0].options).toEqual(["continue"]);
  expect(after.held_checkouts).toEqual({ count: 0, bytes: 0, at_least: false });

  expect((await answer(board, question.id, "continue")).status).toBe(200);
  expect((await read(board, question.id)).status).toBe("done");
});

it("親が cancel された後も discard を受け、その後は acknowledge だけになる", async () => {
  const { board, task, checkout, question } = await heldOnBoard("held-discard-after-cancel");
  const failure = listChildren(board.db, task.id).find((child) => child.question_cancel_option === "abandon")!;
  const abandoned = await answer(board, failure.id, "abandon");
  expect(abandoned.json.error).toBeUndefined();
  expect(getTask(board.db, task.id)!.status).toBe("cancelled");

  const discarded = await answer(board, question.id, "discard");
  expect(discarded.json.error).toBeUndefined();

  expect(existsSync(checkout)).toBe(false);
  expect((await read(board, question.id)).question_items[0].options).toEqual(["acknowledge"]);
});

it("消し損ねた discard の checkout は、閉じる答えが閉じる前に消し直す", async () => {
  const { board, checkout, question } = await heldOnBoard("held-discard-unremoved");
  chmodSync(dirname(checkout), 0o555);
  onTestFinished(() => {
    if (existsSync(dirname(checkout))) chmodSync(dirname(checkout), 0o755);
  });

  const refused = await answer(board, question.id, "discard");
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain('answering "continue" removes it again');
  expect(refused.json.error).not.toContain(checkout);
  expect(existsSync(checkout)).toBe(true);
  expect((await read(board, question.id)).question_items[0].options).toEqual(["continue"]);
  chmodSync(dirname(checkout), 0o755);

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

it("redo_set_aside がまた落ちれば、持ったまま同じ question の本文が原因を言い直す", async () => {
  const { board, task, checkout, question } = await heldOnBoard("held-redo-again");

  expect((await answer(board, question.id, "redo_set_aside")).status).toBe(200);

  expect(existsSync(join(checkout, "git~1", "x"))).toBe(true);
  expect(heldEvents(board.db, task.id)).toHaveLength(2);
  const after = await read(board, question.id);
  expect(after.purpose).toContain("a human asked the board to keep its worktree again");
  expect(after.purpose).toContain("git cannot make a tree of it");
  expect(after.question_items[0].options).toEqual(["discard", "redo_set_aside"]);
});

it("名前の場所が Quarantine の間と workspace を外した後は redo_set_aside を拒み、discard は受ける", async () => {
  const quarantined = await heldOnBoard("held-redo-quarantined");
  quarantineWorkspace(quarantined.board.db, quarantined.ws.name, new Error("a human moved a ref"), quarantined.board.clock.now());
  const whileQuarantined = await answer(quarantined.board, quarantined.question.id, "redo_set_aside");
  expect(whileQuarantined.status).toBe(409);
  expect(whileQuarantined.json.error).toContain("redo the set-aside");
  await t!.stop();
  t = undefined;

  const removed = await heldOnBoard("held-redo-removed");
  removed.registry.drifted = true;
  const afterRemoval = await answer(removed.board, removed.question.id, "redo_set_aside");
  expect(afterRemoval.status).toBe(409);
  expect(afterRemoval.json.error).toContain("cannot redo the set-aside");
  expect((await answer(removed.board, removed.question.id, "discard")).status).toBe(200);
  expect(existsSync(removed.checkout)).toBe(false);
});

it("一覧と中身の API は盤面が lstat で読んだものを返す —— .git の下は出さず、symlink は辿らず、binary は大きさだけ、UTF-8 でない byte は置き換え文字", async () => {
  const { board, question, checkout } = await heldOnBoard("held-read", (at) => {
    writeFileSync(join(at, "page.html"), "<script>alert(1)</script>\n");
    writeFileSync(join(at, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    writeFileSync(join(at, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    writeFileSync(join(at, "large.txt"), "a".repeat(256 * 1024 + 10));
    symlinkSync("/etc/hosts", join(at, "outside"));
    mkdirSync(join(at, "nested", ".git"), { recursive: true });
    writeFileSync(join(at, "nested", ".git", "config"), "[core]\n");
    writeFileSync(join(at, "nested", "kept.txt"), "kept\n");
  });
  const list = (await api(board.baseUrl, "GET", `/api/tasks/${question.id}/held-checkout`)).json;
  const file = async (path: string) => api(board.baseUrl, "GET", `/api/tasks/${question.id}/held-checkout/file?path=${encodeURIComponent(path)}`);

  expect(list.complete).toBe(true);
  expect(list.entries.map(({ path }: { path: string }) => path).sort()).toEqual(["README.md", "git~1/x", "image.bin", "large.txt", "latin1.txt", "nested/kept.txt", "outside", "page.html"]);
  expect(list.entries.find(({ path }: { path: string }) => path === "outside").kind).toBe("symlink");
  expect((await file("page.html")).json).toEqual({ path: "page.html", size: 26, binary: false, truncated: false, content: "<script>alert(1)</script>\n" });
  expect((await file("image.bin")).json).toEqual({ path: "image.bin", size: 4, binary: true, truncated: false });
  expect((await file("latin1.txt")).json.content).toBe("caf�\n");
  const large = (await file("large.txt")).json;
  expect(large).toMatchObject({ size: 256 * 1024 + 10, truncated: true });
  expect(large.content).toHaveLength(256 * 1024);
  for (const path of ["outside", "nested/.git/config", "../README.md", `${checkout}/README.md`, "missing.txt"]) {
    const refused = await file(path);
    expect(refused.status, path).toBe(409);
    expect(refused.json.error).not.toContain(checkout);
  }
});

it("一覧は 5,000 件で止まり、止まったことを言う", async () => {
  const { board, question } = await heldOnBoard("held-list-limit", (at) => {
    mkdirSync(join(at, "many"));
    for (let i = 0; i < 5_000; i++) writeFileSync(join(at, "many", `f${i}`), "");
  });

  const list = (await api(board.baseUrl, "GET", `/api/tasks/${question.id}/held-checkout`)).json;

  expect(list.entries).toHaveLength(5_000);
  expect(list.complete).toBe(false);
  expect((await read(board, question.id)).held_checkouts).toMatchObject({ count: 1, at_least: true });
});
