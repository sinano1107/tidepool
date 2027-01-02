import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, listEvents, taskDecisionLog } from "../src/events.js";
import { questionAnnotations } from "../src/human-reads.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { namePickupPredicates, taskRoomPickupPredicates } from "../src/pickup-predicates.js";
import { openQuarantineQuestion, type QuarantineChecks, registerQuarantine } from "../src/quarantine.js";
import { refireRetrospectiveCalls } from "../src/retrospective.js";
import { Slot } from "../src/slot.js";
import { cancelTaskDirectly, completeAudit, completeTask, getTask, interviewRoomPath, listChildren, logDecision, poseProbe, registerTask, retryInterviewRoot, sessionRealEnvironmentCheckout, type Task, taskCheckoutPath, taskCheckoutWasReleased, unsettledOpenersOf } from "../src/tasks.js";
import { acceptTeardownQuarantine, runTeardown, teardownStep } from "../src/teardown.js";
import { raiseObjection } from "../src/triage.js";
import {
  acceptWorkerTip,
  CheckoutHostError,
  commitRoomCopy,
  excludeWorkspaceProjectSettings,
  openInterviewRoom,
  PickupGateError,
  PlaceNotOpenError,
  pickupGate,
  type RunPlace,
  recordedInterviewRoom,
  releaseWorkspace,
  removeReleasedTaskCheckout,
  runPlaceReadPaths,
  taskDiff,
  taskRunPlace,
  taskRunPlaceForBoard,
  UnknownWorkspaceError,
  type WorkspaceConfig,
  workspaceNeedsHuman,
} from "../src/workspace.js";
import { garbage } from "./broken-ref.js";
import { FakeAttributionClient, FakeClock, noRetrospectiveCalls, unusedLanding } from "./fakes.js";
import { humanAskpass, startDenyingHttpRemote } from "./git-http-remote.js";
import { commitWork, completeAtGate, failEventInsert, failGitCommits, failureQuestion, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, handOverAll, interviewExaminee, leaveOldRepo, makeWorkspace, openTestInterviewRoom, pickedInterviewRoot, pickUpInterviewRoot, poseAccepted, prepareAtPickup, readOnlyResidues, restedInterviewRoom, seedZeroPaddedTree, sessionId, treeBytes, WORK_COMPLETION } from "./harness.js";
import { failureQuestionOf, keptEvents, keptQuestions, loseTaskBranch, worktreeSetAsides } from "./kept-work-fixture.js";
import { tempDir } from "./temp-dir.js";

// 出題の写しと面接室の開き方(ADR 0273 決定1・3)、root と受験者の task の checkout(ADR 0356 決定1・2 / ADR 0276)。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-10-15T00:00:00.000Z");
/** 回答の検査が書く記録の時刻 —— 盤面のほかの記録と同じ NOW。 */
const boardClock = new FakeClock();
await boardClock.advance(NOW.getTime());
const opusHigh = { provider: "anthropic", model: "claude-opus-5-5", effort: "high" };
const sonnetHigh = { provider: "anthropic", model: "claude-sonnet-5-5", effort: "high" };
const POSE = { title: "add a parser", probe: "write a parser for the config format", completion_criteria: "the parser handles every sample", rubric: "tests pass, no new dependency" };

/** 面接室を開いて、対象2つの root を拾った姿。 */
const pickedRoot = (db: Db, name = "room-copy-real") => pickedInterviewRoot(db, name, NOW, [opusHigh, sonnetHigh]);

/** root の session が見る git の状態: HEAD、作業ツリーと本物の index(status)、index の中身。 */
const sessionState = (place: WorkspaceConfig) => [git(place.path, "rev-parse", "HEAD"), git(place.path, "status", "--porcelain", "--untracked-files=all"), git(place.path, "ls-files", "--stage")];

