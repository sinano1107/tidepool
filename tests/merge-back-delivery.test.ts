import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, listEvents } from "../src/events.js";
import { type GitHubAuth, networkDestination } from "../src/github-auth.js";
import { editThroughHumanDoor, quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { contentLeftBehindLocally, createLanding, registerPrPromotionFailureQuestion } from "../src/landing.js";
import { GIVE_UP_THE_LOST_REFS, registerQuarantine } from "../src/quarantine.js";
import { cancelTaskDirectly, completeTask, declarePremiseBreach, fillEmptyWorkspace, getTask, listBoard, listChildren, logDecision, mergeBackNeedsWorkbench, nextSlotTask, pickupTask, presentTask, registerFailureQuestion, registerResolver, registerTask, resolverMarkOf, type Task } from "../src/tasks.js";
import { markTeardown } from "../src/teardown.js";
import { workbenchPath } from "../src/workbench.js";
import { acceptWorkerTip, quarantineWorkspace, recordPublishedDeclaredRepo, redoMergeBacks, releaseWorkspace, taskRunPlaceForBoard, type WorkspaceConfig } from "../src/workspace.js";
import { FakeGitHubClient, unusedLanding } from "./fakes.js";
import { checkoutTaskBranch, commitWork, completeAtGate, completeOnTaskBranch, failQuarantineQuestion, failRefWrite, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, HUMAN_WORK_COMPLETION, makeLandingWorkspace, prepareAtPickup, quarantineQuestion, WORK_COMPLETION } from "./harness.js";
import { afterEachPush, attachUnsettledChild, completeResolver, convergeOn, fellMergeBackResolver, finish, landingWork, openBoard, openPushedPr, promotionFailures, resolversOf, settleRepairNotMergedBack, tearDownRepair } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";
import { type Board, boardWithParent, childOf, completedChild, openReceivers, receivingLanding, resolveInWorkbench, takeInReceiver } from "./workbench-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// ADR 0492 決定1・4・5: 子の内容を帰り先へ運ぶのは収束の書く先の pass —— 後始末は収束を突くだけで自分では merge back しない。
// ここが収束の継ぎ目(domain、実 git)で述べる唯一の場所(ADR 0107)。

afterEach(() => {
  vi.restoreAllMocks();
});

/** 完了の後始末そのもの(解放)—— 収束を突かない。帰り先へ運ぶのは収束だけ。 */
const tornDown = (b: Board) => (place: Parameters<typeof releaseWorkspace>[1], task: Task) => releaseWorkspace(b.db, place, task, b.clock.now(), true, undefined, undefined, true);

/** `branch` が `task/<id>` の内容を履歴に持つか。 */
const holds = ({ ws }: { ws: Pick<WorkspaceConfig, "path"> }, branch: string, id: string) => {
  try {
    git(ws.path, "merge-base", "--is-ancestor", `task/${id}`, branch);
    return true;
  } catch {
    return false;
  }
};

it("後始末は帰り先へ merge back せず、その後の収束の書く先の pass が clean な内容を運ぶ", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b), file: "child.txt" });
  const target = `task/${b.parent.id}`;
  expect(holds(b, target, child.id)).toBe(false);

  await receivingLanding(b).converge();

  expect(holds(b, target, child.id)).toBe(true);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  expect(getTask(b.db, b.parent.id)!.status).toBe("todo");
});

it("根に PR が開いていて failure question がある間も、その下の書く先への配達は走る", async () => {
  const { workspace, db, clock, work, landing } = await openPushedPr("deliver-under-stopped-root", "escalate");
  finish(db, clock, work);
  registerPrPromotionFailureQuestion(db, getTask(db, work.id)!, "push failed earlier", clock.now());
  const repair = await settleRepairNotMergedBack(db, clock, workspace, work.id);
  releaseWorkspace(db, taskRunPlaceForBoard(db, repair, () => workspace), getTask(db, repair.id)!, clock.now(), true, undefined, undefined, true);
  expect(holds({ ws: workspace }, `task/${work.id}`, repair.id)).toBe(false);

  await landing.converge();

  expect(holds({ ws: workspace }, `task/${work.id}`, repair.id)).toBe(true);
});

// ADR 0492 決定5・6: 根の追いつきの作業台は、その question が開いている間 `task/<root>` の生きている受け手 —— 盤面の配達はそこに書かない
it("根の追いつきの作業台の question が開いている間は、その根の書く先へ配達しない", async () => {
  const { workspace, db, clock, work, landing } = await openPushedPr("deliver-held-by-catch-up-workbench", "escalate");
  finish(db, clock, work);
  registerPrPromotionFailureQuestion(db, getTask(db, work.id)!, "the catch-up conflicted", clock.now(), undefined, null, false, "refs/remotes/origin/main");
  const repair = await settleRepairNotMergedBack(db, clock, workspace, work.id);
  releaseWorkspace(db, taskRunPlaceForBoard(db, repair, () => workspace), getTask(db, repair.id)!, clock.now(), true, undefined, undefined, true);

  await landing.converge();

  expect(holds({ ws: workspace }, `task/${work.id}`, repair.id)).toBe(false);
});

it("書く先への配達は同じ収束の根の push より前に走り、push した head が子の内容を持つ", async () => {
  const { workspace, db, clock, work, landing } = await openPushedPr("deliver-before-root-push", "escalate");
  finish(db, clock, work);
  const repair = await settleRepairNotMergedBack(db, clock, workspace, work.id);
  releaseWorkspace(db, taskRunPlaceForBoard(db, repair, () => workspace), getTask(db, repair.id)!, clock.now(), true, undefined, undefined, true);

  await expect(landing.converge()).resolves.toEqual([{ taskId: work.id, verdict: { kind: "landed", form: "open_pull_request_updated", prNumber: 1 } }]);

  const pushed = git(workspace.head_repo!, "rev-parse", `task/${work.id}`);
  expect(holds({ ws: workspace }, pushed, repair.id)).toBe(true);
  expect(promotionFailures(db, work.id)).toEqual([]);
});

it("深い書く先から運ぶ —— 孫を子へ運んでから子を親へ運び、親への merge は1回で済む", async () => {
  const b = await boardWithParent();
  const register = (title: string, parent_id: string) => registerTask(b.db, { type: "work", title, purpose: "why", completion_criteria: "done", parent_id }, b.clock.now(), ...HUMAN_WEBUI);
  const child = register("child", b.parent.id);
  const grandchild = register("grandchild", child.id);
  git(b.ws.path, "branch", `task/${child.id}`, "main");
  git(b.ws.path, "branch", `task/${grandchild.id}`, "main");
  await completedChild(b, { release: tornDown(b), child: grandchild, file: "grandchild.txt" });
  await completedChild(b, { release: tornDown(b), child, file: "child.txt" });
  const target = `task/${b.parent.id}`;
  const before = git(b.ws.path, "rev-parse", target);

  await receivingLanding(b).converge();

  expect(holds(b, target, grandchild.id)).toBe(true);
  expect(git(b.ws.path, "rev-list", "--count", "--merges", "--first-parent", `${before}..${target}`)).toBe("1");
});

it.each([
  ["走っている", (b: Board) => void pickupTask(b.db, b.parent, "deckhand", b.clock.now())],
  ["後始末の途中の", (b: Board) => markTeardown(b.db, b.parent.id, b.clock.now())],
])("持ち主が%s書く先には、clean な内容も運ばない", async (_, hold) => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b), file: "child.txt" });
  hold(b);

  await receivingLanding(b).converge();

  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(false);
});

