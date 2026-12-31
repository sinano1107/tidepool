import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { type GitHubAuth, RemoteSideError } from "../src/github-auth.js";
import { registerTask, taskCheckoutPath } from "../src/tasks.js";
import { NamedPlaceSideError, refreshProtectedBranch, releaseWorkspace } from "../src/workspace.js";
import {
  api,
  bootTidepool,
  commitWork,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  HUMAN_WEBUI,
  makeRemoteBackedWorkspace,
  makeWorkspace,
  mcpClient,
  prepareAtPickup,
  questions,
  registerWork,
  servedQuarantineQuestion,
  settleReviews,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

async function complete(board: Tidepool, taskId: string): Promise<void> {
  const client = await mcpClient(board.mcpBaseUrl, taskId);
  const res: any = await client.callTool({
    name: "complete_task",
    arguments: WORK_COMPLETION,
  });
  expect(res.isError ?? false).toBe(false);
  await client.close();
}

// ADR 0052 決定7: 「クリーンに戻す」には**休止位置**も含まれる。理由は盤面の正しさでは
// なく**人間の誤読**である —— 人間はホスト上でその checkout を覗く。ADR 0356 決定1 の後は worker が task の checkout で
// 走るので、名前の場所の HEAD は保護ブランチを離れない(旧: 解放が HEAD をタスクブランチから保護ブランチへ戻していた)。
it("session の間も解放の後も名前の場所は保護ブランチに居て、成果は解放でタスクブランチに届く(ADR 0356 決定1)", async () => {
  const ws = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "leaves work behind");
  await t.clock.advance(HOUR);
  expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  commitWork(taskCheckoutPath(t.db, task.id)!, "notes.txt", "half-finished work\n");
  // 解放は pickup の契機(ADR 0119 決定3)—— 統合点レビューが空いた checkout を動かす前の
  // 休止位置を見るため、次の pickup を止めておく
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });

  await complete(t, task.id);

  expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(git(ws.path, "status", "--porcelain")).toBe("");
  // 退避そのものは無傷 — WIP はタスクブランチに残っている
  expect(git(ws.path, "show", `task/${task.id}:notes.txt`)).toBe("half-finished work");
});

// remote 正本を宣言した workspace では、休止位置は「ローカルの保護ブランチ」ではなく
// 「リモートに追従したローカルの保護ブランチ」である。追従させずに戻すと、覗いた人間は
// merge 済みのはずの成果が無い main を見る。
it("remote 正本を宣言した workspace では、休止位置がリモートへ追従している", async () => {
  const { workspace, publish } = await makeRemoteBackedWorkspace("sandbox");
  publish("merged.txt", "landed on the remote\n", "merge on the remote");

  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "runs while the remote moves");
  await t.clock.advance(HOUR);
  // 解放が撃つ pickup(ADR 0119 決定3)に休止位置を動かさせない
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });
  await complete(t, task.id);

  expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(git(workspace.path, "rev-parse", "main")).toBe(
    git(workspace.path, "rev-parse", "refs/remotes/origin/main"),
  );
  expect(git(workspace.path, "show", "main:merged.txt")).toBe("landed on the remote");
});

/** 盤面の身元の token の取得。`down` の間は仲介に届かない。 */
function brokerThatGoesDown() {
  const broker = { down: false };
  const ensureToken = async () => {
    if (broker.down) throw new RemoteSideError("the token broker is unreachable");
  };
  return { broker, githubAuth: { ensureToken, env: () => process.env } as unknown as GitHubAuth };
}

// ADR 0553 決定6: 成果はその前に名前の場所へ着いていて、同じ fetch を次の pickup がやり直す
it.each(["fetch", "token の取得"])("後始末の%sが remote の側の失敗で落ちても、ログに出して後始末を終え、次の task は fetch し直した保護ブランチから始まる", async (failing) => {
  const { workspace, publish } = await makeRemoteBackedWorkspace("sandbox");
  const origin = workspace.repo!;
  const { broker, githubAuth } = brokerThatGoesDown();
  t = await bootTidepool({ workspace, githubAuth });
  const first = await registerWork(t, "ends while the remote is down");
  await t.clock.advance(HOUR);
  const checkout = taskCheckoutPath(t.db, first.id)!;
  commitWork(checkout, "notes.txt", "the work\n");
  publish("merged.txt", "landed on the remote\n", "merge on the remote");
  // 解放が撃つ pickup(ADR 0119 決定3)に、落ちている remote へ fetch させない
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const setDown = (down: boolean) => {
    if (failing === "fetch") renameSync(down ? origin : `${origin}-away`, down ? `${origin}-away` : origin);
    else broker.down = down;
  };

  setDown(true);
  await complete(t, first.id);
  await vi.waitFor(() => expect(existsSync(checkout)).toBe(false));

  expect(logged.mock.calls.map(([line]) => line)).toContainEqual(expect.stringContaining(`[teardown] task ${first.id}`));
  expect(await questions(t)).toEqual([]);
  expect(git(workspace.path, "symbolic-ref", "--short", "HEAD")).toBe("main");

  setDown(false);
  settleReviews(t.db, t.clock.now());
  const next = await registerWork(t, "starts after the remote is back");
  await api(t.baseUrl, "POST", "/api/pause", { paused: false });
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toContain(next.id));
  const nextCheckout = taskCheckoutPath(t.db, next.id)!;
  expect(git(nextCheckout, "show", "HEAD:merged.txt")).toBe("landed on the remote");
});