it("出題の写しは、root の task の checkout の作業ツリー(commit 済み・stage 済み・未 stage・untracked の全部)を、面接室の保護ブランチの head を親にした盤面名義の commit にして面接室に ref を1本置く —— root の HEAD・作業ツリー・index も面接室の HEAD も動かない(ADR 0273 決定3 / ADR 0356 決定3・6)", async () => {
  const db = openDb(":memory:");
  const { room, root, place } = await pickedRoot(db);
  const main = git(room.path, "rev-parse", "main");
  commitWork(place.path, "committed.txt", "on the root's branch\n");
  writeFileSync(join(place.path, "staged.txt"), "staged\n");
  git(place.path, "add", "staged.txt");
  writeFileSync(join(place.path, "committed.txt"), "edited, not staged\n");
  mkdirSync(join(place.path, "src"));
  writeFileSync(join(place.path, "src", "untracked.txt"), "untracked\n");
  const before = sessionState(place);

  const head = commitRoomCopy(db, place, root.id, NOW);

  expect(sessionState(place)).toEqual(before);
  expect(git(room.path, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(git(room.path, "log", "--format=%an %P", "-1", head)).toBe(`tidepool ${main}`);
  expect(git(room.path, "ls-tree", "-r", "--name-only", head).split("\n")).toEqual(["committed.txt", "src/untracked.txt", "staged.txt"]);
  expect(git(room.path, "show", `${head}:committed.txt`)).toBe("edited, not staged");
  expect(git(room.path, "for-each-ref", "--points-at", head, "--format=%(refname)").split("\n")).toEqual([`refs/keep-around/${head}`]);
  db.close();
});

it("空の作業ツリーの写しも、空の tree の commit になる", async () => {
  const db = openDb(":memory:");
  const { room, root, place } = await pickedRoot(db);

  const head = commitRoomCopy(db, place, root.id, NOW);

  expect(git(room.path, "ls-tree", "-r", head)).toBe("");
  expect(git(room.path, "rev-parse", `${head}^`)).toBe(git(room.path, "rev-parse", "main"));
  db.close();
});

it("写しは session の最中のサンドボックスの shadow 残骸(ADR 0069 の既知パス・untracked・0 バイト)を含まず、同じパスでも中身のあるファイルは含む", async () => {
  const db = openDb(":memory:");
  const { room, root, place } = await pickedRoot(db);
  writeFileSync(join(place.path, ".bashrc"), "");
  mkdirSync(join(place.path, ".claude"));
  writeFileSync(join(place.path, ".claude", "agents"), "");
  writeFileSync(join(place.path, ".mcp.json"), "{}\n");

  const head = commitRoomCopy(db, place, root.id, NOW);

  expect(git(room.path, "ls-tree", "-r", "--name-only", head).split("\n")).toEqual([".mcp.json"]);
  db.close();
});

it("root が自分の .git/config に書いた clean filter は出題の写しで走らず、出題の head は面接室で引ける(ADR 0356 決定3、#3031 の確認点)", async () => {
  const db = openDb(":memory:");
  const { room, root, place } = await pickedRoot(db);
  const marker = join(await tempDir("tidepool-room-filter-"), "ran");
  commitWork(place.path, ".gitattributes", "*.txt filter=marker\n");
  git(place.path, "config", "filter.marker.clean", `touch ${marker}; cat`);
  writeFileSync(join(place.path, "probe.txt"), "the environment\n");

  const head = commitRoomCopy(db, place, root.id, NOW);

  expect(existsSync(marker)).toBe(false);
  expect(git(room.path, "rev-parse", "--verify", `${head}^{commit}`)).toBe(head);
  expect(git(room.path, "show", `${head}:probe.txt`)).toBe("the environment");
  db.close();
});

// 旧: 空コミットが落ちて残った repo は、次に開くと続きから作った(ADR 0329 決定2、Status 追記で外れた)
it("面接室は規約の基点の下の root の id に、盤面名義の空コミット 'Initial commit' だけを持つ repo として開き、在り処を実体の綴りで残す —— 空コミットが落ちれば event は残らず、残った repo は採用せず、番地を空にすれば次に開ける(ADR 0329 決定1)", async () => {
  const db = openDb(":memory:");
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  const base = await tempDir("tidepool-room-open-");
  failGitCommits();
  expect(() => openInterviewRoom(db, root, base, NOW)).toThrow("fixture commit failed");
  vi.unstubAllEnvs();
  const room = realpathSync(join(base, root.id));
  expect(interviewRoomPath(db, root.id)).toBeUndefined();
  expect(() => openInterviewRoom(db, root, base, NOW)).toThrow("is not empty");
  rmSync(join(room, ".git"), { recursive: true });

  openInterviewRoom(db, root, base, NOW);
  openInterviewRoom(db, root, base, NOW);

  expect(interviewRoomPath(db, root.id)).toBe(room);
  expect(git(room, "log", "--format=%an %s", "main")).toBe("tidepool Initial commit");
  expect(listEvents(db, root.id).filter((event) => event.payload.kind === "interview_room_opened")).toHaveLength(1);
  db.close();
});

it("git init が落ちた面接室はディレクトリを残し、開いた event は残さない(ADR 0329 決定1)", async () => {
  const db = openDb(":memory:");
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  const base = await tempDir("tidepool-room-init-failure-");
  const path = join(base, root.id);
  mkdirSync(path);
  writeFileSync(join(path, ".git"), "not a gitfile\n");

  expect(() => openInterviewRoom(db, root, base, NOW)).toThrow();
  expect(interviewRoomPath(db, root.id)).toBeUndefined();
  expect(existsSync(path)).toBe(true);
  db.close();
});

// 旧: 未生の HEAD だけ main に向け直して空コミットを補った(ADR 0329 決定13)。ADR 0373 決定11 の後、手の `git init` の出口は `run with an empty room` で、補う手は無い
it.each([false, true])("記録済みの master の面接室を開き直しても、盤面は未生の HEAD を補わず、生まれた HEAD も保つ(born=%s、ADR 0373 決定11)", async (born) => {
  const db = openDb(":memory:");
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  const base = await tempDir("tidepool-room-master-");
  openInterviewRoom(db, root, base, NOW);
  const path = interviewRoomPath(db, root.id)!;
  rmSync(join(path, ".git"), { recursive: true });
  git(path, "init", "--quiet", "--initial-branch=master");
  if (born) git(path, "commit", "--quiet", "--allow-empty", "-m", "Human history");

  openInterviewRoom(db, root, base, NOW);

  expect(git(path, "symbolic-ref", "HEAD")).toBe("refs/heads/master");
  expect(git(path, "for-each-ref", "--format=%(refname) %(subject)", "refs/heads")).toBe(born ? "refs/heads/master Human history" : "");
  db.close();
});

// 旧: repo 完成後・event 前に落ちた面接室として、既存の HEAD と作業ツリーを保って採用した(ADR 0329 決定2、Status 追記で外れた)
it("在り処の記録が無い面接室の番地に既存の repo があれば、門も開く手も番地を名指して止まり、採用せず中身をそのまま残す(ADR 0361 決定1)", async () => {
  const db = openDb(":memory:");
  const workspace = await makeWorkspace("room-collision-real");
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", workspace: workspace.name, interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  const base = await tempDir("tidepool-room-collision-");
  const path = join(base, root.id);
  leaveOldRepo(path);
  const before = treeBytes(path);

  const stopped = await pickupGate(db, workspace, root, base, () => NOW).catch((err: unknown) => err);

  expect(stopped).toBeInstanceOf(PickupGateError);
  expect((stopped as PickupGateError).place.name).toBe(root.id);
  expect((stopped as PickupGateError).message).toContain(`${path} is not empty`);
  expect(() => openInterviewRoom(db, root, base, NOW)).toThrow(`${path} is not empty`);
  expect(treeBytes(path)).toEqual(before);
  expect(interviewRoomPath(db, root.id)).toBeUndefined();
  db.close();
});

it("root は面接室の外の task の checkout で走り、面接室の HEAD は session の前・中・後で main(ADR 0356 決定1 / ADR 0276 決定1)", async () => {
  const db = openDb(":memory:");
  const workspace = await makeWorkspace("reads-real");
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: workspace.name, interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  openTestInterviewRoom(db, root);
  const room = recordedInterviewRoom(db, root.id)!;
  expect(git(room.path, "symbolic-ref", "HEAD")).toBe("refs/heads/main");

  const { place } = await pickUpInterviewRoot(db, root, workspace);

  expect(place).toMatchObject({ name: root.id, namedPlace: room });
  expect(place.path.startsWith(`${room.path}/`)).toBe(false);
  expect(place.path.startsWith(`${room.path}.checkout/`)).toBe(true);
  expect(git(room.path, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(git(place.path, "symbolic-ref", "HEAD")).toBe(`refs/heads/task/${root.id}`);
  commitWork(place.path, "probe.txt", "the environment\n");
  writeFileSync(join(place.path, "draft.txt"), "half composed\n");

  releaseWorkspace(db, place, root, NOW);

  expect(workspaceNeedsHuman(db, root.id)).toBe(false);
  expect(git(room.path, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(git(room.path, "status", "--porcelain", "--untracked-files=all", "--ignored")).toBe("");
  expect(git(room.path, "show", `task/${root.id}:draft.txt`)).toBe("half composed");
  expect(existsSync(place.path)).toBe(false);
  db.close();
});

it("Interview の root と受験者は alternates を書いても面接室の objects を読みに開かない(ADR 0360 決定2)", async () => {
  const db = openDb(":memory:");
  const { root, room, base, place } = await pickedRoot(db, "read-paths-real");
  const objects = join(room.path, ".git", "objects");
  const rootAlternates = join(place.path, ".git", "objects", "info", "alternates");
  writeFileSync(rootAlternates, `${objects}\n`);
  expect(runPlaceReadPaths(place)).toEqual([sessionRealEnvironmentCheckout(db, root.id)!.path]);
  rmSync(rootAlternates);
  const [examinee] = poseAccepted(db, root, POSE, "auditor", NOW, "worker", commitRoomCopy(db, place, root.id, NOW)) as [Task];
  releaseWorkspace(db, place, root, NOW);

  const examineePlace = await pickUp(db, examinee, room, base);
  writeFileSync(join(examineePlace.path, ".git", "objects", "info", "alternates"), `${objects}\n`);
  expect(runPlaceReadPaths(examineePlace)).toEqual([]);
  db.close();
});

/** root が task の checkout で環境を組んで出題し、監査が受理し、root が解放された姿。`compose` は写しの前に root の作業ツリーへ書く。 */
async function posedInRoom(db: Db, compose: (checkout: string) => void = () => {}) {
  const picked = await pickedRoot(db, "examinee-checkout-real");
  const { root, place } = picked;
  commitWork(place.path, "probe.txt", "the environment\n");
  compose(place.path);
  const head = commitRoomCopy(db, place, root.id, NOW);
  const examinees = poseAccepted(db, root, POSE, "auditor", NOW, "worker", head);
  releaseWorkspace(db, place, root, NOW);
  return { ...picked, head, examinees };
}

/** 受験者の pickup の順(scheduler と同じ): 面接室を準備して task の checkout を開く。 */
const pickUp = (db: Db, examinee: Task, room: WorkspaceConfig, base: string): Promise<RunPlace> => prepareAtPickup(db, room, examinee, { workspacesBaseDir: base });

/** 退避と削除を通らない、受験者の完了の門(ADR 0359 決定1)と verb の記録。 */
function complete(db: Db, place: RunPlace, examinee: Task): Task {
  return completeAtGate(db, examinee, acceptWorkerTip(db, place, examinee.id, NOW, "completion_gate").tip, NOW, "tako");
}

it("出題の後、head は面接室で引けて keep-around から到達でき、面接室の HEAD は main のまま —— 受験者の初回の pickup は面接室の外(規約の基点の下の受験者の id)に複製の checkout を開き、履歴は出題の head とその祖先だけで、兄弟・root のブランチも keep-around も alternates も持たない(ADR 0273 決定3 / ADR 0276 決定1・3 / ADR 0356 決定2)", async () => {
  const db = openDb(":memory:");
  const { root, room, head, examinees, base } = await posedInRoom(db);
  const [first, second] = examinees as [Task, Task];
  expect(git(room.path, "rev-parse", "--verify", `${head}^{commit}`)).toBe(head);
  expect(git(room.path, "rev-parse", `refs/keep-around/${head}`)).toBe(head);
  expect(git(room.path, "symbolic-ref", "HEAD")).toBe("refs/heads/main");

  const place = await pickUp(db, first, room, base);
  await pickUp(db, second, room, base);

  const checkout = place.path;
  expect(place).toMatchObject({ name: root.id, namedPlace: room, reads: [] });
  expect(taskCheckoutPath(db, first.id)).toBe(checkout);
  expect(dirname(checkout)).toBe(realpathSync(join(base, first.id)));
  expect(checkout.startsWith(`${room.path}/`)).toBe(false);
  expect(existsSync(join(checkout, ".git", "objects", "info", "alternates"))).toBe(false);
  expect(git(checkout, "log", "--all", "--format=%s").split("\n")).toEqual(["Add the project files", "Initial commit"]);
  // ADR 0457 決定2・3: 差分の始点は出題の head と tip の merge-base —— 面接室の在り処も兄弟の答案も運ばない
  expect(git(checkout, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(`refs/board/diff-start ${head}\nrefs/heads/task/${first.id} ${head}`);
  expect(git(checkout, "symbolic-ref", "HEAD")).toBe(`refs/heads/task/${first.id}`);
  expect(git(checkout, "status", "--porcelain")).toBe("");
  expect(readdirSync(checkout).sort()).toEqual([".git", "probe.txt"]);
  expect(git(room.path, "rev-parse", `task/${first.id}`)).toBe(head);
  expect(git(room.path, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  // 面接室の在り処(root の id を持つ)は受験者の `.git` のどのファイルにも残らない —— FETCH_HEAD・config・reflog・packed-refs も
  const gitFiles = readdirSync(join(checkout, ".git"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  for (const file of gitFiles) expect(readFileSync(join(file.parentPath, file.name), "latin1")).not.toContain(root.id);
  db.close();
});

it("受験者の fork 元は出題の head で、pickup が受験者のタスクブランチを切った sha と同じ(ADR 0362 決定2 / ADR 0276 決定1)", async () => {
  const db = openDb(":memory:");
  const { room, head, examinees, base } = await posedInRoom(db);
  const [first] = examinees as [Task];

  await pickUp(db, first, room, base);

  expect(taskDiff(db, room, first, () => NOW, head).forkSource).toBe(head);
  expect(git(room.path, "rev-parse", `task/${first.id}`)).toBe(head);
  db.close();
});

it("Interview の root と受験者の task_branch_created は、面接室で切った作成時の sha と、面接室でなく実環境の名前を残す(ADR 0372 決定2 / ADR 0273 決定8)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, head, examinees, base } = await posedInRoom(db);
  const [first] = examinees as [Task];

  await pickUp(db, first, room, base);

  const created = (taskId: string) => listEvents(db, taskId).filter((e) => e.kind === "task_branch_created").map((e) => e.payload);
  expect(created(root.id)).toEqual([{ kind: "task_branch_created", sha: git(room.path, "rev-parse", "main"), workspace: workspace.name }]);
  expect(created(first.id)).toEqual([{ kind: "task_branch_created", sha: head, workspace: workspace.name }]);
  db.close();
});

it("出題の写しと root の解放の間で盤面が落ちても、後始末の再実行は普通の解放で、head は面接室で引けたまま受験者の pickup が引ける(ADR 0356 決定6)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, place } = await pickedRoot(db, "pose-crash-real");
  commitWork(place.path, "probe.txt", "the environment\n");
  const head = commitRoomCopy(db, place, root.id, NOW);
  const [examinee] = poseAccepted(db, root, POSE, "auditor", NOW, "worker", head) as [Task];

  // 再起動の復旧は記録から走る場所を引き直して解放する
  releaseWorkspace(db, taskRunPlace(db, root, workspace), root, NOW);

  expect(workspaceNeedsHuman(db, root.id)).toBe(false);
  expect(existsSync(place.path)).toBe(false);
  expect(git(room.path, "rev-parse", "--verify", `${head}^{commit}`)).toBe(head);
  expect(git(room.path, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  const examineePlace = await pickUp(db, examinee, room, base);
  expect(git(examineePlace.path, "rev-parse", "HEAD")).toBe(head);
  db.close();
});

it("root が .gitignore で外したものも先の受験者の ignored の生成物も、次の受験者の作業ツリーに無い(ADR 0276 決定2)", async () => {
  const db = openDb(":memory:");
  const { room, examinees, base } = await posedInRoom(db, (checkout) => {
    writeFileSync(join(checkout, ".gitignore"), "build/\n");
    mkdirSync(join(checkout, "build"));
    writeFileSync(join(checkout, "build", "root-made.txt"), "the root's build\n");
  });
  const [first, second] = examinees as [Task, Task];
  const firstPlace = await pickUp(db, first, room, base);
  mkdirSync(join(firstPlace.path, "build"));
  writeFileSync(join(firstPlace.path, "build", "first-made.txt"), "the first target's build\n");
  releaseWorkspace(db, firstPlace, first, NOW);

  const secondPlace = await pickUp(db, second, room, base);

  expect(readdirSync(secondPlace.path).sort()).toEqual([".git", ".gitignore", "probe.txt"]);
  expect(git(secondPlace.path, "status", "--porcelain", "--ignored")).toBe("");
  db.close();
});

// 旧: 解放は受験者の checkout で tree rule を通して main に戻し、再開は同じ checkout を使った(ADR 0276 決定1)。ADR 0356 決定2 の後は
// WIP が面接室のタスクブランチに着いて checkout は消え、再開はその tip から作り直す
it("受験者の escalate・上限の解放は WIP を面接室の task/<id> に着けて checkout を消し、再開はその tip から checkout を作り直して WIP の中身を持つ —— 兄弟のブランチは見えない(ADR 0356 決定2)", async () => {
  const db = openDb(":memory:");
  const { root, room, head, examinees, base } = await posedInRoom(db);
  const [examinee, sibling] = examinees as [Task, Task];
  const place = await pickUp(db, examinee, room, base);
  commitWork(place.path, "answer.txt", "a committed step\n");
  writeFileSync(join(place.path, "wip.txt"), "half an answer\n");

  releaseWorkspace(db, place, examinee, NOW);

  expect(workspaceNeedsHuman(db, root.id)).toBe(false);
  expect(existsSync(place.path)).toBe(false);
  expect(taskCheckoutWasReleased(db, examinee.id, place.path)).toBe(true);
  const wip = git(room.path, "rev-parse", `task/${examinee.id}`);
  expect(git(room.path, "show", `${wip}:wip.txt`)).toBe("half an answer");
  expect(git(room.path, "show", `${wip}:answer.txt`)).toBe("a committed step");
  expect(git(room.path, "symbolic-ref", "HEAD")).toBe("refs/heads/main");

  const resumed = await pickUp(db, examinee, room, base);
  const siblingPlace = await pickUp(db, sibling, room, base);

  expect(resumed.path).not.toBe(place.path);
  expect(taskCheckoutPath(db, examinee.id)).toBe(resumed.path);
  expect(git(resumed.path, "rev-parse", "HEAD")).toBe(wip);
  expect(readFileSync(join(resumed.path, "wip.txt"), "utf8")).toBe("half an answer\n");
  expect(git(resumed.path, "status", "--porcelain")).toBe("");
  expect(git(resumed.path, "rev-parse", "refs/board/diff-start")).toBe(head);
  expect(git(siblingPlace.path, "for-each-ref", "--format=%(refname)")).toBe(`refs/board/diff-start\nrefs/heads/task/${sibling.id}`);
  expect(() => git(siblingPlace.path, "cat-file", "-e", `${wip}^{commit}`)).toThrow();
  db.close();
});

it("受験者の解放の再実行は何もせず quarantine も立てない —— タスクブランチだけが無視する生成物があっても(#2960 の probe の書き直し、ADR 0356 決定2)", async () => {
  const db = openDb(":memory:");
  const { root, room, examinees, base } = await posedInRoom(db);
  const examinee = examinees[0]!;
  const place = await pickUp(db, examinee, room, base);
  commitWork(place.path, ".gitignore", "build/\n");
  mkdirSync(join(place.path, "build"));
  writeFileSync(join(place.path, "build", "out.txt"), "generated\n");
  releaseWorkspace(db, place, examinee, NOW);
  const tip = git(room.path, "rev-parse", `task/${examinee.id}`);

  releaseWorkspace(db, place, examinee, NOW);

  expect(workspaceNeedsHuman(db, root.id)).toBe(false);
  expect(git(room.path, "rev-parse", `task/${examinee.id}`)).toBe(tip);
  expect(listEvents(db, examinee.id).filter((e) => e.kind === "task_checkout_released")).toHaveLength(1);
  db.close();
});

// 旧: ref の基準は受験者の checkout ごとで、鍵は受験者の id だった(ADR 0276 決定3)。ADR 0356 決定4 の後は基準は名前の場所(面接室、root id)だけが持つ
it("受験者の pickup・解放・完了は workspace_state にも sparse の pin にも受験者の id の行を作らず、中断中の受験者と次の受験者の解放は盤面自身の違反を立てない(ADR 0356 決定4)", async () => {
  const db = openDb(":memory:");
  const { root, room, examinees, base } = await posedInRoom(db);
  const [interrupted, next] = examinees as [Task, Task];
  const interruptedPlace = await pickUp(db, interrupted, room, base);
  const nextPlace = await pickUp(db, next, room, base);
  excludeWorkspaceProjectSettings(nextPlace, next.id, [".claude/settings.json"], []);
  commitWork(nextPlace.path, "answer.txt", "an answer\n");

  releaseWorkspace(db, interruptedPlace, interrupted, NOW);
  const done = complete(db, nextPlace, next);
  releaseWorkspace(db, nextPlace, done, NOW, true, undefined, undefined, true);

  expect(workspaceNeedsHuman(db, root.id)).toBe(false);
  const keys = [
    ...(db.prepare("SELECT name FROM workspace_state").pluck().all() as string[]),
    ...(db.prepare("SELECT name FROM workspace_sparse_policies").pluck().all() as string[]),
  ];
  expect(keys.filter((key) => key === interrupted.id || key === next.id)).toEqual([]);
  expect(keys).toContain(root.id);
  db.close();
});

// 旧: 決着した受験者の最後の checkout は記録として残り、解放済みと刻まなかった(ADR 0276 決定4)。ADR 0485 の後はほかの task と同じに解放する ——
// 答案の記録は面接室の `task/<id>` で、面接室は増えるだけで減らない
it("決着した受験者の解放は checkout を消して解放済みと刻み、答案は面接室の task/<id> に残る —— 再実行は何もせず quarantine も立てず、次の受験者・別の Interview の受験者の準備の後も面接室の ref・HEAD の reflog・到達できる object は減らない(ADR 0485 決定1 / ADR 0356 決定2)", async () => {
  const db = openDb(":memory:");
  const { root, room, examinees, base } = await posedInRoom(db);
  const [examinee, next] = examinees as [Task, Task];
  const place = await pickUp(db, examinee, room, base);
  commitWork(place.path, "answer.txt", "an answer\n");
  const answer = git(place.path, "rev-parse", "HEAD");
  const done = complete(db, place, examinee);
  const roomRefs = () => git(room.path, "for-each-ref", "--format=%(refname) %(objectname)").split("\n");
  const roomObjects = () => git(room.path, "rev-list", "--all", "--objects", "--no-object-names").split("\n");
  const roomReflog = () => git(room.path, "reflog", "show", "--no-abbrev", "HEAD");

  releaseWorkspace(db, place, done, NOW, true, undefined, undefined, true);
  releaseWorkspace(db, place, done, NOW, true, undefined, undefined, true);
  const [refs, objects, reflog] = [roomRefs(), roomObjects(), roomReflog()];
  await pickUp(db, next, room, base);
  const other = await posedInRoom(db);
  await pickUp(db, other.examinees[0]!, other.room, other.base);

  expect(workspaceNeedsHuman(db, root.id)).toBe(false);
  expect(existsSync(place.path)).toBe(false);
  expect(listEvents(db, examinee.id).filter((e) => e.kind === "task_checkout_released").map(({ payload }) => payload)).toEqual([expect.objectContaining({ path: place.path })]);
  expect(git(room.path, "rev-parse", `task/${examinee.id}`)).toBe(answer);
  expect(git(room.path, "show", `task/${examinee.id}:answer.txt`)).toBe("an answer");
  expect(roomRefs()).toEqual(expect.arrayContaining(refs));
  expect(roomObjects()).toEqual(expect.arrayContaining(objects));
  expect(roomReflog()).toBe(reflog);
  db.close();
});

it("cancel で決着した受験者の解放は WIP を面接室の task/<id> に着けて checkout を消し、解放済みと刻む(ADR 0485 決定1 / ADR 0356 決定2)", async () => {
  const db = openDb(":memory:");
  const { root, room, examinees, base } = await posedInRoom(db);
  const examinee = examinees[0]!;
  const place = await pickUp(db, examinee, room, base);
  commitWork(place.path, "answer.txt", "a committed step\n");
  const head = git(place.path, "rev-parse", "HEAD");
  writeFileSync(join(place.path, "wip.txt"), "half an answer\n");
  // 受験者は直接 cancel できない —— root の cancel が受験者まで決着させる
  cancelTaskDirectly(db, getTask(db, root.id)!, null, NOW, {}, "webui");
  expect(getTask(db, examinee.id)!.status).toBe("cancelled");

  releaseWorkspace(db, place, getTask(db, examinee.id)!, NOW);

  expect(workspaceNeedsHuman(db, root.id)).toBe(false);
  const wip = git(room.path, "rev-parse", `task/${examinee.id}`);
  expect(git(room.path, "show", `${wip}:wip.txt`)).toBe("half an answer");
  expect(git(room.path, "rev-parse", `${wip}^`)).toBe(head);
  expect(existsSync(place.path)).toBe(false);
  expect(taskCheckoutWasReleased(db, examinee.id, place.path)).toBe(true);
  db.close();
});

it.each([["解放の前", false], ["解放の後、checkout を消し終える前", true]] as const)("決着した受験者のタスクブランチが%sに失われれば、答案を面接室に取り置いてから checkout を消す(ADR 0485 決定1)", async (_, afterRelease) => {
  const db = openDb(":memory:");
  const { root, room, examinees, base } = await posedInRoom(db);
  const examinee = examinees[0]!;
  const place = await pickUp(db, examinee, room, base);
  commitWork(place.path, "answer.txt", "an answer\n");
  const answer = git(place.path, "rev-parse", "HEAD");
  const done = complete(db, place, examinee);
  const release = () => releaseWorkspace(db, place, done, NOW, true, undefined, undefined, true);

  if (afterRelease) {
    chmodSync(dirname(place.path), 0o555);
    try {
      expect(release).toThrow();
    } finally {
      chmodSync(dirname(place.path), 0o755);
    }
    expect(taskCheckoutWasReleased(db, examinee.id, place.path)).toBe(true);
  }
  loseTaskBranch(db, room, examinee.id, NOW);
  if (afterRelease) removeReleasedTaskCheckout(db, examinee.id, NOW, { workspace: room });
  else release();

  const [kept] = keptEvents(db, examinee.id);
  expect(kept!.refs).toEqual([expect.objectContaining({ sha: answer })]);
  expect(git(room.path, "show", `${kept!.refs[0]!.ref}:answer.txt`)).toBe("an answer");
  expect(keptQuestions(db, examinee.id)).toHaveLength(1);
  expect(existsSync(place.path)).toBe(false);
  expect(workspaceNeedsHuman(db, root.id)).toBe(false);
  db.close();
});

// 旧: 受験者は checkout を共有していたので、報告後の書き込みを答案に退避せず面接室を quarantine した(ADR 0109 決定3、#3053 の例外)。
// ADR 0359 決定3 の後は work と同じく観測として記録し、面接室は止めない
it("受験者の報告後の書き込みは答案に入らず観測として記録され、面接室を止めない(ADR 0359 決定3)", async () => {
  const db = openDb(":memory:");
  const { root, room, examinees, base } = await posedInRoom(db);
  const examinee = examinees[0]!;
  const place = await pickUp(db, examinee, room, base);
  commitWork(place.path, "answer.txt", "an answer\n");
  const answer = git(place.path, "rev-parse", "HEAD");
  const done = complete(db, place, examinee);
  writeFileSync(join(place.path, "late.txt"), "outside the answer\n");

  releaseWorkspace(db, place, done, NOW, true, undefined, undefined, true);

  expect(workspaceNeedsHuman(db, root.id)).toBe(false);
  expect(git(room.path, "rev-parse", `task/${done.id}`)).toBe(answer);
  expect(listEvents(db, done.id).find((e) => e.kind === "task_checkout_written_after_completion")?.payload).toMatchObject({ observation: "uncommitted", paths: ["late.txt"] });
  db.close();
});

it("未決着の受験者の解放で checkout の repo が読めなければ、task の失敗として worktree を面接室に取り置いて checkout を消し、面接室は止めない(ADR 0356 決定2 / ADR 0485 決定1)", async () => {
  const db = openDb(":memory:");
  const { root, room, examinees, base } = await posedInRoom(db);
  const examinee = examinees[0]!;
  const place = await pickUp(db, examinee, room, base);
  writeFileSync(join(place.path, "wip.txt"), "half an answer\n");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, examinee, NOW);

  expect(workspaceNeedsHuman(db, root.id)).toBe(false);
  const [kept] = worktreeSetAsides(db, examinee.id);
  expect(git(room.path, "show", `${kept!.refs[0]!.ref}:wip.txt`)).toBe("half an answer");
  expect(existsSync(place.path)).toBe(false);
  db.close();
});

it("global の insteadOf が面接室の path を http へ書き換えても、受験者の checkout は網に出ず作成する(ADR 0356 決定5)", async () => {
  const db = openDb(":memory:");
  const { room, examinees, base } = await posedInRoom(db);
  const remote = await startDenyingHttpRemote();
  const globalConfig = join(await tempDir("tidepool-global-config-"), "gitconfig");
  writeFileSync(globalConfig, `[url "${remote.url}"]\n\tinsteadOf = ${room.path}\n`);
  vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
  vi.stubEnv("LC_ALL", "C");
  const askpass = await humanAskpass();

  try {
    const examinee = examinees[0] as Task;
    await pickUp(db, examinee, room, base);
    expect(taskCheckoutPath(db, examinee.id)).toBeDefined();
    expect({ askpass: askpass.tripped(), requests: remote.requests() }).toEqual({ askpass: false, requests: [] });
  } finally {
    vi.unstubAllEnvs();
    db.close();
  }
});

it("出題が記録した head を面接室で引けなければ、受験者の準備はその理由で投げ、checkout もブランチも作らない(ADR 0276 決定1)", async () => {
  const db = openDb(":memory:");
  const workspace = await makeWorkspace("examinee-unresolvable-head");
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: workspace.name, interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  openTestInterviewRoom(db, root);
  const room = recordedInterviewRoom(db, root.id)!;
  const unknown = "0123456789abcdef0123456789abcdef01234567";
  const [examinee] = poseAccepted(db, root, POSE, "auditor", NOW, "worker", unknown) as [Task];

  await expect(pickUp(db, examinee, room, dirname(room.path))).rejects.toThrow(
    `the protected branch head the probe recorded for ${examinee.id} (${unknown}) cannot be resolved in this checkout`,
  );
  expect(taskCheckoutPath(db, examinee.id)).toBeUndefined();
  expect(existsSync(join(dirname(room.path), examinee.id))).toBe(false);
  expect(git(room.path, "branch", "--list", `task/${examinee.id}`)).toBe("");
  db.close();
});

// 旧: 受験者の checkout は記録された場所で、main の checkout が落ちた回と event 前の回の開き直しを釘にしていた(ADR 0329 決定1・2)。
// ADR 0356 決定2 の後は pickup ごとの番地に作り直す task の checkout で、開いた event が repo の後に書かれる釘は work と共有する
it("面接室の在り処が無い Interview の受験者の走る場所は、面接室が開いていないと名指して投げる(quarantine の理由になる)", async () => {
  const db = openDb(":memory:");
  const examinee = interviewExaminee(db, NOW);
  const workspace = await makeWorkspace("examinee-no-room");

  expect(() => taskRunPlace(db, examinee, workspace)).toThrow(PlaceNotOpenError);
  expect(() => taskRunPlace(db, examinee, workspace)).toThrow("the interview room of");
  db.close();
});

it("走った後の root と受験者の走る場所は実環境を解かず、名前の場所は面接室で、root の読みに実環境は入らない(ADR 0363 決定1〜3 の Status 追記 / ADR 0356 決定1)", async () => {
  const db = openDb(":memory:");
  const { room, examinees, base } = await posedInRoom(db);
  const examinee = examinees[0] as Task;
  const examineePlace = await pickUp(db, examinee, room, base);
  const picked = await pickedRoot(db, "after-pickup-real");
  const resolve = vi.fn((): WorkspaceConfig => {
    throw new UnknownWorkspaceError(picked.workspace.name);
  });

  const forRoot = taskRunPlaceForBoard(db, picked.root, resolve);
  const forExaminee = taskRunPlaceForBoard(db, examinee, resolve);

  expect(resolve).not.toHaveBeenCalled();
  expect(forRoot).toMatchObject({ path: picked.place.path, namedPlace: picked.room });
  expect(forRoot!.reads.map((read) => read.path)).not.toContain(realpathSync(picked.workspace.path));
  expect(forExaminee).toMatchObject({ path: examineePlace.path, namedPlace: room, reads: [] });
  // ADR 0363 決定1〜3 の Status 追記: Interview の役の門は workspace を追跡しない盤面でも掛かる —— 面接室は記録にある
  expect(taskRunPlaceForBoard(db, examinee, undefined)).toEqual(forExaminee);
  db.close();
});

it("走った後の work の走る場所は task の workspace を解き、解けない(drift)なら checkout の有無より先にその error を投げる(ADR 0363 決定1)", async () => {
  const db = openDb(":memory:");
  const work = registerTask(db, { type: "work", title: "work", purpose: "p", completion_criteria: "c", workspace: "gone" }, NOW, ...HUMAN_WEBUI);

  expect(() => taskRunPlaceForBoard(db, work, (name) => { throw new UnknownWorkspaceError(name ?? ""); })).toThrow(UnknownWorkspaceError);
  expect(taskRunPlaceForBoard(db, work, undefined)).toBeUndefined();
  db.close();
});

it("決着した受験者の下に repair の work を登録すると拒まれる(ADR 0268 決定5)", async () => {
  const db = openDb(":memory:");
  const [child] = (await posedInRoom(db)).examinees as [Task];
  const settled = completeTask(db, child, WORK_COMPLETION, "tako", NOW, "worker");

  expect(() => registerTask(db, { type: "work", title: "repair", purpose: "fix the answer", completion_criteria: "fixed", parent_id: settled.id }, NOW, ...HUMAN_WEBUI)).toThrow(DomainError);
  db.close();
});

// 読み専用の checkout(ADR 0361 決定1): 面接室の読み手は面接室の `.git` でなく、盤面が session ごとに出題の head だけを fetch して作る checkout を読む

/** 監査の完了の行への異議で立つ RCA —— root 配下の review で、root の面接室を読む。 */
function rcaUnderAudit(db: Db, audit: Task): Task {
  raiseObjection(db, taskDecisionLog(db, audit.id).at(-1)!.id, "the call is wrong", NOW);
  handOverAll(db, NOW);
  return listChildren(db, audit.id).find((child) => child.type === "review")!;
}

const auditOf = (db: Db, rootId: string) => listChildren(db, rootId).find((child) => child.type === "review")!;

const openedReads = (db: Db, taskId: string) => listEvents(db, taskId).flatMap((e) => (e.payload.kind === "task_checkout_opened" ? [e.payload.reads] : []));

/** root が task の checkout で環境を組んで出題し、監査が立ち(未決着)、root が解放された姿。 */
async function auditStanding(db: Db) {
  const picked = await pickedRoot(db, "audit-reads-real");
  const { root, place } = picked;
  commitWork(place.path, "probe.txt", "the environment\n");
  const head = commitRoomCopy(db, place, root.id, NOW);
  const audit = poseProbe(db, root, POSE, "tako", NOW, "worker", head);
  releaseWorkspace(db, place, root, NOW);
  return { ...picked, head, audit };
}

/** 監査を拾った姿(scheduler の順の準備)。 */
async function auditPickedUp(db: Db) {
  const standing = await auditStanding(db);
  const place = await prepareAtPickup(db, standing.workspace, standing.audit, { workspacesBaseDir: standing.base });
  return { ...standing, place, read: place.reads[0]!.path };
}

it("監査の pickup は root の面接室の出題の head だけを fetch した読み専用の checkout を alternates なしで作り、走る場所の reads・開いた event・sandbox の読み path はそれを名指して面接室の path を持たない —— 作業ツリーは出題の head の tree で、root のブランチは引けない(ADR 0361 決定1)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, head, audit, place, read } = await auditPickedUp(db);

  expect(place.reads).toEqual([{ name: root.id, path: read }]);
  expect(read === room.path || read.startsWith(`${room.path}/`)).toBe(false);
  expect(openedReads(db, audit.id)).toEqual([[{ name: root.id, path: read }]]);
  expect(git(read, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(`refs/heads/main ${head}`);
  expect(git(read, "ls-files")).toBe(git(room.path, "ls-tree", "-r", "--name-only", head));
  expect(git(read, "status", "--porcelain")).toBe("");
  expect(() => git(read, "cat-file", "-e", `task/${root.id}`)).toThrow();
  expect(existsSync(join(read, ".git", "objects", "info", "alternates"))).toBe(false);
  expect(runPlaceReadPaths(place)).toEqual([read]);
  // ADR 0457 決定1: 出題の監査は差分を読む task を持たない。ADR 0560 決定2: 実環境で走るので保護ブランチは持つ
  expect(git(place.path, "for-each-ref", "--format=%(refname) %(objectname)", "refs/board/")).toBe(`refs/board/protected ${git(workspace.path, "rev-parse", "main")}`);
  expect(listEvents(db, audit.id).find((e) => e.payload.kind === "task_checkout_opened")!.payload).not.toHaveProperty("task_diff");
  db.close();
});

it("受験者の答案が面接室に着いた後の RCA の読み専用の checkout も出題の head だけを持ち、受験者の答案のブランチも commit も引けない(ADR 0361 決定1)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, head, examinees, base } = await posedInRoom(db);
  const examinee = examinees[0]!;
  const answering = await pickUp(db, examinee, room, base);
  commitWork(answering.path, "answer.txt", "the answer\n");
  releaseWorkspace(db, answering, examinee, NOW);
  const answer = git(room.path, "rev-parse", `task/${examinee.id}`);
  const rca = rcaUnderAudit(db, auditOf(db, root.id));

  const place = await prepareAtPickup(db, workspace, rca, { workspacesBaseDir: base });

  const read = place.reads[0]!.path;
  expect(place.reads).toEqual([{ name: root.id, path: read }]);
  expect(git(read, "for-each-ref", "--format=%(objectname)")).toBe(head);
  for (const ref of [`task/${examinee.id}`, `task/${root.id}`, answer]) expect(() => git(read, "cat-file", "-e", ref)).toThrow();
  db.close();
});

it("却下の後に出し直した root の、却下した監査の行への RCA は、最新の出題でなくその監査が見た出題の head を読む(ADR 0361 決定1 / ADR 0273 決定3)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, base, head: rejectedHead, audit } = await auditStanding(db);
  completeAudit(db, audit, { verdict: "rejected", findings: "the probe leaks the real environment" }, "fugu", NOW, "worker");
  const { place: again } = await pickUpInterviewRoot(db, root, workspace);
  commitWork(again.path, "probe.txt", "the second environment\n");
  const latest = commitRoomCopy(db, again, root.id, NOW);
  poseProbe(db, getTask(db, root.id)!, POSE, "tako", NOW, "worker", latest);
  releaseWorkspace(db, again, root, NOW);
  const rca = rcaUnderAudit(db, getTask(db, audit.id)!);

  const place = await prepareAtPickup(db, workspace, rca, { workspacesBaseDir: base });

  expect(latest).not.toBe(rejectedHead);
  expect(git(place.reads[0]!.path, "for-each-ref", "--format=%(objectname)")).toBe(rejectedHead);
  db.close();
});

it("retry の新しい root の pickup は実環境と各面接室(根拠の Interview・旧い root)に別々の読み専用の checkout を作る(ADR 0361 決定1 / ADR 0426 決定2)", async () => {
  const db = openDb(":memory:");
  const evidence = await posedInRoom(db);
  const { workspace } = evidence;
  const first = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: workspace.name, evidence_task_ids: [evidence.root.id], interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  openTestInterviewRoom(db, first);
  const { place: firstPlace } = await pickUpInterviewRoot(db, first, workspace);
  commitWork(firstPlace.path, "other.txt", "the first environment\n");
  const firstHead = commitRoomCopy(db, firstPlace, first.id, NOW);
  poseAccepted(db, first, POSE, "auditor", NOW, "worker", firstHead);
  releaseWorkspace(db, firstPlace, first, NOW);
  const again = retryInterviewRoot(db, getTask(db, first.id)!, undefined, NOW, {}, "webui");
  openTestInterviewRoom(db, again);

  const { place } = await pickUpInterviewRoot(db, again, workspace);

  expect(place.reads.map((read) => read.name)).toEqual([workspace.name, evidence.root.id, first.id]);
  expect(place.reads[0]).toEqual(sessionRealEnvironmentCheckout(db, again.id));
  expect(place.reads.slice(1).map((read) => git(read.path, "for-each-ref", "--format=%(refname) %(objectname)"))).toEqual([
    `refs/heads/main ${evidence.head}`,
    `refs/heads/main ${firstHead}`,
  ]);
  db.close();
});

it("出題する前の root の面接室を読む task の読み専用の checkout は空(ref も作業ツリーも無い)で、pickup は落ちない(ADR 0361 決定1)", async () => {
  const db = openDb(":memory:");
  const evidence = await pickedRoot(db, "unposed-evidence-real");
  // 出題前の root の WIP は面接室の task/<root> に着く —— 読み手の checkout はそれも持たない(ADR 0361 退けた形)
  commitWork(evidence.place.path, "draft.txt", "half composed\n");
  releaseWorkspace(db, evidence.place, evidence.root, NOW);
  const { workspace } = evidence;
  const reader = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: workspace.name, evidence_task_ids: [evidence.root.id], interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  openTestInterviewRoom(db, reader);

  const { place } = await pickUpInterviewRoot(db, reader, workspace);

  const read = place.reads.find((place) => place.name === evidence.root.id)!.path;
  expect(readdirSync(read)).toEqual([".git"]);
  expect(git(read, "for-each-ref")).toBe("");
  db.close();
});

it.each(["repo", "parent symlink"] as const)("面接室の読み専用の checkout の番地に先にある %s は、pickup が番地を名指す host 側の失敗で止まり、中身がそのまま残って、この pickup が作った task の checkout だけが消える(ADR 0361 決定1)", async (entry) => {
  const db = openDb(":memory:");
  const { workspace, root, audit, base } = await auditStanding(db);
  appendEvent(db, { taskId: audit.id, actorId: "deckhand", origin: "board", payload: { kind: "task_picked_up" }, at: NOW });
  const reads = join(realpathSync(base), `${audit.id}.reads`);
  const at = join(reads, String(sessionId(db, audit.id)), root.id);
  const existing = entry === "repo" ? at : join(await tempDir("tidepool-existing-read-"), "old");
  leaveOldRepo(existing);
  if (entry === "parent symlink") {
    mkdirSync(reads);
    symlinkSync(existing, dirname(at));
  }
  const before = [treeBytes(reads), treeBytes(existing)];

  const failed = await prepareAtPickup(db, workspace, audit, { workspacesBaseDir: base }).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(CheckoutHostError);
  expect((failed as Error).message).toContain(entry === "repo" ? at : dirname(at));
  expect([treeBytes(reads), treeBytes(existing)]).toEqual(before);
  expect(existsSync(join(base, audit.id))).toBe(false);
  db.close();
});

it("面接室の fetch が落ちた準備は、この pickup が作った番地を消し、作る前から在った番地を残す(ADR 0361 決定1)", async () => {
  const db = openDb(":memory:");
  const evidence = await posedInRoom(db);
  const { workspace } = evidence;
  const other = await pickedRoot(db, "second-evidence-real");
  const reader = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: workspace.name, evidence_task_ids: [evidence.root.id, other.root.id], interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  openTestInterviewRoom(db, reader);
  const base = realpathSync(dirname(recordedInterviewRoom(db, reader.id)!.path));
  appendEvent(db, { taskId: reader.id, actorId: "deckhand", origin: "board", payload: { kind: "task_picked_up" }, at: NOW });
  const reads = join(base, `${reader.id}.reads`, String(sessionId(db, reader.id)));
  leaveOldRepo(join(reads, other.root.id));
  const before = treeBytes(reads);
  corruptObject(evidence.room, git(evidence.room.path, "rev-parse", `${evidence.head}:probe.txt`));

  const failed = await pickUpInterviewRoot(db, reader, workspace).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(evidence.root.id);
  expect(treeBytes(reads)).toEqual(before);
  expect(existsSync(join(base, `${reader.id}.checkout`))).toBe(false);
  db.close();
});

it("解放は読み専用の checkout とその番地の親を消し、解放の再実行は何もせず quarantine も立てない(issue #3105 の spec)", async () => {
  const db = openDb(":memory:");
  const { workspace, base, audit, place, read } = await auditPickedUp(db);

  releaseWorkspace(db, place, audit, NOW);
  releaseWorkspace(db, place, audit, NOW);

  expect(existsSync(read)).toBe(false);
  expect(existsSync(join(base, `${audit.id}.reads`))).toBe(false);
  expect(existsSync(place.path)).toBe(false);
  expect(workspaceNeedsHuman(db, workspace.name)).toBe(false);
  db.close();
});

it("ブランチの失われた read-only の task の解放は、残り物を取り置かずに task の checkout も読み専用の checkout も消し、failure question を立てる(ADR 0463 決定2 / ADR 0485 決定1)", async () => {
  const db = openDb(":memory:");
  const { workspace, audit, place, read } = await auditPickedUp(db);
  writeFileSync(join(place.path, "notes.txt"), "the audit's notes\n");
  appendEvent(db, { taskId: audit.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_branch_lost", sha: git(workspace.path, "rev-parse", `task/${audit.id}`) }, at: NOW });

  releaseWorkspace(db, place, audit, NOW);

  const kinds = listEvents(db, audit.id).map((e) => e.kind);
  expect(kinds).toEqual(expect.arrayContaining(["task_checkout_read_only_residue", "task_checkout_released"]));
  expect(kinds).not.toContain("task_checkout_beyond_branch_kept");
  expect(existsSync(place.path)).toBe(false);
  expect(existsSync(read)).toBe(false);
  expect(failureQuestionOf(db, audit.id)!.purpose).not.toContain("kept-work question");
  db.close();
});

it("読み専用の checkout を消せない解放は決着を撃たずに何も書かずに投げ、落ちた後始末の受理の再実行が消してから普通に決着する(issue #3105 の spec)", async () => {
  const db = openDb(":memory:");
  const { workspace, audit, place, read } = await auditPickedUp(db);
  const deps = { db, clock: new FakeClock(), slot: new Slot(), resolve: () => workspace, pollNow: () => {} };
  deps.slot.occupy(audit.id, sessionId(db, audit.id));
  writeFileSync(join(place.path, "notes.txt"), "the audit's notes\n");
  const before = git(workspace.path, "rev-parse", `task/${audit.id}`);
  // 番地の親を書けなくすると、読み専用の checkout の削除が EACCES で落ちる
  chmodSync(dirname(read), 0o555);
  onTestFinished(() => {
    if (existsSync(dirname(read))) chmodSync(dirname(read), 0o755);
  });

  await runTeardown(deps, audit.id, teardownStep(db, audit.id));

  expect(existsSync(read)).toBe(true);
  expect(listEvents(db, audit.id).map((e) => e.kind)).not.toContain("task_checkout_released");
  expect(git(workspace.path, "rev-parse", `task/${audit.id}`)).toBe(before);
  expect(deps.slot.currentTaskId).toBe(audit.id);

  chmodSync(dirname(read), 0o755);
  await acceptTeardownQuarantine(deps, audit.id);

  expect(existsSync(read)).toBe(false);
  expect(listEvents(db, audit.id).map((e) => e.kind)).toContain("task_checkout_released");
  // 旧: notes.txt は WIP として task/<audit> に運ばれた。ADR 0463 決定1・2: read-only の残り物として記録するだけ
  expect(git(workspace.path, "rev-parse", `task/${audit.id}`)).toBe(before);
  expect(readOnlyResidues(db, audit.id)).toEqual([
    { kind: "task_checkout_read_only_residue", path: place.path, observation: "uncommitted", paths: ["notes.txt"] },
  ]);
  db.close();
});

// 旧: 読み専用の checkout の失敗は手書きの文(「the posed head … can be fetched … into the read checkout.」)で包んでいた。ADR 0386 決定3 の後は
// 読み手の (task, 面接室) の項の文で包み、その出口(ADR 0385 決定1)が付く
it("門を通った後に面接室から出題の head を fetch できなければ、準備は面接室の名前(root id)で読み手の (task, 面接室) の項の文つきで止まり、開いた event を書かない(ADR 0386 決定3 / ADR 0361 決定1 / ADR 0276 決定3)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, head, audit } = await auditStanding(db);
  // 門を通った後に中身の blob が欠けた面接室 —— 準備は門の前半を撃ち直さない(後半だけ)ので、fetch が落ちる
  // 旧: 門の前に blob を消していた。ADR 0329 決定4 の Status 追記の後は門の項が閉包まで見て門で止まる
  await pickupGate(db, workspace, audit, base, () => NOW);
  dropObject(room, git(room.path, "rev-parse", `${head}:probe.txt`));

  const failed = await prepareAtPickup(db, workspace, audit, { workspacesBaseDir: base }).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(`The check that failed: ${taskRoomPickupPredicates(db, [audit], root.id, base)[0]!.describe}`);
  expect((failed as PickupGateError).message).toContain(`the posed head ${head} that ${audit.id} reads is present in the interview room — restore it there or cancel the Interview ${root.id}.`);
  expect(openedReads(db, audit.id)).toEqual([]);
  db.close();
});

it("実環境の名前が registry から消えて(drift)後始末が解放を飛ばしても、読み専用の checkout は消え、task の checkout は残る(issue #3105 の spec / ADR 0363 決定4)", async () => {
  const db = openDb(":memory:");
  const { workspace, audit, place, read } = await auditPickedUp(db);
  const slot = new Slot();
  slot.occupy(audit.id, sessionId(db, audit.id));
  const drifted = () => {
    throw new UnknownWorkspaceError(workspace.name);
  };

  await runTeardown({ db, clock: new FakeClock(), slot, resolve: drifted, pollNow: () => {} }, audit.id, teardownStep(db, audit.id));

  expect(existsSync(read)).toBe(false);
  expect(existsSync(place.path)).toBe(true);
  db.close();
});

it.each([
  ["`.git` が消えた", (room: WorkspaceConfig) => rmSync(join(room.path, ".git"), { recursive: true })],
  ["出題の head が引けない", (room: WorkspaceConfig) => {
    for (const ref of git(room.path, "for-each-ref", "--format=%(refname)").split("\n")) if (ref !== "refs/heads/main") git(room.path, "update-ref", "-d", ref);
    git(room.path, "reflog", "expire", "--expire=now", "--all");
    git(room.path, "gc", "--quiet", "--prune=now");
  }],
])("読む面接室の %s とき、監査の pickup の門は面接室の名前(root id)で止まり、読み専用の checkout を作らない(ADR 0361 決定1 / ADR 0329 追記 決定7)", async (_, breakRoom) => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, audit } = await auditStanding(db);
  breakRoom(room);

  const failed = await pickupGate(db, workspace, audit, base, () => NOW).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect(existsSync(join(base, `${audit.id}.reads`))).toBe(false);
  db.close();
});

// (task, 面接室)の項(issue #3136 / ADR 0329 決定4 の Status 追記): 項は準備がその task のために面接室から fetch するものを、fetch が要る閉包まで検査する

/** 却下 → 出し直し → 却下した監査の行への RCA の姿。`rejected` は却下した監査が見た出題の head で、RCA が読む head。 */
async function rcaOnRejectedAudit(db: Db, beforeObjection: (rootId: string) => void = () => {}) {
  const standing = await auditStanding(db);
  const { workspace, root, audit } = standing;
  completeAudit(db, audit, { verdict: "rejected", findings: "the probe leaks the real environment" }, "fugu", NOW, "worker");
  const { place: again } = await pickUpInterviewRoot(db, root, workspace);
  commitWork(again.path, "probe.txt", "the second environment\n");
  const latest = commitRoomCopy(db, again, root.id, NOW);
  poseProbe(db, getTask(db, root.id)!, POSE, "tako", NOW, "worker", latest);
  releaseWorkspace(db, again, root, NOW);
  beforeObjection(root.id);
  return { ...standing, rejected: standing.head, latest, rca: rcaUnderAudit(db, getTask(db, audit.id)!) };
}

const looseObject = (room: WorkspaceConfig, oid: string) => join(room.path, ".git", "objects", oid.slice(0, 2), oid.slice(2));

/** 面接室から loose object を1つ消す。 */
const dropObject = (room: WorkspaceConfig, oid: string) => rmSync(looseObject(room, oid));

/** 面接室から commit の loose object を消す(keep-around の ref は残す —— ref を消せば受理の比較が先にそれを名指す、ADR 0373 決定7)。戻す関数を返す。 */
function dropFromRoom(room: WorkspaceConfig, sha: string): () => void {
  const saved = readFileSync(looseObject(room, sha));
  dropObject(room, sha);
  return () => writeFileSync(looseObject(room, sha), saved);
}

it("RCA が読む却下した監査の出題の head が面接室から消えると、RCA の pickup の門と面接室の名前への回答の両方がその head を名指して面接室の名前(root id)で止まり、戻すと回答が受理されて RCA の準備が通る(issue #3136 / ADR 0329 決定4 / ADR 0361 決定1)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, rejected, latest, rca } = await rcaOnRejectedAudit(db);
  const restore = dropFromRoom(room, rejected);

  const failed = await pickupGate(db, workspace, rca, base, () => NOW).catch((err: unknown) => err);

  expect(latest).not.toBe(rejected);
  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(rejected);
  await expect(quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock }).workspace!(root.id, undefined, "webui")).rejects.toThrow(rejected);

  restore();
  await expect(quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock }).workspace!(root.id, undefined, "webui")).resolves.toBeUndefined();
  const place = await prepareAtPickup(db, workspace, rca, { workspacesBaseDir: base, reads: await pickupGate(db, workspace, rca, base, () => NOW) });
  expect(git(place.reads[0]!.path, "for-each-ref", "--format=%(objectname)")).toBe(rejected);
  db.close();
});

// 旧: 失敗 question の abandon で RCA を倒してから答えた。Quarantine の間 RCA は走らず失敗 question も立たないので、その経路は開かない(ADR 0385)
it("同じ姿で面接室の名前の Quarantine に `cancel the RCAs that need missing objects` と答えると、head の欠けた異議の RCA(self と auditor)が cancelled になって question が閉じ、cancel の event は欠けた head と答えた question を名指し、root と監査は動かず、その後に第2回の帰責が撃たれる(issue #3159 / ADR 0385 決定2・3 / issue #3136)", async () => {
  const db = openDb(":memory:");
  const { room, root, rejected, audit } = await rcaOnRejectedAudit(db);
  dropFromRoom(room, rejected);
  const rcas = listChildren(db, audit.id).filter((child) => child.type === "review");
  const standing = () => [root.id, ...listChildren(db, root.id).map((child) => child.id)].map((id) => getTask(db, id)!.status);
  const before = standing();

  const question = await answerRoom(db, root.id, CANCEL_THE_RCAS);

  expect(rcas.map((rca) => getTask(db, rca.id)!.status)).toEqual(["cancelled", "cancelled"]);
  expect(getTask(db, question.id)!.status).toBe("done");
  expect(openQuarantineQuestion(db, "workspace", root.id)).toBeUndefined();
  expect(standing()).toEqual(before);
  for (const rca of rcas) expect(listEvents(db, rca.id).at(-1)!.payload).toEqual({ kind: "task_cancelled", origin_question_id: question.id, missing_head: rejected });
  refireRetrospectiveCalls(db, { ...noRetrospectiveCalls, attributionClient: new FakeAttributionClient() }, () => NOW);
  await new Promise((resolve) => setImmediate(resolve));
  expect(listEvents(db, audit.id).filter((e) => e.payload.kind === "objection_attributed" && e.payload.round === "after_rca")).toHaveLength(1);
  db.close();
});

it.each([
  ["出題の head の blob", (room: WorkspaceConfig, head: string) => git(room.path, "rev-parse", `${head}:probe.txt`)],
  ["出題の head の先祖の commit", (room: WorkspaceConfig, head: string) => git(room.path, "rev-parse", `${head}^`)],
])("出題の head の commit が残り、%s が欠けた面接室では、監査の pickup の門と面接室の名前への回答の両方が面接室の名前(root id)で拒む(issue #3136 / ADR 0329 決定4)", async (_, missing) => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, head, audit } = await auditStanding(db);
  const oid = missing(room, head);
  dropObject(room, oid);

  const failed = await pickupGate(db, workspace, audit, base, () => NOW).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(oid);
  await expect(quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock }).workspace!(root.id, undefined, "webui")).rejects.toThrow(oid);
  db.close();
});