// ADR 0492 決定2・3: agent の書く先の conflict は、盤面が書く先の持ち主の子に立てる解き手が受ける
it("agent の書く先で conflict すれば Quarantine も作業台も立てず、盤面が書く先の持ち主の子に解き手を立て、次の収束は受け手を重ねない", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  const target = `task/${b.parent.id}`;

  await receivingLanding(b).converge();
  await receivingLanding(b).converge();

  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  expect(openReceivers(b.db)).toEqual([]);
  const [resolver, ...more] = resolversOf(b.db, b.parent.id);
  expect(more).toEqual([]);
  expect(resolverMarkOf(b.db, resolver!.id)).toEqual({ target, counterpart: `refs/heads/task/${child.id}` });
  expect(listEvents(b.db, resolver!.id).find(({ kind }) => kind === "task_registered")?.actor_id).toBe(BOARD_ACTOR_ID);
  expect(resolver!.purpose).toContain("these paths conflicted, with zdiff3 conflict markers: work.txt.");
  expect(holds(b, target, child.id)).toBe(false);
});

// ADR 0492 決定2・3: 解き手が進行中の merge を解いて完了すると、その merge back が運ばれる側の内容ごと書く先へ帰り、持ち主の block が外れる
it("解き手が merge を解いて完了すると、運ばれる側の内容が書く先に届き、持ち主は pickup される", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const [resolver] = resolversOf(b.db, b.parent.id);

  await completeResolver(b.db, b.clock, b.ws, resolver!, (checkout) => writeFileSync(join(checkout, "work.txt"), "from the parent\nfrom the child\n"));

  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(true);
  expect(git(b.ws.path, "show", `task/${b.parent.id}:work.txt`)).toBe("from the parent\nfrom the child");
  expect(nextSlotTask(b.db)?.id).toBe(b.parent.id);
});

it("配達で書く先がすでに子を含むと分かれば、子の区切りが閉じる", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const [resolver] = resolversOf(b.db, b.parent.id);
  await completeResolver(b.db, b.clock, b.ws, resolver!, (checkout) => writeFileSync(join(checkout, "work.txt"), "from the parent\nfrom the child\n"));
  await receivingLanding(b).converge();

  const target = `task/${b.parent.id}`;
  const carried = `task/${child.id}`;
  const next = registerResolver(b.db, b.parent, { mark: { target, counterpart: `refs/heads/${carried}` }, conflicted: ["work.txt"], prNumber: null }, b.clock.now())!;
  completeTask(b.db, next, WORK_COMPLETION, "worker", b.clock.now(), "worker");
  expect(mergeBackNeedsWorkbench(b.db, target, carried, "refs/heads/main")).toBe(false);
});

// ADR 0507 決定1(#4762): 書く先の側だけを残した解決は書く先と同じ tree でも、履歴で読んで運ぶ —— 運ばれる側もその解決で届く
it("解き手が書く先の側だけを残して完了すると、その解決が書く先へ運ばれ、2本目の解き手は立たない", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  const target = `task/${b.parent.id}`;
  await receivingLanding(b).converge();
  const [resolver] = resolversOf(b.db, b.parent.id);

  await completeResolver(b.db, b.clock, b.ws, resolver!, (checkout) => writeFileSync(join(checkout, "work.txt"), "from the parent\n"));
  await receivingLanding(b).converge();

  expect(holds(b, target, resolver!.id)).toBe(true);
  expect(holds(b, target, child.id)).toBe(true);
  expect(git(b.ws.path, "show", `${target}:work.txt`)).toBe("from the parent");
  expect(resolversOf(b.db, b.parent.id)).toHaveLength(1);
  expect(openReceivers(b.db)).toEqual([]);
});

// ADR 0507 帰結: 盤面が書く値どうしで内容は同じでも履歴が収束していない子は、tree の変わらない merge commit を1つ積んで届く
it("書く先と同じ内容を持つが履歴の収束していない子は、書く先の tree を変えない merge で届く", async () => {
  const b = await boardWithParent();
  // 親の commit と同じ秒に同じ親・tree・文で作れば同じ commit になる —— 別の道で作った同じ変更にする
  const work = (checkout: string) => git(checkout, "commit", "--quiet", "--amend", "-m", "the same change, made apart");
  const child = await completedChild(b, { release: tornDown(b), body: "from the parent\n", work });
  const target = `task/${b.parent.id}`;
  const [tip, tree] = git(b.ws.path, "rev-parse", target, `${target}^{tree}`).split("\n");

  await receivingLanding(b).converge();

  expect(git(b.ws.path, "rev-parse", `${target}^1`, `${target}^2`, `${target}^{tree}`)).toBe([tip, git(b.ws.path, "rev-parse", `task/${child.id}`), tree].join("\n"));
  expect(resolversOf(b.db, b.parent.id)).toEqual([]);
});

// ADR 0492 決定7: 人間担当の書く先(書き始めたかに依らない)には解き手を立てず、作業台と question が受ける
it("人間担当の書く先で conflict すれば Quarantine を立てず、書く先の持ち主に作業台と question を受け手として立て、次の収束は受け手を重ねない", async () => {
  const b = await boardWithParent({ assignee: HUMAN_ACTOR_ID });
  const child = await completedChild(b, { release: tornDown(b) });
  const target = `task/${b.parent.id}`;
  const source = `task/${child.id}`;

  await receivingLanding(b).converge();
  await receivingLanding(b).converge();

  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  const [question, ...more] = openReceivers(b.db, { target });
  expect(more).toEqual([]);
  expect(resolversOf(b.db, b.parent.id)).toEqual([]);
  expect(question).toMatchObject({ parent_id: b.parent.id, question_merge_back_carried: source });
  const workbench = realpathSync(workbenchPath(b.base, { task: b.parent.id }, source));
  expect(question!.purpose).toBe(
    `${source} does not merge cleanly into '${target}'. The board opened the workbench at ${workbench} for it. There, on ${target}, run \`git merge board/${source}\` ` +
      `and resolve the conflict (or, in your own clone with the workbench as a remote: fetch it, \`git merge <remote>/board/${source}\`, and push ${target} to it). ` +
      `Your tip must contain both ${target} as the board has it now (\`board/${target}\`) and ${source}, with nothing uncommitted. ` +
      `To discard ${source}'s work instead, record that with \`git merge -s ours board/${source}\`. Then answer \`take in\`.`,
  );
  expect(holds(b, target, child.id)).toBe(false);
});