// ADR 0243 決定4: 解放の休止位置の ff も口を通る —— ローカルの保護ブランチの行は ff 先の1値に畳まれる
it("remote-backed の解放が休止位置の ff でローカルの保護ブランチを進めると、基準のその行は ff 先の1値になる", async () => {
  const { workspace, publish } = await makeRemoteBackedWorkspace("sandbox");
  const db = openDb(":memory:");
  const now = new Date("2026-10-22T00:00:00.000Z");
  const task = registerTask(db, { type: "work", title: "work", purpose: "release while the remote moves", completion_criteria: "released" }, now, ...HUMAN_WEBUI);
  const place = await prepareAtPickup(db, workspace, task);
  const pickedUp = git(workspace.path, "rev-parse", "main");
  publish("merged.txt", "landed on the remote\n", "merge on the remote");
  // 写しは口を通して進める(後始末の fetch の代わり)
  await refreshProtectedBranch(db, workspace, undefined, () => now, null);
  commitWork(place.path, "notes.txt", "work\n");
  releaseWorkspace(db, place, task, now);
  const parked = git(workspace.path, "rev-parse", "main");
  expect(parked).not.toBe(pickedUp);

  // 同じ基準で次の pickup が比べる: 行が ff 先の1値なら、pickup の位置へ戻したローカルの保護ブランチは ff 先の値から動いたと名指しされる
  // (旧: 解放をやり直して比べた —— ADR 0356 決定2 の後、解放を刻んだ再実行は削除だけを撃つ)
  git(workspace.path, "update-ref", "refs/heads/main", pickedUp);
  const next = registerTask(db, { type: "work", title: "next", purpose: "pick up after the rollback", completion_criteria: "never runs" }, now, ...HUMAN_WEBUI);

  await expect(prepareAtPickup(db, workspace, next)).rejects.toThrow(`was: ${parked} refs/heads/main`);
  db.close();
});

// ff できない = 帯域外の手作業でローカルの保護ブランチが分岐している。盤面はそれを
// 黙って捨てない(`checkout -B` で上書きすれば人間の作業が消える)—— quarantine に
// 落として人間に見せる。休止位置への追従は pickup の鮮度の段にもあるので(issue #2223)、
// 落ちるのは走る前である。
it("ローカルの保護ブランチが分岐していて ff できなければ quarantine に落ちる", async () => {
  const { workspace, publish } = await makeRemoteBackedWorkspace("sandbox");
  // 帯域外の手作業: ホスト上でローカル main に直接コミットした
  writeFileSync(join(workspace.path, "by-hand.txt"), "committed on the host\n");
  git(workspace.path, "add", "-A");
  git(workspace.path, "commit", "-m", "out-of-band local work");
  // リモート側は別の道を進んだ
  publish("merged.txt", "landed on the remote\n", "merge on the remote");

  t = await bootTidepool({ workspace });
  await registerWork(t, "runs on a diverged clone");
  await t.clock.advance(HOUR);

  expect(t.worker.started).toEqual([]);
  const question = await servedQuarantineQuestion(t, "workspace", workspace.name);
  expect(question?.title).toContain("workspace sandbox needs human attention");
  // 人間の帯域外コミットは消えていない
  expect(git(workspace.path, "show", "main:by-hand.txt")).toBe("committed on the host");
});

// 分岐の**片側だけ**の姿。ローカルが先行しているだけならリモートへの ff は「もう最新」
// として通ってしまうが、休止位置としては嘘である —— そこに載っているのは push されて
// いないローカル専用のコミットで、リモートを見ている人間の理解と食い違う。決定7 が
// 求めているのは「ff コマンドが成功したこと」ではなく「リモートへ追従していること」
// なので、検査は位置の一致で行う(/code-review Spec 軸の指摘)。休止位置への追従は
// pickup の鮮度の段にもあるので(issue #2223)、走る前に後始末と同じ理由の文で落ちる。
it("ローカルの保護ブランチがリモートより先行しているだけでも、pickup の準備が後始末の休止位置と同じ理由で拒む", async () => {
  const { workspace } = await makeRemoteBackedWorkspace("sandbox");
  // 帯域外の手作業: ホスト上でローカル main に直接コミットしたが push していない。
  // リモートは動いていないので、ff は「もう最新」として黙って成功する
  writeFileSync(join(workspace.path, "by-hand.txt"), "committed on the host\n");
  git(workspace.path, "add", "-A");
  git(workspace.path, "commit", "-m", "out-of-band local work, never pushed");
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "work", purpose: "pick up an ahead checkout", completion_criteria: "never runs" }, new Date("2026-10-19T00:00:00.000Z"), ...HUMAN_WEBUI);

  await expect(prepareAtPickup(db, workspace, task)).rejects.toThrow(
    "workspace sandbox: local 'main' is ahead of refs/remotes/origin/main — out-of-band local commits were never pushed",
  );
  expect(git(workspace.path, "show", "main:by-hand.txt")).toBe("committed on the host");
  expect(git(workspace.path, "branch", "--list", `task/${task.id}`)).toBe("");
  db.close();
});

it.each(["ahead", "diverged"] as const)("保護ブランチがリモートより %s の名前の場所の休止は、名前の場所の側の失敗で拒む(ADR 0433 決定4)", async (shape) => {
  const { workspace, publish } = await makeRemoteBackedWorkspace("sandbox");
  writeFileSync(join(workspace.path, "by-hand.txt"), "committed on the host\n");
  git(workspace.path, "add", "-A");
  git(workspace.path, "commit", "-m", "out-of-band local work");
  if (shape === "diverged") publish("merged.txt", "landed on the remote\n", "merge on the remote");
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "work", purpose: "pick up", completion_criteria: "never runs" }, new Date("2026-10-19T00:00:00.000Z"), ...HUMAN_WEBUI);

  // pickup の門は名前の場所の失敗を `PickupGateError` で包む
  await expect(prepareAtPickup(db, workspace, task)).rejects.toMatchObject({ cause: expect.any(NamedPlaceSideError) });
  db.close();
});