it("出題の head の commit が残り blob が欠けた面接室では、未決着の受験者の pickup の門と面接室の名前への回答の両方が面接室の名前(root id)で拒む(issue #3136 / ADR 0329 決定4)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, head, examinees } = await posedInRoom(db);
  const blob = git(room.path, "rev-parse", `${head}:probe.txt`);
  dropObject(room, blob);

  const failed = await pickupGate(db, workspace, examinees[0]!, base, () => NOW).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(blob);
  await expect(quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock }).workspace!(root.id, undefined, "webui")).rejects.toThrow(blob);
  db.close();
});

it("面接室の名前の Quarantine の本文は、未決着の異議の RCA が読む却下した監査の出題の head の項を並べ、決着した監査の項は並べない(issue #3136 / ADR 0329 決定4)", async () => {
  const db = openDb(":memory:");
  const { root, audit, rejected, latest } = await rcaOnRejectedAudit(db);
  const rcas = listChildren(db, audit.id).filter((child) => child.type === "review");

  registerQuarantine(db, "workspace", root.id, "the place broke", NOW);
  const purpose = getTask(db, openQuarantineQuestion(db, "workspace", root.id)!.id)!.purpose;

  for (const rca of rcas) expect(purpose).toContain(`the posed head ${rejected} that ${rca.id} reads`);
  expect(purpose).not.toContain(audit.id);
  expect(purpose).toContain(latest);
  db.close();
});