// ADR 0492 決定6: 作業台が受け手なのは question が開いている間だけ —— question の無いディスクの作業台は書く先を塞がない(ADR 0382 決定1・6: 鍵の違う
// 作業台も、自分の鍵の作りかけも、clean な配達を止めない)
it.each<[string, (b: Board, carried: string) => string]>([
  [
    "別の子 X の作業台に書く先の祖先の古い tip がある",
    (b) => {
      const other = registerTask(b.db, { type: "work", title: "x", purpose: "why", completion_criteria: "done", parent_id: b.parent.id }, b.clock.now(), ...HUMAN_WEBUI);
      const leftover = workbenchPath(b.base, { task: b.parent.id }, `task/${other.id}`);
      mkdirSync(dirname(leftover), { recursive: true });
      git(b.ws.path, "clone", "--quiet", "--branch", `task/${b.parent.id}`, b.ws.path, leftover);
      git(leftover, "reset", "--quiet", "--hard", "HEAD~1");
      return leftover;
    },
  ],
  [
    "子 Y 自身の鍵に書く先の branch の無い作りかけがある",
    (b, carried) => {
      const leftover = workbenchPath(b.base, { task: b.parent.id }, carried);
      mkdirSync(dirname(leftover), { recursive: true });
      git(b.base, "init", "--quiet", "--initial-branch=main", leftover);
      return leftover;
    },
  ],
])("question の無い作業台が残っていても(%s)、収束の書く先の pass は clean な子 Y を運び、受け手を立てず、作業台に触れない", async (_case, leave) => {
  const b = await boardWithParent();
  let leftover = "";
  const y = await completedChild(b, {
    file: "y.txt",
    work: (_checkout, task) => {
      leftover = leave(b, `task/${task.id}`);
    },
    release: tornDown(b),
  });

  await receivingLanding(b).converge();

  expect(holds(b, `task/${b.parent.id}`, y.id)).toBe(true);
  expect(openReceivers(b.db)).toEqual([]);
  expect(existsSync(leftover)).toBe(true);
});

it("受け手が生きている書く先には、別の子の clean な内容も運ばない", async () => {
  const b = await boardWithParent();
  const conflicting = childOf(b);
  // 新しい行から運ぶので、受け手が無ければこの clean な子が先に運ばれる
  const clean = childOf(b);
  await completedChild(b, { release: tornDown(b), child: conflicting });
  await receivingLanding(b).converge();
  await completedChild(b, { release: tornDown(b), child: clean, file: "clean.txt" });

  await receivingLanding(b).converge();

  expect(holds(b, `task/${b.parent.id}`, clean.id)).toBe(false);
});

// ADR 0492 決定7 / ADR 0459 決定5: 人間が実装した持ち主の書く先と、人間しか書けない path・gitlink に当たる conflict は、解き手を立てず初めから作業台が受ける
it.each<[string, (b: Board) => Promise<unknown>]>([
  [
    "書く先の持ち主を人間が実装した",
    async (b) => {
      completeOnTaskBranch(b.db, b.parent, HUMAN_WEBUI[0], b.clock.now(), WORK_COMPLETION, "webui");
      await completedChild(b, { release: tornDown(b) });
    },
  ],
  [
    "conflict が人間しか書けない path に当たる",
    async (b) => {
      commitOnParent(b, (repo) => commitWork(repo, ".mcp.json", '{"side": "parent"}\n'));
      await completedChild(b, { release: tornDown(b), file: ".mcp.json", body: '{"side": "child"}\n', ungated: true });
    },
  ],
  [
    "conflict が gitlink に当たる",
    async (b) => {
      commitOnParent(b, (repo) => pointGitlink(repo, "1"));
      await completedChild(b, { release: tornDown(b), file: "other.txt", work: (checkout) => pointGitlink(checkout, "2"), ungated: true });
    },
  ],
])("%sなら、解き手を立てず作業台と question が受ける", async (_, conflict) => {
  const b = await boardWithParent();
  await conflict(b);

  await receivingLanding(b).converge();

  expect(resolversOf(b.db, b.parent.id)).toEqual([]);
  expect(openReceivers(b.db, { target: `task/${b.parent.id}` })).toHaveLength(1);
});

// ADR 0492 決定7: 運ばれる側が人間担当の work でも、書く先が agent のブランチなら解き手が受ける
it("人間担当の子の内容を agent の書く先へ運ぶ conflict は、解き手が受ける", async () => {
  const b = await boardWithParent();
  const human = registerTask(b.db, { type: "work", title: "human child", purpose: "why", completion_criteria: "done", parent_id: b.parent.id, assignee: HUMAN_ACTOR_ID }, b.clock.now(), ...HUMAN_WEBUI);
  checkoutTaskBranch(b.db, b.ws, human.id, "main");
  commitWork(b.ws.path, "work.txt", "from the human child\n");
  git(b.ws.path, "checkout", "--quiet", "main");
  completeOnTaskBranch(b.db, human, HUMAN_WEBUI[0], b.clock.now(), HUMAN_WORK_COMPLETION, "webui");

  await receivingLanding(b).converge();

  expect(resolversOf(b.db, b.parent.id)).toHaveLength(1);
  expect(openReceivers(b.db)).toEqual([]);
});

// ADR 0503 決定5: 修理で運ばれる側が進んでも、書く先に届くまで同じ区切り。
it("修理で C が進んでも、同じ書く先への3本目は作業台が受ける", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  const target = `task/${b.parent.id}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const resolver = registerResolver(b.db, b.parent, { mark: { target, counterpart: `refs/heads/task/${child.id}` }, conflicted: ["work.txt"], prNumber: null }, b.clock.now())!;
    const values = { target: git(b.ws.path, "rev-parse", target), counterpart: git(b.ws.path, "rev-parse", `task/${child.id}`) };
    appendEvent(b.db, { taskId: resolver.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_checkout_opened", path: "/gone", resolver_values: values }, at: b.clock.now() });
    completeTask(b.db, resolver, WORK_COMPLETION, "worker", b.clock.now(), "worker");
  }
  const repair = await settleRepairNotMergedBack(b.db, b.clock, b.ws, child.id);
  releaseWorkspace(b.db, taskRunPlaceForBoard(b.db, repair, () => b.ws), repair, b.clock.now(), true, undefined, undefined, true);

  await receivingLanding(b).converge();

  expect(resolversOf(b.db, b.parent.id)).toHaveLength(2);
  expect(openReceivers(b.db, { target })).toHaveLength(1);
});

/** 書く先の持ち主の子を、子のブランチを盤面が切る形(最初の pickup が書く先から fork する)で登録する —— 基準を撮った後に登録する子。 */
const laterChild = ({ db, clock, parent }: Board) =>
  registerTask(db, { type: "work", title: "later child", purpose: "why", completion_criteria: "done", parent_id: parent.id }, clock.now(), ...HUMAN_WEBUI);

/** 未決着の解き手 `resolver` の作業中に、その後に登録した兄弟が書く先の `work.txt` を変えて完了する(書く先は解き手が専有しているので待つ)。
 *  その後に解き手が両側を並べて解いて完了し、後始末が突く書く先の pass は新しい兄弟を先に運ぶ —— 解き手自身の merge back が conflict する。 */
async function resolverOutrun(b: Board, resolver: Task, sibling: string) {
  await completedChild(b, { release: tornDown(b), child: laterChild(b), body: `from ${sibling}\n` });
  await completeResolver(b.db, b.clock, b.ws, resolver, (checkout) => writeFileSync(join(checkout, "work.txt"), `${readFileSync(join(checkout, "work.txt"), "utf8").split("\n").filter((line) => !/^(<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)/.test(line)).join("\n")}\n`));
}

// ADR 0492 決定2: 解き手自身の merge back の conflict も同じ道で受け、それは同じ内容の次の1本に数える —— R1 の merge back が conflict して立つ R2 は
// C の2本目、R2 の merge back も届かなければ作業台と question
it("解き手自身の merge back が conflict すれば同じ内容の2本目の解き手が立ち、その merge back も conflict すれば作業台と question が受ける —— 間に修理が C を進めても数えは続く", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  const target = `task/${b.parent.id}`;
  await receivingLanding(b).converge();
  const [first] = resolversOf(b.db, b.parent.id);
  // 修理の子が task/<C> を進める —— R1 が pickup で記録し運ぶのは古い C で、R1 の merge back の前に C は新しい tip へ動く
  const repair = await settleRepairNotMergedBack(b.db, b.clock, b.ws, child.id);
  releaseWorkspace(b.db, taskRunPlaceForBoard(b.db, repair, () => b.ws), repair, b.clock.now(), true, undefined, undefined, true);

  await resolverOutrun(b, first!, "sibling one");
  expect(holds(b, `task/${child.id}`, repair.id)).toBe(true);

  const second = resolversOf(b.db, b.parent.id)[1]!;
  expect(resolverMarkOf(b.db, second.id)).toEqual({ target, counterpart: `refs/heads/task/${first!.id}` });
  expect(openReceivers(b.db)).toEqual([]);

  await resolverOutrun(b, second, "sibling two");

  expect(resolversOf(b.db, b.parent.id)).toHaveLength(2);
  expect(openReceivers(b.db, { target, carried: `task/${second.id}` })).toHaveLength(1);
});

// ADR 0492 決定5: 完了した解き手の後始末が終わるまで、書く先はその解き手の手にある —— その間に運ばれる側を直接試して2本目の解き手を立てない
it("完了した解き手の後始末の途中は、その書く先へ運ばれる側を試さず、解き手を重ねない", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const [resolver] = resolversOf(b.db, b.parent.id);
  const place = await prepareAtPickup(b.db, b.ws, resolver!);
  writeFileSync(join(place.path, "work.txt"), "from the parent\nfrom the child\n");
  git(place.path, "commit", "--quiet", "--all", "--no-edit");
  completeAtGate(b.db, resolver!, acceptWorkerTip(b.db, place, resolver!.id, b.clock.now(), "completion_gate").tip, b.clock.now());
  markTeardown(b.db, resolver!.id, b.clock.now());

  await receivingLanding(b).converge();

  expect(resolversOf(b.db, b.parent.id)).toHaveLength(1);
  expect(openReceivers(b.db)).toEqual([]);
  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(false);
});

/** 書く先 `task/<親>` に `change` で commit を1つ足す(子の最初の pickup の前 —— 基準を撮る前に名前の場所へ書く)。 */
function commitOnParent(b: Board, change: (repo: string) => void): void {
  git(b.ws.path, "checkout", "--quiet", `task/${b.parent.id}`);
  change(b.ws.path);
  git(b.ws.path, "checkout", "--quiet", "main");
}

/** `mod` を gitlink にして `digit` を並べた commit を指させ、commit する。 */
function pointGitlink(repo: string, digit: string): void {
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${digit.repeat(40)},mod`);
  git(repo, "commit", "--quiet", "-m", `point mod at ${digit}`);
}

