import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { getTask } from "../src/tasks.js";
import { commitRoomCopy, compareAcceptanceRefs, holdsBaseline, recordedInterviewRoom, taskRunPlaceForBoard } from "../src/workspace.js";
import {
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  expectPoseReclaimed,
  fixGitDates,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  makeWorkspace,
  questions,
  runNow,
  servedQuarantineQuestion,
  sessionId,
  shimGit,
  type Tidepool,
} from "./harness.js";

// ADR 0424 決定2・3: pose_probe が root に直せない失敗を見たら、盤面が failure question を登録して session を後始末へ回収する。
// 資源の停止は verb で登録せず、後始末が観測者のまま。振る舞いはサーバ境界で1度ずつ言う(ADR 0107)。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// 実の stack では狙って起こせない失敗だけを投げる口 —— 既定は素通し。host の失敗と面接室への書き込みの失敗は worker-tip-copy.test.ts が実の状態で起こす
const UNHOOKED = { alternates: false, posable: undefined, record: undefined };
const hook = vi.hoisted(() => ({ alternates: false, posable: undefined as Error | undefined, record: undefined as Error | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const existsSync = ((path: string) => (hook.alternates && String(path).endsWith("/objects/info/alternates")) || fs.existsSync(path)) as typeof fs.existsSync;
  return { ...fs, default: { ...fs, existsSync }, existsSync };
});
vi.mock("../src/tasks.js", async (importOriginal) => {
  const tasks = await importOriginal<typeof import("../src/tasks.js")>();
  const poseProbe = ((...args: Parameters<typeof tasks.poseProbe>) => {
    if (hook.record) throw hook.record;
    return tasks.poseProbe(...args);
  }) as typeof tasks.poseProbe;
  const assertPosable = ((...args: Parameters<typeof tasks.assertPosable>) => {
    if (hook.posable) throw hook.posable;
    return tasks.assertPosable(...args);
  }) as typeof tasks.assertPosable;
  return { ...tasks, poseProbe, assertPosable };
});

let t: Tidepool | undefined;
afterEach(async () => {
  Object.assign(hook, UNHOOKED);
  await t?.stop();
  t = undefined;
});

const POSE = { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" };
const INTERVIEW = { type: "interview", title: "interview", hypothesis: "h", tier: "frontier", interview_targets: [{ provider: "anthropic", model: "claude-opus-4-6", effort: "high" }] };

/** 拾われた Interview の root。容器は hold して、後始末を回収済み観測の後ろに止める。 */
async function pickedRoot(name: string) {
  const board = await bootTidepool({ workspace: await makeWorkspace(name) });
  t = board;
  const root = (await api(board.baseUrl, "POST", "/api/tasks", INTERVIEW)).json;
  const session = String(sessionId(board.db, root.id));
  board.containers.hold(root.id);
  return { board, root, session, room: recordedInterviewRoom(board.db, root.id)!.path, checkout: checkoutOf(board.db, root.id) };
}

it("面接室の object が壊れていれば、pose_probe は自分で quarantine せずに failure question を登録して回収し、後始末が面接室を quarantine する —— question は2枚(ADR 0424 決定2・3 の前提)", async () => {
  const { board, root, session, room, checkout } = await pickedRoot("pose-reclaim-damaged-room");
  // 前の出題の写しを面接室に置き、面接室の側のその commit を壊す —— 次の写しの閉包の外なので、運ぶ段は入れ直さない(ADR 0425 決定1)。
  // 写しの閉包の中の損傷(#3814 の形)は運ぶ段が直す —— tests/pickup-clean-tree.test.ts
  writeFileSync(join(checkout, "notes.txt"), "not committed\n");
  const first = commitRoomCopy(board.db, taskRunPlaceForBoard(board.db, getTask(board.db, root.id)!, undefined)!, root.id, board.clock.now());
  // commit の日付は秒の粒度 —— 次の秒の出題し直しは別の commit を運ぶ
  await new Promise((resolve) => setTimeout(resolve, 1050 - (Date.now() % 1000)));
  const loose = join(room, ".git", "objects", first.slice(0, 2), first.slice(2));
  rmSync(loose);
  writeFileSync(loose, "not zlib");

  const res = await callAsTask(board, root.id, "pose_probe", POSE);

  await expectPoseReclaimed(board, root.id, session, res, first);
  expect(await servedQuarantineQuestion(board, "workspace", root.id)).toBeDefined();
  expect((await questions(board)).filter((question) => question.status === "todo")).toHaveLength(2);
});

it("記録の上で root の task の checkout が開いていなければ、pose_probe は素の protocol error でなく failure question を登録して回収し、後始末は解放する場所を自分で解く(ADR 0424 決定2)", async () => {
  const { board, root, session } = await pickedRoot("pose-reclaim-place-not-open");
  // 開いた event より後の pickup: この session の task の checkout は記録の上で開いていない
  appendEvent(board.db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_picked_up" }, at: board.clock.now() });

  const res = await callAsTask(board, root.id, "pose_probe", POSE);

  await expectPoseReclaimed(board, root.id, session, res, `the task checkout of ${root.id} is not open`);
});

it.each([
  ["an untyped throw from the posable check", () => {
    hook.posable = new Error("the posable check could not read the record");
    return "the posable check could not read the record";
  }],
  ["the staging gate's alternates invariant", () => {
    hook.alternates = true;
    return "borrows other objects through objects/info/alternates";
  }],
  ["a git on the board's copy of the root's tip", async () => {
    await shimGit({ fails: ["-- .claude", "fatal: the copy is broken"] });
    return "fatal: the copy is broken";
  }],
  ["a room-side read of the protected head", (room: string) => {
    const head = git(room, "rev-parse", "refs/heads/main");
    const loose = join(room, ".git", "objects", head.slice(0, 2), head.slice(2));
    rmSync(loose);
    writeFileSync(loose, "not zlib");
    return head;
  }],
  ["the record transaction's CONSTRAINT", () => {
    hook.record = new Database.SqliteError("UNIQUE constraint failed: events.id", "SQLITE_CONSTRAINT_UNIQUE");
    return "UNIQUE constraint failed: events.id";
  }],
  ["the record transaction's BUSY", () => {
    hook.record = new Database.SqliteError("database is locked", "SQLITE_BUSY");
    return "database is locked";
  }],
] as const)("pose_probe は %s を拒まず、失敗の文を載せた failure question を登録して回収し、出題・監査・資源の停止を記録しない(ADR 0424 決定2・3)", async (_, cause) => {
  const { board, root, session, room } = await pickedRoot("pose-reclaim-unfixable");
  const fragment = await cause(room);

  const res = await callAsTask(board, root.id, "pose_probe", POSE);
  Object.assign(hook, UNHOOKED);

  await expectPoseReclaimed(board, root.id, session, res, fragment);
});

/** 面接室で `id` が正しく読める —— 中身の名前が `id` に一致する(`cat-file -p` は別の中身の loose を通す)。 */
function readsWhole(room: string, id: string): boolean {
  try {
    const type = git(room, "cat-file", "-t", id);
    const body = execFileSync("git", ["-C", room, "cat-file", type, id]);
    return execFileSync("git", ["-C", room, "hash-object", "-t", type, "--stdin"], { input: body }).toString().trim() === id;
  } catch {
    return false;
  }
}

/** 面接室の loose の `id` を壊す(`not zlib`)か消す。 */
function damage(room: string, id: string, shape: "corrupt" | "missing"): void {
  const loose = join(room, ".git", "objects", id.slice(0, 2), id.slice(2));
  rmSync(loose);
  if (shape === "corrupt") writeFileSync(loose, "not zlib");
}

// #3904: ADR 0424 決定3 の前提「verb の時点の名前の場所の失敗は、後始末が一歩あとに同じ失敗を観測する」を面接室で固定する。後始末の確かめは
// root の tip の閉包を借りずに数え、閉包の外(前の出題の keep-around、main と無関係な root の履歴)の損傷も、運ぶ fetch が同じ object を読んで
// 落ちる。止まらずに直ったなら、retry の root は同じ失敗を繰り返さない —— どちらでもない形が、出題の失敗が回収され続ける形
it.each([
  ["the protected head commit is corrupt", "corrupt", (room: string) => git(room, "rev-parse", "refs/heads/main")],
  ["the protected head commit is missing", "missing", (room: string) => git(room, "rev-parse", "refs/heads/main")],
  ["an earlier probe's kept commit outside the probe's closure is missing", "missing", (_room: string, rootId: string, board: Tidepool, checkout: string) => {
    writeFileSync(join(checkout, "notes.txt"), "first\n");
    const first = commitRoomCopy(board.db, taskRunPlaceForBoard(board.db, getTask(board.db, rootId)!, undefined)!, rootId, board.clock.now());
    writeFileSync(join(checkout, "notes.txt"), "second\n");
    return first;
  }],
  ["the protected head commit is corrupt and the root's history does not contain it", "corrupt", (room: string, _rootId: string, _board: Tidepool, checkout: string) => {
    const branch = git(checkout, "symbolic-ref", "--short", "HEAD");
    git(checkout, "checkout", "-q", "--orphan", "unrelated");
    git(checkout, "commit", "-q", "--allow-empty", "-m", "unrelated");
    git(checkout, "branch", "-f", branch, "HEAD");
    git(checkout, "checkout", "-q", branch);
    git(checkout, "branch", "-D", "unrelated");
    return git(room, "rev-parse", "refs/heads/main");
  }],
] as const)("%s: pose_probe が回収した後、後始末は面接室を quarantine するか、その object を直す(#3904、ADR 0424 決定3 の前提)", async (_, shape, target) => {
  const { board, root, session, room, checkout } = await pickedRoot("pose-reclaim-teardown-observes");
  const id = target(room, root.id, board, checkout);
  damage(room, id, shape);

  const res = await callAsTask(board, root.id, "pose_probe", POSE);

  await expectPoseReclaimed(board, root.id, session, res, "");
  const stopped = (await servedQuarantineQuestion(board, "workspace", root.id)) !== undefined;
  expect(stopped || readsWhole(room, id)).toBe(true);
});

const keptRefs = (room: string) => git(room, "for-each-ref", "--format=%(refname)", "refs/keep-around/").split("\n").filter(Boolean).sort();

/** 面接室の Quarantine は立っておらず、面接室の全 ref(残った keep-around を含む)が基準と一致する。 */
async function expectRoomAtBaseline(board: Tidepool, rootId: string) {
  await vi.waitFor(async () => expect((await api(board.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  expect(await servedQuarantineQuestion(board, "workspace", rootId)).toBeUndefined();
  // 基準の行が無い名前は比べずに通るので、行があることも言う
  expect(holdsBaseline(board.db, rootId)).toBe(true);
  expect(() => compareAcceptanceRefs(board.db, recordedInterviewRoom(board.db, rootId)!, board.clock.now())).not.toThrow();
}

// #3932: 記録に無い keep-around は食い違いに見えるが、基準への予告と畳みは record transaction より前に commit されていて巻き戻らず、
// 出題の head を読む手はどれも ref でなく決定記録から引く。写しの commit の日付は秒の粒度なので、同じ秒の出し直しは同じ sha を予告し直す
it.each([
  ["次の秒", false],
  ["同じ秒", true],
] as const)("記録に失敗した出題の keep-around が面接室に残っても、%sの retry の出題は記録され、監査と受験者は記録された head を読み、面接室は quarantine されない", async (_, sameSecond) => {
  if (sameSecond) await fixGitDates();
  const { board, root, session, room, checkout } = await pickedRoot("pose-reclaim-leftover-ref");
  writeFileSync(join(checkout, "probe.txt"), "the environment\n");
  hook.record = new Database.SqliteError("database is locked", "SQLITE_BUSY");

  const failed = await callAsTask(board, root.id, "pose_probe", POSE);
  Object.assign(hook, UNHOOKED);

  const leftover = keptRefs(room);
  expect(leftover).toHaveLength(1);
  const lost = git(room, "rev-parse", leftover[0]!);
  expect(leftover).toEqual([`refs/keep-around/${lost}`]);
  expect(git(room, "show", `${lost}:probe.txt`)).toBe("the environment");
  await expectPoseReclaimed(board, root.id, session, failed, "database is locked");
  await expectRoomAtBaseline(board, root.id);
  expect(keptRefs(room)).toEqual(leftover);

  if (!sameSecond) await new Promise((resolve) => setTimeout(resolve, 1050 - (Date.now() % 1000)));
  const failure = (await questions(board)).find((question) => question.parent_id === root.id && question.status === "todo");
  expect((await api(board.baseUrl, "POST", `/api/tasks/${failure.id}/answer`, { answers: ["retry"] })).status).toBe(200);
  await runNow(board, root.id);
  expect(String(sessionId(board.db, root.id))).not.toBe(session);
  expect(board.worker.started.at(-1)!.id).toBe(root.id);
  const retried = checkoutOf(board.db, root.id);
  expect(retried).not.toBe(checkout);
  writeFileSync(join(retried, "probe.txt"), "the environment\n");

  const posed = await callAsTask(board, root.id, "pose_probe", POSE);

  expect(posed.isError, posed.content[0].text).toBeFalsy();
  const records = (await api(board.baseUrl, "GET", `/api/tasks/${root.id}/events`)).json.filter((event: any) => event.payload.interview_probe);
  expect(records).toHaveLength(1);
  const { head } = records[0].payload;
  expect(head === lost).toBe(sameSecond);
  expect(keptRefs(room)).toEqual([...new Set([...leftover, `refs/keep-around/${head}`])].sort());
  await expectRoomAtBaseline(board, root.id);

  const { audit_id: auditId } = JSON.parse(posed.content[0].text);
  await runNow(board, auditId);
  const envelope = JSON.parse((await callAsTask(board, auditId, "get_current_task", {})).content[0].text);
  expect(envelope.interview_audit.head).toBe(head);
  expect(git(envelope.interview_audit.interview_room, "rev-parse", "HEAD")).toBe(head);
  const accepted = await callAsTask(board, auditId, "complete_audit", { verdict: "accepted", findings: "the probe asks for the measured tier's work" });
  expect(accepted.isError, accepted.content[0].text).toBeFalsy();
  board.worker.exit(auditId);
  await expectRoomAtBaseline(board, root.id);

  const examinees = (await api(board.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.interview_root_id === root.id);
  expect(examinees).toHaveLength(1);
  await runNow(board, examinees[0].id);
  expect(board.worker.started.at(-1)!.id).toBe(examinees[0].id);
  expect(git(checkoutOf(board.db, examinees[0].id), "rev-parse", `task/${examinees[0].id}`)).toBe(head);
  await expectRoomAtBaseline(board, root.id);
});