it("面接室が記録に無い受験者の pickup の門は、受験者の (task, 面接室) の項で面接室の名前(root id)で止まり、面接室の番地を作らない(issue #3136 / ADR 0329 追記 決定7)", async () => {
  const db = openDb(":memory:");
  const workspace = await makeWorkspace("examinee-unrecorded-room");
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: workspace.name, interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  const [examinee] = poseAccepted(db, root, POSE, "auditor", NOW, "worker", "0123456789abcdef0123456789abcdef01234567") as [Task];
  const base = dirname(workspace.path);

  const failed = await pickupGate(db, workspace, examinee, base, () => NOW).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(`The check that failed: every object reachable from the task branch \`task/${examinee.id}\` of the examinee ${examinee.id}`);
  expect(existsSync(join(base, root.id))).toBe(false);
  db.close();
});

it.each([
  ["受験者", async (db: Db) => {
    const { workspace, root, room, base, examinees } = await posedInRoom(db);
    const examinee = examinees[0]!;
    const answering = await pickUp(db, examinee, room, base);
    commitWork(answering.path, "answer.txt", "the answer\n");
    releaseWorkspace(db, answering, examinee, NOW);
    return { workspace, root, room, base, task: examinee };
  }],
  ["root", async (db: Db) => {
    const { workspace, root, room, base, place } = await pickedRoot(db, "dangling-root-branch-real");
    commitWork(place.path, "draft.txt", "half composed\n");
    releaseWorkspace(db, place, root, NOW);
    return { workspace, root, room, base, task: root };
  }],
])("面接室の %s のタスクブランチの ref が残り tip の commit が欠けると、pickup の門と面接室の名前への回答の両方が面接室の名前(root id)で拒む —— 無いブランチとは読まない(issue #3136 / ADR 0242 決定3)", async (_, picked) => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, task } = await picked(db);
  const tip = git(room.path, "rev-parse", `task/${task.id}`);
  dropObject(room, tip);

  const failed = await pickupGate(db, workspace, getTask(db, task.id)!, base, () => NOW).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(`task/${task.id}`);
  await expect(quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock }).workspace!(root.id, undefined, "webui")).rejects.toThrow(`task/${task.id}`);
  db.close();
});