/** 解き手が倒れる手(ADR 0492 決定8)のうち、failure question で abandon される。 */
const abandonResolver = async (b: Board, resolver: Task) => {
  registerFailureQuestion(b.db, resolver, "the resolver failed", "the session ended", b.clock.now());
  const question = listChildren(b.db, resolver.id).find(({ type }) => type === "question")!;
  await submitAnswer({ db: b.db, pollNow: () => {}, landing: unusedLanding, workspace: b.ws, workspacesDir: b.base }, question, [question.question_cancel_option!], undefined, () => b.clock.now(), "webui");
};

/** agent の書く先の conflict に立った解き手が `fall` で倒れ、次の収束が受け手を立てた盤面。 */
async function fallenToWorkbench(fall: (b: Board, resolver: Task) => unknown) {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  await fall(b, resolversOf(b.db, b.parent.id)[0]!);
  await receivingLanding(b).converge();
  return { b, child };
}

// ADR 0492 決定8: 作業台を開くのは解き手が託した・abandon された・人間が解き手を cancel した・2本で届かなかったとき(託すと託す行為が question を立てる)
it.each([
  ["人間が cancel した", (b: Board, resolver: Task) => void cancelTaskDirectly(b.db, resolver, null, b.clock.now(), {}, "webui")],
  ["failure question で abandon された", abandonResolver],
])("解き手が%sら、次の収束は解き手を立て直さず、作業台と question を受け手に立てる", async (_, fall) => {
  const { b, child } = await fallenToWorkbench(fall);

  expect(resolversOf(b.db, b.parent.id).map(({ status }) => status)).toEqual(["cancelled"]);
  expect(openReceivers(b.db, { target: `task/${b.parent.id}`, carried: `task/${child.id}` })).toHaveLength(1);
});

// ADR 0492 決定8: 倒れた解き手が作業台へ倒すのは、その解き手が運んだ内容の conflict だけ —— 同じ書く先の別の内容の conflict には解き手が立つ
it("別の子の内容に立った解き手が倒れたままでも、書く先の新しい conflict には解き手が立つ", async () => {
  const b = await boardWithParent();
  const other = childOf(b);
  fellMergeBackResolver(b.db, b.clock, b.parent.id, other.id, ["work.txt"]);
  await completedChild(b, { release: tornDown(b) });

  await receivingLanding(b).converge();

  expect(resolversOf(b.db, b.parent.id).filter(({ status }) => status === "todo")).toHaveLength(1);
  expect(openReceivers(b.db)).toEqual([]);
});

// pickup と blocked の継ぎ目: 受け手(ここでは解き手)は書く先の持ち主が待つ子なので、共有の blocked 述語が表示・pickup・完了の門・早期統合のどれでも塞ぐ
it("受け手が生きている間、書く先の持ち主は表示・pickup・完了の門・早期統合のどれでも blocked", async () => {
  const b = await boardWithParent();
  const decision = logDecision(b.db, b.parent, "split the parent", HUMAN_ACTOR_ID, b.clock.now(), "worker");
  const breached = registerTask(
    b.db,
    { type: "work", title: "breached", purpose: "why", completion_criteria: "done", parent_id: b.parent.id, based_on_decision: decision },
    b.clock.now(),
    ...HUMAN_WEBUI,
  );
  await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  // 早期統合: 待っている子のうち破綻の範囲の外に残るのは解き手だけ
  declarePremiseBreach(b.db, getTask(b.db, breached.id)!, "the premise is broken", "tako", b.clock.now(), "worker");

  expect(presentTask(b.db, getTask(b.db, b.parent.id)!).status).toBe("blocked");
  // 拾われるのは持ち主でなく解き手
  expect(nextSlotTask(b.db)?.id).toBe(resolversOf(b.db, b.parent.id)[0]!.id);
  expect(() => completeTask(b.db, getTask(b.db, b.parent.id)!, WORK_COMPLETION, "tako", b.clock.now(), "worker")).toThrow(DomainError);
});

it("question に答えて作業台の tip を取り込むと受け手が閉じ、持ち主は pickup される", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  fellMergeBackResolver(b.db, b.clock, b.parent.id, child.id, ["work.txt"]);
  await receivingLanding(b).converge();
  const target = `task/${b.parent.id}`;
  const [question] = openReceivers(b.db, { target });
  resolveInWorkbench(realpathSync(workbenchPath(b.base, { task: b.parent.id }, `task/${child.id}`)), `task/${child.id}`);

  await takeInReceiver(b, question!.id);

  expect(getTask(b.db, question!.id)!.status).toBe("done");
  expect(holds(b, target, child.id)).toBe(true);
  expect(nextSlotTask(b.db)?.id).toBe(b.parent.id);
});

it("作業台の tip が運ばれる側を含まない `take in` は作業台の在り処を言って拒まれ、受け手は開いたまま", async () => {
  const b = await boardWithParent({ assignee: HUMAN_ACTOR_ID });
  const child = await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const [question] = openReceivers(b.db, { target: `task/${b.parent.id}` });

  await expect(takeInReceiver(b, question!.id)).rejects.toThrow(`task/${child.id} does not merge cleanly into 'task/${b.parent.id}'. The board opened the workbench at`);

  expect(getTask(b.db, question!.id)!.status).toBe("todo");
});

it("書く先の持ち主を cancel すると、その merge back の作業台の question も閉じる", async () => {
  const b = await boardWithParent({ assignee: HUMAN_ACTOR_ID });
  await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const [question] = openReceivers(b.db, { target: `task/${b.parent.id}` });

  cancelTaskDirectly(b.db, getTask(b.db, b.parent.id)!, null, b.clock.now(), {}, "webui");

  expect(getTask(b.db, question!.id)!.status).toBe("cancelled");
});

// ADR 0492 決定4: 受け手は conflict に当たった事象でなく記録と内容から導く —— 立てる前に盤面が落ちても、起動の収束が立てる
it("conflict を見つけてから受け手を立てる前に盤面が落ちても、次の(起動の)収束が受け手を立てる", async () => {
  const b = await boardWithParent({ assignee: HUMAN_ACTOR_ID });
  await completedChild(b, { release: tornDown(b) });
  const restore = failQuarantineQuestion(b.db);
  await receivingLanding(b).converge();
  restore();
  expect(openReceivers(b.db, { target: `task/${b.parent.id}` })).toEqual([]);

  await receivingLanding(b).converge();

  expect(openReceivers(b.db, { target: `task/${b.parent.id}` })).toHaveLength(1);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
});

// ADR 0492 決定5: 受け手を2つにしない —— 受理のやり直しは生きている受け手のいる書く先を飛ばし、conflict で拒まない
it("別の理由の Quarantine の受理は、生きている受け手のいる書く先を撃ち直さずに受理され、受け手は開いたまま", async () => {
  const b = await boardWithParent({ assignee: HUMAN_ACTOR_ID });
  const child = await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const [question] = openReceivers(b.db, { target: `task/${b.parent.id}` });
  const before = git(b.ws.path, "rev-parse", `task/${b.parent.id}`);
  quarantineWorkspace(b.db, b.ws.name, new Error("an unrelated failure"), b.clock.now());

  await submitAnswer(
    { db: b.db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db: b.db, clock: b.clock, workspace: b.ws, workspacesDir: b.base }) },
    quarantineQuestion(b.db, "workspace", b.ws.name)!, ["repaired by hand"], undefined, () => b.clock.now(), "webui",
  );

  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  expect(git(b.ws.path, "rev-parse", `task/${b.parent.id}`)).toBe(before);
  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(false);
  expect(getTask(b.db, question!.id)!.status).toBe("todo");
});

it("cancel 済みの持ち主の書く先への conflict には受け手を立てず、Quarantine も立てない", async () => {
  const b = await boardWithParent();
  await completedChild(b, { release: tornDown(b) });
  cancelTaskDirectly(b.db, getTask(b.db, b.parent.id)!, null, b.clock.now(), {}, "webui");

  await receivingLanding(b).converge();

  expect(openReceivers(b.db, { target: `task/${b.parent.id}` })).toEqual([]);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
});

// ADR 0492 決定4: 回の初めの pass の後に後始末を終えた子の内容も、その根の push の前に運ぶ —— push が子を追い越して積み残しを立てない
it("前の根の push を待つ間に後始末を終えた子の内容は、その根の push の前に運ばれ、積み残しの question を立てない", async () => {
  const { workspace } = await makeLandingWorkspace("deliver-before-later-root-push");
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, workspacesDir: await tempDir("tidepool-task-checkouts-") });
  const doneRoot = (file: string) => {
    const root = landingWork(db, clock);
    checkoutTaskBranch(db, workspace, root.id);
    commitWork(workspace.path, file, "ready\n");
    git(workspace.path, "checkout", "main");
    return finish(db, clock, root);
  };
  doneRoot("first.txt");
  const second = doneRoot("second.txt");
  const repair = attachUnsettledChild(db, clock, second.id);
  const place = await prepareAtPickup(db, workspace, repair);
  commitWork(place.path, "repair.txt", "fixed\n");
  const tip = acceptWorkerTip(db, place, repair.id, clock.now(), "completion_gate").tip;
  let finished = false;
  afterEachPush(github, () => {
    if (finished) return;
    finished = true;
    releaseWorkspace(db, place, completeAtGate(db, getTask(db, repair.id)!, tip, clock.now()), clock.now(), true, undefined, undefined, true);
  });

  await expect(convergeOn(landing, second.id)).resolves.toMatchObject({ kind: "landed", form: "pull_request_opened" });

  expect(holds({ ws: workspace }, git(workspace.head_repo!, "rev-parse", `task/${second.id}`), repair.id)).toBe(true);
  expect(promotionFailures(db, second.id)).toEqual([]);
});

it.each([
  ["後始末中の task が根の木にある", (b: Board, sibling: { id: string }) => markTeardown(b.db, sibling.id, b.clock.now())],
  ["registry が読めない", (b: Board) => void registerQuarantine(b.db, "registryUnreadable", null, "the registry cannot be read", b.clock.now())],
])("根の止め(%s)を書く先の pass は当てず、その下の書く先へ運ぶ", async (_, stop) => {
  const b = await boardWithParent();
  const sibling = childOf(b);
  const child = await completedChild(b, { release: tornDown(b), file: "child.txt" });
  stop(b, sibling);

  await receivingLanding(b).converge();

  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(true);
});

it("名前の場所の Quarantine が開いている workspace には、収束の書く先の pass は運ばない", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b), file: "child.txt" });
  quarantineWorkspace(b.db, b.ws.name, new Error("an unrelated failure"), b.clock.now());

  await receivingLanding(b).converge();

  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(false);
});

/** 2つの書く先に届いていない内容: `task/<親>` と conflict する子 X と、別の子 Y(未決着)の下の clean な孫 G。X は G より新しい行なので、
 *  撃ち直しは X の conflict を先に試す。 */
async function conflictBesideAnotherTarget(xFile = "work.txt") {
  const b = await boardWithParent();
  const register = (title: string, parent_id: string) => registerTask(b.db, { type: "work", title, purpose: "why", completion_criteria: "done", parent_id }, b.clock.now(), ...HUMAN_WEBUI);
  const y = register("y", b.parent.id);
  const g = register("g", y.id);
  git(b.ws.path, "branch", `task/${y.id}`, "main");
  git(b.ws.path, "branch", `task/${g.id}`, "main");
  // 子のブランチはどれも最初の pickup の前に切る(後から切ると休止の間に ref が動いたと読まれる)
  const x = childOf(b);
  await completedChild(b, { release: tornDown(b), child: g, file: "g.txt" });
  await completedChild(b, { release: tornDown(b), child: x, file: xFile });
  return { b, x, y, g, redo: () => redoMergeBacks(b.db, b.ws, b.ws.name, undefined, () => b.clock.now()) };
}

// ADR 0492 決定4: 受理の撃ち直しは conflict した書く先だけを飛ばし、ほかの書く先は運ぶ
it("撃ち直しは conflict した書く先を飛ばして、別の書く先の clean な内容を運ぶ", async () => {
  const { b, x, y, g, redo } = await conflictBesideAnotherTarget();

  await redo();

  expect(holds(b, `task/${y.id}`, g.id)).toBe(true);
  expect(holds(b, `task/${b.parent.id}`, x.id)).toBe(false);
});