it.each([
  ["根拠に読む root", async (db: Db, evidence: Awaited<ReturnType<typeof posedInRoom>>) => {
    const reader = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: evidence.workspace.name, evidence_task_ids: [evidence.root.id], interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
    openTestInterviewRoom(db, reader);
    return reader;
  }],
  ["retry の新しい root", async (db: Db, evidence: Awaited<ReturnType<typeof posedInRoom>>) => {
    const again = retryInterviewRoot(db, getTask(db, evidence.root.id)!, undefined, NOW, {}, "webui");
    openTestInterviewRoom(db, again);
    return again;
  }],
])("%s が読む面接室の最新の出題の head の blob が欠けると、その面接室の名前への回答は head と読む root を名指して拒み、読む root の pickup の門はその面接室の名前で止まる(issue #3136 / ADR 0329 決定4)", async (_, reading) => {
  const db = openDb(":memory:");
  const evidence = await posedInRoom(db);
  const { workspace, root, room, head, base } = evidence;
  const reader = await reading(db, evidence);
  dropObject(room, git(room.path, "rev-parse", `${head}:probe.txt`));

  const refused = quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock }).workspace!(root.id, undefined, "webui");

  // 旧: 開く task の項は1つで、拒否が読む root を名指した。ADR 0385 決定1 の後は出口ごとに項が分かれ、先に撃つ面接室の root と受験者の項が
  // 拒否の理由になり、読む root の項は別に落ちる
  await expect(refused).rejects.toThrow(head);
  const readerItem = namePickupPredicates(db, root.id, room, base).find((p) => p.describe.includes(`the posed head ${head} that ${reader.id} reads`))!;
  expect(() => { if (readerItem.phase === "before-open") readerItem.check(); }).toThrow(head);
  const failed = await pickupGate(db, workspace, getTask(db, reader.id)!, base, () => NOW).catch((err: unknown) => err);
  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(head);
  db.close();
});