// ADR 0492 決定4: conflict は後の書く先の資源の故障を隠さない —— 隠せば受理が通り、収束が同じ原因の Quarantine を立て直す
it("撃ち直しで conflict した書く先の後に別の書く先の ref の書き込みが落ちれば、撃ち直しは投げる", async () => {
  const { b, y, g, redo } = await conflictBesideAnotherTarget();
  writeFileSync(join(b.ws.path, ".git", "refs", "heads", "task", `${y.id}.lock`), "");

  await expect(redo()).rejects.toThrow(`cannot lock ref 'refs/heads/task/${y.id}'`);
  expect(holds(b, `task/${y.id}`, g.id)).toBe(false);
});

// ADR 0492 決定5: 受け手が持つ内容だけなら、撃ち直しは fetch にも走っている session の拒否にも進まない
it("受け手が持つ内容しか届いていないとき、merge back の撃ち直しは fetch せず、走っている session があっても拒まない", async () => {
  const b = await boardWithParent();
  await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const running = registerTask(b.db, { type: "work", title: "running", purpose: "why", completion_criteria: "done" }, b.clock.now(), ...HUMAN_WEBUI);
  pickupTask(b.db, running, "deckhand", b.clock.now());
  fillEmptyWorkspace(b.db, running.id, b.ws.name);
  const auth = { ensureToken: async () => { throw new Error("the board fetched"); }, env: () => process.env } as unknown as GitHubAuth;

  await expect(redoMergeBacks(b.db, b.ws, b.ws.name, auth, () => b.clock.now())).resolves.toBeUndefined();
});

// ADR 0435 決定1: repo を記録した旧い task の内容で、repo の食い違う今の checkout を動かさない
it.each([
  ["Quarantine の受理の撃ち直し", (b: Board) => redoMergeBacks(b.db, b.ws, b.ws.name, undefined, () => b.clock.now())],
  ["収束の書く先の pass", (b: Board) => receivingLanding(b).converge()],
])("%sは、宣言の repo の記録が今の宣言と食い違う done の子の内容を運ばず、一致する子の内容は運ぶ", async (_, deliver) => {
  const b = await boardWithParent();
  const [old, current] = [childOf(b), childOf(b)];
  await completedChild(b, { release: tornDown(b), child: old, file: "old.txt" });
  await completedChild(b, { release: tornDown(b), child: current, file: "current.txt" });
  recordPublishedDeclaredRepo(b.db, old.id, networkDestination("https://github.com/sinano/former.git", b.ws.path));

  await deliver(b);

  expect(holds(b, `task/${b.parent.id}`, old.id)).toBe(false);
  expect(holds(b, `task/${b.parent.id}`, current.id)).toBe(true);
});

// ADR 0435 決定2 / ADR 0399 決定3: 書く先の持ち主が未決着の間は、まだ要る内容を履歴の書き換えで落とさない
it.each([
  ["未決着の親へは撃ち直しがまだ運ぶ", () => {}, true],
  ["done の親へは撃ち直しが運ばない", (b: Board) => void completeOnTaskBranch(b.db, b.parent, HUMAN_ACTOR_ID, b.clock.now()), false],
])("repo の無い記録の commit が保護ブランチの履歴から外れた子の内容を、%s", async (_, settle, carried) => {
  const b = await boardWithParent();
  commitWork(b.ws.path, "base.txt", "base\n");
  const child = await completedChild(b, { release: tornDown(b), file: "child.txt" });
  settle(b);
  git(b.ws.path, "commit", "--quiet", "--amend", "-m", "rewritten");

  await redoMergeBacks(b.db, b.ws, b.ws.name, undefined, () => b.clock.now());

  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(carried);
});

// ADR 0492 決定5: 書く先の受け手は1つ —— 根の解き手(ADR 0482)が生きている間は、同じ `task/<root>` への merge back も待つ
it("解き手が生きている書く先には兄弟の子の clean な内容も運ばず受け手も立てず、解き手が決着した後の収束が運ぶ", async () => {
  const b = await boardWithParent();
  const resolver = registerResolver(
    b.db,
    getTask(b.db, b.parent.id)!,
    // purely-local の workspace の根の解き手の相手側は、その保護ブランチ(`exactProtectedBranchRef`)
    { mark: { target: `task/${b.parent.id}`, counterpart: "refs/heads/main" }, conflicted: ["work.txt"], prNumber: null },
    b.clock.now(),
  )!;
  const child = await completedChild(b, { release: tornDown(b), file: "child.txt" });

  await receivingLanding(b).converge();

  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(false);
  expect(openReceivers(b.db, { target: `task/${b.parent.id}` })).toEqual([]);
  cancelTaskDirectly(b.db, getTask(b.db, resolver.id)!, null, b.clock.now(), {}, "webui");

  await receivingLanding(b).converge();

  expect(holds(b, `task/${b.parent.id}`, child.id)).toBe(true);
});

/** 書く先の pass の盤面のバグが配達を止めた、開いている question。 */
const deliveryStops = (db: Board["db"]) => listBoard(db).filter((task) => task.status === "todo" && task.question_merge_back_failure_target !== null);

// ADR 0492 決定9: 書く先の pass の型の付かない失敗は、その書く先への配達だけを止める question を1回立てる —— workspace は止めない。
it("書く先の pass の盤面のバグは、その書く先への配達だけを止める question を1回立て、workspace を止めず別の書く先へは運び、突き直しても立て直さない", async () => {
  const { b, x, y, g } = await conflictBesideAnotherTarget("x.txt");
  failRefWrite(b.db, `refs/heads/task/${b.parent.id}`);
  vi.spyOn(console, "error").mockImplementation(() => {});

  await receivingLanding(b).converge();
  await receivingLanding(b).converge();

  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  expect(holds(b, `task/${y.id}`, g.id)).toBe(true);
  expect(holds(b, `task/${b.parent.id}`, x.id)).toBe(false);
  expect(deliveryStops(b.db)).toEqual([
    expect.objectContaining({ parent_id: null, question_merge_back_failure_target: `task/${b.parent.id}`, question_merge_back_failure_carried: `task/${x.id}` }),
  ]);
});

/** 親の子の merge back が盤面のバグで落ち、配達を止める question が開いた盤面。その後に完了した
 *  兄弟 `waiting` の内容は、同じ書く先への配達を待つ。 */
async function deliveryStopped() {
  const b = await boardWithParent();
  const waiting = childOf(b);
  const child = await completedChild(b, { release: tornDown(b), file: "child.txt" });
  const restore = failRefWrite(b.db, `refs/heads/task/${b.parent.id}`);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await receivingLanding(b).converge();
  restore();
  await completedChild(b, { release: tornDown(b), child: waiting, file: "waiting.txt" });
  const [question] = deliveryStops(b.db);
  return { b, child, waiting, question: question!, target: `task/${b.parent.id}` };
}

// ADR 0492 決定9: 配達を止める question は生きている受け手ではない —— 持ち主は blocked にならず、待っている理由としてその question を名指す
it("配達が止まった書く先の持ち主は blocked と表示されず、task の表示がその question を名指す", async () => {
  const { b, question } = await deliveryStopped();

  expect(presentTask(b.db, b.parent)).toMatchObject({ status: "todo", delivery_stopped_by: question.id });
});

/** 配達を止めた question に人間が答える(回答の経路)。 */
const answerStop = ({ db, clock, ws, base }: Board, questionId: string, answer: "retry" | "abandon") =>
  submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, workspace: ws, workspacesDir: base }, getTask(db, questionId)!, [answer], undefined, () => clock.now(), "webui");

it("配達を止めた question に `retry` と答えると、次の収束がその merge back を撃ち直して運ぶ", async () => {
  const { b, child, question, target } = await deliveryStopped();

  expect((await answerStop(b, question.id, "retry")).status).toBe("done");
  await receivingLanding(b).converge();

  expect(holds(b, target, child.id)).toBe(true);
  expect(deliveryStops(b.db)).toEqual([]);
});

// ADR 0492 決定9: `abandon` は運ばれる側の内容を捨てる —— `git merge -s ours` の記録と同じ効果で、書く先は先へ進む
it("配達を止めた question に `abandon` と答えると、書く先は内容を変えずに運ばれる側の tip を持ち、待っていた内容が運ばれる", async () => {
  const { b, child, waiting, question, target } = await deliveryStopped();
  const tree = git(b.ws.path, "rev-parse", `${target}^{tree}`);
  const tip = git(b.ws.path, "rev-parse", target);
  await receivingLanding(b).converge();
  expect(holds(b, target, waiting.id)).toBe(false);

  expect((await answerStop(b, question.id, "abandon")).status).toBe("done");

  expect(git(b.ws.path, "rev-parse", `${target}^{tree}`, `${target}^1`, `${target}^2`)).toBe([tree, tip, git(b.ws.path, "rev-parse", `task/${child.id}`)].join("\n"));
  await receivingLanding(b).converge();
  expect(holds(b, target, waiting.id)).toBe(true);
  expect(() => git(b.ws.path, "show", `${target}:child.txt`)).toThrow();
  expect(deliveryStops(b.db)).toEqual([]);
});

// ADR 0507 決定3 / ADR 0492 決定9: 書く先と同じ tree の解き手でも、`abandon` は履歴で読んで `-s ours` の記録を書く —— 配達は立ち直らない
it("書く先と同じ tree の解き手の配達を止めた question に `abandon` と答えると、書く先は内容を変えずに解き手の tip を持ち、question は立ち直らない", async () => {
  const b = await boardWithParent();
  await completedChild(b, { release: tornDown(b) });
  const target = `task/${b.parent.id}`;
  await receivingLanding(b).converge();
  const [resolver] = resolversOf(b.db, b.parent.id);
  const restore = failRefWrite(b.db, `refs/heads/${target}`);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await completeResolver(b.db, b.clock, b.ws, resolver!, (checkout) => writeFileSync(join(checkout, "work.txt"), "from the parent\n"));
  await receivingLanding(b).converge();
  restore();
  const [question] = deliveryStops(b.db);
  expect(question).toMatchObject({ question_merge_back_failure_target: target, question_merge_back_failure_carried: `task/${resolver!.id}` });
  const [tip, tree] = git(b.ws.path, "rev-parse", target, `${target}^{tree}`).split("\n");

  expect((await answerStop(b, question!.id, "abandon")).status).toBe("done");

  expect(git(b.ws.path, "rev-parse", `${target}^{tree}`, `${target}^1`, `${target}^2`)).toBe([tree, tip, git(b.ws.path, "rev-parse", `task/${resolver!.id}`)].join("\n"));
  await receivingLanding(b).converge();
  expect(deliveryStops(b.db)).toEqual([]);
  expect(resolversOf(b.db, b.parent.id)).toHaveLength(1);
});

// ADR 0492 決定5: 人間の扉も一度に1つの手 —— 持ち主の後始末が書く先を専有している間の `abandon` は拒まれ、何も書かない
it("書く先の持ち主の後始末の途中の `abandon` は拒まれ、書く先は動かず question は開いたまま", async () => {
  const { b, child, question, target } = await deliveryStopped();
  const tip = git(b.ws.path, "rev-parse", target);
  markTeardown(b.db, b.parent.id, b.clock.now());

  await expect(answerStop(b, question.id, "abandon")).rejects.toThrow(
    `${target} is held by another hand (its owner's session or teardown, task/${child.id}'s teardown, or a conflict receiver on it), so the board did not discard ` +
      `task/${child.id}'s work; answer \`abandon\` again once it has finished.`,
  );

  expect(git(b.ws.path, "rev-parse", target)).toBe(tip);
  expect(getTask(b.db, question.id)!.status).toBe("todo");
});

// ADR 0492 決定9: conflict の受け手を立てる段の盤面のバグも、書く先が分かっているのでその書く先への配達だけを止める
it("conflict の受け手を立てる段の盤面のバグは、workspace を止めずにその書く先への配達を止める question を1回立てる", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  b.db.exec(`CREATE TRIGGER fail_receiver BEFORE INSERT ON tasks WHEN NEW.parent_id = '${b.parent.id}' BEGIN SELECT RAISE(ABORT, 'receiver write failed'); END`);
  vi.spyOn(console, "error").mockImplementation(() => {});

  await receivingLanding(b).converge();
  await receivingLanding(b).converge();

  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  expect(deliveryStops(b.db)).toEqual([
    expect.objectContaining({ question_merge_back_failure_target: `task/${b.parent.id}`, question_merge_back_failure_carried: `task/${child.id}` }),
  ]);
});

// ADR 0492 決定6・9: 持ち主の cancel は、作業台の question と同じく、その書く先への配達を止めた question も閉じる(親を持たない根なので倒しの外)
it("書く先の持ち主を cancel すると、その書く先への配達を止めた question も閉じる", async () => {
  const { b, question } = await deliveryStopped();

  cancelTaskDirectly(b.db, getTask(b.db, b.parent.id)!, null, b.clock.now(), {}, "webui");

  expect(getTask(b.db, question.id)!.status).toBe("cancelled");
});

/** 人間が `task/<id>` を消して gc で失わせ、workspace の Quarantine に give-up で答える。 */
async function giveUp(b: Board, ...taskIds: string[]) {
  for (const id of taskIds) git(b.ws.path, "update-ref", "-d", `refs/heads/task/${id}`);
  git(b.ws.path, "reflog", "expire", "--expire=now", "--all");
  git(b.ws.path, "gc", "--quiet", "--prune=now");
  quarantineWorkspace(b.db, b.ws.name, new Error("a human deleted task branches"), b.clock.now());
  await submitAnswer(
    { db: b.db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db: b.db, clock: b.clock, workspace: b.ws, workspacesDir: b.base }) },
    quarantineQuestion(b.db, "workspace", b.ws.name)!, [GIVE_UP_THE_LOST_REFS], undefined, () => b.clock.now(), "webui",
  );
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
}

// ADR 0492 決定8: 書く先か運ぶ側のブランチの喪失で盤面が解き手を cancel し、作業台は開かない
it.each([
  ["運ばれる側", (_: Board, child: Task) => child.id],
  ["書く先", (b: Board) => b.parent.id],
])("%sのブランチを諦めると、生きている解き手は盤面の名義で cancel され、次の収束は作業台も解き手も立てない", async (_, lost) => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const [resolver] = resolversOf(b.db, b.parent.id);

  await giveUp(b, lost(b, child));
  await receivingLanding(b).converge();

  expect(getTask(b.db, resolver!.id)!.status).toBe("cancelled");
  expect(listEvents(b.db, resolver!.id).find(({ kind }) => kind === "task_cancelled")?.actor_id).toBe(BOARD_ACTOR_ID);
  expect(resolversOf(b.db, b.parent.id)).toHaveLength(1);
  expect(openReceivers(b.db)).toEqual([]);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
});