// ADR 0427 決定1: 壊れた `task/<受験者>` を「まだ無い」と読めば、門は切る元(出題の head)を確かめて通り、受験者は書いた作業の無いブランチから走り直す
it("受験者のブランチが壊れた面接室の (task, 面接室) の項は、切る元で代えずに、壊れた ref を名指して落ちる", async () => {
  const db = openDb(":memory:");
  const { root, room, examinees, base } = await posedInRoom(db);
  const examinee = examinees[0]!;
  await pickUp(db, examinee, room, base);
  const item = namePickupPredicates(db, root.id, room, base).find((p) => p.describe.includes(`the task branch \`task/${examinee.id}\` of the examinee`))!;
  const check = () => { if (item.phase === "before-open") item.check(); };
  check();

  garbage(room, `refs/heads/task/${examinee.id}`);

  expect(check).toThrow(`refs/heads/task/${examinee.id}`);
  db.close();
});

// 面接室の Quarantine の出口(issue #3159 / ADR 0385): 項の出口の文は項の持ち主を倒せる人間の扉から導き、読む head が欠けた RCA は回答で倒す

const CANCEL_THE_RCAS = "cancel the RCAs that need missing objects";

/** 面接室の名前の Quarantine を立て、本文の番号つきの検査の一覧を返す。 */
const quarantineChecksListed = (db: Db, rootId: string) => {
  registerQuarantine(db, "workspace", rootId, "the place broke", NOW);
  return getTask(db, openQuarantineQuestion(db, "workspace", rootId)!.id)!.purpose.split("\n").filter((line) => /^\d+\. /.test(line));
};

it("面接室の Quarantine の本文は、異議の RCA の項に回答の選択肢を、監査・root のブランチ・面接室そのものの項に Interview の root の cancel を出口として名指し、RCA の項は1つずつ並べて「開く task の cancel」を言わない(issue #3159 / ADR 0385 決定1)", async () => {
  const db = openDb(":memory:");
  const { root, audit, rejected, latest } = await rcaOnRejectedAudit(db);
  const rcas = listChildren(db, audit.id).filter((child) => child.type === "review");
  const latestAudit = listChildren(db, root.id).filter((child) => child.type === "review").at(-1)!;

  const items = quarantineChecksListed(db, root.id);

  for (const rca of rcas) {
    expect(items.filter((item) => item.includes(rca.id))).toEqual([expect.stringMatching(new RegExp(`the posed head ${rejected} that ${rca.id} reads is present in the interview room — restore it there or answer \`${CANCEL_THE_RCAS}\`\\.$`))]);
  }
  expect(items).toContainEqual(expect.stringMatching(new RegExp(`the posed head ${latest} that ${latestAudit.id} reads.* — restore it there or cancel the Interview ${root.id}\\.$`)));
  expect(items).toContainEqual(expect.stringMatching(new RegExp(`the task branch \`task/${root.id}\` of ${root.id}.* — restore it there or cancel the Interview ${root.id}\\.$`)));
  expect(items).toContainEqual(expect.stringContaining(`the posed head ${latest} resolves in the interview room — restore it there or cancel the Interview ${root.id}.`));
  expect(items.join("\n")).not.toContain("cancel the task that opens it");
  db.close();
});

type Posed = Awaited<ReturnType<typeof posedInRoom>>;

it.each([
  ["受験者", async (_db: Db, posed: Posed) => posed.examinees[0]!, (posed: Posed) => posed.root.id],
  ["根拠に読む root", async (db: Db, posed: Posed) => {
    const reader = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: posed.workspace.name, evidence_task_ids: [posed.root.id], interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
    openTestInterviewRoom(db, reader);
    return reader;
  }, undefined],
  ["retry の新しい root", async (db: Db, posed: Posed) => {
    const again = retryInterviewRoot(db, getTask(db, posed.root.id)!, undefined, NOW, {}, "webui");
    openTestInterviewRoom(db, again);
    return again;
  }, undefined],
])("%s の (task, 面接室) の項の出口は、その task を倒せる Interview の root の cancel を名指す(issue #3159 / ADR 0385 決定1)", async (_, opening, owner) => {
  const db = openDb(":memory:");
  const posed = await posedInRoom(db);
  const task = await opening(db, posed);

  const openers = namePickupPredicates(db, posed.root.id, posed.room, posed.base).filter((p) => !p.own);

  expect(openers.filter((p) => p.describe.includes(task.id)).map((p) => p.describe)).toEqual([
    expect.stringMatching(new RegExp(` — restore it there or cancel the Interview ${owner?.(posed) ?? task.id}\\.$`)),
  ]);
  db.close();
});

/** 面接室の名前の Quarantine を立て、回答の口(`submitAnswer`)から答える。`checks` は解除の門の map(既定は合成 root と同じ組み方)。 */
async function answerRoom(db: Db, rootId: string, answer: string, checks: QuarantineChecks = quarantineChecks({ db, clock: boardClock, quarantineResolvers: {} })) {
  registerQuarantine(db, "workspace", rootId, "the place broke", NOW);
  const question = getTask(db, openQuarantineQuestion(db, "workspace", rootId)!.id)!;
  await submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: checks }, question, [answer], undefined, () => NOW, "webui");
  return question;
}

/** 回答の口を通さずに検査だけを撃ち、受理の段(回答の transaction の中で撃つもの)を返す —— 検査と回答の transaction の間に盤面を動かす test が使う。 */
async function checkedAnswer(db: Db, rootId: string, answer: string) {
  const accepted = await quarantineChecks({ db, clock: boardClock, quarantineResolvers: {} }).workspace!(rootId, answer, "webui");
  return (accepted as { withAnswer: (questionId: string) => void }).withAnswer;
}

/** 面接室を根拠に読む別の Interview の root を立てる —— 面接室を開く未決着の task が1つ増える。 */
const readerOpensRoom = (db: Db, workspace: WorkspaceConfig, rootId: string) =>
  registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: workspace.name, evidence_task_ids: [rootId], interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);

it("開く未決着の task が無く済まなかった解放も無い面接室の Quarantine は、面接室ごと消えていても `repaired by hand` で解除される —— 面接室そのものの項も repo を読む検査も撃たない(issue #3159 / ADR 0385 決定6)", async () => {
  const { db, root, room } = await restedInterviewRoom("room-gone-no-openers", false);
  cancelTaskDirectly(db, getTask(db, root.id)!, null, NOW, {}, "webui");
  rmSync(room.path, { recursive: true });

  await answerRoom(db, root.id, "repaired by hand");

  expect(openQuarantineQuestion(db, "workspace", root.id)).toBeUndefined();
  db.close();
});

it("開く未決着の task は無くても済まなかった解放が残る面接室の Quarantine は、面接室そのものの項を撃ち、面接室ごと消えていれば拒む(issue #3159 / ADR 0385 決定6)", async () => {
  const db = openDb(":memory:");
  const { root, room } = await pickedRoot(db, "room-gone-owed-release");
  cancelTaskDirectly(db, getTask(db, root.id)!, null, NOW, {}, "webui");
  rmSync(room.path, { recursive: true });

  await expect(answerRoom(db, root.id, "repaired by hand")).rejects.toThrow(`a git repository exists at the recorded room ${room.path}`);
  expect(openQuarantineQuestion(db, "workspace", root.id)).toBeDefined();
  db.close();
});

it("開く未決着の task が残る面接室の Quarantine は、今どおり面接室そのものの項を撃ち、面接室ごと消えていれば拒む(issue #3159 / ADR 0385 決定6)", async () => {
  const { db, root, room } = await restedInterviewRoom("room-gone-root-alive", false);
  rmSync(room.path, { recursive: true });

  await expect(answerRoom(db, root.id, "repaired by hand")).rejects.toThrow(`a git repository exists at the recorded room ${room.path}`);
  expect(openQuarantineQuestion(db, "workspace", root.id)).toBeDefined();
  db.close();
});

it("開く未決着の task が残らないと読んだ検査の後、回答の transaction までに面接室を開く task が立てば、受理の段は投げる(issue #3159 / ADR 0385 決定6)", async () => {
  const { db, ws, root, room } = await restedInterviewRoom("room-gone-reader-appears", false);
  cancelTaskDirectly(db, getTask(db, root.id)!, null, NOW, {}, "webui");
  rmSync(room.path, { recursive: true });
  registerQuarantine(db, "workspace", root.id, "the place broke", NOW);
  const question = openQuarantineQuestion(db, "workspace", root.id)!;

  const withAnswer = await checkedAnswer(db, root.id, "repaired by hand");
  readerOpensRoom(db, ws, root.id);

  expect(() => db.transaction(() => withAnswer(question.id))()).toThrow(`a task started opening the interview room ${root.id}`);
  db.close();
});

/** 面接室の名前の Quarantine に新しい回答で答える直前の姿: 異議の RCA(self と auditor)と、木の event の数と RCA の status を返す関数。 */
async function rcasBeforeAnswer(db: Db, beforeObjection?: (rootId: string) => void) {
  const standing = await rcaOnRejectedAudit(db, beforeObjection);
  const rcas = listChildren(db, standing.audit.id).filter((child) => child.type === "review");
  registerQuarantine(db, "workspace", standing.root.id, "the place broke", NOW);
  const question = openQuarantineQuestion(db, "workspace", standing.root.id)!;
  const tree = () => [standing.root.id, question.id, ...listChildren(db, standing.root.id).map((child) => child.id), ...rcas.map((rca) => rca.id)];
  const written = () => tree().flatMap((id) => listEvents(db, id)).length;
  const statuses = () => rcas.map((rca) => getTask(db, rca.id)!.status);
  return { ...standing, rcas, question, written, statuses };
}

/** 拒否の文(拒まれなければ undefined)。 */
const refusal = (answered: Promise<unknown>) => answered.then(() => undefined, (err: Error) => err.message);

it("項の落ちた RCA と一緒に root のブランチの項も落ちていれば、新しい回答はその項を名指して何も書かずに拒み、面接室の repo が残っているので root の cancel を先に案内しない(issue #3159 / ADR 0385 決定3)", async () => {
  const db = openDb(":memory:");
  const { room, root, rejected, written, statuses } = await rcasBeforeAnswer(db);
  dropFromRoom(room, rejected);
  dropObject(room, git(room.path, "rev-parse", `task/${root.id}`));
  const before = written();

  const refused = await refusal(answerRoom(db, root.id, CANCEL_THE_RCAS));

  expect(refused).toContain(`task/${root.id}`);
  expect(refused).not.toContain("still open the interview room");
  expect(statuses()).toEqual(["todo", "todo"]);
  expect(written()).toBe(before);
  db.close();
});

it("項の落ちた RCA が居なければ、新しい回答は何も書かずに拒む(issue #3159 / ADR 0385 決定2)", async () => {
  const db = openDb(":memory:");
  const { root, written, statuses } = await rcasBeforeAnswer(db);
  const before = written();

  await expect(answerRoom(db, root.id, CANCEL_THE_RCAS)).rejects.toThrow(`no RCA that opens the interview room ${root.id} needs missing objects`);
  expect(statuses()).toEqual(["todo", "todo"]);
  expect(written()).toBe(before);
  db.close();
});

it("項の落ちた RCA が居らず別の項が落ちていれば、新しい回答の拒否文はその項を名指す(issue #3159 / ADR 0385 決定2)", async () => {
  const db = openDb(":memory:");
  const { room, root } = await rcasBeforeAnswer(db);
  dropObject(room, git(room.path, "rev-parse", `task/${root.id}`));

  const refused = await refusal(answerRoom(db, root.id, CANCEL_THE_RCAS));

  expect(refused).toContain(`no RCA that opens the interview room ${root.id} needs missing objects`);
  expect(refused).toContain(`task/${root.id}`);
  db.close();
});

it("倒す RCA の配下に開いた失敗 question があれば、新しい回答はその question を名指して何も書かずに拒む(issue #3159 / ADR 0385 決定4)", async () => {
  const db = openDb(":memory:");
  const { room, root, rejected, rcas, written, statuses } = await rcasBeforeAnswer(db);
  dropFromRoom(room, rejected);
  const failure = failureQuestion(db, rcas[0]!.id, NOW);
  const before = written();

  await expect(answerRoom(db, root.id, CANCEL_THE_RCAS)).rejects.toThrow(failure.id);
  expect(statuses()).toEqual(["todo", "todo"]);
  expect(written()).toBe(before);
  db.close();
});

it("倒す RCA の担当に開いた agent の Quarantine があれば、新しい回答はその question を名指して何も書かずに拒む(issue #3159 / ADR 0385 決定4)", async () => {
  const db = openDb(":memory:");
  const { room, root, rejected, rcas, written, statuses } = await rcasBeforeAnswer(db);
  dropFromRoom(room, rejected);
  const self = rcas.find((rca) => rca.assignee !== null)!;
  registerQuarantine(db, "agent", self.assignee!, "the agent broke", NOW);
  const agentQuestion = openQuarantineQuestion(db, "agent", self.assignee!)!;
  const before = written();

  await expect(answerRoom(db, root.id, CANCEL_THE_RCAS)).rejects.toThrow(agentQuestion.id);
  expect(statuses()).toEqual(["todo", "todo"]);
  expect(written()).toBe(before);
  db.close();
});

it("倒す RCA の担当を resolver が写す種類の Quarantine(Harness の封じ込め)が止めていても、新しい回答はその question を名指して拒む(issue #3159 / ADR 0385 決定4)", async () => {
  const db = openDb(":memory:");
  const { room, root, rejected, rcas, statuses } = await rcasBeforeAnswer(db);
  dropFromRoom(room, rejected);
  const self = rcas.find((rca) => rca.assignee !== null)!;
  registerQuarantine(db, "harnessContainment", "claude-code", "the sandbox broke", NOW);
  const harnessQuestion = openQuarantineQuestion(db, "harnessContainment", "claude-code")!;
  const checks = quarantineChecks({ db, clock: boardClock, quarantineResolvers: { harnessContainment: () => [self.assignee!] } });

  await expect(answerRoom(db, root.id, CANCEL_THE_RCAS, checks)).rejects.toThrow(harnessQuestion.id);
  expect(statuses()).toEqual(["todo", "todo"]);
  db.close();
});

it("検査の後、回答の transaction までに倒す RCA の担当に Quarantine が立てば、受理の段はその question を名指して投げ、RCA は todo のまま(issue #3159 / ADR 0385 決定3・4)", async () => {
  const db = openDb(":memory:");
  const { room, root, rejected, rcas, question, statuses } = await rcasBeforeAnswer(db);
  dropFromRoom(room, rejected);
  const self = rcas.find((rca) => rca.assignee !== null)!;

  const withAnswer = await checkedAnswer(db, root.id, CANCEL_THE_RCAS);
  registerQuarantine(db, "agent", self.assignee!, "the agent broke", NOW);

  expect(() => db.transaction(() => withAnswer(question.id))()).toThrow(openQuarantineQuestion(db, "agent", self.assignee!)!.id);
  expect(statuses()).toEqual(["todo", "todo"]);
  db.close();
});

it("面接室ごと消え root を cancel した後も RCA が残れば、新しい回答で RCA が cancelled になり、面接室そのものの項も repo を読む検査も撃たずに Quarantine が解除される(issue #3159 / ADR 0385 決定2・6)", async () => {
  const db = openDb(":memory:");
  const { room, root, statuses } = await rcasBeforeAnswer(db);
  cancelTaskDirectly(db, getTask(db, root.id)!, null, NOW, {}, "webui");
  rmSync(room.path, { recursive: true });

  await answerRoom(db, root.id, CANCEL_THE_RCAS);

  expect(statuses()).toEqual(["cancelled", "cancelled"]);
  expect(openQuarantineQuestion(db, "workspace", root.id)).toBeUndefined();
  db.close();
});

it("同じ姿で、検査の後に面接室を開く task が立てば、回答の transaction の中で RCA の cancel の後に投げた受理の段は回答ごと巻き戻り、RCA は todo で question は開いたまま(issue #3159 / ADR 0385 決定3・6)", async () => {
  const db = openDb(":memory:");
  const { workspace, room, root, statuses } = await rcasBeforeAnswer(db);
  cancelTaskDirectly(db, getTask(db, root.id)!, null, NOW, {}, "webui");
  rmSync(room.path, { recursive: true });
  const real = quarantineChecks({ db, clock: boardClock, quarantineResolvers: {} });
  const checks: QuarantineChecks = {
    workspace: async (value, answer, origin) => {
      const accepted = await real.workspace!(value, answer, origin);
      readerOpensRoom(db, workspace, root.id);
      return accepted;
    },
  };

  await expect(answerRoom(db, root.id, CANCEL_THE_RCAS, checks)).rejects.toThrow(`a task started opening the interview room ${root.id}`);
  expect(statuses()).toEqual(["todo", "todo"]);
  expect(openQuarantineQuestion(db, "workspace", root.id)).toBeDefined();
  db.close();
});

it("面接室ごと消えても root が生きていれば、新しい回答は面接室そのものの項で何も書かずに拒み、拒否文は残る開く task を名指して root の cancel を先に案内する(issue #3159 / ADR 0385 決定3)", async () => {
  const db = openDb(":memory:");
  const { room, root, written, statuses } = await rcasBeforeAnswer(db);
  rmSync(room.path, { recursive: true });
  const before = written();

  const refused = await refusal(answerRoom(db, root.id, CANCEL_THE_RCAS));

  expect(refused).toContain(`a git repository exists at the recorded room ${room.path}`);
  expect(refused).toMatch(new RegExp(`${root.id}.* still open the interview room ${root.id} after this answer — cancel the Interview ${root.id} first, then answer \`${CANCEL_THE_RCAS}\` again\\.`));
  expect(statuses()).toEqual(["todo", "todo"]);
  expect(written()).toBe(before);
  db.close();
});

/** 面接室の名前の Quarantine の question の読み口: 保存された行と、注釈を広げた行。 */
function displayed(db: Db, name: string) {
  const stored = getTask(db, openQuarantineQuestion(db, "workspace", name)!.id)!;
  return { stored, shown: { ...stored, ...questionAnnotations(db, stored) } };
}

it("面接室の Quarantine の RCA を倒す選択肢と説明と捨てられる work は、面接室を開く未決着の RCA が居る間だけ読み口の別の注釈に現れ —— Quarantine の後に RCA が立っても現れ —— question の選択肢・本文・cancel option には入らない(issue #3159 / ADR 0385 決定5)", async () => {
  const db = openDb(":memory:");
  const { root, audit } = await auditStanding(db);
  completeAudit(db, audit, { verdict: "rejected", findings: "the probe leaks the real environment" }, "fugu", NOW, "worker");
  registerQuarantine(db, "workspace", root.id, "the place broke", NOW);

  const before = displayed(db, root.id).shown;
  const rca = rcaUnderAudit(db, getTask(db, audit.id)!);
  const { stored, shown } = displayed(db, root.id);

  expect(before.room_rca_choice).toBeNull();
  expect(shown.room_rca_choice).toEqual({ option: CANCEL_THE_RCAS, description: expect.stringContaining(rca.id), discards: [] });
  expect(shown.question_items).toEqual(stored.question_items);
  expect(shown.purpose).toBe(stored.purpose);
  expect(shown.question_cancel_option).toBeNull();
  db.close();
});

it("実環境の workspace の Quarantine の読み口には、その workspace で走る未決着の RCA が居ても RCA を倒す選択肢が現れない(issue #3159 / ADR 0385 決定5)", async () => {
  const db = openDb(":memory:");
  const work = registerTask(db, { type: "work", title: "parser", purpose: "write a parser", completion_criteria: "it parses", workspace: "sandbox" }, NOW, ...HUMAN_WEBUI);
  logDecision(db, work, "chose a hand-written parser", "tako", NOW, "worker");
  const rca = rcaUnderAudit(db, work);
  registerQuarantine(db, "workspace", "sandbox", "the place broke", NOW);

  expect(unsettledOpenersOf(db, "sandbox").map((task) => task.id)).toContain(rca.id);
  expect(displayed(db, "sandbox").shown.room_rca_choice).toBeNull();
  db.close();
});

it("選択肢が表示されていない —— 面接室を開く RCA が居ない —— ときに同じ文言で答えると、倒す RCA が無いので拒む(issue #3159 / ADR 0385 決定5)", async () => {
  const db = openDb(":memory:");
  const { root } = await auditStanding(db);
  registerQuarantine(db, "workspace", root.id, "the place broke", NOW);

  expect(displayed(db, root.id).shown.room_rca_choice).toBeNull();
  await expect(answerRoom(db, root.id, CANCEL_THE_RCAS)).rejects.toThrow(`no RCA that opens the interview room ${root.id} needs missing objects`);
  db.close();
});

it("人間が読んだ時には選択肢が表示されていなかった —— 面接室を開く RCA が居なかった —— 文言でも、答える時点で項の落ちた RCA が居れば受理する(issue #3159 / ADR 0385 決定5)", async () => {
  const db = openDb(":memory:");
  let shownWhenRead: unknown;
  const { room, root, rejected, statuses } = await rcasBeforeAnswer(db, (rootId) => {
    registerQuarantine(db, "workspace", rootId, "the place broke", NOW);
    shownWhenRead = displayed(db, rootId).shown.room_rca_choice;
  });
  dropFromRoom(room, rejected);

  await answerRoom(db, root.id, CANCEL_THE_RCAS);

  expect(shownWhenRead).toBeNull();
  expect(statuses()).toEqual(["cancelled", "cancelled"]);
  db.close();
});

// 面接室が task の準備に提供するものと面接室の項の並び(issue #3165 / ADR 0386): 項と準備は1つの答えを読み、pickup の門・解除の門・本文は1つの並びを読む

/** task の `task_branch_created` が残した、ブランチを切った sha。 */
const forkedAt = (db: Db, taskId: string) => listEvents(db, taskId).flatMap((e) => (e.payload.kind === "task_branch_created" ? [e.payload.sha] : []))[0];

it.each([
  ["受験者", async (db: Db) => {
    const { room, examinee } = await examineeAnswered(db);
    return { room, task: examinee };
  }],
  ["root", async (db: Db) => {
    const { root, room } = await posedInRoom(db);
    return { room, task: root };
  }],
])("%s の完了で、人間しか書けない path の比較が受け取る fork 元は、ブランチが進んだ後もブランチを切ったときの sha(ADR 0386 決定1 / ADR 0362 決定2)", async (_, picked) => {
  const db = openDb(":memory:");
  const { room, task } = await picked(db);

  expect(git(room.path, "rev-parse", `task/${task.id}`)).not.toBe(forkedAt(db, task.id));
  expect(taskDiff(db, room, getTask(db, task.id)!, () => NOW, git(room.path, "rev-parse", `task/${task.id}`)).forkSource).toBe(forkedAt(db, task.id));
  db.close();
});

/** 実環境 `name` を読む Interview の root —— 面接室はまだ開かない。 */
async function interviewRootOn(db: Db, name: string) {
  const workspace = await makeWorkspace(name);
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: workspace.name, interview_targets: [opusHigh] as never }, NOW, ...HUMAN_WEBUI);
  return { workspace, root };
}

/** 面接室を開いた(記録した)が、まだ拾っていない root —— 面接室に root のブランチも基準の行も無い。 */
async function rootInOpenedRoom(db: Db, name: string) {
  const { workspace, root } = await interviewRootOn(db, name);
  openTestInterviewRoom(db, root);
  const room = recordedInterviewRoom(db, root.id)!;
  return { workspace, root, room, base: dirname(room.path) };
}

it("記録された面接室で root のブランチが無く保護ブランチの blob が欠けると、root の pickup の門と面接室の名前への回答の両方が root の項(切る元の閉包)で面接室の名前(root id)で止まる(issue #3163 / ADR 0386 決定1・2)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, base } = await rootInOpenedRoom(db, "root-fork-source-missing");
  commitWork(room.path, "seed.txt", "seeded by hand\n");
  const blob = git(room.path, "rev-parse", "main:seed.txt");
  dropObject(room, blob);

  const failed = await pickupGate(db, workspace, root, base, () => NOW).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(blob);
  expect((failed as PickupGateError).message).toContain(`The check that failed: every object reachable from the task branch \`task/${root.id}\` of ${root.id}`);
  await expect(quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock }).workspace!(root.id, undefined, "webui")).rejects.toThrow(blob);
  db.close();
});

it("面接室が記録に無い root は (task, 面接室) の項を持たず、最初の pickup は門を通って面接室を開き、保護ブランチの head からブランチを切る(ADR 0386 決定2 / ADR 0329 決定1)", async () => {
  const db = openDb(":memory:");
  const { workspace, root } = await interviewRootOn(db, "root-unrecorded-room");
  const base = await tempDir("tidepool-rooms-");

  expect(taskRoomPickupPredicates(db, [root], root.id, base)).toEqual([]);
  const reads = await pickupGate(db, workspace, root, base, () => NOW);
  openInterviewRoom(db, root, base, NOW);
  const room = recordedInterviewRoom(db, root.id)!;
  await prepareAtPickup(db, room, root, { workspacesBaseDir: base, reads, real: workspace });

  expect(forkedAt(db, root.id)).toBe(git(room.path, "rev-parse", "main"));
  db.close();
});

/** 受験者が答えを1つ commit して解放した姿 —— 面接室に受験者のブランチがある。 */
async function examineeAnswered(db: Db) {
  const posed = await posedInRoom(db);
  const examinee = posed.examinees[0]!;
  const answering = await pickUp(db, examinee, posed.room, posed.base);
  commitWork(answering.path, "answer.txt", "the answer\n");
  releaseWorkspace(db, answering, examinee, NOW);
  return { ...posed, examinee };
}

/** 項が門の時点で検査する rev の sha —— 面接室から最初の commit(どの task の rev もそこまで辿る)を一時的に消し、その task の項が
 *  欠けを名指して挙げる sha を読む。 */
function checkedRev(db: Db, room: WorkspaceConfig, task: Task, rootId: string, base: string): string {
  const item = taskRoomPickupPredicates(db, [task], rootId, base)[0]!;
  const restore = dropFromRoom(room, git(room.path, "rev-list", "--max-parents=0", "main"));
  try {
    if (item.phase === "before-open") item.check();
  } catch (err) {
    return /\(([0-9a-f]{40})\) are missing/.exec((err as Error).message)![1]!;
  } finally {
    restore();
  }
  throw new Error(`the item of ${task.id} passed without the room's first commit`);
}

it.each([
  ["ブランチの無い受験者", async (db: Db) => {
    const { root, room, base, examinees } = await posedInRoom(db);
    return { root, room, base, task: examinees[0]!, forks: true, prepare: async () => (await pickUp(db, examinees[0]!, room, base)).path };
  }],
  ["ブランチのある受験者", async (db: Db) => {
    const { root, room, base, examinee } = await examineeAnswered(db);
    return { root, room, base, task: examinee, forks: false, prepare: async () => (await pickUp(db, examinee, room, base)).path };
  }],
  ["ブランチの無い root", async (db: Db) => {
    const { workspace, root, room, base } = await rootInOpenedRoom(db, "provision-root-unforked");
    commitWork(room.path, "seed.txt", "seeded by hand\n");
    return { root, room, base, task: root, forks: true, prepare: async () => (await pickUpInterviewRoot(db, root, workspace)).place.path };
  }],
  ["ブランチのある root", async (db: Db) => {
    const { workspace, root, room, base } = await posedInRoom(db);
    return { root, room, base, task: getTask(db, root.id)!, forks: false, prepare: async () => (await pickUpInterviewRoot(db, root, workspace)).place.path };
  }],
  ["読み手(監査)", async (db: Db) => {
    const { workspace, root, room, base, audit } = await auditStanding(db);
    return { root, room, base, task: audit, forks: false, prepare: async () => (await prepareAtPickup(db, workspace, audit, { workspacesBaseDir: base })).reads[0]!.path };
  }],
])("%s: 項が門の時点で検査する rev と、準備が面接室から fetch し・切る rev は、面接室が提供する1つの答えの同じ sha(ADR 0386 決定1)", async (_, standing) => {
  const db = openDb(":memory:");
  const { root, room, base, task, forks, prepare } = await standing(db);
  const gated = checkedRev(db, room, task, root.id, base);

  const checkout = await prepare();

  expect(git(checkout, "rev-parse", "HEAD")).toBe(gated);
  if (forks) expect(forkedAt(db, task.id)).toBe(gated);
  db.close();
});