// ADR 0492 決定2・8: R1 の merge back が conflict して立つ R2 が運ぶのは元の C の内容 —— C のブランチの喪失は解き手の印を辿って読み、R2 を倒し、
// R1 の内容も失われた内容として運ばない(運ぶ内容ごとの数えが失われた C を git で読んで workspace の Quarantine に落ちない)
it("解き手の merge back の conflict に立った解き手は、元の運ばれる側のブランチを諦めると盤面の名義で cancel され、次の収束は失われた内容を運ばず Quarantine も受け手も立てない", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const [first] = resolversOf(b.db, b.parent.id);
  await resolverOutrun(b, first!, "sibling one");
  const second = resolversOf(b.db, b.parent.id)[1]!;
  // 修理が R1 の記録の後に C を進める —— 新しい tip は C と修理のブランチだけが持ち、両方を諦めると失われる
  const repair = await settleRepairNotMergedBack(b.db, b.clock, b.ws, child.id);
  tearDownRepair(b.db, b.clock, b.ws, repair);

  await giveUp(b, child.id, repair.id);
  await receivingLanding(b).converge();

  expect(getTask(b.db, second.id)!.status).toBe("cancelled");
  expect(listEvents(b.db, second.id).find(({ kind }) => kind === "task_cancelled")?.actor_id).toBe(BOARD_ACTOR_ID);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  expect(resolversOf(b.db, b.parent.id)).toHaveLength(2);
  expect(openReceivers(b.db)).toEqual([]);
  expect(holds(b, `task/${b.parent.id}`, first!.id)).toBe(false);
  // 着地の積み残しの読みも同じ —— 失われた内容を運んでいない根を止めない
  expect(contentLeftBehindLocally(b.db, b.ws, b.parent.id, git(b.ws.path, "rev-parse", `task/${b.parent.id}`), "board")).toEqual([]);
});

// ADR 0492 決定6・8: 解き手のブランチを運ぶ作業台の question も、その解き手が運ぶ元の C のブランチの喪失で閉じる
it("2本の解き手で届かず解き手のブランチを運ぶ作業台の question は、元の運ばれる側のブランチを諦めると閉じる", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  const target = `task/${b.parent.id}`;
  await receivingLanding(b).converge();
  await resolverOutrun(b, resolversOf(b.db, b.parent.id)[0]!, "sibling one");
  const second = resolversOf(b.db, b.parent.id)[1]!;
  await resolverOutrun(b, second, "sibling two");
  const [question] = openReceivers(b.db, { target, carried: `task/${second.id}` });
  // 修理が解き手たちの記録の後に C を進める —— 新しい tip は C と修理のブランチだけが持ち、両方を諦めると失われる
  const repair = await settleRepairNotMergedBack(b.db, b.clock, b.ws, child.id);
  tearDownRepair(b.db, b.clock, b.ws, repair);

  await giveUp(b, child.id, repair.id);

  expect(getTask(b.db, question!.id)!.status).toBe("done");
});

// ADR 0492 決定7: 人間しか書けないものに当たるかは、解き手を立てるときと、解き手が merge back するときの両方で照らす —— 立てた後に運ばれる側が
// 人間しか書けない path を持ち、解き手が pickup で記録した2つの値がそこでも conflict すれば、解き手の解決は書く先へ帰らず作業台と question が受ける
it("解き手が pickup で記録した値の conflict が人間しか書けない path に当たれば、解き手の完了の後も merge back せず、解き手のブランチを運ぶ作業台と question が受ける", async () => {
  const b = await boardWithParent();
  git(b.ws.path, "checkout", "--quiet", `task/${b.parent.id}`);
  commitWork(b.ws.path, ".mcp.json", "{\"from\": \"the parent\"}\n");
  git(b.ws.path, "checkout", "--quiet", "main");
  const child = await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const [resolver] = resolversOf(b.db, b.parent.id);
  expect(resolver!.purpose).toContain("these paths conflicted, with zdiff3 conflict markers: work.txt.");
  // 解き手が立った後に、運ばれる側が同じ人間しか書けない path を変える
  tearDownRepair(b.db, b.clock, b.ws, await settleRepairNotMergedBack(b.db, b.clock, b.ws, child.id, ".mcp.json", { ungated: true }));

  await completeResolver(b.db, b.clock, b.ws, resolver!, (checkout) => writeFileSync(join(checkout, "work.txt"), "from the parent\nfrom the child\n"));

  const target = `task/${b.parent.id}`;
  expect(holds(b, target, resolver!.id)).toBe(false);
  const [question, ...more] = openReceivers(b.db, { target, carried: `task/${resolver!.id}` });
  expect(more).toEqual([]);
  expect(question!.purpose).toContain(`The conflict resolver's merge in task/${resolver!.id} is for a human to write into '${target}'`);
  expect(question!.purpose).toContain("so the board did not merge it back. The board opened the workbench at");
  expect(resolversOf(b.db, b.parent.id)).toHaveLength(1);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();

  // 何も取り込まない `take in` は同じ文で作業台の在り処を言って拒まれ、人間はそこで解き手のブランチを merge して取り込む
  await expect(takeInReceiver(b, question!.id)).rejects.toThrow(`The conflict resolver's merge in task/${resolver!.id} is for a human to write into '${target}'`);
  const workbench = realpathSync(workbenchPath(b.base, { task: b.parent.id }, `task/${resolver!.id}`));
  git(workbench, "merge", "--no-edit", `board/task/${resolver!.id}`);
  // ADR 0371 決定5: 取り込みは人間しか書けない path の変更を運ばない(その変更は `open_workbench` の道)—— 書く先の側の値に戻して取り込む
  writeFileSync(join(workbench, ".mcp.json"), "{\"from\": \"the parent\"}\n");
  git(workbench, "commit", "--quiet", "--all", "-m", "keep the parent's human-only path");
  await takeInReceiver(b, question!.id);

  expect(getTask(b.db, question!.id)!.status).toBe("done");
  expect(holds(b, target, resolver!.id)).toBe(true);
  expect(git(b.ws.path, "show", `${target}:work.txt`)).toBe("from the parent\nfrom the child");
  expect(git(b.ws.path, "show", `${target}:.mcp.json`)).toBe("{\"from\": \"the parent\"}");
});

// ADR 0492 決定7: 解き手が生きている間に書く先の持ち主が人間担当に変われば、盤面が解き手を cancel し、次の収束が作業台と question を立てる
it("解き手が生きている間に書く先の持ち主を人間担当へ付け替えると、盤面の名義で解き手が cancel され、次の収束が作業台と question を受け手に立てる", async () => {
  const b = await boardWithParent();
  const child = await completedChild(b, { release: tornDown(b) });
  await receivingLanding(b).converge();
  const [resolver] = resolversOf(b.db, b.parent.id);

  editThroughHumanDoor({ db: b.db, pollNow: () => {} }, b.parent.id, { assignee: HUMAN_ACTOR_ID }, () => b.clock.now(), "webui");
  await receivingLanding(b).converge();

  expect(getTask(b.db, resolver!.id)!.status).toBe("cancelled");
  expect(listEvents(b.db, resolver!.id).find(({ kind }) => kind === "task_cancelled")?.actor_id).toBe(BOARD_ACTOR_ID);
  expect(resolversOf(b.db, b.parent.id)).toHaveLength(1);
  expect(openReceivers(b.db, { target: `task/${b.parent.id}`, carried: `task/${child.id}` })).toHaveLength(1);
});