it("門を通った後に受験者のブランチの閉包の object が面接室から欠けると、準備の fetch は面接室の名前(root id)で受験者の項の文つきで止まり、checkout の番地を作れないのは今どおり host 側の失敗(issue #3161 / ADR 0386 決定3 / ADR 0356 決定2)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, examinee, examinees } = await examineeAnswered(db);
  const reads = await pickupGate(db, workspace, examinee, base, () => NOW);
  dropObject(room, git(room.path, "rev-parse", `task/${examinee.id}:answer.txt`));
  const item = taskRoomPickupPredicates(db, [examinee], root.id, base)[0]!;

  const failed = await prepareAtPickup(db, room, examinee, { workspacesBaseDir: base, reads }).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(`The check that failed: ${item.describe}`);
  const blocked = examinees[1]!;
  writeFileSync(join(base, blocked.id), "not a directory\n");
  await expect(pickUp(db, blocked, room, base)).rejects.toThrow(CheckoutHostError);
  db.close();
});

it("面接室が記録に無く未決着の受験者が居る名前の Quarantine への回答は、受験者を含む項で拒み、面接室の番地にディレクトリを作らない(issue #3160 / ADR 0386 決定4 / ADR 0329 追記 決定7)", async () => {
  const db = openDb(":memory:");
  const { root } = await interviewRootOn(db, "answer-unrecorded-room");
  const [examinee] = poseAccepted(db, root, POSE, "auditor", NOW, "worker", "0123456789abcdef0123456789abcdef01234567") as [Task];
  const base = await tempDir("tidepool-rooms-");

  const refused = await refusal(answerRoom(db, root.id, "repaired by hand", quarantineChecks({ db, clock: boardClock, quarantineResolvers: {}, workspacesDir: base })));

  expect(refused).toContain(`The check that failed: every object reachable from the task branch \`task/${examinee.id}\` of the examinee ${examinee.id}`);
  expect(existsSync(join(base, root.id))).toBe(false);
  db.close();
});

it("面接室の項は 受験者を含む項 → 面接室そのものの項 → 残りの task の項 の順で、pickup の門・解除の門・Quarantine の本文が同じ並びを読み、本文は項の後に作業ツリーの clean を並べる(ADR 0386 決定4)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, examinees } = await posedInRoom(db);
  const reader = readerOpensRoom(db, workspace, root.id);
  openTestInterviewRoom(db, reader);
  const [examinee] = examinees as [Task];

  const ordered = namePickupPredicates(db, root.id, room, base);
  const own = ordered.filter((p) => p.own).map((p) => p.describe);
  const gated = async (task: Task) => (await pickupGate(db, workspace, task, base, () => NOW)).find((check) => check.place.name === root.id)!.predicates.map((p) => p.describe);

  expect(ordered.map((p) => p.describe)).toEqual([
    expect.stringMatching(new RegExp(`task/${root.id}.*task/${examinee.id}.*task/${examinees[1]!.id}`)),
    ...own,
    expect.stringContaining(`that ${reader.id} reads`),
  ]);
  expect(quarantineChecksListed(db, root.id).map((item) => item.replace(/^\d+\. /, ""))).toEqual([
    ...ordered.map((p) => p.describe),
    expect.stringContaining("working tree is clean"),
  ]);
  expect(await gated(examinee)).toEqual([expect.stringContaining(`task/${examinee.id}`), ...own]);
  expect(await gated(reader)).toEqual([...own, expect.stringContaining(`that ${reader.id} reads`)]);
  rmSync(room.path, { recursive: true });
  expect(await refusal(answerRoom(db, root.id, "repaired by hand"))).toContain(`The check that failed: ${ordered[0]!.describe}`);
  db.close();
});

it("面接室ごと消えて root が生きていれば、最初に落ちる項が未決着の受験者を含む項でも、RCA を倒す回答の拒否文は root の cancel を先に案内し、何も書かない(ADR 0386 決定4 / ADR 0385 決定3)", async () => {
  const db = openDb(":memory:");
  const { root, room, examinees } = await posedInRoom(db);
  const rca = rcaUnderAudit(db, auditOf(db, root.id));
  rmSync(room.path, { recursive: true });

  const refused = await refusal(answerRoom(db, root.id, CANCEL_THE_RCAS));

  expect(refused).toMatch(new RegExp(`The check that failed: every object reachable from .*of the examinee ${examinees[0]!.id}`));
  expect(refused).toMatch(new RegExp(`still open the interview room ${root.id} after this answer — cancel the Interview ${root.id} first, then answer \`${CANCEL_THE_RCAS}\` again\\.`));
  expect(getTask(db, rca.id)!.status).toBe("todo");
  db.close();
});

// ADR 0414 決定6〜8: pickup が作る複製(面接室で走る task の checkout と、どの役でも読み専用の checkout)を全部作ってから固定を書く ——
// 門の項は object が在るかしか見ないので、壊れた object を持つ面接室でも門は通り、準備の fetch が落ちる。落ちた pickup は固定も複製も残さない

/** 面接室の loose object を読めない byte で上書きする —— 在るので門の (task, 面接室) の項は通る。 */
function corruptObject(room: WorkspaceConfig, oid: string): void {
  chmodSync(looseObject(room, oid), 0o644);
  writeFileSync(looseObject(room, oid), "garbage");
}

const branchCreated = (db: Db, taskId: string) => listEvents(db, taskId).filter((e) => e.kind === "task_branch_created");

it("出題の head の blob が壊れた面接室の受験者の pickup は、門を通っても準備がその受験者の項の文つきで面接室の名前で止まり、面接室に task/<id>・task_branch_created・受験者の checkout の番地を残さない(ADR 0414 決定6〜8)", async () => {
  const db = openDb(":memory:");
  const { root, room, head, examinees, base } = await posedInRoom(db);
  const [examinee] = examinees as [Task];
  corruptObject(room, git(room.path, "rev-parse", `${head}:probe.txt`));
  await pickupGate(db, room, examinee, base, () => NOW);

  const failed = await pickUp(db, examinee, room, base).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(`The check that failed: ${taskRoomPickupPredicates(db, [examinee], root.id, base)[0]!.describe}`);
  expect(git(room.path, "for-each-ref", `refs/heads/task/${examinee.id}`)).toBe("");
  expect(branchCreated(db, examinee.id)).toEqual([]);
  expect(existsSync(join(base, examinee.id))).toBe(false);
  db.close();
});

// ブランチの無い受験者の checkout は出題の head を sha で fetch する —— 固定が立てる task/<id> はその受け取った commit
it("受験者の初回の pickup は、面接室の task/<id> を受験者の checkout が受け取った HEAD と同じ commit(出題の head)に立てる(ADR 0414 決定2・7)", async () => {
  const db = openDb(":memory:");
  const { room, head, examinees, base } = await posedInRoom(db);
  const [examinee] = examinees as [Task];

  const place = await pickUp(db, examinee, room, base);

  expect([git(room.path, "rev-parse", `task/${examinee.id}`), git(place.path, "rev-parse", "HEAD")]).toEqual([head, head]);
  db.close();
});

// warning の形は root が持つ: 受験者の面接室で最初の撮りの後に ref を足すか動かすと、fetch より前に RefsMovedError で止まる(#3834 の実測)
it("面接室を開いた直後に保護ブランチへ strict な検査だけが拒む tree が置かれた root の最初の pickup は、門を通っても準備が `zeroPaddedFilemode` を名指して面接室の名前で止まり、面接室に task/<id>・task_branch_created・root の checkout の番地を残さない(ADR 0414 決定6〜8)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, base } = await rootInOpenedRoom(db, "root-strict-room");
  seedZeroPaddedTree(room);
  await pickupGate(db, workspace, root, base, () => NOW);

  const failed = await prepareAtPickup(db, room, root, { real: workspace, workspacesBaseDir: base }).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain("zeroPaddedFilemode");
  expect((failed as PickupGateError).message).toContain(`The check that failed: ${taskRoomPickupPredicates(db, [root], root.id, base)[0]!.describe}`);
  expect(git(room.path, "for-each-ref", `refs/heads/task/${root.id}`)).toBe("");
  expect(branchCreated(db, root.id)).toEqual([]);
  expect(existsSync(join(base, `${root.id}.checkout`))).toBe(false);
  db.close();
});

/** 鍵 `key` の下にある task の checkout の番地(pickup の event id)。 */
const checkoutAddresses = (base: string, key: string) => (existsSync(join(base, key)) ? readdirSync(join(base, key)) : []);

it("解放した受験者の再 pickup は、面接室のタスクブランチの blob が壊れて準備が面接室の名前で止まると、新しい pickup の番地を残さず task_branch_created も増えない(ADR 0414 決定6・8)", async () => {
  const db = openDb(":memory:");
  const { root, room, examinees, base } = await posedInRoom(db);
  const [examinee] = examinees as [Task];
  const place = await pickUp(db, examinee, room, base);
  commitWork(place.path, "answer.txt", "a committed step\n");
  releaseWorkspace(db, place, examinee, NOW);
  corruptObject(room, git(room.path, "rev-parse", `task/${examinee.id}:answer.txt`));
  const before = { addresses: checkoutAddresses(base, examinee.id), created: branchCreated(db, examinee.id) };
  await pickupGate(db, room, examinee, base, () => NOW);

  const failed = await pickUp(db, examinee, room, base).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect({ addresses: checkoutAddresses(base, examinee.id), created: branchCreated(db, examinee.id) }).toEqual(before);
  db.close();
});

it("作業を commit して解放した root の再 pickup は、面接室のタスクブランチの blob が壊れて準備が面接室の名前で止まると、新しい pickup の番地を残さず task_branch_created も増えない(ADR 0414 決定6・8)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, place } = await pickedRoot(db, "root-repickup-corrupt");
  commitWork(place.path, "draft.txt", "half composed\n");
  releaseWorkspace(db, place, root, NOW);
  corruptObject(room, git(room.path, "rev-parse", `task/${root.id}:draft.txt`));
  const before = { addresses: checkoutAddresses(base, `${root.id}.checkout`), created: branchCreated(db, root.id) };
  await pickupGate(db, workspace, root, base, () => NOW);

  const failed = await prepareAtPickup(db, room, root, { real: workspace, workspacesBaseDir: base }).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect({ addresses: checkoutAddresses(base, `${root.id}.checkout`), created: branchCreated(db, root.id) }).toEqual(before);
  db.close();
});

it("出題の head の blob が壊れた面接室を読む監査の pickup は、門を通っても準備がその監査の項の文つきで面接室の名前で止まり、実環境に task/<id>・task_branch_created を残さず、task の checkout の番地も読み専用の checkout の番地も残さない(ADR 0414 決定6・8)", async () => {
  const db = openDb(":memory:");
  const { workspace, root, room, base, head, audit } = await auditStanding(db);
  corruptObject(room, git(room.path, "rev-parse", `${head}:probe.txt`));
  await pickupGate(db, workspace, audit, base, () => NOW);

  const failed = await prepareAtPickup(db, workspace, audit, { workspacesBaseDir: base }).catch((err: unknown) => err);

  expect(failed).toBeInstanceOf(PickupGateError);
  expect((failed as PickupGateError).place.name).toBe(root.id);
  expect((failed as PickupGateError).message).toContain(`The check that failed: ${taskRoomPickupPredicates(db, [audit], root.id, base)[0]!.describe}`);
  expect(git(workspace.path, "for-each-ref", `refs/heads/task/${audit.id}`)).toBe("");
  expect(branchCreated(db, audit.id)).toEqual([]);
  expect(existsSync(join(base, audit.id))).toBe(false);
  expect(existsSync(join(base, `${audit.id}.reads`))).toBe(false);
  db.close();
});

it("監査の再 pickup で固定の記録が落ちたら、その理由のまま投げ、新しい task の checkout も読み専用の checkout も残さない(ADR 0414 決定6)", async () => {
  const db = openDb(":memory:");
  const { workspace, base, audit, place } = await auditPickedUp(db);
  releaseWorkspace(db, place, audit, NOW);
  // ADR 0428 決定1: 中断した作り直しの形では、固定が event だけを足す。
  appendEvent(db, { taskId: audit.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_branch_lost", sha: git(workspace.path, "rev-parse", `task/${audit.id}`) }, at: NOW });
  const addresses = () => [checkoutAddresses(base, audit.id), checkoutAddresses(base, `${audit.id}.reads`)];
  const before = addresses();
  const allowInsert = failEventInsert(db, "task_branch_created");

  await expect(prepareAtPickup(db, workspace, audit, { workspacesBaseDir: base })).rejects.toThrow("task_branch_created write failed");
  allowInsert();

  expect(addresses()).toEqual(before);
  db.close();
});
